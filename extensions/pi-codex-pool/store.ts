/**
 * Persistent store for the Codex (ChatGPT) account pool.
 *
 * pi keeps exactly one credential per provider in `auth.json`. This module keeps
 * N credentials in its own file instead, and the provider registered by
 * `index.ts` picks one per request.
 *
 * File: `<agent dir>/codex-pool.json` (mode 0600, atomic replace on write).
 */
import { chmodSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** Provider id that this pool drives. */
export const CODEX_PROVIDER_ID = "openai-codex";

const POOL_FILENAME = "codex-pool.json";
const AUTH_FILENAME = "auth.json";
const FILE_MODE = 0o600;

/** Access tokens are refreshed when they expire within this window. */
export const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
/** Cooldown after a generic HTTP 429 that carries no reset hint. */
export const RATE_LIMIT_COOLDOWN_MS = 90 * 1000;
/** Cooldown after a usage/quota limit that carries no reset hint. */
export const USAGE_LIMIT_COOLDOWN_MS = 60 * 60 * 1000;

export interface CodexAccount {
	/**
	 * Stable pool key: `chatgpt_account_user_id` when the token carries it, else
	 * `chatgpt_account_id`. Several logins can share one `chatgpt_account_id`
	 * (same team workspace) while being different users with their own quota, so
	 * the account id alone must never identify a pool entry.
	 */
	id: string;
	/** `chatgpt_account_id` — the workspace id the API itself uses. Not unique per user. */
	accountId?: string;
	/** `chatgpt_user_id` of the signed-in user. */
	userId?: string;
	/** `chatgpt_account_user_id` — user within the workspace; what `id` is derived from. */
	accountUserId?: string;
	email?: string;
	/** `chatgpt_plan_type`, e.g. "plus", "pro", "team". */
	plan?: string;
	access: string;
	refresh: string;
	/** Absolute ms timestamp when `access` expires. */
	expires: number;
	addedAt: number;
	lastUsedAt?: number;
	/** While set and in the future the account is skipped. */
	exhaustedUntil?: number;
	lastError?: string;
	lastErrorAt?: number;
}

export interface PoolState {
	version: 1;
	activeId?: string;
	/** Rotate to another account when the current one fails (and fail over inside a request). */
	autoSwitch: boolean;
	/** Re-send the last user prompt after a usage/auth failure on another account. */
	autoResend: boolean;
	/** Maximum consecutive automatic re-sends without a successful response in between. */
	maxAutoResends: number;
	/** Only schedule a delayed re-send when the next account frees up within this window. */
	maxResendWaitMs: number;
	accounts: CodexAccount[];
}

export interface TokenClaims {
	accountId?: string;
	/** `chatgpt_account_user_id`: unique per user *and* workspace. */
	accountUserId?: string;
	email?: string;
	plan?: string;
	userId?: string;
	expires?: number;
}

const AUTH_CLAIM = "https://api.openai.com/auth";
const PROFILE_CLAIM = "https://api.openai.com/profile";

function defaultState(): PoolState {
	return {
		version: 1,
		autoSwitch: true,
		autoResend: true,
		maxAutoResends: 3,
		maxResendWaitMs: 5 * 60 * 1000,
		accounts: [],
	};
}

export function poolPath(): string {
	return join(getAgentDir(), POOL_FILENAME);
}

export function authPath(): string {
	return join(getAgentDir(), AUTH_FILENAME);
}

/** Cheap file identity used to notice writes made by another pi process. */
function fileRevision(path: string): string {
	try {
		const stats = statSync(path, { bigint: true });
		return `${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
	} catch {
		return "missing";
	}
}

function readJson(path: string): unknown {
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch {
		return undefined;
	}
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

/** Replace a file atomically so concurrent readers never see a torn document. */
function writeFileAtomic(path: string, content: string): void {
	const tmp = join(dirname(path), `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
	writeFileSync(tmp, content, { encoding: "utf-8", mode: FILE_MODE });
	try {
		chmodSync(tmp, FILE_MODE);
	} catch {
		// Best effort: the file already carries 0600 on creation.
	}
	try {
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// ignore
		}
		throw error;
	}
}

function normalizeAccount(raw: unknown): CodexAccount | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const value = raw as Record<string, unknown>;
	if (typeof value.id !== "string" || typeof value.access !== "string" || typeof value.refresh !== "string") return undefined;
	const account: CodexAccount = {
		id: value.id,
		access: value.access,
		refresh: value.refresh,
		expires: typeof value.expires === "number" && Number.isFinite(value.expires) ? value.expires : 0,
		addedAt: typeof value.addedAt === "number" ? value.addedAt : Date.now(),
	};
	if (typeof value.email === "string") account.email = value.email;
	if (typeof value.plan === "string") account.plan = value.plan;
	if (typeof value.accountId === "string") account.accountId = value.accountId;
	if (typeof value.userId === "string") account.userId = value.userId;
	if (typeof value.accountUserId === "string") account.accountUserId = value.accountUserId;
	if (typeof value.lastUsedAt === "number") account.lastUsedAt = value.lastUsedAt;
	if (typeof value.exhaustedUntil === "number") account.exhaustedUntil = value.exhaustedUntil;
	if (typeof value.lastError === "string") account.lastError = value.lastError;
	if (typeof value.lastErrorAt === "number") account.lastErrorAt = value.lastErrorAt;
	return account;
}

