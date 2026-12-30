import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadAgentConfig, type LoadedAgent } from "../src/config.ts";
import type { NativeBrowserConnection, SshTunnelConfig } from "../src/native/connection.ts";
import {
  PRODUCTION_NATIVE_AGENT_NAMES,
  PRODUCTION_NATIVE_TUNNEL,
  createProductionNativeBindingProvider,
  isProductionNativeAgent,
} from "../src/native/production.ts";
import { resolveNativeRuntimePolicy } from "../src/native/runtime.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..", "..");

function loadRepositoryAgent(name: string): LoadedAgent {
  const agentFile = path.join(REPO_ROOT, "agents", name, "index.md");
  const loaded = loadAgentConfig({
    env: {
      PI_INTERACTIVE_SUBAGENT: "1",
      PI_INTERACTIVE_SUBAGENT_AGENT: name,
      PI_INTERACTIVE_SUBAGENT_AGENT_FILE: agentFile,
      PI_INTERACTIVE_SUBAGENT_CHILD_ID: "11111111-2222-4333-8444-555555555555",
      PI_INTERACTIVE_SUBAGENT_RUN_ID: "20261220T000000Z-production",
    },
  });
  assert.ok(loaded, `${name} should load`);
  return loaded;
}

test("all seven migrated repository agents load native-only configs without MCP or token reads", async () => {
  assert.deepEqual(
    [...PRODUCTION_NATIVE_AGENT_NAMES],
    ["browser-vm", "reddit", "threads", "x", "slack", "appstoreconnect", "engineering"],
  );
  for (const name of PRODUCTION_NATIVE_AGENT_NAMES) {
    assert.equal(isProductionNativeAgent(name), true);
    const agent = loadRepositoryAgent(name);
    assert.equal(agent.agentName, name);
    assert.ok(agent.browser, `${name} browser`);
    assert.equal(agent.browser.backend, "native", `${name} backend`);
    assert.equal(agent.browser.nativeError, null, `${name} nativeError`);
    assert.equal(agent.browser.error, null, `${name} error`);
    assert.equal(agent.browser.token, null, `${name} token must not be read`);
    assert.equal(agent.browser.controlDir, null, `${name} no legacy control dir`);
    assert.equal(agent.browser.closeOnSettle, false, `${name} no legacy closeOnSettle`);
    assert.ok(agent.browser.native, `${name} native block`);
    assert.equal(agent.browser.native.enforcementMode, "action-content", `${name} enforcement`);
    assert.ok(
      agent.toolAllowlist && agent.toolAllowlist.length > 0,
      `${name} explicit tools allowlist`,
    );
    assert.equal(
      agent.toolAllowlist.some((tool) => tool.startsWith("mcp__")),
      false,
      `${name} must not allow MCP tools`,
    );

    const resolution = await resolveNativeRuntimePolicy(agent);
    assert.equal(resolution.ok, true, `${name}: ${resolution.ok ? "" : resolution.message}`);
    if (!resolution.ok) continue;
    assert.equal(resolution.policy.enforcementMode, "action-content");
    assert.equal(resolution.policy.mainDocumentOnly, false);
    assert.ok(resolution.policy.capabilities.includes("navigate"));
    assert.ok(resolution.policy.capabilities.includes("frames"));
    assert.ok(resolution.policy.capabilities.includes("snapshot"));
    assert.ok(resolution.policy.capabilities.includes("press"));
    if (name !== "slack") {
      assert.ok(resolution.policy.capabilities.includes("scroll"));
    }
    assert.ok(
      resolution.toolNames.every((tool) =>
        agent.toolAllowlist?.some((entry) => entry === tool || entry === "*"),
      ),
      `${name} registered tools must be explicitly allowlisted`,
    );
    for (const tool of resolution.toolNames) {
      assert.ok(
        agent.toolAllowlist?.includes(tool),
        `${name} allowlist should include ${tool}`,
      );
    }

    if (name === "browser-vm" || name === "engineering") {
      assert.deepEqual([...resolution.policy.allowedOrigins], ["https://*"], `${name} public web`);
    } else {
      assert.equal(
        resolution.policy.allowedOrigins.includes("https://*"),
        false,
        `${name} must remain domain-restricted`,
      );
    }
    if (name === "reddit") {
      assert.ok(resolution.policy.allowedOrigins.some((origin) => origin.includes("reddit.com")));
    }
    if (name === "threads") {
      assert.ok(resolution.policy.allowedOrigins.some((origin) => origin.includes("threads.com")));
    }
    if (name === "x") {
      assert.ok(resolution.policy.allowedOrigins.includes("https://x.com"));
      assert.ok(resolution.policy.allowedOrigins.includes("https://*.x.com"));
      assert.ok(resolution.policy.allowedOrigins.includes("https://twitter.com"));
      assert.ok(resolution.policy.allowedOrigins.includes("https://*.twitter.com"));
      assert.deepEqual(agent.browser?.native?.pacing, {
        minIntervalMs: 8_000,
        maxIntervalMs: 15_000,
        cooldownEvery: 12,
        cooldownMs: 60_000,
      });
    }
    if (name === "slack") {
      assert.deepEqual([...resolution.policy.allowedOrigins], [
        "https://slack.com",
        "https://*.slack.com",
      ]);
    }
    if (name === "appstoreconnect") {
      assert.deepEqual([...resolution.policy.allowedOrigins], [
        "https://appstoreconnect.apple.com",
        "https://developer.apple.com",
        "https://idmsa.apple.com",
        "https://appleid.apple.com",
        "https://apps.apple.com",
      ]);
    }
    if (name === "slack") {
      assert.ok(resolution.toolNames.includes("browser_press"));
      assert.equal(resolution.toolNames.includes("browser_type"), false);
    }
    if (name === "engineering") {
      assert.equal(resolution.toolNames.includes("browser_type"), false);
      assert.equal(resolution.toolNames.includes("browser_screenshot"), false);
    }
    if (name === "browser-vm" || name === "appstoreconnect") {
      assert.ok(resolution.toolNames.includes("browser_screenshot"));
      assert.ok(resolution.policy.maxOutputBytes >= 1_048_576);
    }
  }
});

