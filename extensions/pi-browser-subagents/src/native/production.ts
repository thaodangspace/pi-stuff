/**
 * Trusted production native browser binding.
 *
 * Connection details are fixed in trusted application code and never read from
 * agent frontmatter, model output, flags or environment. The only reachable
 * Chrome debugging endpoint is the OrbStack `browser` VM loopback port reached
 * through an authenticated per-session SSH tunnel; no local forwarding listener
 * or public CDP endpoint is opened. Only the six migrated browser agents can
 * qualify, and every session must still match the exact Pi session ID.
 */
import { resolveBrowserBackend, type LoadedAgent } from "../config.ts";
import {
  connectNativeBrowser,
  type NativeBrowserConnection,
  type SshTunnelConfig,
} from "./connection.ts";
import type {
  NativeRuntimeBindingProvider,
  NativeRuntimeQualification,
} from "./runtime.ts";

export const PRODUCTION_NATIVE_AGENT_NAMES = Object.freeze([
  "browser-vm",
  "reddit",
  "threads",
  "x",
  "slack",
  "appstoreconnect",
  "engineering",
] as const);

export type ProductionNativeAgentName = (typeof PRODUCTION_NATIVE_AGENT_NAMES)[number];

export const PRODUCTION_NATIVE_TUNNEL: Readonly<SshTunnelConfig> = Object.freeze({
  target: "browser@orb",
  remoteDebugPort: 9222,
  sshCommand: "ssh",
  remoteNodePath: "/usr/bin/node",
});

export const PRODUCTION_NATIVE_BLOCKED_REASON =
  "native browser backend is not qualified for this agent";

export type ProductionNativeConnect = (
  tunnel: SshTunnelConfig,
) => Promise<NativeBrowserConnection> | NativeBrowserConnection;

export function isProductionNativeAgent(agentName: string): agentName is ProductionNativeAgentName {
  return (PRODUCTION_NATIVE_AGENT_NAMES as readonly string[]).includes(agentName);
}

function productionConnect(tunnel: SshTunnelConfig): Promise<NativeBrowserConnection> {
  return connectNativeBrowser({ tunnel: { ...tunnel } });
}

/**
 * Build the trusted runtime binding resolver for one loaded production agent.
 * The connection callback is invoked only after the runtime validates policy,
 * exact agent/session qualification and a matching Pi session ID.
 */
export function createProductionNativeBindingProvider(
  agent: LoadedAgent,
  connect: ProductionNativeConnect = productionConnect,
): NativeRuntimeBindingProvider {
  if (
    typeof connect !== "function" ||
    typeof agent?.agentName !== "string"
  ) {
    throw new TypeError("Invalid production native binding options");
  }
  const agentName = agent.agentName;
  const eligibleAgent = isProductionNativeAgent(agentName);
  return (qualification: NativeRuntimeQualification) => {
    if (!eligibleAgent || qualification.agentName !== agentName) return null;
    if (
      typeof qualification.sessionId !== "string" ||
      qualification.sessionId.length === 0 ||
      qualification.sessionId.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(qualification.sessionId)
    ) {
      return null;
    }
    const browser = agent.browser;
    if (
      !browser ||
      resolveBrowserBackend(browser) !== "native" ||
      browser.nativeError ||
      !browser.native
    ) {
      return null;
    }
    return {
      agentName,
      sessionId: qualification.sessionId,
      connect: () => connect({ ...PRODUCTION_NATIVE_TUNNEL }),
    };
  };
}
