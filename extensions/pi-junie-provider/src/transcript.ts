/**
 * Convert pi's normalized transcript into a single ACP prompt.
 *
 * Junie is an agent, not a bare completion endpoint: `session/prompt` carries
 * one task description, not a message array. So we serialize the conversation
 * pi would have sent to a chat API into one prompt, and tell Junie to answer as
 * the model rather than to work on the repository. The system prompt and the
 * current tool declarations are replayed once; tool results stay in place as
 * `[tool result: <function>]` sections so a multi-step turn reads linearly.
 */

import { stat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, resolve } from "node:path";

import {
	getCurrentSystemPrompt,
	getCurrentTools,
	type AssistantMessage,
	type Message,
	type ToolResultMessage,
	type TranscriptContext,
	type UserMessage,
} from "@earendil-works/pi-ai/compat";

import { TOOL_REMINDER, renderToolSection } from "./toolcalls.ts";

export interface BuiltPrompt {
	/** ACP content blocks: text first, then any images. */
	blocks: Array<Record<string, unknown>>;
	/** The assembled text, for debugging and payload inspection. */
	text: string;
	imageCount: number;
	/** Names of the tools advertised in this prompt; empty when tools are off. */
	toolNames: string[];
	/** Text of the last user turn, used to find images it names by path. */
	lastUserText: string;
	/** Whether that last user turn already carried image attachments. */
	lastUserHasImages: boolean;
}

/** An image lifted out of the transcript and re-attached to the ACP prompt. */
interface PromptImage {
	data: string;
	mimeType: string;
}

function collectImage(images: PromptImage[], data: string, mimeType?: string): void {
	images.push({ data, mimeType: mimeType ?? guessMimeType(data) });
}

const PREAMBLE_HEAD = [
	"You are the language model behind pi, another coding agent.",
	"pi owns the repository; you only produce the assistant reply.",
];

const PREAMBLE_TAIL =
	"Do not add 'Changes', 'Verification' or other report sections; reply as a chat model would.";

/** Toolless turns: there is nothing to call, so say so outright. */
const PREAMBLE_NO_TOOLS = [
	...PREAMBLE_HEAD,
	"You cannot read files, run commands, or edit anything, and you should not try.",
	"Answer the final message of the transcript below.",
	PREAMBLE_TAIL,
].join(" ");

/**
 * With tools, the function protocol in the `[tools]` section carries the rest.
 *
 * The anti-refusal clauses are load-bearing: a Junie model that has already
 * decided "this interface gives me no tools" answers in prose, and every
 * sentence here exists to keep that decision from winning.
 */
const PREAMBLE_WITH_TOOLS = [
	...PREAMBLE_HEAD,
	"pi executes every function you call and sends the result back as a `[tool result: <function>]` section; you never touch files or run commands yourself.",
	"Every function listed in the `[tools]` section below is available to you: never reply that one is missing, unavailable, unsupported, not permitted or not provided by this interface.",
	"Any project listing or capability note added by the interface running this task is not yours to answer from; call a function when the task needs real data.",
	"Answer the final message of the transcript below, calling functions when the task needs them.",
	PREAMBLE_TAIL,
].join(" ");

/**
 * Native tools: pi's tools are real functions in Junie's tool list (see
 * `native-tools.ts`), so there is no `[tools]` block and no protocol to explain.
 * All that is left is to say who executes them and what to do afterwards.
 */
const PREAMBLE_NATIVE = [
	...PREAMBLE_HEAD,
	"The functions offered by this interface are pi's tools; pi executes them, never you.",
	"Call them through the normal tool interface whenever the task needs real data from the repository, the shell or the web.",
	"Never reply that a function is missing, unavailable, prohibited or not provided by this interface.",
	"Any project listing or capability note added by the interface running this task is not yours to answer from.",
	"In the transcript below, `[executed tool call: <function>]` followed by `[tool result: <function> ...]` is work that already happened: that output is authoritative, and the same call must never be repeated.",
	"After calling a function, end your turn: the result is not yours to invent, it arrives in the next turn.",
	PREAMBLE_TAIL,
].join(" ");

/** Last line when functions are native; the text-protocol reminder does not apply. */
const NATIVE_REMINDER =
	"Reminder: everything in `[tool result: ...]` already ran. If you need something new (file contents, command output, a web page, a subagent), call the matching function once and end your turn.";