function normalizeState(raw: unknown): PoolState {
	const state = defaultState();
	if (typeof raw !== "object" || raw === null) return state;
	const value = raw as Record<string, unknown>;
	if (typeof value.activeId === "string") state.activeId = value.activeId;
	if (typeof value.autoSwitch === "boolean") state.autoSwitch = value.autoSwitch;
	if (typeof value.autoResend === "boolean") state.autoResend = value.autoResend;
	if (typeof value.maxAutoResends === "number" && value.maxAutoResends >= 0) state.maxAutoResends = Math.floor(value.maxAutoResends);
	if (typeof value.maxResendWaitMs === "number" && value.maxResendWaitMs >= 0) state.maxResendWaitMs = value.maxResendWaitMs;
	if (Array.isArray(value.accounts)) {
		const seen = new Set<string>();
		for (const entry of value.accounts) {
			const account = normalizeAccount(entry);
			if (!account || seen.has(account.id)) continue;
			seen.add(account.id);
			state.accounts.push(account);
		}
	}
	if (state.activeId && !state.accounts.some((account) => account.id === state.activeId)) state.activeId = undefined;
	return state;
}

let cached: { state: PoolState; revision: string } | undefined;

/** Read the pool, reloading only when the file changed on disk. */
export function loadState(): PoolState {
	const path = poolPath();
	const revision = fileRevision(path);
	if (cached && cached.revision === revision) return cached.state;
	const state = normalizeState(readJson(path));
	cached = { state, revision };
	return state;
}

function persist(state: PoolState, removed?: ReadonlySet<string>): void {
	// Several pi processes share this file. Never drop an account that another
	// process added between our load and this write: keep every account we do not
	// know about (matched by id) so a read-modify-write cannot erase it. Accounts
	// this mutation deleted on purpose (`removed`) stay deleted.
	const onDisk = normalizeState(readJson(poolPath()));
	for (const account of onDisk.accounts) {
		if (removed?.has(account.id)) continue;
		if (!state.accounts.some((entry) => entry.id === account.id)) state.accounts.push(account);
	}
	if (state.activeId && !state.accounts.some((entry) => entry.id === state.activeId)) state.activeId = undefined;
	writeFileAtomic(poolPath(), `${JSON.stringify(state, null, 2)}\n`);
	cached = { state, revision: fileRevision(poolPath()) };
}

let mutationChain: Promise<unknown> = Promise.resolve();

