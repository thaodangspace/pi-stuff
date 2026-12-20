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
    backend: "native",
    serverName: "browser",
    command: "npx",
    args: [],
    token: null,
    error: null,
    profileDirName: null,
    chromeUserDataDir: null,
    sessionName: "pi-ia-reddit-abcd1234",
    sessionColor: "orange",
    background: true,
    resumeSession: false,
    allowedOrigins: ["https://*.reddit.com"],
    blockedOrigins: [],
    outputDir: "/tmp/run/browser",
    closeOnSettle: false,
    controlDir: null,
    timeoutSeconds: 120,
    nativeError: null,
    native: {
      enforcementMode: "action-content",
      capabilities: ["navigate", "frames", "snapshot", "click"],
    },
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

test("invalid/legacy browser configuration is reported blocked without MCP or native capabilities", async () => {
  const root = await scratch();
  try {
    for (const config of [
      browser({ backend: null, error: 'browser.backend must be "native"' }),
      browser({ backend: null, error: "Playwright MCP backend is not available; browser.backend: native is required" }),
    ]) {
      const prompt = await buildAgentPrompt(agentFor(root, config));
      assert.match(prompt, /Browser unavailable/);
      assert.match(prompt, /browser configuration is invalid/);
      assert.match(prompt, /native is required|browser\.backend must be "native"/);
      assert.doesNotMatch(prompt, /real Chrome profile/);
      assert.doesNotMatch(prompt, /token file|Session name:/);
      assert.match(prompt, /untrusted data/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native selection is blocked before activation without advertising capabilities", async () => {
  const root = await scratch();
  try {
    const prompt = await buildAgentPrompt(agentFor(root, browser()));
    assert.match(prompt, /Browser unavailable/);
    assert.match(prompt, new RegExp(NATIVE_BACKEND_BLOCKED_REASON));
    assert.match(prompt, /No native browser tools are registered/);
    assert.match(prompt, /Status` set to `blocked/);
    assert.doesNotMatch(prompt, /real Chrome profile/);
    assert.doesNotMatch(prompt, /Registered tools/);
    assert.doesNotMatch(prompt, /Session name:/);
    assert.match(prompt, /untrusted data/);

    const inactive = await buildAgentPrompt(
      agentFor(root, browser({ error: NATIVE_BACKEND_BLOCKED_REASON })),
      { nativeRuntime: { active: false, reason: "native browser backend is blocked: no binding" } },
    );
    assert.match(inactive, /Browser unavailable/);
    assert.match(inactive, /no binding|native browser backend/);
    assert.doesNotMatch(inactive, /Registered tools/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("qualified active native runtime advertises native tools, policy and origins without MCP/token details", async () => {
  const root = await scratch();
  try {
    const nativeBrowser = browser({
      allowedOrigins: ["https://*.reddit.com"],
      blockedOrigins: ["https://ads.reddit.com"],
    });
    const prompt = await buildAgentPrompt(agentFor(root, nativeBrowser), {
      nativeRuntime: {
        active: true,
        toolNames: ["browser_open", "browser_snapshot", "browser_click"],
        policy: {
          capabilities: ["navigate", "frames", "snapshot", "click"],
          allowedOrigins: ["https://*.reddit.com"],
          blockedOrigins: ["https://ads.reddit.com"],
          mainDocumentOnly: false,
          allowedMainDocumentUrls: [],
        },
      },
    });
    assert.match(prompt, /## Browser/);
    assert.match(prompt, /native browser backend/);
    assert.match(prompt, /Registered tools: browser_open, browser_snapshot, browser_click/);
    assert.match(prompt, /Granted capabilities: navigate, frames, snapshot, click/);
    assert.match(prompt, /Allowed origins: https:\/\/\*\.reddit\.com/);
    assert.match(prompt, /Blocked origins: https:\/\/ads\.reddit\.com/);
    assert.match(prompt, /You may navigate only to allowed origins/);
    assert.match(prompt, /You may click, type, or select only when/);
    assert.match(prompt, /Action\/content policy checks/);
    assert.match(prompt, /untrusted data/);
    assert.doesNotMatch(prompt, /Browser unavailable/);
    assert.doesNotMatch(prompt, /Playwright extension|Playwright MCP|token file|Session name/i);
    assert.doesNotMatch(prompt, /real Chrome profile through the Playwright/);
    assert.doesNotMatch(prompt, /super-secret-token/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("qualified active native runtime advertises bounded press/wait/scroll wording only when granted", async () => {
  const root = await scratch();
  try {
    const nativeBrowser = browser({
      native: {
        enforcementMode: "action-content",
        capabilities: ["navigate", "frames", "snapshot", "press", "wait", "scroll"],
      },
    });
    const prompt = await buildAgentPrompt(agentFor(root, nativeBrowser), {
      nativeRuntime: {
        active: true,
        toolNames: [
          "browser_open",
          "browser_snapshot",
          "browser_press",
          "browser_wait",
          "browser_scroll",
        ],
        policy: {
          capabilities: ["navigate", "frames", "snapshot", "press", "wait", "scroll"],
          allowedOrigins: ["https://*.reddit.com"],
          blockedOrigins: [],
          mainDocumentOnly: false,
          allowedMainDocumentUrls: [],
        },
      },
    });
    assert.match(
      prompt,
      /Registered tools: browser_open, browser_snapshot, browser_press, browser_wait, browser_scroll/,
    );
    assert.match(prompt, /Granted capabilities: navigate, frames, snapshot, press, wait, scroll/);
    assert.match(prompt, /PageUp, PageDown, Home, End, ArrowUp or ArrowDown/);
    assert.match(prompt, /wait boundedly for a declared element state on a current snapshot ref/);
    assert.match(prompt, /scroll boundedly using a current snapshot ref/);
    assert.match(prompt, /global wheel coordinates and arbitrary scroll are not used/);
    assert.doesNotMatch(prompt, /browser_click/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("qualified active main-document native runtime reports its read-only scope", async () => {
  const root = await scratch();
  try {
    const nativeBrowser = browser({
      allowedOrigins: ["https://www.reddit.com"],
      native: {
        enforcementMode: "action-content",
        capabilities: ["read_main_document"],
        allowedMainDocumentUrls: ["https://www.reddit.com/r/programming/"],
      },
    });
    const prompt = await buildAgentPrompt(agentFor(root, nativeBrowser), {
      nativeRuntime: {
        active: true,
        toolNames: ["browser_read_main_document"],
        policy: {
          capabilities: ["read_main_document"],
          allowedOrigins: ["https://www.reddit.com"],
          blockedOrigins: [],
          mainDocumentOnly: true,
          allowedMainDocumentUrls: ["https://www.reddit.com/r/programming/"],
        },
      },
    });
    assert.match(prompt, /main-document-only reads; child frames are never read/);
    assert.match(prompt, /Approved main-document URLs: https:\/\/www\.reddit\.com\/r\/programming\//);
    assert.match(prompt, /Registered tools: browser_read_main_document/);
    assert.match(prompt, /Use only the approved main-document read tool/);
    assert.doesNotMatch(prompt, /You may navigate|You may click, type, or select/);
    assert.doesNotMatch(prompt, /Browser unavailable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native runtime status cannot advertise capabilities for an invalid or missing native config", async () => {
  const root = await scratch();
  try {
    const unavailable = await buildAgentPrompt(
      agentFor(root, browser({ error: null, native: null, nativeError: null })),
      {
        nativeRuntime: {
          active: true,
          policy: {
            capabilities: ["navigate"],
            allowedOrigins: ["https://fixture.invalid"],
            blockedOrigins: [],
            mainDocumentOnly: false,
            allowedMainDocumentUrls: [],
          },
        },
      },
    );
    assert.match(unavailable, /Browser unavailable/);
    assert.doesNotMatch(unavailable, /Registered tools/);
    assert.doesNotMatch(unavailable, /real Chrome profile/);

    const invalid = await buildAgentPrompt(
      agentFor(root, browser({ error: "browser.native configuration is invalid", native: null })),
      {
        nativeRuntime: {
          active: true,
          policy: {
            capabilities: ["navigate"],
            allowedOrigins: ["https://fixture.invalid"],
            blockedOrigins: [],
            mainDocumentOnly: false,
            allowedMainDocumentUrls: [],
          },
        },
      },
    );
    assert.match(invalid, /Browser unavailable/);
    assert.match(invalid, /browser\.native configuration is invalid/);
    assert.doesNotMatch(invalid, /Registered tools/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
