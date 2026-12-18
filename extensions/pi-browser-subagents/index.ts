/**
 * pi-browser-subagents — browser + persistent memory for pi-hc subagents.
 *
 * The package is loaded in every pi process, but it only activates inside a
 * pi-interactive-subagents child whose agent definition opts in with `browser:` or
 * `memory:`. The parent orchestrator therefore never gets Playwright tools and
 * never sees the Chrome token.
 */
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { buildPlaywrightServer } from "./src/browser-mcp.ts";
import { requestTabClose } from "./src/close-tabs.ts";
import {
  NATIVE_BACKEND_BLOCKED_REASON,
  loadAgentConfig,
  resolveBrowserBackend,
  type LoadedAgent,
} from "./src/config.ts";
import { buildAgentPrompt } from "./src/prompt.ts";
import { createNativeRuntimeExtension } from "./src/native/runtime.ts";
import { registerMemoryTools } from "./src/tools.ts";

export {
  NATIVE_RUNTIME_BLOCKED_REASON,
  NATIVE_RUNTIME_DEFAULTS,
  createNativeRuntimeExtension,
  resolveNativeRuntimePolicy,
} from "./src/native/runtime.ts";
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

/** Production native dependencies: always blocked, no registration or connection. */
export const BLOCKED_NATIVE_CHILD_DEPENDENCIES: NativeChildDependencies = Object.freeze({
  activate: (): NativeChildActivation => ({ status: "blocked", error: NATIVE_BACKEND_BLOCKED_REASON }),
});

/**
 * Isolated future child lifecycle for synthetic tests. Production uses the
 * blocked dependencies above; nothing in config, environment or flags can
 * activate native registration or connection in this local-only phase.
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

export default function browserSubagentsExtension(pi: ExtensionAPI): void {
  const agent = loadAgentConfig();
  if (!agent) return;
  const backend = agent.browser ? resolveBrowserBackend(agent.browser) : null;

  if (agent.browser && backend === "mcp") {
    if (agent.browser.error || !agent.browser.token) {
      agent.browser.error = agent.browser.error ?? "token unavailable";
    } else {
      try {
        const server = buildPlaywrightServer(agent.browser);
        pi.registerMcpServer(server.name, server.config);
      } catch (error) {
        agent.browser.error = `Playwright MCP could not be registered: ${errorText(error)}`;
      }
    }
  } else if (agent.browser && backend === "native") {
    // Shared runtime factory with no trusted application binding: production
    // native selection stays fail-closed with no env/flag/config override.
    agent.browser.error = agent.browser.error ?? NATIVE_BACKEND_BLOCKED_REASON;
    createNativeRuntimeExtension({ agent, binding: null, notifyUi: false })(pi);
  } else if (agent.browser) {
    agent.browser.error = agent.browser.error ?? 'browser.backend must be "mcp" or "native"';
  }

  registerMemoryTools(pi, agent);

  // Close the tabs this run opened once the turn is over. Only the MCP proxy
  // holds the browser connection that can call `browser_tabs`, so legacy
  // control-file cleanup is isolated to an available MCP backend. Timeouts
  // keep settle and shutdown fast.
  if (backend === "mcp" && agent.browser?.closeOnSettle && agent.browser.controlDir) {
    const controlFile = path.join(agent.browser.controlDir, "close.request");
    pi.on("agent_settled", async () => {
      await requestTabClose({ controlFile });
    });
    pi.on("session_shutdown", async () => {
      await requestTabClose({ controlFile, timeoutMs: 2_000 });
    });
  }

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
      extra = await buildAgentPrompt(agent);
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