/**
 * Serialize a read-modify-write of the pool. The callback may return a value;
 * the pool is written only when the file content actually changed.
 */
export function mutateState<T>(fn: (state: PoolState) => T | Promise<T>): Promise<T> {
	const run = mutationChain.then(async () => {
		const state = loadState();
		const beforeIds = new Set(state.accounts.map((account) => account.id));
		const before = JSON.stringify(state);
		const result = await fn(state);
		if (JSON.stringify(state) !== before) {
			const keptIds = new Set(state.accounts.map((account) => account.id));
			const removed = new Set([...beforeIds].filter((id) => !keptIds.has(id)));
			persist(state, removed);
		}
		return result;
	});
	mutationChain = run.catch(() => undefined);
	return run;
}

/** Decode claims from an OpenAI access token without verifying the signature. */
export function decodeAccessToken(access: string): TokenClaims | undefined {
	const parts = access.split(".");
	if (parts.length !== 3) return undefined;
	try {
		const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf-8")) as Record<string, unknown>;
		const auth = (payload[AUTH_CLAIM] ?? {}) as Record<string, unknown>;
		const profile = (payload[PROFILE_CLAIM] ?? {}) as Record<string, unknown>;
		const claims: TokenClaims = {};
		if (typeof auth.chatgpt_account_id === "string") claims.accountId = auth.chatgpt_account_id;
		if (typeof auth.chatgpt_account_user_id === "string") claims.accountUserId = auth.chatgpt_account_user_id;
		if (typeof auth.chatgpt_user_id === "string") claims.userId = auth.chatgpt_user_id;
		if (typeof auth.chatgpt_plan_type === "string") claims.plan = auth.chatgpt_plan_type;
		if (typeof profile.email === "string") claims.email = profile.email;
		if (typeof payload.exp === "number") claims.expires = payload.exp * 1000;
		return claims;
	} catch {
		return undefined;
	}
}

/** Human label for one account, e.g. `work@corp.com (team)`. */
export function accountLabel(account: CodexAccount): string {
	const who = account.email ?? `account ${account.id.slice(0, 8)}`;
	return account.plan ? `${who} (${account.plan})` : who;
}

export function isHealthy(account: CodexAccount, now = Date.now()): boolean {
	return !account.exhaustedUntil || account.exhaustedUntil <= now;
}

export function cooldownRemainingMs(account: CodexAccount, now = Date.now()): number {
	if (!account.exhaustedUntil) return 0;
	return Math.max(0, account.exhaustedUntil - now);
}

/**
 * Pick the account for the next request.
 *
 * Order: the sticky active account when it is healthy, then least-recently-used.
 * Accounts in `exclude` are skipped (already tried for this request).
 */
export function pickAccount(state: PoolState, exclude?: ReadonlySet<string>, now = Date.now()): CodexAccount | undefined {
	const usable = state.accounts.filter((account) => isHealthy(account, now) && !exclude?.has(account.id));
	if (usable.length === 0) return undefined;
	const active = usable.find((account) => account.id === state.activeId);
	if (active) return active;
	const ranked = [...usable].sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
	return ranked[0];
}

/** Account that frees up soonest, used to report when every account is limited. */
export function nextAvailableAt(state: PoolState, now = Date.now()): number | undefined {
	let soonest: number | undefined;
	for (const account of state.accounts) {
		if (isHealthy(account, now)) return now;
		const until = account.exhaustedUntil ?? now;
		if (soonest === undefined || until < soonest) soonest = until;
	}
	return soonest;
}

