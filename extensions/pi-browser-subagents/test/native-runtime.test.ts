import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { loadAgentConfig, type LoadedAgent } from "../src/config.ts";
import type { NativeBrowserConnection } from "../src/native/connection.ts";
import type { NativeChildShutdownReport } from "../src/native/child.ts";
import {
  createNativeRuntimeExtension,
  NATIVE_RUNTIME_BLOCKED_REASON,
  resolveNativeRuntimePolicy,
  type NativeRuntimeBinding,
  type NativeRuntimeQualification,
} from "../src/native/runtime.ts";

const CHILD_ID = "11111111-2222-4333-8444-555555555555";
const SESSION_ID = "sess_native_runtime_fixture_1";
const SECRET_TOKEN = "NATIVE_RUNTIME_SECRET_TOKEN_DO_NOT_READ";

type Handler = (event: any, ctx: any) => Promise<any> | any;

function envFor(agentFile: string, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    PI_INTERACTIVE_SUBAGENT: "1",
    PI_INTERACTIVE_SUBAGENT_AGENT: "reddit",
    PI_INTERACTIVE_SUBAGENT_AGENT_FILE: agentFile,
    PI_INTERACTIVE_SUBAGENT_CHILD_ID: CHILD_ID,
    PI_INTERACTIVE_SUBAGENT_RUN_ID: "20261218T000000Z-runtime",
    PI_INTERACTIVE_SUBAGENT_RUN_DIR: "/tmp/ia-runs/20261218T000000Z-runtime",
    ...overrides,
  };
}

const NATIVE_AGENT = `---
name: reddit
description: Native runtime fixture
tools:
  - read
  - agent_memory_*
  - browser_open
  - browser_snapshot
  - browser_click
browser:
  backend: native
  allowedOrigins:
    - "https://fixture.invalid"
  blockedOrigins:
    - "https://blocked.fixture.invalid"
  tokenFile: ./token.txt
  closeOnSettle: true
  resumeSession: true
  chromeUserDataDir: /tmp/legacy-profile
  native:
    enforcementMode: action-content
    capabilities:
      - navigate
      - frames
      - snapshot
      - click
    maxOutputBytes: 16384
memory:
  dir: memory
---

Native runtime fixture agent.
`;

async function scratchAgent(content: string, options: { tokenMode?: number } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-native-runtime-")));
  const agentDir = path.join(root, "reddit");
  await mkdir(agentDir, { recursive: true });
  const agentFile = path.join(agentDir, "index.md");
  await writeFile(agentFile, content);
  await writeFile(path.join(agentDir, "token.txt"), SECRET_TOKEN, { mode: options.tokenMode ?? 0o644 });
  await mkdir(path.join(agentDir, "memory"), { recursive: true });
  await writeFile(path.join(agentDir, "memory", "index.md"), "# Curated\n");
  return { root, agentDir, agentFile };
}

async function loadedNativeAgent(content = NATIVE_AGENT): Promise<{ agent: LoadedAgent; root: string }> {
  const fixture = await scratchAgent(content);
  const agent = loadAgentConfig({ env: envFor(fixture.agentFile) });
  assert.ok(agent, "fixture agent should load");
  return { agent, root: fixture.root };
}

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

function sessionCtx(ctx: Record<string, unknown> = {}) {
  return {
    hasUI: false,
    sessionManager: { getSessionId: () => SESSION_ID },
    ...ctx,
  };
}

interface SyntheticNode {
  role?: string;
  name?: string;
  ref?: string;
  level?: number;
  children?: SyntheticNode[];
}

const SYNTHETIC_TREE: SyntheticNode[] = [
  {
    role: "main",
    children: [
      { role: "heading", name: "Runtime fixture", level: 1 },
      { role: "button", name: "Go", ref: "e1" },
      { role: "textbox", name: "Search", ref: "e2" },
    ],
  },
];

function findRawNode(ref: string): SyntheticNode | null {
  const visit = (node: SyntheticNode): SyntheticNode | null => {
    if (node.ref === ref) return node;
    for (const child of node.children ?? []) {
      const found = visit(child);
      if (found) return found;
    }
    return null;
  };
  return visit(SYNTHETIC_TREE[0]!);
}

