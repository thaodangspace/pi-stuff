import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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
  const handlers = new Map<string, Handler[]>();
  const pi = {
    registerMcpServer(name: string, config: any) {
      servers.set(name, config);
    },
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as ExtensionAPI;
  return {
    pi,
    servers,
    tools,
    handlers,
    async emit(event: string, payload: any = {}, ctx: any = { hasUI: false }) {
      let last: any;
      for (const handler of handlers.get(event) ?? []) last = await handler(payload, ctx);
      return last;
    },
  };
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
    sessionManager: { getSessionId: () => "sess_index_test" },
  };
  return { ctx, notifications };
}

const INVALID_NATIVE_AGENT = `---
name: reddit
description: Native browser agent with invalid policy
tools:
  - read
  - browser_open
browser:
  backend: native
  allowedOrigins:
    - "https://*.reddit.com"
  native:
    enforcementMode: action-content
    capabilities:
      - navigate
    sshCommand: /bin/evil-ssh
memory:
  dir: memory
---

Research Reddit.
`;

const UNQUALIFIED_NATIVE_AGENT = `---
name: installed-only-agent
description: Unqualified native agent
tools:
  - read
  - browser_open
browser:
  backend: native
  allowedOrigins:
    - "https://example.com"
  native:
    enforcementMode: action-content
    capabilities:
      - navigate
memory:
  dir: memory
---

Research.
`;

const LEGACY_MCP_AGENT = `---
name: reddit
description: Legacy MCP agent
browser:
  tokenFile: ./token.txt
memory:
  dir: memory
---

Research.
`;

async function scratchAgent(content: string, options: { token?: string } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-browser-index-")));
  const agentDir = path.join(root, "reddit");
  await mkdir(agentDir, { recursive: true });
  const agentFile = path.join(agentDir, "index.md");
  await writeFile(agentFile, content);
  if (options.token !== undefined) {
    await writeFile(path.join(agentDir, "token.txt"), options.token, { mode: 0o600 });
  }
  await mkdir(path.join(agentDir, "memory"), { recursive: true });
  await writeFile(path.join(agentDir, "memory", "index.md"), "# Curated\n\n- accounts.md");
  return { root, agentDir, agentFile, runDir: path.join(root, "run") };
}

function setChildEnv(fixture: { agentFile: string; runDir: string }, agentName = "reddit") {
  const previous = { ...process.env };
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT = agentName;
  process.env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE = fixture.agentFile;
  process.env.PI_INTERACTIVE_SUBAGENT_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_ID = "run-1";
  process.env.PI_INTERACTIVE_SUBAGENT_RUN_DIR = fixture.runDir;
  return previous;
}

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
    await extension(pi);
    assert.equal(servers.size, 0);
    assert.equal(tools.size, 0);
    assert.equal(handlers.size, 0);
  } finally {
    process.env = previous;
  }
});

