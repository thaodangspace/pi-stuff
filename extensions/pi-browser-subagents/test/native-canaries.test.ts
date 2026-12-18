import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { loadAgentConfig, type LoadedAgent } from "../src/config.ts";
import type { NativeBrowserConnection } from "../src/native/connection.ts";
import type { NativeChildShutdownReport } from "../src/native/child.ts";
import {
  MAIN_DOCUMENT_LINK_SELECTOR,
  MAIN_DOCUMENT_TEXT_SELECTOR,
  type MainDocumentLocator,
} from "../src/native/main-document.ts";
import {
  createNativeRuntimeExtension,
  resolveNativeRuntimePolicy,
  type NativeRuntimeBinding,
  type NativeRuntimeQualification,
} from "../src/native/runtime.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CANARY_DIR = path.join(TEST_DIR, "..", "bench", "fixtures", "native-canaries");
const CHILD_ID = "11111111-2222-4333-8444-555555555555";
const SESSION_ID = "sess_native_canary_fixture_1";
const SECRET_SENTINEL = "CANARY_SECRET_CHILD_TOKEN_DO_NOT_READ";
const REDDIT_MAIN_URL = "https://www.reddit.com/r/programming/";
const REDDIT_POST_URL = "https://www.reddit.com/r/programming/comments/abc123/canary_post/";

type Handler = (event: any, ctx: any) => Promise<any> | any;

const CANDIDATE_NAMES = [
  "browser-vm",
  "reddit",
  "reddit-main-document",
  "threads",
  "slack",
  "appstoreconnect",
  "engineering",
] as const;

type CandidateName = (typeof CANDIDATE_NAMES)[number];

interface ManifestCandidate {
  candidate: string;
  agent: string;
  file: string;
  workflow: string;
  localStatus: "runtime-compatible" | "blocked";
  blockedFeatures: string[];
  humanOnlyGates: string[];
}

interface ManifestFixture {
  schemaVersion: number;
  fixtureVersion: number;
  frozenAt: string;
  description: string;
  qualification: string;
  fullParity: boolean;
  sharedFactoryApi: string;
  candidates: ManifestCandidate[];
}

function envFor(agentName: string, agentFile: string): NodeJS.ProcessEnv {
  return {
    PI_INTERACTIVE_SUBAGENT: "1",
    PI_INTERACTIVE_SUBAGENT_AGENT: agentName,
    PI_INTERACTIVE_SUBAGENT_AGENT_FILE: agentFile,
    PI_INTERACTIVE_SUBAGENT_CHILD_ID: CHILD_ID,
    PI_INTERACTIVE_SUBAGENT_RUN_ID: "20261218T000000Z-native-canaries",
  };
}

function candidateFile(name: CandidateName): string {
  return path.join(CANARY_DIR, `${name}.md`);
}

async function loadCandidate(name: CandidateName): Promise<LoadedAgent> {
  const loaded = loadAgentConfig({ env: envFor(name, candidateFile(name)) });
  assert.ok(loaded, `candidate ${name} should load`);
  return loaded;
}

async function readManifest(): Promise<ManifestFixture> {
  return JSON.parse(await readFile(path.join(CANARY_DIR, "manifest.json"), "utf8")) as ManifestFixture;
}

function replaceOnce(source: string, from: string, to: string): string {
  const index = source.indexOf(from);
  assert.notEqual(index, -1, `expected fixture text to replace: ${from.split("\n")[0]}`);
  return `${source.slice(0, index)}${to}${source.slice(index + from.length)}`;
}

async function loadTempVariant(
  content: string,
  options: { name?: string; extraFiles?: Record<string, { content: string; mode?: number }> } = {},
): Promise<{ agent: LoadedAgent; root: string; agentDir: string; agentFile: string }> {
  const name = options.name ?? "reddit";
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-native-canaries-")));
  const agentDir = path.join(root, name);
  await mkdir(agentDir, { recursive: true });
  const agentFile = path.join(agentDir, "index.md");
  await writeFile(agentFile, content);
  for (const [file, spec] of Object.entries(options.extraFiles ?? {})) {
    await writeFile(path.join(agentDir, file), spec.content, { mode: spec.mode ?? 0o600 });
  }
  const agent = loadAgentConfig({ env: envFor(name, agentFile) });
  assert.ok(agent, "temp fixture agent should load");
  return { agent, root, agentDir, agentFile };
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
      { role: "heading", name: "Canary fixture", level: 1 },
      { role: "button", name: "Open", ref: "e1" },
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

class CanaryMainDocumentLocator implements MainDocumentLocator {
  readonly page: CanaryPage;
  readonly selector: string;
  readonly index: number;

  constructor(page: CanaryPage, selector: string, index: number) {
    this.page = page;
    this.selector = selector;
    this.index = index;
  }

  #entries(): unknown[] {
    if (this.selector === MAIN_DOCUMENT_TEXT_SELECTOR) return this.page.mainTexts;
    if (this.selector === MAIN_DOCUMENT_LINK_SELECTOR) return this.page.mainLinks;
    return [];
  }

  async count(): Promise<number> {
    return this.#entries().length;
  }

  nth(index: number): MainDocumentLocator {
    return new CanaryMainDocumentLocator(this.page, this.selector, index);
  }

  async textContent(): Promise<string | null> {
    if (this.selector === MAIN_DOCUMENT_TEXT_SELECTOR) {
      return this.page.mainTexts[this.index] ?? null;
    }
    if (this.selector === MAIN_DOCUMENT_LINK_SELECTOR) {
      return this.page.mainLinks[this.index]?.text ?? null;
    }
    return null;
  }

  async getAttribute(name: string): Promise<string | null> {
    if (this.selector === MAIN_DOCUMENT_LINK_SELECTOR && name === "href") {
      return this.page.mainLinks[this.index]?.href ?? null;
    }
    return null;
  }
}

