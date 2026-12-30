import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createNativeChildLifecycle } from "../index.ts";
import {
  LEGACY_MCP_BACKEND_REMOVED_REASON,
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

const NATIVE_BROWSER_AGENT = `---
name: reddit
description: Native browser agent with memory
tools:
  - read
  - grep
  - agent_memory_*
  - browser_open
  - browser_snapshot
  - browser_click
browser:
  backend: native
  allowedOrigins:
    - "https://*.reddit.com"
    - "https://reddit.com"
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

Research Reddit.
`;

const LEGACY_MCP_AGENT = `---
name: reddit
description: Legacy MCP agent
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

test("loads explicit native browser config, memory, and tool allowlist without reading a token", async () => {
  const root = await scratch();
  try {
    const { agentFile, agentDir } = await writeAgent(root, NATIVE_BROWSER_AGENT);
    await writeFile(path.join(agentDir, "token.txt"), "token-value\n", { mode: 0o600 });

    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.equal(loaded.agentName, "reddit");
    assert.equal(loaded.agentDir, agentDir);
    assert.equal(loaded.memory.enabled, true);
    assert.equal(loaded.memory.dir, path.join(agentDir, "memory"));
    assert.ok(loaded.browser);
    assert.equal(loaded.browser.backend, "native");
    assert.equal(loaded.browser.token, null);
    assert.equal(loaded.browser.error, null);
    assert.equal(loaded.browser.nativeError, null);
    assert.deepEqual(loaded.browser.native?.capabilities, ["navigate", "frames", "snapshot", "click"]);
    assert.equal(loaded.browser.native?.enforcementMode, "action-content");
    assert.deepEqual(loaded.browser.native?.allowedSchemes, ["https"]);
    assert.equal(loaded.browser.native?.maxOutputBytes, 32768);
    assert.equal(loaded.browser.sessionName, "pi-ia-reddit-11111111");
    assert.equal(loaded.browser.outputDir, "/tmp/ia-runs/20261204T000000Z-abcdef/browser");
    assert.equal(loaded.browser.closeOnSettle, false);
    assert.equal(loaded.browser.controlDir, null);
    assert.deepEqual(loaded.browser.allowedOrigins, ["https://*.reddit.com", "https://reddit.com"]);
    assert.deepEqual(loaded.browser.blockedOrigins, ["https://ads.reddit.com"]);
    assert.deepEqual(loaded.toolAllowlist, [
      "read",
      "grep",
      "agent_memory_*",
      "browser_open",
      "browser_snapshot",
      "browser_click",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parses optional native pacing guardrail and fails closed on invalid pacing", async () => {
  const root = await scratch();
  try {
    const pacingBlock = [
      "    pacing:",
      "      minIntervalMs: 8000",
      "      maxIntervalMs: 15000",
      "      cooldownEvery: 12",
      "      cooldownMs: 60000",
    ].join("\n");
    const { agentFile } = await writeAgent(
      root,
      NATIVE_BROWSER_AGENT.replace("    maxOutputBytes: 32768\n", `    maxOutputBytes: 32768\n${pacingBlock}\n`),
    );
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.nativeError, null);
    assert.deepEqual(loaded.browser.native?.pacing, {
      minIntervalMs: 8000,
      maxIntervalMs: 15000,
      cooldownEvery: 12,
      cooldownMs: 60000,
    });

    const invalidPacing = ["    pacing:", "      minIntervalMs: 9000", "      maxIntervalMs: 8000", "      cooldownEvery: 12", "      cooldownMs: 60000"].join("\n");
    const { agentFile: invalidFile } = await writeAgent(
      root,
      NATIVE_BROWSER_AGENT.replace("    maxOutputBytes: 32768\n", `    maxOutputBytes: 32768\n${invalidPacing}\n`),
      { name: "invalid-pacing" },
    );
    const invalid = loadAgentConfig({ env: envFor(invalidFile, { PI_INTERACTIVE_SUBAGENT_AGENT: "invalid-pacing" }) });
    assert.ok(invalid?.browser);
    assert.equal(invalid.browser.native, null);
    assert.match(invalid.browser.nativeError ?? "", /maxIntervalMs must be >= minIntervalMs/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("public HTTPS wildcard allowedOrigins is accepted for public browsing agents", async () => {
  const root = await scratch();
  try {
    const content = NATIVE_BROWSER_AGENT.replace(
      '    - "https://*.reddit.com"\n    - "https://reddit.com"\n',
      '    - "https://*"\n',
    );
    const { agentFile } = await writeAgent(root, content);
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "native");
    assert.equal(loaded.browser.nativeError, null);
    assert.equal(loaded.browser.error, null);
    assert.deepEqual(loaded.browser.allowedOrigins, ["https://*"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("older parents can still supply the legacy child markers", async () => {
  const root = await scratch();
  try {
    const { agentFile } = await writeAgent(root, NATIVE_BROWSER_AGENT);
    const env = { PI_HC_SUBAGENT: "1", PI_HC_AGENT_FILE: agentFile, PI_HC_RUN_DIR: root };
    const loaded = loadAgentConfig({ env });
    assert.equal(loaded?.browser?.backend, "native");
    assert.equal(loaded?.browser?.controlDir, null);
    assert.equal(loadAgentConfig({ env: { ...env, PI_INTERACTIVE_SUBAGENT: "0" } }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("omitted and explicit mcp backends are rejected before token reads with no fallback", async () => {
  const cases = [
    { label: "omitted", content: LEGACY_MCP_AGENT, match: /native is required|MCP/ },
    {
      label: "explicit mcp",
      content: LEGACY_MCP_AGENT.replace("browser:\n", "browser:\n  backend: mcp\n"),
      match: /MCP backend is not available/,
    },
  ];
  for (const entry of cases) {
    const root = await scratch();
    try {
      const { agentFile, agentDir } = await writeAgent(root, entry.content);
      // Even a readable token file must not be touched or echoed.
      await writeFile(path.join(agentDir, "token.txt"), "legacy-secret-token\n", { mode: 0o644 });
      const loaded = loadAgentConfig({ env: envFor(agentFile) });
      assert.ok(loaded?.browser, entry.label);
      assert.equal(loaded.browser.backend, null, entry.label);
      assert.equal(resolveBrowserBackend(loaded.browser), null, entry.label);
      assert.equal(loaded.browser.token, null, entry.label);
      assert.match(loaded.browser.error ?? "", entry.match, entry.label);
      assert.equal(JSON.stringify(loaded.browser).includes("legacy-secret-token"), false, entry.label);
      assert.equal(loaded.browser.closeOnSettle, false, entry.label);
      assert.equal(loaded.browser.controlDir, null, entry.label);
      assert.ok(!(loaded.browser.error ?? "").includes("chmod"), entry.label);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  assert.match(LEGACY_MCP_BACKEND_REMOVED_REASON, /native is required/);
});

test("invalid backend selections are rejected before token reads and never fall back", async () => {
  for (const invalid of ["playwright", "MCP", "native ", "", 123, null]) {
    const root = await scratch();
    try {
      const agent = LEGACY_MCP_AGENT.replace(
        "browser:\n",
        `browser:\n  backend: ${typeof invalid === "string" ? JSON.stringify(invalid) : String(invalid)}\n`,
      );
      const { agentFile, agentDir } = await writeAgent(root, agent);
      await writeFile(path.join(agentDir, "token.txt"), "invalid-secret\n", { mode: 0o644 });
      const loaded = loadAgentConfig({ env: envFor(agentFile) });
      assert.ok(loaded?.browser);
      assert.equal(loaded.browser.backend, null);
      assert.equal(loaded.browser.token, null);
      assert.equal(loaded.browser.error, 'browser.backend must be "native"');
      assert.equal(loaded.browser.closeOnSettle, false);
      assert.equal(loaded.browser.controlDir, null);
      assert.ok(!(loaded.browser.error ?? "").includes("chmod"));
      assert.ok(!(loaded.browser.error ?? "").includes("does not exist"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("native backend ignores legacy MCP fields and never reads a present token file", async () => {
  const root = await scratch();
  try {
    const agent = NATIVE_BROWSER_AGENT.replace(
      "  blockedOrigins:\n",
      "  tokenFile: ./token.txt\n  profileDirName: \"Profile 1\"\n  closeOnSettle: true\n  chromeUserDataDir: /tmp/chrome-legacy\n  resumeSession: true\n  sessionColor: orange\n  blockedOrigins:\n",
    );
    const { agentFile, agentDir } = await writeAgent(root, agent);
    await writeFile(path.join(agentDir, "token.txt"), "native-secret\n", { mode: 0o644 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "native");
    assert.equal(loaded.browser.token, null);
    assert.equal(loaded.browser.nativeError, null);
    assert.equal(loaded.browser.error, null);
    assert.equal(loaded.browser.closeOnSettle, false);
    assert.equal(loaded.browser.controlDir, null);
    assert.equal(loaded.browser.chromeUserDataDir, null);
    assert.equal(loaded.browser.resumeSession, false);
    assert.ok(!loaded.warnings.some((warning) => warning.includes("token") || warning.includes("resumeSession")));
    assert.equal(JSON.stringify(loaded.browser).includes("native-secret"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native backend requires an explicit browser.native policy block", async () => {
  const root = await scratch();
  try {
    const agent = LEGACY_MCP_AGENT.replace("browser:\n", "browser:\n  backend: native\n").replace(
      "  tokenFile: ./token.txt\n",
      "",
    );
    const { agentFile, agentDir } = await writeAgent(root, agent);
    await writeFile(path.join(agentDir, "token.txt"), "should-not-read\n", { mode: 0o644 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "native");
    assert.equal(loaded.browser.native, null);
    assert.equal(loaded.browser.nativeError, "browser.native configuration is required");
    assert.match(loaded.browser.error ?? "", /browser\.native configuration is required/);
    assert.equal(loaded.browser.token, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native backend does not warn about missing MCP tool allowlists", async () => {
  const root = await scratch();
  try {
    const agent = NATIVE_BROWSER_AGENT.replace(
      "  - browser_click\n",
      "",
    ).replace("  - grep\n", "");
    const { agentFile } = await writeAgent(root, agent);
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.ok(!loaded.warnings.some((warning) => warning.includes("mcp__")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native backend warns when MCP-named browser tools are allowlisted instead of native tools", async () => {
  const root = await scratch();
  try {
    const agent = NATIVE_BROWSER_AGENT.replace(
      /  - browser_open\n  - browser_snapshot\n  - browser_click/,
      "  - mcp__browser__browser_navigate",
    );
    const { agentFile } = await writeAgent(root, agent);
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.ok(loaded.warnings.some((warning) => warning.includes("MCP browser tool names")));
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

test("the parent session and agents without browser/memory do nothing", async () => {
  const root = await scratch();
  try {
    const { agentFile } = await writeAgent(root, NATIVE_BROWSER_AGENT);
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
    const { agentFile, agentDir } = await writeAgent(root, NATIVE_BROWSER_AGENT, { directory: false });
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
    const agent = NATIVE_BROWSER_AGENT.replace(
      /tools:\n(?:  - .*\n)+(?=browser:)/,
      "tools:\n  - read\n",
    );
    const { agentFile } = await writeAgent(root, agent);
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.ok(loaded.warnings.some((warning) => warning.includes("agent_memory_*")));
    assert.ok(!loaded.warnings.some((warning) => warning.includes("mcp__browser__*")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory.dir cannot escape the agent directory", async () => {
  const root = await scratch();
  try {
    const { agentFile } = await writeAgent(root, NATIVE_BROWSER_AGENT.replace("dir: memory", "dir: ../outside"));
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded);
    assert.equal(loaded.memory.enabled, false);
    assert.ok(loaded.warnings.some((warning) => warning.includes("memory.dir")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("in-flight native lifecycle drains once while legacy MCP definitions are rejected", async () => {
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
    const activation = await lifecycle.activate(syntheticAgent);
    assert.equal(activation.status, "active");
    assert.equal(lifecycle.active, true);

    for (const entry of [
      { label: "omitted", content: LEGACY_MCP_AGENT },
      { label: "explicit-mcp", content: LEGACY_MCP_AGENT.replace("browser:\n", "browser:\n  backend: mcp\n") },
    ]) {
      const fixture = await writeAgent(path.join(root, entry.label), entry.content);
      const loaded = loadAgentConfig({ env: envFor(fixture.agentFile) });
      assert.ok(loaded?.browser, entry.label);
      assert.equal(loaded.browser.backend, null, entry.label);
      assert.equal(resolveBrowserBackend(loaded.browser), null, entry.label);
      assert.match(loaded.browser.error ?? "", /native is required|MCP/, entry.label);
    }

    assert.equal(lifecycle.active, true, "legacy definitions do not disturb the in-flight native session");
    assert.deepEqual(nativeOperations, ["initial-operation"]);

    await lifecycle.shutdown("drain");
    assert.deepEqual(shutdownReasons, ["drain"]);
    assert.equal(lifecycle.active, false);
    assert.deepEqual(
      tabs.map((tab) => [tab.id, tab.closed]),
      [
        ["synthetic-native-owned-tab", true],
        ["synthetic-human-tab-1", false],
        ["synthetic-human-tab-2", false],
      ],
    );
    assert.deepEqual(nativeOperations, ["initial-operation"]);

    await lifecycle.shutdown("reload");
    assert.deepEqual(shutdownReasons, ["drain"]);
    const afterClose = await lifecycle.activate(syntheticAgent);
    assert.equal(afterClose.status, "blocked");
    assert.equal(afterClose.status === "blocked" ? afterClose.error : null, NATIVE_BACKEND_BLOCKED_REASON);
    assert.equal(activations, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parses explicit native policy config with tool allowlist and ignores legacy MCP fields", async () => {
  const root = await scratch();
  try {
    const content = NATIVE_BROWSER_AGENT.replace(
      "  blockedOrigins:\n",
      "  tokenFile: ./token.txt\n  profileDirName: \"Profile 1\"\n  closeOnSettle: true\n  resumeSession: true\n  chromeUserDataDir: /tmp/legacy-chrome\n  blockedOrigins:\n",
    );
    const { agentFile, agentDir } = await writeAgent(root, content);
    await writeFile(path.join(agentDir, "token.txt"), "native-secret-token\n", { mode: 0o600 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, "native");
    assert.equal(loaded.browser.token, null, "legacy token file must not be read for native");
    assert.equal(loaded.browser.nativeError, null);
    assert.equal(loaded.browser.error, null);
    assert.equal(loaded.browser.closeOnSettle, false);
    assert.equal(loaded.browser.controlDir, null);
    assert.equal(loaded.browser.chromeUserDataDir, null);
    assert.equal(loaded.browser.resumeSession, false);
    assert.deepEqual(loaded.browser.native?.capabilities, ["navigate", "frames", "snapshot", "click"]);
    assert.equal(loaded.browser.native?.enforcementMode, "action-content");
    assert.deepEqual(loaded.browser.native?.allowedSchemes, ["https"]);
    assert.equal(loaded.browser.native?.maxOutputBytes, 32768);
    assert.deepEqual(loaded.toolAllowlist, [
      "read",
      "grep",
      "agent_memory_*",
      "browser_open",
      "browser_snapshot",
      "browser_click",
    ]);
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
      content: base.replace("  allowedOrigins:\n    - \"https://fixture.invalid\"\n", ""),
      match: /allowedOrigins/,
    },
    {
      label: "unsupported evaluate capability",
      content: base.replace("      - navigate\n", "      - navigate\n      - evaluate\n"),
      match: /invalid|unsupported/,
    },
    {
      label: "unsupported history capability in action/content mode",
      content: base
        .replace("      - navigate\n", "      - navigate\n      - history\n")
        .replace("  - browser_open\n", "  - browser_open\n  - browser_back\n"),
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

test("native block is ignored with a warning when a legacy MCP selection is rejected", async () => {
  const root = await scratch();
  try {
    const content = LEGACY_MCP_AGENT.replace(
      "browser:\n",
      "browser:\n  native:\n    enforcementMode: action-content\n    capabilities:\n      - navigate\n",
    );
    const { agentFile, agentDir } = await writeAgent(root, content);
    await writeFile(path.join(agentDir, "token.txt"), "token-value\n", { mode: 0o600 });
    const loaded = loadAgentConfig({ env: envFor(agentFile) });
    assert.ok(loaded?.browser);
    assert.equal(loaded.browser.backend, null);
    assert.equal(loaded.browser.token, null);
    assert.equal(loaded.browser.native, null);
    assert.equal(loaded.browser.nativeError, null);
    assert.match(loaded.browser.error ?? "", /native is required/);
    assert.ok(loaded.warnings.some((warning) => warning.includes("browser.native is ignored")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
