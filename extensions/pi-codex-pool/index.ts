/**
 * pi-codex-pool — multiple ChatGPT (Codex) accounts behind one `openai-codex` provider.
 *
 * pi supports one credential per provider, so it cannot rotate several ChatGPT
 * accounts on its own. This extension overrides the built-in `openai-codex`
 * provider with one that resolves auth per request from its own account pool and
 * fails over to the next account inside the same request when the current one is
 * rate/usage limited.
 *
 * Commands: `/codex` (menu + status), `/codex add|list|use|next|remove|auto|resend|refresh|reset`.
 * State: `<agent dir>/codex-pool.json`.
 *
 * See README.md for behavior, limits, and the auto-resend caveat.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AuthEvent,
	AuthPrompt,
	ImageContent,
	Model,
	Provider,
	ProviderStreams,
	SimpleStreamOptions,
	StreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	accountLabel,
	CODEX_PROVIDER_ID,
	cooldownRemainingMs,
	decodeAccessToken,
	dropStoredCodexCredential,
	findAccount,
	isHealthy,
	loadState,
	mutateState,
	nextAvailableAt,
	parseResetWindowMs,
	pickAccount,
	RATE_LIMIT_COOLDOWN_MS,
	readStoredCodexCredential,
	TOKEN_REFRESH_SKEW_MS,
	upsertCredential,
	USAGE_LIMIT_COOLDOWN_MS,
	type CodexAccount,
} from "./store.ts";

/** Upper bound of accounts tried inside one request. */
const MAX_FAILOVER_ATTEMPTS = 8;
/** Cooldown applied when an account's refresh token is rejected. */
const AUTH_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
/** Minimum gap between two "switched account" notifications. */
const SWITCH_NOTICE_THROTTLE_MS = 5_000;

type FailureKind = "quota" | "rate" | "auth" | "aborted" | "other";

const QUOTA_PATTERN =
	/usage.?limit|usage_limit_reached|usage_not_included|quota|insufficient_quota|out of budget|billing|not included in your plan|subscription/i;
const RATE_PATTERN = /rate.?limit|too many requests|slow_down|rate increased too quickly|(?<![a-z0-9])429(?![a-z0-9])/i;
const AUTH_PATTERN =
	/(?<![a-z0-9])(?:401|403)(?![a-z0-9])|unauthori[sz]ed|forbidden|invalid_grant|no api key for provider|failed to extract accountid|invalid token|token (?:has )?(?:expired|is invalid|revoked)|sign in again/i;

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let activeCtx: ExtensionContext | undefined;
let baseOAuth: NonNullable<Provider["auth"]["oauth"]> | undefined;

/** Last user prompt, replayed by auto-resend. */
let lastUserPrompt: { text: string; images?: ImageContent[] } | undefined;
/** Set when a run ended with a failure that a different account could survive. */
let pendingFailure: { kind: FailureKind; message: string; at: number } | undefined;
/** Consecutive automatic re-sends since the last successful response. */
let resumeAttempts = 0;
let resumeTimer: ReturnType<typeof setTimeout> | undefined;
/** Bumped whenever a new user run starts, so stale timers do not fire. */
let runGeneration = 0;
/** True while the current run was started by auto-resend. */
let expectingResend = false;
let lastAnnouncedId: string | undefined;
let lastAnnounceAt = 0;
let lastStatusAt = 0;

const refreshInFlight = new Map<string, Promise<CodexAccount>>();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const DEBUG = process.env.PI_CODEX_POOL_DEBUG === "1";