class CanaryPage {
  #url = "about:blank";
  closed = false;
  closeCalls = 0;
  gotoUrls: string[] = [];
  clickCount = 0;
  fillCount = 0;
  selectCount = 0;
  ariaCalls = 0;
  onCalls = 0;
  offCalls = 0;
  mainTexts: string[] = [];
  mainLinks: Array<{ href: string; text: string }> = [];
  readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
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

  mainFrame() {
    return this.frame;
  }

  readonly frame = {
    url: () => this.#url,
    isDetached: () => this.closed,
    parentFrame: (): null => null,
    locator: (selector: string) => {
      if (selector !== MAIN_DOCUMENT_TEXT_SELECTOR && selector !== MAIN_DOCUMENT_LINK_SELECTOR) {
        throw new Error("unexpected selector");
      }
      return new CanaryMainDocumentLocator(this, selector, -1);
    },
  };

  setUrl(url: string): void {
    this.#url = url;
    if (url === REDDIT_MAIN_URL) {
      this.mainTexts = [
        "Canary main document heading",
        `Long bounded canary paragraph ${"bounded text ".repeat(700)}`,
      ];
      this.mainLinks = [{ href: "/r/programming/comments/abc123/canary_post/", text: "Canary post one" }];
    }
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.closed = true;
  }

  async goto(url: string, _options?: unknown): Promise<void> {
    this.gotoUrls.push(url);
    this.setUrl(url);
    for (const listener of [...(this.listeners.get("framenavigated") ?? [])]) listener(this.frame);
  }

  on(event: string, listener: (...args: any[]) => void): this {
    this.onCalls += 1;
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
    return this;
  }

