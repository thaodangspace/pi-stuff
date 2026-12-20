import assert from "node:assert/strict";
import test from "node:test";

import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  boundMainDocumentExtraction,
  canonicalizeMainDocumentLink,
  MAIN_DOCUMENT_LINK_SELECTOR,
  MAIN_DOCUMENT_READ_DEFAULTS,
  MAIN_DOCUMENT_TEXT_SELECTOR,
  readMainDocumentFrame,
  sanitizeMainDocumentText,
  serializeMainDocumentPayload,
  type MainDocumentFrame,
  type MainDocumentLocator,
} from "../src/native/main-document.ts";
import {
  openPlaywrightDriverSession,
  PLAYWRIGHT_ACTION_CONTENT_CAPABILITIES,
  PLAYWRIGHT_MAIN_DOCUMENT_CAPABILITIES,
  preflightPlaywrightDriver,
} from "../src/native/playwright-driver.ts";
import {
  evaluateMainDocumentUrl,
  NATIVE_ACTION_CONTENT_CAPABILITIES,
  NATIVE_MAIN_DOCUMENT_CAPABILITIES,
  normalizeNativePolicy,
  type NormalizedNativePolicy,
} from "../src/native/policy.ts";
import {
  NativeSessionEngine,
  NativeSessionError,
  type DriverFaultKind,
  type DriverOperationResult,
  type NativeAuditRecord,
  type PreRequestGuard,
  type SessionDriver,
} from "../src/native/session.ts";
import {
  createNativeToolDefinitions,
  MAIN_DOCUMENT_TOOL_NAME,
  NATIVE_TOOL_NAMES,
  registerNativeTools,
  type NativeToolDetails,
} from "../src/native/tools.ts";
import {
  createNativeChildExtension,
  createPermittedNativeChildToolDefinitions,
  permittedNativeChildToolNames,
  validateNativeChildPolicy,
} from "../src/native/child.ts";
import type { LoadedAgent } from "../src/config.ts";

const ALLOWED_URL = "https://www.fixture.invalid/doc";
const ALLOWED_ORIGIN = "https://www.fixture.invalid";
const MAIN_POLICY_INPUT = Object.freeze({
  capabilities: ["read_main_document"],
  allowedOrigins: ["https://*.fixture.invalid"],
  blockedOrigins: ["https://blocked.fixture.invalid"],
  allowedSchemes: ["https"],
  allowedMainDocumentUrls: [ALLOWED_URL],
  maxOutputBytes: 16_384,
  enforcementMode: "action-content",
});

function mainPolicy(overrides: Record<string, unknown> = {}): NormalizedNativePolicy {
  const parsed = normalizeNativePolicy({ ...MAIN_POLICY_INPUT, ...overrides });
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.issues.join(","));
  if (!parsed.ok) throw new Error("invalid main policy fixture");
  return parsed.policy;
}

