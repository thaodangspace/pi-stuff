import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import extension, {
  BLOCKED_NATIVE_CHILD_DEPENDENCIES,
  createNativeChildLifecycle,
  type NativeChildActivation,
} from "../index.ts";
import { buildPlaywrightServer } from "../src/browser-mcp.ts";
import {
  NATIVE_BACKEND_BLOCKED_REASON,
  type BrowserConfig,
  type LoadedAgent,
} from "../src/config.ts";

type Handler = (event: any, ctx: any) => Promise<any> | any;

function fakePi() {
  const servers = new Map<string, any>();
  const tools = new Map<string, any>();
  const handlers = new Map<string, Handler>();
  const pi = {
    registerMcpServer(name: string, config: any) {
      servers.set(name, config);
    },
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  return { pi, servers, tools, handlers };
}

function fakeUiContext() {
  const notifications: { message: string; level: string }[] = [];
  const ctx = {
    hasUI: true,
    ui: {
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
    },
  };
  return { ctx, notifications };
}

const AGENT = `---
name: reddit
description: Browser agent
browser:
  tokenFile: ./token.txt
  sessionColor: orange
memory:
  dir: memory
---

Research Reddit.
`;

async function scratchAgent(content: string, options: { token?: string; tokenMode?: number } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-browser-index-")));
  const agentDir = path.join(root, "reddit");
  await mkdir(agentDir, { recursive: true });
  const agentFile = path.join(agentDir, "index.md");
  await writeFile(agentFile, content);
  if (options.token !== undefined) {
    await writeFile(path.join(agentDir, "token.txt"), options.token, { mode: options.tokenMode ?? 0o600 });
  }
  await mkdir(path.join(agentDir, "memory"), { recursive: true });
  await writeFile(path.join(agentDir, "memory", "index.md"), "# Curated\n\n- accounts.md");
  return { root, agentDir, agentFile, runDir: path.join(root, "run") };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("parent sessions are a no-op", async () => {
  const { pi, servers, tools, handlers } = fakePi();
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "0";
  try {
    extension(pi);
    assert.equal(servers.size, 0);
    assert.equal(tools.size, 0);
    assert.equal(handlers.size, 0);
  } finally {
    process.env = previous;
  }
});

test("a browser child registers the MCP server, memory tools, and prompt", async () => {
  const fixture = await scratchAgent(AGENT, { token: "secret-token" });
  const { root } = fixture;
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT = "reddit";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE = fixture.agentFile;
  process.env.PI_INTERACTIVE_SUBAGENT_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_ID = "run-1";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_DIR = fixture.runDir;

  try {
    const { pi, servers, tools, handlers } = fakePi();
    extension(pi);

    const server = servers.get("browser");
    assert.ok(server);
    // closeOnSettle is on by default: the server is reached through the proxy.
    assert.equal(server.command, process.execPath);
    assert.equal(server.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN, "secret-token");
    assert.equal(server.env.PI_BROWSER_CONTROL_FILE, path.join(root, "run", "browser-control", "close.request"));
    const target = JSON.parse(server.env.PI_BROWSER_MCP_TARGET);
    assert.ok(target.args.includes("--extension"));
    assert.ok(target.args.includes("--session-color"));
    assert.ok(!JSON.stringify(target).includes("secret-token"));
    assert.ok(handlers.has("agent_settled"), "tabs are closed when the turn settles");
    assert.ok(handlers.has("session_shutdown"));

    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );

    const handler = handlers.get("before_agent_start");
    assert.ok(handler);
    const injected = await handler({ systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /^BASE/);
    assert.match(injected.systemPrompt, /real Chrome profile/);
    assert.match(injected.systemPrompt, /untrusted data/);
    assert.match(injected.systemPrompt, /Curated/);
    assert.ok(!injected.systemPrompt.includes("secret-token"));
  } finally {
    process.env = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("explicit mcp registers only the MCP server and legacy hooks", async () => {
  const content = AGENT.replace("browser:\n", "browser:\n  backend: mcp\n");
  const fixture = await scratchAgent(content, { token: "secret-token" });
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT = "reddit";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE = fixture.agentFile;
  process.env.PI_INTERACTIVE_SUBAGENT_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_ID = "run-1";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_DIR = fixture.runDir;
  try {
    const { pi, servers, tools, handlers } = fakePi();
    extension(pi);
    assert.equal(servers.size, 1);
    assert.ok(servers.has("browser"));
    assert.ok(![...tools.keys()].some((name) => name.startsWith("browser_")));
    assert.ok(handlers.has("agent_settled"));
    assert.ok(handlers.has("session_shutdown"));
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("native child selection registers no MCP or native tools and reports redacted block", async () => {
  const content = `---
name: reddit
description: Native browser agent
browser:
  backend: native
  tokenFile: ./missing-token.txt
  closeOnSettle: true
  chromeUserDataDir: /tmp/legacy-chrome
memory:
  dir: memory
---

Research Reddit.
`;
  const fixture = await scratchAgent(content, { token: "native-secret-token\n", tokenMode: 0o644 });
  const { root } = fixture;
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT = "reddit";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE = fixture.agentFile;
  process.env.PI_INTERACTIVE_SUBAGENT_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_ID = "run-1";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_DIR = fixture.runDir;
  try {
    const { pi, servers, tools, handlers } = fakePi();
    extension(pi);

    assert.equal(servers.size, 0);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );
    assert.ok(!handlers.has("agent_settled"));
    assert.ok(!handlers.has("session_shutdown"));

    const { ctx, notifications } = fakeUiContext();
    const sessionStart = handlers.get("session_start");
    assert.ok(sessionStart);
    await sessionStart({ reason: "startup" }, ctx);
    const blockedWarning = notifications.find((entry) => entry.message.includes("native browser backend"));
    assert.ok(blockedWarning);
    assert.equal(blockedWarning.level, "warning");
    assert.ok(!blockedWarning.message.includes("native-secret-token"));
    assert.ok(!blockedWarning.message.includes("missing-token"));

    const before = handlers.get("before_agent_start");
    assert.ok(before);
    const injected = await before({ systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /^BASE/);
    assert.match(injected.systemPrompt, /Browser unavailable/);
    assert.match(injected.systemPrompt, /native browser backend/);
    assert.match(injected.systemPrompt, /Status` set to `blocked/);
    assert.match(injected.systemPrompt, /untrusted data/);
    assert.match(injected.systemPrompt, /Curated/);
    assert.doesNotMatch(injected.systemPrompt, /real Chrome profile/);
    assert.doesNotMatch(injected.systemPrompt, /may navigate, click, type, and submit/);
    assert.doesNotMatch(injected.systemPrompt, /Session name:/);
    assert.ok(!injected.systemPrompt.includes("native-secret-token"));

    await assert.rejects(readFile(path.join(fixture.runDir, "browser-control", "close.request"), "utf8"));
  } finally {
    process.env = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid backend selection never falls back to MCP or registers hooks", async () => {
  const content = AGENT.replace("browser:\n", "browser:\n  backend: playwright\n");
  const fixture = await scratchAgent(content, { token: "invalid-secret-token" });
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT = "reddit";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE = fixture.agentFile;
  process.env.PI_INTERACTIVE_SUBAGENT_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_ID = "run-1";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_DIR = fixture.runDir;
  try {
    const { pi, servers, tools, handlers } = fakePi();
    extension(pi);
    assert.equal(servers.size, 0);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );
    assert.ok(!handlers.has("agent_settled"));
    assert.ok(!handlers.has("session_shutdown"));

    const { ctx, notifications } = fakeUiContext();
    const sessionStart = handlers.get("session_start");
    assert.ok(sessionStart);
    await sessionStart({ reason: "startup" }, ctx);
    assert.ok(notifications.some((entry) => entry.message.includes("browser.backend must be")));
    assert.ok(notifications.every((entry) => !entry.message.includes("invalid-secret-token")));

    const before = handlers.get("before_agent_start");
    assert.ok(before);
    const injected = await before({ systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /Browser unavailable/);
    assert.match(injected.systemPrompt, /browser configuration is invalid/);
    assert.doesNotMatch(injected.systemPrompt, /real Chrome profile/);
    assert.doesNotMatch(injected.systemPrompt, /may navigate, click, type, and submit/);
    assert.ok(!injected.systemPrompt.includes("invalid-secret-token"));
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("memory-only child keeps memory tools and prompt without browser or native hooks", async () => {
  const content = `---
name: reddit
description: Memory only
memory:
  dir: memory
---

Remember.
`;
  const fixture = await scratchAgent(content);
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT = "reddit";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE = fixture.agentFile;
  process.env.PI_INTERACTIVE_SUBAGENT_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_ID = "run-1";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_DIR = fixture.runDir;
  try {
    const { pi, servers, tools, handlers } = fakePi();
    extension(pi);
    assert.equal(servers.size, 0);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );
    assert.ok(!handlers.has("agent_settled"));
    assert.ok(!handlers.has("session_shutdown"));

    const { ctx, notifications } = fakeUiContext();
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    assert.equal(notifications.length, 0);

    const before = handlers.get("before_agent_start");
    assert.ok(before);
    const injected = await before({ systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /^BASE/);
    assert.match(injected.systemPrompt, /untrusted data/);
    assert.match(injected.systemPrompt, /Curated/);
    assert.doesNotMatch(injected.systemPrompt, /Browser unavailable/);
    assert.doesNotMatch(injected.systemPrompt, /real Chrome profile/);
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("MCP shutdown requests legacy tab close while native has no control-file cleanup", async () => {
  const fixture = await scratchAgent(AGENT, { token: "secret-token" });
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT = "reddit";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE = fixture.agentFile;
  process.env.PI_INTERACTIVE_SUBAGENT_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_ID = "run-1";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_DIR = fixture.runDir;
  try {
    const { pi, handlers } = fakePi();
    extension(pi);
    const shutdown = handlers.get("session_shutdown");
    assert.ok(shutdown);
    const controlFile = path.join(fixture.runDir, "browser-control", "close.request");
    const doneFile = `${controlFile}.done`;
    let seenRequest = false;
    let responderRunning = true;
    const responder = (async () => {
      while (responderRunning) {
        await sleep(20);
        let raw: string;
        try {
          raw = await readFile(controlFile, "utf8");
        } catch {
          continue;
        }
        const request = JSON.parse(raw);
        seenRequest = true;
        await writeFile(doneFile, `${JSON.stringify({ requestId: request.requestId, ok: true, detail: "No open tabs." })}\n`);
        break;
      }
    })();
    try {
      await shutdown({ reason: "quit" }, {});
      assert.equal(seenRequest, true);
    } finally {
      responderRunning = false;
      await responder;
    }
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("the MCP builder refuses native and invalid selections", () => {
  const base = {
    backend: "native" as const,
    serverName: "browser",
    command: "npx",
    args: [],
    token: "secret-token",
    error: NATIVE_BACKEND_BLOCKED_REASON,
    profileDirName: null,
    chromeUserDataDir: null,
    sessionName: "pi-ia-reddit",
    sessionColor: null,
    background: true,
    resumeSession: false,
    allowedOrigins: [],
    blockedOrigins: [],
    outputDir: null,
    closeOnSettle: false,
    controlDir: null,
    timeoutSeconds: 120,
  } satisfies BrowserConfig;
  assert.throws(() => buildPlaywrightServer(base), /native browser backend is blocked/);
  assert.throws(
    () => buildPlaywrightServer({ ...base, backend: null, error: 'browser.backend must be "mcp" or "native"' }),
    /browser\.backend must be/,
  );
  assert.throws(
    () => buildPlaywrightServer({ ...base, backend: null, error: null }),
    /browser backend must be/,
  );
});

test("isolated synthetic native child lifecycle activates and shuts down once", async () => {
  const agent = { agentName: "reddit" } as unknown as LoadedAgent;
  let activations = 0;
  const calls: string[] = [];
  const lifecycle = createNativeChildLifecycle({
    activate() {
      activations += 1;
      return {
        status: "active",
        session: {
          shutdown(reason: string) {
            calls.push(reason);
          },
        },
      };
    },
  });
  assert.equal(lifecycle.active, false);
  const first = await lifecycle.activate(agent);
  assert.equal(first.status, "active");
  assert.equal(lifecycle.active, true);
  const second = await lifecycle.activate(agent);
  assert.equal(second.status, "active");
  assert.equal(activations, 1);
  await lifecycle.shutdown("quit");
  assert.deepEqual(calls, ["quit"]);
  assert.equal(lifecycle.active, false);
  await lifecycle.shutdown("reload");
  assert.deepEqual(calls, ["quit"]);
  const afterClose = await lifecycle.activate(agent);
  assert.equal(afterClose.status, "blocked");
  assert.equal(afterClose.status === "blocked" ? afterClose.error : null, NATIVE_BACKEND_BLOCKED_REASON);
  assert.equal(activations, 1);
});

test("concurrent native activation coalesces into one pending session", async () => {
  const agent = { agentName: "reddit" } as unknown as LoadedAgent;
  const activation = deferred<NativeChildActivation>();
  let activations = 0;
  const shutdowns: string[] = [];
  const lifecycle = createNativeChildLifecycle({
    activate() {
      activations += 1;
      return activation.promise;
    },
  });
  const first = lifecycle.activate(agent);
  const second = lifecycle.activate(agent);
  assert.equal(activations, 1);
  assert.equal(lifecycle.active, false);
  const session = {
    shutdown(reason: string) {
      shutdowns.push(reason);
    },
  };
  activation.resolve({ status: "active", session });
  const results = await Promise.all([first, second]);
  assert.ok(results.every((result) => result.status === "active"));
  assert.equal(results[0].status === "active" ? results[0].session : null, session);
  assert.equal(results[1].status === "active" ? results[1].session : null, session);
  assert.equal(lifecycle.active, true);
  assert.equal(activations, 1);
  await lifecycle.shutdown("quit");
  assert.deepEqual(shutdowns, ["quit"]);
  assert.equal(lifecycle.active, false);
});

test("shutdown during pending activation blocks late session and cleans it once without replay", async () => {
  const agent = { agentName: "reddit" } as unknown as LoadedAgent;
  const activation = deferred<NativeChildActivation>();
  let activations = 0;
  const shutdownReasons: string[] = [];
  const lifecycle = createNativeChildLifecycle({
    activate() {
      activations += 1;
      return activation.promise;
    },
  });
  const pendingActivation = lifecycle.activate(agent);
  const pendingShutdown = lifecycle.shutdown("quit-during-activation");
  assert.equal(activations, 1);
  assert.equal(lifecycle.active, false);
  activation.resolve({
    status: "active",
    session: {
      shutdown(reason: string) {
        shutdownReasons.push(reason);
        throw new Error("RAW_LATE_SHUTDOWN_SECRET");
      },
    },
  });
  const [result] = await Promise.all([pendingActivation, pendingShutdown]);
  assert.equal(result.status, "blocked");
  assert.equal(result.status === "blocked" ? result.error : null, NATIVE_BACKEND_BLOCKED_REASON);
  assert.ok(!JSON.stringify(result).includes("RAW_LATE_SHUTDOWN_SECRET"));
  assert.equal(lifecycle.active, false);
  assert.deepEqual(shutdownReasons, ["quit-during-activation"]);
  await lifecycle.shutdown("reload");
  assert.deepEqual(shutdownReasons, ["quit-during-activation"]);
  const afterClose = await lifecycle.activate(agent);
  assert.equal(afterClose.status, "blocked");
  assert.equal(afterClose.status === "blocked" ? afterClose.error : null, NATIVE_BACKEND_BLOCKED_REASON);
  assert.equal(activations, 1);
});

test("isolated synthetic native lifecycle fails closed and redacts activation/shutdown errors", async () => {
  const agent = { agentName: "reddit" } as unknown as LoadedAgent;
  const blocked = createNativeChildLifecycle(BLOCKED_NATIVE_CHILD_DEPENDENCIES);
  const result = await blocked.activate(agent);
  assert.equal(result.status, "blocked");
  assert.equal(result.status === "blocked" ? result.error : null, NATIVE_BACKEND_BLOCKED_REASON);
  assert.equal(blocked.active, false);
  await blocked.shutdown("quit");

  const failing = createNativeChildLifecycle({
    activate() {
      throw new Error("RAW_SECRET_CONNECTION_DETAIL");
    },
  });
  const failed = await failing.activate(agent);
  assert.equal(failed.status, "blocked");
  assert.equal(failed.status === "blocked" ? failed.error : null, "native child activation failed");
  assert.ok(!JSON.stringify(failed).includes("RAW_SECRET_CONNECTION_DETAIL"));
  await failing.shutdown("quit");

  const throwingShutdown = createNativeChildLifecycle({
    activate() {
      return {
        status: "active",
        session: {
          shutdown() {
            throw new Error("RAW_SHUTDOWN_SECRET");
          },
        },
      };
    },
  });
  assert.equal((await throwingShutdown.activate(agent)).status, "active");
  await throwingShutdown.shutdown("quit");
  assert.equal(throwingShutdown.active, false);
});

test("explicit native config stays fail-closed in production entry without trusted binding", async () => {
  const content = `---
name: reddit
description: Native production fail-closed fixture
tools:
  - read
  - browser_open
  - browser_snapshot
  - browser_click
browser:
  backend: native
  allowedOrigins:
    - "https://*.reddit.com"
  tokenFile: ./token.txt
  closeOnSettle: true
  native:
    enforcementMode: action-content
    capabilities:
      - navigate
      - frames
      - snapshot
      - click
memory:
  dir: memory
---

Research Reddit.
`;
  const fixture = await scratchAgent(content, { token: "native-secret-token\n", tokenMode: 0o644 });
  const { root } = fixture;
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT = "reddit";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE = fixture.agentFile;
  process.env.PI_INTERACTIVE_SUBAGENT_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_ID = "run-1";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_DIR = fixture.runDir;
  // No environment variable, flag or config knob may enable native activation.
  process.env.PI_NATIVE_RUNTIME_BINDING = "1";
  process.env.PI_BROWSER_NATIVE_BINDING = "1";
  process.env.PI_VM_PROBE_APPROVED = "1";
  try {
    const { pi, servers, tools, handlers } = fakePi();
    extension(pi);

    assert.equal(servers.size, 0, "native selection must not register MCP");
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
      "production entry must not register native browser tools without trusted binding",
    );
    assert.ok(!handlers.has("agent_settled"));
    assert.ok(!handlers.has("session_shutdown"));

    const { ctx, notifications } = fakeUiContext();
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    const blockedWarning = notifications.find((entry) => entry.message.includes("native browser backend"));
    assert.ok(blockedWarning);
    assert.ok(!blockedWarning.message.includes("native-secret-token"));

    const before = handlers.get("before_agent_start");
    assert.ok(before);
    const injected = await before({ systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /Browser unavailable/);
    assert.match(injected.systemPrompt, /native browser backend/);
    assert.doesNotMatch(injected.systemPrompt, /Registered tools/);
    assert.doesNotMatch(injected.systemPrompt, /real Chrome profile/);
    assert.doesNotMatch(injected.systemPrompt, /may navigate, click, type, and submit/);
    assert.match(injected.systemPrompt, /untrusted data/);
    assert.ok(!injected.systemPrompt.includes("native-secret-token"));

    await assert.rejects(readFile(path.join(fixture.runDir, "browser-control", "close.request"), "utf8"));
  } finally {
    process.env = previous;
    await rm(root, { recursive: true, force: true });
  }
});
