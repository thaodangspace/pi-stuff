/**
 * Prompt-based tool calling for the Junie ACP surface.
 *
 * Junie has no native tool-call channel here: `session/prompt` streams text
 * (`agent_message_chunk`) and thinking only. So pi's tools are offered to it in
 * the prompt as a strict protocol — the model answers with
 *
 *   <tool_calls>[{"name":"read","arguments":{"path":"x"}}]</tool_calls>
 *
 * and {@link ToolCallExtractor} splits that back out of the text stream so the
 * provider can emit real pi `toolcall_*` events. Anything outside the block is
 * ordinary assistant text.
 *
 * The extractor holds back just enough bytes to notice a tag split across two
 * ACP chunks; a turn that ends inside an unterminated block falls back to text
 * unless the payload already parses.
 */

import type { Tool } from "@earendil-works/pi-ai/compat";

export const TOOL_OPEN_TAG = "<tool_calls>";
export const TOOL_CLOSE_TAG = "</tool_calls>";

/** One turn cannot flood pi with calls; extras are dropped. */
export const MAX_TOOL_CALLS = 16;

/** A call the model asked for, arguments still as JSON text. */
export interface ToolCallRequest {
	name: string;
	/** JSON object text; `{}` when the model sent no arguments. */
	argumentsText: string;
}

export interface ExtractResult {
	/** Text that is safe to show the user now. */
	text: string;
	/** Calls completed by this delta. */
	calls: ToolCallRequest[];
}

const TOOL_PROTOCOL_RULES = [
	"The caller executes these functions; you cannot run them yourself.",
	"To call one or more, reply with ONLY this block and no other text:",
	`${TOOL_OPEN_TAG}[{"name":"<function>","arguments":{...}}]${TOOL_CLOSE_TAG}`,
	"Rules: `arguments` is a JSON object matching the function's parameters; you may include several calls in the array; " +
		"no prose, no markdown fences, no explanation outside the block. " +
		"A result comes back as a `[tool result: <function>]` section - use it and continue. " +
		"If no call is needed, reply with normal text and no block.",
].join("\n");

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

/**
 * Render the `[tools]` section of the prompt. Empty when the transcript has no
 * tools, which keeps a toolless turn byte-identical to the old behaviour.
 */
export function renderToolSection(tools: readonly Tool[], requireTool = false): string {
	if (tools.length === 0) return "";

	const lines = ["[tools]", TOOL_PROTOCOL_RULES];
	if (requireTool) lines.push("This turn you must call at least one function.");
	lines.push("Functions:");
	for (const tool of tools) {
		const description = collapseWhitespace(tool.description ?? "");
		lines.push(description === "" ? `- ${tool.name}` : `- ${tool.name}: ${description}`);
		const parameters = safeJson(tool.parameters);
		if (parameters !== "" && parameters !== "null") lines.push(`  parameters: ${parameters}`);
	}
	return lines.join("\n");
}

function stripFence(block: string): string {
	const trimmed = block.trim();
	if (!trimmed.startsWith("```")) return trimmed;
	let body = trimmed.slice(3);
	const newline = body.indexOf("\n");
	if (newline >= 0) body = body.slice(newline + 1);
	const close = body.lastIndexOf("```");
	if (close >= 0) body = body.slice(0, close);
	return body.trim();
}

/** Arguments may arrive as JSON, a JSON string containing JSON, or nothing. */
function normalizeArguments(raw: unknown): string {
	if (raw === undefined || raw === null) return "{}";
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		return trimmed === "" || trimmed === "null" ? "{}" : trimmed;
	}
	const text = safeJson(raw);
	return text === "" || text === "null" ? "{}" : text;
}

function readEntry(entry: unknown): ToolCallRequest | null {
	if (typeof entry !== "object" || entry === null) return null;
	const record = entry as Record<string, unknown>;
	const fn = typeof record.function === "object" && record.function !== null
		? (record.function as Record<string, unknown>)
		: undefined;

	const name = [record.name, record.tool, fn?.name]
		.map((value) => (typeof value === "string" ? value.trim() : ""))
		.find((value) => value !== "");
	if (!name) return null;

	const args = [record.arguments, record.args, record.parameters, fn?.arguments].find(
		(value) => value !== undefined && value !== null,
	);
	return { name, argumentsText: normalizeArguments(args) };
}

