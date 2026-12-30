/**
 * Reusable native child extension integration (used by the native-only production runtime).
 *
 * Builds on the existing child activation lifecycle used by the native-only
 * runtime. Policy must be an explicit trusted
 * `action-content` policy; strict `pre-request` policies and unsupported
 * capabilities fail closed before any connection/session access. Only tools
 * whose own capability is explicitly granted are registered. Shutdown performs
 * bounded owned cleanup at most once and then detaches without replaying
 * actions; paused sessions leave their owned tabs untouched. No MCP server,
 * token, bridge, shared-context hook, launch, or fallback is used.
 */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

import {
  createNativeChildLifecycle,
  type NativeChildActivation,
  type NativeChildDependencies,
  type NativeChildLifecycle,
  type NativeChildSessionHandle,
} from "../../index.ts";
import { NativeConnectionError, type NativeBrowserConnection } from "./connection.ts";
import { preflightPlaywrightDriver, openPlaywrightDriverSession } from "./playwright-driver.ts";
import type { PlaywrightSessionDriver } from "./playwright-driver.ts";
import type { CleanupReport } from "./ownership.ts";
import {
  type NativeActionContentCapability,
  type NativeErrorCode,
  type NativeMainDocumentCapability,
  type NormalizedNativePolicy,
} from "./policy.ts";
import {
  NativeSessionEngine,
  NativeSessionError,
  type NativeAuditRecord,
  type NativeSession,
  type SessionState,
} from "./session.ts";
import {
  createNativeToolDefinitions,
  type NativeToolDefinition,
  type NativeToolDetails,
  type NativeToolName,
} from "./tools.ts";
import type { LoadedAgent } from "../config.ts";
import type { NativePacingConfig } from "./pacing.ts";

export const NATIVE_CHILD_DEFAULTS = Object.freeze({
  shutdownTimeoutMs: 10_000,
  detachTimeoutMs: 5_000,
});

const MIN_TIMEOUT_MS = 10;
const MAX_SHUTDOWN_TIMEOUT_MS = 120_000;
const MAX_DETACH_TIMEOUT_MS = 60_000;
const MAX_REASON_LENGTH = 64;

/**
 * Maps each supported native tool to the single explicit capability that must
 * be granted before that tool is registered. Bounded `browser_press` is
 * restricted to the declared non-editing scroll key set in action/content
 * mode; bounded `browser_wait` and ref-targeted `browser_scroll` require their
 * own explicit capabilities. History, popup, tab management, close, evaluation,
 * frame fallback and unknown tools are excluded from child registration rather
 * than granted implicitly. `browser_read_main_document` is only present for an
 * explicit main-document-only policy (its sole granted capability) and never
 * alongside interaction tools.
 */
export const NATIVE_CHILD_TOOL_CAPABILITIES = Object.freeze({
  browser_open: "navigate",
  browser_snapshot: "snapshot",
  browser_click: "click",
  browser_type: "type",
  browser_select: "select",
  browser_press: "press",
  browser_wait: "wait",
  browser_scroll: "scroll",
  browser_screenshot: "screenshot",
  browser_read_main_document: "read_main_document",
} as const satisfies Partial<
  Record<NativeToolName, NativeActionContentCapability | NativeMainDocumentCapability>
>);

export type NativeChildToolName = keyof typeof NATIVE_CHILD_TOOL_CAPABILITIES;

export const NATIVE_CHILD_TOOL_NAMES = Object.freeze(
  Object.keys(NATIVE_CHILD_TOOL_CAPABILITIES) as NativeChildToolName[],
);

export type NativeChildPolicyCode =
  | "invalid_configuration"
  | "unsupported_capability"
  | "unsupported_enforcement";

