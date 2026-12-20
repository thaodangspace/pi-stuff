import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { LoadedAgent } from "../src/config.ts";
import {
  normalizeNativePolicy,
  type ActionContentEnforcementSupport,
  type EnforcementSupport,
  type NativeErrorCode,
  type NativePolicyInput,
  type NormalizedNativePolicy,
} from "../src/native/policy.ts";
import type { NativePageHandle } from "../src/native/ownership.ts";
import {
  NATIVE_SESSION_DEFAULTS,
  NativeSessionEngine,
  NativeSessionError,
  type DriverFaultKind,
  type DriverOperationResult,
  type NativeSession,
  type PageGuardHandle,
  type PopupAdmission,
  type PopupEvent,
  type PopupListener,
  type PreRequestGuard,
  type SessionDriver,
} from "../src/native/session.ts";
import type {
  SnapshotAriaOptions,
  SnapshotLocator,
  SnapshotPage,
  SnapshotResult,
} from "../src/native/snapshot.ts";
import {
  NATIVE_TOOL_NAMES,
  registerNativeTools,
  type NativeToolDetails,
} from "../src/native/tools.ts";
import { registerMemoryTools } from "../src/tools.ts";

async function scratch(): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), "pi-browser-tools-")));
}

function agentFor(dir: string): LoadedAgent {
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
    browser: null,
    warnings: [],
  };
}

type RegisteredTool = {
  name: string;
  execute: (...args: any[]) => Promise<any>;
};

