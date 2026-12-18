import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createNativeChildLifecycle } from "../index.ts";
import {
  NATIVE_BACKEND_BLOCKED_REASON,
  loadAgentConfig,
  resolveBrowserBackend,
  type LoadedAgent,
} from "../src/config.ts";

const CHILD_ID = "11111111-2222-4333-8444-555555555555";

async function scratch(): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), "pi-browser-config-")));
}

async function writeAgent(
  root: string,
  content: string,
  options: { directory?: boolean; name?: string } = {},
): Promise<{ agentFile: string; agentDir: string }> {
  const name = options.name ?? "reddit";
  const agentDir = options.directory === false ? root : path.join(root, name);
  const agentFile = options.directory === false ? path.join(root, `${name}.md`) : path.join(agentDir, "index.md");
  await mkdir(path.dirname(agentFile), { recursive: true });
  await writeFile(agentFile, content);
  return { agentFile, agentDir };
}

function envFor(agentFile: string, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    PI_INTERACTIVE_SUBAGENT: "1",
    PI_INTERACTIVE_SUBAGENT_AGENT: "reddit",
    PI_INTERACTIVE_SUBAGENT_AGENT_FILE: agentFile,
    PI_INTERACTIVE_SUBAGENT_CHILD_ID: CHILD_ID,
    PI_INTERACTIVE_SUBAGENT_RUN_ID: "20261204T000000Z-abcdef",
    PI_INTERACTIVE_SUBAGENT_RUN_DIR: "/tmp/ia-runs/20261204T000000Z-abcdef",
    ...overrides,
  };
}

const BROWSER_AGENT = `---
name: reddit
description: Browser agent with memory
browser:
  tokenFile: ./token.txt
  profileDirName: "Profile 1"
  sessionColor: orange
  background: true
  allowedOrigins:
    - "https://*.reddit.com"
memory:
  dir: memory
---

Research Reddit.
`;