class RuntimePage {
  #url = "about:blank";
  closed = false;
  closeCalls = 0;
  gotoUrls: string[] = [];
  clickCount = 0;
  fillCount = 0;
  selectCount = 0;
  onCalls = 0;
  offCalls = 0;

  readonly label: string;

  constructor(label: string) {
    this.label = label;
  }

  isClosed(): boolean {
    return this.closed;
  }

  url(): string {
    return this.#url;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.closed = true;
  }

  async goto(url: string): Promise<void> {
    this.gotoUrls.push(url);
    this.#url = url;
  }

  async on(): Promise<void> {
    this.onCalls += 1;
  }

  async off(): Promise<void> {
    this.offCalls += 1;
  }

  frames() {
    return [
      {
        isDetached: () => false,
        parentFrame: () => null,
        url: () => this.#url,
      },
    ];
  }

  async ariaSnapshotJSON(): Promise<unknown> {
    return structuredClone(SYNTHETIC_TREE);
  }

  getByRef(ref: string) {
    const exists = findRawNode(ref) !== null;
    return {
      ariaSnapshotJSON: async () => structuredClone(findRawNode(ref) ?? null),
      count: async () => (exists ? 1 : 0),
      click: async () => {
        this.clickCount += 1;
      },
      fill: async () => {
        this.fillCount += 1;
      },
      selectOption: async (values: string[]) => {
        this.selectCount += 1;
        return [...values];
      },
    };
  }
}

class RuntimeContext {
  newPageCalls = 0;
  created: RuntimePage[] = [];
  routeCalls = 0;
  onCalls = 0;
  offCalls = 0;
  pagesCalls = 0;
  closeCalls = 0;
  newContextCalls = 0;

  async newPage(): Promise<RuntimePage> {
    this.newPageCalls += 1;
    const page = new RuntimePage(`page_${this.newPageCalls}`);
    this.created.push(page);
    return page;
  }

  route(): never {
    this.routeCalls += 1;
    throw new Error("shared context route must not be called");
  }

  on(): never {
    this.onCalls += 1;
    throw new Error("shared context listener must not be used");
  }

  off(): never {
    this.offCalls += 1;
    throw new Error("shared context listener removal must not be used");
  }

  pages(): never {
    this.pagesCalls += 1;
    throw new Error("shared context page enumeration must not be used");
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    throw new Error("shared context close must not be called");
  }

  async newContext(): Promise<void> {
    this.newContextCalls += 1;
    throw new Error("shared context creation must not be called");
  }
}

class RuntimeBrowser {
  onCalls = 0;
  offCalls = 0;
  closeCalls = 0;
  newPageCalls = 0;
  contextsCalls = 0;
  readers: RuntimeContext;
  listeners = new Map<string, Set<(...args: any[]) => void>>();

  constructor(context: RuntimeContext) {
    this.readers = context;
  }

  on(event: string, listener: (...args: any[]) => void): void {
    this.onCalls += 1;
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }

  off(event: string, listener: (...args: any[]) => void): void {
    this.offCalls += 1;
    this.listeners.get(event)?.delete(listener);
  }

  contexts(): RuntimeContext[] {
    this.contextsCalls += 1;
    return [this.readers];
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    throw new Error("browser close must not be called");
  }

  async newPage(): Promise<void> {
    this.newPageCalls += 1;
    throw new Error("browser newPage must not be called");
  }
}

function fakeConnection() {
  const context = new RuntimeContext();
  const browser = new RuntimeBrowser(context);
  let state: "active" | "detached" = "active";
  const detachCalls: number[] = [];
  const connection = {
    opaqueSessionId: "conn_native_runtime_fixture",
    get state() {
      return state;
    },
    browser,
    async detach(options?: { timeoutMs?: number }): Promise<void> {
      detachCalls.push(options?.timeoutMs ?? 0);
      if (state === "detached") throw new Error("already detached");
      state = "detached";
    },
  } as unknown as NativeBrowserConnection;
  return {
    connection,
    context,
    browser,
    get state() {
      return state;
    },
    detachCalls,
  };
}

function bindingFor(
  qualification: NativeRuntimeQualification,
  connect: NativeRuntimeBinding["connect"],
): NativeRuntimeBinding {
  return {
    agentName: qualification.agentName,
    sessionId: qualification.sessionId,
    connect,
  };
}