test("valid production native config registers no MCP and no tools before a qualified session", async () => {
  const content = `---
name: reddit
description: Native production fixture
tools:
  - read
  - browser_open
  - browser_snapshot
browser:
  backend: native
  allowedOrigins:
    - "https://*.reddit.com"
  tokenFile: ./missing-token.txt
  closeOnSettle: true
  native:
    enforcementMode: action-content
    capabilities:
      - navigate
      - snapshot
memory:
  dir: memory
---

Research Reddit.
`;
  const fixture = await scratchAgent(content, { token: "native-secret-token\n" });
  const previous = setChildEnv(fixture);
  try {
    const { pi, servers, tools, handlers } = fakePi();
    await extension(pi);
    assert.equal(servers.size, 0, "no MCP server is registered");
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
      "browser tools are not registered until session_start qualification/activation",
    );
    assert.ok(!handlers.has("agent_settled"), "no legacy MCP settle hook");
    assert.ok(handlers.has("session_start"));
    assert.ok(handlers.has("session_shutdown"));
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("legacy omitted/MCP browser config registers no MCP or browser tools and reports a blocked warning", async () => {
  const fixture = await scratchAgent(LEGACY_MCP_AGENT, { token: "legacy-secret-token\n" });
  const previous = setChildEnv(fixture);
  try {
    const { pi, servers, tools, handlers, emit } = fakePi();
    await extension(pi);
    assert.equal(servers.size, 0);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );
    assert.ok(!handlers.has("agent_settled"));
    assert.ok(!handlers.has("session_shutdown"));

    const { ctx, notifications } = fakeUiContext();
    await emit("session_start", { reason: "startup" }, ctx);
    const blockedWarning = notifications.find((entry) => entry.message.includes("native is required"));
    assert.ok(blockedWarning);
    assert.equal(blockedWarning.level, "warning");
    assert.ok(!blockedWarning.message.includes("legacy-secret-token"));

    const injected = await emit("before_agent_start", { systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /^BASE/);
    assert.match(injected.systemPrompt, /Browser unavailable/);
    assert.match(injected.systemPrompt, /browser configuration is invalid/);
    assert.match(injected.systemPrompt, /Status` set to `blocked/);
    assert.match(injected.systemPrompt, /untrusted data/);
    assert.match(injected.systemPrompt, /Curated/);
    assert.doesNotMatch(injected.systemPrompt, /real Chrome profile/);
    assert.doesNotMatch(injected.systemPrompt, /token file|Session name:/);
    assert.ok(!injected.systemPrompt.includes("legacy-secret-token"));
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("invalid native config registers no browser runtime and reports redacted block", async () => {
  const fixture = await scratchAgent(INVALID_NATIVE_AGENT);
  const previous = setChildEnv(fixture);
  try {
    const { pi, servers, tools, handlers, emit } = fakePi();
    await extension(pi);
    assert.equal(servers.size, 0);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );
    assert.ok(!handlers.has("agent_settled"));
    assert.ok(!handlers.has("session_shutdown"));

    const { ctx, notifications } = fakeUiContext();
    await emit("session_start", { reason: "startup" }, ctx);
    assert.ok(notifications.some((entry) => entry.message.includes("browser.native configuration is invalid")));
    assert.ok(notifications.every((entry) => !entry.message.includes("/bin/evil-ssh")));

    const injected = await emit("before_agent_start", { systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /Browser unavailable/);
    assert.match(injected.systemPrompt, /browser.native configuration is invalid/);
    assert.doesNotMatch(injected.systemPrompt, /real Chrome profile/);
    assert.doesNotMatch(injected.systemPrompt, /Registered tools/);
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("unqualified agent name is blocked before any browser connection", async () => {
  const fixture = await scratchAgent(UNQUALIFIED_NATIVE_AGENT);
  const previous = setChildEnv(fixture, "installed-only-agent");
  try {
    const { pi, servers, tools, handlers, emit } = fakePi();
    await extension(pi);
    assert.equal(servers.size, 0);
    const { ctx } = fakeUiContext();
    await emit("session_start", { reason: "startup" }, ctx);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
      "unqualified agent gets no native browser tools",
    );

    const injected = await emit("before_agent_start", { systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /Browser unavailable/);
    assert.match(injected.systemPrompt, /native browser backend|not qualified/i);
    assert.doesNotMatch(injected.systemPrompt, /Registered tools/);
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("invalid backend selection never falls back to MCP or native hooks", async () => {
  const content = LEGACY_MCP_AGENT.replace("browser:\n", "browser:\n  backend: playwright\n");
  const fixture = await scratchAgent(content, { token: "invalid-secret-token" });
  const previous = setChildEnv(fixture);
  try {
    const { pi, servers, tools, handlers, emit } = fakePi();
    await extension(pi);
    assert.equal(servers.size, 0);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );
    assert.ok(!handlers.has("agent_settled"));
    assert.ok(!handlers.has("session_shutdown"));

    const { ctx, notifications } = fakeUiContext();
    await emit("session_start", { reason: "startup" }, ctx);
    assert.ok(notifications.some((entry) => entry.message.includes("browser.backend must be")));
    assert.ok(notifications.every((entry) => !entry.message.includes("invalid-secret-token")));

    const injected = await emit("before_agent_start", { systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /Browser unavailable/);
    assert.match(injected.systemPrompt, /browser configuration is invalid/);
    assert.doesNotMatch(injected.systemPrompt, /real Chrome profile/);
    assert.ok(!injected.systemPrompt.includes("invalid-secret-token"));
  } finally {
    process.env = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("memory-only child keeps memory tools and prompt without browser hooks", async () => {
  const content = `---
name: reddit
description: Memory only
memory:
  dir: memory
---

Remember.
`;
  const fixture = await scratchAgent(content);
  const previous = setChildEnv(fixture);
  try {
    const { pi, servers, tools, handlers, emit } = fakePi();
    await extension(pi);
    assert.equal(servers.size, 0);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );
    assert.ok(!handlers.has("agent_settled"));
    assert.ok(!handlers.has("session_shutdown"));

    const { ctx, notifications } = fakeUiContext();
    await emit("session_start", { reason: "startup" }, ctx);
    assert.equal(notifications.length, 0);

    const injected = await emit("before_agent_start", { systemPrompt: "BASE" }, {});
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

test("the legacy MCP builder remains isolated and refuses native/invalid selections", () => {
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
  assert.throws(() => buildPlaywrightServer(base), /native browser backend/);
  assert.throws(
    () => buildPlaywrightServer({ ...base, backend: null, error: 'browser.backend must be "native"' }),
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
  const session = {
    shutdown(reason: string) {
      shutdowns.push(reason);
    },
  };
  activation.resolve({ status: "active", session });
  const results = await Promise.all([first, second]);
  assert.ok(results.every((result) => result.status === "active"));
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