test("main-document policy is explicit, exact and rejects incompatible grants", () => {
  assert.deepEqual([...NATIVE_MAIN_DOCUMENT_CAPABILITIES], ["read_main_document"]);
  assert.equal(Object.isFrozen(NATIVE_MAIN_DOCUMENT_CAPABILITIES), true);
  assert.deepEqual([...NATIVE_ACTION_CONTENT_CAPABILITIES], [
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
  ]);

  const parsed = normalizeNativePolicy(MAIN_POLICY_INPUT);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.policy.mainDocumentOnly, true);
  assert.equal(parsed.policy.enforcementMode, "action-content");
  assert.deepEqual(parsed.policy.capabilities, ["read_main_document"]);
  assert.deepEqual(parsed.policy.allowedMainDocumentUrls, [ALLOWED_URL]);
  assert.equal(evaluateMainDocumentUrl(parsed.policy, ALLOWED_URL).allowed, true);
  assert.equal(evaluateMainDocumentUrl(parsed.policy, `${ALLOWED_URL}?x=1`).allowed, false);
  assert.equal(evaluateMainDocumentUrl(parsed.policy, `${ALLOWED_URL}/other`).allowed, false);
  assert.equal(evaluateMainDocumentUrl(parsed.policy, "https://denied.invalid/doc").allowed, false);
  assert.equal(evaluateMainDocumentUrl(parsed.policy, "about:blank").allowed, false);

  const preflight = preflightPlaywrightDriver(MAIN_POLICY_INPUT);
  assert.equal(preflight.ok, true);
  if (preflight.ok) assert.equal(preflight.mode, "action-content");
  assert.deepEqual([...PLAYWRIGHT_MAIN_DOCUMENT_CAPABILITIES], ["read_main_document"]);
  assert.deepEqual([...PLAYWRIGHT_ACTION_CONTENT_CAPABILITIES], [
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
  ]);

  for (const capability of ["navigate", "snapshot", "click", "screenshot", "frames"]) {
    const mixed = normalizeNativePolicy({
      ...MAIN_POLICY_INPUT,
      capabilities: ["read_main_document", capability],
    });
    assert.equal(mixed.ok, false, `read_main_document must reject mixing ${capability}`);
    if (!mixed.ok) assert.equal(mixed.code, "unsupported_capability");
  }
  const duplicate = normalizeNativePolicy({
    ...MAIN_POLICY_INPUT,
    capabilities: ["read_main_document", "read_main_document"],
  });
  assert.equal(duplicate.ok, true);

  for (const bad of [
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: undefined },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: [] },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: ["https://www.fixture.invalid/doc?x=1"] },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: ["https://www.fixture.invalid/doc#frag"] },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: ["https://user:pass@www.fixture.invalid/doc"] },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: ["http://www.fixture.invalid/doc"] },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: ["https://denied.invalid/doc"] },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: ["https://blocked.fixture.invalid/doc"] },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: ["https://www.fixture.invalid/doc/../doc"] },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: Array.from({ length: 9 }, (_, i) => `https://www.fixture.invalid/doc${i}`) },
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], enforcementMode: "pre-request" },
  ]) {
    const rejected = normalizeNativePolicy(bad);
    assert.equal(rejected.ok, false, JSON.stringify(bad));
  }
  // Exact normalized URL check rejects a literal that would normalize differently.
  const nonCanonical = normalizeNativePolicy({
    ...MAIN_POLICY_INPUT,
    capabilities: ["read_main_document"],
    allowedMainDocumentUrls: ["https://WWW.fixture.invalid/doc"],
  });
  assert.equal(nonCanonical.ok, false);

  for (const bad of [
    { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document"], allowedMainDocumentUrls: "not-array" },
    {
      ...MAIN_POLICY_INPUT,
      capabilities: ["navigate", "snapshot"],
      enforcementMode: "action-content",
      allowedMainDocumentUrls: [ALLOWED_URL],
    },
    {
      ...MAIN_POLICY_INPUT,
      capabilities: ["navigate"],
      allowedMainDocumentUrls: [ALLOWED_URL],
    },
  ]) {
    const rejected = normalizeNativePolicy(bad);
    assert.equal(rejected.ok, false);
  }

  const normal = normalizeNativePolicy({
    capabilities: ["navigate", "snapshot"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
  });
  assert.equal(normal.ok, true);
  if (!normal.ok) return;
  assert.equal(normal.policy.mainDocumentOnly, false);
  assert.deepEqual(normal.policy.allowedMainDocumentUrls, []);

  const secret = "SECRET_MAIN_URL_TOKEN";
  const denied = evaluateMainDocumentUrl(parsed.policy, `https://denied.invalid/doc?token=${secret}`);
  assert.equal(denied.allowed, false);
  assert.equal(JSON.stringify(denied).includes(secret), false);
});

test("main-document link filtering strips sensitive parameters and text redacts secrets", () => {
  const policy = mainPolicy();
  assert.equal(
    canonicalizeMainDocumentLink("/post/1?utm=keep&token=SECRET_TOKEN&api_key=SECRET_KEY#frag", ALLOWED_URL, policy),
    "https://www.fixture.invalid/post/1?utm=keep",
  );
  assert.equal(
    canonicalizeMainDocumentLink("https://www.fixture.invalid/post/2?email=SECRET_EMAIL", ALLOWED_URL, policy),
    "https://www.fixture.invalid/post/2",
  );
  for (const rejected of [
    "javascript:alert('SECRET')",
    "data:text/html,SECRET",
    "mailto:user@example.invalid",
    "https://denied.invalid/x?token=SECRET",
    "https://blocked.fixture.invalid/x",
    "https://user:pass@www.fixture.invalid/x",
    "//www.fixture.invalid/x",
    "/\\evil.invalid/x",
    "#section",
    "",
    "https://www.fixture.invalid/" + "a".repeat(2_100),
  ]) {
    const link = canonicalizeMainDocumentLink(rejected, ALLOWED_URL, policy);
    assert.equal(link, null, `expected link rejected: ${rejected.slice(0, 60)}`);
  }
  assert.equal(
    canonicalizeMainDocumentLink("http://www.fixture.invalid/x", ALLOWED_URL, policy),
    null,
    "https-only policy rejects http links",
  );

  const sanitized = sanitizeMainDocumentText(
    "  Heading\u0001 text  token=SECRET_VALUE  https://denied.invalid/p?token=SECRET_URL  https://www.fixture.invalid/ok?token=SECRET2 \n",
    300,
    ALLOWED_URL,
    policy,
  );
  assert.equal(sanitized.text.includes("SECRET"), false);
  assert.equal(sanitized.text.includes("\u0001"), false);
  assert.match(sanitized.text, /token=\[redacted\]/);
  assert.match(sanitized.text, /\[redacted-link\]/);
  assert.match(sanitized.text, /https:\/\/www\.fixture\.invalid\/ok/);

  const payload = serializeMainDocumentPayload(ALLOWED_URL, "ok", [], false);
  assert.deepEqual(JSON.parse(payload.payload), {
    status: "ok",
    scope: "main-document-only",
    source: ALLOWED_URL,
    text: "ok",
    links: [],
    truncated: false,
  });
  assert.equal(payload.bytes, Buffer.byteLength(payload.payload, "utf8"));
});

