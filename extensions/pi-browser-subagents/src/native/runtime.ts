/**
 * Config-to-native-child runtime binding (native-only production runtime).
 *
 * This is the single shared extension factory used by the production package
 * entry and by isolated canary harnesses. It never opens a browser or reads a
 * token itself. Instead it:
 * - validates the explicit per-agent native config (`browser.backend: native`,
 *   `browser.native`, explicit `tools` allowlist and `allowedOrigins`);
 * - constrains granted capabilities to capabilities explicitly requested in
 *   config AND backed by an explicitly allowlisted native tool (policy-only
 *   `frames` is allowed only when explicitly configured, never implicitly);
 * - requires a trusted application-provided binding qualified for the exact
 *   agent name and Pi session ID, supplying the typed `NativeBrowserConnection`
 *   dependency through `connect`; agent frontmatter cannot supply SSH/target/
 *   executable/secret fields;
 * - delegates real activation, tool registration and shutdown to the existing
 *   `createNativeChildExtension` / `createNativeChildPlaywrightExtension`
 *   factory and its existing `createNativeChildLifecycle`.
 *
 * The production entry supplies the fixed trusted production binding for the
 * six migrated agents; env/flags/config cannot override connection details and
 * there is no fallback to MCP. Isolated tests can still inject a binding with a
 * fake connection dependency through the same runtime path.
 */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { resolveBrowserBackend, type LoadedAgent } from "../config.ts";
import type { NativeBrowserConnection } from "./connection.ts";
import type { NativeChildShutdownReport } from "./child.ts";
import { NativeSessionError } from "./session.ts";
import type { NativeAuditRecord } from "./session.ts";
import type { NormalizedNativePolicy } from "./policy.ts";
import type { NativePromptRuntimeStatus } from "../prompt.ts";

export const NATIVE_RUNTIME_BLOCKED_REASON =
  "native browser backend is blocked: no trusted application binding for a qualified agent/session";

export const NATIVE_RUNTIME_DEFAULTS = Object.freeze({
  shutdownTimeoutMs: 10_000,
  detachTimeoutMs: 5_000,
});

const MIN_TIMEOUT_MS = 10;
const MAX_SHUTDOWN_TIMEOUT_MS = 120_000;
const MAX_DETACH_TIMEOUT_MS = 60_000;

export type NativeRuntimeConnect = () => Promise<NativeBrowserConnection> | NativeBrowserConnection;

export interface NativeRuntimeQualification {
  readonly agent: LoadedAgent;
  readonly agentName: string;
  readonly sessionId: string;
}

/**
 * Trusted application-provided binding for one qualified agent/session. The
 * exact agent name and Pi session ID must match; `connect` is the only
 * connection dependency the runtime uses.
 */
export interface NativeRuntimeBinding {
  readonly agentName: string;
  readonly sessionId: string;
  readonly connect: NativeRuntimeConnect;
}

export type NativeRuntimeBindingProvider =
  | NativeRuntimeBinding
  | ((qualification: NativeRuntimeQualification) => NativeRuntimeBinding | null | undefined);

export interface NativeRuntimeExtensionOptions {
  readonly agent: LoadedAgent;
  /**
   * Trusted qualification binding. Omission/null fails closed. An object is
   * checked against the exact agent name and session ID; a resolver receives
   * the qualification context and must return a matching binding or null.
   */
  readonly binding?: NativeRuntimeBindingProvider | null;
  readonly shutdownTimeoutMs?: number;
  readonly detachTimeoutMs?: number;
  readonly operationTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly onCleanup?: (report: NativeChildShutdownReport) => void;
  readonly onAudit?: (record: NativeAuditRecord) => void;
  readonly onActivationBlocked?: (reason: string) => void;
  /** Called with active policy/tool status after tool registration succeeds. */
  readonly onRuntimeStatus?: (status: NativePromptRuntimeStatus) => void;
  /** Default true; production entry disables it because index reports its own warning. */
  readonly notifyUi?: boolean;
}

export type NativeRuntimePolicyCode =
  | "invalid_configuration"
  | "unsupported_capability"
  | "unsupported_enforcement";

export interface NativeRuntimePolicyResolutionOk {
  readonly ok: true;
  readonly policy: NormalizedNativePolicy;
  readonly toolNames: readonly string[];
  readonly capabilities: readonly string[];
}

export interface NativeRuntimePolicyResolutionBlocked {
  readonly ok: false;
  readonly code: NativeRuntimePolicyCode;
  readonly message: string;
}