export function upsertCredential(
	state: PoolState,
	credential: { access: string; refresh: string; expires: number },
): CodexAccount {
	const claims = decodeAccessToken(credential.access);
	if (!claims?.accountId) {
		throw new Error("Codex credential does not contain a chatgpt_account_id");
	}
	// Key on the user-scoped id: two logins of the same team workspace share
	// `chatgpt_account_id`, so keying on it made every new login overwrite the
	// previous account instead of joining the pool.
	const poolKey = claims.accountUserId ?? claims.accountId;
	const email = claims.email?.toLowerCase();
	let account =
		state.accounts.find((entry) => entry.id === poolKey) ??
		(email ? state.accounts.find((entry) => entry.email?.toLowerCase() === email) : undefined);
	if (!account) {
		account = { id: poolKey, access: credential.access, refresh: credential.refresh, expires: credential.expires, addedAt: Date.now() };
		state.accounts.push(account);
	} else if (account.id !== poolKey) {
		// Same user re-added under a legacy key: move the entry to the new key.
		const previousId = account.id;
		account.id = poolKey;
		if (state.activeId === previousId) state.activeId = poolKey;
	}
	account.access = credential.access;
	account.refresh = credential.refresh;
	account.expires = credential.expires;
	account.accountId = claims.accountId;
	if (claims.accountUserId) account.accountUserId = claims.accountUserId;
	if (claims.userId) account.userId = claims.userId;
	if (claims.email) account.email = claims.email;
	if (claims.plan) account.plan = claims.plan;
	account.exhaustedUntil = undefined;
	account.lastError = undefined;
	account.lastErrorAt = undefined;
	if (!state.activeId) state.activeId = account.id;
	return account;
}

/** Find an account by 1-based index, account id, email, or email prefix. */
export function findAccount(state: PoolState, key: string): CodexAccount | undefined {
	const trimmed = key.trim();
	if (!trimmed) return undefined;
	if (/^\d+$/.test(trimmed)) {
		const index = Number(trimmed) - 1;
		return state.accounts[index];
	}
	const lowered = trimmed.toLowerCase();
	return (
		state.accounts.find((account) => account.id === trimmed) ??
		state.accounts.find((account) => account.email?.toLowerCase() === lowered) ??
		state.accounts.find((account) => account.email?.toLowerCase().startsWith(lowered))
	);
}

/** Read the one credential pi stores for `openai-codex`, if any. */
export function readStoredCodexCredential(): { access: string; refresh: string; expires: number } | undefined {
	const raw = readJson(authPath());
	if (typeof raw !== "object" || raw === null) return undefined;
	const credential = (raw as Record<string, unknown>)[CODEX_PROVIDER_ID];
	if (typeof credential !== "object" || credential === null) return undefined;
	const value = credential as Record<string, unknown>;
	if (value.type !== "oauth") return undefined;
	if (typeof value.access !== "string" || typeof value.refresh !== "string" || typeof value.expires !== "number") return undefined;
	return { access: value.access, refresh: value.refresh, expires: value.expires };
}

/** Remove the `openai-codex` entry from `auth.json`, keeping every other provider. */
export function dropStoredCodexCredential(): boolean {
	const raw = readJson(authPath());
	if (typeof raw !== "object" || raw === null) return false;
	const data = raw as Record<string, unknown>;
	if (!(CODEX_PROVIDER_ID in data)) return false;
	delete data[CODEX_PROVIDER_ID];
	writeFileAtomic(authPath(), `${JSON.stringify(data, null, 2)}\n`);
	return true;
}

/** Milliseconds between now and the reset hint found in an error message. */
export function parseResetWindowMs(message: string | undefined): number | undefined {
	if (!message) return undefined;
	const minutes = /(?:try again|resets?|retry)\D{0,20}?(\d+(?:\.\d+)?)\s*(?:min|minute)/i.exec(message);
	if (minutes) return Math.round(Number(minutes[1]) * 60_000);
	const seconds = /(?:try again|resets?|retry)\D{0,20}?(\d+)\s*(?:s|sec|second)/i.exec(message);
	if (seconds) return Number(seconds[1]) * 1000;
	const hours = /(?:try again|resets?|retry)\D{0,20}?(\d+(?:\.\d+)?)\s*(?:h|hr|hour)/i.exec(message);
	if (hours) return Math.round(Number(hours[1]) * 3_600_000);
	return undefined;
}
