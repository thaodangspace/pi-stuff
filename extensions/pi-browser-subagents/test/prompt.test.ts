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

test("qualified active native runtime advertises native tools, policy and origins without MCP/token details", async () => {
  const root = await scratch();
  try {
    const nativeBrowser = browser({
      backend: "native",
      token: null,
      error: NATIVE_BACKEND_BLOCKED_REASON,
      controlDir: null,
      closeOnSettle: false,
      allowedOrigins: ["https://*.reddit.com"],
      blockedOrigins: ["https://ads.reddit.com"],
      nativeError: null,
      native: {
        enforcementMode: "action-content",
        capabilities: ["navigate", "frames", "snapshot", "click"],
      },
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
    assert.ok(!prompt.includes("super-secret-token"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("qualified active native runtime advertises bounded wait and ref-targeted scroll wording only when granted", async () => {
  const root = await scratch();
  try {
    const nativeBrowser = browser({
      backend: "native",
      token: null,
      error: NATIVE_BACKEND_BLOCKED_REASON,
      controlDir: null,
      closeOnSettle: false,
      allowedOrigins: ["https://*.reddit.com"],
      blockedOrigins: [],
      nativeError: null,
      native: {
        enforcementMode: "action-content",
        capabilities: ["navigate", "frames", "snapshot", "wait", "scroll"],
      },
    });
    const prompt = await buildAgentPrompt(agentFor(root, nativeBrowser), {
      nativeRuntime: {
        active: true,
        toolNames: ["browser_open", "browser_snapshot", "browser_wait", "browser_scroll"],
        policy: {
          capabilities: ["navigate", "frames", "snapshot", "wait", "scroll"],
          allowedOrigins: ["https://*.reddit.com"],
          blockedOrigins: [],
          mainDocumentOnly: false,
          allowedMainDocumentUrls: [],
        },
      },
    });
    assert.match(prompt, /Registered tools: browser_open, browser_snapshot, browser_wait, browser_scroll/);
    assert.match(prompt, /Granted capabilities: navigate, frames, snapshot, wait, scroll/);
    assert.match(prompt, /wait boundedly for a declared element state on a current snapshot ref/);
    assert.match(prompt, /scroll boundedly using a current snapshot ref/);
    assert.match(prompt, /global wheel coordinates and arbitrary scroll are not used/);
    assert.doesNotMatch(prompt, /browser_press|browser_click/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("qualified active main-document native runtime reports its read-only scope", async () => {
  const root = await scratch();
  try {
    const nativeBrowser = browser({
      backend: "native",
      token: null,
      error: NATIVE_BACKEND_BLOCKED_REASON,
      controlDir: null,
      closeOnSettle: false,
      allowedOrigins: ["https://www.reddit.com"],
      nativeError: null,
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
      agentFor(root, browser({ backend: "native", token: null, error: null, native: null, nativeError: null })),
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

    const inactive = await buildAgentPrompt(
      agentFor(
        root,
        browser({
          backend: "native",
          token: null,
          error: NATIVE_BACKEND_BLOCKED_REASON,
          native: { enforcementMode: "action-content", capabilities: ["navigate"] },
        }),
      ),
      { nativeRuntime: { active: false, reason: "native browser backend is blocked: no binding" } },
    );
    assert.match(inactive, /Browser unavailable/);
    assert.match(inactive, /no binding|native browser backend/);
    assert.doesNotMatch(inactive, /Registered tools/);
    assert.match(inactive, /untrusted data/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
