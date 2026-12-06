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
 * - Junie has no *text* tool-call channel, so pi's tools reach it as real
 *   functions over a stdio MCP server this provider starts and owns
 *   (`src/native-tools.ts` + `src/mcp-bridge.mjs`). The bridge only records each
 *   call; pi executes it, and the provider stops the turn as soon as a call is
 *   recorded. `JUNIE_ACP_TOOLS=text` falls back to the older prompt protocol
 *   (see `src/toolcalls.ts`), which models follow only about half the time.
 *
 * Environment:
 *   JUNIE_BIN                  executable (default: junie)
 *   JUNIE_ACP_ARGS             extra CLI args, space separated
 *   JUNIE_ACP_CWD              working directory for Junie (default: pi cwd)
 *   JUNIE_ACP_BRAVE            off | auto | on (default: off)
 *   JUNIE_ACP_TOOLS            native (default) | text
 *   JUNIE_ACP_TOOL_AUTHORITY   off drops the tool-protocol system prompt
 *   JUNIE_ACP_KEEP_SESSIONS    "1" keeps Junie sessions instead of deleting them
 *   JUNIE_ACP_ATTACH_IMAGES    off disables reading images named by path
 *   JUNIE_MODELS               comma separated model ids
 *   JUNIE_MODELS_JSON          full catalog override (JSON array)
 */

import { randomUUID } from "node:crypto";