export type NativeChildPolicyValidation =
  | { readonly ok: true; readonly policy: NormalizedNativePolicy }
  | { readonly ok: false; readonly code: NativeChildPolicyCode; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate an explicit trusted child policy fail-closed. Omitted enforcementMode
 * stays strict `pre-request` and is refused by the Playwright per-page driver;
 * only an explicit `action-content` policy with supported capabilities passes.
 */
export function validateNativeChildPolicy(input: unknown): NativeChildPolicyValidation {
  const preflight = preflightPlaywrightDriver(input);
  if (!preflight.ok) {
    return {
      ok: false,
      code: preflight.code,
      message:
        preflight.code === "unsupported_enforcement"
          ? "native child requires an explicit supported action-content policy"
          : `native child policy rejected: ${preflight.code}`,
    };
  }
  if (preflight.mode !== "action-content" || preflight.policy.enforcementMode !== "action-content") {
    return {
      ok: false,
      code: "unsupported_enforcement",
      message: "native child requires an explicit supported action-content policy",
    };
  }
  return { ok: true, policy: preflight.policy };
}

function policyBlockedError(validation: Extract<NativeChildPolicyValidation, { ok: false }>): string {
  if (validation.code === "unsupported_enforcement") {
    return "native child requires an explicit supported action-content policy";
  }
  return `native child policy blocked: ${validation.code}`;
}

/** Tools whose own capability is explicitly present in the validated policy. */
export function permittedNativeChildToolNames(policyInput: unknown): NativeChildToolName[] {
  const validation = validateNativeChildPolicy(policyInput);
  if (!validation.ok) return [];
  const capabilities = new Set<string>(validation.policy.capabilities);
  return NATIVE_CHILD_TOOL_NAMES.filter((name) =>
    capabilities.has(NATIVE_CHILD_TOOL_CAPABILITIES[name]),
  );
}

function validateNativeChildSessionPolicy(input: unknown): {
  readonly ok: boolean;
  readonly names: readonly NativeChildToolName[];
} {
  const validation = validateNativeChildPolicy(input);
  if (!validation.ok) return { ok: false, names: [] };
  const capabilities = new Set<string>(validation.policy.capabilities);
  return {
    ok: true,
    names: NATIVE_CHILD_TOOL_NAMES.filter((name) =>
      capabilities.has(NATIVE_CHILD_TOOL_CAPABILITIES[name]),
    ),
  };
}

/**
 * Build permitted native tool definitions only. Policy is validated fail-closed
 * and both the trusted policy and the session's policy must be action/content;
 * each tool is included only when its own capability is explicitly granted.
 */
export function createPermittedNativeChildToolDefinitions(
  session: NativeSession,
  policyInput: unknown = session.policy,
): NativeToolDefinition[] {
  const trusted = validateNativeChildSessionPolicy(policyInput);
  const sessionPolicy = validateNativeChildSessionPolicy(session.policy);
  if (!trusted.ok || !sessionPolicy.ok) return [];
  const allowed = new Set<NativeChildToolName>(trusted.names);
  for (const name of sessionPolicy.names) {
    if (!allowed.has(name)) allowed.delete(name);
  }
  if (allowed.size === 0) return [];
  return createNativeToolDefinitions(session)
    .filter((definition) => allowed.has(definition.name as NativeChildToolName))
    .map((definition): NativeToolDefinition => ({
      name: definition.name,
      label: definition.label,
      description: definition.description,
      parameters: definition.parameters,
      async execute(toolCallId, params, signal) {
        try {
          return await definition.execute(toolCallId, params, signal);
        } catch {
          const details: NativeToolDetails = {
            status: "error",
            tabId: null,
            error: {
              code: "unexpected_error",
              message: "Native tool operation failed",
              recovery:
                "Report the failure without replaying; inspect page state with a fresh snapshot.",
            },
          };
          return {
            content: [{ type: "text", text: JSON.stringify(details) }],
            details,
            isError: true,
          };
        }
      },
    }));
}

/** Register only the permitted tool subset for a validated action/content session. */
export function registerNativeChildTools(
  pi: ExtensionAPI,
  session: NativeSession,
  policyInput: unknown = session.policy,
): NativeChildToolName[] {
  const definitions = createPermittedNativeChildToolDefinitions(session, policyInput);
  for (const definition of definitions) pi.registerTool(definition);
  return definitions.map((definition) => definition.name as NativeChildToolName);
}

function resolveTimeout(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new NativeSessionError("invalid_configuration", `Invalid native child ${field}`);
  }
  return value;
}