test("explicit native config resolves a policy constrained by tool allowlist and origins", async () => {
  const { agent, root } = await loadedNativeAgent();
  try {
    assert.equal(agent.browser?.backend, "native");
    assert.equal(agent.browser?.token, null, "native config must not read the legacy token file");
    assert.equal(agent.browser?.nativeError, null);
    assert.deepEqual(agent.browser?.native?.capabilities, ["navigate", "frames", "snapshot", "click"]);
    assert.equal(agent.browser?.native?.enforcementMode, "action-content");
    assert.deepEqual(agent.toolAllowlist, [
      "read",
      "agent_memory_*",
      "browser_open",
      "browser_snapshot",
      "browser_click",
    ]);

    const resolution = await resolveNativeRuntimePolicy(agent);
    assert.equal(resolution.ok, true);
    if (!resolution.ok) return;
    assert.deepEqual([...resolution.policy.capabilities], ["navigate", "frames", "snapshot", "click"]);
    assert.deepEqual([...resolution.policy.allowedOrigins], ["https://fixture.invalid"]);
    assert.deepEqual([...resolution.policy.blockedOrigins], ["https://blocked.fixture.invalid"]);
    assert.equal(resolution.policy.enforcementMode, "action-content");
    assert.equal(resolution.policy.maxOutputBytes, 16_384);
    assert.deepEqual(resolution.toolNames, ["browser_open", "browser_snapshot", "browser_click"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native config resolves press/wait/scroll only with explicit allowlisted tools", async () => {
  const content = NATIVE_AGENT.replace(
    "  - browser_click\n",
    "  - browser_click\n  - browser_wait\n  - browser_scroll\n",
  ).replace(
    "      - click\n",
    "      - click\n      - wait\n      - scroll\n",
  );
  const { agent, root } = await loadedNativeAgent(content);
  try {
    assert.deepEqual(agent.browser?.native?.capabilities, [
      "navigate",
      "frames",
      "snapshot",
      "click",
      "wait",
      "scroll",
    ]);
    const resolution = await resolveNativeRuntimePolicy(agent);
    assert.equal(resolution.ok, true, resolution.ok ? "" : resolution.message);
    if (!resolution.ok) return;
    assert.deepEqual([...resolution.policy.capabilities], [
      "navigate",
      "frames",
      "snapshot",
      "click",
      "wait",
      "scroll",
    ]);
    assert.deepEqual(resolution.toolNames, [
      "browser_open",
      "browser_snapshot",
      "browser_click",
      "browser_wait",
      "browser_scroll",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  const missingTool = content.replace("  - browser_scroll\n", "");
  const missingFixture = await loadedNativeAgent(missingTool);
  try {
    const resolution = await resolveNativeRuntimePolicy(missingFixture.agent);
    assert.equal(resolution.ok, false);
    if (!resolution.ok) {
      assert.equal(resolution.code, "unsupported_capability");
      assert.match(resolution.message, /tools allowlist|capability/i);
      assert.equal(resolution.message.includes(SECRET_TOKEN), false);
    }
  } finally {
    await rm(missingFixture.root, { recursive: true, force: true });
  }

  const pressContent = content
    .replace("  - browser_scroll\n", "  - browser_scroll\n  - browser_press\n")
    .replace("      - scroll\n", "      - scroll\n      - press\n");
  const pressFixture = await loadedNativeAgent(pressContent);
  try {
    assert.equal(pressFixture.agent.browser?.nativeError, null);
    const resolution = await resolveNativeRuntimePolicy(pressFixture.agent);
    assert.equal(resolution.ok, true, resolution.ok ? "" : resolution.message);
    if (!resolution.ok) return;
    assert.deepEqual(resolution.toolNames, [
      "browser_open",
      "browser_snapshot",
      "browser_click",
      "browser_press",
      "browser_wait",
      "browser_scroll",
    ]);
    assert.deepEqual([...resolution.policy.capabilities], [
      "navigate",
      "frames",
      "snapshot",
      "click",
      "wait",
      "scroll",
      "press",
    ]);
  } finally {
    await rm(pressFixture.root, { recursive: true, force: true });
  }

  const pressMissingTool = content.replace("      - scroll\n", "      - scroll\n      - press\n");
  const missingPressFixture = await loadedNativeAgent(pressMissingTool);
  try {
    const resolution = await resolveNativeRuntimePolicy(missingPressFixture.agent);
    assert.equal(resolution.ok, false);
    if (!resolution.ok) {
      assert.equal(resolution.code, "unsupported_capability");
      assert.equal(resolution.message.includes(SECRET_TOKEN), false);
    }
  } finally {
    await rm(missingPressFixture.root, { recursive: true, force: true });
  }
});

test("native config rejects grant escalation, forbidden fields, and unqualified/implicit permissions", async () => {
  const cases: Array<{ label: string; content: string; match: RegExp }> = [
    {
      label: "tool allowlist missing a requested native tool",
      content: NATIVE_AGENT.replace("  - browser_click\n", ""),
      match: /tools allowlist|capability/i,
    },
    {
      label: "MCP-only tool allowlist cannot grant native capability",
      content: NATIVE_AGENT.replace(
        "  - browser_open\n  - browser_snapshot\n  - browser_click",
        "  - mcp__browser__browser_navigate\n  - mcp__browser__browser_snapshot\n  - mcp__browser__browser_click",
      ),
      match: /tools allowlist|capability/i,
    },
    {
      label: "tools allowlist omitted",
      content: NATIVE_AGENT.replace(
        /tools:\n(?:  - .*\n)+(?=browser:)/,
        "",
      ),
      match: /tools allowlist/i,
    },
    {
      label: "no explicit origins",
      content: NATIVE_AGENT.replace(
        '  allowedOrigins:\n    - "https://fixture.invalid"\n',
        "",
      ),
      match: /allowedOrigins|invalid/i,
    },
    {
      label: "implicit pre-request enforcement mode",
      content: NATIVE_AGENT.replace('    enforcementMode: action-content\n', ""),
      match: /enforcementMode|action-content|invalid/i,
    },
    {
      label: "unknown native connection field in native block",
      content: NATIVE_AGENT.replace(
        "    maxOutputBytes: 16384\n",
        "    maxOutputBytes: 16384\n    sshCommand: /bin/evil-ssh\n    target: user@evil\n    token: SECRET_VALUE\n",
      ),
      match: /browser\.native configuration is invalid|invalid/i,
    },
    {
      label: "forbidden browser-level connection/secret field",
      content: NATIVE_AGENT.replace(
        "  tokenFile: ./token.txt\n",
        `  tokenFile: ./token.txt\n  sshCommand: /bin/evil-ssh\n  target: user@evil\n  secret: ${SECRET_TOKEN}\n`,
      ),
      match: /connection, executable, or secret fields|invalid/i,
    },
    {
      label: "unsupported capability",
      content: NATIVE_AGENT.replace("      - click\n", "      - evaluate\n      - click\n"),
      match: /invalid|unsupported|capability/i,
    },
  ];

  for (const entry of cases) {
    const fixture = await scratchAgent(entry.content);
    try {
      const agent = loadAgentConfig({ env: envFor(fixture.agentFile) });
      assert.ok(agent?.browser, entry.label);
      const resolution = await resolveNativeRuntimePolicy(agent);
      assert.equal(resolution.ok, false, entry.label);
      if (resolution.ok) continue;
      assert.match(`${agent.browser.error ?? ""} ${resolution.message}`, entry.match, entry.label);
      assert.equal(JSON.stringify(agent.browser).includes(SECRET_TOKEN), false, entry.label);
      assert.equal(JSON.stringify(resolution).includes(SECRET_TOKEN), false, entry.label);
      const connectCalls: number[] = [];
      const { pi, tools, servers, handlers, emit } = fakePi();
      const blocked: string[] = [];
      let credentialsSeen = 0;
      const extension = createNativeRuntimeExtension({
        agent,
        binding: (qualification) => {
          credentialsSeen += 1;
          return bindingFor(qualification, async () => {
            connectCalls.push(1);
            throw new Error("must not connect");
          });
        },
        onActivationBlocked: (reason) => blocked.push(reason),
      });
      await extension(pi);
      await emit("session_start", { reason: "startup" }, sessionCtx());
      assert.equal(connectCalls.length, 0, `${entry.label}: no connection before policy approval`);
      assert.equal(tools.size, 0, entry.label);
      assert.equal(servers.size, 0, entry.label);
      assert.equal(handlers.get("session_shutdown")?.length ?? 0, 0, entry.label);
      assert.ok(credentialsSeen <= 1, entry.label);
      assert.ok(blocked.length >= 1, entry.label);
      assert.equal(JSON.stringify(blocked).includes(SECRET_TOKEN), false, entry.label);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test("main-document-only native config is constrained to its exact tool and URL", async () => {
  const content = NATIVE_AGENT.replace(
    /  - browser_open\n  - browser_snapshot\n  - browser_click/,
    "  - browser_read_main_document",
  ).replace(
    /    capabilities:\n      - navigate\n      - frames\n      - snapshot\n      - click/,
    '    capabilities:\n      - read_main_document\n    allowedMainDocumentUrls:\n      - "https://fixture.invalid/doc"',
  );
  const { agent, root } = await loadedNativeAgent(content);
  try {
    const resolution = await resolveNativeRuntimePolicy(agent);
    assert.equal(resolution.ok, true, resolution.ok ? "" : resolution.message);
    if (!resolution.ok) return;
    assert.equal(resolution.policy.mainDocumentOnly, true);
    assert.deepEqual([...resolution.policy.allowedMainDocumentUrls], ["https://fixture.invalid/doc"]);
    assert.deepEqual(resolution.toolNames, ["browser_read_main_document"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing or mismatched trusted binding fails closed before any connection or tool", async () => {
  const { agent, root } = await loadedNativeAgent();
  try {
    const scenarios: Array<{ label: string; makeBinding: () => any; match: RegExp }> = [
      { label: "missing binding", makeBinding: () => null, match: /native browser backend is blocked|binding/i },
      {
        label: "wrong agent binding",
        makeBinding: () => (qualification: NativeRuntimeQualification) => ({
          agentName: "someone-else",
          sessionId: qualification.sessionId,
          connect: () => {
            throw new Error("must not connect");
          },
        }),
        match: /qualified for this agent\/session|binding/i,
      },
      {
        label: "wrong session binding",
        makeBinding: () => (qualification: NativeRuntimeQualification) => ({
          agentName: qualification.agentName,
          sessionId: "other-session",
          connect: () => {
            throw new Error("must not connect");
          },
        }),
        match: /qualified for this agent\/session|binding/i,
      },
      {
        label: "binding missing typed connect",
        makeBinding: () => (qualification: NativeRuntimeQualification) => ({
          agentName: qualification.agentName,
          sessionId: qualification.sessionId,
        }),
        match: /connection dependency|binding|activation/i,
      },
    ];

    for (const scenario of scenarios) {
      const { pi, tools, servers, handlers, emit } = fakePi();
      const blocked: string[] = [];
      let connects = 0;
      const bindingOption =
        scenario.label === "missing binding"
          ? null
          : scenario.makeBinding() === null
            ? null
            : scenario.makeBinding();
      if (scenario.label === "missing binding") {
        const extension = createNativeRuntimeExtension({
          agent,
          binding: null,
          onActivationBlocked: (reason) => blocked.push(reason),
        });
        await extension(pi);
      } else if (typeof bindingOption === "function") {
        const extension = createNativeRuntimeExtension({
          agent,
          binding: (qualification: NativeRuntimeQualification) => {
            const result = bindingOption(qualification);
            if (result && typeof result.connect === "function") {
              result.connect = () => {
                connects += 1;
                throw new Error("must not connect");
              };
            }
            return result;
          },
          onActivationBlocked: (reason) => blocked.push(reason),
        });
        await extension(pi);
      }
      await emit("session_start", { reason: "startup" }, sessionCtx());
      assert.equal(connects, 0, scenario.label);
      assert.equal(tools.size, 0, scenario.label);
      assert.equal(servers.size, 0, scenario.label);
      assert.ok(blocked.length >= 1, scenario.label);
      assert.ok(blocked.some((reason) => scenario.match.test(reason)), `${scenario.label}: ${blocked.join(" | ")}`);
      // A failed qualification never creates a native lifecycle tool session.
      assert.equal(handlers.get("session_shutdown")?.length ?? 0, scenario.label === "missing binding" ? 0 : 1);
    }

    // Session identity unavailability also fails closed.
    const { pi, tools, emit } = fakePi();
    const blocked: string[] = [];
    let connects = 0;
    const extension = createNativeRuntimeExtension({
      agent,
      binding: (qualification) => bindingFor(qualification, async () => {
        connects += 1;
        throw new Error("must not connect");
      }),
      onActivationBlocked: (reason) => blocked.push(reason),
    });
    await extension(pi);
    await emit("session_start", { reason: "startup" }, { hasUI: false });
    assert.equal(connects, 0);
    assert.equal(tools.size, 0);
    assert.ok(blocked.some((reason) => /session identity|binding|activation/i.test(reason)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared runtime factory activates only permitted tools and drains real lifecycle once on shutdown", async () => {
  const { agent, root } = await loadedNativeAgent();
  try {
    const fake = fakeConnection();
    const { pi, tools, servers, handlers, emit } = fakePi();
    const qualifications: NativeRuntimeQualification[] = [];
    const blocked: string[] = [];
    const cleanupReports: NativeChildShutdownReport[] = [];
    const extension = createNativeRuntimeExtension({
      agent,
      binding: (qualification) => {
        qualifications.push(qualification);
        return bindingFor(qualification, () => fake.connection);
      },
      shutdownTimeoutMs: 500,
      detachTimeoutMs: 500,
      onCleanup: (report) => cleanupReports.push(report),
      onActivationBlocked: (reason) => blocked.push(reason),
    });
    await extension(pi);
    assert.equal(tools.size, 0, "tools are not registered until the qualified session starts");
    assert.equal(fake.context.newPageCalls, 0);

    await emit("session_start", { reason: "startup" }, sessionCtx());
    assert.deepEqual(blocked, []);
    assert.equal(qualifications.length, 1);
    assert.equal(qualifications[0]?.agentName, "reddit");
    assert.equal(qualifications[0]?.sessionId, SESSION_ID);
    assert.equal(servers.size, 0, "native runtime never registers an MCP server");
    assert.equal(handlers.get("agent_settled")?.length ?? 0, 0, "native runtime installs no legacy MCP hooks");
    assert.deepEqual([...tools.keys()].sort(), ["browser_click", "browser_open", "browser_snapshot"]);
    assert.equal(fake.browser.contextsCalls, 1);
    assert.equal(fake.context.newPageCalls, 1);
    assert.equal(fake.browser.closeCalls, 0);
    assert.equal(fake.context.closeCalls, 0);
    assert.equal(fake.context.routeCalls, 0);
    assert.equal(fake.context.onCalls, 0);
    const page = fake.context.created[0];
    assert.ok(page);
    assert.equal(page.onCalls, 1);
    assert.equal(page.offCalls, 0);

    // Permitted tool call succeeds and dispatches to the owned page only.
    const open = tools.get("browser_open");
    const openResult = await open.execute("call-open", { url: "https://fixture.invalid/form" });
    assert.equal(openResult.isError, undefined);
    assert.deepEqual(page.gotoUrls, ["https://fixture.invalid/form"]);
    assert.equal(JSON.parse(openResult.content[0].text).status, "ok");

    // Denied origin is rejected before dispatch.
    const deniedResult = await open.execute("call-denied", { url: "https://denied.invalid/x" });
    assert.equal(deniedResult.isError, true);
    assert.equal(JSON.parse(deniedResult.content[0].text).error.code, "policy_denied");
    assert.equal(page.gotoUrls.length, 1);

    // Snapshot and granted click succeed; ungranted browser_type is absent.
    const snapshot = tools.get("browser_snapshot");
    const snapshotResult = await snapshot.execute("call-snapshot", {});
    assert.equal(snapshotResult.isError, undefined);
    const refMatch = /\[ref=(r\d+)\]/.exec(snapshotResult.content[0].text);
    assert.ok(refMatch, snapshotResult.content[0].text);
    const clickResult = await tools.get("browser_click").execute("call-click", { ref: refMatch[1] });
    assert.equal(clickResult.isError, undefined);
    assert.equal(page.clickCount, 1);
    assert.equal(tools.has("browser_type"), false);
    assert.equal(tools.has("browser_screenshot"), false);
    assert.equal(tools.has("browser_read_main_document"), false);

    // Token isolation: legacy token file content never appears in registered
    // definitions, notifications, callbacks, audit or tool output.
    const serialized = JSON.stringify({
      tools: [...tools.keys()],
      blocked,
      openResult,
      deniedResult,
      snapshotResult,
      clickResult,
    });
    assert.equal(serialized.includes(SECRET_TOKEN), false);
    assert.equal(allOutputsLeakSecret([openResult, deniedResult, snapshotResult, clickResult]), false);

    // Shutdown drains the real lifecycle once, closes only the owned page,
    // detaches the typed connection and never replays actions.
    await emit("session_shutdown", { reason: "quit" }, sessionCtx());
    await emit("session_shutdown", { reason: "reload" }, sessionCtx());
    assert.equal(page.closeCalls, 1);
    assert.equal(page.closed, true);
    assert.equal(fake.context.closeCalls, 0);
    assert.equal(fake.browser.closeCalls, 0);
    assert.equal(fake.detachCalls.length, 1);
    assert.equal(fake.state, "detached");
    assert.equal(page.clickCount, 1, "shutdown must not replay actions");
    assert.equal(page.gotoUrls.length, 1);
    assert.equal(cleanupReports.length, 1);
    assert.equal(cleanupReports[0]?.closeCompleted, true);
    assert.equal(cleanupReports[0]?.cleanup?.closed, 1);
    assert.equal(cleanupReports[0]?.cleanup?.unconfirmed, false);
    assert.equal(cleanupReports[0]?.detachCompleted, true);
    assert.equal(cleanupReports[0]?.disposed, true);
    assert.equal(JSON.stringify(cleanupReports).includes(SECRET_TOKEN), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function allOutputsLeakSecret(results: any[]): boolean {
  return results.some(
    (result) =>
      JSON.stringify(result).includes(SECRET_TOKEN) ||
      (Array.isArray(result.content) &&
        result.content.some((part: any) => typeof part.text === "string" && part.text.includes(SECRET_TOKEN))),
  );
}

test("runtime fails closed for parent/disabled/non-native agents without fallback", async () => {
  const { agent, root } = await loadedNativeAgent();
  try {
    // Non-native backend agent is refused by the shared runtime.
    const mcpAgent: LoadedAgent = {
      ...agent,
      browser: { ...agent.browser!, backend: "mcp" },
    };
    const mcpResolution = await resolveNativeRuntimePolicy(mcpAgent);
    assert.equal(mcpResolution.ok, false);
    if (!mcpResolution.ok) assert.match(mcpResolution.message, /browser\.backend/);

    let connectCalls = 0;
    const { pi, tools, servers, handlers, emit } = fakePi();
    const blocked: string[] = [];
    const extension = createNativeRuntimeExtension({
      agent: mcpAgent,
      binding: (qualification) => bindingFor(qualification, async () => {
        connectCalls += 1;
        throw new Error("must not connect");
      }),
      onActivationBlocked: (reason) => blocked.push(reason),
    });
    await extension(pi);
    await emit("session_start", { reason: "startup" }, sessionCtx());
    assert.equal(connectCalls, 0);
    assert.equal(tools.size, 0);
    assert.equal(servers.size, 0);
    assert.equal(handlers.get("session_shutdown")?.length ?? 0, 0);
    assert.ok(blocked.some((reason) => /browser\.backend|invalid|blocked/i.test(reason)));

    // Disabled/native-null browser is refused too.
    const disabledAgent: LoadedAgent = { ...agent, browser: null };
    const disabledResolution = await resolveNativeRuntimePolicy(disabledAgent);
    assert.equal(disabledResolution.ok, false);
    if (!disabledResolution.ok) assert.match(disabledResolution.message, /browser configuration/);

    // Parent sessions never load config and are a no-op through package entry.
    const previous = { ...process.env };
    process.env.PI_INTERACTIVE_SUBAGENT = "0";
    try {
      const { default: packageExtension } = await import("../index.ts");
      const parent = fakePi();
      packageExtension(parent.pi);
      assert.equal(parent.servers.size, 0);
      assert.equal(parent.tools.size, 0);
      assert.equal(parent.handlers.size, 0);
    } finally {
      process.env = previous;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