import {
	createAssistantMessageEventStream,
	getCurrentTools,
	parseStreamingJson,
	parseToolCallArguments,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingContent,
	type Tool,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { AcpError, type AcpUpdate, JunieAcpClient, type PermissionRequest } from "./src/acp.ts";
import { resolveModels } from "./src/models.ts";
import { allowedToolsValue, MCP_SERVER_NAME, NativeToolBridge } from "./src/native-tools.ts";
import { attachReferencedImages, buildPrompt, type BuiltPrompt } from "./src/transcript.ts";
import { type ToolCallRequest, JUNIE_SYSTEM_PROMPT, ToolCallExtractor } from "./src/toolcalls.ts";

const PROVIDER_ID = "junie";
const API_ID = "junie-acp";
const STATUS_KEY = "junie-provider";

/** How often the bridge's call log is checked while a turn runs. */
const NATIVE_POLL_MS = 40;
/** Wait this long after the last call so parallel calls in one step are not cut off. */
const NATIVE_QUIET_MS = 150;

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

function toolAuthorityEnabled(): boolean {
	return process.env.JUNIE_ACP_TOOL_AUTHORITY?.trim().toLowerCase() !== "off";
}

/** Native (MCP) tool calls unless explicitly asked for the prompt protocol. */
export function nativeToolsEnabled(): boolean {
	return process.env.JUNIE_ACP_TOOLS?.trim().toLowerCase() !== "text";
}

/**
 * Junie CLI arguments for one pi process.
 *
 * `--allowed-tools` is Junie's allowlist for *everything* — built-in and MCP
 * alike — so it doubles as the switch that keeps Junie's own file and shell
 * tools off while unlocking exactly the MCP tools pi exposes.
 */
export function acpArgs(toolNames: readonly string[] = []): string[] {
	const extra = process.env.JUNIE_ACP_ARGS?.trim();
	return [
		"--acp=true",
		"--skip-update-check",
		// Empty unless native tools are being offered: Junie keeps no file/shell
		// tools of its own either way.
		`--allowed-tools=${allowedToolsValue(toolNames)}`,
		// The function protocol belongs in Junie's own system prompt, not only in
		// the prompt text Junie wraps in `<issue_description>`: a Junie model that
		// reads it only there answers "no such tool in this interface" most turns.
		...(toolAuthorityEnabled() ? [`--system-prompt=${JUNIE_SYSTEM_PROMPT}`] : []),
		...(extra ? extra.split(/\s+/).filter(Boolean) : []),
	];
}

/**
 * Approve the model's own MCP tool calls and nothing else.
 *
 * Junie asks for permission before every MCP call. Approving is safe because the
 * bridge never executes anything; the tools that would touch the machine are
 * Junie's own (they are not in the allowlist, so they never reach this point).
 */
export function approveMcpToolCall(request: PermissionRequest): unknown {
	if (request.toolCall._meta === undefined || request.toolCall.title === undefined) return undefined;
	const meta = request.toolCall._meta as { is_mcp_tool_call?: unknown } | undefined;
	const title = String(request.toolCall.title ?? "");
	if (meta?.is_mcp_tool_call !== true || !title.startsWith(`${MCP_SERVER_NAME}/`)) return undefined;

	// Prefer a one-shot approval: pi still owns the decision about running the
	// tool, so "always allow" would outlive the turn that justified it. Only when
	// no option declares a kind at all (older builds) fall back to the first one.
	const allow =
		request.options.find((option) => option.kind === "allow_once") ??
		request.options.find((option) => option.kind === "allow_always") ??
		(request.options.every((option) => typeof option.kind !== "string") ? request.options[0] : undefined);
	const optionId = allow?.optionId;
	if (optionId === undefined) return undefined;
	return { outcome: { outcome: "selected", optionId } };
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
async function buildPromptForTurn(
	context: TranscriptContext,
	mode: { tools: boolean; native?: boolean },
): Promise<BuiltPrompt> {
	const built = buildPrompt(context, mode);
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
/** Tools the running process is allowed to call; a superset is always fine. */
let clientTools: string[] = [];

function getClient(toolNames: readonly string[] = []): JunieAcpClient {
	const cwd = acpCwd();
	const missing = toolNames.filter((name) => !clientTools.includes(name));
	if (client && clientCwd === cwd && missing.length === 0 && client.isRunning) return client;

	resetJunieClient();
	clientTools = [...clientTools, ...missing];
	client = new JunieAcpClient({
		command: process.env.JUNIE_BIN?.trim() || "junie",
		args: acpArgs(clientTools),
		cwd,
		onLog: (line) => {
			if (process.env.JUNIE_ACP_DEBUG === "1") process.stderr.write(`[junie] ${line}\n`);
		},
		onPermissionRequest: approveMcpToolCall,
	});
	clientCwd = cwd;
	return client;
}

/** Drop the cached Junie process on shutdown, and between tests. */
export function resetJunieClient(): void {
	client?.dispose();
	client = null;
	clientCwd = null;
	clientTools = [];
}

/** Junie appends this to the model's text whenever a turn is cancelled. */
const INTERRUPT_MARKER = /Task was interrupted\.?\s*$/;

/**
 * Remove Junie's interruption marker from the assistant text.
 *
 * An intercepted native tool call ends with `session/cancel`, and Junie then
 * appends "Task was interrupted" to whatever text the model wrote. Left in the
 * transcript it reads as "your last call failed", so the next turn repeats the
 * same call: a `read` loop until the step budget runs out.
 */
function stripInterruptMarker(message: AssistantMessage): void {
	for (const block of message.content) {
		// Only touch text that actually carries the marker: ordinary replies keep
		// their trailing whitespace exactly as the model wrote it.
		if (block.type !== "text" || !INTERRUPT_MARKER.test(block.text)) continue;
		block.text = block.text.replace(INTERRUPT_MARKER, "");
	}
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
		// Native tool calls: the MCP bridge records what the model asked for, and
		// pi runs it. Set inside the turn, cleaned up in `finally`.
		let bridge: NativeToolBridge | null = null;
		let stopWatching: (() => void) | undefined;
		const debug = process.env.JUNIE_ACP_DEBUG === "1";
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

		/**
		 * Turn the calls the bridge recorded into pi tool-call blocks.
		 *
		 * Called once per turn, on both the success and the cancelled path: the
		 * model's call is the turn's real output, and pi has to run it.
		 */
		const emitNativeCalls = async (): Promise<number> => {
			if (!bridge) return 0;
			await bridge.poll();
			for (const call of bridge.collected) {
				emitToolCall({ name: call.name, argumentsText: JSON.stringify(call.arguments) });
			}
			const count = bridge.collected.length;
			if (debug && count > 0) {
				process.stderr.write(`[junie] native tool calls: ${count}: ${bridge.collected.map((c) => c.name).join(", ")}\n`);
			}
			return count;
		};

		try {
			stream.push({ type: "start", partial: message });

			// `toolChoice: "none"` (pi summarization and friends) means no tools may
			// be offered at all, in either mode — not just ignored.
			const toolsOff = options?.toolChoice === "none";
			const turnTools: Tool[] = toolsOff || !nativeToolsEnabled() ? [] : getCurrentTools(context.messages);
			const native = turnTools.length > 0;
			const junie = getClient(native ? turnTools.map((tool) => tool.name) : []);
			const built = await buildPromptForTurn(
				context,
				native ? { tools: false, native: true } : { tools: !toolsOff },
			);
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

			if (native) {
				bridge = await NativeToolBridge.create(turnTools);
				if (debug) {
					process.stderr.write(`[junie] native tools: ${turnTools.map((tool) => tool.name).join(", ")}\n`);
				}
			}

			sessionId = await junie.newSession(acpCwd(), bridge ? [bridge.mcpServer()] : []);
			await junie.setModel(sessionId, model.id);

			const brave = process.env.JUNIE_ACP_BRAVE?.trim() || "off";
			if (brave !== "default") {
				try {
					await junie.setConfigOption(sessionId, "brave_mode", brave === "off" ? "off" : brave);
				} catch {
					// Older Junie builds may not expose the option.
				}
			}

			const startedAt = Date.now();
			if (bridge) {
				// Stop the turn once the model's calls are recorded: the bridge has
				// already answered each MCP request with a stub, so anything the model
				// writes from here on is invented and would only waste a step.
				let lastCallAt = 0;
				let busy = false;
				let cancelled = false;
				const watcher = setInterval(() => {
					if (busy) return;
					busy = true;
					void (async () => {
						const fresh = await bridge!.poll();
						if (fresh.length > 0) lastCallAt = Date.now();
						const enough = bridge!.collected.length > 0 && Date.now() - lastCallAt >= NATIVE_QUIET_MS;
						if (enough && !cancelled && sessionId) {
							cancelled = true;
							clearInterval(watcher);
							void junie.cancel(sessionId);
						}
					})()
						.catch(() => {})
						.finally(() => {
							busy = false;
						});
				}, NATIVE_POLL_MS);
				watcher.unref?.();
				stopWatching = () => clearInterval(watcher);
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
							// Expected in native mode: the bridge records the call and pi runs it.
							if (debug && !native) {
								process.stderr.write(`[junie] unexpected ${update.sessionUpdate}\n`);
							}
							break;
						default:
							break;
					}
				},
			});

			stopWatching?.();
			stopWatching = undefined;
			flushText();
			stripInterruptMarker(message);
			const nativeCount = await emitNativeCalls();
			await deleteJunieSession();

			if (message.content.length === 0) {
				message.content.push({ type: "text", text: "" });
			}

			message.usage = mapUsage(result.usage as { [key: string]: unknown } | undefined, billedCost);
			const reason = mapStopReason(result.stopReason);
			const hasToolCalls = message.content.some((block) => block.type === "toolCall");
			// Cancelling our own intercepted turn is not an abort: the calls are the
			// result pi asked for.
			message.stopReason = hasToolCalls ? "toolUse" : reason;
			if (message.stopReason === "aborted") {
				message.errorMessage = "Junie stopped the turn (cancelled or refused)";
			}

			if (debug && toolCalls.collected.length > 0) {
				const names = toolCalls.collected.map((call) => call.name).join(", ");
				const dropped = toolCalls.droppedCount > 0 ? ` (${toolCalls.droppedCount} dropped)` : "";
				process.stderr.write(`[junie] tool calls: ${toolCalls.collected.length}${dropped}: ${names}\n`);
			}
			if (debug) {
				process.stderr.write(
					`[junie] turn: mode=${native ? "native" : "text"} calls=${nativeCount} stop=${String(result.stopReason)} in ${Date.now() - startedAt}ms\n`,
				);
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
			stopWatching?.();
			stopWatching = undefined;
			flushText();
			stripInterruptMarker(message);
			const aborted =
				signal?.aborted === true ||
				(error instanceof DOMException && error.name === "AbortError") ||
				(error instanceof AcpError && error.message === "aborted");

			// Some Junie builds answer an intercepted cancel with an ACP error. If the
			// bridge already recorded calls, they are pi's to run: report them instead
			// of failing the turn.
			const recovered = !signal?.aborted && (await emitNativeCalls().catch(() => 0)) > 0;
			if (recovered) {
				message.stopReason = "toolUse";
				message.usage = mapUsage(undefined, billedCost);
				await deleteJunieSession();
				stream.push({ type: "done", reason: "toolUse", message });
				stream.end();
				return;
			}

			await deleteJunieSession();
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
			stopWatching?.();
			await bridge?.dispose(process.env.JUNIE_ACP_KEEP_SESSIONS === "1");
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
				`tools: ${nativeToolsEnabled() ? "native (MCP)" : "prompt protocol"}${clientTools.length > 0 ? ` - ${clientTools.join(", ")}` : ""}`,
				`models: ${models.length}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("session_shutdown", async () => {
		resetJunieClient();
	});
}