class MainDocLocator implements MainDocumentLocator {
  readonly frame: MainDocFrame;
  readonly selector: string;
  readonly index: number;

  constructor(frame: MainDocFrame, selector: string, index: number) {
    this.frame = frame;
    this.selector = selector;
    this.index = index;
  }

  async count(): Promise<number> {
    this.frame.countCalls += 1;
    this.frame.onCount?.(this.selector);
    const list = this.frame.listFor(this.selector);
    return list.length;
  }

  nth(index: number): MainDocumentLocator {
    this.frame.nthCalls += 1;
    return new MainDocLocator(this.frame, this.selector, index);
  }

  async textContent(): Promise<string | null> {
    this.frame.textContentCalls += 1;
    this.frame.onText?.(this.selector, this.index);
    if (this.selector === MAIN_DOCUMENT_TEXT_SELECTOR) {
      return this.frame.texts[this.index] ?? null;
    }
    if (this.selector === MAIN_DOCUMENT_LINK_SELECTOR) {
      return this.frame.links[this.index]?.text ?? null;
    }
    return null;
  }

  async getAttribute(name: string): Promise<string | null> {
    this.frame.attributeCalls += 1;
    this.frame.onAttribute?.(this.selector, this.index, name);
    if (this.selector === MAIN_DOCUMENT_LINK_SELECTOR && name === "href") {
      return this.frame.links[this.index]?.href ?? null;
    }
    return null;
  }
}

interface FakeLink {
  href: string;
  text?: string;
}

class MainDocFrame implements MainDocumentFrame {
  page: MainDocPage;
  urlValue: string;
  texts: string[] = [];
  links: FakeLink[] = [];
  readonly selectors: string[] = [];
  countCalls = 0;
  nthCalls = 0;
  textContentCalls = 0;
  attributeCalls = 0;
  onCount?: (selector: string) => void;
  onText?: (selector: string, index: number) => void;
  onAttribute?: (selector: string, index: number, name: string) => void;

  constructor(page: MainDocPage, urlValue: string) {
    this.page = page;
    this.urlValue = urlValue;
  }

  url(): string {
    return this.urlValue;
  }

  locator(selector: string): MainDocumentLocator {
    this.selectors.push(selector);
    if (selector !== MAIN_DOCUMENT_TEXT_SELECTOR && selector !== MAIN_DOCUMENT_LINK_SELECTOR) {
      throw new Error("SECRET_UNEXPECTED_SELECTOR");
    }
    return new MainDocLocator(this, selector, -1);
  }

  listFor(selector: string): unknown[] {
    if (selector === MAIN_DOCUMENT_TEXT_SELECTOR) return this.texts;
    if (selector === MAIN_DOCUMENT_LINK_SELECTOR) return this.links;
    return [];
  }
}

class MainDocPage {
  readonly identity: string;
  #url: string;
  closed = false;
  closeCalls = 0;
  gotoCount = 0;
  readonly gotoOptions: Array<Record<string, unknown>> = [];
  readonly mainFrameObj: MainDocFrame;
  frameOverride: MainDocFrame | null = null;
  readonly childFrame: { locatorCalls: number; framesCalls: number; url(): string; locator(selector: string): unknown; isDetached(): boolean; parentFrame(): unknown };
  framesCalls = 0;
  readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  onCalls = 0;
  offCalls = 0;
  gotoImpl?: (
    url: string,
    options: Record<string, unknown>,
    page: MainDocPage,
  ) => Promise<void> | void;
  contentByUrl = new Map<string, { texts: string[]; links: FakeLink[] }>();
  ariaCalls = 0;
  getByRefCalls = 0;
  screenshotCalls = 0;

  constructor(identity: string, url = "about:blank") {
    this.identity = identity;
    this.#url = url;
    this.mainFrameObj = new MainDocFrame(this, url);
    this.childFrame = {
      locatorCalls: 0,
      framesCalls: 0,
      url: () => "https://third-party.invalid/embed",
      locator: () => {
        this.childFrame.locatorCalls += 1;
        return new MainDocLocator(this.mainFrameObj, MAIN_DOCUMENT_TEXT_SELECTOR, -1);
      },
      isDetached: () => false,
      parentFrame: () => this.mainFrameObj,
    };
  }

  url(): string {
    return this.#url;
  }

  isClosed(): boolean {
    return this.closed;
  }

  mainFrame(): MainDocFrame {
    return this.frameOverride ?? this.mainFrameObj;
  }