function resolveTimeouts(options: {
  shutdownTimeoutMs?: unknown;
  detachTimeoutMs?: unknown;
}): { readonly shutdownTimeoutMs: number; readonly detachTimeoutMs: number } {
  return {
    shutdownTimeoutMs: resolveTimeout(
      options.shutdownTimeoutMs,
      NATIVE_CHILD_DEFAULTS.shutdownTimeoutMs,
      MIN_TIMEOUT_MS,
      MAX_SHUTDOWN_TIMEOUT_MS,
      "shutdownTimeoutMs",
    ),
    detachTimeoutMs: resolveTimeout(
      options.detachTimeoutMs,
      NATIVE_CHILD_DEFAULTS.detachTimeoutMs,
      MIN_TIMEOUT_MS,
      MAX_DETACH_TIMEOUT_MS,
      "detachTimeoutMs",
    ),
  };
}

function safeReason(reason: unknown): string {
  if (
    typeof reason === "string" &&
    reason.length > 0 &&
    reason.length <= MAX_REASON_LENGTH &&
    /^[A-Za-z0-9_.:-]+$/.test(reason)
  ) {
    return reason;
  }
  return "shutdown";
}

type SafeErrorCode = NativeErrorCode | "handshake_timeout" | "tunnel_failed" | "tunnel_closed" | "frame_too_large" | "protocol_error";

function safeErrorCode(error: unknown): SafeErrorCode {
  if (error instanceof NativeSessionError) return error.code;
  if (error instanceof NativeConnectionError) return error.code;
  if (
    isRecord(error) &&
    typeof error.code === "string" &&
    (error.code === "handshake_timeout" ||
      error.code === "tunnel_failed" ||
      error.code === "tunnel_closed" ||
      error.code === "frame_too_large" ||
      error.code === "protocol_error")
  ) {
    return error.code;
  }
  return "unexpected_error";
}

function activationFailureError(error: unknown): string {
  const code = safeErrorCode(error);
  return code === "unexpected_error"
    ? "native child activation failed"
    : `native child activation failed: ${code}`;
}

function isNativeSession(value: unknown): value is NativeSession {
  if (!isRecord(value)) return false;
  const required = [
    "ownedTabs",
    "navigate",
    "back",
    "snapshot",
    "continueSnapshot",
    "click",
    "type",
    "select",
    "pause",
    "resume",
    "close",
    "boundOutput",
  ];
  if (required.some((method) => typeof value[method] !== "function")) return false;
  return (
    typeof value.id === "string" &&
    value.backend === "native" &&
    typeof value.state === "string" &&
    (value.activeTabId === null || typeof value.activeTabId === "string") &&
    isRecord(value.policy)
  );
}

function sessionOfHandle(handle: NativeChildSessionHandle): NativeSession | null {
  const candidate = (handle as unknown as { session?: unknown }).session;
  return isNativeSession(candidate) ? candidate : null;
}

async function runBounded<T>(
  operation: () => Promise<T> | T,
  timeoutMs: number,
): Promise<
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "timeout" }
  | { readonly status: "error"; readonly error: unknown }
> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const promise = Promise.resolve().then(operation);
    const timeout = new Promise<{ readonly kind: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([
      promise.then(
        (value) => ({ kind: "ok", value }) as const,
        (error: unknown) => ({ kind: "error", error }) as const,
      ),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.kind === "timeout") return { status: "timeout" };
    if (outcome.kind === "error") return { status: "error", error: outcome.error };
    return { status: "ok", value: outcome.value };
  } catch (error) {
    if (timer) clearTimeout(timer);
    return { status: "error", error };
  }
}

export interface NativeChildCleanupSummary {
  readonly closed: number;
  readonly alreadyClosed: number;
  readonly failed: number;
  readonly lost: number;
  readonly unclosed: number;
  readonly unconfirmed: boolean;
  readonly cancelled: boolean;
}

