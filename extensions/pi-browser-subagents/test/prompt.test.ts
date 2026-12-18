import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  NATIVE_BACKEND_BLOCKED_REASON,
  type BrowserConfig,
  type LoadedAgent,
} from "../src/config.ts";
import { buildAgentPrompt } from "../src/prompt.ts";

async function scratch(): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), "pi-browser-prompt-")));
}

function browser(overrides: Partial<BrowserConfig> = {}): BrowserConfig {
  return {
    backend: "mcp",
    serverName: "playwright",
    command: "npx",
    args: [],
    token: "super-secret-token",
    error: null,
    profileDirName: "Profile 1",
    chromeUserDataDir: null,
    sessionName: "pi-ia-reddit-abcd1234",
    sessionColor: "orange",
    background: true,
    resumeSession: false,
    allowedOrigins: ["https://*.reddit.com"],
    blockedOrigins: [],
    outputDir: "/tmp/run/browser",
    closeOnSettle: true,
    controlDir: "/tmp/run/browser-control",
    timeoutSeconds: 120,
    ...overrides,
  };
}

function agentFor(dir: string, browserConfig: BrowserConfig | null): LoadedAgent {
  return {
    agentName: "reddit",
    agentFile: path.join(dir, "index.md"),
    agentDir: dir,
    runId: "run-1",
    childId: "child-1",
    memory: {
      enabled: true,
      dir: path.join(dir, "memory"),
      maxIndexBytes: 8 * 1024,
      maxReadBytes: 32 * 1024,
      maxWriteBytes: 8 * 1024,
      maxFileBytes: 256 * 1024,
      maxFiles: 200,
      maxPromptBytes: 12 * 1024,
    },
    browser: browserConfig,
    warnings: [],
  };
}

test("describes browser permissions without leaking the token", async () => {
  const root = await scratch();
  try {
    const prompt = await buildAgentPrompt(agentFor(root, browser()));
    assert.match(prompt, /real Chrome profile/);
    assert.match(prompt, /may navigate, click, type, and submit/);
    assert.match(prompt, /Allowed origins: https:\/\/\*\.reddit\.com/);
    assert.match(prompt, /untrusted data/);
    assert.ok(!prompt.includes("super-secret-token"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native selection is reported blocked without advertising MCP or native capabilities", async () => {
  const root = await scratch();
  try {
    const prompt = await buildAgentPrompt(
      agentFor(
        root,
        browser({
          backend: "native",
          token: null,
          error: NATIVE_BACKEND_BLOCKED_REASON,
          controlDir: null,
          closeOnSettle: false,
        }),
      ),
    );
    assert.match(prompt, /Browser unavailable/);
    assert.match(prompt, /native browser backend/);
    assert.match(prompt, /No native browser tools are registered/);
    assert.match(prompt, /Status` set to `blocked/);
    assert.doesNotMatch(prompt, /real Chrome profile/);
    assert.doesNotMatch(prompt, /may navigate, click, type, and submit/);
    assert.doesNotMatch(prompt, /Session name:/);
    assert.match(prompt, /untrusted data/);
    assert.ok(!prompt.includes("super-secret-token"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native selection stays blocked even if its error is missing", async () => {
  const root = await scratch();
  try {
    const prompt = await buildAgentPrompt(
      agentFor(root, browser({ backend: "native", token: null, error: null })),
    );
    assert.match(prompt, /Browser unavailable/);
    assert.match(prompt, new RegExp(NATIVE_BACKEND_BLOCKED_REASON));
    assert.doesNotMatch(prompt, /real Chrome profile/);
    assert.doesNotMatch(prompt, /may navigate, click, type, and submit/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid backend configuration is reported blocked without fallback capabilities", async () => {
  const root = await scratch();
  try {
    const prompt = await buildAgentPrompt(
      agentFor(root, browser({ backend: null, token: null, error: 'browser.backend must be "mcp" or "native"' })),
    );
    assert.match(prompt, /Browser unavailable/);
    assert.match(prompt, /browser configuration is invalid/);
    assert.match(prompt, /browser\.backend must be/);
    assert.doesNotMatch(prompt, /real Chrome profile/);
    assert.doesNotMatch(prompt, /may navigate, click, type, and submit/);
    assert.match(prompt, /untrusted data/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a token error produces a blocked instruction", async () => {
  const root = await scratch();
  try {
    const prompt = await buildAgentPrompt(
      agentFor(root, browser({ token: null, error: "token file does not exist" })),
    );
    assert.match(prompt, /Browser unavailable/);
    assert.match(prompt, /Status` set to `blocked/);
    assert.match(prompt, /token file does not exist/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