export type NativeRuntimePolicyResolution =
  | NativeRuntimePolicyResolutionOk
  | NativeRuntimePolicyResolutionBlocked;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeTimeout(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new NativeSessionError("invalid_configuration", `Invalid native runtime ${field}`);
  }
  return value;
}

function validateOptions(options: NativeRuntimeExtensionOptions): void {
  if (!isRecord(options) || !isRecord(options.agent) || typeof options.agent.agentName !== "string") {
    throw new NativeSessionError("invalid_configuration", "Invalid native runtime extension options");
  }
  if (
    options.binding !== undefined &&
    options.binding !== null &&
    typeof options.binding !== "function" &&
    !isRecord(options.binding)
  ) {
    throw new NativeSessionError("invalid_configuration", "Invalid native runtime binding");
  }
  if (options.onCleanup !== undefined && typeof options.onCleanup !== "function") {
    throw new NativeSessionError("invalid_configuration", "Invalid native runtime cleanup callback");
  }
  if (options.onActivationBlocked !== undefined && typeof options.onActivationBlocked !== "function") {
    throw new NativeSessionError("invalid_configuration", "Invalid native runtime blocked callback");
  }
  if (options.onRuntimeStatus !== undefined && typeof options.onRuntimeStatus !== "function") {
    throw new NativeSessionError("invalid_configuration", "Invalid native runtime status callback");
  }
  if (options.notifyUi !== undefined && typeof options.notifyUi !== "boolean") {
    throw new NativeSessionError("invalid_configuration", "Invalid native runtime notifyUi option");
  }
  safeTimeout(
    options.shutdownTimeoutMs,
    NATIVE_RUNTIME_DEFAULTS.shutdownTimeoutMs,
    MIN_TIMEOUT_MS,
    MAX_SHUTDOWN_TIMEOUT_MS,
    "shutdownTimeoutMs",
  );
  safeTimeout(
    options.detachTimeoutMs,
    NATIVE_RUNTIME_DEFAULTS.detachTimeoutMs,
    MIN_TIMEOUT_MS,
    MAX_DETACH_TIMEOUT_MS,
    "detachTimeoutMs",
  );
}

function toolPatternMatches(pattern: string, tool: string): boolean {
  if (pattern === "*" || pattern === tool) return true;
  return pattern.endsWith("*") && tool.startsWith(pattern.slice(0, -1));
}

function blockedPolicy(
  code: NativeRuntimePolicyCode,
  message: string,
): NativeRuntimePolicyResolutionBlocked {
  return Object.freeze({ ok: false, code, message });
}

/**
 * Validate explicit per-agent native config into an action/content policy
 * constrained by the explicit native tool allowlist and explicit origins.
 * Unknown/unsupported features and grant escalation fail closed; nothing is
 * implicitly granted or silently downgraded.
 */
