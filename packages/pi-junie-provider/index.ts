/**
 * pi-junie-provider — use the Junie CLI as a model provider inside pi.
 *
 * Why this is not a normal HTTP provider: Junie CLI speaks the Agent Client
 * Protocol, not a chat-completions API. The extension drives `junie --acp=true`
 * and maps its streaming `session/update` notifications onto pi's stream
 * events, so Junie models show up in pi's model picker and behave like any
 * other model.
 *
 * Design decisions worth knowing:
 *
 * - Junie is asked to act as the *model*, not as an agent. We advertise no ACP
 *   client capabilities, refuse every `fs/*` / `terminal/*` / permission
 *   request, and tell it in the prompt that pi owns the tools.
 * - One `session/new` per pi request, deleted afterwards, so Junie never
 *   accumulates a second, drifting copy of the conversation and does not
 *   litter `~/.junie/sessions`.
 * - Junie has no native tool-call channel on this surface, so pi's tools are
 *   offered in the prompt as a `<tool_calls>` protocol and parsed back into real
 *   `toolcall_*` events (see `src/toolcalls.ts`). Junie itself still runs with
 *   an empty tool allowlist: it proposes calls, pi executes them.
 *
 * Environment:
 *   JUNIE_BIN                  executable (default: junie)
 *   JUNIE_ACP_ARGS             extra CLI args, space separated
 *   JUNIE_ACP_CWD              working directory for Junie (default: pi cwd)
 *   JUNIE_ACP_BRAVE            off | auto | on (default: off)
 *   JUNIE_ACP_KEEP_SESSIONS    "1" keeps Junie sessions instead of deleting them
 *   JUNIE_ACP_ATTACH_IMAGES    off disables reading images named by path
 *   JUNIE_MODELS               comma separated model ids
 *   JUNIE_MODELS_JSON          full catalog override (JSON array)
 */

import { randomUUID } from "node:crypto";