export interface NativeChildShutdownReport {
  readonly reason: string;
  readonly sessionState: SessionState | "unknown";
  readonly pausedPreserved: boolean;
  readonly closeAttempted: boolean;
  readonly closeCompleted: boolean;
  readonly cleanup: NativeChildCleanupSummary | null;
  readonly detachAttempted: boolean;
  readonly detachCompleted: boolean;
  readonly disposeAttempted: boolean;
  readonly disposed: boolean;
  readonly errorCodes: readonly string[];
}

export interface NativeChildSessionResources {
  readonly session: NativeSession;
  readonly detach?: (options?: { timeoutMs?: number }) => Promise<void> | void;
  readonly dispose?: () => void;
}

export interface NativeChildSessionHandleWithReport extends NativeChildSessionHandle {
  readonly session: NativeSession;
  readonly report: NativeChildShutdownReport | null;
}

export interface NativeChildHandleOptions {
  readonly shutdownTimeoutMs?: number;
  readonly detachTimeoutMs?: number;
  readonly onCleanup?: (report: NativeChildShutdownReport) => void;
}

function summarizeCleanup(report: CleanupReport): NativeChildCleanupSummary {
  return Object.freeze({
    closed: report.closed,
    alreadyClosed: report.alreadyClosed,
    failed: report.failed,
    lost: report.lost,
    unclosed: report.unclosedTabIds.length,
    unconfirmed: report.unconfirmed,
    cancelled: report.cancelled,
  });
}

function unconfirmedCleanup(session: NativeSession): NativeChildCleanupSummary {
  let unclosed = 1;
  try {
    unclosed = session.ownedTabs().filter((tab) => tab.state !== "closed").length;
  } catch {
    unclosed = 1;
  }
  return Object.freeze({
    closed: 0,
    alreadyClosed: 0,
    failed: unclosed,
    lost: 0,
    unclosed,
    unconfirmed: true,
    cancelled: false,
  });
}