export async function resolveNativeRuntimePolicy(
  agent: LoadedAgent,
): Promise<NativeRuntimePolicyResolution> {
  if (!isRecord(agent) || typeof agent.agentName !== "string") {
    return blockedPolicy("invalid_configuration", "native runtime requires a loaded agent");
  }
  const browser = agent.browser;
  if (!browser || !isRecord(browser)) {
    return blockedPolicy("invalid_configuration", "native runtime requires explicit browser configuration");
  }
  if (resolveBrowserBackend(browser) !== "native") {
    return blockedPolicy("invalid_configuration", 'native runtime requires explicit browser.backend: "native"');
  }
  if (browser.nativeError) {
    return blockedPolicy(
      "invalid_configuration",
      browser.nativeError || "native browser configuration is invalid",
    );
  }
  const native = browser.native;
  if (!native) {
    return blockedPolicy("invalid_configuration", "native runtime requires explicit browser.native configuration");
  }
  if (!Array.isArray(browser.allowedOrigins) || browser.allowedOrigins.length === 0) {
    return blockedPolicy("invalid_configuration", "native runtime requires explicit non-empty browser.allowedOrigins");
  }

  const toolAllowlist = Array.isArray(agent.toolAllowlist)
    ? agent.toolAllowlist.filter(
        (item): item is string =>
          typeof item === "string" && item.length > 0 && !/[\u0000-\u001f\u007f]/.test(item),
      )
    : [];
  if (toolAllowlist.length === 0) {
    return blockedPolicy("invalid_configuration", "native runtime requires an explicit tools allowlist");
  }

  const child = await import("./child.ts");
  const toolCapabilities: Readonly<Record<string, string>> = child.NATIVE_CHILD_TOOL_CAPABILITIES;
  for (const capability of native.capabilities) {
    if (capability === "frames") continue;
    const requiredTools = Object.entries(toolCapabilities)
      .filter(([, mapped]) => mapped === capability)
      .map(([tool]) => tool);
    if (requiredTools.length === 0) continue;
    const permitted = requiredTools.some((tool) =>
      toolAllowlist.some((pattern) => toolPatternMatches(pattern, tool)),
    );
    if (!permitted) {
      return blockedPolicy(
        "unsupported_capability",
        "native capability is not permitted by the agent tools allowlist",
      );
    }
  }

  const policyInput: Record<string, unknown> = {
    enforcementMode: native.enforcementMode,
    capabilities: [...native.capabilities],
    allowedOrigins: [...browser.allowedOrigins],
    blockedOrigins: Array.isArray(browser.blockedOrigins) ? [...browser.blockedOrigins] : [],
    ...(native.allowedSchemes === undefined ? {} : { allowedSchemes: [...native.allowedSchemes] }),
    ...(native.maxOutputBytes === undefined ? {} : { maxOutputBytes: native.maxOutputBytes }),
    ...(native.allowedMainDocumentUrls === undefined
      ? {}
      : { allowedMainDocumentUrls: [...native.allowedMainDocumentUrls] }),
  };
  const validation = child.validateNativeChildPolicy(policyInput);
  if (!validation.ok) {
    return blockedPolicy(
      validation.code,
      validation.message,
    );
  }
  const toolNames = child.permittedNativeChildToolNames(policyInput);
  return Object.freeze({
    ok: true,
    policy: validation.policy,
    toolNames: Object.freeze([...toolNames]),
    capabilities: Object.freeze([...validation.policy.capabilities]),
  });
}

type BindingResolution =
  | { readonly ok: true; readonly binding: NativeRuntimeBinding }
  | { readonly ok: false; readonly reason: string };

function resolveBinding(
  provider: NativeRuntimeBindingProvider | null | undefined,
  qualification: NativeRuntimeQualification,
): BindingResolution {
  if (provider === null || provider === undefined) {
    return { ok: false, reason: NATIVE_RUNTIME_BLOCKED_REASON };
  }
  let candidate: unknown;
  if (typeof provider === "function") {
    try {
      candidate = provider(qualification);
    } catch {
      return { ok: false, reason: "native runtime binding resolution failed" };
    }
  } else {
    candidate = provider;
  }
  if (!isRecord(candidate)) {
    return {
      ok: false,
      reason:
        candidate === null || candidate === undefined
          ? "native runtime binding is not qualified for this agent"
          : "native runtime binding is invalid",
    };
  }
  let candidateAgentName: unknown;
  let candidateSessionId: unknown;
  let candidateConnect: unknown;
  try {
    candidateAgentName = candidate.agentName;
    candidateSessionId = candidate.sessionId;
    candidateConnect = candidate.connect;
  } catch {
    return { ok: false, reason: "native runtime binding is invalid" };
  }
  if (
    candidateAgentName !== qualification.agentName ||
    candidateSessionId !== qualification.sessionId
  ) {
    return { ok: false, reason: "native runtime binding is not qualified for this agent/session" };
  }
  if (typeof candidateConnect !== "function") {
    return {
      ok: false,
      reason: "native runtime binding requires a typed connection dependency",
    };
  }
  const connect = candidateConnect as NativeRuntimeConnect;
  return {
    ok: true,
    binding: Object.freeze({
      agentName: qualification.agentName,
      sessionId: qualification.sessionId,
      connect: () => connect.call(candidate),
    }),
  };
}

function sessionIdOf(ctx: unknown): string | null {
  if (!isRecord(ctx)) return null;
  const manager = ctx.sessionManager;
  if (!isRecord(manager) || typeof manager.getSessionId !== "function") return null;
  let value: unknown;
  try {
    value = (manager.getSessionId as () => unknown).call(manager);
  } catch {
    return null;
  }
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return null;
  }
  return value;
}

function reportBlocked(options: NativeRuntimeExtensionOptions, reason: string, ctx?: unknown): void {
  const safeReason =
    typeof reason === "string" && reason.length > 0 && reason.length <= 256 && !/[\u0000-\u001f\u007f]/.test(reason)
      ? reason
      : "native browser backend is blocked";
  if (options.onActivationBlocked) {
    try {
      options.onActivationBlocked(safeReason);
    } catch {
      // Observability consumer failure must not change fail-closed behavior.
    }
  }
  if (
    options.notifyUi !== false &&
    isRecord(ctx) &&
    ctx.hasUI === true &&
    isRecord(ctx.ui) &&
    typeof ctx.ui.notify === "function"
  ) {
    try {
      (ctx.ui.notify as (message: string, level?: string) => void)(
        `browser-subagents: ${safeReason}`,
        "warning",
      );
    } catch {
      // A UI hiccup must not change fail-closed behavior.
    }
  }
}