function renderUser(message: UserMessage, images: PromptImage[]): string {
	if (typeof message.content === "string") return message.content;
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "image") {
			collectImage(images, block.data, block.mimeType);
			parts.push(`[image ${block.mimeType}, attached below]`);
		}
	}
	return parts.join("\n");
}

/** Plain text of a user message, without its images. */
function userText(message: UserMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n");
}

function userHasImages(message: UserMessage): boolean {
	return typeof message.content !== "string" && message.content.some((block) => block.type === "image");
}

function renderAssistant(message: AssistantMessage): string {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "thinking") parts.push(`[thinking] ${block.thinking}`);
		else if (block.type === "toolCall") {
			// "executed" matters: without it a fresh Junie session reads the call as a
			// proposal and re-issues it, which is a read loop until the step budget dies.
			parts.push(`[executed tool call: ${block.name}] ${JSON.stringify(block.arguments)}`);
		}
	}
	return parts.join("\n");
}

function renderToolResult(message: ToolResultMessage, images: PromptImage[]): string {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "image") {
			// Tool images (for example `read` on a screenshot) are attachments the
			// caller wants looked at; dropping them leaves the model blind.
			collectImage(images, block.data, block.mimeType);
			parts.push(`[image ${block.mimeType}, attached below]`);
		}
	}
	const body = parts.join("\n");
	const status = message.isError ? "error" : "ok";
	return `[tool result: ${message.toolName} (${status}) - pi already ran this call, use this output and do not repeat it]\n${body}`;
}

function renderMessage(message: Message, images: PromptImage[]): string | null {
	switch (message.role) {
		case "user": {
			const text = renderUser(message, images);
			return `[user]\n${text}`;
		}
		case "assistant": {
			const text = renderAssistant(message);
			return text === "" ? null : `[assistant]\n${text}`;
		}
		case "toolResult":
			return renderToolResult(message, images);
		default:
			// System messages are replayed in bulk above, including their tool
			// declarations, so rendering each one here would duplicate the prompt.
			return null;
	}
}

export interface BuildPromptOptions {
	/** Maximum number of images to forward, newest first. Default 4. */
	imageLimit?: number;
	/** Offer the transcript's current tools to Junie. Default true. */
	tools?: boolean;
	/**
	 * Tools are real functions in Junie's own tool list (MCP), so the prompt must
	 * not replay a `[tools]` protocol; it only says who executes them.
	 */
	native?: boolean;
}

/**
 * @param context Normalized transcript from pi.
 * @param options Image limit, whether tools are offered this turn, and whether
 * they are native functions or a prompt protocol.
 */
export function buildPrompt(context: TranscriptContext, options: BuildPromptOptions = {}): BuiltPrompt {
	const imageLimit = options.imageLimit ?? 4;
	const native = options.native === true;
	const systemPrompt = getCurrentSystemPrompt(context.messages).trim();
	const tools = options.tools === false || native ? [] : getCurrentTools(context.messages);
	const collected: PromptImage[] = [];
	let lastUser: UserMessage | undefined;

	const sections: string[] = [];
	if (systemPrompt !== "") {
		sections.push(`[system]\n${systemPrompt}`);
	}

	for (const message of context.messages) {
		if (message.role === "system") continue;
		if (message.role === "user") lastUser = message;
		const rendered = renderMessage(message, collected);
		if (rendered !== null) sections.push(rendered);
	}

	const images = collected.slice(-imageLimit);
	const dropped = collected.length - images.length;
	// ACP keeps text and images in separate blocks, so point the model at the
	// attachments; otherwise the placeholders in the transcript read as absent.
	const attachmentNote =
		images.length === 0
			? []
			: [
				`[${images.length} image(s) attached to this prompt in transcript order; the last one is the most recent. ` +
					(dropped > 0 ? `${dropped} older image(s) omitted. ` : "") +
					"Use them to answer, they are not placeholders.]",
			];

	const toolSection = renderToolSection(tools);
	const preamble = native ? PREAMBLE_NATIVE : tools.length > 0 ? PREAMBLE_WITH_TOOLS : PREAMBLE_NO_TOOLS;
	const trailing = native
		? [NATIVE_REMINDER]
		: toolSection === ""
			? []
			: [toolSection, TOOL_REMINDER];
	const text = [preamble, "", sections.join("\n\n"), ...attachmentNote, ...trailing].join("\n");

	const blocks: Array<Record<string, unknown>> = [{ type: "text", text }];
	for (const image of images) {
		blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
	}

	return {
		blocks,
		text,
		imageCount: images.length,
		toolNames: tools.map((tool) => tool.name),
		lastUserText: lastUser ? userText(lastUser) : "",
		lastUserHasImages: lastUser ? userHasImages(lastUser) : false,
	};
}