/** Opt-in tracing to /tmp/pi-codex-pool.log (PI_CODEX_POOL_DEBUG=1). */
function debug(...parts: unknown[]): void {
	if (!DEBUG) return;
	try {
		appendFileSync("/tmp/pi-codex-pool.log", `${new Date().toISOString()} ${parts.map(String).join(" ")}\n`);
	} catch {
		// Tracing must never break a request.
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function formatDuration(ms: number): string {
	const clamped = Math.max(0, ms);
	const minutes = Math.round(clamped / 60_000);
	if (minutes < 1) return "<1m";
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h`;
	return `${Math.round(hours / 24)}d`;
}

function notify(message: string, type: "info" | "warning" | "error" = "info"): void {
	activeCtx?.ui.notify(message, type);
}

type UsageWindow = { used_percent?: number; limit_window_seconds?: number };
const usageCache = new Map<string, { at: number; label: string }>();

function usageLabel(limits?: { primary_window?: UsageWindow; secondary_window?: UsageWindow }): string {
	const windows = [limits?.primary_window, limits?.secondary_window];
	function percent(seconds: number, fallback: number): string {
		const window = windows.find((entry) => entry?.limit_window_seconds === seconds)
			?? (windows[fallback]?.limit_window_seconds == null ? windows[fallback] : undefined);
		const used = window?.used_percent;
		return typeof used === "number" && Number.isFinite(used) ? `${Math.round(used)}%` : "—";
	}
	return `5h ${percent(18000, 0)} · wk ${percent(604800, 1)}`;
}

async function refreshUsage(account: CodexAccount): Promise<void> {
	if (account.expires <= Date.now()) return;
	const cached = usageCache.get(account.id);
	if (cached && Date.now() - cached.at < 60_000) return;
	const entry = { at: Date.now(), label: cached?.label ?? usageLabel() };
	usageCache.set(account.id, entry);
	try {
		const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
			headers: {
				Authorization: `Bearer ${account.access}`,
				...(account.accountId ? { "ChatGPT-Account-Id": account.accountId } : {}),
			},
			signal: AbortSignal.timeout(5000),
		});
		if (!response.ok) throw new Error();
		const data = await response.json() as { rate_limit?: { primary_window?: UsageWindow; secondary_window?: UsageWindow } };
		entry.label = usageLabel(data.rate_limit);
	} catch {
		// Usage is informational; a failed lookup must not trigger account rotation.
		entry.label = usageLabel();
	}
	updateStatus();
}

function updateStatus(): void {
	if (!activeCtx) return;
	const state = loadState();
	if (state.accounts.length === 0) {
		activeCtx.ui.setStatus("codex-pool", undefined);
		return;
	}
	const active = state.accounts.find((account) => account.id === state.activeId) ?? pickAccount(state);
	const limited = active && !isHealthy(active) ? " ⏳" : "";
	const label = active ? accountLabel(active) : "no account";
	if (active) void refreshUsage(active);
	const usage = active ? ` · ${usageCache.get(active.id)?.label ?? usageLabel()}` : "";
	activeCtx.ui.setStatus("codex-pool", `codex ${label}${limited}${usage} · ${state.accounts.length} acct`);
}

function announceSwitch(fromId: string | undefined, toId: string | undefined, reason: string): void {
	if (!toId || toId === fromId) return;
	// No previous active account (first pick, or the pool had no healthy account):
	// nothing was switched away from, so only refresh the footer.
	if (!fromId) {
		updateStatus();
		return;
	}
	const now = Date.now();
	if (toId === lastAnnouncedId && now - lastAnnounceAt < SWITCH_NOTICE_THROTTLE_MS) return;
	lastAnnouncedId = toId;
	lastAnnounceAt = now;
	const account = loadState().accounts.find((entry) => entry.id === toId);
	notify(`Codex → ${account ? accountLabel(account) : toId} (${reason})`, "warning");
	updateStatus();
}

function classifyFailure(message: AssistantMessage | undefined, status?: number): FailureKind {
	if (!message) return "other";
	if (message.stopReason === "aborted") return "aborted";
	if (message.stopReason !== "error") return "other";
	const text = message.errorMessage ?? "";
	if (QUOTA_PATTERN.test(text)) return "quota";
	if (status === 429) return "rate";
	if (RATE_PATTERN.test(text)) return "rate";
	if (status === 401 || status === 403) return "auth";
	if (AUTH_PATTERN.test(text)) return "auth";
	return "other";
}

function isFailoverWorthy(kind: FailureKind): boolean {
	return kind === "quota" || kind === "rate" || kind === "auth";
}

function failureMessage(model: Model<any>, error: unknown): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: errorText(error),
		timestamp: Date.now(),
	};
}

function openBrowser(url: string): void {
	const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
	const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore" });
		child.on("error", () => undefined);
		child.unref();
	} catch {
		// Opening a browser is best effort; the URL is also printed.
	}
}

// ---------------------------------------------------------------------------
// Account acquisition and failure bookkeeping
// ---------------------------------------------------------------------------

async function setCooldown(accountId: string, until: number, reason?: string): Promise<void> {
	const previousActive = loadState().activeId;
	await mutateState((state) => {
		const account = state.accounts.find((entry) => entry.id === accountId);
		if (!account) return;
		account.exhaustedUntil = Math.max(account.exhaustedUntil ?? 0, until);
		if (reason) {
			account.lastError = reason;
			account.lastErrorAt = Date.now();
		}
		if (state.autoSwitch && state.activeId === accountId) {
			state.activeId = pickAccount(state)?.id;
		}
	});
	const nextActive = loadState().activeId;
	if (nextActive !== previousActive) announceSwitch(previousActive, nextActive, "account bị giới hạn");
	else updateStatus();
}

async function refreshAccount(accountId: string, signal?: AbortSignal): Promise<CodexAccount> {
	const running = refreshInFlight.get(accountId);
	if (running) return running;
	if (!baseOAuth) throw new Error("Codex OAuth flow is not available");
	const task = (async () => {
		const account = loadState().accounts.find((entry) => entry.id === accountId);
		if (!account) throw new Error(`Unknown Codex account ${accountId}`);
		try {
			const credential = await baseOAuth!.refresh(
				{ type: "oauth", access: account.access, refresh: account.refresh, expires: account.expires },
				signal ?? AbortSignal.timeout(30_000),
			);
			return await mutateState((state) => {
				const entry = state.accounts.find((candidate) => candidate.id === accountId);
				if (!entry) throw new Error(`Codex account ${accountId} disappeared while refreshing`);
				entry.access = credential.access;
				entry.refresh = credential.refresh;
				entry.expires = credential.expires;
				entry.lastError = undefined;
				entry.lastErrorAt = undefined;
				return { ...entry };
			});
		} catch (error) {
			const message = errorText(error);
			await mutateState((state) => {
				const entry = state.accounts.find((candidate) => candidate.id === accountId);
				if (!entry) return;
				entry.lastError = `refresh: ${message}`;
				entry.lastErrorAt = Date.now();
			});
			throw error;
		} finally {
			refreshInFlight.delete(accountId);
		}
	})();
	refreshInFlight.set(accountId, task);
	return task;
}

async function ensureFresh(account: CodexAccount, signal?: AbortSignal): Promise<CodexAccount> {
	if (account.expires - TOKEN_REFRESH_SKEW_MS > Date.now()) return account;
	return refreshAccount(account.id, signal);
}

/**
 * Resolve the account for the next request: healthy, preferably the sticky active
 * one, refreshed when the access token is about to expire.
 */
async function acquireAccount(
	options: { exclude?: ReadonlySet<string>; signal?: AbortSignal; stickyOnly?: boolean } = {},
): Promise<CodexAccount | undefined> {
	const attempted = new Set(options.exclude ?? []);
	for (let guard = 0; guard < MAX_FAILOVER_ATTEMPTS; guard++) {
		options.signal?.throwIfAborted();
		const state = loadState();
		let account: CodexAccount | undefined = options.stickyOnly
			? state.accounts.find((entry) => entry.id === state.activeId)
			: pickAccount(state, attempted);
		if (account && options.stickyOnly && !isHealthy(account)) account = undefined;
		if (!account && attempted.size === 0 && !options.stickyOnly) {
			// Every account is cooling down. Use the one that frees up soonest so the
			// provider still returns its real limit error (with a reset hint).
			account = [...state.accounts]
				.filter((entry) => !attempted.has(entry.id))
				.sort((a, b) => (a.exhaustedUntil ?? 0) - (b.exhaustedUntil ?? 0))[0];
		}
		if (!account) return undefined;
		attempted.add(account.id);
		debug("acquire", accountLabel(account), "fresh?", account.expires - Date.now(), "sticky", !!options.stickyOnly);
		try {
			const ready = await ensureFresh(account, options.signal);
			debug("acquire ready", accountLabel(ready));
			const previousActive = state.activeId;
			await mutateState((current) => {
				const entry = current.accounts.find((candidate) => candidate.id === ready.id);
				if (!entry) return;
				entry.lastUsedAt = Date.now();
				current.activeId = entry.id;
			});
			if (ready.id !== previousActive) announceSwitch(previousActive, ready.id, "chọn account khả dụng");
			return ready;
		} catch (error) {
			// Refresh failed: cool the account down and move on to the next one.
			await setCooldown(account.id, Date.now() + AUTH_FAILURE_COOLDOWN_MS, errorText(error));
		}
	}
	return undefined;
}

/**
 * Apply the cooldown for a failed attempt.
 *
 * Returns true when the account's access token was refreshed successfully, in
 * which case the same account can be retried right away.
 */
async function recordFailure(account: CodexAccount, kind: FailureKind, message: string | undefined): Promise<boolean> {
	if (kind === "quota") {
		const until = Date.now() + (parseResetWindowMs(message) ?? USAGE_LIMIT_COOLDOWN_MS);
		await setCooldown(account.id, until, message);
		return false;
	}
	if (kind === "rate") {
		const until = Date.now() + (parseResetWindowMs(message) ?? RATE_LIMIT_COOLDOWN_MS);
		await setCooldown(account.id, until, message);
		return false;
	}
	if (kind === "auth") {
		// A rejected access token is usually just stale: refresh it and retry this
		// account before spending another account's quota.
		await mutateState((state) => {
			const entry = state.accounts.find((candidate) => candidate.id === account.id);
			if (!entry) return;
			entry.expires = Math.min(entry.expires, Date.now());
			entry.lastError = message;
			entry.lastErrorAt = Date.now();
		});
		try {
			await refreshAccount(account.id);
			return true;
		} catch (error) {
			await setCooldown(account.id, Date.now() + AUTH_FAILURE_COOLDOWN_MS, errorText(error));
		}
	}
	return false;
}

/**
 * Mark the sticky active account after a terminal failure that never reached the
 * failover loop (for example an error in the middle of a stream). Accounts that
 * are already cooling down keep their longer deadline.
 */
async function coolDownActive(kind: FailureKind, message: string): Promise<void> {
	const state = loadState();
	const account = state.accounts.find((entry) => entry.id === state.activeId) ?? pickAccount(state);
	if (!account || !isHealthy(account)) return;
	await recordFailure(account, kind, message);
}

// ---------------------------------------------------------------------------
// Streaming with transparent failover
// ---------------------------------------------------------------------------

type AnyStreamOptions = (StreamOptions & SimpleStreamOptions) | undefined;

/**
 * Stream from the first usable account; when the request dies before any content
 * arrived (usage limit, rate limit, revoked token) retry it on the next account.
 * Once content has been forwarded a failure cannot be retried transparently, so
 * it is passed through unchanged.
 */
function streamWithFailover(
	kind: "stream" | "simple",
	baseApi: ProviderStreams,
	model: Model<any>,
	context: TranscriptContext,
	options: AnyStreamOptions,
) {
	const out = createAssistantMessageEventStream();
	// With auto-switch off the sticky active account is used and a failure is final.
	const autoSwitch = loadState().autoSwitch;
	const maxAttempts = autoSwitch ? MAX_FAILOVER_ATTEMPTS : 1;
	void (async () => {
		const attempted = new Set<string>();
		let lastFailure: AssistantMessage | undefined;
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			if (options?.signal?.aborted) {
				lastFailure = { ...failureMessage(model, new Error("Request was aborted")), stopReason: "aborted" };
				break;
			}
			let account: CodexAccount | undefined;
			try {
				account = await acquireAccount({ exclude: attempted, signal: options?.signal, stickyOnly: !autoSwitch });
			} catch (error) {
				lastFailure = failureMessage(model, error);
				break;
			}
			if (!account) break;
			attempted.add(account.id);
			debug("attempt", attempt, "account", accountLabel(account));

			let responseStatus: number | undefined;
			let responseHeaders: Record<string, string> | undefined;
			const innerOptions = {
				...options,
				apiKey: account.access,
				// Failover attempts (and retries after a token refresh) use the stateless
				// SSE transport: the WebSocket carries per-account continuation state, and
				// its socket would survive on a session key pi does not clean up.
				...(attempt === 0 ? {} : { transport: "sse" as const }),
				onResponse: async (response: { status: number; headers: Record<string, string> }, reported: Model<any>) => {
					responseStatus = response.status;
					responseHeaders = response.headers;
					await options?.onResponse?.(response, reported);
				},
			};
			debug("inner start", kind, "sessionId", innerOptions.sessionId, "transport", innerOptions.transport ?? "auto");
			const inner =
				kind === "stream"
					? baseApi.stream(model, context, innerOptions)
					: baseApi.streamSimple(model, context, innerOptions);
			void inner.result().catch(() => undefined);

			const buffered: AssistantMessageEvent[] = [];
			let forwarded = false;
			let failure: AssistantMessage | undefined;
			try {
				let eventCount = 0;
				for await (const event of inner) {
					if (eventCount++ < 6) debug("inner event", event.type);
					if (event.type === "error") {
						debug("inner error", event.error?.errorMessage ?? event.reason);
						failure = event.error;
						break;
					}
					if (!forwarded) {
						if (event.type === "start") {
							// Keep only the newest start event; a retry must not emit two.
							buffered[0] = event;
							continue;
						}
						for (const pending of buffered) out.push(pending);
						buffered.length = 0;
						forwarded = true;
					}
					out.push(event);
				}
			} catch (error) {
				failure = failureMessage(model, error);
			}

			if (forwarded) {
				out.end();
				return;
			}
			if (!failure) failure = failureMessage(model, new Error("Codex stream ended before producing content"));
			debug("attempt done", "forwarded", forwarded, "failure", failure.errorMessage, "status", responseStatus);
			if (responseStatus === 429 || responseStatus === 401 || responseStatus === 403) {
				const hint = responseHeaders?.["retry-after"];
				if (failure.stopReason === "error" && !failure.errorMessage) failure.errorMessage = `HTTP ${responseStatus}`;
				if (hint && !parseResetWindowMs(failure.errorMessage)) failure.errorMessage += ` (retry after ${hint}s)`;
			}
			lastFailure = failure;
			const failureKind = classifyFailure(failure, responseStatus);
			const refreshed = await recordFailure(account, failureKind, failure.errorMessage);
			debug("classify", failureKind, "refreshed?", refreshed, "status", responseStatus);
			if (!isFailoverWorthy(failureKind)) break;
			// The token was refreshed: retry the same account instead of excluding it.
			if (refreshed) attempted.delete(account.id);
		}
		const finalError = lastFailure ?? failureMessage(model, new Error(noAccountMessage()));
		out.push({ type: "error", reason: finalError.stopReason === "aborted" ? "aborted" : "error", error: finalError });
		out.end();
	})().catch((error: unknown) => {
		out.push({ type: "error", reason: "error", error: failureMessage(model, error) });
		out.end();
	});
	return out;
}

function noAccountMessage(): string {
	const state = loadState();
	if (state.accounts.length === 0) return "Chưa có Codex account nào. Chạy /codex add để đăng nhập.";
	const soonest = nextAvailableAt(state);
	const wait = soonest === undefined ? "" : ` Thử lại sau ~${formatDuration(soonest - Date.now())}.`;
	return `Tất cả Codex account đang bị giới hạn.${wait}`;
}

// ---------------------------------------------------------------------------
// Provider construction
// ---------------------------------------------------------------------------

function buildProvider(): Provider {
	// The pi-ai built-in codex provider gives us the model catalog, endpoint, and
	// OAuth flow; only auth resolution and streaming are replaced.
	const baseProvider = builtinProviders().find((candidate) => candidate.id === CODEX_PROVIDER_ID);
	if (!baseProvider) throw new Error(`pi-ai does not provide the ${CODEX_PROVIDER_ID} provider`);
	baseOAuth = baseProvider.auth.oauth;
	const baseApi = { stream: baseProvider.stream, streamSimple: baseProvider.streamSimple };

	const streams: ProviderStreams = {
		stream: (model, context, options) => streamWithFailover("stream", baseApi, model, context, options as AnyStreamOptions),
		streamSimple: (model, context, options) =>
			streamWithFailover("simple", baseApi, model, context, options as AnyStreamOptions),
	};

	const auth: Provider["auth"] = {
		apiKey: {
			name: "Codex account pool",
			async check() {
				// Report configured even while every account is cooling down, so the codex
				// models stay selectable and the provider can return its real limit error.
				const state = loadState();
				return state.accounts.length > 0
					? { type: "api_key" as const, source: `codex pool (${state.accounts.length})` }
					: undefined;
			},
			async resolve({ signal }) {
				const account = await acquireAccount({ signal });
				if (!account) throw new Error(noAccountMessage());
				return { auth: { apiKey: account.access }, source: `codex ${accountLabel(account)}` };
			},
		},
	};

	if (baseOAuth) {
		auth.oauth = {
			name: baseOAuth.name,
			isSubscription: baseOAuth.isSubscription,
			loginLabel: baseOAuth.loginLabel,
			async login(interaction, options) {
				const credential = await baseOAuth!.login(interaction, options);
				await rememberCredential(credential);
				return credential;
			},
			async refresh(credential, signal) {
				const next = await baseOAuth!.refresh(credential, signal);
				await rememberCredential(next);
				return next;
			},
			async toAuth(credential) {
				// The pool, not the single credential pi stored, decides the account.
				const account = await acquireAccount({
					signal: AbortSignal.timeout(30_000),
					stickyOnly: !loadState().autoSwitch,
				}).catch(() => undefined);
				return { apiKey: account?.access ?? credential.access };
			},
		};
	}

	return createProvider({
		id: baseProvider.id,
		name: baseProvider.name,
		baseUrl: baseProvider.baseUrl,
		headers: baseProvider.headers,
		models: baseProvider.getAllModels?.() ?? baseProvider.getModels(),
		api: streams,
		auth,
	});
}

async function rememberCredential(credential: { access: string; refresh: string; expires: number }): Promise<CodexAccount> {
	const account = await mutateState((state) => upsertCredential(state, credential));
	updateStatus();
	return account;
}

// ---------------------------------------------------------------------------
// Login / migration
// ---------------------------------------------------------------------------

async function addAccountInteractive(ctx: ExtensionContext): Promise<CodexAccount | undefined> {
	if (!baseOAuth) {
		notify("Codex OAuth flow không khả dụng trong bản pi này.", "error");
		return undefined;
	}
	if (!ctx.hasUI) {
		notify("/codex add cần chế độ tương tác (TUI hoặc RPC).", "error");
		return undefined;
	}
	const interaction = {
		signal: new AbortController().signal,
		async prompt(prompt: AuthPrompt) {
			const dialogOptions = prompt.signal ? { signal: prompt.signal } : undefined;
			if (prompt.type === "select") {
				const options = prompt.options;
				const labels = options.map((option) =>
					option.description ? `${option.label} — ${option.description}` : option.label,
				);
				const choice = await ctx.ui.select(prompt.message, labels, dialogOptions);
				const index = choice === undefined ? -1 : labels.indexOf(choice);
				if (index < 0) throw new Error("Đăng nhập đã huỷ");
				return options[index]!.id;
			}
			const value = await ctx.ui.input(prompt.message, prompt.placeholder, dialogOptions);
			if (value === undefined) throw new Error("Đăng nhập đã huỷ");
			return value;
		},
		notify(event: AuthEvent) {
			if (event.type === "auth_url") {
				notify(`Mở link để đăng nhập ChatGPT: ${event.url}`, "info");
				openBrowser(event.url);
			} else if (event.type === "device_code") {
				notify(`Vào ${event.verificationUri} và nhập code: ${event.userCode}`, "info");
				openBrowser(event.verificationUri);
			} else if (event.type === "info") {
				notify(event.message, "info");
			} else if (event.type === "progress") {
				notify(event.message, "info");
			}
		},
	};

	const credential = await baseOAuth.login(interaction, { agentName: "pi" });
	const account = await rememberCredential(credential);
	await mutateState((state) => {
		if (!state.activeId && state.accounts.some((candidate) => candidate.id === account.id)) state.activeId = account.id;
	});
	notify(`Đã thêm Codex account ${accountLabel(account)}.`, "info");
	updateStatus();
	return account;
}

/**
 * Move the credential pi stores for `openai-codex` into the pool and delete it,
 * so pi never resolves (and refreshes) a single stale credential behind the
 * pool's back. This is what makes account #1 work without a fresh login.
 */
async function migrateStoredCredential(): Promise<{ added: boolean; label: string } | undefined> {
	const stored = readStoredCodexCredential();
	if (!stored) return undefined;
	const claims = decodeAccessToken(stored.access);
	if (!claims?.accountId) return undefined;
	const existed = loadState().accounts.some((account) => account.id === claims.accountId);
	const account = await mutateState((state) => upsertCredential(state, stored));
	dropStoredCodexCredential();
	return { added: !existed, label: accountLabel(account) };
}

// ---------------------------------------------------------------------------
// Auto-resend
// ---------------------------------------------------------------------------

function clearResumeTimer(): void {
	if (resumeTimer !== undefined) {
		clearTimeout(resumeTimer);
		resumeTimer = undefined;
	}
}

function buildResendContent(prompt: { text: string; images?: ImageContent[] }): string | (ImageContent | { type: "text"; text: string })[] {
	if (!prompt.images || prompt.images.length === 0) return prompt.text;
	return [{ type: "text", text: prompt.text }, ...prompt.images];
}

function sendResend(pi: ExtensionAPI, reason: string): void {
	const prompt = lastUserPrompt;
	if (!prompt) return;
	expectingResend = true;
	notify(`Tự gửi lại prompt bằng ${reason}.`, "info");
	pi.sendUserMessage(buildResendContent(prompt), { expandPromptTemplates: false });
}

function planResume(): { account?: CodexAccount; waitMs?: number; soonest?: number } {
	const state = loadState();
	const now = Date.now();
	const account = pickAccount(state, undefined, now);
	if (account) return { account };
	const soonest = nextAvailableAt(state, now);
	if (soonest === undefined) return {};
	const waitMs = soonest - now;
	return waitMs <= state.maxResendWaitMs ? { waitMs, soonest } : { soonest };
}

function handleResume(pi: ExtensionAPI): void {
	const state = loadState();
	// Resending only helps when another account can take over.
	if (!state.autoSwitch || !state.autoResend || !pendingFailure || !lastUserPrompt) return;
	if (resumeAttempts >= state.maxAutoResends) {
		pendingFailure = undefined;
		notify(`Đã tự gửi lại ${resumeAttempts} lần; dừng auto-resend.`, "warning");
		return;
	}
	const plan = planResume();
	if (plan.account) {
		resumeAttempts++;
		pendingFailure = undefined;
		sendResend(pi, accountLabel(plan.account));
		return;
	}
	if (plan.waitMs !== undefined && plan.waitMs > 0) {
		const generation = runGeneration;
		clearResumeTimer();
		resumeTimer = setTimeout(() => {
			resumeTimer = undefined;
			if (generation !== runGeneration || !pendingFailure || !activeCtx?.isIdle()) return;
			const retry = planResume();
			if (!retry.account) {
				notify(`Codex pool vẫn bị giới hạn; chưa gửi lại prompt.`, "warning");
				return;
			}
			resumeAttempts++;
			pendingFailure = undefined;
			sendResend(pi, accountLabel(retry.account));
		}, Math.max(1_000, plan.waitMs));
		notify(
			`Tất cả Codex account đang bị giới hạn; sẽ tự gửi lại prompt sau ~${formatDuration(plan.waitMs)}.`,
			"warning",
		);
		return;
	}
	pendingFailure = undefined;
	const soonest = plan.soonest;
	notify(
		soonest === undefined
			? "Codex pool không còn account khả dụng."
			: `Tất cả Codex account bị giới hạn; sớm nhất mở lại sau ~${formatDuration(soonest - Date.now())}.`,
		"error",
	);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function statusLines(): string[] {
	const state = loadState();
	if (state.accounts.length === 0) {
		return ["Codex pool: chưa có account. Chạy /codex add để đăng nhập ChatGPT."];
	}
	const lines = [
		`Codex pool: ${state.accounts.length} account · auto-switch ${state.autoSwitch ? "on" : "off"} · auto-resend ${
			state.autoResend ? `on (${state.maxAutoResends})` : "off"
		}`,
	];
	const now = Date.now();
	state.accounts.forEach((account, index) => {
		const mark = account.id === state.activeId ? "●" : "○";
		const cooldown = isHealthy(account, now) ? "" : ` · hết hạn mức ~${formatDuration(cooldownRemainingMs(account, now))}`;
		const used = account.lastUsedAt ? ` · dùng ${formatDuration(now - account.lastUsedAt)} trước` : " · chưa dùng";
		const expiry = account.expires > now ? "" : " · token cần refresh";
		const usage = account.id === state.activeId ? ` · ${usageCache.get(account.id)?.label ?? usageLabel()}` : "";
		lines.push(`  ${index + 1}. ${mark} ${accountLabel(account)}${usage}${cooldown}${used}${expiry}`);
	});
	return lines;
}

function printStatus(ctx: ExtensionContext): void {
	updateStatus();
	for (const line of statusLines()) notify(line, "info");
}

async function switchTo(key: string): Promise<void> {
	const state = loadState();
	const account = findAccount(state, key);
	if (!account) {
		notify(`Không tìm thấy account "${key}". Xem /codex list.`, "error");
		return;
	}
	try {
		await ensureFresh(account);
	} catch (error) {
		notify(`Refresh token thất bại: ${errorText(error)}`, "warning");
	}
	const previousActive = loadState().activeId;
	await mutateState((current) => {
		const entry = current.accounts.find((candidate) => candidate.id === account.id);
		if (!entry) return;
		entry.exhaustedUntil = undefined;
		current.activeId = entry.id;
	});
	announceSwitch(previousActive, account.id, "chọn tay");
	notify(`Codex đang dùng ${accountLabel(account)}.`, "info");
	updateStatus();
}

async function removeAccount(key: string, ctx: ExtensionContext): Promise<void> {
	const account = findAccount(loadState(), key);
	if (!account) {
		notify(`Không tìm thấy account "${key}".`, "error");
		return;
	}
	if (ctx.hasUI) {
		const confirmed = await ctx.ui.confirm("Xoá Codex account", `Xoá ${accountLabel(account)} khỏi pool?`);
		if (!confirmed) return;
	}
	const previousActive = loadState().activeId;
	await mutateState((state) => {
		state.accounts = state.accounts.filter((entry) => entry.id !== account.id);
		if (state.activeId === account.id) state.activeId = pickAccount(state)?.id;
	});
	notify(`Đã xoá ${accountLabel(account)}.`, "info");
	if (previousActive !== loadState().activeId) announceSwitch(previousActive, loadState().activeId, "account bị xoá");
	else updateStatus();
}

async function refreshAll(force: boolean): Promise<void> {
	const state = loadState();
	const targets = state.accounts.filter((account) => force || account.expires - TOKEN_REFRESH_SKEW_MS <= Date.now());
	if (targets.length === 0) {
		notify("Không có account nào cần refresh.", "info");
		return;
	}
	let ok = 0;
	for (const account of targets) {
		try {
			await refreshAccount(account.id);
			ok++;
		} catch (error) {
			notify(`Refresh ${accountLabel(account)} lỗi: ${errorText(error)}`, "warning");
		}
	}
	notify(`Đã refresh ${ok}/${targets.length} account.`, ok === targets.length ? "info" : "warning");
	updateStatus();
}

async function showMenu(ctx: ExtensionContext): Promise<void> {
	printStatus(ctx);
	const state = loadState();
	const actions: { label: string; run: () => Promise<void> | void }[] = [];
	if (state.accounts.length > 1) {
		actions.push({
			label: "Chuyển account…",
			run: async () => {
				const options = state.accounts.map(
					(account, index) => `${index + 1}. ${accountLabel(account)}${isHealthy(account) ? "" : " (hết hạn mức)"}`,
				);
				const choice = await ctx.ui.select("Chọn Codex account", options);
				if (choice === undefined) return;
				await switchTo(choice.split(".")[0]!);
			},
		});
	}
	actions.push({ label: "Thêm account (đăng nhập ChatGPT)", run: async () => void (await addAccountInteractive(ctx)) });
	actions.push({
		label: `Auto-switch: ${state.autoSwitch ? "on" : "off"} → ${state.autoSwitch ? "off" : "on"}`,
		run: async () => {
			await mutateState((current) => {
				current.autoSwitch = !current.autoSwitch;
			});
			notify(`auto-switch: ${loadState().autoSwitch ? "on" : "off"}`, "info");
			updateStatus();
		},
	});
	actions.push({
		label: `Auto-resend: ${state.autoResend ? "on" : "off"} → ${state.autoResend ? "off" : "on"}`,
		run: async () => {
			await mutateState((current) => {
				current.autoResend = !current.autoResend;
			});
			notify(`auto-resend: ${loadState().autoResend ? "on" : "off"}`, "info");
		},
	});
	if (state.accounts.length > 0) {
		actions.push({ label: "Refresh token tất cả", run: () => refreshAll(true) });
		actions.push({
			label: "Bỏ giới hạn (cooldown) tất cả",
			run: async () => {
				await mutateState((current) => {
					for (const account of current.accounts) account.exhaustedUntil = undefined;
				});
				notify("Đã bỏ cooldown cho mọi account.", "info");
				updateStatus();
			},
		});
		if (state.accounts.length > 1) {
			actions.push({
				label: "Xoá account…",
				run: async () => {
					const options = state.accounts.map((account, index) => `${index + 1}. ${accountLabel(account)}`);
					const choice = await ctx.ui.select("Xoá Codex account nào?", options);
					if (choice === undefined) return;
					await removeAccount(choice.split(".")[0]!, ctx);
				},
			});
		}
	}
	const choice = await ctx.ui.select("Codex pool", actions.map((action) => action.label));
	if (choice === undefined) return;
	await actions.find((action) => action.label === choice)?.run();
}

function parseToggle(value: string): boolean | undefined {
	const normalized = value.trim().toLowerCase();
	if (["on", "1", "true", "yes", "bật", "bat"].includes(normalized)) return true;
	if (["off", "0", "false", "no", "tắt", "tat"].includes(normalized)) return false;
	return undefined;
}

async function handleCommand(args: string, ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void> {
	activeCtx = ctx;
	const [rawSub, ...rest] = args.trim().split(/\s+/);
	const sub = (rawSub ?? "").toLowerCase();
	const restText = rest.join(" ").trim();

	switch (sub) {
		case "":
			if (ctx.hasUI) await showMenu(ctx);
			else printStatus(ctx);
			return;
		case "list":
		case "status":
			printStatus(ctx);
			return;
		case "add":
		case "login":
			await addAccountInteractive(ctx);
			return;
		case "use":
		case "switch":
			if (!restText) {
				printStatus(ctx);
				if (ctx.hasUI) await showMenu(ctx);
				return;
			}
			await switchTo(restText);
			return;
		case "next": {
			const state = loadState();
			const index = state.accounts.findIndex((account) => account.id === state.activeId);
			if (state.accounts.length < 2) {
				notify("Cần ít nhất 2 account để chuyển.", "warning");
				return;
			}
			const next = state.accounts[(index + 1 + state.accounts.length) % state.accounts.length];
			if (next) await switchTo(next.id);
			return;
		}
		case "remove":
		case "rm": {
			if (!restText) {
				if (ctx.hasUI) await showMenu(ctx);
				else notify("Dùng /codex remove <số|email>", "info");
				return;
			}
			await removeAccount(restText, ctx);
			return;
		}
		case "auto":
		case "autoswitch": {
			const toggle = parseToggle(restText);
			if (toggle === undefined) {
				notify(`auto-switch: ${loadState().autoSwitch ? "on" : "off"}`, "info");
				return;
			}
			await mutateState((state) => {
				state.autoSwitch = toggle;
			});
			notify(`auto-switch: ${toggle ? "on" : "off"}`, "info");
			return;
		}
		case "resend":
		case "autoresend": {
			const toggle = parseToggle(restText);
			if (toggle === undefined) {
				const state = loadState();
				notify(`auto-resend: ${state.autoResend ? "on" : "off"} (tối đa ${state.maxAutoResends} lần)`, "info");
				return;
			}
			await mutateState((state) => {
				state.autoResend = toggle;
			});
			resumeAttempts = 0;
			notify(`auto-resend: ${toggle ? "on" : "off"}`, "info");
			return;
		}
		case "refresh": {
			const target = restText ? findAccount(loadState(), restText) : undefined;
			if (target) {
				try {
					await refreshAccount(target.id);
					notify(`Đã refresh ${accountLabel(target)}.`, "info");
				} catch (error) {
					notify(`Refresh lỗi: ${errorText(error)}`, "error");
				}
				updateStatus();
				return;
			}
			await refreshAll(restText === "all" || restText === "force");
			return;
		}
		case "reset":
		case "clear": {
			const target = restText ? findAccount(loadState(), restText) : undefined;
			await mutateState((state) => {
				for (const account of state.accounts) {
					if (!target || account.id === target.id) {
						account.exhaustedUntil = undefined;
						account.lastError = undefined;
					}
				}
			});
			notify(target ? `Đã bỏ cooldown cho ${accountLabel(target)}.` : "Đã bỏ cooldown cho mọi account.", "info");
			updateStatus();
			return;
		}
		default:
			notify(
				`Lệnh con không hợp lệ: ${sub}\nDùng: /codex [list|add|use <n|email>|next|remove <n>|auto on|off|resend on|off|refresh [all]|reset]`,
				"error",
			);
	}
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI): void {
	try {
		pi.registerProvider(buildProvider());
	} catch (error) {
		notify(`pi-codex-pool: không đăng ký được provider: ${errorText(error)}`, "error");
	}

	pi.registerCommand("codex", {
		description: "Codex account pool: status, switch accounts, login, auto-switch/auto-resend",
		getArgumentCompletions: (prefix) => {
			const subcommands = [
				"list",
				"add",
				"use ",
				"next",
				"remove ",
				"auto on",
				"auto off",
				"resend on",
				"resend off",
				"refresh",
				"refresh all",
				"reset",
			];
			const matches = subcommands.filter((entry) => entry.startsWith(prefix));
			return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			await handleCommand(args, ctx, pi);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		try {
			const migrated = await migrateStoredCredential();
			if (migrated) {
				notify(
					`Đã nhập ${migrated.label} vào Codex pool và gỡ credential đơn lẻ khỏi auth.json` +
						` (từ giờ quản lý bằng /codex).`,
					"info",
				);
			}
		} catch (error) {
			notify(`pi-codex-pool: migrate credential lỗi: ${errorText(error)}`, "warning");
		}
		updateStatus();
		if (loadState().accounts.length === 0) {
			notify("Chưa có Codex account nào: chạy /codex add để đăng nhập ChatGPT.", "warning");
		}
	});

	pi.on("before_agent_start", (event) => {
		if (event.messageType !== "user") return;
		lastUserPrompt = { text: event.prompt, images: event.images };
		runGeneration++;
		if (expectingResend) {
			expectingResend = false;
			return;
		}
		// A real user turn: nothing to resume, and the retry budget starts over.
		pendingFailure = undefined;
		resumeAttempts = 0;
		clearResumeTimer();
	});

	pi.on("message_end", async (event, ctx) => {
		activeCtx = ctx;
		const message = event.message;
		if (message.role !== "assistant") return;
		if (message.stopReason !== "error") {
			// Successful response: the retry budget and any armed resume start over.
			pendingFailure = undefined;
			resumeAttempts = 0;
			clearResumeTimer();
			const now = Date.now();
			if (now - lastStatusAt > 30_000) {
				lastStatusAt = now;
				updateStatus();
			}
			return;
		}
		// Only Codex failures belong to this pool.
		if (message.provider !== CODEX_PROVIDER_ID) return;
		const kind = classifyFailure(message);
		if (kind === "quota" || kind === "rate" || kind === "auth") {
			pendingFailure = { kind, message: message.errorMessage ?? "", at: Date.now() };
			await coolDownActive(kind, message.errorMessage ?? kind);
			updateStatus();
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		activeCtx = ctx;
		if (event.aborted) {
			pendingFailure = undefined;
			clearResumeTimer();
			return;
		}
		handleResume(pi);
		updateStatus();
	});

	pi.on("session_shutdown", () => {
		clearResumeTimer();
		activeCtx = undefined;
	});
}