function registerBlockedExtension(
  pi: ExtensionAPI,
  options: NativeRuntimeExtensionOptions,
  reason: string,
): void {
  pi.on("session_start", (_event, ctx) => {
    reportBlocked(options, reason, ctx);
  });
}

async function installActiveExtension(
  pi: ExtensionAPI,
  options: NativeRuntimeExtensionOptions,
  provider: NativeRuntimeBindingProvider,
): Promise<void> {
  const resolution = await resolveNativeRuntimePolicy(options.agent);
  if (!resolution.ok) {
    registerBlockedExtension(pi, options, resolution.message);
    return;
  }

  let resolved: BindingResolution | null = null;
  let resolvedForSession = false;
  pi.on("session_start", (_event, ctx) => {
    if (resolvedForSession) return;
    resolvedForSession = true;
    const sessionId = sessionIdOf(ctx);
    if (!sessionId) {
      resolved = { ok: false, reason: "native runtime session identity is unavailable" };
      return;
    }
    resolved = resolveBinding(provider, {
      agent: options.agent,
      agentName: options.agent.agentName,
      sessionId,
    });
  });

  const child = await import("./child.ts");
  let bindingBlockedReason: string | null = null;
  const inner = child.createNativeChildExtension({
    agent: options.agent,
    policy: resolution.policy,
    openResources: async (_agent, normalizedPolicy) => {
      if (!resolved || !resolved.ok) {
        bindingBlockedReason = resolved?.reason ?? NATIVE_RUNTIME_BLOCKED_REASON;
        throw new NativeSessionError("invalid_configuration", bindingBlockedReason);
      }
      const binding = resolved.binding;
      const pacing = options.agent.browser?.native?.pacing;
      return child.openPlaywrightNativeChildResources(normalizedPolicy, {
        connect: binding.connect,
        ...(pacing === undefined ? {} : { pacing }),
        ...(options.onAudit === undefined ? {} : { onAudit: options.onAudit }),
        ...(options.operationTimeoutMs === undefined ? {} : { operationTimeoutMs: options.operationTimeoutMs }),
        ...(options.cleanupTimeoutMs === undefined ? {} : { cleanupTimeoutMs: options.cleanupTimeoutMs }),
        ...(options.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
        ...(options.detachTimeoutMs === undefined ? {} : { detachTimeoutMs: options.detachTimeoutMs }),
      });
    },
    ...(options.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
    ...(options.detachTimeoutMs === undefined ? {} : { detachTimeoutMs: options.detachTimeoutMs }),
    ...(options.onCleanup === undefined ? {} : { onCleanup: options.onCleanup }),
    onActivationBlocked: (error) => {
      const reason = bindingBlockedReason ?? error;
      if (options.onActivationBlocked) {
        try {
          options.onActivationBlocked(reason);
        } catch {
          // Observability consumer failure must not change fail-closed behavior.
        }
      }
    },
    ...(options.onRuntimeStatus === undefined
      ? {}
      : {
          onActivated: ({ policy, toolNames }) => {
            if (!options.onRuntimeStatus) return;
            try {
              options.onRuntimeStatus({ active: true, policy, toolNames });
            } catch {
              // Observability consumer failure must not change active behavior.
            }
          },
        }),
  });
  inner(pi);
}

/**
 * Create the shared Pi extension factory for a native browser child.
 *
 * A null binding never activates tools or connects. Production supplies the
 * fixed trusted binding; isolated canaries provide a matching
 * `{ agentName, sessionId, connect }` binding via object or resolver; the
 * resolver receives the exact Pi session ID from `ctx.sessionManager` at
 * `session_start` and must return that same agent/session pair.
 */
export function createNativeRuntimeExtension(options: NativeRuntimeExtensionOptions): ExtensionFactory {
  validateOptions(options);
  const provider = options.binding ?? null;
  if (provider === null) {
    return (pi: ExtensionAPI) => {
      registerBlockedExtension(pi, options, NATIVE_RUNTIME_BLOCKED_REASON);
    };
  }
  return (pi: ExtensionAPI) => installActiveExtension(pi, options, provider);
}
