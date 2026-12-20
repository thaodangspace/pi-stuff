/**
 * pi-browser-subagents — browser + persistent memory for pi-hc subagents.
 *
 * The package is loaded in every pi process, but it only activates inside a
 * pi-interactive-subagents child whose agent definition opts in with `browser:` or
 * `memory:`. The parent orchestrator therefore never gets Playwright tools and
 * never sees the Chrome token.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  NATIVE_BACKEND_BLOCKED_REASON,
  loadAgentConfig,
  resolveBrowserBackend,
  type LoadedAgent,
} from "./src/config.ts";
import { buildAgentPrompt, type NativePromptRuntimeStatus } from "./src/prompt.ts";
import { createNativeRuntimeExtension } from "./src/native/runtime.ts";
import {
  PRODUCTION_NATIVE_AGENT_NAMES,
  PRODUCTION_NATIVE_BLOCKED_REASON,
  PRODUCTION_NATIVE_TUNNEL,
  createProductionNativeBindingProvider,
  isProductionNativeAgent,
} from "./src/native/production.ts";
import { registerMemoryTools } from "./src/tools.ts";

export {
  NATIVE_RUNTIME_BLOCKED_REASON,
  NATIVE_RUNTIME_DEFAULTS,
  createNativeRuntimeExtension,
  resolveNativeRuntimePolicy,
} from "./src/native/runtime.ts";
export {
  PRODUCTION_NATIVE_AGENT_NAMES,
  PRODUCTION_NATIVE_BLOCKED_REASON,
  PRODUCTION_NATIVE_TUNNEL,
  createProductionNativeBindingProvider,
  isProductionNativeAgent,
} from "./src/native/production.ts";
export type {
  NativePromptRuntimeStatus,
  BuildAgentPromptOptions,
} from "./src/prompt.ts";
export type {
  NativeRuntimeBinding,
  NativeRuntimeBindingProvider,
  NativeRuntimeConnect,
  NativeRuntimeExtensionOptions,
  NativeRuntimePolicyResolution,
  NativeRuntimeQualification,
} from "./src/native/runtime.ts";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface NativeChildSessionHandle {
  shutdown(reason: string): Promise<void> | void;
}

export type NativeChildActivation =
  | { status: "active"; session: NativeChildSessionHandle }
  | { status: "blocked"; error: string };

export interface NativeChildDependencies {
  activate(agent: LoadedAgent): Promise<NativeChildActivation> | NativeChildActivation;
}

export interface NativeChildLifecycle {
  readonly active: boolean;
  activate(agent: LoadedAgent): Promise<NativeChildActivation>;
  shutdown(reason: string): Promise<void>;
}

/** Synthetic-test blocked dependencies: no registration or connection. */
export const BLOCKED_NATIVE_CHILD_DEPENDENCIES: NativeChildDependencies = Object.freeze({
  activate: (): NativeChildActivation => ({ status: "blocked", error: NATIVE_BACKEND_BLOCKED_REASON }),
});

/**
 * Isolated child lifecycle for synthetic tests. Production uses the trusted
 * native runtime binding; this helper keeps activation single-drain and
 * fail-closed for tests.
 */
export function createNativeChildLifecycle(deps: NativeChildDependencies): NativeChildLifecycle {
  let session: NativeChildSessionHandle | null = null;
  let closed = false;
  let closeReason: string | null = null;
  let pending: Promise<NativeChildActivation> | null = null;

  const shutdownSession = async (handle: NativeChildSessionHandle, reason: string): Promise<void> => {
    try {
      await handle.shutdown(reason);
    } catch {
      // Shutdown is best-effort and must not leak raw errors.
    }
  };

  return {
    get active(): boolean {
      return session !== null;
    },
    activate(agent: LoadedAgent): Promise<NativeChildActivation> {
      if (session) return Promise.resolve({ status: "active", session });
      if (closed) return Promise.resolve({ status: "blocked", error: NATIVE_BACKEND_BLOCKED_REASON });
      if (pending) return pending;
      const activation = (async (): Promise<NativeChildActivation> => {
        let result: NativeChildActivation;
        try {
          result = await deps.activate(agent);
        } catch {
          closed = true;
          return { status: "blocked", error: "native child activation failed" };
        }
        if (result.status === "active") {
          if (closed) {
            await shutdownSession(result.session, closeReason ?? "shutdown");
            return { status: "blocked", error: NATIVE_BACKEND_BLOCKED_REASON };
          }
          session = result.session;
          return result;
        }
        closed = true;
        return { status: "blocked", error: result.error || NATIVE_BACKEND_BLOCKED_REASON };
      })();
      pending = activation;
      const clear = () => {
        if (pending === activation) pending = null;
      };
      activation.then(clear, clear);
      return activation;
    },
    async shutdown(reason: string): Promise<void> {
      if (!closed) {
        closed = true;
        closeReason = reason;
      }
      const current = session;
      session = null;
      const inFlight = pending;
      if (current) await shutdownSession(current, reason);
      if (inFlight) await inFlight;
    },
  };
}

export default async function browserSubagentsExtension(pi: ExtensionAPI): Promise<void> {
  const agent = loadAgentConfig();
  if (!agent) return;
  const backend = agent.browser ? resolveBrowserBackend(agent.browser) : null;
  let nativeStatus: NativePromptRuntimeStatus | null = null;

  if (agent.browser && backend === "native" && agent.browser.native && !agent.browser.nativeError) {
    // Trusted production connection: fixed OrbStack VM target/loopback port,
    // authenticated SSH tunnel per session, exact agent/session qualification.
    const binding = createProductionNativeBindingProvider(agent);
    await createNativeRuntimeExtension({
      agent,
      binding,
      notifyUi: false,
      onRuntimeStatus: (status) => {
        nativeStatus = status;
      },
      onActivationBlocked: (reason) => {
        nativeStatus = { active: false, reason };
      },
    })(pi);
  } else if (agent.browser && !agent.browser.nativeError) {
    agent.browser.error =
      agent.browser.error ??
      (backend === "native"
        ? "browser.native configuration is required"
        : 'browser.backend must be "native"');
  }

  registerMemoryTools(pi, agent);

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    try {
      for (const warning of agent.warnings) {
        ctx.ui.notify(`browser-subagents: ${warning}`, "warning");
      }
      if (agent.browser?.error) {
        ctx.ui.notify(`browser-subagents: ${agent.browser.error}`, "warning");
      }
    } catch {
      // A UI hiccup must not change the agent's behaviour.
    }
  });

  // Add the browser contract and memory index to the system prompt. The base
  // prompt is rebuilt by pi for each run, so this does not duplicate sections.
  pi.on("before_agent_start", async (event) => {
    let extra: string;
    try {
      extra = await buildAgentPrompt(
        agent,
        nativeStatus ? { nativeRuntime: nativeStatus } : {},
      );
    } catch (error) {
      extra = [
        "## Agent context unavailable",
        "",
        `The browser/memory extension could not load its context: ${errorText(error)}.`,
        "",
        "Do not guess. End with `## Handoff` and `### Status` set to `blocked`.",
      ].join("\n");
    }
    if (extra.trim().length === 0) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${extra}` };
  });
}