  frames(): unknown[] {
    this.framesCalls += 1;
    return [this.mainFrame(), this.childFrame];
  }

  setUrl(url: string): void {
    this.#url = url;
    this.mainFrameObj.urlValue = url;
  }

  setContent(texts: string[], links: FakeLink[] = []): void {
    this.mainFrameObj.texts = [...texts];
    this.mainFrameObj.links = links.map((link) => ({ ...link }));
  }

  emitFrameNavigation(frame: MainDocFrame = this.mainFrameObj): void {
    for (const listener of [...(this.listeners.get("framenavigated") ?? [])]) listener(frame);
  }

  emitClose(): void {
    this.closed = true;
    for (const listener of [...(this.listeners.get("close") ?? [])]) listener();
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.onCalls += 1;
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    this.offCalls += 1;
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  async goto(url: string, options: Record<string, unknown> = {}): Promise<void> {
    this.gotoCount += 1;
    this.gotoOptions.push({ ...options });
    if (this.gotoImpl) {
      await this.gotoImpl(url, options, this);
      return;
    }
    this.setUrl(url);
    const content = this.contentByUrl.get(url);
    if (content) this.setContent(content.texts, content.links);
    this.emitFrameNavigation(this.mainFrameObj);
  }

  async ariaSnapshotJSON(): Promise<unknown> {
    this.ariaCalls += 1;
    return [{ role: "main", children: [{ role: "iframe", name: "THIRD_PARTY_MARKER" }] }];
  }

  getByRef(ref: string): unknown {
    this.getByRefCalls += 1;
    return { ref };
  }

  async screenshot(): Promise<Uint8Array> {
    this.screenshotCalls += 1;
    return Buffer.from("PNGDATA");
  }

  async close(_options?: { runBeforeUnload?: boolean }): Promise<void> {
    this.closeCalls += 1;
    this.closed = true;
  }
}

class MainDocBrowser {
  readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  onCalls = 0;
  offCalls = 0;
  closeCalls = 0;
  newContextCalls = 0;
  newPageCalls = 0;
  contextsCalls = 0;

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.onCalls += 1;
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    this.offCalls += 1;
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emitDisconnected(): void {
    for (const listener of [...(this.listeners.get("disconnected") ?? [])]) listener(this);
  }

  async close(): Promise<never> {
    this.closeCalls += 1;
    throw new Error("browser close must not be called");
  }

  async newContext(): Promise<never> {
    this.newContextCalls += 1;
    throw new Error("new context must not be called");
  }

  async newPage(): Promise<never> {
    this.newPageCalls += 1;
    throw new Error("browser newPage must not be called");
  }

  contexts(): never {
    this.contextsCalls += 1;
    throw new Error("browser contexts must not be called");
  }
}

class MainDocContext {
  readonly pagesCreated: MainDocPage[] = [];
  readonly pageFactory: () => MainDocPage;
  newPageCalls = 0;
  routeCalls = 0;
  onCalls = 0;
  offCalls = 0;
  pagesCalls = 0;
  closeCalls = 0;
  newContextCalls = 0;

  constructor(pageFactory: () => MainDocPage) {
    this.pageFactory = pageFactory;
  }

  async newPage(): Promise<MainDocPage> {
    this.newPageCalls += 1;
    const page = this.pageFactory();
    this.pagesCreated.push(page);
    return page;
  }

  route(): never {
    this.routeCalls += 1;
    throw new Error("shared context route must not be called");
  }

  on(): never {
    this.onCalls += 1;
    throw new Error("shared context listener must not be called");
  }

  off(): never {
    this.offCalls += 1;
    throw new Error("shared context listener removal must not be called");
  }

  pages(): never {
    this.pagesCalls += 1;
    throw new Error("shared context page enumeration must not be called");
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    throw new Error("shared context close must not be called");
  }