const MIME_BY_EXTENSION: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
};

/** Path-looking tokens that end in a supported image extension. */
export function extractImagePaths(text: string): string[] {
	const quoted = /["'`]([^"'`\n]+?)["'`]/g;
	const candidates: string[] = [];

	let rest = text;
	for (const match of text.matchAll(quoted)) {
		const inner = match[1]?.trim() ?? "";
		if (inner !== "") candidates.push(inner);
	}
	rest = text.replace(quoted, " ");

	for (const token of rest.split(/\s+/)) {
		const cleaned = token.replace(/^[([{<]+/, "").replace(/[)\]}>.,;:!?]+$/, "");
		if (cleaned !== "") candidates.push(cleaned);
	}

	return candidates.filter((candidate) => MIME_BY_EXTENSION[extname(candidate).toLowerCase()] !== undefined);
}

export interface AttachImageOptions {
	/** Base directory relative paths are resolved against (pi's cwd). */
	cwd: string;
	/** Maximum number of files to read for one prompt. Default 3. */
	maxFiles?: number;
	/** Skip files larger than this. Default 10 MiB. */
	maxBytes?: number;
}

export interface AttachImageResult {
	prompt: BuiltPrompt;
	/** Absolute paths that were read and attached. */
	attached: string[];
	/** Paths that looked like images but were not attached, with the reason. */
	skipped: Array<{ path: string; reason: string }>;
}

/**
 * Attach images the last user turn named by path.
 *
 * Junie's own file reader is disabled and a model that ignores the tool
 * protocol would answer "look at ./shot.png" from text alone, so paths are
 * resolved against pi's cwd, read here, and sent as ordinary image blocks. Only
 * the last user turn is scanned, and nothing is read when that turn already
 * carried attachments. This is a fallback, not a substitute for the `read`
 * tool: it only handles the last user turn and only image files.
 */
export async function attachReferencedImages(
	built: BuiltPrompt,
	options: AttachImageOptions,
): Promise<AttachImageResult> {
	if (built.lastUserHasImages) return { prompt: built, attached: [], skipped: [] };

	const maxFiles = options.maxFiles ?? 3;
	const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
	const attached: string[] = [];
	const skipped: Array<{ path: string; reason: string }> = [];
	const extras: PromptImage[] = [];
	const seen = new Set<string>();

	for (const candidate of extractImagePaths(built.lastUserText)) {
		if (extras.length >= maxFiles) break;
		const expanded = candidate.startsWith("~") ? `${homedir()}${candidate.slice(1)}` : candidate;
		const absolute = isAbsolute(expanded) ? expanded : resolve(options.cwd, expanded);
		if (seen.has(absolute)) continue;
		seen.add(absolute);

		const mimeType = MIME_BY_EXTENSION[extname(absolute).toLowerCase()];
		if (!mimeType) continue;

		try {
			const info = await stat(absolute);
			if (!info.isFile()) {
				skipped.push({ path: absolute, reason: "not a file" });
				continue;
			}
			if (info.size > maxBytes) {
				skipped.push({ path: absolute, reason: `larger than ${Math.round(maxBytes / 1024)} KiB` });
				continue;
			}
			extras.push({ data: (await readFile(absolute)).toString("base64"), mimeType });
			attached.push(absolute);
		} catch (error) {
			skipped.push({ path: absolute, reason: error instanceof Error ? error.message : String(error) });
		}
	}

	if (extras.length === 0) return { prompt: built, attached, skipped };

	const blocks = [...built.blocks, ...extras.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }))];
	const note = `[${extras.length} more image(s) attached because the last message referenced them: ${attached.join(", ")}.]`;
	const text = `${built.text}\n${note}`;

	// The text block is first and carries `text`; keep both in sync.
	const textBlock = blocks[0];
	if (textBlock?.type === "text") textBlock.text = text;

	return {
		prompt: { ...built, blocks, text, imageCount: built.imageCount + extras.length },
		attached,
		skipped,
	};
}

function guessMimeType(base64: string): string {
	if (base64.startsWith("/9j/")) return "image/jpeg";
	if (base64.startsWith("UklGR")) return "image/webp";
	if (base64.startsWith("R0lGOD")) return "image/gif";
	return "image/png";
}