/**
 * Parse the payload of one `<tool_calls>` block. Accepts a JSON array, a single
 * object, or `{"tool_calls": [...]}`, so a slightly off-protocol reply still
 * becomes a call instead of leaking markup into the chat. The per-turn cap is
 * applied by {@link ToolCallExtractor}, not here.
 */
export function parseToolCallBlock(block: string): ToolCallRequest[] {
	const body = stripFence(block);
	if (body === "") return [];

	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return [];
	}

	let entries: unknown[];
	if (Array.isArray(parsed)) entries = parsed;
	else if (typeof parsed === "object" && parsed !== null) {
		const record = parsed as Record<string, unknown>;
		const nested = record.tool_calls ?? record.toolCalls;
		entries = Array.isArray(nested) ? nested : [record];
	} else return [];

	const calls: ToolCallRequest[] = [];
	for (const entry of entries) {
		const call = readEntry(entry);
		if (call) calls.push(call);
	}
	return calls;
}

/**
 * Length of the longest suffix of `pending` that could still grow into
 * {@link TOOL_OPEN_TAG}. Everything before it is safe to emit, so short replies
 * are not delayed waiting for the full tag length.
 */
function partialTagSuffixLength(pending: string): number {
	const max = Math.min(pending.length, TOOL_OPEN_TAG.length - 1);
	for (let length = max; length > 0; length--) {
		if (TOOL_OPEN_TAG.startsWith(pending.slice(pending.length - length))) return length;
	}
	return 0;
}

/** Splits Junie's streamed text into visible text and completed tool calls. */
export class ToolCallExtractor {
	private pending = "";
	private block = "";
	private inBlock = false;
	private readonly calls: ToolCallRequest[] = [];
	private dropped = 0;

	/** Every call accepted so far, in order. */
	get collected(): readonly ToolCallRequest[] {
		return this.calls;
	}

	/** Calls dropped because the turn exceeded {@link MAX_TOOL_CALLS}. */
	get droppedCount(): number {
		return this.dropped;
	}

	push(delta: string): ExtractResult {
		if (delta === "") return { text: "", calls: [] };
		this.pending += delta;

		let text = "";
		const completed: ToolCallRequest[] = [];

		for (;;) {
			if (this.inBlock) {
				this.block += this.pending;
				this.pending = "";
				const close = this.block.indexOf(TOOL_CLOSE_TAG);
				if (close < 0) break;
				const body = this.block.slice(0, close);
				this.pending = this.block.slice(close + TOOL_CLOSE_TAG.length);
				this.block = "";
				this.inBlock = false;
				completed.push(...this.accept(body));
				continue;
			}

			const open = this.pending.indexOf(TOOL_OPEN_TAG);
			if (open < 0) {
				// Hold back a possible partial tag at the tail.
				const keep = partialTagSuffixLength(this.pending);
				text += this.pending.slice(0, this.pending.length - keep);
				this.pending = this.pending.slice(this.pending.length - keep);
				break;
			}

			text += this.pending.slice(0, open);
			this.pending = this.pending.slice(open + TOOL_OPEN_TAG.length);
			this.block = "";
			this.inBlock = true;
		}

		return { text, calls: completed };
	}

	/** Flush whatever is left when the turn ends. */
	finish(): ExtractResult {
		const completed: ToolCallRequest[] = [];
		let text = "";

		if (this.inBlock) {
			const body = this.block;
			this.block = "";
			this.inBlock = false;
			const calls = this.accept(body);
			if (calls.length > 0) completed.push(...calls);
			else text += TOOL_OPEN_TAG + body;
		}

		text += this.pending;
		this.pending = "";
		return { text, calls: completed };
	}

	private accept(body: string): ToolCallRequest[] {
		const calls = parseToolCallBlock(body);
		if (calls.length === 0) return [];

		const room = MAX_TOOL_CALLS - this.calls.length;
		if (room <= 0) {
			this.dropped += calls.length;
			return [];
		}
		const accepted = calls.slice(0, room);
		this.dropped += calls.length - accepted.length;
		this.calls.push(...accepted);
		return accepted;
	}
}