test("production binding uses one fixed SSH-loopback tunnel and exact agent/session input", async () => {
  const agent = loadRepositoryAgent("browser-vm");
  const tunnels: SshTunnelConfig[] = [];
  const fakeConnection = { state: "active" } as unknown as NativeBrowserConnection;
  const provider = createProductionNativeBindingProvider(agent, async (tunnel) => {
    tunnels.push(tunnel);
    return fakeConnection;
  });
  assert.equal(typeof provider, "function");
  if (typeof provider !== "function") return;
  const qualification = {
    agent,
    agentName: "browser-vm",
    sessionId: "sess_production_fixture_1",
  };
  const binding = provider(qualification);
  assert.ok(binding);
  assert.equal(binding.agentName, "browser-vm");
  assert.equal(binding.sessionId, "sess_production_fixture_1");
  assert.equal(tunnels.length, 0, "connect is deferred until activation");
  const connection = await binding.connect();
  assert.equal(connection, fakeConnection);
  assert.equal(tunnels.length, 1);
  assert.deepEqual(tunnels[0], {
    target: "browser@orb",
    remoteDebugPort: 9222,
    sshCommand: "ssh",
    remoteNodePath: "/usr/bin/node",
  });
  assert.equal(PRODUCTION_NATIVE_TUNNEL.target, "browser@orb");
  assert.equal(PRODUCTION_NATIVE_TUNNEL.remoteDebugPort, 9222);
  assert.equal(Object.isFrozen(PRODUCTION_NATIVE_TUNNEL), true);

  // Environment values cannot override the trusted connection target or port.
  const previousTarget = process.env.PI_BROWSER_NATIVE_TARGET;
  const previousPort = process.env.PI_BROWSER_NATIVE_PORT;
  process.env.PI_BROWSER_NATIVE_TARGET = "public.example";
  process.env.PI_BROWSER_NATIVE_PORT = "9444";
  try {
    const second = provider(qualification);
    assert.ok(second);
    await second.connect();
    assert.equal(tunnels[1]?.target, "browser@orb");
    assert.equal(tunnels[1]?.remoteDebugPort, 9222);
  } finally {
    if (previousTarget === undefined) delete process.env.PI_BROWSER_NATIVE_TARGET;
    else process.env.PI_BROWSER_NATIVE_TARGET = previousTarget;
    if (previousPort === undefined) delete process.env.PI_BROWSER_NATIVE_PORT;
    else process.env.PI_BROWSER_NATIVE_PORT = previousPort;
  }
});

test("production binding refuses unqualified agents, mismatches and invalid native configs", () => {
  const agent = loadRepositoryAgent("reddit");
  let connectCalls = 0;
  const provider = createProductionNativeBindingProvider(agent, async () => {
    connectCalls += 1;
    throw new Error("must not connect");
  });
  if (typeof provider !== "function") return;

  assert.equal(provider({ agent, agentName: "browser-vm", sessionId: "sess_1" }), null);
  assert.equal(provider({ agent, agentName: "installed-only", sessionId: "sess_1" }), null);
  assert.equal(provider({ agent, agentName: "reddit", sessionId: "" }), null);

  const unqualified: LoadedAgent = { ...agent, agentName: "unqualified-agent" };
  const unqualifiedProvider = createProductionNativeBindingProvider(unqualified, async () => {
    connectCalls += 1;
    throw new Error("must not connect");
  });
  if (typeof unqualifiedProvider === "function") {
    assert.equal(
      unqualifiedProvider({ agent: unqualified, agentName: "unqualified-agent", sessionId: "sess_1" }),
      null,
    );
  }

  const invalid: LoadedAgent = {
    ...agent,
    browser: { ...agent.browser!, native: null, nativeError: "invalid policy" },
  };
  const invalidProvider = createProductionNativeBindingProvider(invalid, async () => {
    connectCalls += 1;
    throw new Error("must not connect");
  });
  if (typeof invalidProvider === "function") {
    assert.equal(
      invalidProvider({ agent: invalid, agentName: "reddit", sessionId: "sess_1" }),
      null,
    );
  }
  assert.equal(connectCalls, 0);

  assert.throws(
    () => createProductionNativeBindingProvider(agent, null as never),
    TypeError,
  );
  assert.throws(
    () => createProductionNativeBindingProvider(null as never),
    TypeError,
  );
});
