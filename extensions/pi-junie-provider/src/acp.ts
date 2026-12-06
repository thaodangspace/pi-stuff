/**
 * Minimal Agent Client Protocol (ACP) client for the Junie CLI.
 *
 * `junie --acp=true` speaks JSON-RPC 2.0 over stdio: newline-delimited JSON, one
 * message per line. This module owns exactly what a model provider needs:
 *
 *   initialize -> session/new -> session/set_model -> session/prompt
 *
 * and nothing that makes Junie act on the machine on our behalf. The client
 * declares empty `clientCapabilities`, so the agent must not ask for
 * `fs/*`, `terminal/*` or permission prompts; if it does anyway we refuse.
 *
 * Verified against Junie 26.11.3 (4171.7).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

export interface AcpClientOptions {
	/** Executable to run. Default `junie`. */
	command?: string;
	/** Extra CLI arguments. Defaults to `["--acp=true", "--skip-update-check"]`. */
	args?: string[];
	/** Working directory for the process and for `session/new`. */
	cwd?: string;
	/** Extra environment for the child process. */
	env?: NodeJS.ProcessEnv;
	/** Receives child stderr lines (Junie logs there). */
	onLog?: (line: string) => void;
	/**
	 * Answer `session/request_permission`. Return the ACP `result` to send, or
	 * nothing to refuse. Junie gates every MCP tool call behind this request, so
	 * a handler doubles as the place where a tool call can be intercepted.
	 */
	onPermissionRequest?: (request: PermissionRequest) => unknown;
	/** Per-request timeout. Default 15 minutes. */
	requestTimeoutMs?: number;
}

/** `session/request_permission` payload, as far as this client reads it. */
export interface PermissionRequest {
	sessionId: string | undefined;
	/** ACP `ToolCall`: `toolCallId`, `title`, `kind`, `rawInput`, ... */
	toolCall: Record<string, unknown>;
	/** Approval choices Junie offers; each has `optionId` and `kind`. */
	options: Array<Record<string, unknown>>;
}

/** A stdio MCP server handed to Junie in `session/new`. */
export interface AcpMcpServer {
	name: string;
	command: string;
	args?: string[];
	env?: Array<{ name: string; value: string }>;
}

export type AcpUpdate = Record<string, unknown> & { sessionUpdate?: string };
export type AcpUpdateHandler = (update: AcpUpdate) => void;

export interface AcpUsage {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
}

export interface AcpPromptResult {
	stopReason: string;
	usage?: AcpUsage;
}

/** Junie reports billed cost separately from the token counts. */
export interface AcpCost {
	amount: number;
	currency: string;
}

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * `--allowed-tools=` (empty) is deliberate: it disables Junie's own file and
 * shell tools, so the provider cannot modify the repository behind pi's back.
 * Verified on Junie 26.11.3 — with the flag, write and shell tasks are refused.
 */
const DEFAULT_ARGS = ["--acp=true", "--skip-update-check", "--allowed-tools="];
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const CANCEL_GRACE_MS = 3_000;

export class AcpError extends Error {
	readonly method: string;
	readonly code: number | undefined;

	constructor(method: string, message: string, code?: number) {
		super(message);
		this.name = "AcpError";
		this.method = method;
		this.code = code;
	}
}

export interface PromptHandlers {
	onUpdate?: AcpUpdateHandler;
	/** Billed cost reported by Junie's `usage_update`, if any. */
	onCost?: (cost: AcpCost) => void;
	signal?: AbortSignal;
}

export class JunieAcpClient {
	private readonly options: AcpClientOptions;
	private child: ChildProcess | null = null;
	private reader: Interface | null = null;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private readonly listeners = new Map<string, Set<AcpUpdateHandler>>();
	private initPromise: Promise<void> | null = null;
	private stderrTail: string[] = [];
	private disposed = false;

	constructor(options: AcpClientOptions = {}) {
		this.options = options;
	}

	get isRunning(): boolean {
		return this.child !== null && !this.disposed;
	}

	/** Recent stderr lines, useful for error messages. */
	get recentLog(): string[] {
		return [...this.stderrTail];
	}

	private log(line: string): void {
		this.stderrTail.push(line);
		if (this.stderrTail.length > 40) this.stderrTail.shift();
		this.options.onLog?.(line);
	}