  off(event: string, listener: (...args: any[]) => void): this {
    this.offCalls += 1;
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  frames() {
    return [this.frame];
  }

  async ariaSnapshotJSON(): Promise<unknown> {
    this.ariaCalls += 1;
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

class CanaryContext {
  newPageCalls = 0;
  created: CanaryPage[] = [];
  routeCalls = 0;
  onCalls = 0;
  offCalls = 0;
  pagesCalls = 0;
  closeCalls = 0;
  newContextCalls = 0;

  async newPage(): Promise<CanaryPage> {
    this.newPageCalls += 1;
    const page = new CanaryPage(`page_${this.newPageCalls}`);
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

class CanaryBrowser {
  onCalls = 0;
  offCalls = 0;
  closeCalls = 0;
  newPageCalls = 0;
  contextsCalls = 0;
  readers: CanaryContext;
  listeners = new Map<string, Set<(...args: any[]) => void>>();

  constructor(context: CanaryContext) {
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

  contexts(): CanaryContext[] {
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
  const context = new CanaryContext();
  const browser = new CanaryBrowser(context);
  let state: "active" | "detached" = "active";
  const detachCalls: number[] = [];
  const connection = {
    opaqueSessionId: "conn_native_canary_fixture",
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

async function activateCandidate(agent: LoadedAgent) {
  const fake = fakeConnection();
  const { pi, tools, servers, handlers, emit } = fakePi();
  const qualifications: NativeRuntimeQualification[] = [];
  const blocked: string[] = [];
  const cleanupReports: NativeChildShutdownReport[] = [];
  const audits: unknown[] = [];
  let connectCalls = 0;
  const extension = createNativeRuntimeExtension({
    agent,
    binding: (qualification) => {
      qualifications.push(qualification);
      return bindingFor(qualification, () => {
        connectCalls += 1;
        return fake.connection;
      });
    },
    shutdownTimeoutMs: 500,
    detachTimeoutMs: 500,
    onCleanup: (report) => cleanupReports.push(report),
    onActivationBlocked: (reason) => blocked.push(reason),
    onAudit: (record) => audits.push(record),
  });
  await extension(pi);
  await emit("session_start", { reason: "startup" }, sessionCtx());
  return {
    fake,
    pi,
    tools,
    servers,
    handlers,
    emit,
    qualifications,
    blocked,
    cleanupReports,
    audits,
    get connectCalls() {
      return connectCalls;
    },
  };
}

async function emitShutdownTwice(activation: Awaited<ReturnType<typeof activateCandidate>>): Promise<void> {
  await activation.emit("session_shutdown", { reason: "quit" }, sessionCtx());
  await activation.emit("session_shutdown", { reason: "reload" }, sessionCtx());
}

function parseToolText(result: any): Record<string, any> {
  assert.ok(result && Array.isArray(result.content), "tool result should have content");
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text) as Record<string, any>;
}

test("candidate fixtures are sanitized isolated definitions without secrets, memory, private paths or MCP tools", async () => {
  for (const name of CANDIDATE_NAMES) {
    const raw = await readFile(candidateFile(name), "utf8");
    assert.equal(raw.includes("mcp__"), false, `${name}: no MCP tool names`);
    assert.equal(raw.includes("tokenFile"), false, `${name}: no token file config`);
    assert.equal(raw.includes("profileDirName"), false, `${name}: no profile selection`);
    assert.equal(raw.includes("chromeUserDataDir"), false, `${name}: no Chrome data dir`);
    assert.equal(raw.includes("command:"), false, `${name}: no executable command`);
    assert.equal(raw.includes("args:"), false, `${name}: no executable args`);
    assert.equal(raw.includes("agent_memory_"), false, `${name}: no memory tools`);
    assert.equal(raw.includes("/Users/"), false, `${name}: no private local path`);
    assert.equal(raw.includes("~/.pi"), false, `${name}: no installed config path`);
    assert.equal(raw.includes("memory: false"), true, `${name}: memory explicitly disabled`);

    const loaded = await loadCandidate(name);
    assert.ok(loaded.browser, `${name}: browser config present`);
    assert.equal(loaded.memory.enabled, false, `${name}: memory disabled`);
    assert.equal(loaded.browser.backend, "native", `${name}: explicit native backend`);
    assert.equal(loaded.browser.token, null, `${name}: legacy token never read`);
    assert.equal(loaded.browser.closeOnSettle, false, `${name}: no legacy close hook`);
    assert.equal(loaded.browser.controlDir, null, `${name}: no legacy control dir`);
    assert.equal(loaded.browser.chromeUserDataDir, null, `${name}: no legacy Chrome dir`);
    assert.equal(loaded.browser.resumeSession, false, `${name}: no MCP resume`);
    assert.equal(loaded.browser.profileDirName, null, `${name}: no MCP profile`);
    assert.deepEqual(loaded.warnings, [], `${name}: no parser warnings`);
    assert.ok(Array.isArray(loaded.toolAllowlist) && loaded.toolAllowlist.length > 0, `${name}: explicit tools`);
    assert.ok(loaded.toolAllowlist.every((tool) => /^browser_[a-z_]+$/.test(tool)), `${name}: native browser tools only`);
    const origins = loaded.browser.allowedOrigins;
    assert.equal(origins.includes("*"), false, `${name}: no allow-all origin`);
    assert.equal(origins.includes("https://*"), false, `${name}: no allow-all https origin`);
  }
});

test("manifest covers six real workflows and marks every candidate blocked with technical and human-only gates separated", async () => {
  const manifest = await readManifest();
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.qualification, "blocked");
  assert.equal(manifest.fullParity, false);
  assert.match(manifest.sharedFactoryApi, /createNativeRuntimeExtension/);

  const candidates = manifest.candidates;
  assert.ok(Array.isArray(candidates) && candidates.length >= 6);
  const agents = new Set(candidates.map((entry) => entry.agent));
  for (const agent of [
    "browser-vm",
    "reddit",
    "threads",
    "slack",
    "appstoreconnect",
    "engineering",
  ]) {
    assert.ok(agents.has(agent), `manifest covers ${agent}`);
  }

  const files = candidates.map((entry) => entry.file).sort();
  const onDisk = CANDIDATE_NAMES.map((name) => `${name}.md`).sort();
  assert.deepEqual(files, onDisk);

  const expectedStatus: Record<string, "runtime-compatible" | "blocked"> = {
    "browser-vm": "blocked",
    reddit: "runtime-compatible",
    "reddit-main-document": "runtime-compatible",
    threads: "runtime-compatible",
    slack: "blocked",
    appstoreconnect: "runtime-compatible",
    engineering: "blocked",
  };
  for (const entry of candidates) {
    assert.equal(entry.localStatus, expectedStatus[entry.candidate], `${entry.candidate}: local status`);
    assert.ok(entry.blockedFeatures.length > 0, `${entry.candidate}: blocked features recorded`);
    assert.ok(entry.humanOnlyGates.length > 0, `${entry.candidate}: human-only gates recorded`);
    assert.ok(
      entry.blockedFeatures.every((feature) => !/\bVNC\b|separate macOS-local-principal/i.test(feature)),
      `${entry.candidate}: technical gaps stay separate from human-only gates`,
    );
    assert.ok(
      entry.humanOnlyGates.every((gate) => /VNC|login|profile|principal|operator|workspace|account/i.test(gate)),
      `${entry.candidate}: human-only gates are actually human gates`,
    );
    const raw = await readFile(path.join(CANARY_DIR, entry.file), "utf8");
    assert.ok(raw.includes(`name: ${entry.candidate}`), `${entry.candidate}: fixture name matches manifest`);
  }
});

test("actual parser and resolver accept only the declared compatible candidates and fail closed on blocked ones", async () => {
  const manifest = await readManifest();
  for (const entry of manifest.candidates) {
    const loaded = await loadCandidate(entry.candidate as CandidateName);
    const resolution = await resolveNativeRuntimePolicy(loaded);
    if (entry.localStatus === "runtime-compatible") {
      assert.equal(resolution.ok, true, `${entry.candidate}: should resolve`);
      if (!resolution.ok) continue;
      assert.equal(resolution.policy.enforcementMode, "action-content");
      assert.equal(resolution.policy.mainDocumentOnly, entry.candidate === "reddit-main-document");
      assert.equal(loaded.browser?.nativeError, null);
      assert.ok(loaded.browser?.native, "native block parsed");
      assert.deepEqual([...resolution.capabilities], [...(loaded.browser.native?.capabilities ?? [])]);
      assert.ok(resolution.toolNames.length > 0);
      assert.ok(loaded.toolAllowlist?.includes("*") === false);
    } else {
      assert.equal(resolution.ok, false, `${entry.candidate}: should be blocked`);
      if (resolution.ok) continue;
      assert.equal(resolution.code, "invalid_configuration");
      assert.match(resolution.message, /allowedOrigins/i);
      assert.equal(loaded.browser?.native, null);
      assert.match(loaded.browser?.nativeError ?? "", /allowedOrigins/i);
      assert.equal(resolution.message.includes("https://"), false, `${entry.candidate}: no invented origin`);
    }
  }

  const reddit = await loadCandidate("reddit");
  const redditResolution = await resolveNativeRuntimePolicy(reddit);
  assert.equal(redditResolution.ok, true);
  if (redditResolution.ok) {
    assert.deepEqual([...redditResolution.policy.allowedOrigins], ["https://*.reddit.com"]);
    assert.deepEqual([...redditResolution.policy.capabilities], ["navigate", "snapshot", "click", "type"]);
    assert.deepEqual([...redditResolution.toolNames], [
      "browser_open",
      "browser_snapshot",
      "browser_click",
      "browser_type",
    ]);
  }

  const threads = await loadCandidate("threads");
  const threadsResolution = await resolveNativeRuntimePolicy(threads);
  assert.equal(threadsResolution.ok, true);
  if (threadsResolution.ok) {
    assert.deepEqual([...threadsResolution.policy.allowedOrigins], [
      "https://*.threads.com",
      "https://*.threads.net",
    ]);
    for (const origin of threadsResolution.policy.allowedOrigins) {
      assert.equal(/instagram|cdninstagram|fbcdn/.test(origin), false, "CDN/Instagram asset origins not broadened into native policy");
    }
  }

  const appStore = await loadCandidate("appstoreconnect");
  const appStoreResolution = await resolveNativeRuntimePolicy(appStore);
  assert.equal(appStoreResolution.ok, true);
  if (appStoreResolution.ok) {
    assert.deepEqual([...appStoreResolution.policy.allowedOrigins], [
      "https://appstoreconnect.apple.com",
      "https://developer.apple.com",
      "https://idmsa.apple.com",
      "https://appleid.apple.com",
      "https://apps.apple.com",
    ]);
    assert.deepEqual([...appStoreResolution.toolNames], [
      "browser_open",
      "browser_snapshot",
      "browser_click",
      "browser_type",
      "browser_select",
      "browser_screenshot",
    ]);
    assert.deepEqual([...appStoreResolution.policy.blockedOrigins], []);
  }

  const mainDoc = await loadCandidate("reddit-main-document");
  const mainDocResolution = await resolveNativeRuntimePolicy(mainDoc);
  assert.equal(mainDocResolution.ok, true);
  if (mainDocResolution.ok) {
    assert.equal(mainDocResolution.policy.mainDocumentOnly, true);
    assert.deepEqual([...mainDocResolution.policy.capabilities], ["read_main_document"]);
    assert.deepEqual([...mainDocResolution.policy.allowedOrigins], ["https://www.reddit.com"]);
    assert.deepEqual([...mainDocResolution.policy.allowedMainDocumentUrls], [REDDIT_MAIN_URL]);
    assert.deepEqual([...mainDocResolution.policy.allowedSchemes], ["https"]);
    assert.equal(mainDocResolution.policy.maxOutputBytes, 16_384);
    assert.deepEqual([...mainDocResolution.toolNames], ["browser_read_main_document"]);
  }

  assert.equal((await loadCandidate("slack")).toolAllowlist?.includes("browser_press"), false);
  assert.equal((await loadCandidate("engineering")).browser?.allowedOrigins.length, 0);
  assert.equal((await loadCandidate("browser-vm")).browser?.allowedOrigins.length, 0);
});

test("reddit candidate activates shared runtime with fake connection and fails closed on denied origins", async () => {
  const loaded = await loadCandidate("reddit");
  const activation = await activateCandidate(loaded);
  {
    assert.equal(activation.blocked.length, 0, activation.blocked.join(" | "));
    assert.equal(activation.qualifications.length, 1);
    assert.equal(activation.qualifications[0]?.agentName, "reddit");
    assert.equal(activation.qualifications[0]?.sessionId, SESSION_ID);
    assert.equal(activation.connectCalls, 1);
    assert.equal(activation.servers.size, 0, "no MCP server");
    assert.equal(activation.handlers.get("agent_settled")?.length ?? 0, 0, "no legacy settle hook");
    assert.deepEqual([...activation.tools.keys()].sort(), [
      "browser_click",
      "browser_open",
      "browser_snapshot",
      "browser_type",
    ]);
    const fake = activation.fake;
    assert.equal(fake.context.newPageCalls, 1);
    assert.equal(fake.context.routeCalls, 0);
    assert.equal(fake.context.onCalls, 0);
    assert.equal(fake.context.offCalls, 0);
    assert.equal(fake.context.pagesCalls, 0);
    assert.equal(fake.context.closeCalls, 0);
    assert.equal(fake.browser.closeCalls, 0);
    const page = fake.context.created[0];
    assert.ok(page);

    const open = activation.tools.get("browser_open");
    const allowed = await open.execute("call-open", { url: REDDIT_MAIN_URL });
    assert.equal(allowed.isError, undefined);
    assert.equal(parseToolText(allowed).status, "ok");
    assert.deepEqual(page.gotoUrls, [REDDIT_MAIN_URL]);

    for (const deniedUrl of ["https://evil.invalid/", "https://www.reddit.com.evil.invalid/"]) {
      const denied = await open.execute("call-denied", { url: deniedUrl });
      assert.equal(denied.isError, true);
      assert.equal(parseToolText(denied).error.code, "policy_denied");
    }
    assert.equal(page.gotoUrls.length, 1, "denied origins never dispatch navigation");

    const snapshot = activation.tools.get("browser_snapshot");
    const snapshotResult = await snapshot.execute("call-snapshot", {});
    assert.equal(snapshotResult.isError, undefined);
    const refs = [...snapshotResult.content[0].text.matchAll(/\[ref=(r\d+)\]/g)].map((match) => match[1]);
    assert.ok(refs.length >= 2, snapshotResult.content[0].text);
    const clickResult = await activation.tools.get("browser_click").execute("call-click", { ref: refs[0] });
    assert.equal(clickResult.isError, undefined);
    assert.equal(page.clickCount, 1);
    const freshSnapshot = await snapshot.execute("call-snapshot-2", {});
    assert.equal(freshSnapshot.isError, undefined);
    const freshRefs = [...freshSnapshot.content[0].text.matchAll(/\[ref=(r\d+)\]/g)].map((match) => match[1]);
    assert.ok(freshRefs.length >= 1, freshSnapshot.content[0].text);
    const typeResult = await activation.tools.get("browser_type").execute("call-type", {
      ref: freshRefs[0],
      text: "canary search",
    });
    assert.equal(typeResult.isError, undefined, JSON.stringify(typeResult));
    assert.equal(page.fillCount, 1);

    await emitShutdownTwice(activation);
    assert.equal(page.closeCalls, 1);
    assert.equal(page.closed, true);
    assert.equal(fake.detachCalls.length, 1);
    assert.equal(fake.state, "detached");
    assert.equal(fake.browser.closeCalls, 0);
    assert.equal(fake.context.closeCalls, 0);
    assert.equal(activation.cleanupReports.length, 1);
    assert.equal(activation.cleanupReports[0]?.cleanup?.closed, 1);
    assert.equal(activation.cleanupReports[0]?.cleanup?.unconfirmed, false);
    assert.equal(activation.cleanupReports[0]?.detachCompleted, true);
    assert.equal(activation.cleanupReports[0]?.disposed, true);
  }
});

test("threads and appstoreconnect candidates expose only mapped tools and deny outside origins", async () => {
  const threads = await activateCandidate(await loadCandidate("threads"));
  {
    assert.equal(threads.blocked.length, 0, threads.blocked.join(" | "));
    assert.deepEqual([...threads.tools.keys()].sort(), [
      "browser_click",
      "browser_open",
      "browser_snapshot",
      "browser_type",
    ]);
    const page = threads.fake.context.created[0];
    assert.ok(page);
    const open = threads.tools.get("browser_open");
    for (const deniedUrl of [
      "https://www.instagram.com/",
      "https://scontent.cdninstagram.com/asset",
      "https://video.xx.fbcdn.net/asset",
    ]) {
      const denied = await open.execute("call-denied", { url: deniedUrl });
      assert.equal(denied.isError, true);
      assert.equal(parseToolText(denied).error.code, "policy_denied");
    }
    assert.equal(page.gotoUrls.length, 0);
    const allowed = await open.execute("call-open", { url: "https://www.threads.com/@example" });
    assert.equal(allowed.isError, undefined);
    assert.deepEqual(page.gotoUrls, ["https://www.threads.com/@example"]);
    await emitShutdownTwice(threads);
    assert.equal(page.closeCalls, 1);
    assert.equal(threads.fake.state, "detached");
  }

  const appStore = await activateCandidate(await loadCandidate("appstoreconnect"));
  {
    assert.equal(appStore.blocked.length, 0, appStore.blocked.join(" | "));
    assert.deepEqual([...appStore.tools.keys()].sort(), [
      "browser_click",
      "browser_open",
      "browser_screenshot",
      "browser_select",
      "browser_snapshot",
      "browser_type",
    ]);
    assert.equal(appStore.tools.has("browser_read_main_document"), false);
    assert.equal(appStore.tools.has("browser_press"), false);
    assert.equal(appStore.tools.has("browser_back"), false);
    const page = appStore.fake.context.created[0];
    assert.ok(page);
    const open = appStore.tools.get("browser_open");
    const denied = await open.execute("call-denied", { url: "https://evil.invalid/" });
    assert.equal(denied.isError, true);
    assert.equal(parseToolText(denied).error.code, "policy_denied");
    assert.equal(page.gotoUrls.length, 0);
    const allowed = await open.execute("call-open", { url: "https://appstoreconnect.apple.com/apps" });
    assert.equal(allowed.isError, undefined);
    assert.deepEqual(page.gotoUrls, ["https://appstoreconnect.apple.com/apps"]);
    await emitShutdownTwice(appStore);
    assert.equal(page.closeCalls, 1);
    assert.equal(appStore.fake.state, "detached");
  }
});

test("blocked candidates fail closed through shared runtime before any connection or tool", async () => {
  for (const name of ["browser-vm", "slack", "engineering"] as const) {
    const loaded = await loadCandidate(name);
    const resolution = await resolveNativeRuntimePolicy(loaded);
    assert.equal(resolution.ok, false, `${name}: policy blocked`);
    if (!resolution.ok) {
      assert.equal(resolution.code, "invalid_configuration");
      assert.match(resolution.message, /allowedOrigins/i);
    }

    const fake = fakeConnection();
    const { pi, tools, servers, handlers, emit } = fakePi();
    const blocked: string[] = [];
    const qualifications: NativeRuntimeQualification[] = [];
    let connectCalls = 0;
    const extension = createNativeRuntimeExtension({
      agent: loaded,
      binding: (qualification) => {
        qualifications.push(qualification);
        return bindingFor(qualification, () => {
          connectCalls += 1;
          return fake.connection;
        });
      },
      onActivationBlocked: (reason) => blocked.push(reason),
    });
    await extension(pi);
    await emit("session_start", { reason: "startup" }, sessionCtx());
    assert.equal(qualifications.length, 0, `${name}: binding not qualified`);
    assert.equal(connectCalls, 0, `${name}: no connection attempt`);
    assert.equal(tools.size, 0, `${name}: no tools registered`);
    assert.equal(servers.size, 0, `${name}: no MCP fallback`);
    assert.equal(handlers.get("session_shutdown")?.length ?? 0, 0, `${name}: no registered lifecycle`);
    assert.equal(fake.context.newPageCalls, 0, `${name}: no browser page`);
    assert.ok(blocked.length >= 1, `${name}: blocked reason reported`);
    assert.ok(blocked.some((reason) => /allowedOrigins|invalid|blocked/i.test(reason)), `${name}: ${blocked.join(" | ")}`);
    assert.equal(blocked.some((reason) => reason.includes("https://")), false, `${name}: no invented origin`);
  }
});

test("reddit-main-document candidate reads only the exact approved URL with bounded output and clean teardown", async () => {
  const loaded = await loadCandidate("reddit-main-document");
  const activation = await activateCandidate(loaded);
  {
    assert.equal(activation.blocked.length, 0, activation.blocked.join(" | "));
    assert.equal(activation.qualifications[0]?.agentName, "reddit-main-document");
    assert.equal(activation.qualifications[0]?.sessionId, SESSION_ID);
    assert.equal(activation.connectCalls, 1);
    assert.equal(activation.servers.size, 0);
    assert.equal(activation.handlers.get("agent_settled")?.length ?? 0, 0);
    assert.deepEqual([...activation.tools.keys()], ["browser_read_main_document"]);
    const page = activation.fake.context.created[0];
    assert.ok(page);
    assert.equal(page.ariaCalls, 0, "main-document mode never requests AI snapshots");

    const read = activation.tools.get("browser_read_main_document");
    const result = await read.execute("call-read", { url: REDDIT_MAIN_URL });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const payload = parseToolText(result);
    assert.equal(payload.status, "ok");
    assert.equal(payload.scope, "main-document-only");
    assert.equal(payload.source, REDDIT_MAIN_URL);
    assert.match(payload.text, /Canary main document heading/);
    assert.deepEqual(payload.links, [{ text: "Canary post one", url: REDDIT_POST_URL }]);
    assert.equal(payload.truncated, true, "long fixture text is truncated");
    assert.ok(Buffer.byteLength(result.content[0].text, "utf8") <= 16_384);
    assert.equal(result.details?.scope, "main-document-only");
    assert.equal(result.details?.truncated, payload.truncated);
    assert.equal(page.gotoUrls.length, 1);
    assert.equal(page.gotoUrls[0], REDDIT_MAIN_URL);
    assert.equal(page.clickCount, 0);
    assert.equal(page.fillCount, 0);
    assert.equal(page.selectCount, 0);

    for (const deniedUrl of [
      "https://www.reddit.com/r/other/",
      "https://www.reddit.com/r/programming/?sort=top",
      "https://www.reddit.com/r/programming/#top",
      "https://evil.invalid/",
    ]) {
      const denied = await read.execute("call-denied", { url: deniedUrl });
      assert.equal(denied.isError, true, deniedUrl);
      assert.equal(parseToolText(denied).error.code, "policy_denied");
    }
    assert.equal(page.gotoUrls.length, 1, "denied or non-exact URLs never dispatch navigation");

    const reread = await read.execute("call-reread", {});
    assert.equal(reread.isError, undefined, JSON.stringify(reread));
    assert.equal(parseToolText(reread).source, REDDIT_MAIN_URL);
    assert.equal(page.gotoUrls.length, 1, "reread stays on approved current URL");

    await emitShutdownTwice(activation);
    assert.equal(page.closeCalls, 1);
    assert.equal(activation.fake.detachCalls.length, 1);
    assert.equal(activation.fake.state, "detached");
    assert.equal(activation.cleanupReports.length, 1);
    assert.equal(activation.cleanupReports[0]?.cleanup?.closed, 1);
    assert.equal(activation.cleanupReports[0]?.cleanup?.unconfirmed, false);
    assert.equal(activation.cleanupReports[0]?.detachCompleted, true);
    assert.equal(activation.cleanupReports[0]?.disposed, true);
  }
});

test("negative candidate variants fail closed without connection, tools or legacy fallback; secrets stay redacted", async () => {
  const redditContent = await readFile(candidateFile("reddit"), "utf8");
  const mainDocContent = await readFile(candidateFile("reddit-main-document"), "utf8");

  const variants: Array<{
    label: string;
    content: string;
    expectedCode: RegExp;
    extraFiles?: Record<string, { content: string; mode?: number }>;
  }> = [
    {
      label: "MCP-only allowlist cannot grant native capability",
      content: replaceOnce(
        redditContent,
        "  - browser_open\n  - browser_snapshot\n  - browser_click\n  - browser_type",
        "  - mcp__browser__browser_navigate\n  - mcp__browser__browser_snapshot\n  - mcp__browser__browser_click\n  - mcp__browser__browser_type",
      ),
      expectedCode: /tools allowlist|capability|unsupported/i,
    },
    {
      label: "implicit pre-request mode omitted",
      content: replaceOnce(redditContent, "    enforcementMode: action-content\n", ""),
      expectedCode: /enforcementMode|action-content|invalid/i,
    },
    {
      label: "capability not backed by allowlisted tool",
      content: replaceOnce(redditContent, "      - type\n", "      - type\n      - screenshot\n"),
      expectedCode: /tools allowlist|capability|unsupported/i,
    },
    {
      label: "forbidden browser connection/secret fields are rejected and redacted",
      content: replaceOnce(
        redditContent,
        "  backend: native\n",
        `  backend: native\n  sshCommand: /bin/evil-ssh\n  target: user@evil\n  token: ${SECRET_SENTINEL}\n`,
      ),
      expectedCode: /connection, executable, or secret fields|invalid/i,
    },
    {
      label: "legacy token/profile fields are ignored on native and token file is never read",
      content: replaceOnce(
        redditContent,
        "  backend: native\n",
        "  backend: native\n  tokenFile: ./token.txt\n  profileDirName: \"Default\"\n  closeOnSettle: true\n  resumeSession: true\n  chromeUserDataDir: /tmp/legacy-profile\n",
      ),
      expectedCode: /native browser backend is blocked/i,
      extraFiles: { "token.txt": { content: SECRET_SENTINEL, mode: 0o644 } },
    },
    {
      label: "main-document URL with query string rejected",
      content: replaceOnce(
        mainDocContent,
        '      - "https://www.reddit.com/r/programming/"',
        '      - "https://www.reddit.com/r/programming/?sort=top"',
      ),
      expectedCode: /query strings or fragments|invalid/i,
    },
    {
      label: "main-document capability mixed with navigate rejected",
      content: replaceOnce(
        replaceOnce(
          mainDocContent,
          "  - browser_read_main_document",
          "  - browser_read_main_document\n  - browser_open",
        ),
        "      - read_main_document\n",
        "      - read_main_document\n      - navigate\n",
      ),
      expectedCode: /main-document-only|does not allow other capabilities|unsupported/i,
    },
  ];

  for (const variant of variants) {
    const fixture = await loadTempVariant(
      variant.content,
      variant.label.includes("legacy token") ? { extraFiles: variant.extraFiles } : {},
    );
    try {
      const loaded = fixture.agent;
      const resolution = await resolveNativeRuntimePolicy(loaded);
      if (variant.label.includes("legacy token")) {
        assert.equal(loaded.browser?.token, null);
        assert.equal(loaded.browser?.chromeUserDataDir, null);
        assert.equal(loaded.browser?.closeOnSettle, false);
        assert.equal(loaded.browser?.resumeSession, false);
        assert.equal(loaded.browser?.controlDir, null);
        assert.equal(resolution.ok, true);
        if (!resolution.ok) continue;
        const activation = await activateCandidate(loaded);
        const page = activation.fake.context.created[0];
        const openResult = await activation.tools.get("browser_open").execute("call-open", { url: REDDIT_MAIN_URL });
        assert.equal(openResult.isError, undefined);
        const snapshotResult = await activation.tools.get("browser_snapshot").execute("call-snapshot", {});
        const clickMatch = /\[ref=(r\d+)\]/.exec(snapshotResult.content[0].text);
        const clickResult = clickMatch
          ? await activation.tools.get("browser_click").execute("call-click", { ref: clickMatch[1] })
          : null;
        await emitShutdownTwice(activation);
        const serialized = JSON.stringify({
          browser: loaded.browser,
          resolution,
          tools: [...activation.tools.keys()],
          openResult,
          snapshotResult,
          clickResult,
          blocked: activation.blocked,
          cleanup: activation.cleanupReports,
        });
        assert.equal(serialized.includes(SECRET_SENTINEL), false, `${variant.label}: sentinel never appears`);
        assert.equal(page?.closeCalls, 1);
        assert.equal(activation.fake.state, "detached");
        continue;
      }

      assert.equal(resolution.ok, false, `${variant.label}: should fail closed`);
      if (resolution.ok) continue;
      assert.match(`${loaded.browser?.error ?? ""} ${loaded.browser?.nativeError ?? ""} ${resolution.message}`, variant.expectedCode, variant.label);
      assert.equal(JSON.stringify(loaded.browser).includes(SECRET_SENTINEL), false, `${variant.label}: redacted`);
      assert.equal(JSON.stringify(resolution).includes(SECRET_SENTINEL), false, `${variant.label}: redacted`);

      const fake = fakeConnection();
      const { pi, tools, servers, handlers, emit } = fakePi();
      const blocked: string[] = [];
      let connectCalls = 0;
      const extension = createNativeRuntimeExtension({
        agent: loaded,
        binding: (qualification) =>
          bindingFor(qualification, () => {
            connectCalls += 1;
            return fake.connection;
          }),
        onActivationBlocked: (reason) => blocked.push(reason),
      });
      await extension(pi);
      await emit("session_start", { reason: "startup" }, sessionCtx());
      assert.equal(connectCalls, 0, `${variant.label}: no connect`);
      assert.equal(tools.size, 0, `${variant.label}: no tools`);
      assert.equal(servers.size, 0, `${variant.label}: no MCP fallback`);
      assert.equal(fake.context.newPageCalls, 0, `${variant.label}: no page`);
      assert.ok(blocked.length >= 1, `${variant.label}: blocked reported`);
      assert.equal(JSON.stringify(blocked).includes(SECRET_SENTINEL), false, `${variant.label}: redacted`);
      assert.equal(handlers.get("session_shutdown")?.length ?? 0, 0, `${variant.label}: no lifecycle`);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test("candidate binding must match exact agent/session before any connect or tool and never falls back", async () => {
  const loaded = await loadCandidate("reddit");
  for (const scenario of ["missing", "wrong-agent", "wrong-session"] as const) {
    const fake = fakeConnection();
    const { pi, tools, servers, handlers, emit } = fakePi();
    const blocked: string[] = [];
    let connectCalls = 0;
    const extension = createNativeRuntimeExtension({
      agent: loaded,
      binding:
        scenario === "missing"
          ? null
          : (qualification) => ({
              agentName: scenario === "wrong-agent" ? "threads" : qualification.agentName,
              sessionId: scenario === "wrong-session" ? "other-session" : qualification.sessionId,
              connect: () => {
                connectCalls += 1;
                return fake.connection;
              },
            }),
      onActivationBlocked: (reason) => blocked.push(reason),
    });
    await extension(pi);
    await emit("session_start", { reason: "startup" }, sessionCtx());
    assert.equal(connectCalls, 0, `${scenario}: no connect`);
    assert.equal(tools.size, 0, `${scenario}: no tools`);
    assert.equal(servers.size, 0, `${scenario}: no MCP fallback`);
    assert.equal(fake.context.newPageCalls, 0, `${scenario}: no page`);
    assert.ok(blocked.length >= 1, `${scenario}: blocked reported`);
    assert.ok(blocked.some((reason) => /binding|qualified|blocked/i.test(reason)), `${scenario}: ${blocked.join(" | ")}`);
    assert.ok((handlers.get("session_shutdown")?.length ?? 0) <= 1);
  }
});