import {
	createAssistantMessageEventStream,
	parseStreamingJson,
	parseToolCallArguments,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { AcpError, type AcpUpdate, JunieAcpClient } from "./src/acp.ts";
import { resolveModels } from "./src/models.ts";
import { attachReferencedImages, buildPrompt, type BuiltPrompt } from "./src/transcript.ts";
import { type ToolCallRequest, ToolCallExtractor } from "./src/toolcalls.ts";

const PROVIDER_ID = "junie";
const API_ID = "junie-acp";
const STATUS_KEY = "junie-provider";

type BlockKind = "text" | "thinking";

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function acpArgs(): string[] {
	const extra = process.env.JUNIE_ACP_ARGS?.trim();
	return [
		"--acp=true",
		"--skip-update-check",
		// Empty allowlist: Junie keeps no file/shell tools of its own.
		"--allowed-tools=",
		...(extra ? extra.split(/\s+/).filter(Boolean) : []),
	];
}

function acpCwd(): string {
	return process.env.JUNIE_ACP_CWD?.trim() || process.cwd();
}

/**
 * Build the ACP prompt, plus images the last user turn names by path.
 *
 * Junie's own file reader is disabled, so "look at ./shot.png" would otherwise
 * reach the model as text only and be answered with "I can't read images".
 * Paths are resolved against pi's cwd, not `JUNIE_ACP_CWD`, because that is what
 * the user saw in their message.
 */
async function buildPromptForTurn(context: TranscriptContext, tools: boolean): Promise<BuiltPrompt> {
	const built = buildPrompt(context, { tools });
	if (process.env.JUNIE_ACP_ATTACH_IMAGES?.trim().toLowerCase() === "off") return built;
	const debug = process.env.JUNIE_ACP_DEBUG === "1";
	try {
		const result = await attachReferencedImages(built, { cwd: process.cwd() });
		if (debug && result.attached.length > 0) {
			process.stderr.write(`[junie] attached images: ${result.attached.join(", ")}\n`);
		}
		if (debug) {
			for (const skip of result.skipped) {
				process.stderr.write(`[junie] skipped image ${skip.path}: ${skip.reason}\n`);
			}
		}
		return result.prompt;
	} catch (error) {
		process.stderr.write(
			`pi-junie-provider: could not attach referenced images (${error instanceof Error ? error.message : String(error)})\n`,
		);
		return built;
	}
}

/** One Junie process per pi process; spawned on the first request. */
let client: JunieAcpClient | null = null;
let clientCwd: string | null = null;

function getClient(): JunieAcpClient {
	const cwd = acpCwd();
	if (client && clientCwd === cwd && client.isRunning) return client;
	client?.dispose();
	client = new JunieAcpClient({
		command: process.env.JUNIE_BIN?.trim() || "junie",
		args: acpArgs(),
		cwd,
		onLog: (line) => {
			if (process.env.JUNIE_ACP_DEBUG === "1") process.stderr.write(`[junie] ${line}\n`);
		},
	});
	clientCwd = cwd;
	return client;
}

function mapStopReason(stopReason: string): "stop" | "length" | "toolUse" | "aborted" {
	switch (stopReason) {
		case "max_tokens":
			return "length";
		case "cancelled":
		case "refusal":
			return "aborted";
		default:
			return "stop";
	}
}

function mapUsage(acpUsage: { [key: string]: unknown } | undefined, billedCost?: number): Usage {
	const usage = emptyUsage();
	if (!acpUsage) return usage;

	const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

	usage.input = num(acpUsage.inputTokens);
	usage.output = num(acpUsage.outputTokens);
	usage.cacheRead = num(acpUsage.cachedReadTokens);
	usage.cacheWrite = num(acpUsage.cachedWriteTokens);
	usage.totalTokens = num(acpUsage.totalTokens) || usage.input + usage.output;

	if (typeof billedCost === "number") {
		usage.cost.total = billedCost;
		usage.cost.totalFromProvider = true;
	}
	return usage;
}

/**
 * Stream one Junie turn.
 *
 * pi calls this for every assistant message. A fresh Junie session per call
 * means pi's transcript is the single source of truth for context.
 */
export function streamJunie(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const signal = options?.signal;

	void (async () => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};

		let sessionId: string | undefined;
		let billedCost: number | undefined;
		let current: { kind: BlockKind; index: number; text: string } | null = null;
		const toolCalls = new ToolCallExtractor();
		// Set once the prompt is built: without advertised tools there is no protocol
		// to parse, and markup must stay visible text instead of becoming a call pi
		// never declared.
		let toolsAdvertised = false;

		// Idempotent and awaited: pi exits right after the terminal event, so a
		// fire-and-forget delete would leave sessions behind in ~/.junie.
		let cleanedUp = false;
		const deleteJunieSession = async () => {
			if (cleanedUp) return;
			cleanedUp = true;
			if (!sessionId || process.env.JUNIE_ACP_KEEP_SESSIONS === "1") return;
			const junie = client;
			if (junie) await junie.deleteSession(sessionId);
		};

		const closeBlock = () => {
			if (!current) return;
			if (current.kind === "text") {
				stream.push({
					type: "text_end",
					contentIndex: current.index,
					content: current.text,
					partial: message,
				});
			} else {
				stream.push({
					type: "thinking_end",
					contentIndex: current.index,
					content: current.text,
					partial: message,
				});
			}
			current = null;
		};

		const appendChunk = (kind: BlockKind, delta: string) => {
			if (delta === "") return;
			if (!current || current.kind !== kind) {
				closeBlock();
				const index = message.content.length;
				if (kind === "text") {
					message.content.push({ type: "text", text: "" });
					stream.push({ type: "text_start", contentIndex: index, partial: message });
				} else {
					message.content.push({ type: "thinking", thinking: "" });
					stream.push({ type: "thinking_start", contentIndex: index, partial: message });
				}
				current = { kind, index, text: "" };
			}

			current.text += delta;
			if (current.kind === "text") {
				const block = message.content[current.index] as TextContent;
				block.text = current.text;
				stream.push({
					type: "text_delta",
					contentIndex: current.index,
					delta,
					partial: message,
				});
			} else {
				const block = message.content[current.index] as ThinkingContent;
				block.thinking = current.text;
				stream.push({
					type: "thinking_delta",
					contentIndex: current.index,
					delta,
					partial: message,
				});
			}
		};

		/**
		 * Turn one parsed `<tool_calls>` entry into a pi tool-call block.
		 *
		 * Junie hands us the whole call at once, so the arguments arrive in a single
		 * `toolcall_delta`. The partial arguments on that event come from the
		 * tolerant streaming parser; the final `toolcall_end` carries the exact parse
		 * and reports malformed arguments through `argumentsError`.
		 */
		const emitToolCall = (call: ToolCallRequest) => {
			closeBlock();
			const contentIndex = message.content.length;
			const toolCall: ToolCall = {
				type: "toolCall",
				id: `call_${randomUUID().replace(/-/g, "")}`,
				name: call.name,
				arguments: {},
			};
			message.content.push(toolCall);
			stream.push({ type: "toolcall_start", contentIndex, partial: message });

			toolCall.arguments = parseStreamingJson(call.argumentsText);
			stream.push({
				type: "toolcall_delta",
				contentIndex,
				delta: call.argumentsText,
				partial: message,
			});

			Object.assign(toolCall, parseToolCallArguments(call.argumentsText));
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
		};

		/** Text deltas may carry prompt-protocol markup; only clean text is shown. */
		const pushTextDelta = (delta: string) => {
			if (!toolsAdvertised) {
				appendChunk("text", delta);
				return;
			}
			const result = toolCalls.push(delta);
			if (result.text !== "") appendChunk("text", result.text);
			for (const call of result.calls) emitToolCall(call);
		};

		/** End of turn: flush anything the extractor still holds. */
		const flushText = () => {
			if (toolsAdvertised) {
				const result = toolCalls.finish();
				if (result.text !== "") appendChunk("text", result.text);
				for (const call of result.calls) emitToolCall(call);
			}
			closeBlock();
		};

		try {
			stream.push({ type: "start", partial: message });

			const junie = getClient();
			// `toolChoice: "none"` (pi summarization and friends) means no tools
			// may be advertised at all, not just ignored.
			const built = await buildPromptForTurn(context, options?.toolChoice !== "none");
			toolsAdvertised = built.toolNames.length > 0;

			// pi request inspection hook: let extensions rewrite the prompt.
			let blocks = built.blocks;
			if (options?.onPayload) {
				const replacement = await options.onPayload(
					{ method: "session/prompt", model: model.id, prompt: built.blocks },
					model,
				);
				const candidate = (replacement as { prompt?: Array<Record<string, unknown>> } | undefined)?.prompt;
				if (Array.isArray(candidate) && candidate.length > 0) blocks = candidate;
			}

			if (signal?.aborted) throw new DOMException("aborted", "AbortError");

			sessionId = await junie.newSession(acpCwd());
			await junie.setModel(sessionId, model.id);

			const brave = process.env.JUNIE_ACP_BRAVE?.trim() || "off";
			if (brave !== "default") {
				try {
					await junie.setConfigOption(sessionId, "brave_mode", brave === "off" ? "off" : brave);
				} catch {
					// Older Junie builds may not expose the option.
				}
			}

			const result = await junie.prompt(sessionId, blocks, {
				signal,
				onCost: (cost) => {
					billedCost = cost.amount;
				},
				onUpdate: (update: AcpUpdate) => {
					void options?.onProviderStreamEvent?.(update, model);
					switch (update.sessionUpdate) {
						case "agent_message_chunk": {
							const content = update.content as { type?: string; text?: string } | undefined;
							if (content?.type === "text" && typeof content.text === "string") {
								pushTextDelta(content.text);
							}
							break;
						}
						case "agent_thought_chunk": {
							const content = update.content as { type?: string; text?: string } | undefined;
							if (content?.type === "text" && typeof content.text === "string") {
								appendChunk("thinking", content.text);
							}
							break;
						}
						case "tool_call":
						case "tool_call_update":
							// Junie acting on its own would mean double agency; surface it as a log only.
							if (process.env.JUNIE_ACP_DEBUG === "1") {
								process.stderr.write(`[junie] unexpected ${update.sessionUpdate}\n`);
							}
							break;
						default:
							break;
					}
				},
			});

			flushText();
			await deleteJunieSession();

			if (message.content.length === 0) {
				message.content.push({ type: "text", text: "" });
			}

			message.usage = mapUsage(result.usage as { [key: string]: unknown } | undefined, billedCost);
			const reason = mapStopReason(result.stopReason);
			const hasToolCalls = message.content.some((block) => block.type === "toolCall");
			message.stopReason = reason === "stop" && hasToolCalls ? "toolUse" : reason;
			if (message.stopReason === "aborted") {
				message.errorMessage = "Junie stopped the turn (cancelled or refused)";
			}

			if (process.env.JUNIE_ACP_DEBUG === "1" && toolCalls.collected.length > 0) {
				const names = toolCalls.collected.map((call) => call.name).join(", ");
				const dropped = toolCalls.droppedCount > 0 ? ` (${toolCalls.droppedCount} dropped)` : "";
				process.stderr.write(`[junie] tool calls: ${toolCalls.collected.length}${dropped}: ${names}\n`);
			}

			if (message.stopReason === "aborted") {
				stream.push({ type: "error", reason: "aborted", error: message });
			} else {
				stream.push({
					type: "done",
					reason: message.stopReason === "toolUse" ? "toolUse" : reason === "length" ? "length" : "stop",
					message,
				});
			}
			stream.end();
		} catch (error) {
			flushText();
			await deleteJunieSession();
			const aborted =
				signal?.aborted === true ||
				(error instanceof DOMException && error.name === "AbortError") ||
				(error instanceof AcpError && error.message === "aborted");

			message.stopReason = aborted ? "aborted" : "error";
			message.errorMessage = aborted
				? "aborted"
				: error instanceof Error
					? error.message
					: String(error);
			message.usage = mapUsage(undefined, billedCost);
			stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
			stream.end();
		} finally {
			await deleteJunieSession();
		}
	})();

	return stream;
}

export default function junieProvider(pi: ExtensionAPI) {
	const models = resolveModels();

	pi.registerProvider(PROVIDER_ID, {
		name: "Junie CLI",
		baseUrl: "acp://junie",
		apiKey: "junie-cli",
		api: API_ID,
		models: models.map((model) => ({
			id: model.id,
			name: model.name,
			reasoning: model.reasoning,
			input: model.input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
		})),
		streamSimple: streamJunie,
	});

	pi.registerCommand("junie-status", {
		description: "Show the Junie ACP backend state for this provider",
		handler: async (_args, ctx) => {
			const running = client?.isRunning === true;
			const lines = [
				`provider: ${PROVIDER_ID} (${API_ID})`,
				`process: ${running ? "running" : "not started (spawns on first request)"}`,
				`cwd: ${acpCwd()}`,
				`models: ${models.length}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("session_shutdown", async () => {
		client?.dispose();
		client = null;
		clientCwd = null;
	});
}