	private start(): void {
		if (this.child) return;
		const command = this.options.command ?? "junie";
		const args = this.options.args ?? DEFAULT_ARGS;

		const child = spawn(command, args, {
			cwd: this.options.cwd ?? process.cwd(),
			env: { ...process.env, ...this.options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;

		const stdout = child.stdout;
		if (!stdout) throw new Error("junie acp: no stdout");

		this.reader = createInterface({ input: stdout, crlfDelay: Number.POSITIVE_INFINITY });
		this.reader.on("line", (line) => this.handleLine(line));

		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			for (const line of chunk.split("\n")) {
				if (line.trim() !== "") this.log(line.trimEnd());
			}
		});

		child.on("error", (error) => {
			this.failAll(new Error(`junie acp: failed to start '${command}': ${error.message}`));
		});

		child.on("exit", (code, signal) => {
			const detail = signal ? `signal ${signal}` : `exit code ${code}`;
			this.failAll(new Error(`junie acp process ended (${detail})${this.errorHint()}`));
			this.child = null;
			this.reader?.close();
			this.reader = null;
			this.initPromise = null;
		});
	}

	private errorHint(): string {
		const tail = this.stderrTail.slice(-3).join(" | ");
		return tail ? `: ${tail}` : "";
	}

	private failAll(error: Error): void {
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.pending.clear();
	}

	private handleLine(line: string): void {
		const trimmed = line.trim();
		if (trimmed === "") return;

		let message: Record<string, unknown>;
		try {
			message = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			this.log(`unparsed acp output: ${trimmed.slice(0, 200)}`);
			return;
		}

		// A request from the agent (has both method and id) must be answered.
		if (typeof message.method === "string" && message.id !== undefined) {
			this.handleAgentRequest(message);
			return;
		}

		if (typeof message.method === "string") {
			this.handleNotification(message);
			return;
		}

		const id = message.id;
		if (typeof id !== "number") return;
		const entry = this.pending.get(id);
		if (!entry) return;
		this.pending.delete(id);
		clearTimeout(entry.timer);

		const error = message.error as { code?: number; message?: string } | undefined;
		if (error) {
			entry.reject(new AcpError("response", error.message ?? "unknown ACP error", error.code));
			return;
		}
		entry.resolve(message.result);
	}

	/**
	 * The agent asking us to do something (edit files, run commands, approve an
	 * action). This client advertises no client capabilities, so `fs/*` and
	 * `terminal/*` are always refused; permission requests go to the configured
	 * handler and are refused by default.
	 */
	private handleAgentRequest(message: Record<string, unknown>): void {
		const id = message.id;
		const method = String(message.method);
		if (method === "session/request_permission") {
			const params = (message.params ?? {}) as Record<string, unknown>;
			const request: PermissionRequest = {
				sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
				toolCall: (params.toolCall ?? {}) as Record<string, unknown>,
				options: Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [],
			};
			let result: unknown;
			try {
				result = this.options.onPermissionRequest?.(request);
			} catch (error) {
				this.log(`permission handler failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			this.write({
				jsonrpc: "2.0",
				id,
				result: result ?? { outcome: { outcome: "cancelled" } },
			});
			return;
		}
		this.log(`refused agent request: ${method}`);
		this.write({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `pi-junie-provider does not implement ${method}` },
		});
	}

	private handleNotification(message: Record<string, unknown>): void {
		const method = String(message.method);
		const params = (message.params ?? {}) as Record<string, unknown>;

		if (method !== "session/update") {
			this.log(`notification: ${method}`);
			return;
		}

		const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
		const update = (params.update ?? {}) as AcpUpdate;
		if (!sessionId) return;

		for (const handler of this.listeners.get(sessionId) ?? []) {
			try {
				handler(update);
			} catch (error) {
				this.log(`update handler failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	private write(payload: unknown): void {
		const child = this.child;
		if (!child?.stdin || child.stdin.destroyed) {
			throw new AcpError("write", "junie acp process is not running");
		}
		child.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
		this.start();
		const id = this.nextId++;
		const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;

		return new Promise<unknown>((resolve, reject) => {
			if (signal?.aborted) {
				reject(new AcpError(method, "aborted"));
				return;
			}

			const onAbort = () => {
				const entry = this.pending.get(id);
				if (!entry) return;
				this.pending.delete(id);
				clearTimeout(entry.timer);
				entry.reject(new AcpError(method, "aborted"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			const timer = setTimeout(() => {
				this.pending.delete(id);
				signal?.removeEventListener("abort", onAbort);
				reject(new AcpError(method, `timed out after ${Math.round(timeoutMs / 1000)}s`));
			}, timeoutMs);
			timer.unref?.();

			this.pending.set(id, {
				resolve: (value) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(value);
				},
				reject: (error) => {
					signal?.removeEventListener("abort", onAbort);
					reject(error);
				},
				timer,
			});

			try {
				this.write({ jsonrpc: "2.0", id, method, params });
			} catch (error) {
				this.pending.delete(id);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	async initialize(): Promise<void> {
		if (this.initPromise) return this.initPromise;
		this.initPromise = (async () => {
			await this.request("initialize", {
				protocolVersion: 1,
				clientCapabilities: {},
			});
		})();
		try {
			await this.initPromise;
		} catch (error) {
			this.initPromise = null;
			throw error;
		}
		return this.initPromise;
	}

	/** Open a fresh conversation in `cwd`, optionally with MCP servers for this session. */
	async newSession(cwd: string, mcpServers: AcpMcpServer[] = []): Promise<string> {
		await this.initialize();
		const result = (await this.request("session/new", { cwd, mcpServers })) as {
			sessionId?: string;
		};
		if (!result?.sessionId) throw new AcpError("session/new", "no sessionId in response");
		return result.sessionId;
	}

	/** Pick the underlying Junie model for this session. */
	async setModel(sessionId: string, modelId: string): Promise<void> {
		await this.request("session/set_model", { sessionId, modelId });
	}

	/** Set a session config option such as `mode` or `brave_mode`. */
	async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
		await this.request("session/set_config_option", { sessionId, configId, value });
	}

	async prompt(
		sessionId: string,
		prompt: Array<Record<string, unknown>>,
		handlers: PromptHandlers = {},
	): Promise<AcpPromptResult> {
		const { onUpdate, onCost, signal } = handlers;
		const listener: AcpUpdateHandler = (update) => {
			if (update.sessionUpdate === "usage_update") {
				const cost = update.cost as { amount?: unknown; currency?: unknown } | undefined;
				if (cost && typeof cost.amount === "number") {
					onCost?.({ amount: cost.amount, currency: String(cost.currency ?? "USD") });
				}
			}
			onUpdate?.(update);
		};

		const bucket = this.listeners.get(sessionId) ?? new Set<AcpUpdateHandler>();
		bucket.add(listener);
		this.listeners.set(sessionId, bucket);

		const onAbort = () => {
			void this.cancel(sessionId);
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		try {
			const result = (await this.request("session/prompt", { sessionId, prompt }, signal)) as
				| AcpPromptResult
				| undefined;
			return {
				stopReason: typeof result?.stopReason === "string" ? result.stopReason : "end_turn",
				usage: result?.usage,
			};
		} finally {
			signal?.removeEventListener("abort", onAbort);
			bucket.delete(listener);
			if (bucket.size === 0) this.listeners.delete(sessionId);
		}
	}

	/** Ask Junie to stop working on the current turn. Best effort, never throws. */
	async cancel(sessionId: string): Promise<void> {
		try {
			this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
			await new Promise((resolve) => setTimeout(resolve, CANCEL_GRACE_MS));
		} catch {
			// The process is already gone; nothing to cancel.
		}
	}

	/**
	 * Drop a session so pi turns do not accumulate in ~/.junie/sessions.
	 * Junie may not support this method; failures are ignored.
	 */
	async deleteSession(sessionId: string): Promise<void> {
		try {
			await this.request("session/delete", { sessionId });
		} catch {
			// Optional in the protocol.
		}
	}

	dispose(): void {
		this.disposed = true;
		this.failAll(new AcpError("dispose", "junie acp client disposed"));
		this.reader?.close();
		this.reader = null;
		const child = this.child;
		this.child = null;
		if (!child) return;
		try {
			child.stdin?.end();
			child.kill("SIGTERM");
		} catch {
			// ignore
		}
		setTimeout(() => {
			try {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			} catch {
				// ignore
			}
		}, 2_000).unref?.();
	}
}
