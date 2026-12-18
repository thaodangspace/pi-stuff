import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadAgentConfig } from "../src/config.ts";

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