  async newContext(): Promise<never> {
    this.newContextCalls += 1;
    throw new Error("shared context newContext must not be called");
  }
}

interface MainSessionFixture {
  browser: MainDocBrowser;
  context: MainDocContext;
  page: MainDocPage;
  driver: Awaited<ReturnType<typeof openPlaywrightDriverSession>>;
  engine: NativeSessionEngine;
  session: Awaited<ReturnType<NativeSessionEngine["createSession"]>>;
  audits: NativeAuditRecord[];
  getDetachCalls(): number;
}

async function createMainSession(
  policyInput: unknown = MAIN_POLICY_INPUT,
): Promise<MainSessionFixture> {
  const browser = new MainDocBrowser();
  const page = new MainDocPage("pwpage_main_1");
  const context = new MainDocContext(() => page);
  const audits: NativeAuditRecord[] = [];
  let detachCalls = 0;
  const driver = await openPlaywrightDriverSession({
    policy: policyInput,
    connection: {
      browser: browser as unknown as Browser,
      detach: async () => {
        detachCalls += 1;
      },
    },
    context: context as unknown as BrowserContext,
  });
  const engine = new NativeSessionEngine({
    driver,
    onAudit: (record) => audits.push(record),
  });
  const session = await engine.createSession({ policy: policyInput });
  return {
    browser,
    context,
    page,
    driver,
    engine,
    session,
    audits,
    getDetachCalls: () => detachCalls,
  };
}

function fakePi(): {
  pi: ExtensionAPI;
  tools: Map<string, { name: string; execute: (...args: any[]) => Promise<any> }>;
} {
  const tools = new Map<string, { name: string; execute: (...args: any[]) => Promise<any> }>();
  const pi = {
    registerTool(definition: { name: string; execute: (...args: any[]) => Promise<any> }) {
      tools.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

async function expectSessionCode(promise: Promise<unknown>, code: string): Promise<NativeSessionError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof NativeSessionError, `expected NativeSessionError(${code})`);
  assert.equal(caught.code, code);
  return caught;
}

test("main-document Playwright driver/session/tool reads approved main frame only and ignores third-party frames", async () => {
  const fixture = await createMainSession();
  const { page, driver, session, audits } = fixture;
  try {
    assert.deepEqual([...driver.mainDocumentCapabilities ?? []], ["read_main_document"]);
    assert.deepEqual([...driver.actionContentCapabilities], [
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
    ]);
    assert.deepEqual(
      createNativeToolDefinitions(session).map((definition) => definition.name),
      [MAIN_DOCUMENT_TOOL_NAME],
    );
    page.contentByUrl.set(ALLOWED_URL, {
      texts: [
        "Main Heading",
        "Main paragraph with token=SECRET_TEXT_VALUE and https://denied.invalid/p?token=SECRET_TEXT_URL",
        "Main paragraph two",
      ],
      links: [
        { href: "/post/1?utm=keep&token=SECRET_LINK&email=SECRET_EMAIL#frag", text: "Post one" },
        { href: "https://denied.invalid/steal?token=SECRET_DENIED", text: "Denied link SECRET_DENIED_TEXT" },
        { href: "https://blocked.fixture.invalid/x", text: "Blocked link" },
        { href: "javascript:alert('SECRET_JS')", text: "Script link" },
        { href: "/post/1?utm=keep&token=SECRET_LINK", text: "Duplicate post" },
        { href: "/post/2", text: "Post two" },
      ],
    });
    // A third-party iframe would expose a marker if ever read; it must not be.
    page.setContent([], []);
    const tab = session.ownedTabs()[0];
    assert.ok(tab);
    const first = await session.readMainDocument({ url: ALLOWED_URL });
    assert.equal(first.tabId, tab.id);
    assert.equal(first.generation, 1);
    assert.equal(first.source, ALLOWED_URL);
    assert.match(first.text, /Main Heading/);
    assert.match(first.text, /Main paragraph two/);
    assert.equal(first.text.includes("THIRD_PARTY_MARKER"), false);
    assert.equal(JSON.stringify(first).includes("SECRET"), false);
    assert.equal(JSON.stringify(first).includes("ref="), false);
    assert.deepEqual(first.links, [
      { text: "Post one", url: "https://www.fixture.invalid/post/1?utm=keep" },
      { text: "Post two", url: "https://www.fixture.invalid/post/2" },
    ]);
    assert.equal(first.truncated, false);
    assert.equal(first.bytes <= 16_384, true);
    assert.equal(page.gotoCount, 1);
    assert.equal(page.gotoOptions[0]?.waitUntil, "domcontentloaded");
    assert.equal(page.gotoOptions[0]?.timeout, MAIN_DOCUMENT_READ_DEFAULTS.navigationTimeoutMs);
    assert.equal(page.framesCalls, 0, "child frames are never enumerated");
    assert.equal(page.childFrame.locatorCalls, 0, "third-party frame is never read");
    assert.equal(page.childFrame.framesCalls, 0);
    assert.equal(page.ariaCalls, 0, "AI snapshots including iframe content are never used");
    assert.equal(page.getByRefCalls, 0);
    assert.equal(page.screenshotCalls, 0);
    assert.deepEqual(
      [...new Set(page.mainFrameObj.selectors)],
      [MAIN_DOCUMENT_TEXT_SELECTOR, MAIN_DOCUMENT_LINK_SELECTOR],
    );

    // Re-read the current approved page without navigating.
    const current = await session.readMainDocument();
    assert.equal(page.gotoCount, 1);
    assert.equal(current.source, ALLOWED_URL);
    assert.equal(current.generation, 1);

    // Strict and normal action/content grants are denied in main-document mode.
    await expectSessionCode(session.navigate(tab.id, ALLOWED_URL), "policy_denied");
    await expectSessionCode(session.snapshot(), "policy_denied");
    await expectSessionCode(session.click({ ref: "r1" }), "policy_denied");
    await expectSessionCode(session.type({ ref: "r1", text: "x" }), "policy_denied");
    await expectSessionCode(session.select({ ref: "r1", values: ["x"] }), "policy_denied");
    await expectSessionCode(session.screenshot(), "policy_denied");
    await expectSessionCode(session.back(tab.id), "policy_denied");
    assert.equal(page.screenshotCalls, 0);
    assert.equal(page.gotoCount, 1);

    const { pi, tools } = fakePi();
    registerNativeTools(pi, session);
    assert.deepEqual([...tools.keys()], [MAIN_DOCUMENT_TOOL_NAME]);
    const allowedTool = await tools.get(MAIN_DOCUMENT_TOOL_NAME)!.execute(
      "call-1",
      { url: ALLOWED_URL },
      undefined,
    );
    assert.equal(allowedTool.isError, undefined);
    const payload = JSON.parse(allowedTool.content[0].text) as Record<string, any>;
    assert.equal(payload.status, "ok");
    assert.equal(payload.scope, "main-document-only");
    assert.equal(payload.source, ALLOWED_URL);
    assert.equal(payload.truncated, false);
    assert.equal(payload.links.length, 2);
    assert.equal(allowedTool.content[0].text.includes("SECRET"), false);
    assert.equal(allowedTool.content[0].text.includes("THIRD_PARTY_MARKER"), false);
    assert.equal(Buffer.byteLength(allowedTool.content[0].text, "utf8"), allowedTool.details.bytes);
    assert.equal("snapshotId" in allowedTool.details, false);
    assert.equal("ref" in allowedTool.details, false);
    assert.equal("nextCursor" in allowedTool.details, false);
    assert.equal(allowedTool.details.text, payload.text);
    assert.equal(allowedTool.details.links.length, 2);

    const invalidArg = await tools.get(MAIN_DOCUMENT_TOOL_NAME)!.execute(
      "call-2",
      { selector: "#secret" },
      undefined,
    );
    assert.equal(invalidArg.isError, true);
    assert.equal(invalidArg.details.error.code, "invalid_configuration");

    const deniedTool = await tools.get(MAIN_DOCUMENT_TOOL_NAME)!.execute(
      "call-3",
      { url: "https://denied.invalid/doc?token=SECRET_TOOL_URL" },
      undefined,
    );
    assert.equal(deniedTool.isError, true);
    assert.equal(deniedTool.details.error.code, "policy_denied");
    assert.equal(JSON.stringify(deniedTool.details).includes("SECRET"), false);
    assert.equal(page.gotoCount, 2, "denied target never dispatches navigation");

    const readAudits = audits.filter((record) => record.operation === "read_main_document");
    assert.ok(readAudits.length >= 2);
    for (const record of readAudits) {
      assert.equal(JSON.stringify(record).includes("SECRET"), false);
      assert.equal(JSON.stringify(record).includes("fixture.invalid"), false);
      assert.equal(record.operation.length <= 32, true);
    }

    const report = await session.close();
    assert.equal(report.closed, 1);
    assert.equal(page.closeCalls, 1);
    engineCleanup(fixture);
  } finally {
    fixture.engine.dispose();
    fixture.driver.dispose();
  }
});

function engineCleanup(fixture: MainSessionFixture): void {
  fixture.driver.dispose();
  fixture.engine.dispose();
}

test("main-document mode fails closed on denied targets, races, unknown identity, raw errors and pause handback", async () => {
  const fixture = await createMainSession();
  const { page, session } = fixture;
  try {
    page.contentByUrl.set(ALLOWED_URL, { texts: ["Approved content"], links: [] });
    const tab = session.ownedTabs()[0];
    assert.ok(tab);

    const blankDenied = await expectSessionCode(session.readMainDocument(), "policy_denied");
    assert.equal(JSON.stringify(blankDenied).includes("about:blank"), false);
    const deniedTarget = await expectSessionCode(
      session.readMainDocument({ url: "https://denied.invalid/doc?token=SECRET_DENIED_URL" }),
      "policy_denied",
    );
    assert.equal(JSON.stringify(deniedTarget).includes("SECRET"), false);
    assert.equal(page.gotoCount, 0);

    const first = await session.readMainDocument({ url: ALLOWED_URL });
    assert.equal(first.text, "Approved content");
    assert.equal(page.gotoCount, 1);

    // Denied current URL is rejected before reading.
    page.setUrl("https://denied.invalid/human?token=SECRET_CURRENT");
    const deniedCurrent = await expectSessionCode(session.readMainDocument(), "policy_denied");
    assert.equal(JSON.stringify(deniedCurrent).includes("SECRET"), false);
    const readsBefore = page.mainFrameObj.textContentCalls;
    assert.equal(page.mainFrameObj.textContentCalls, readsBefore);

    page.setUrl(ALLOWED_URL);
    page.setContent(["Approved content"], []);
    assert.equal((await session.readMainDocument()).text, "Approved content");

    // Same-URL main navigation during read invalidates and returns no content.
    page.mainFrameObj.onText = (selector) => {
      if (selector === MAIN_DOCUMENT_TEXT_SELECTOR) {
        page.mainFrameObj.onText = undefined;
        page.emitFrameNavigation();
      }
    };
    const sameUrlRace = await expectSessionCode(session.readMainDocument(), "main_document_changed");
    assert.equal(sameUrlRace.message.includes("SECRET"), false);
    page.mainFrameObj.onText = undefined;
    assert.equal((await session.readMainDocument()).text, "Approved content");

    // Unobserved URL change to a denied origin fails closed before output.
    page.mainFrameObj.onText = () => {
      page.mainFrameObj.onText = undefined;
      page.setUrl("https://denied.invalid/race?token=SECRET");
    };
    const deniedRace = await expectSessionCode(session.readMainDocument(), "policy_denied");
    assert.equal(JSON.stringify(deniedRace).includes("SECRET"), false);
    page.setUrl(ALLOWED_URL);
    page.setContent(["Approved content"], []);

    // Unknown/replaced main-frame identity mid-read fails closed.
    page.mainFrameObj.onText = () => {
      page.mainFrameObj.onText = undefined;
      const replacement = new MainDocFrame(page, ALLOWED_URL);
      replacement.texts = ["THIRD_PARTY_MARKER"];
      page.frameOverride = replacement;
    };
    await expectSessionCode(session.readMainDocument(), "ownership_lost");
    page.frameOverride = null;
    page.setUrl(ALLOWED_URL);
    page.setContent(["Approved content"], []);

    // Raw frame failures never leak error text or page content.
    page.mainFrameObj.onCount = () => {
      page.mainFrameObj.onCount = undefined;
      throw new Error("SECRET_RAW_FRAME_ERROR");
    };
    const rawError = await expectSessionCode(session.readMainDocument(), "unexpected_error");
    assert.equal(JSON.stringify(rawError).includes("SECRET"), false);

    // Pause denies reads without touching the page; handback revalidates main URL.
    await session.pause();
    const readsAtPause = page.mainFrameObj.countCalls;
    await expectSessionCode(session.readMainDocument(), "policy_denied");
    assert.equal(page.mainFrameObj.countCalls, readsAtPause);
    page.setUrl("https://denied.invalid/handback");
    const badResume = await expectSessionCode(session.resume(), "policy_denied");
    assert.equal(JSON.stringify(badResume).includes("denied.invalid"), false);
    assert.equal(session.state, "paused");
    page.setUrl(ALLOWED_URL);
    page.setContent(["Approved content"], []);
    await session.resume();
    assert.equal(session.state, "active");
    assert.equal((await session.readMainDocument()).text, "Approved content");

    // Directly closing/losing the owned page before a read fails closed.
    const cleanupDriver = await createMainSession();
    cleanupDriver.page.setUrl(ALLOWED_URL);
    cleanupDriver.page.setContent(["Approved content"], []);
    cleanupDriver.driver.dispose();
    cleanupDriver.page.closed = true;
    await expectSessionCode(cleanupDriver.session.readMainDocument(), "ownership_lost");
    cleanupDriver.session.close().catch(() => undefined);

    const report = await session.close();
    assert.equal(report.closed, 1);
    assert.equal(page.closeCalls, 1);
  } finally {
    fixture.engine.dispose();
    fixture.driver.dispose();
  }
});

test("main-document mode bounds output and truncates long text and links safely", async () => {
  const policyInput = { ...MAIN_POLICY_INPUT, maxOutputBytes: 256 };
  const fixture = await createMainSession(policyInput);
  const { page, session } = fixture;
  try {
    page.contentByUrl.set(ALLOWED_URL, {
      texts: Array.from({ length: 12 }, (_, index) => `Paragraph ${index} ${"x".repeat(120)}`),
      links: Array.from({ length: 10 }, (_, index) => ({
        href: `/post/${index}?token=SECRET_${index}`,
        text: `Link ${index} ${"y".repeat(80)}`,
      })),
    });
    const result = await session.readMainDocument({ url: ALLOWED_URL });
    assert.equal(result.bytes <= 256, true);
    assert.equal(result.truncated, true);
    const payload = serializeMainDocumentPayload(
      result.source,
      result.text,
      result.links,
      result.truncated,
    );
    assert.equal(payload.bytes, result.bytes);
    assert.equal(payload.bytes <= 256, true);
    assert.equal(payload.payload.includes("SECRET"), false);
    assert.equal(JSON.parse(payload.payload).status, "ok");
    assert.equal(result.links.length <= MAIN_DOCUMENT_READ_DEFAULTS.maxLinks, true);

    const tiny = mainPolicy({ maxOutputBytes: 128 });
    const bounded = boundMainDocumentExtraction(tiny, {
      url: ALLOWED_URL,
      text: "z".repeat(500),
      links: [
        { text: "One", url: "https://www.fixture.invalid/1" },
        { text: "Two", url: "https://www.fixture.invalid/2" },
      ],
      truncated: false,
    });
    assert.equal(bounded.bytes <= 128, true);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.payload.includes("z".repeat(200)), false);

    const { pi, tools } = fakePi();
    registerNativeTools(pi, session);
    const toolResult = await tools.get(MAIN_DOCUMENT_TOOL_NAME)!.execute(
      "bounded-call",
      { url: ALLOWED_URL },
      undefined,
    );
    assert.equal(toolResult.isError, undefined);
    assert.equal(Buffer.byteLength(toolResult.content[0].text, "utf8") <= 256, true);
    assert.equal(toolResult.details.truncated, true);
    assert.equal(toolResult.content[0].text.includes("SECRET"), false);

    const report = await session.close();
    assert.equal(report.closed, 1);
  } finally {
    fixture.engine.dispose();
    fixture.driver.dispose();
  }
});

test("main-document child policy permits only the read tool and rejects mixed grants before open", async () => {
  const valid = validateNativeChildPolicy(MAIN_POLICY_INPUT);
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.policy.mainDocumentOnly, true);
  assert.deepEqual(permittedNativeChildToolNames(MAIN_POLICY_INPUT), [MAIN_DOCUMENT_TOOL_NAME]);
  assert.equal(Object.values(NATIVE_TOOL_NAMES).includes(MAIN_DOCUMENT_TOOL_NAME as never), false);

  const mixed = validateNativeChildPolicy({
    ...MAIN_POLICY_INPUT,
    capabilities: ["read_main_document", "click"],
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.ok ? null : mixed.code, "unsupported_capability");
  const missingUrls = validateNativeChildPolicy({
    ...MAIN_POLICY_INPUT,
    capabilities: ["read_main_document"],
    allowedMainDocumentUrls: undefined,
  });
  assert.equal(missingUrls.ok, false);
  assert.equal(missingUrls.ok ? null : missingUrls.code, "invalid_configuration");

  const fixture = await createMainSession();
  try {
    const definitions = createPermittedNativeChildToolDefinitions(fixture.session);
    assert.deepEqual(definitions.map((definition) => definition.name), [MAIN_DOCUMENT_TOOL_NAME]);
    assert.deepEqual(
      createPermittedNativeChildToolDefinitions(fixture.session, {
        capabilities: ["navigate"],
        allowedOrigins: ["https://*.fixture.invalid"],
        enforcementMode: "action-content",
      }),
      [],
    );
    let opens = 0;
    let blocked: string[] = [];
    const extension = createNativeChildExtension({
      agent: {
        agentName: "main-doc-fixture",
        agentFile: "/tmp/main-doc-fixture.md",
        agentDir: "/tmp/main-doc-fixture",
        runId: "run",
        childId: "child",
        memory: {
          enabled: false,
          dir: "/tmp/main-doc-fixture/memory",
          maxIndexBytes: 8192,
          maxReadBytes: 32768,
          maxWriteBytes: 8192,
          maxFileBytes: 262144,
          maxFiles: 200,
          maxPromptBytes: 12288,
        },
        browser: null,
        warnings: [],
      } satisfies LoadedAgent,
      policy: MAIN_POLICY_INPUT,
      async openResources() {
        opens += 1;
        throw new Error("not used");
      },
      onActivationBlocked(message) {
        blocked.push(message);
      },
    });
    assert.equal(typeof extension, "function");
    assert.equal(opens, 0);
    assert.equal(blocked.length, 0);

    const invalidExtension = createNativeChildExtension({
      agent: {
        agentName: "main-doc-fixture",
        agentFile: "/tmp/main-doc-fixture.md",
        agentDir: "/tmp/main-doc-fixture",
        runId: "run",
        childId: "child",
        memory: {
          enabled: false,
          dir: "/tmp/main-doc-fixture/memory",
          maxIndexBytes: 8192,
          maxReadBytes: 32768,
          maxWriteBytes: 8192,
          maxFileBytes: 262144,
          maxFiles: 200,
          maxPromptBytes: 12288,
        },
        browser: null,
        warnings: [],
      } satisfies LoadedAgent,
      policy: { ...MAIN_POLICY_INPUT, capabilities: ["read_main_document", "screenshot"] },
      async openResources() {
        opens += 1;
        throw new Error("not used");
      },
      onActivationBlocked(message) {
        blocked.push(message);
      },
    });
    assert.equal(typeof invalidExtension, "function");
    assert.equal(opens, 0);
  } finally {
    await fixture.session.close();
    fixture.engine.dispose();
    fixture.driver.dispose();
  }
});