function safeState(session: NativeSession): SessionState | "unknown" {
  try {
    const state = session.state;
    return state === "connecting" ||
      state === "active" ||
      state === "paused" ||
      state === "disconnected" ||
      state === "closed"
      ? state
      : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Wrap activated resources in a typed handle. Shutdown is idempotent and
 * bounded: verified owned tabs are closed once (unless paused), then the
 * owned transport is detached and resources are disposed. Errors are redacted
 * and never replayed; concurrent shutdown calls share one attempt. Paused
 * sessions skip tab cleanup to honor takeover pause semantics.
 */
export function createNativeChildSessionHandle(
  resources: NativeChildSessionResources,
  options: NativeChildHandleOptions = {},
): NativeChildSessionHandleWithReport {
  if (!isRecord(options)) {
    throw new NativeSessionError("invalid_configuration", "Invalid native child handle options");
  }
  if (options.onCleanup !== undefined && typeof options.onCleanup !== "function") {
    throw new NativeSessionError("invalid_configuration", "Invalid native child cleanup callback");
  }
  if (
    !isRecord(resources) ||
    !isNativeSession(resources.session) ||
    (resources.detach !== undefined && typeof resources.detach !== "function") ||
    (resources.dispose !== undefined && typeof resources.dispose !== "function")
  ) {
    throw new NativeSessionError("invalid_configuration", "Invalid native child session resources");
  }
  const timeouts = resolveTimeouts(options);
  const session = resources.session;
  const detach = resources.detach;
  const dispose = resources.dispose;
  const onCleanup = options.onCleanup;
  let shutdownPromise: Promise<void> | null = null;
  let report: NativeChildShutdownReport | null = null;

  // Capture a rare defensive failure without exposing raw error details.
  const recordFallbackFailure = (error: unknown): void => {
    if (report !== null) return;
    const code = safeErrorCode(error);
    report = Object.freeze({
      reason: "shutdown",
      sessionState: safeState(session),
      pausedPreserved: false,
      closeAttempted: false,
      closeCompleted: false,
      cleanup: null,
      detachAttempted: false,
      detachCompleted: false,
      disposeAttempted: false,
      disposed: false,
      errorCodes: Object.freeze([code]),
    });
  };

  const handle: NativeChildSessionHandleWithReport = {
    get session(): NativeSession {
      return session;
    },
    get report(): NativeChildShutdownReport | null {
      return report;
    },
    shutdown(reason: string): Promise<void> {
      if (shutdownPromise) return shutdownPromise;
      const safe = safeReason(reason);
      shutdownPromise = (async () => {
        const errorCodes: string[] = [];
        const sessionState = safeState(session);
        let pausedPreserved = false;
        let closeAttempted = false;
        let closeCompleted = false;
        let cleanup: NativeChildCleanupSummary | null = null;
        let detachAttempted = false;
        let detachCompleted = false;
        let disposeAttempted = false;
        let disposed = false;

        if (sessionState === "paused") {
          // Preserve owned tabs while paused for VNC takeover; no cleanup or replay.
          pausedPreserved = true;
        } else if (sessionState !== "closed") {
          closeAttempted = true;
          const closed = await runBounded(() => session.close(), timeouts.shutdownTimeoutMs);
          if (closed.status === "ok") {
            closeCompleted = true;
            cleanup = summarizeCleanup(closed.value);
          } else {
            errorCodes.push(closed.status === "timeout" ? "timeout" : safeErrorCode(closed.error));
            cleanup = unconfirmedCleanup(session);
          }
        }

        if (detach) {
          detachAttempted = true;
          const detached = await runBounded(
            () => detach({ timeoutMs: timeouts.detachTimeoutMs }),
            timeouts.detachTimeoutMs,
          );
          if (detached.status === "ok") {
            detachCompleted = true;
          } else {
            errorCodes.push(detached.status === "timeout" ? "timeout" : safeErrorCode(detached.error));
          }
        }

        if (dispose) {
          disposeAttempted = true;
          try {
            dispose();
            disposed = true;
          } catch (error) {
            errorCodes.push(safeErrorCode(error));
          }
        }

        report = Object.freeze({
          reason: safe,
          sessionState,
          pausedPreserved,
          closeAttempted,
          closeCompleted,
          cleanup,
          detachAttempted,
          detachCompleted,
          disposeAttempted,
          disposed,
          errorCodes: Object.freeze([...new Set(errorCodes)]),
        });
        if (onCleanup) {
          try {
            onCleanup(report);
          } catch {
            // Observability consumer failure must not affect cleanup.
          }
        }
      })().catch((error: unknown) => {
        // Defensive fail-closed: shutdown never throws or leaks raw errors.
        recordFallbackFailure(error);
      });
      return shutdownPromise;
    },
  };

  return handle;
}

export interface NativeChildResourceDependencyOptions {
  readonly policy: unknown;
  readonly open: (
    agent: LoadedAgent,
    policy: NormalizedNativePolicy,
  ) => Promise<NativeChildSessionResources> | NativeChildSessionResources;
  readonly shutdownTimeoutMs?: number;
  readonly detachTimeoutMs?: number;
  readonly onCleanup?: (report: NativeChildShutdownReport) => void;
}

/**
 * Build typed existing-lifecycle dependencies from an explicit policy and a
 * trusted resource opener. Policy validation happens before `open` is called;
 * failures and thrown errors are returned as redacted blocked activations.
 */
export function createNativeChildResourceDependencies(
  options: NativeChildResourceDependencyOptions,
): NativeChildDependencies {
  if (!isRecord(options) || typeof options.open !== "function") {
    throw new NativeSessionError("invalid_configuration", "Invalid native child dependencies");
  }
  if (options.onCleanup !== undefined && typeof options.onCleanup !== "function") {
    throw new NativeSessionError("invalid_configuration", "Invalid native child cleanup callback");
  }
  const timeouts = resolveTimeouts(options);
  const validation = validateNativeChildPolicy(options.policy);
  return {
    async activate(agent: LoadedAgent): Promise<NativeChildActivation> {
      if (!validation.ok) {
        return { status: "blocked", error: policyBlockedError(validation) };
      }
      let resources: NativeChildSessionResources;
      try {
        resources = await options.open(agent, validation.policy);
      } catch (error) {
        return { status: "blocked", error: activationFailureError(error) };
      }
      try {
        const handle = createNativeChildSessionHandle(resources, {
          ...timeouts,
          ...(options.onCleanup === undefined ? {} : { onCleanup: options.onCleanup }),
        });
        return { status: "active", session: handle };
      } catch (error) {
        return { status: "blocked", error: activationFailureError(error) };
      }
    },
  };
}

export interface NativeChildPlaywrightOptions {
  readonly connect: () => Promise<NativeBrowserConnection> | NativeBrowserConnection;
  readonly onAudit?: (record: NativeAuditRecord) => void;
  readonly operationTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly detachTimeoutMs?: number;
  readonly pacing?: NativePacingConfig;
}

async function cleanupPartialPlaywrightResources(
  resources: {
    session: NativeSession | null;
    driver: PlaywrightSessionDriver | null;
    engine: NativeSessionEngine | null;
    connection: NativeBrowserConnection | null;
  },
  timeouts: { readonly shutdownTimeoutMs: number; readonly detachTimeoutMs: number },
): Promise<void> {
  const { session, driver, engine, connection } = resources;
  if (session) {
    const state = safeState(session);
    if (state !== "paused" && state !== "closed") {
      await runBounded(() => session.close(), timeouts.shutdownTimeoutMs);
    }
  }
  if (driver) {
    await runBounded(
      () => driver.detach({ timeoutMs: timeouts.detachTimeoutMs }),
      timeouts.detachTimeoutMs,
    );
  }
  if (connection && connection.state !== "detached") {
    await runBounded(
      () => connection.detach({ timeoutMs: timeouts.detachTimeoutMs }),
      timeouts.detachTimeoutMs,
    );
  }
  if (engine) {
    try {
      engine.dispose();
    } catch {
      // Best-effort disposal during failed activation.
    }
  }
  if (driver) {
    try {
      driver.dispose();
    } catch {
      // Best-effort disposal during failed activation.
    }
  }
}

/**
 * Open real Playwright native child resources after policy validation: connect
 * through the caller's already-authorized connection callback, require exactly
 * one existing persistent context, open the typed action/content driver, create
 * the engine and session with one fresh owned tab. Partial resources are bounded
 * cleaned on failure without fallback, launch or raw error leakage.
 */
export async function openPlaywrightNativeChildResources(
  policyInput: unknown,
  options: NativeChildPlaywrightOptions,
): Promise<NativeChildSessionResources> {
  const validation = validateNativeChildPolicy(policyInput);
  if (!validation.ok) {
    throw new NativeSessionError(validation.code, validation.message);
  }
  if (
    !isRecord(options) ||
    typeof options.connect !== "function" ||
    (options.onAudit !== undefined && typeof options.onAudit !== "function")
  ) {
    throw new NativeSessionError("invalid_configuration", "Invalid native child Playwright options");
  }
  const timeouts = resolveTimeouts(options);
  const policy = validation.policy;
  const partial: {
    session: NativeSession | null;
    driver: PlaywrightSessionDriver | null;
    engine: NativeSessionEngine | null;
    connection: NativeBrowserConnection | null;
  } = { session: null, driver: null, engine: null, connection: null };

  try {
    const connection = await options.connect();
    partial.connection = connection;
    if (!isRecord(connection) || typeof connection.detach !== "function" || connection.state !== "active") {
      throw new NativeConnectionError("connection_unavailable", "Native browser connection is not active");
    }
    const contexts = connection.browser.contexts();
    if (!Array.isArray(contexts) || contexts.length !== 1) {
      throw new NativeConnectionError(
        "connection_unavailable",
        "Expected exactly one existing persistent browser context",
      );
    }
    const driver = await openPlaywrightDriverSession({
      policy,
      connection,
      context: contexts[0]!,
    });
    partial.driver = driver;
    const engine = new NativeSessionEngine({
      driver,
      ...(options.onAudit === undefined ? {} : { onAudit: options.onAudit }),
      ...(options.operationTimeoutMs === undefined ? {} : { operationTimeoutMs: options.operationTimeoutMs }),
      ...(options.cleanupTimeoutMs === undefined ? {} : { cleanupTimeoutMs: options.cleanupTimeoutMs }),
    });
    partial.engine = engine;
    const session = await engine.createSession({
      policy,
      ...(options.pacing === undefined ? {} : { pacing: options.pacing }),
    });
    partial.session = session;
    return {
      session,
      detach: async (detachOptions?: { timeoutMs?: number }) => {
        const timeoutMs = detachOptions?.timeoutMs ?? timeouts.detachTimeoutMs;
        let firstError: unknown = null;
        try {
          await driver.detach({ timeoutMs });
        } catch (error) {
          firstError = error;
        }
        if (connection.state !== "detached") {
          try {
            await connection.detach({ timeoutMs });
          } catch (error) {
            if (firstError === null) firstError = error;
          }
        }
        if (firstError !== null) throw firstError;
      },
      dispose: () => {
        try {
          engine.dispose();
        } finally {
          driver.dispose();
        }
      },
    };
  } catch (error) {
    await cleanupPartialPlaywrightResources(partial, timeouts);
    throw error;
  }
}

export interface NativeChildExtensionOptions {
  readonly agent: LoadedAgent;
  /** Explicit trusted action-content policy, validated before activation. */
  readonly policy: unknown;
  readonly openResources: (
    agent: LoadedAgent,
    policy: NormalizedNativePolicy,
  ) => Promise<NativeChildSessionResources> | NativeChildSessionResources;
  readonly shutdownTimeoutMs?: number;
  readonly detachTimeoutMs?: number;
  readonly onCleanup?: (report: NativeChildShutdownReport) => void;
  readonly onActivationBlocked?: (error: string) => void;
  readonly onActivated?: (info: {
    readonly policy: NormalizedNativePolicy;
    readonly toolNames: readonly string[];
  }) => void;
}

function isLoadedAgentLike(value: unknown): value is LoadedAgent {
  return isRecord(value) && typeof value.agentName === "string";
}

/**
 * Create a reusable Pi extension factory for isolated native children.
 *
 * Activation occurs in `session_start` only after policy validation; invalid or
 * failed activation registers no tools and reports only a redacted callback/UI
 * warning. Permitted tools are registered with `pi.registerTool` and become
 * active in the same session. `session_shutdown` drains the existing lifecycle
 * once; paused sessions preserve owned tabs and still detach the owned transport.
 */
export function createNativeChildExtension(options: NativeChildExtensionOptions): ExtensionFactory {
  if (
    !isRecord(options) ||
    !isLoadedAgentLike(options.agent) ||
    typeof options.openResources !== "function" ||
    (options.onCleanup !== undefined && typeof options.onCleanup !== "function") ||
    (options.onActivationBlocked !== undefined && typeof options.onActivationBlocked !== "function") ||
    (options.onActivated !== undefined && typeof options.onActivated !== "function")
  ) {
    throw new NativeSessionError("invalid_configuration", "Invalid native child extension options");
  }
  const timeouts = resolveTimeouts(options);
  const validation = validateNativeChildPolicy(options.policy);
  const dependencies = createNativeChildResourceDependencies({
    policy: options.policy,
    open: options.openResources,
    ...(options.onCleanup === undefined ? {} : { onCleanup: options.onCleanup }),
    ...timeouts,
  });

  return (pi: ExtensionAPI) => {
    let lifecycle: NativeChildLifecycle | null = null;
    let activationStarted = false;

    const reportBlocked = (error: string, ctx?: unknown): void => {
      if (options.onActivationBlocked) {
        try {
          options.onActivationBlocked(error);
        } catch {
          // Observability consumer failure must not change fail-closed behavior.
        }
      }
      if (isRecord(ctx) && ctx.hasUI === true && isRecord(ctx.ui) && typeof ctx.ui.notify === "function") {
        try {
          (ctx.ui.notify as (message: string, level?: string) => void)(
            `browser-subagents: ${error}`,
            "warning",
          );
        } catch {
          // UI failure must not change fail-closed behavior.
        }
      }
    };

    const withdrawTools = (registered: readonly NativeToolDefinition[]): void => {
      for (const definition of registered) {
        try {
          pi.registerTool({ ...definition, exposure: "hidden" });
        } catch {
          // Best-effort withdrawal; no raw error is propagated.
        }
      }
    };

    pi.on("session_start", async (_event, ctx) => {
      if (activationStarted) return;
      activationStarted = true;
      if (!validation.ok) {
        reportBlocked(policyBlockedError(validation), ctx);
        return;
      }
      lifecycle = createNativeChildLifecycle(dependencies);
      const activation = await lifecycle.activate(options.agent);
      if (activation.status !== "active") {
        reportBlocked(activation.error || "native child activation failed", ctx);
        return;
      }
      const session = sessionOfHandle(activation.session);
      if (!session) {
        try {
          await lifecycle.shutdown("invalid-session");
        } catch {
          // Lifecycle already redacts shutdown failures.
        }
        reportBlocked("native child activation failed", ctx);
        return;
      }
      const definitions = createPermittedNativeChildToolDefinitions(session, validation.policy);
      const registered: NativeToolDefinition[] = [];
      try {
        for (const definition of definitions) {
          pi.registerTool(definition);
          registered.push(definition);
        }
      } catch {
        withdrawTools(registered);
        try {
          await lifecycle.shutdown("registration-failed");
        } catch {
          // Lifecycle already redacts shutdown failures.
        }
        reportBlocked("native child tool registration failed", ctx);
        return;
      }
      if (options.onActivated) {
        try {
          options.onActivated({
            policy: validation.policy,
            toolNames: definitions.map((definition) => definition.name),
          });
        } catch {
          // Observability consumer failure must not change active behavior.
        }
      }
    });

    pi.on("session_shutdown", async (event) => {
      const current = lifecycle;
      if (!current) return;
      const reason = isRecord(event) && typeof event.reason === "string" ? event.reason : "shutdown";
      try {
        await current.shutdown(reason);
      } catch {
        // Shutdown is fail-safe and must not leak raw errors.
      }
    });
  };
}

export interface NativeChildPlaywrightExtensionOptions
  extends Omit<NativeChildExtensionOptions, "openResources"> {
  readonly connect: () => Promise<NativeBrowserConnection> | NativeBrowserConnection;
  readonly onAudit?: (record: NativeAuditRecord) => void;
  readonly operationTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly pacing?: NativePacingConfig;
}

/** Create the extension factory wired to the real Playwright action/content driver. */
export function createNativeChildPlaywrightExtension(
  options: NativeChildPlaywrightExtensionOptions,
): ExtensionFactory {
  if (!isRecord(options) || typeof options.connect !== "function") {
    throw new NativeSessionError("invalid_configuration", "Invalid native child Playwright extension options");
  }
  return createNativeChildExtension({
    ...options,
    openResources: (_agent, policy) =>
      openPlaywrightNativeChildResources(policy, {
        connect: options.connect,
        ...(options.onAudit === undefined ? {} : { onAudit: options.onAudit }),
        ...(options.operationTimeoutMs === undefined ? {} : { operationTimeoutMs: options.operationTimeoutMs }),
        ...(options.cleanupTimeoutMs === undefined ? {} : { cleanupTimeoutMs: options.cleanupTimeoutMs }),
        ...(options.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
        ...(options.detachTimeoutMs === undefined ? {} : { detachTimeoutMs: options.detachTimeoutMs }),
        ...(options.pacing === undefined ? {} : { pacing: options.pacing }),
      }),
  });
}