function fakePi(): { pi: ExtensionAPI; tools: Map<string, RegisteredTool> } {
  const tools = new Map<string, RegisteredTool>();
  const pi = {
    registerTool(definition: RegisteredTool) {
      tools.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

async function call(tools: Map<string, RegisteredTool>, name: string, params: unknown) {
  const tool = tools.get(name);
  assert.ok(tool, `${name} was registered`);
  return tool.execute("call-id", params, undefined, undefined, {});
}

test("registers and executes the memory tool set", async () => {
  const root = await scratch();
  try {
    const agent = agentFor(root);
    const { pi, tools } = fakePi();
    registerMemoryTools(pi, agent);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );

    const written = await call(tools, "agent_memory_write", {
      file: "accounts.md",
      content: "- primary account is logged in",
    });
    assert.equal(written.isError, undefined);
    assert.match(written.content[0].text, /Appended to accounts\.md/);

    const read = await call(tools, "agent_memory_read", { file: "accounts.md" });
    assert.match(read.content[0].text, /primary account is logged in/);

    const list = await call(tools, "agent_memory_list", {});
    assert.match(list.content[0].text, /accounts\.md/);

    const search = await call(tools, "agent_memory_search", { query: "primary" });
    assert.match(search.content[0].text, /accounts\.md:\d+:/);

    const bad = await call(tools, "agent_memory_write", { file: "index.md", content: "# index" });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /mode: replace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory tools are not registered when memory is disabled", () => {
  const { pi, tools } = fakePi();
  const agent = { ...agentFor("/tmp/unused"), memory: { ...agentFor("/tmp/unused").memory, enabled: false } };
  registerMemoryTools(pi, agent);
  assert.equal(tools.size, 0);
});

interface ToolRawNode {
  role?: string;
  name?: string;
  text?: string;
  ref?: string;
  children?: ToolRawNode[];
  checked?: boolean;
  disabled?: boolean;
  level?: number;
  url?: string;
}

function fixtureTree(): ToolRawNode[] {
  return [
    {
      role: "main",
      children: [
        { role: "heading", name: "Fixture page", level: 1 },
        { role: "button", name: "Duplicate", ref: "e1" },
        { role: "button", name: "Duplicate", ref: "e2" },
        { role: "textbox", name: "Email", ref: "e3" },
        { role: "combobox", name: "Country", ref: "e4" },
        {
          role: "iframe",
          name: "Frame panel",
          children: [{ role: "button", name: "Frame action", ref: "f1e5" }],
        },
        { role: "link", name: "Home", ref: "e6", url: "https://fixture.invalid/home" },
      ],
    },
  ];
}

function longTree(): ToolRawNode[] {
  return [
    {
      role: "main",
      children: Array.from({ length: 16 }, (_, index) => ({
        role: "link",
        name: `Row ${String(index).padStart(2, "0")} content`,
        ref: `e${100 + index}`,
        url: `https://fixture.invalid/row/${index}`,
      })),
    },
  ];
}

function collectToolRawNodes(root: ToolRawNode | ToolRawNode[], map: Map<string, ToolRawNode>): void {
  if (Array.isArray(root)) {
    for (const item of root) collectToolRawNodes(item, map);
    return;
  }
  if (typeof root.ref === "string" && !map.has(root.ref)) map.set(root.ref, root);
  if (root.children) collectToolRawNodes(root.children, map);
}

class FakeToolLocator implements SnapshotLocator {
  readonly page: FakeToolPage;
  readonly rawRef: string;

  constructor(page: FakeToolPage, rawRef: string) {
    this.page = page;
    this.rawRef = rawRef;
  }

  async ariaSnapshotJSON(options?: SnapshotAriaOptions): Promise<unknown> {
    this.page.locatorSnapshotCalls += 1;
    if (options?.mode !== "ai") throw new Error("SECRET_MODE");
    if (this.page.failSnapshot !== null) throw new Error(this.page.failSnapshot);
    const node = this.page.rawNodes.get(this.rawRef);
    if (!node) throw new Error("SECRET_MISSING_SUBTREE");
    return structuredClone(node);
  }

  async count(): Promise<number> {
    this.page.countCalls += 1;
    if (this.page.closed) return 0;
    const configured = this.page.locatorCounts.get(this.rawRef);
    if (configured !== undefined) return configured;
    return this.page.rawNodes.has(this.rawRef) ? 1 : 0;
  }

  async click(options: { timeout: number; signal: AbortSignal }): Promise<void> {
    this.page.clicks.push({ rawRef: this.rawRef, options });
    if (this.page.clickThrows) throw new Error("SECRET_CLICK_FAILURE");
  }

  async fill(value: string, options: { timeout: number; signal: AbortSignal }): Promise<void> {
    this.page.fills.push({ rawRef: this.rawRef, value, options });
    if (this.page.fillThrows) throw new Error("SECRET_FILL_FAILURE");
  }

  async selectOption(values: string[], options: { timeout: number; signal: AbortSignal }): Promise<unknown> {
    this.page.selects.push({ rawRef: this.rawRef, values: [...values], options });
    return [...values];
  }

  async press(key: string, options: { timeout: number; signal: AbortSignal }): Promise<void> {
    this.page.locatorPresses.push({ rawRef: this.rawRef, key, options });
    if (this.page.pressThrows) throw Object.assign(new Error("SECRET_PRESS_TIMEOUT"), {
      name: "TimeoutError",
    });
  }

  async waitFor(options: {
    state: "attached" | "detached" | "visible" | "hidden";
    timeout: number;
    signal: AbortSignal;
  }): Promise<void> {
    this.page.waits.push({ rawRef: this.rawRef, ...options });
    if (this.page.waitTimeout) {
      throw Object.assign(new Error("SECRET_WAIT_TIMEOUT"), { name: "TimeoutError" });
    }
  }

  async scrollIntoViewIfNeeded(options: {
    timeout: number;
    signal: AbortSignal;
  }): Promise<void> {
    this.page.scrollsInView.push({ rawRef: this.rawRef, options });
    if (this.page.scrollTimeout) {
      throw Object.assign(new Error("SECRET_SCROLL_TIMEOUT"), { name: "TimeoutError" });
    }
  }

  async screenshot(options: {
    type?: "png" | "jpeg" | "webp";
    timeout: number;
    signal: AbortSignal;
  }): Promise<Buffer> {
    this.page.locatorScreenshots.push({ rawRef: this.rawRef, options });
    this.page.screenshotHook?.(this.page);
    if (this.page.screenshotThrows) throw new Error("SECRET_SCREENSHOT_FAILURE");
    return Buffer.from(this.page.screenshotData);
  }
}

class FakeToolPage implements NativePageHandle, SnapshotPage<FakeToolLocator> {
  readonly identity: string;
  tree: ToolRawNode[] = fixtureTree();
  rawNodes = new Map<string, ToolRawNode>();
  readonly locatorCounts = new Map<string, number>();
  readonly framesList: unknown[] = [];
  #url: string;
  closed = false;
  closeCalls = 0;
  closeMode: "ok" | "throw" | "ignore" = "ok";
  snapshotCalls = 0;
  locatorSnapshotCalls = 0;
  getByRefCalls = 0;
  countCalls = 0;
  snapshotOptions: SnapshotAriaOptions[] = [];
  clicks: Array<{ rawRef: string; options: { timeout: number; signal: AbortSignal } }> = [];
  fills: Array<{ rawRef: string; value: string; options: { timeout: number; signal: AbortSignal } }> = [];
  selects: Array<{ rawRef: string; values: string[]; options: { timeout: number; signal: AbortSignal } }> = [];
  locatorPresses: Array<{ rawRef: string; key: string; options: { timeout: number; signal: AbortSignal } }> = [];
  waits: Array<{
    rawRef: string;
    state: "attached" | "detached" | "visible" | "hidden";
    timeout: number;
    signal: AbortSignal;
  }> = [];
  locatorScreenshots: Array<{ rawRef: string; options: Record<string, unknown> }> = [];
  pageScreenshots: Array<Record<string, unknown>> = [];
  pageKeys: string[] = [];
  wheels: Array<{ deltaX: number; deltaY: number }> = [];
  scrollsInView: Array<{ rawRef: string; options: { timeout: number; signal: AbortSignal } }> = [];
  screenshotData: Uint8Array = Buffer.from("PNGDATA");
  failSnapshot: string | null = null;
  clickThrows = false;
  fillThrows = false;
  pressThrows = false;
  waitTimeout = false;
  scrollTimeout = false;
  screenshotThrows = false;
  screenshotHook?: (page: FakeToolPage) => void;
  urlThrows = false;
  framesThrows = false;
  guard?: PreRequestGuard;
  popupListener?: PopupListener;
  readonly keyboard = {
    press: async (key: string): Promise<void> => {
      this.pageKeys.push(key);
    },
  };
  readonly mouse = {
    wheel: async (deltaX: number, deltaY: number): Promise<void> => {
      this.wheels.push({ deltaX, deltaY });
    },
  };

  constructor(identity: string, url = "about:blank") {
    this.identity = identity;
    this.#url = url;
    this.setTree(this.tree);
  }

  setTree(tree: ToolRawNode[]): void {
    this.tree = tree;
    this.rawNodes = new Map<string, ToolRawNode>();
    collectToolRawNodes(tree, this.rawNodes);
  }

  setUrl(url: string): void {
    this.#url = url;
  }

  setFrames(frames: unknown[]): void {
    this.framesList.length = 0;
    this.framesList.push(...frames);
  }

  url(): string {
    if (this.urlThrows) throw new Error("SECRET_URL_FAILURE");
    return this.#url;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(_options?: { runBeforeUnload?: boolean }): Promise<void> {
    this.closeCalls += 1;
    if (this.closeMode === "throw") throw new Error("SECRET_CLOSE_FAILURE");
    if (this.closeMode === "ignore") return;
    this.closed = true;
  }

  async ariaSnapshotJSON(options?: SnapshotAriaOptions): Promise<unknown> {
    this.snapshotCalls += 1;
    if (options) this.snapshotOptions.push(options);
    if (options?.mode !== "ai") throw new Error("SECRET_MODE");
    if (this.failSnapshot !== null) throw new Error(this.failSnapshot);
    return structuredClone(this.tree);
  }

  getByRef(ref: string): FakeToolLocator {
    this.getByRefCalls += 1;
    return new FakeToolLocator(this, ref);
  }

  async screenshot(options: Record<string, unknown>): Promise<Buffer> {
    this.pageScreenshots.push(options);
    this.screenshotHook?.(this);
    if (this.screenshotThrows) throw new Error("SECRET_SCREENSHOT_FAILURE");
    return Buffer.from(this.screenshotData);
  }

  frames(): unknown[] {
    if (this.framesThrows) throw new Error("SECRET_FRAMES_FAILURE");
    return this.framesList;
  }
}

const ALL_TOOL_ENFORCEMENT: EnforcementSupport = Object.freeze({
  preRequestNavigation: true,
  preRequestRedirects: true,
  preRequestFrames: true,
  preRequestPopupInitial: true,
  historyDestinationCheck: true,
  popupOpenerVerification: true,
});

class FakeToolDriver implements SessionDriver {
  enforcement: Partial<EnforcementSupport> = ALL_TOOL_ENFORCEMENT;
  readonly pages: FakeToolPage[] = [];
  readonly identities = new Map<NativePageHandle, string>();
  readonly serverCounts = new Map<string, number>();
  navigateCalls = 0;
  snapshotSourceThrows = false;
  #idCounter = 0;
  readonly #faultListeners = new Set<(fault: DriverFaultKind) => void>();

  nextIdentity(): string {
    this.#idCounter += 1;
    return `identity_${this.#idCounter}`;
  }

  async createFreshPage(): Promise<{ page: NativePageHandle; identity: string }> {
    const identity = this.nextIdentity();
    const page = new FakeToolPage(identity);
    this.identities.set(page, identity);
    this.pages.push(page);
    return { page, identity };
  }

  verifyPage(page: NativePageHandle, identity: string): boolean {
    return this.identities.get(page) === identity;
  }

  revokeIdentity(page: FakeToolPage): void {
    this.identities.delete(page);
  }

  restoreIdentity(page: FakeToolPage): void {
    this.identities.set(page, page.identity);
  }

  async installPageGuard(page: NativePageHandle, guard: PreRequestGuard): Promise<PageGuardHandle> {
    const fake = page as FakeToolPage;
    fake.guard = guard;
    return {
      dispose: () => {
        if (fake.guard === guard) fake.guard = undefined;
      },
    };
  }

  async installPopupListener(
    page: NativePageHandle,
    listener: PopupListener,
  ): Promise<() => void> {
    const fake = page as FakeToolPage;
    fake.popupListener = listener;
    return () => {
      if (fake.popupListener === listener) fake.popupListener = undefined;
    };
  }

  async navigate(
    page: NativePageHandle,
    url: string,
    options: { signal: AbortSignal },
  ): Promise<DriverOperationResult> {
    this.navigateCalls += 1;
    const fake = page as FakeToolPage;
    if (!fake.guard) return { status: "blocked", code: "ownership_lost" };
    const decision = await fake.guard({ kind: "document", url });
    if (!decision.allowed) return { status: "blocked", code: decision.code };
    if (options.signal.aborted) return { status: "cancelled" };
    this.serverCounts.set(
      decision.normalizedUrl,
      (this.serverCounts.get(decision.normalizedUrl) ?? 0) + 1,
    );
    fake.setUrl(decision.normalizedUrl);
    return { status: "ok" };
  }

  async goBack(_page: NativePageHandle, _options: { signal: AbortSignal }): Promise<DriverOperationResult> {
    return { status: "ok" };
  }

  async goForward(_page: NativePageHandle, _options: { signal: AbortSignal }): Promise<DriverOperationResult> {
    return { status: "ok" };
  }

  async peekHistory(_page: NativePageHandle, _direction: "back" | "forward"): Promise<string | null> {
    return null;
  }

  onFault(listener: (fault: DriverFaultKind) => void): () => void {
    this.#faultListeners.add(listener);
    return () => this.#faultListeners.delete(listener);
  }

  emitFault(fault: DriverFaultKind): void {
    for (const listener of [...this.#faultListeners]) listener(fault);
  }

  getSnapshotSource(page: NativePageHandle): SnapshotPage | null {
    if (this.snapshotSourceThrows) throw new Error("SECRET_SOURCE_FAILURE");
    return page instanceof FakeToolPage ? page : null;
  }
}

const ACTION_CONTENT_TOOL_ENFORCEMENT: ActionContentEnforcementSupport = Object.freeze({
  directNavigationPreDispatch: true,
  postNavigationOriginRevalidation: true,
  frameOriginRevalidation: true,
  contentReadOriginRevalidation: true,
  outputOriginRevalidation: true,
  refActionPreDispatch: true,
  refActionPostDispatch: true,
  rejectsHistoryDestinations: true,
  rejectsPopupAdoption: true,
  rejectsUnsupportedActions: true,
});

const NO_TOOL_PRE_REQUEST: EnforcementSupport = Object.freeze({
  preRequestNavigation: false,
  preRequestRedirects: false,
  preRequestFrames: false,
  preRequestPopupInitial: false,
  historyDestinationCheck: false,
  popupOpenerVerification: false,
});

class ActionContentToolDriver extends FakeToolDriver {
  override enforcement: Partial<EnforcementSupport> = NO_TOOL_PRE_REQUEST;
  readonly enforcementMode = "action-content" as const;
  readonly actionContentEnforcement: ActionContentEnforcementSupport = ACTION_CONTENT_TOOL_ENFORCEMENT;
  readonly actionContentCapabilities = [
    "navigate",
    "frames",
    "snapshot",
    "click",
    "type",
    "select",
    "press",
    "wait",
    "scroll",
    "screenshot",
  ];

  override async navigate(
    page: NativePageHandle,
    url: string,
    options: { signal: AbortSignal },
  ): Promise<DriverOperationResult> {
    this.navigateCalls += 1;
    if (options.signal.aborted) return { status: "cancelled" };
    const fake = page as FakeToolPage;
    fake.setUrl(url);
    return { status: "ok" };
  }
}

function mainToolFrame(page: FakeToolPage): {
  isDetached(): boolean;
  parentFrame(): unknown;
  url(): string;
} {
  return {
    isDetached: () => false,
    parentFrame: () => null,
    url: () => page.url(),
  };
}

async function actionToolSession(
  overrides: Partial<NativePolicyInput> & { capabilities?: readonly string[] } = {},
): Promise<{
  engine: NativeSessionEngine;
  session: NativeSession;
  driver: ActionContentToolDriver;
  page: FakeToolPage;
}> {
  const capabilities =
    overrides.capabilities ?? [
      "navigate",
      "frames",
      "snapshot",
      "click",
      "type",
      "select",
      "screenshot",
    ];
  const parsed = normalizeNativePolicy({
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
    ...overrides,
    capabilities,
  });
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.issues.join(","));
  if (!parsed.ok) throw new Error("invalid action/content tool test policy");
  const driver = new ActionContentToolDriver();
  const engine = new NativeSessionEngine({ driver });
  const session = await engine.createSession({ policy: parsed.policy });
  const page = driver.pages[0];
  assert.ok(page);
  page.setFrames([mainToolFrame(page)]);
  return { engine, session, driver, page };
}

function makeToolPolicy(
  overrides: Partial<NativePolicyInput> & { capabilities?: readonly string[] } = {},
): NormalizedNativePolicy {
  const capabilities =
    overrides.capabilities ?? [
      "navigate",
      "history",
      "frames",
      "popups",
      "snapshot",
      "click",
      "type",
      "select",
      "press",
      "scroll",
      "wait",
      "tabs",
      "close",
      "screenshot",
    ];
  const parsed = normalizeNativePolicy({
    allowedOrigins: ["https://*.fixture.invalid"],
    allowedSchemes: ["https", "http"],
    ...overrides,
    capabilities,
  });
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.issues.join(","));
  if (!parsed.ok) throw new Error("invalid tool test policy");
  return parsed.policy;
}

async function toolSession(policy: NormalizedNativePolicy = makeToolPolicy()): Promise<{
  engine: NativeSessionEngine;
  session: NativeSession;
  driver: FakeToolDriver;
  page: FakeToolPage;
}> {
  const driver = new FakeToolDriver();
  const engine = new NativeSessionEngine({ driver });
  const session = await engine.createSession({ policy });
  const page = driver.pages[0];
  assert.ok(page);
  return { engine, session, driver, page };
}

function toolRegistry(session: NativeSession): Map<string, RegisteredTool> {
  const { pi, tools } = fakePi();
  registerNativeTools(pi, session);
  return tools;
}

function refOnLine(text: string, needle: string, occurrence = 0): string {
  const lines = text.split("\n").filter((line) => line.includes(needle));
  const line = lines[occurrence];
  assert.ok(line, `expected line containing ${needle} at ${occurrence}`);
  const match = /\[ref=(r[0-9]+)\]/.exec(line);
  assert.ok(match?.[1], `expected ref on line: ${line}`);
  return match[1];
}

async function expectToolError(
  result: Promise<{ isError?: boolean; details: NativeToolDetails; content: unknown[] }> | { isError?: boolean; details: NativeToolDetails; content: unknown[] },
  code: NativeErrorCode,
): Promise<NativeToolDetails> {
  const resolved = await result;
  assert.equal(resolved.isError, true, `expected tool error ${code}`);
  const details = resolved.details;
  assert.equal(details.status, "error");
  assert.equal(details.error?.code, code);
  assert.ok((details.error?.recovery.length ?? 0) > 0);
  const serialized = JSON.stringify(details);
  assert.equal(serialized.includes("SECRET"), false);
  return details;
}

test("registers the exact native tool contract and uses public locators, duplicates, frames and bounded actions", async () => {
  const { engine, session, page } = await toolSession();
  try {
    const tools = toolRegistry(session);
    assert.deepEqual([...tools.keys()].sort(), [...NATIVE_TOOL_NAMES].sort());
    assert.deepEqual([...NATIVE_TOOL_NAMES], [
      "browser_open",
      "browser_back",
      "browser_snapshot",
      "browser_click",
      "browser_type",
      "browser_select",
      "browser_press",
      "browser_scroll",
      "browser_wait",
      "browser_tabs",
      "browser_close",
      "browser_screenshot",
    ]);
    for (const forbidden of [
      "browser_evaluate",
      "browser_upload",
      "browser_file_upload",
      "browser_run_code",
      "browser_dialog",
      "browser_hover",
    ]) {
      assert.equal(tools.has(forbidden), false, `${forbidden} must not be registered`);
    }

    const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    assert.equal(snapshot.isError, undefined);
    const snapDetails = snapshot.details as NativeToolDetails;
    assert.equal(snapDetails.status, "ok");
    assert.equal(snapDetails.tabId, session.activeTabId);
    assert.equal(snapDetails.generation, 0);
    assert.match(snapDetails.snapshotId ?? "", /^snap_/);
    assert.equal(snapDetails.truncated, false);
    assert.equal(snapDetails.nextCursor, null);
    assert.equal(snapshot.content[0].type, "text");
    assert.equal(snapshot.content[0].text.includes(snapDetails.text ?? ""), true);
    assert.match(snapshot.content[0].text, /^snapshot=snap_/);
    const text = snapDetails.text ?? "";
    const duplicateLines = text.split("\n").filter((line) => line.includes('button "Duplicate"'));
    assert.equal(duplicateLines.length, 2);
    const duplicate1 = refOnLine(text, 'button "Duplicate"', 0);
    const duplicate2 = refOnLine(text, 'button "Duplicate"', 1);
    assert.notEqual(duplicate1, duplicate2);

    const click1 = await call(tools, "browser_click", { ref: duplicate1 });
    assert.equal(click1.isError, undefined);
    assert.equal((click1.details as NativeToolDetails).ref, duplicate1);
    assert.equal(page.clicks.length, 1);
    assert.equal(page.clicks[0]?.rawRef, "e1");
    assert.equal(page.clicks[0]?.options.timeout, 5000);
    assert.ok(page.clicks[0]?.options.signal instanceof AbortSignal);

    // Mutation invalidated the old snapshot and its refs.
    await expectToolError(call(tools, "browser_click", { ref: duplicate2 }), "stale_ref");
    assert.equal(page.clicks.length, 1);

    const snapshot2 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const text2 = (snapshot2.details as NativeToolDetails).text ?? "";
    const duplicate2Again = refOnLine(text2, 'button "Duplicate"', 1);
    const click2 = await call(tools, "browser_click", { ref: duplicate2Again });
    assert.equal(click2.isError, undefined);
    assert.equal(page.clicks[1]?.rawRef, "e2");

    const snapshot3 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const frameRefAgain = refOnLine(
      (snapshot3.details as NativeToolDetails).text ?? "",
      'button "Frame action"',
    );
    const frameClick = await call(tools, "browser_click", { ref: frameRefAgain });
    assert.equal(frameClick.isError, undefined);
    assert.equal(page.clicks[2]?.rawRef, "f1e5");

    const snapshot4 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const text4 = (snapshot4.details as NativeToolDetails).text ?? "";
    const textboxRef4 = refOnLine(text4, 'textbox "Email"');
    const typed = await call(tools, "browser_type", {
      ref: textboxRef4,
      text: "hello@fixture.invalid",
      timeoutMs: 1234,
    });
    assert.equal(typed.isError, undefined);
    assert.equal(page.fills.length, 1);
    assert.equal(page.fills[0]?.rawRef, "e3");
    assert.equal(page.fills[0]?.value, "hello@fixture.invalid");
    assert.equal(page.fills[0]?.options.timeout, 1234);
    assert.equal(page.pageKeys.length, 0, "typing never presses Enter or submits");

    const snapshot5 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const comboRef5 = refOnLine(
      (snapshot5.details as NativeToolDetails).text ?? "",
      'combobox "Country"',
    );
    const selected = await call(tools, "browser_select", {
      ref: comboRef5,
      values: ["ca", "us"],
    });
    assert.equal(selected.isError, undefined);
    assert.equal((selected.details as NativeToolDetails).selected, 2);
    assert.deepEqual(page.selects[0]?.values, ["ca", "us"]);
    assert.equal(page.selects[0]?.rawRef, "e4");
    assert.equal(page.pageKeys.length, 0, "selecting never submits");

    const pressed = await call(tools, "browser_press", { key: "PageDown" });
    assert.equal(pressed.isError, undefined);
    assert.deepEqual(page.pageKeys, ["PageDown"]);
    await expectToolError(call(tools, "browser_press", { key: "Enter;script" }), "invalid_configuration");
    assert.deepEqual(page.pageKeys, ["PageDown"]);

    const snapshot6 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const textboxRef6 = refOnLine(
      (snapshot6.details as NativeToolDetails).text ?? "",
      'textbox "Email"',
    );
    const refPress = await call(tools, "browser_press", {
      ref: textboxRef6,
      key: "Enter",
    });
    assert.equal(refPress.isError, undefined);
    assert.equal(page.locatorPresses[0]?.rawRef, "e3");
    assert.equal(page.locatorPresses[0]?.key, "Enter");
    assert.deepEqual(page.pageKeys, ["PageDown"], "ref press stays on the locator");

    const scrolled = await call(tools, "browser_scroll", { deltaX: -10, deltaY: 400 });
    assert.equal(scrolled.isError, undefined);
    assert.deepEqual(page.wheels, [{ deltaX: -10, deltaY: 400 }]);
    await expectToolError(call(tools, "browser_scroll", { deltaY: 5000 }), "invalid_configuration");
    assert.equal(page.wheels.length, 1);

    const snapshot7 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const buttonRef7 = refOnLine(
      (snapshot7.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const waited = await call(tools, "browser_wait", {
      ref: buttonRef7,
      state: "visible",
      timeoutMs: 250,
    });
    assert.equal(waited.isError, undefined);
    assert.equal(page.waits[0]?.rawRef, "e1");
    assert.equal(page.waits[0]?.state, "visible");
    assert.equal(page.waits[0]?.timeout, 250);
    assert.ok(page.waits[0]?.signal instanceof AbortSignal);
    page.waitTimeout = true;
    const waitError = await expectToolError(
      call(tools, "browser_wait", { ref: buttonRef7, timeoutMs: 20 }),
      "timeout",
    );
    assert.equal(JSON.stringify(waitError).includes("SECRET"), false);
    page.waitTimeout = false;

    const pageShot = await call(tools, "browser_screenshot", { timeoutMs: 300 });
    assert.equal(pageShot.isError, undefined);
    const shotDetails = pageShot.details as NativeToolDetails;
    assert.equal(shotDetails.mimeType, "image/png");
    assert.equal(shotDetails.bytes, Buffer.byteLength("PNGDATA"));
    assert.equal(page.pageScreenshots.length, 1);
    assert.equal(page.pageScreenshots[0]?.type, "png");
    assert.equal(page.pageScreenshots[0]?.timeout, 300);
    assert.equal(page.pageScreenshots[0]?.path, undefined, "screenshots never save files");
    assert.ok(page.pageScreenshots[0]?.signal instanceof AbortSignal);
    const imageContent = pageShot.content.find(
      (entry: { type?: string }) => entry.type === "image",
    ) as { type: string; data: string; mimeType: string } | undefined;
    assert.ok(imageContent);
    assert.equal(imageContent.mimeType, "image/png");
    assert.equal(imageContent.data, Buffer.from("PNGDATA").toString("base64"));

    const snapshot8 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const buttonRef8 = refOnLine(
      (snapshot8.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const refShot = await call(tools, "browser_screenshot", { ref: buttonRef8 });
    assert.equal(refShot.isError, undefined);
    assert.equal(page.locatorScreenshots[0]?.rawRef, "e1");
    assert.equal(page.locatorScreenshots[0]?.options.type, "png");
    assert.equal((refShot.details as NativeToolDetails).ref, buttonRef8);
  } finally {
    await session.close();
    engine.dispose();
  }
});

async function expectRejectCode(promise: Promise<unknown>, code: NativeErrorCode): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof NativeSessionError && error.code === code,
  );
}

test("rejects invalid inputs, stale refs, policy denials and over-budget or failed images without raw leaks", async () => {
  const { engine, session, driver, page } = await toolSession();
  try {
    const tools = toolRegistry(session);
    const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const ref = refOnLine((snapshot.details as NativeToolDetails).text ?? "", 'button "Duplicate"', 0);

    await expectToolError(call(tools, "browser_click", { ref: "" }), "invalid_configuration");
    await expectToolError(call(tools, "browser_click", { ref: "not-a-ref" }), "stale_ref");
    await expectToolError(call(tools, "browser_click", { ref, tabId: "bad id!" }), "invalid_configuration");
    await expectToolError(
      call(tools, "browser_type", { ref, text: "x".repeat(8193) }),
      "invalid_configuration",
    );
    await expectToolError(call(tools, "browser_type", { ref: "", text: "ok" }), "invalid_configuration");
    await expectToolError(call(tools, "browser_select", { ref, values: [] }), "invalid_configuration");
    await expectToolError(
      call(tools, "browser_select", { ref, values: ["ok\u0001"] }),
      "invalid_configuration",
    );
    await expectToolError(
      call(tools, "browser_wait", { ref, state: "script" }),
      "invalid_configuration",
    );
    await expectToolError(call(tools, "browser_scroll", { deltaX: 0, deltaY: 0 }), "invalid_configuration");
    await expectToolError(call(tools, "browser_scroll", { deltaY: 2001 }), "invalid_configuration");
    await expectToolError(call(tools, "browser_press", { key: "Enter;script" }), "invalid_configuration");
    await expectToolError(call(tools, "browser_open", { url: "" }), "invalid_configuration");
    await expectToolError(
      call(tools, "browser_open", { url: "javascript:alert('SECRET_QUERY')" }),
      "policy_denied",
    );
    assert.equal(driver.navigateCalls, 0);
    await expectToolError(call(tools, "browser_tabs", { action: "close" }), "invalid_configuration");
    await expectToolError(call(tools, "browser_tabs", { action: "select" }), "invalid_configuration");
    await expectToolError(
      call(tools, "browser_tabs", { action: "list", tabId: session.activeTabId }),
      "invalid_configuration",
    );
    await expectToolError(
      call(tools, "browser_tabs", { action: "open", tabId: session.activeTabId }),
      "invalid_configuration",
    );
    await expectToolError(call(tools, "browser_close", {}), "invalid_configuration");
    await expectToolError(call(tools, "browser_close", { tabId: "tab_missing" }), "ownership_lost");
    await expectToolError(call(tools, "browser_snapshot", { maxBytes: 127 }), "invalid_configuration");
    await expectToolError(call(tools, "browser_snapshot", { cursor: "cur_missing" }), "stale_ref");
    await expectToolError(
      call(tools, "browser_snapshot", { cursor: "cur_missing", interactive: true }),
      "invalid_configuration",
    );
    assert.equal(page.clicks.length, 0);
    assert.equal(page.fills.length, 0);
    assert.equal(page.selects.length, 0);
    assert.equal(page.waits.length, 0);
    assert.equal(page.wheels.length, 0);
    assert.equal(page.pageKeys.length, 0);

    page.screenshotData = Buffer.alloc(20_000, 1);
    const big = await call(tools, "browser_screenshot", {});
    const bigDetails = await expectToolError(big, "policy_denied");
    assert.equal(big.content.length, 1);
    assert.equal(big.content[0].type, "text");
    assert.equal(JSON.stringify(bigDetails).includes("SECRET"), false);

    page.screenshotData = Buffer.from("ok");
    page.screenshotThrows = true;
    const rawShot = await call(tools, "browser_screenshot", {});
    await expectToolError(rawShot, "unexpected_error");
    assert.equal(rawShot.content.length, 1, "failed screenshot returns no image content");
    assert.equal(JSON.stringify(rawShot.details).includes("SECRET"), false);
  } finally {
    await session.close();
    engine.dispose();
  }

  const restricted = await toolSession(makeToolPolicy({ capabilities: ["navigate", "snapshot"] }));
  try {
    const tools = toolRegistry(restricted.session);
    const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const ref = refOnLine(
      (snapshot.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    await expectToolError(call(tools, "browser_click", { ref }), "policy_denied");
    await expectToolError(call(tools, "browser_screenshot", {}), "policy_denied");
    await expectToolError(call(tools, "browser_wait", { ref }), "policy_denied");
    await expectToolError(call(tools, "browser_tabs", { action: "list" }), "policy_denied");
    await expectToolError(
      call(tools, "browser_close", { tabId: restricted.session.activeTabId }),
      "policy_denied",
    );
    assert.equal(restricted.page.clicks.length, 0);
    assert.equal(restricted.page.pageScreenshots.length, 0);
    assert.equal(restricted.page.waits.length, 0);
    assert.equal(restricted.page.closeCalls, 0);
  } finally {
    await restricted.session.close();
    restricted.engine.dispose();
  }

  const tiny = await toolSession(makeToolPolicy({ capabilities: ["screenshot"], maxOutputBytes: 128 }));
  try {
    const tools = toolRegistry(tiny.session);
    tiny.page.screenshotData = Buffer.from("okay");
    const shot = await call(tools, "browser_screenshot", {});
    assert.equal(shot.isError, undefined);
    assert.equal((shot.details as NativeToolDetails).bytes, 4);
    tiny.page.screenshotData = Buffer.from("x".repeat(129));
    await expectToolError(call(tools, "browser_screenshot", {}), "policy_denied");
    tiny.page.screenshotData = Buffer.alloc(96, 1);
    const atBudget = await call(tools, "browser_screenshot", {});
    assert.equal(atBudget.isError, undefined);
    assert.equal((atBudget.details as NativeToolDetails).bytes, 96);
    tiny.page.screenshotData = Buffer.alloc(97, 1);
    const encodedOver = call(tools, "browser_screenshot", {});
    await expectToolError(encodedOver, "policy_denied");
    const encodedResult = await encodedOver;
    assert.equal(encodedResult.content.length, 1, "encoded-over-budget screenshot returns no image content");
  } finally {
    await tiny.session.close();
    tiny.engine.dispose();
  }
});

test("invalidates snapshots per tab on navigation/mutation and session-wide on switch, disconnect and close", async () => {
  const first = await toolSession();
  try {
    const { engine, session, driver, page } = first;
    const tools = toolRegistry(session);
    const opened = await call(tools, "browser_tabs", { action: "open" });
    assert.equal(opened.isError, undefined);
    const tabA = page;
    const tabB = driver.pages[1];
    assert.ok(tabB);
    const tabAId = session.ownedTabs()[0]?.id;
    const tabBId = (opened.details as NativeToolDetails).tabId;
    assert.ok(tabAId);
    assert.ok(tabBId);
    assert.equal(session.activeTabId, tabBId);

    tabA.setTree(longTree());
    const snapA = await call(tools, "browser_snapshot", { tabId: tabAId, maxBytes: 256 });
    const detailsA = snapA.details as NativeToolDetails;
    assert.equal(detailsA.truncated, true);
    const cursorA = detailsA.nextCursor;
    assert.ok(cursorA);
    const firstRefA = /\[ref=(r[0-9]+)\]/.exec(detailsA.text ?? "")?.[1];
    assert.ok(firstRefA);
    const snapB = await call(tools, "browser_snapshot", { tabId: tabBId, maxBytes: 16_384 });
    const refB = refOnLine(
      (snapB.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const clickedA = await call(tools, "browser_click", { tabId: tabAId, ref: firstRefA });
    assert.equal(clickedA.isError, undefined);
    assert.equal(tabA.clicks[0]?.rawRef, "e100");
    await expectToolError(
      call(tools, "browser_snapshot", { tabId: tabAId, cursor: cursorA }),
      "stale_ref",
    );
    await expectToolError(call(tools, "browser_click", { tabId: tabAId, ref: firstRefA }), "stale_ref");
    const waitB = await call(tools, "browser_wait", { tabId: tabBId, ref: refB, state: "visible" });
    assert.equal(waitB.isError, undefined, "mutation on tab A leaves tab B snapshot usable");

    tabA.setTree(fixtureTree());
    const snapA2 = await call(tools, "browser_snapshot", { tabId: tabAId, maxBytes: 16_384 });
    const refA2 = refOnLine(
      (snapA2.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const openedUrl = await call(tools, "browser_open", {
      tabId: tabAId,
      url: "https://www.fixture.invalid/next",
    });
    assert.equal(openedUrl.isError, undefined);
    await expectToolError(call(tools, "browser_click", { tabId: tabAId, ref: refA2 }), "stale_ref");
    const waitB2 = await call(tools, "browser_wait", { tabId: tabBId, ref: refB, state: "visible" });
    assert.equal(waitB2.isError, undefined, "navigation on tab A leaves tab B usable");

    const snapA3 = await call(tools, "browser_snapshot", { tabId: tabAId, maxBytes: 16_384 });
    const refA3 = refOnLine(
      (snapA3.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const switched = await call(tools, "browser_tabs", { action: "select", tabId: tabAId });
    assert.equal(switched.isError, undefined);
    await expectToolError(call(tools, "browser_click", { tabId: tabAId, ref: refA3 }), "stale_ref");
    await expectToolError(call(tools, "browser_click", { tabId: tabBId, ref: refB }), "stale_ref");

    const snapA4 = await call(tools, "browser_snapshot", { tabId: tabAId, maxBytes: 16_384 });
    const refA4 = refOnLine(
      (snapA4.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const snapB4 = await call(tools, "browser_snapshot", { tabId: tabBId, maxBytes: 16_384 });
    const refB4 = refOnLine(
      (snapB4.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const clicksBeforeFault = tabA.clicks.length;
    driver.emitFault("tunnel_lost");
    assert.equal(session.state, "disconnected");
    await expectToolError(
      call(tools, "browser_click", { tabId: tabAId, ref: refA4 }),
      "connection_unavailable",
    );
    assert.equal(tabA.clicks.length, clicksBeforeFault);
    await expectRejectCode(
      session.snapshots.resolveRef({
        tabId: tabAId,
        generation: 1,
        ref: refA4,
        source: tabA,
      }),
      "stale_ref",
    );
    await expectRejectCode(
      session.snapshots.resolveRef({
        tabId: tabBId,
        generation: 0,
        ref: refB4,
        source: tabB,
      }),
      "stale_ref",
    );
    const report = await session.close();
    assert.equal(report.unconfirmed, true);
    assert.equal(tabA.closeCalls, 0);
    assert.equal(tabB.closeCalls, 0);
    engine.dispose();
  } finally {
    // already closed/disposed on the success path
  }

  const second = await toolSession();
  try {
    const tools = toolRegistry(second.session);
    const openB = await call(tools, "browser_tabs", { action: "open" });
    const tabAId = second.session.ownedTabs()[0]?.id;
    const tabBId = (openB.details as NativeToolDetails).tabId;
    assert.ok(tabAId);
    assert.ok(tabBId);
    const snapA = await call(tools, "browser_snapshot", { tabId: tabAId, maxBytes: 16_384 });
    const refA = refOnLine(
      (snapA.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const snapB = await call(tools, "browser_snapshot", { tabId: tabBId, maxBytes: 16_384 });
    const refB = refOnLine(
      (snapB.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const closedB = await call(tools, "browser_close", { tabId: tabBId });
    assert.equal(closedB.isError, undefined);
    assert.equal((closedB.details as NativeToolDetails).closeStatus, "closed");
    assert.equal(second.driver.pages[1]?.closed, true);
    await expectToolError(call(tools, "browser_click", { tabId: tabAId, ref: refA }), "stale_ref");
    const snapA2 = await call(tools, "browser_snapshot", { tabId: tabAId, maxBytes: 16_384 });
    const refA2 = refOnLine(
      (snapA2.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const report = await second.session.close();
    assert.equal(report.unconfirmed, false);
    await expectRejectCode(
      second.session.snapshots.resolveRef({
        tabId: tabAId,
        generation: 0,
        ref: refA2,
        source: second.page,
      }),
      "stale_ref",
    );
    second.engine.dispose();
  } finally {
    // closed/disposed above
  }
});

test("pauses automation and cleanup during takeover, revalidates handback and requires a fresh snapshot", async () => {
  const { engine, session, driver, page } = await toolSession();
  try {
    const tools = toolRegistry(session);
    const opened = await call(tools, "browser_open", { url: "https://www.fixture.invalid/start" });
    assert.equal(opened.isError, undefined);
    const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const oldRef = refOnLine(
      (snapshot.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const activeTabId = session.activeTabId;
    assert.ok(activeTabId);

    await session.pause();
    assert.equal(session.state, "paused");
    await expectToolError(call(tools, "browser_open", { url: "https://www.fixture.invalid/paused" }), "policy_denied");
    await expectToolError(call(tools, "browser_click", { ref: oldRef }), "policy_denied");
    await expectToolError(call(tools, "browser_type", { ref: oldRef, text: "x" }), "policy_denied");
    await expectToolError(call(tools, "browser_wait", { ref: oldRef }), "policy_denied");
    await expectToolError(call(tools, "browser_screenshot", {}), "policy_denied");
    await expectToolError(call(tools, "browser_tabs", { action: "open" }), "policy_denied");
    await expectToolError(call(tools, "browser_close", { tabId: activeTabId }), "policy_denied");
    await expectRejectCode(session.close(), "policy_denied");
    assert.equal(session.state, "paused");
    assert.equal(driver.navigateCalls, 1);
    assert.equal(page.clicks.length, 0);
    assert.equal(page.pageScreenshots.length, 0);
    assert.equal(page.closeCalls, 0, "cleanup never runs during takeover pause");

    page.setUrl("https://denied.invalid/human-login");
    await expectRejectCode(session.resume(), "policy_denied");
    assert.equal(session.state, "paused");
    assert.equal(page.closeCalls, 0);
    page.setUrl("https://www.fixture.invalid/after-human");

    page.setFrames([
      {
        url: () => "https://denied.invalid/frame",
        parentFrame: () => ({}),
        isDetached: () => false,
      },
    ]);
    await expectRejectCode(session.resume(), "policy_denied");
    assert.equal(session.state, "paused");
    page.setFrames([]);

    await session.resume();
    assert.equal(session.state, "active");
    await expectToolError(call(tools, "browser_click", { ref: oldRef }), "stale_ref");
    await expectToolError(call(tools, "browser_wait", { ref: oldRef }), "stale_ref");
    await expectToolError(call(tools, "browser_screenshot", {}), "stale_ref");
    assert.equal(page.clicks.length, 0);
    assert.equal(page.pageScreenshots.length, 0);

    const fresh = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const freshRef = refOnLine(
      (fresh.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const clicked = await call(tools, "browser_click", { ref: freshRef });
    assert.equal(clicked.isError, undefined);
    assert.equal(page.clicks.length, 1);

    await session.pause();
    driver.revokeIdentity(page);
    await expectRejectCode(session.resume(), "ownership_lost");
    assert.equal(session.state, "paused");
    assert.equal(page.closeCalls, 0);
  } finally {
    engine.dispose();
  }
});


test("handback inspection failures stay paused without actions or cleanup", async () => {
  const { engine, session, driver, page } = await toolSession();
  try {
    const tools = toolRegistry(session);
    const opened = await call(tools, "browser_open", { url: "https://www.fixture.invalid/start" });
    assert.equal(opened.isError, undefined);
    const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const oldRef = refOnLine(
      (snapshot.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const activeTabId = session.activeTabId;
    assert.ok(activeTabId);
    await session.pause();

    page.urlThrows = true;
    await expectRejectCode(session.resume(), "unexpected_error");
    assert.equal(session.state, "paused");
    page.urlThrows = false;

    driver.snapshotSourceThrows = true;
    await expectRejectCode(session.resume(), "unexpected_error");
    assert.equal(session.state, "paused");
    driver.snapshotSourceThrows = false;

    page.framesThrows = true;
    await expectRejectCode(session.resume(), "unexpected_error");
    assert.equal(session.state, "paused");
    page.framesThrows = false;

    page.setFrames([
      {
        isDetached: () => {
          throw new Error("SECRET_INSPECTION");
        },
        parentFrame: () => ({}),
        url: () => "https://www.fixture.invalid/frame",
      },
    ]);
    await expectRejectCode(session.resume(), "unexpected_error");
    assert.equal(session.state, "paused");

    page.setFrames([{ parentFrame: () => ({}), url: () => "https://www.fixture.invalid/frame" }]);
    await expectRejectCode(session.resume(), "unexpected_error");
    assert.equal(session.state, "paused");

    page.setFrames([{ isDetached: () => false, url: () => "https://www.fixture.invalid/frame" }]);
    await expectRejectCode(session.resume(), "unexpected_error");
    assert.equal(session.state, "paused");

    page.setFrames([]);
    await expectToolError(call(tools, "browser_close", { tabId: activeTabId }), "policy_denied");
    await expectToolError(call(tools, "browser_click", { ref: oldRef }), "policy_denied");
    await expectRejectCode(session.close(), "policy_denied");
    assert.equal(page.closeCalls, 0, "failed handback never runs cleanup");
    assert.equal(page.clicks.length, 0, "failed handback never allows actions");
    assert.equal(page.pageScreenshots.length, 0);

    await session.resume();
    assert.equal(session.state, "active");
    await expectToolError(call(tools, "browser_click", { ref: oldRef }), "stale_ref");
    assert.equal(page.clicks.length, 0);
    const report = await session.close();
    assert.equal(report.closed, 1);
  } finally {
    engine.dispose();
  }
});

test("action/content tools execute only granted ref actions and explicit bounded screenshots", async () => {
  const { engine, session, driver, page } = await actionToolSession();
  try {
    const tools = toolRegistry(session);
    const opened = await call(tools, "browser_open", {
      url: "https://www.fixture.invalid/form?token=SECRET_QUERY",
    });
    assert.equal(opened.isError, undefined);
    assert.equal(driver.navigateCalls, 1);
    assert.equal(page.url(), "https://www.fixture.invalid/form?token=SECRET_QUERY");

    const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    assert.equal(snapshot.isError, undefined);
    const snapDetails = snapshot.details as NativeToolDetails;
    const text = snapDetails.text ?? "";
    const duplicate1 = refOnLine(text, 'button "Duplicate"', 0);
    const duplicate2 = refOnLine(text, 'button "Duplicate"', 1);
    const emailRef = refOnLine(text, 'textbox "Email"');
    const comboRef = refOnLine(text, 'combobox "Country"');
    assert.notEqual(duplicate1, duplicate2);

    const clicked = await call(tools, "browser_click", {
      ref: duplicate1,
      timeoutMs: 900,
    });
    assert.equal(clicked.isError, undefined);
    assert.equal(page.clicks.length, 1);
    assert.equal(page.clicks[0]?.rawRef, "e1");
    assert.equal(page.clicks[0]?.options.timeout, 900);
    assert.ok(page.clicks[0]?.options.signal instanceof AbortSignal);
    await expectToolError(call(tools, "browser_click", { ref: duplicate2 }), "stale_ref");
    assert.equal(page.clicks.length, 1, "mutation invalidated sibling refs");

    const snapshot2 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const text2 = (snapshot2.details as NativeToolDetails).text ?? "";
    const emailRef2 = refOnLine(text2, 'textbox "Email"');
    assert.notEqual(emailRef2, emailRef);
    const typed = await call(tools, "browser_type", {
      ref: emailRef2,
      text: "SECRET_TYPED_VALUE",
      timeoutMs: 250,
    });
    assert.equal(typed.isError, undefined);
    assert.equal(page.fills.length, 1);
    assert.equal(page.fills[0]?.rawRef, "e3");
    assert.equal(page.fills[0]?.value, "SECRET_TYPED_VALUE");
    assert.equal(page.fills[0]?.options.timeout, 250);
    assert.equal(JSON.stringify(typed.details).includes("SECRET"), false);
    assert.equal(page.pageKeys.length, 0, "typing never presses Enter or submits");

    const snapshot3 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const text3 = (snapshot3.details as NativeToolDetails).text ?? "";
    const comboRef2 = refOnLine(text3, 'combobox "Country"');
    assert.notEqual(comboRef2, comboRef);
    const selected = await call(tools, "browser_select", {
      ref: comboRef2,
      values: ["ca", "SECRET_OPTION"],
    });
    assert.equal(selected.isError, undefined);
    assert.equal(page.selects.length, 1);
    assert.deepEqual(page.selects[0]?.values, ["ca", "SECRET_OPTION"]);
    assert.equal((selected.details as NativeToolDetails).selected, 2);
    assert.equal(JSON.stringify(selected.details).includes("SECRET"), false);
    assert.equal(page.pageKeys.length, 0, "selecting never submits");

    const snapshot4 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const text4 = (snapshot4.details as NativeToolDetails).text ?? "";
    const buttonRef4 = refOnLine(text4, 'button "Duplicate"', 0);
    page.screenshotData = Buffer.from("PNGDATA");
    const pageShot = await call(tools, "browser_screenshot", { timeoutMs: 300 });
    assert.equal(pageShot.isError, undefined);
    assert.equal(page.pageScreenshots.length, 1);
    assert.equal(page.pageScreenshots[0]?.type, "png");
    assert.equal(page.pageScreenshots[0]?.timeout, 300);
    assert.equal(page.pageScreenshots[0]?.path, undefined, "screenshots never save files");
    const imageContent = pageShot.content.find(
      (entry: { type?: string }) => entry.type === "image",
    ) as { type: string; data: string; mimeType: string } | undefined;
    assert.ok(imageContent);
    assert.equal(imageContent.data, Buffer.from("PNGDATA").toString("base64"));

    const refShot = await call(tools, "browser_screenshot", { ref: buttonRef4 });
    assert.equal(refShot.isError, undefined);
    assert.equal(page.locatorScreenshots.length, 1);
    assert.equal(page.locatorScreenshots[0]?.rawRef, "e1");
    assert.equal(page.locatorScreenshots[0]?.options.type, "png");

    // Duplicate target count is rejected as stale without dispatch.
    const snapshot5 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const buttonRef5 = refOnLine(
      (snapshot5.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    page.locatorCounts.set("e1", 2);
    await expectToolError(call(tools, "browser_click", { ref: buttonRef5 }), "stale_ref");
    assert.equal(page.clicks.length, 1, "duplicate ref never dispatches");
    page.locatorCounts.delete("e1");

    // Raw action/screenshot failures stay redacted and return no image data.
    const snapshot6 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const buttonRef6 = refOnLine(
      (snapshot6.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    page.clickThrows = true;
    const rawClick = await call(tools, "browser_click", { ref: buttonRef6 });
    await expectToolError(rawClick, "unexpected_error");
    assert.equal(JSON.stringify(rawClick.details).includes("SECRET"), false);
    page.clickThrows = false;
    page.screenshotThrows = true;
    const rawShot = await call(tools, "browser_screenshot", {});
    await expectToolError(rawShot, "unexpected_error");
    assert.equal(rawShot.content.length, 1, "failed screenshot returns no image content");
    assert.equal(JSON.stringify(rawShot.details).includes("SECRET"), false);
    page.screenshotThrows = false;

    // Unsupported action-content tools stay denied without touching the page.
    const beforeKeys = page.pageKeys.length;
    await expectToolError(call(tools, "browser_press", { key: "PageDown" }), "policy_denied");
    await expectToolError(call(tools, "browser_scroll", { deltaY: 100 }), "policy_denied");
    await expectToolError(call(tools, "browser_wait", { ref: buttonRef6 }), "policy_denied");
    await expectToolError(call(tools, "browser_tabs", { action: "list" }), "policy_denied");
    await expectToolError(
      call(tools, "browser_close", { tabId: driver.pages[0]?.identity ?? "tab_missing" }),
      "policy_denied",
    );
    await expectToolError(call(tools, "browser_back", {}), "policy_denied");
    assert.equal(page.pageKeys.length, beforeKeys);
    assert.equal(page.wheels.length, 0);
    assert.equal(page.waits.length, 0);
    assert.equal(page.closeCalls, 0);
    assert.equal(page.guard, undefined, "action/content installs no pre-request guard");
    const report = await session.close();
    assert.equal(report.closed, 1);
    assert.equal(page.closeCalls, 1);
    assert.equal(page.popupListener, undefined);
  } finally {
    engine.dispose();
  }
});

test("action/content tool capability grants are individual and screenshots preserve encoded limits and races", async () => {
  {
    const { engine, session, page } = await actionToolSession({
      capabilities: ["navigate", "frames", "snapshot"],
    });
    try {
      const tools = toolRegistry(session);
      const opened = await call(tools, "browser_open", { url: "https://www.fixture.invalid/form" });
      assert.equal(opened.isError, undefined);
      const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
      const ref = refOnLine(
        (snapshot.details as NativeToolDetails).text ?? "",
        'button "Duplicate"',
        0,
      );
      await expectToolError(call(tools, "browser_click", { ref }), "policy_denied");
      await expectToolError(call(tools, "browser_type", { ref, text: "x" }), "policy_denied");
      await expectToolError(call(tools, "browser_select", { ref, values: ["x"] }), "policy_denied");
      await expectToolError(call(tools, "browser_screenshot", {}), "policy_denied");
      await expectToolError(call(tools, "browser_screenshot", { ref }), "policy_denied");
      assert.equal(page.clicks.length, 0);
      assert.equal(page.fills.length, 0);
      assert.equal(page.selects.length, 0);
      assert.equal(page.pageScreenshots.length, 0);
      assert.equal(page.locatorScreenshots.length, 0);
    } finally {
      await session.close();
      engine.dispose();
    }
  }
  {
    const { engine, session, page } = await actionToolSession({
      capabilities: ["navigate", "frames", "snapshot", "click"],
    });
    try {
      const tools = toolRegistry(session);
      await call(tools, "browser_open", { url: "https://www.fixture.invalid/form" });
      const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
      const ref = refOnLine(
        (snapshot.details as NativeToolDetails).text ?? "",
        'button "Duplicate"',
        0,
      );
      const clicked = await call(tools, "browser_click", { ref });
      assert.equal(clicked.isError, undefined);
      await expectToolError(
        call(tools, "browser_type", { ref, text: "x" }),
        "policy_denied",
      );
      await expectToolError(
        call(tools, "browser_select", { ref, values: ["x"] }),
        "policy_denied",
      );
      await expectToolError(call(tools, "browser_screenshot", {}), "policy_denied");
      assert.equal(page.clicks.length, 1);
      assert.equal(page.fills.length, 0);
      assert.equal(page.selects.length, 0);
      assert.equal(page.pageScreenshots.length, 0);
    } finally {
      await session.close();
      engine.dispose();
    }
  }
  {
    const { engine, session, page } = await actionToolSession({
      capabilities: ["navigate", "frames", "snapshot", "screenshot"],
      maxOutputBytes: 128,
    });
    try {
      const tools = toolRegistry(session);
      await call(tools, "browser_open", { url: "https://www.fixture.invalid/form" });
      const snapshot = await call(tools, "browser_snapshot", { maxBytes: 128 });
      assert.equal(snapshot.isError, undefined);
      const ref = refOnLine(
        (snapshot.details as NativeToolDetails).text ?? "",
        'button "Duplicate"',
        0,
      );
      page.screenshotData = Buffer.alloc(96, 1);
      const atBudget = await call(tools, "browser_screenshot", {});
      assert.equal(atBudget.isError, undefined);
      assert.equal((atBudget.details as NativeToolDetails).bytes, 96);
      page.screenshotData = Buffer.alloc(97, 1);
      const encodedOver = await call(tools, "browser_screenshot", {});
      await expectToolError(encodedOver, "policy_denied");
      assert.equal(encodedOver.content.length, 1, "encoded-over-budget screenshot returns no image content");

      page.screenshotData = Buffer.from("PNGDATA");
      const fresh = await call(tools, "browser_snapshot", { maxBytes: 128 });
      const freshRef = refOnLine(
        (fresh.details as NativeToolDetails).text ?? "",
        'button "Duplicate"',
        0,
      );
      page.screenshotHook = (target) => {
        target.setUrl("https://denied.invalid/race?secret=SECRET_RACE");
      };
      const raced = await call(tools, "browser_screenshot", { ref: freshRef });
      await expectToolError(raced, "policy_denied");
      assert.equal(raced.content.length, 1, "raced screenshot returns no image content");
      assert.equal(JSON.stringify(raced.details).includes("SECRET"), false);
      const shotsBefore = page.locatorScreenshots.length;
      await expectToolError(
        call(tools, "browser_screenshot", { ref: freshRef }),
        "policy_denied",
      );
      assert.equal(page.locatorScreenshots.length, shotsBefore, "raced screenshot is never replayed");
    } finally {
      await session.close();
      engine.dispose();
    }
  }
});


test("action/content tools allow explicitly granted wait and ref scroll and reject missing refs, press and implicit access", async () => {
  const { engine, session, page } = await actionToolSession({
    capabilities: ["navigate", "frames", "snapshot", "wait", "scroll"],
  });
  try {
    const tools = toolRegistry(session);
    const opened = await call(tools, "browser_open", {
      url: "https://www.fixture.invalid/form?token=SECRET_QUERY",
    });
    assert.equal(opened.isError, undefined);

    const snapshot = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    assert.equal(snapshot.isError, undefined);
    const buttonRef = refOnLine(
      (snapshot.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );

    await expectToolError(call(tools, "browser_scroll", {}), "invalid_configuration");
    await expectToolError(call(tools, "browser_wait", { state: "visible" }), "invalid_configuration");
    await expectToolError(call(tools, "browser_scroll", { deltaY: 100 }), "invalid_configuration");
    await expectToolError(
      call(tools, "browser_scroll", { ref: buttonRef, deltaY: 100 }),
      "invalid_configuration",
    );
    assert.equal(page.scrollsInView.length, 0);
    assert.equal(page.waits.length, 0);
    assert.equal(page.wheels.length, 0);

    await expectToolError(call(tools, "browser_press", { key: "PageDown" }), "policy_denied");
    await expectToolError(call(tools, "browser_press", { ref: buttonRef, key: "PageDown" }), "policy_denied");
    await expectToolError(call(tools, "browser_back", {}), "policy_denied");
    await expectToolError(call(tools, "browser_tabs", { action: "list" }), "policy_denied");
    await expectToolError(call(tools, "browser_click", { ref: buttonRef }), "policy_denied");
    assert.equal(page.pageKeys.length, 0);
    assert.equal(page.wheels.length, 0);
    assert.equal(page.clicks.length, 0);

    const scrolled = await call(tools, "browser_scroll", { ref: buttonRef, timeoutMs: 120 });
    assert.equal(scrolled.isError, undefined);
    const scrollDetails = scrolled.details as NativeToolDetails;
    assert.equal(scrollDetails.operation, "browser_scroll");
    assert.equal(scrollDetails.ref, buttonRef);
    assert.equal(page.scrollsInView.length, 1);
    assert.equal(page.scrollsInView[0]?.rawRef, "e1");
    assert.equal(page.scrollsInView[0]?.options.timeout, 120);
    assert.ok(page.scrollsInView[0]?.options.signal instanceof AbortSignal);
    assert.equal(page.wheels.length, 0, "action/content scroll never uses page-global wheel coordinates");

    await expectToolError(call(tools, "browser_wait", { ref: buttonRef, state: "visible" }), "stale_ref");
    assert.equal(page.waits.length, 0, "scroll invalidation blocks old refs before wait dispatch");

    const snapshot2 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const buttonRef2 = refOnLine(
      (snapshot2.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const waited = await call(tools, "browser_wait", {
      ref: buttonRef2,
      state: "visible",
      timeoutMs: 250,
    });
    assert.equal(waited.isError, undefined);
    const waitDetails = waited.details as NativeToolDetails;
    assert.equal(waitDetails.operation, "browser_wait");
    assert.equal(waitDetails.ref, buttonRef2);
    assert.equal(waitDetails.state, "visible");
    assert.equal(page.waits.length, 1);
    assert.equal(page.waits[0]?.rawRef, "e1");
    assert.equal(page.waits[0]?.state, "visible");
    assert.equal(page.waits[0]?.timeout, 250);
    assert.ok(page.waits[0]?.signal instanceof AbortSignal);

    page.waitTimeout = true;
    const timeoutResult = await call(tools, "browser_wait", {
      ref: buttonRef2,
      timeoutMs: 30,
    });
    await expectToolError(timeoutResult, "timeout");
    assert.equal(page.waits.length, 2, "wait timeout is never replayed");
    page.waitTimeout = false;

    page.setUrl("https://denied.invalid/race?secret=SECRET_RACE");
    await expectToolError(call(tools, "browser_wait", { ref: buttonRef2 }), "policy_denied");
    assert.equal(page.waits.length, 2, "denied origin rejects wait before dispatch");
    page.setUrl("https://www.fixture.invalid/form");

    const snapshot3 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const buttonRef3 = refOnLine(
      (snapshot3.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    await session.pause();
    await expectToolError(call(tools, "browser_wait", { ref: buttonRef3 }), "policy_denied");
    await expectToolError(call(tools, "browser_scroll", { ref: buttonRef3 }), "policy_denied");
    assert.equal(page.waits.length, 2);
    assert.equal(page.scrollsInView.length, 1);
    await session.resume();
    await expectToolError(call(tools, "browser_wait", { ref: buttonRef3 }), "stale_ref");

    const pressPolicy = normalizeNativePolicy({
      capabilities: ["navigate", "press"],
      allowedOrigins: ["https://*.fixture.invalid"],
      enforcementMode: "action-content",
    });
    assert.equal(pressPolicy.ok, true);
    if (pressPolicy.ok) assert.deepEqual(pressPolicy.policy.capabilities, ["navigate", "press"]);
  } finally {
    await session.close();
    engine.dispose();
  }
});

test("action/content press accepts only safe scroll keys on fresh snapshot state and revalidates origins", async () => {
  const { engine, session, page } = await actionToolSession({
    capabilities: ["navigate", "frames", "snapshot", "press"],
  });
  try {
    const tools = toolRegistry(session);
    await call(tools, "browser_open", { url: "https://www.fixture.invalid/form" });
    const snap = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const ref = refOnLine(
      (snap.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    const pressed = await call(tools, "browser_press", { key: "PageDown" });
    assert.equal(pressed.isError, undefined);
    assert.deepEqual(page.pageKeys, ["PageDown"]);
    assert.equal((pressed.details as NativeToolDetails).operation, "browser_press");
    assert.equal((pressed.details as NativeToolDetails).key, "PageDown");
    assert.equal(page.locatorPresses.length, 0, "page-level press never reaches a locator");
    await expectToolError(call(tools, "browser_press", { key: "PageDown" }), "stale_ref");
    assert.deepEqual(page.pageKeys, ["PageDown"], "press invalidation never replays");

    const snap2 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const ref2 = refOnLine(
      (snap2.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    await expectToolError(call(tools, "browser_press", { ref: ref2, key: "Enter" }), "invalid_configuration");
    await expectToolError(
      call(tools, "browser_press", { ref: ref2, key: "Control+PageDown" }),
      "invalid_configuration",
    );
    assert.equal(page.locatorPresses.length, 0);
    assert.deepEqual(page.pageKeys, ["PageDown"]);

    const refPressed = await call(tools, "browser_press", {
      ref: ref2,
      key: "PageUp",
      timeoutMs: 150,
    });
    assert.equal(refPressed.isError, undefined);
    assert.equal(page.locatorPresses.length, 1);
    assert.equal(page.locatorPresses[0]?.rawRef, "e1");
    assert.equal(page.locatorPresses[0]?.key, "PageUp");
    assert.equal(page.locatorPresses[0]?.options.timeout, 150);
    assert.deepEqual(page.pageKeys, ["PageDown"]);

    const snap3 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const ref3 = refOnLine(
      (snap3.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    page.setUrl("https://denied.invalid/race?secret=SECRET_RACE");
    const denied = await call(tools, "browser_press", { ref: ref3, key: "PageDown" });
    await expectToolError(denied, "policy_denied");
    assert.equal(JSON.stringify(denied.details).includes("SECRET"), false);
    assert.equal(page.locatorPresses.length, 1, "denied origin race never dispatches press");
    page.setUrl("https://www.fixture.invalid/form");

    const snap4 = await call(tools, "browser_snapshot", { maxBytes: 16_384 });
    const ref4 = refOnLine(
      (snap4.details as NativeToolDetails).text ?? "",
      'button "Duplicate"',
      0,
    );
    await session.pause();
    await expectToolError(call(tools, "browser_press", { ref: ref4, key: "PageDown" }), "policy_denied");
    assert.equal(page.locatorPresses.length, 1);
    await session.resume();
    await expectToolError(call(tools, "browser_press", { ref: ref4, key: "PageDown" }), "stale_ref");
  } finally {
    await session.close();
    engine.dispose();
  }
});