test("loads browser config, token, memory, and per-run session name", async () => {
  const root = await scratch();
  try {
    const { agentFile, agentDir } = await writeAgent(root, BROWSER_AGENT);
    await writeFile(path.join(agentDir, "token.txt"), "token-value\n", { mode: 0o600 });

    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.equal(loaded.agentName, "reddit");
    assert.equal(loaded.agentDir, agentDir);
    assert.equal(loaded.memory.enabled, true);
    assert.equal(loaded.memory.dir, path.join(agentDir, "memory"));
    assert.ok(loaded.browser);
    assert.equal(loaded.browser.backend, "mcp");
    assert.equal(loaded.browser.token, "token-value");
    assert.equal(loaded.browser.error, null);
    assert.equal(loaded.browser.sessionName, "pi-ia-reddit-11111111");
    assert.equal(loaded.browser.profileDirName, "Profile 1");
    assert.deepEqual(loaded.browser.allowedOrigins, ["https://*.reddit.com"]);
    assert.equal(loaded.browser.outputDir, "/tmp/ia-runs/20261204T000000Z-abcdef/browser");
    assert.equal(loaded.browser.closeOnSettle, true);
    assert.equal(loaded.browser.controlDir, "/tmp/ia-runs/20261204T000000Z-abcdef/browser-control");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("older parents can still supply the legacy child markers", async () => {
  const root = await scratch();
  try {
    const { agentFile } = await writeAgent(root, BROWSER_AGENT);
    const env = { PI_HC_SUBAGENT: "1", PI_HC_AGENT_FILE: agentFile, PI_HC_RUN_DIR: root };
    assert.equal(loadAgentConfig({ env })?.browser?.controlDir, path.join(root, "browser-control"));
    assert.equal(loadAgentConfig({ env: { ...env, PI_INTERACTIVE_SUBAGENT: "0" } }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("explicit mcp matches the omitted backend default", async () => {
  const root = await scratch();
  try {
    const { agentFile, agentDir } = await writeAgent(
      root,
      BROWSER_AGENT.replace("browser:\n", "browser:\n  backend: mcp\n"),
    );
    await writeFile(path.join(agentDir, "token.txt"), "token-value\n", { mode: 0o600 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "mcp");
    assert.equal(loaded.browser.token, "token-value");
    assert.equal(loaded.browser.error, null);
    assert.equal(loaded.browser.closeOnSettle, true);
    assert.equal(loaded.browser.controlDir, "/tmp/ia-runs/20261204T000000Z-abcdef/browser-control");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native backend is selected without reading a token or legacy MCP cleanup", async () => {
  const root = await scratch();
  try {
    const agent = BROWSER_AGENT.replace("browser:\n", "browser:\n  backend: native\n")
      .replace("tokenFile: ./token.txt", "tokenFile: ./missing-token.txt")
      .replace("profileDirName: \"Profile 1\"", "profileDirName: \"Profile 1\"\n  closeOnSettle: true\n  chromeUserDataDir: /tmp/chrome-legacy\n  resumeSession: true");
    const { agentFile, agentDir } = await writeAgent(root, agent);
    // A valid token file must not be read for native selection either.
    await writeFile(path.join(agentDir, "token.txt"), "native-secret\n", { mode: 0o644 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "native");
    assert.equal(loaded.browser.token, null);
    assert.match(loaded.browser.error ?? "", /native browser backend is blocked/);
    assert.ok(!(loaded.browser.error ?? "").includes("token"));
    assert.equal(loaded.browser.closeOnSettle, false);
    assert.equal(loaded.browser.controlDir, null);
    assert.equal(loaded.browser.chromeUserDataDir, null);
    assert.equal(loaded.browser.resumeSession, false);
    assert.ok(!loaded.warnings.some((warning) => warning.includes("token") || warning.includes("resumeSession")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native backend with no token file is selectable and stays blocked", async () => {
  const root = await scratch();
  try {
    const agent = BROWSER_AGENT.replace("browser:\n", "browser:\n  backend: native\n")
      .replace("  tokenFile: ./token.txt\n", "");
    const { agentFile } = await writeAgent(root, agent);
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "native");
    assert.equal(loaded.browser.token, null);
    assert.match(loaded.browser.error ?? "", /native browser backend is blocked/);
    assert.ok(!(loaded.browser.error ?? "").includes("tokenFile"));
    assert.equal(loaded.browser.controlDir, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid backend selections are rejected before token reads and never fall back", async () => {
  for (const invalid of ["playwright", "MCP", "native ", "", 123, null]) {
    const root = await scratch();
    try {
      const agent = BROWSER_AGENT.replace(
        "browser:\n",
        `browser:\n  backend: ${typeof invalid === "string" ? JSON.stringify(invalid) : String(invalid)}\n`,
      );
      const { agentFile, agentDir } = await writeAgent(root, agent);
      await writeFile(path.join(agentDir, "token.txt"), "invalid-secret\n", { mode: 0o644 });
      const loaded = loadAgentConfig({ env: envFor(agentFile) });
      assert.ok(loaded?.browser);
      assert.equal(loaded.browser.backend, null);
      assert.equal(loaded.browser.token, null);
      assert.equal(loaded.browser.error, 'browser.backend must be "mcp" or "native"');
      assert.equal(loaded.browser.closeOnSettle, false);
      assert.equal(loaded.browser.controlDir, null);
      assert.ok(!(loaded.browser.error ?? "").includes("chmod"));
      assert.ok(!(loaded.browser.error ?? "").includes("does not exist"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("native backend does not warn about missing MCP tool allowlists", async () => {
  const root = await scratch();
  try {
    const agent = BROWSER_AGENT.replace("browser:\n", "browser:\n  backend: native\n")
      .replace("  tokenFile: ./token.txt\n", "")
      .replace("description: Browser agent with memory", "description: Browser agent with memory\ntools:\n  - read");
    const { agentFile } = await writeAgent(root, agent);
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.ok(!loaded.warnings.some((warning) => warning.includes("mcp__")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory-only agents load memory without a browser config", async () => {
  const root = await scratch();
  try {
    const { agentFile } = await writeAgent(
      root,
      `---\nname: memory-only\ndescription: Memory only\nmemory:\n  dir: memory\n---\n\nRemember.\n`,
    );
    const loaded = loadAgentConfig({ env: envFor(agentFile, { PI_INTERACTIVE_SUBAGENT_AGENT: "memory-only" }) });
    assert.ok(loaded);
    assert.equal(loaded.browser, null);
    assert.equal(loaded.memory.enabled, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a group/world-readable token file is rejected", async () => {
  const root = await scratch();
  try {
    const { agentFile, agentDir } = await writeAgent(root, BROWSER_AGENT);
    const tokenFile = path.join(agentDir, "token.txt");
    await writeFile(tokenFile, "token-value\n", { mode: 0o600 });
    await chmod(tokenFile, 0o644);

    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.token, null);
    assert.match(loaded.browser.error ?? "", /chmod 600/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing token file disables the browser with a clear error", async () => {
  const root = await scratch();
  try {
    const { agentFile } = await writeAgent(root, BROWSER_AGENT);
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.token, null);
    assert.match(loaded.browser.error ?? "", /does not exist/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the parent session and agents without browser/memory do nothing", async () => {
  const root = await scratch();
  try {
    const { agentFile } = await writeAgent(root, BROWSER_AGENT);
    assert.equal(loadAgentConfig({ env: envFor(agentFile, { PI_INTERACTIVE_SUBAGENT: undefined }) }), null);

    const plain = await writeAgent(
      root,
      `---\nname: plain\ndescription: plain agent\n---\n\nDo plain work.\n`,
      { name: "plain" },
    );
    assert.equal(loadAgentConfig({ env: envFor(plain.agentFile, { PI_INTERACTIVE_SUBAGENT_AGENT: "plain" }) }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("flat agent files keep memory in a sibling directory named after the agent", async () => {
  const root = await scratch();
  try {
    const { agentFile, agentDir } = await writeAgent(root, BROWSER_AGENT, { directory: false });
    await writeFile(path.join(root, "token.txt"), "token-value\n", { mode: 0o600 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.equal(loaded.agentDir, path.join(agentDir, "reddit"));
    assert.equal(loaded.memory.dir, path.join(agentDir, "reddit", "memory"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("warns when the tools allowlist filters out capability tools", async () => {
  const root = await scratch();
  try {
    const agent = BROWSER_AGENT.replace("description: Browser agent with memory", "description: Browser agent with memory\ntools:\n  - read");
    const { agentFile, agentDir } = await writeAgent(root, agent);
    await writeFile(path.join(agentDir, "token.txt"), "token-value\n", { mode: 0o600 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.ok(loaded.warnings.some((warning) => warning.includes("agent_memory_*")));
    assert.ok(loaded.warnings.some((warning) => warning.includes("mcp__browser__*")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory.dir cannot escape the agent directory", async () => {
  const root = await scratch();
  try {
    const { agentFile } = await writeAgent(root, BROWSER_AGENT.replace("dir: memory", "dir: ../outside"));
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.equal(loaded.memory.enabled, false);
    assert.ok(loaded.warnings.some((warning) => warning.includes("memory.dir")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isolated fixture definitions select MCP by omission and explicit rollback", async () => {
  const cases = [
    { label: "omitted", content: BROWSER_AGENT },
    { label: "explicit-rollback", content: BROWSER_AGENT.replace("browser:\n", "browser:\n  backend: mcp\n") },
  ];
  for (const entry of cases) {
    const root = await scratch();
    try {
      const { agentFile, agentDir } = await writeAgent(root, entry.content);
      await writeFile(path.join(agentDir, "token.txt"), "synthetic-token-value\n", { mode: 0o600 });
      const loaded = loadAgentConfig({ env: envFor(agentFile) });
      assert.ok(loaded?.browser, entry.label);
      assert.equal(loaded.browser.backend, "mcp", entry.label);
      assert.equal(resolveBrowserBackend(loaded.browser), "mcp", entry.label);
      assert.equal(loaded.browser.error, null, entry.label);
      assert.equal(loaded.browser.token, "synthetic-token-value", entry.label);
      assert.equal(loaded.browser.closeOnSettle, true, entry.label);
      assert.equal(
        loaded.browser.controlDir,
        "/tmp/ia-runs/20261204T000000Z-abcdef/browser-control",
        entry.label,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("rollback selects MCP for new sessions while an in-flight synthetic native lifecycle drains once", async () => {
  const root = await scratch();
  try {
    const tabs: { id: string; kind: "owned" | "human"; closed: boolean }[] = [
      { id: "synthetic-native-owned-tab", kind: "owned", closed: false },
      { id: "synthetic-human-tab-1", kind: "human", closed: false },
      { id: "synthetic-human-tab-2", kind: "human", closed: false },
    ];
    const nativeOperations: string[] = [];
    const shutdownReasons: string[] = [];
    let activations = 0;
    const lifecycle = createNativeChildLifecycle({
      activate() {
        activations += 1;
        nativeOperations.push("initial-operation");
        return {
          status: "active",
          session: {
            shutdown(reason: string) {
              shutdownReasons.push(reason);
              for (const tab of tabs) {
                if (tab.kind === "owned" && !tab.closed) tab.closed = true;
              }
            },
          },
        };
      },
    });
    const syntheticAgent = { agentName: "synthetic-native-inflight" } as unknown as LoadedAgent;

    assert.equal(lifecycle.active, false);
    const activation = await lifecycle.activate(syntheticAgent);
    assert.equal(activation.status, "active");
    assert.equal(lifecycle.active, true);
    assert.equal(activations, 1);

    const newSessionFixtures = [
      { label: "omitted", content: BROWSER_AGENT },
      { label: "explicit-rollback", content: BROWSER_AGENT.replace("browser:\n", "browser:\n  backend: mcp\n") },
    ];
    for (const entry of newSessionFixtures) {
      const { agentFile, agentDir } = await writeAgent(path.join(root, entry.label), entry.content);
      await writeFile(path.join(agentDir, "token.txt"), "synthetic-token-value\n", { mode: 0o600 });
      const loaded = loadAgentConfig({ env: envFor(agentFile) });
      assert.ok(loaded?.browser, entry.label);
      assert.equal(loaded.browser.backend, "mcp", entry.label);
      assert.equal(resolveBrowserBackend(loaded.browser), "mcp", entry.label);
      assert.equal(loaded.browser.error, null, entry.label);
      assert.equal(loaded.browser.closeOnSettle, true, entry.label);
    }

    assert.equal(lifecycle.active, true, "starting new MCP sessions leaves the in-flight native session to drain");
    assert.deepEqual(nativeOperations, ["initial-operation"], "new MCP sessions do not replay native work");

    await lifecycle.shutdown("rollback-drain");
    assert.deepEqual(shutdownReasons, ["rollback-drain"]);
    assert.equal(lifecycle.active, false);
    assert.deepEqual(
      tabs.map((tab) => [tab.id, tab.closed]),
      [
        ["synthetic-native-owned-tab", true],
        ["synthetic-human-tab-1", false],
        ["synthetic-human-tab-2", false],
      ],
      "drain closes only the owned native tab and leaves human tabs untouched",
    );
    assert.deepEqual(nativeOperations, ["initial-operation"], "drain does not replay actions");

    await lifecycle.shutdown("rollback-reload");
    assert.deepEqual(shutdownReasons, ["rollback-drain"], "shutdown drains once and is idempotent");
    const afterClose = await lifecycle.activate(syntheticAgent);
    assert.equal(afterClose.status, "blocked");
    assert.equal(afterClose.status === "blocked" ? afterClose.error : null, NATIVE_BACKEND_BLOCKED_REASON);
    assert.equal(activations, 1);
    assert.deepEqual(nativeOperations, ["initial-operation"], "post-rollback activation never replays");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rollback gate keeps live qualification blocked while exercising offline rehearsal", async () => {
  const { parseVmProbeArgs, runVmRollback, VM_ROLLBACK_PENDING } = await import("../bench/vm.ts");
  const options = parseVmProbeArgs(["--rollback"]);
  assert.equal(options.rollback, true);
  assert.throws(() => parseVmProbeArgs(["--rollback", "--child"]), /mutually exclusive/);

  const blockedByMissing = await runVmRollback({});
  assert.equal(blockedByMissing.status, "blocked");
  assert.equal(blockedByMissing.checks.approval, "blocked");
  assert.equal(blockedByMissing.checks.livePrerequisites, "blocked");
  assert.equal(blockedByMissing.checks.offlineRehearsal, "passed");
  assert.equal(blockedByMissing.evidence.offline.syntheticOnly, true);
  assert.equal(blockedByMissing.evidence.offline.provesBrowserBehavior, false);
  assert.equal(blockedByMissing.evidence.offline.realCredentialsUsed, false);
  assert.equal(blockedByMissing.evidence.live.externalAccessAttempted, false);
  assert.equal(blockedByMissing.evidence.qualification.defaultSwitchAuthorized, false);
  assert.ok(blockedByMissing.missing.length > 0);
  assert.deepEqual(blockedByMissing.pending, [...VM_ROLLBACK_PENDING]);

  const complete = await runVmRollback({
    PI_VM_PROBE_APPROVED: "1",
    PI_VM_PROBE_TARGET: "user@approved-host",
    PI_VM_PROBE_DEBUG_PORT: "9222",
    PI_VM_PROBE_MACHINE: "browser",
    PI_VM_PROBE_LOCAL_PRINCIPAL_ARGV: JSON.stringify(["probe", "local"]),
    PI_VM_PROBE_NON_VM_HOST_ARGV: JSON.stringify(["probe", "remote"]),
    PI_VM_PROBE_OPERATOR_CONFIRM: "restart-login-retention,vnc",
  });
  assert.equal(complete.status, "blocked");
  assert.equal(complete.checks.approval, "passed");
  assert.equal(complete.checks.livePrerequisites, "passed");
  assert.equal(complete.checks.offlineRehearsal, "passed");
  assert.equal(complete.evidence.live.externalAccessAttempted, false);
  assert.equal(complete.evidence.nativeRuntime.status, "blocked");
  assert.equal(complete.evidence.nativeRuntime.overrideAvailable, false);
});

test("parses explicit native policy config with tool allowlist and ignores legacy MCP fields", async () => {
  const root = await scratch();
  try {
    const content = `---
name: reddit
description: Native config fixture
tools:
  - read
  - browser_open
  - browser_snapshot
  - browser_click
browser:
  backend: native
  tokenFile: ./token.txt
  profileDirName: "Profile 1"
  closeOnSettle: true
  resumeSession: true
  chromeUserDataDir: /tmp/legacy-chrome
  allowedOrigins:
    - "https://*.reddit.com"
  blockedOrigins:
    - "https://ads.reddit.com"
  native:
    enforcementMode: action-content
    capabilities:
      - navigate
      - frames
      - snapshot
      - click
    allowedSchemes:
      - https
    maxOutputBytes: 32768
memory:
  dir: memory
---

Research.
`;
    const { agentFile, agentDir } = await writeAgent(root, content);
    await writeFile(path.join(agentDir, "token.txt"), "native-secret-token\n", { mode: 0o600 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "native");
    assert.equal(loaded.browser.token, null, "legacy token file must not be read for native");
    assert.equal(loaded.browser.nativeError, null);
    assert.match(loaded.browser.error ?? "", /native browser backend is blocked/);
    assert.equal(loaded.browser.closeOnSettle, false);
    assert.equal(loaded.browser.controlDir, null);
    assert.equal(loaded.browser.chromeUserDataDir, null);
    assert.equal(loaded.browser.resumeSession, false);
    assert.deepEqual(loaded.browser.native?.capabilities, ["navigate", "frames", "snapshot", "click"]);
    assert.equal(loaded.browser.native?.enforcementMode, "action-content");
    assert.deepEqual(loaded.browser.native?.allowedSchemes, ["https"]);
    assert.equal(loaded.browser.native?.maxOutputBytes, 32768);
    assert.deepEqual(loaded.toolAllowlist, ["read", "browser_open", "browser_snapshot", "browser_click"]);
    assert.ok(!loaded.warnings.some((warning) => warning.includes("native-secret-token")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid explicit native config fails closed without echoing secrets or fallback", async () => {
  const base = `---
name: reddit
description: Native invalid fixture
tools:
  - browser_open
browser:
  backend: native
  allowedOrigins:
    - "https://fixture.invalid"
  native:
    enforcementMode: action-content
    capabilities:
      - navigate
memory:
  dir: memory
---

Research.
`;
  const cases: Array<{ label: string; content: string; match: RegExp }> = [
    {
      label: "omitted enforcement mode",
      content: base.replace("    enforcementMode: action-content\n", ""),
      match: /enforcementMode|action-content/,
    },
    {
      label: "strict pre-request mode",
      content: base.replace("enforcementMode: action-content", "enforcementMode: pre-request"),
      match: /enforcementMode|action-content/,
    },
    {
      label: "connection/secret field in native block",
      content: base.replace(
        "    capabilities:\n      - navigate\n",
        "    capabilities:\n      - navigate\n    sshCommand: /bin/evil-ssh\n    target: user@evil.example\n    token: SECRET_NATIVE_TOKEN\n",
      ),
      match: /browser\.native configuration is invalid/,
    },
    {
      label: "connection field at browser level",
      content: base.replace(
        "  allowedOrigins:\n    - \"https://fixture.invalid\"\n",
        "  allowedOrigins:\n    - \"https://fixture.invalid\"\n  sshCommand: /bin/evil-ssh\n  target: user@evil.example\n  secret: SECRET_NATIVE_TOKEN\n",
      ),
      match: /connection, executable, or secret fields/,
    },
    {
      label: "legacy executable fields at browser level",
      content: base.replace(
        "  allowedOrigins:\n    - \"https://fixture.invalid\"\n",
        "  allowedOrigins:\n    - \"https://fixture.invalid\"\n  command: /legacy/executable\n  args: [\"--legacy\"]\n",
      ),
      match: /connection, executable, or secret fields/,
    },
    {
      label: "missing explicit allowed origins",
      content: base.replace(
        "  allowedOrigins:\n    - \"https://fixture.invalid\"\n",
        "",
      ),
      match: /allowedOrigins/,
    },
    {
      label: "unsupported evaluate capability",
      content: base.replace("      - navigate\n", "      - navigate\n      - evaluate\n"),
      match: /invalid|unsupported/,
    },
    {
      label: "unsupported keyboard press capability in action/content mode",
      content: base
        .replace("      - navigate\n", "      - navigate\n      - press\n")
        .replace("  - browser_open\n", "  - browser_open\n  - browser_press\n"),
      match: /invalid|unsupported/,
    },
    {
      label: "mixed main-document capability",
      content: base.replace(
        "      - navigate\n",
        '      - read_main_document\n      - navigate\n    allowedMainDocumentUrls:\n      - "https://fixture.invalid/doc"\n',
      ),
      match: /invalid|main-document|capabilit/i,
    },
    {
      label: "main-document URL with query",
      content: base.replace(
        "      - navigate\n",
        '      - read_main_document\n    allowedMainDocumentUrls:\n      - "https://fixture.invalid/doc?token=SECRET_QUERY"\n',
      ).replace("  - browser_open\n", "  - browser_read_main_document\n"),
      match: /invalid|query|URL/i,
    },
    {
      label: "unknown native key",
      content: base.replace("      - navigate\n", "      - navigate\n    unknownKey: SECRET_NATIVE_TOKEN\n"),
      match: /browser\.native configuration is invalid/,
    },
  ];

  for (const entry of cases) {
    const fixtureRoot = await scratch();
    try {
      const { agentFile } = await writeAgent(fixtureRoot, entry.content);
      const loaded = loadAgentConfig({ env: envFor(agentFile) });
      assert.ok(loaded?.browser, entry.label);
      assert.equal(loaded.browser.backend, "native", entry.label);
      assert.equal(loaded.browser.token, null, entry.label);
      assert.equal(loaded.browser.native, null, entry.label);
      assert.ok(loaded.browser.nativeError, entry.label);
      assert.match(loaded.browser.error ?? "", entry.match, entry.label);
      assert.equal(JSON.stringify(loaded.browser).includes("SECRET_NATIVE_TOKEN"), false, entry.label);
      assert.equal(JSON.stringify(loaded.browser).includes("SECRET_QUERY"), false, entry.label);
      assert.equal(JSON.stringify(loaded.browser).includes("/bin/evil-ssh"), false, entry.label);
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("native block is ignored with a warning when MCP is selected", async () => {
  const root = await scratch();
  try {
    const content = BROWSER_AGENT.replace(
      "browser:\n",
      "browser:\n  native:\n    enforcementMode: action-content\n    capabilities:\n      - navigate\n",
    );
    const { agentFile, agentDir } = await writeAgent(root, content);
    await writeFile(path.join(agentDir, "token.txt"), "token-value\n", { mode: 0o600 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "mcp");
    assert.equal(loaded.browser.token, "token-value");
    assert.equal(loaded.browser.native, null);
    assert.equal(loaded.browser.nativeError, null);
    assert.equal(loaded.browser.error, null);
    assert.ok(loaded.warnings.some((warning) => warning.includes("browser.native is ignored")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
