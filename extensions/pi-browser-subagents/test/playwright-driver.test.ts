import assert from "node:assert/strict";
import test from "node:test";

import type { Browser, BrowserContext, Page } from "playwright-core";

import {
  assertPlaywrightDriverSupported,
  assessPlaywrightPerPageEnforcement,
  openPlaywrightDriverSession,
  PLAYWRIGHT_ACTION_CONTENT_CAPABILITIES,
  PLAYWRIGHT_ACTION_CONTENT_DEFAULTS,
  PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT,
  PLAYWRIGHT_ACTION_CONTENT_LIMITATION,
  PLAYWRIGHT_DRIVER_API_PIN,
  PLAYWRIGHT_DRIVER_DEFAULTS,
  PLAYWRIGHT_ENFORCEMENT_LIMITATIONS,
  PLAYWRIGHT_PER_PAGE_ASSESSMENT,
  PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
  PlaywrightConnectionLifecycle,
  PlaywrightOwnedPageHandle,
  PlaywrightOwnedPageRegistry,
  PlaywrightSessionDriver,
  preflightPlaywrightDriver,
  type PlaywrightConnectionHost,
  type PlaywrightDriverOpenOptions,
} from "../src/native/playwright-driver.ts";
import type { NativePageHandle } from "../src/native/ownership.ts";
import {
  NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS,
  normalizeNativePolicy,
  type NormalizedNativePolicy,
} from "../src/native/policy.ts";
import {
  NativeSessionEngine,
  NativeSessionError,
  type DriverFaultKind,
  type DriverOperationResult,
  type NativeAuditRecord,
  type NativeSession,
  type SessionDriver,
} from "../src/native/session.ts";
import type { SnapshotPage } from "../src/native/snapshot.ts";

const ALL_ENFORCEMENT_KEYS = [
  "preRequestNavigation",
  "preRequestRedirects",
  "preRequestFrames",
  "preRequestPopupInitial",
  "historyDestinationCheck",
  "popupOpenerVerification",
] as const;

function policyInput(
  overrides: Partial<{ capabilities: string[]; allowedOrigins: string[] }> = {},
): { capabilities: string[]; allowedOrigins: string[] } {
  return {
    capabilities: overrides.capabilities ?? ["navigate", "history", "frames", "popups"],
    allowedOrigins: overrides.allowedOrigins ?? ["https://*.fixture.invalid"],
  };
}

class FakePage {
  readonly urlValue: string;
  closed = false;
  readonly calls = {
    close: 0,
    route: 0,
    on: 0,
    off: 0,
    ariaSnapshotJSON: 0,
    getByRef: 0,
  };
  closeError: Error | null = null;

  constructor(urlValue = "about:blank") {
    this.urlValue = urlValue;
  }

  isClosed(): boolean {
    return this.closed;
  }

  url(): string {
    return this.urlValue;
  }

  async close(_options?: { runBeforeUnload?: boolean }): Promise<void> {
    this.calls.close += 1;
    if (this.closeError) throw this.closeError;
    this.closed = true;
  }

  async route(): Promise<void> {
    this.calls.route += 1;
    throw new Error("synthetic page route hook must not be called");
  }

  on(): unknown {
    this.calls.on += 1;
    throw new Error("synthetic page listener must not be called");
  }

  off(): unknown {
    this.calls.off += 1;
    throw new Error("synthetic page listener must not be called");
  }

  async ariaSnapshotJSON(): Promise<unknown> {
    this.calls.ariaSnapshotJSON += 1;
    return [];
  }

  getByRef(ref: string): { ref: string } {
    this.calls.getByRef += 1;
    return { ref };
  }
}

class FakeContext {
  readonly created: FakePage[] = [];
  readonly queue: Array<() => Promise<unknown>> = [];
  readonly peerPage = new FakePage("https://peer.fixture.invalid/peer?secret=SECRET_PEER_QUERY");
  newPageCalls = 0;
  routeCalls = 0;
  onCalls = 0;
  offCalls = 0;
  pagesCalls = 0;
  closeCalls = 0;
  newContextCalls = 0;

  async newPage(): Promise<unknown> {
    this.newPageCalls += 1;
    const next = this.queue.shift();
    if (next) return await next();
    const page = new FakePage("about:blank");
    this.created.push(page);
    return page;
  }

  route(): never {
    this.routeCalls += 1;
    throw new Error("shared context route hook must not be called");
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
    throw new Error("shared context creation must not be called");
  }
}

class FakeBrowser {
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

  async close(): Promise<void> {
    this.closeCalls += 1;
    throw new Error("browser shutdown must not be called");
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
    throw new Error("browser contexts enumeration must not be called");
  }
}

function makeHost(
  browser: FakeBrowser,
  detach: (options?: { timeoutMs?: number }) => Promise<void>,
): PlaywrightConnectionHost {
  return {
    browser: browser as unknown as Browser,
    detach,
  } as unknown as PlaywrightConnectionHost;
}

function makeUnsupportedDriver(onCreate: () => void): SessionDriver {
  const blocked: DriverOperationResult = { status: "blocked", code: "unsupported_enforcement" };
  return {
    enforcement: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
    async createFreshPage() {
      onCreate();
      throw new Error("createFreshPage must not be called");
    },
    verifyPage() {
      return false;
    },
    installPageGuard() {
      return { dispose: () => undefined };
    },
    installPopupListener() {
      return () => undefined;
    },
    async navigate() {
      return blocked;
    },
    async goBack() {
      return blocked;
    },
    async goForward() {
      return blocked;
    },
    async peekHistory() {
      return null;
    },
    onFault() {
      return () => undefined;
    },
  };
}

test("assesses per-page Playwright enforcement honestly and ignores override flags", () => {
  const assessment = assessPlaywrightPerPageEnforcement();
  assert.equal(PLAYWRIGHT_DRIVER_API_PIN, "1.66.0-alpha-2026-11-18");
  assert.equal(assessment, PLAYWRIGHT_PER_PAGE_ASSESSMENT);
  assert.equal(assessment.playwrightCorePin, PLAYWRIGHT_DRIVER_API_PIN);
  assert.equal(assessment.usesSharedContextHooks, false);
  assert.equal(assessment.usesRawCdp, false);
  assert.equal(assessment.adoptsExistingPages, false);
  assert.equal(Object.isFrozen(assessment), true);
  assert.equal(Object.isFrozen(PLAYWRIGHT_PER_PAGE_ENFORCEMENT), true);
  assert.equal(Object.isFrozen(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS), true);
  assert.deepEqual([...assessment.unsupportedEnforcement], [...ALL_ENFORCEMENT_KEYS]);
  assert.equal(PLAYWRIGHT_DRIVER_DEFAULTS.pageIdentityPrefix, "pwpage_");

  for (const key of ALL_ENFORCEMENT_KEYS) {
    assert.equal(PLAYWRIGHT_PER_PAGE_ENFORCEMENT[key], false, `${key} must not claim support`);
    assert.equal(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS[key].supported, false);
    assert.ok(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS[key].limitation.length > 0);
    assert.match(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS[key].citation, /types\.d\.ts/);
  }
  assert.match(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS.preRequestRedirects.limitation, /redirect/);
  assert.match(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS.preRequestFrames.limitation, /Frame has no route/);
  assert.match(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS.preRequestPopupInitial.limitation, /first request of a popup/);
  assert.match(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS.preRequestPopupInitial.limitation, /shared-context hook/);
  assert.match(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS.historyDestinationCheck.limitation, /history destination/);
  assert.match(PLAYWRIGHT_ENFORCEMENT_LIMITATIONS.preRequestNavigation.limitation, /Service Worker/);

  const preflight = preflightPlaywrightDriver(policyInput());
  assert.equal(preflight.ok, false);
  if (preflight.ok) assert.fail("per-page preflight must refuse");
  assert.equal(preflight.code, "unsupported_enforcement");
  assert.deepEqual([...preflight.missing], [...ALL_ENFORCEMENT_KEYS]);
  assert.equal(preflight.required?.preRequestPopupInitial, true);
  assert.equal(preflight.message.includes("fixture.invalid"), false);
  assert.equal(preflight.issues.length, 0);
  assert.equal(preflight.policy?.allowedOrigins[0], "https://*.fixture.invalid");

  const noHistory = preflightPlaywrightDriver(policyInput({ capabilities: ["navigate"] }));
  assert.equal(noHistory.ok, false);
  if (!noHistory.ok) {
    assert.deepEqual(
      [...noHistory.missing],
      [
        "preRequestNavigation",
        "preRequestRedirects",
        "preRequestFrames",
        "preRequestPopupInitial",
        "popupOpenerVerification",
      ],
    );
  }

  const overrideFields = preflightPlaywrightDriver({
    ...policyInput(),
    enforcement: Object.fromEntries(ALL_ENFORCEMENT_KEYS.map((key) => [key, true])),
    support: Object.fromEntries(ALL_ENFORCEMENT_KEYS.map((key) => [key, true])),
    allowUnsupportedEnforcement: true,
    unsafeOverride: true,
  });
  assert.equal(overrideFields.ok, false);
  if (!overrideFields.ok) assert.equal(overrideFields.code, "unsupported_enforcement");

  const unsupportedCapability = preflightPlaywrightDriver({
    capabilities: ["evaluate"],
    allowedOrigins: ["https://*.fixture.invalid"],
  });
  assert.equal(unsupportedCapability.ok, false);
  if (!unsupportedCapability.ok) assert.equal(unsupportedCapability.code, "unsupported_capability");

  const invalidPolicy = preflightPlaywrightDriver({
    capabilities: ["navigate"],
    allowedOrigins: ["not-an-origin-SECRET"],
  });
  assert.equal(invalidPolicy.ok, false);
  if (!invalidPolicy.ok) {
    assert.equal(invalidPolicy.code, "invalid_configuration");
    assert.equal(invalidPolicy.message.includes("SECRET"), false);
  }

  assert.throws(
    () => assertPlaywrightDriverSupported(policyInput()),
    (error: unknown) => error instanceof NativeSessionError && error.code === "unsupported_enforcement",
  );
});

test("refuses unsupported sessions before creating pages, hooks or touching connection resources", async () => {
  const browser = new FakeBrowser();
  const context = new FakeContext();
  const peerPage = context.peerPage;
  let detachCalls = 0;
  const connection = makeHost(browser, async () => {
    detachCalls += 1;
    throw new Error("detach must not be called during refused setup");
  });
  const options: PlaywrightDriverOpenOptions = {
    policy: policyInput(),
    connection,
    context: context as unknown as BrowserContext,
  };

  await assert.rejects(
    openPlaywrightDriverSession(options),
    (error: unknown) => error instanceof NativeSessionError && error.code === "unsupported_enforcement",
  );

  assert.equal(browser.onCalls, 0);
  assert.equal(browser.offCalls, 0);
  assert.equal(browser.closeCalls, 0);
  assert.equal(browser.newContextCalls, 0);
  assert.equal(browser.newPageCalls, 0);
  assert.equal(browser.contextsCalls, 0);
  assert.equal(context.newPageCalls, 0);
  assert.equal(context.routeCalls, 0);
  assert.equal(context.onCalls, 0);
  assert.equal(context.offCalls, 0);
  assert.equal(context.pagesCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(context.newContextCalls, 0);
  assert.equal(peerPage.calls.close, 0);
  assert.equal(peerPage.calls.route, 0);
  assert.equal(peerPage.calls.on, 0);
  assert.equal(detachCalls, 0);

  await assert.rejects(
    openPlaywrightDriverSession({ ...options, policy: "invalid" }),
    (error: unknown) => error instanceof NativeSessionError && error.code === "invalid_configuration",
  );
  await assert.rejects(
    openPlaywrightDriverSession(null as unknown as PlaywrightDriverOpenOptions),
    (error: unknown) => error instanceof NativeSessionError && error.code === "invalid_configuration",
  );
  assert.equal(browser.onCalls, 0);
  assert.equal(context.newPageCalls, 0);
  assert.equal(detachCalls, 0);

  let createCalls = 0;
  const engine = new NativeSessionEngine({ driver: makeUnsupportedDriver(() => (createCalls += 1)) });
  await assert.rejects(
    engine.createSession({ policy: options.policy }),
    (error: unknown) => error instanceof NativeSessionError && error.code === "unsupported_enforcement",
  );
  assert.equal(createCalls, 0);
  engine.dispose();
});

test("fresh owned page primitive tracks opaque identity and never adopts or closes peer pages", async () => {
  const context = new FakeContext();
  const peerPage = context.peerPage;
  const registry = new PlaywrightOwnedPageRegistry(context as unknown as BrowserContext);
  const fresh = await registry.createFreshPage();
  assert.ok(fresh.page instanceof PlaywrightOwnedPageHandle);
  const handle = fresh.page;
  const createdPage = context.created[0];
  assert.ok(createdPage);
  assert.equal(handle.page, createdPage);
  assert.match(fresh.identity, /^pwpage_[0-9a-f-]+$/);
  assert.equal(fresh.identity.includes("fixture"), false);
  assert.equal(handle.snapshotSource(), createdPage);
  assert.equal(registry.verifyPage(handle, fresh.identity), true);
  assert.equal(registry.verifyPage(handle, "wrong_identity"), false);
  assert.equal(registry.verifyPage(peerPage as unknown as NativePageHandle, fresh.identity), false);
  assert.equal(registry.isOwnedHandle(handle), true);
  assert.equal(registry.isOwnedHandle(peerPage as unknown as NativePageHandle), false);
  assert.equal(registry.getSnapshotSource(handle), createdPage);
  assert.equal(registry.getSnapshotSource(peerPage as unknown as NativePageHandle), null);

  assert.equal(context.newPageCalls, 1);
  assert.equal(context.routeCalls, 0);
  assert.equal(context.onCalls, 0);
  assert.equal(context.offCalls, 0);
  assert.equal(context.pagesCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(context.newContextCalls, 0);
  assert.equal(peerPage.calls.close, 0);
  assert.equal(peerPage.calls.route, 0);
  assert.equal(peerPage.calls.on, 0);

  await handle.close({ runBeforeUnload: false });
  assert.equal(createdPage.calls.close, 1);
  assert.equal(peerPage.calls.close, 0);
  assert.equal(registry.verifyPage(handle, fresh.identity), false);
  assert.equal(registry.getSnapshotSource(handle), null);

  const fresh2 = await registry.createFreshPage();
  assert.notEqual(fresh2.identity, fresh.identity);
  assert.equal(registry.verifyPage(fresh2.page, fresh2.identity), true);
  const secondPage = context.created[1];
  assert.ok(secondPage);
  await fresh2.page.close();
  assert.equal(secondPage.calls.close, 1);
  assert.equal(peerPage.calls.close, 0);

  // A context returning an already-seen page must be rejected, not adopted or closed again.
  context.queue.push(async () => createdPage);
  await assert.rejects(
    registry.createFreshPage(),
    (error: unknown) => error instanceof NativeSessionError && error.code === "ownership_lost",
  );
  assert.equal(createdPage.calls.close, 1);
  assert.equal(peerPage.calls.close, 0);

  // Wrapping an unowned peer page does not make it verifiable or touch it.
  const claimedPeer = new PlaywrightOwnedPageHandle(peerPage as unknown as Page, "peer_claimed");
  assert.equal(registry.verifyPage(claimedPeer, "peer_claimed"), false);
  assert.equal(registry.isOwnedHandle(claimedPeer), false);
  assert.equal(registry.getSnapshotSource(claimedPeer), null);
  assert.equal(peerPage.calls.close, 0);
  assert.equal(peerPage.calls.route, 0);
  assert.equal(peerPage.calls.on, 0);

  // A fresh page that is already closed fails closed; a newPage failure is redacted.
  const closedContext = new FakeContext();
  const closedPage = new FakePage();
  closedPage.closed = true;
  closedContext.queue.push(async () => closedPage);
  const closedRegistry = new PlaywrightOwnedPageRegistry(closedContext as unknown as BrowserContext);
  await assert.rejects(
    closedRegistry.createFreshPage(),
    (error: unknown) => error instanceof NativeSessionError && error.code === "ownership_lost",
  );
  assert.equal(closedPage.calls.close, 0);

  const failingContext = new FakeContext();
  failingContext.queue.push(async () => {
    throw new Error("SECRET_PAGE_CREATION_FAILURE");
  });
  const failingRegistry = new PlaywrightOwnedPageRegistry(failingContext as unknown as BrowserContext);
  await assert.rejects(
    failingRegistry.createFreshPage(),
    (error: unknown) =>
      error instanceof NativeSessionError &&
      error.code === "connection_unavailable" &&
      !error.message.includes("SECRET"),
  );
  assert.equal(failingContext.newPageCalls, 1);
  assert.equal(peerPage.calls.close, 0);
});

test("connection lifecycle observes disconnect and detach without browser shutdown or peer closure", async () => {
  const browser = new FakeBrowser();
  const context = new FakeContext();
  const peerPage = context.peerPage;
  const detachOptions: Array<{ timeoutMs?: number } | undefined> = [];
  const host = makeHost(browser, async (options) => {
    detachOptions.push(options);
  });
  const lifecycle = new PlaywrightConnectionLifecycle(host);

  assert.equal(lifecycle.state, "connected");
  assert.equal(browser.onCalls, 1);
  assert.equal(browser.offCalls, 0);
  assert.equal(browser.closeCalls, 0);
  assert.equal(browser.newContextCalls, 0);
  assert.equal(browser.newPageCalls, 0);
  assert.equal(browser.contextsCalls, 0);
  assert.equal(context.routeCalls, 0);
  assert.equal(context.onCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(peerPage.calls.close, 0);
  assert.equal(peerPage.calls.route, 0);
  assert.equal(peerPage.calls.on, 0);

  const faults: DriverFaultKind[] = [];
  const unsubscribe = lifecycle.onFault((fault) => faults.push(fault));
  browser.emitDisconnected();
  assert.equal(lifecycle.state, "disconnected");
  assert.deepEqual(faults, ["connection_closed"]);
  assert.equal(detachOptions.length, 0);
  assert.equal(browser.closeCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(peerPage.calls.close, 0);
  browser.emitDisconnected();
  assert.deepEqual(faults, ["connection_closed"]);

  await lifecycle.detach({ timeoutMs: 250 });
  assert.equal(lifecycle.state, "detached");
  assert.deepEqual(detachOptions, [{ timeoutMs: 250 }]);
  assert.equal(browser.offCalls, 1);
  assert.equal(browser.closeCalls, 0);
  assert.equal(browser.newContextCalls, 0);
  assert.equal(context.routeCalls, 0);
  assert.equal(context.onCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(peerPage.calls.close, 0);
  assert.equal(peerPage.calls.route, 0);
  assert.equal(peerPage.calls.on, 0);

  await lifecycle.detach({ timeoutMs: 250 });
  assert.equal(detachOptions.length, 1);
  unsubscribe();
  browser.emitDisconnected();
  assert.deepEqual(faults, ["connection_closed"]);

  const secondBrowser = new FakeBrowser();
  const second = new PlaywrightConnectionLifecycle(makeHost(secondBrowser, async () => undefined));
  const secondFaults: DriverFaultKind[] = [];
  const secondUnsubscribe = second.onFault((fault) => secondFaults.push(fault));
  secondUnsubscribe();
  secondBrowser.emitDisconnected();
  assert.equal(second.state, "disconnected");
  assert.deepEqual(secondFaults, []);

  const failingBrowser = new FakeBrowser();
  let failingDetachCalls = 0;
  const failing = new PlaywrightConnectionLifecycle(
    makeHost(failingBrowser, async () => {
      failingDetachCalls += 1;
      throw new Error("SECRET_DETACH_FAILURE");
    }),
  );
  await assert.rejects(
    failing.detach(),
    (error: unknown) =>
      error instanceof NativeSessionError &&
      error.code === "connection_unavailable" &&
      !error.message.includes("SECRET"),
  );
  assert.equal(failing.state, "connected");
  assert.equal(failingDetachCalls, 1);
  assert.equal(failingBrowser.closeCalls, 0);
  failing.dispose();
  assert.equal(failingBrowser.offCalls, 1);
});

class ActionFrame {
  urlValue: string;
  detached = false;
  readonly parent: ActionFrame | null;

  constructor(urlValue: string, parent: ActionFrame | null = null) {
    this.urlValue = urlValue;
    this.parent = parent;
  }

  url(): string {
    return this.urlValue;
  }

  isDetached(): boolean {
    return this.detached;
  }

  parentFrame(): ActionFrame | null {
    return this.parent;
  }
}

type ActionSnapshotNode = {
  role: string;
  name?: string;
  ref?: string;
  children?: ActionSnapshotNode[];
};

type ActionLocatorOptions = {
  type?: "png";
  timeout?: number;
  signal?: AbortSignal;
  fullPage?: boolean;
};

class ActionLocator {
  readonly page: ActionPage;
  readonly rawRef: string;

  constructor(page: ActionPage, rawRef: string) {
    this.page = page;
    this.rawRef = rawRef;
  }

  async ariaSnapshotJSON(_options?: unknown): Promise<unknown> {
    return structuredClone(this.page.snapshotTree);
  }

  async count(): Promise<number> {
    this.page.locatorCountCalls += 1;
    this.page.locatorCountHook?.(this.page, this.rawRef);
    return this.page.locatorCounts.get(this.rawRef) ?? 1;
  }

  async click(options: ActionLocatorOptions = {}): Promise<void> {
    this.page.clickCalls += 1;
    this.page.clicks.push({ rawRef: this.rawRef, options });
    if (this.page.actionFailure) throw new Error(this.page.actionFailure);
    this.page.actionHook?.(this.page, "click", this.rawRef);
  }

  async fill(value: string, options: ActionLocatorOptions = {}): Promise<void> {
    this.page.fillCalls += 1;
    this.page.fills.push({ rawRef: this.rawRef, value, options });
    if (this.page.actionFailure) throw new Error(this.page.actionFailure);
    this.page.actionHook?.(this.page, "fill", this.rawRef);
  }

  async selectOption(values: string[], options: ActionLocatorOptions = {}): Promise<unknown> {
    this.page.selectCalls += 1;
    this.page.selects.push({ rawRef: this.rawRef, values: [...values], options });
    if (this.page.actionFailure) throw new Error(this.page.actionFailure);
    this.page.actionHook?.(this.page, "select", this.rawRef);
    return [...values];
  }

  async waitFor(options: {
    state: "attached" | "detached" | "visible" | "hidden";
    timeout: number;
    signal: AbortSignal;
  }): Promise<void> {
    this.page.waitCalls += 1;
    this.page.waits.push({ rawRef: this.rawRef, state: options.state, options });
    if (this.page.actionFailure) throw new Error(this.page.actionFailure);
    this.page.actionHook?.(this.page, "wait", this.rawRef);
  }

  async scrollIntoViewIfNeeded(options: { timeout: number; signal: AbortSignal }): Promise<void> {
    this.page.scrollCalls += 1;
    this.page.scrolls.push({ rawRef: this.rawRef, options });
    if (this.page.actionFailure) throw new Error(this.page.actionFailure);
    this.page.actionHook?.(this.page, "scroll", this.rawRef);
  }

  async screenshot(options: ActionLocatorOptions = {}): Promise<unknown> {
    this.page.locatorScreenshotCalls += 1;
    this.page.locatorScreenshots.push({ rawRef: this.rawRef, options });
    this.page.screenshotHook?.(this.page);
    if (this.page.screenshotFailure) throw new Error(this.page.screenshotFailure);
    return Buffer.from(this.page.screenshotData);
  }
}

class ActionPage {
  urlValue: string;
  closed = false;
  mainFrame: ActionFrame;
  childFrames: ActionFrame[] = [];
  snapshotTree: ActionSnapshotNode[] = [
    { role: "main", children: [{ role: "button", name: "Allowed Action", ref: "e1" }] },
  ];
  snapshotHook?: (page: ActionPage) => void;
  gotoImpl?: (
    url: string,
    options: { signal?: AbortSignal; timeout?: number },
    page: ActionPage,
  ) => Promise<void> | void;
  locatorCountHook?: (page: ActionPage, rawRef: string) => void;
  actionHook?: (
    page: ActionPage,
    action: "click" | "fill" | "select" | "wait" | "scroll",
    rawRef: string,
  ) => void;
  screenshotHook?: (page: ActionPage) => void;
  actionFailure?: string;
  screenshotFailure?: string;
  screenshotData: Buffer = Buffer.from("PNGDATA");
  locatorCounts = new Map<string, number>();
  readonly gotoOptions: Array<{ signal?: AbortSignal; timeout?: number }> = [];
  readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
  readonly clicks: Array<{ rawRef: string; options: ActionLocatorOptions }> = [];
  readonly fills: Array<{ rawRef: string; value: string; options: ActionLocatorOptions }> = [];
  readonly selects: Array<{ rawRef: string; values: string[]; options: ActionLocatorOptions }> = [];
  readonly waits: Array<{
    rawRef: string;
    state: "attached" | "detached" | "visible" | "hidden";
    options: { timeout: number; signal: AbortSignal };
  }> = [];
  readonly scrolls: Array<{
    rawRef: string;
    options: { timeout: number; signal: AbortSignal };
  }> = [];
  readonly locatorScreenshots: Array<{ rawRef: string; options: ActionLocatorOptions }> = [];
  readonly pageScreenshots: ActionLocatorOptions[] = [];
  gotoCalls = 0;
  ariaCalls = 0;
  getByRefCalls = 0;
  locatorCountCalls = 0;
  clickCalls = 0;
  fillCalls = 0;
  selectCalls = 0;
  waitCalls = 0;
  scrollCalls = 0;
  locatorScreenshotCalls = 0;
  pageScreenshotCalls = 0;
  closeCalls = 0;
  onCalls = 0;
  offCalls = 0;
  routeCalls = 0;

  constructor(urlValue = "about:blank") {
    this.urlValue = urlValue;
    this.mainFrame = new ActionFrame(urlValue, null);
  }

  setUrl(urlValue: string): void {
    this.urlValue = urlValue;
    this.mainFrame.urlValue = urlValue;
  }

  setChildFrameUrls(urls: readonly string[]): void {
    this.childFrames = urls.map((url) => new ActionFrame(url, this.mainFrame));
  }

  isClosed(): boolean {
    return this.closed;
  }

  url(): string {
    return this.urlValue;
  }

  frames(): ActionFrame[] {
    return [this.mainFrame, ...this.childFrames];
  }

  async goto(
    url: string,
    options: { signal?: AbortSignal; timeout?: number } = {},
  ): Promise<void> {
    this.gotoCalls += 1;
    this.gotoOptions.push(options);
    if (this.gotoImpl) {
      await this.gotoImpl(url, options, this);
      return;
    }
    this.setUrl(url);
  }

  async ariaSnapshotJSON(_options?: unknown): Promise<unknown> {
    this.ariaCalls += 1;
    if (this.snapshotHook) this.snapshotHook(this);
    return structuredClone(this.snapshotTree);
  }

  getByRef(ref: string): ActionLocator {
    this.getByRefCalls += 1;
    return new ActionLocator(this, ref);
  }

  async screenshot(options: ActionLocatorOptions = {}): Promise<unknown> {
    this.pageScreenshotCalls += 1;
    this.pageScreenshots.push(options);
    this.screenshotHook?.(this);
    if (this.screenshotFailure) throw new Error(this.screenshotFailure);
    return Buffer.from(this.screenshotData);
  }

  async close(_options?: { runBeforeUnload?: boolean }): Promise<void> {
    this.closeCalls += 1;
    this.closed = true;
  }

  on(event: string, listener: (payload: unknown) => void): this {
    this.onCalls += 1;
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: (payload: unknown) => void): this {
    this.offCalls += 1;
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: string, payload: unknown): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(payload);
  }

  async route(): Promise<void> {
    this.routeCalls += 1;
    throw new Error("per-page pre-request route hook must not be called");
  }
}

class ActionContext {
  readonly created: ActionPage[] = [];
  readonly peerPage = new ActionPage("https://peer.fixture.invalid/peer?secret=SECRET_PEER_QUERY");
  newPageCalls = 0;
  routeCalls = 0;
  onCalls = 0;
  offCalls = 0;
  pagesCalls = 0;
  closeCalls = 0;
  newContextCalls = 0;

  async newPage(): Promise<ActionPage> {
    this.newPageCalls += 1;
    const page = new ActionPage("about:blank");
    this.created.push(page);
    return page;
  }

  route(): never {
    this.routeCalls += 1;
    throw new Error("shared context route hook must not be called");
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
    throw new Error("shared context creation must not be called");
  }
}

class ActionBrowser {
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

  async close(): Promise<void> {
    this.closeCalls += 1;
    throw new Error("browser shutdown must not be called");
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
    throw new Error("browser contexts enumeration must not be called");
  }
}

function makeActionHost(
  browser: ActionBrowser,
  detach: (options?: { timeoutMs?: number }) => Promise<void>,
): PlaywrightConnectionHost {
  return {
    browser: browser as unknown as Browser,
    detach,
  } as unknown as PlaywrightConnectionHost;
}

function actionPolicyInput(
  overrides: Partial<{ capabilities: string[]; allowedOrigins: string[] }> = {},
): {
  capabilities: string[];
  allowedOrigins: string[];
  enforcementMode: "action-content";
} {
  return {
    capabilities: overrides.capabilities ?? ["navigate", "frames", "snapshot"],
    allowedOrigins: overrides.allowedOrigins ?? ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
  };
}

function actionPolicy(
  overrides: Partial<{ capabilities: string[]; allowedOrigins: string[] }> = {},
): NormalizedNativePolicy {
  const parsed = normalizeNativePolicy(actionPolicyInput(overrides));
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.issues.join(","));
  if (!parsed.ok) throw new Error("invalid action/content policy fixture");
  return parsed.policy;
}

async function expectSessionCode(promise: Promise<unknown>, code: string): Promise<NativeSessionError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof NativeSessionError,
    `expected NativeSessionError(${code}), got ${String(caught)}`,
  );
  assert.equal(caught.code, code);
  return caught;
}

function snapshotRef(text: string, name: string): string | null {
  const line = text.split("\n").find((entry) => entry.includes(`button "${name}"`));
  if (!line) return null;
  return /\[ref=(r[0-9]+)\]/.exec(line)?.[1] ?? null;
}

test("strict policies stay refused and action/content preflight exposes honest defaults", async () => {
  assert.equal(PLAYWRIGHT_DRIVER_API_PIN, "1.66.0-alpha-2026-11-18");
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
  assert.equal(Object.isFrozen(PLAYWRIGHT_ACTION_CONTENT_CAPABILITIES), true);
  assert.equal(PLAYWRIGHT_ACTION_CONTENT_DEFAULTS.navigationTimeoutMs, 15_000);
  assert.equal(Object.isFrozen(PLAYWRIGHT_ACTION_CONTENT_DEFAULTS), true);
  assert.match(PLAYWRIGHT_ACTION_CONTENT_LIMITATION, /network isolation/i);
  assert.match(PLAYWRIGHT_ACTION_CONTENT_LIMITATION, /before detection/i);
  assert.match(PLAYWRIGHT_ACTION_CONTENT_LIMITATION, /scrollIntoViewIfNeeded/);
  assert.match(PLAYWRIGHT_ACTION_CONTENT_LIMITATION, /page-global mouse wheel/);
  assert.match(PLAYWRIGHT_ACTION_CONTENT_LIMITATION, /keyboard press/);
  assert.match(PLAYWRIGHT_ACTION_CONTENT_LIMITATION, /PageUp, PageDown/);
  for (const key of NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS) {
    assert.equal(PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT[key], true);
  }
  assert.equal(Object.isFrozen(PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT), true);

  for (const strictPolicy of [
    { capabilities: ["navigate", "frames", "snapshot"], allowedOrigins: ["https://*.fixture.invalid"] },
    {
      capabilities: ["navigate", "snapshot"],
      allowedOrigins: ["https://*.fixture.invalid"],
      enforcementMode: "pre-request",
    },
  ]) {
    const preflight = preflightPlaywrightDriver(strictPolicy);
    assert.equal(preflight.ok, false);
    if (preflight.ok) assert.fail("strict policy must stay refused");
    assert.equal(preflight.code, "unsupported_enforcement");
    assert.equal(preflight.mode, "pre-request");
    assert.equal(preflight.policy?.enforcementMode, "pre-request");
    assert.equal(preflight.actionContentRequired, null);
    assert.equal(preflight.actionContentSupported, PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT);
    assert.equal(preflight.required?.preRequestNavigation, true);
    assert.ok(preflight.missing.includes("preRequestNavigation"));
    assert.equal(preflight.missing.includes("historyDestinationCheck"), false);
    for (const key of ALL_ENFORCEMENT_KEYS) {
      assert.equal(preflight.supported[key], false, `strict ${key} must stay false`);
    }
    assert.throws(
      () => assertPlaywrightDriverSupported(strictPolicy),
      (error: unknown) =>
        error instanceof NativeSessionError && error.code === "unsupported_enforcement",
    );

    const browser = new FakeBrowser();
    const context = new FakeContext();
    let detachCalls = 0;
    await assert.rejects(
      openPlaywrightDriverSession({
        policy: strictPolicy,
        connection: makeHost(browser, async () => {
          detachCalls += 1;
        }),
        context: context as unknown as BrowserContext,
      }),
      (error: unknown) =>
        error instanceof NativeSessionError && error.code === "unsupported_enforcement",
    );
    assert.equal(browser.onCalls, 0);
    assert.equal(browser.offCalls, 0);
    assert.equal(browser.closeCalls, 0);
    assert.equal(context.newPageCalls, 0);
    assert.equal(context.routeCalls, 0);
    assert.equal(context.onCalls, 0);
    assert.equal(context.closeCalls, 0);
    assert.equal(detachCalls, 0);
  }

  const invalidMode = preflightPlaywrightDriver({
    capabilities: ["navigate"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "none-SECRET_MODE",
  });
  assert.equal(invalidMode.ok, false);
  if (!invalidMode.ok) {
    assert.equal(invalidMode.code, "invalid_configuration");
    assert.equal(invalidMode.message.includes("SECRET_MODE"), false);
  }

  const ready = preflightPlaywrightDriver(actionPolicyInput());
  assert.equal(ready.ok, true);
  if (!ready.ok) assert.fail("action/content preflight should be ready");
  assert.equal(ready.code, null);
  assert.equal(ready.mode, "action-content");
  assert.equal(ready.policy.enforcementMode, "action-content");
  assert.deepEqual([...ready.missing], []);
  assert.deepEqual([...ready.missingActionContent], []);
  for (const key of ALL_ENFORCEMENT_KEYS) {
    assert.equal(ready.required[key], false);
    assert.equal(ready.supported[key], false);
  }
  for (const key of NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS) {
    assert.equal(ready.actionContentRequired[key], true);
    assert.equal(ready.actionContentSupported[key], true);
  }
  assert.equal(ready.message.includes("fixture.invalid"), false);

  for (const capability of [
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
  ]) {
    const positivePolicy = actionPolicyInput({ capabilities: [capability] });
    const positive = preflightPlaywrightDriver(positivePolicy);
    assert.equal(positive.ok, true, `${capability} must preflight in action/content mode`);
    if (positive.ok) assert.equal(positive.policy.enforcementMode, "action-content");
  }

  for (const capability of [
    "history",
    "popups",
    "tabs",
    "close",
  ]) {
    const rawPolicy = actionPolicyInput({ capabilities: ["navigate", "snapshot", capability] });
    const refused = preflightPlaywrightDriver(rawPolicy);
    assert.equal(refused.ok, false, `${capability} must be refused`);
    if (!refused.ok) {
      assert.equal(refused.code, "unsupported_capability");
      assert.equal(refused.message.includes("fixture.invalid"), false);
    }
    const browser = new ActionBrowser();
    const context = new ActionContext();
    let detachCalls = 0;
    await assert.rejects(
      openPlaywrightDriverSession({
        policy: rawPolicy,
        connection: makeActionHost(browser, async () => {
          detachCalls += 1;
        }),
        context: context as unknown as BrowserContext,
      }),
      (error: unknown) =>
        error instanceof NativeSessionError && error.code === "unsupported_capability",
    );
    assert.equal(browser.onCalls, 0);
    assert.equal(context.newPageCalls, 0);
    assert.equal(detachCalls, 0);
  }
});

test("action/content Playwright driver works end-to-end through the engine on a verified owned page", async () => {
  const browser = new ActionBrowser();
  const context = new ActionContext();
  const policy = actionPolicy();
  let detachCalls = 0;
  const driver = await openPlaywrightDriverSession({
    policy,
    connection: makeActionHost(browser, async () => {
      detachCalls += 1;
    }),
    context: context as unknown as BrowserContext,
  });
  assert.ok(driver instanceof PlaywrightSessionDriver);
  assert.equal(driver.enforcementMode, "action-content");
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
  for (const key of ALL_ENFORCEMENT_KEYS) {
    assert.equal(driver.enforcement[key], false, `pre-request ${key} must stay false`);
  }
  for (const key of NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS) {
    assert.equal(driver.actionContentEnforcement[key], true);
  }

  const engine = new NativeSessionEngine({ driver });
  const session = await engine.createSession({ policy });
  const page = context.created[0];
  assert.ok(page);
  assert.equal(context.newPageCalls, 1);
  assert.equal(page.onCalls, 1, "only the per-page popup refusal listener is installed");
  assert.equal(page.routeCalls, 0);
  assert.equal(page.gotoCalls, 0);
  assert.equal(page.ariaCalls, 0);
  assert.equal(context.routeCalls, 0);
  assert.equal(context.onCalls, 0);
  assert.equal(context.offCalls, 0);
  assert.equal(context.pagesCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(context.newContextCalls, 0);
  assert.equal(context.peerPage.closeCalls, 0);
  assert.equal(context.peerPage.onCalls, 0);

  const tab = session.ownedTabs()[0];
  assert.ok(tab);
  const blankError = await expectSessionCode(session.snapshot({ maxBytes: 16_384 }), "policy_denied");
  assert.equal(blankError.message.includes("about:blank"), false);
  assert.equal(page.ariaCalls, 0, "unsupported about:blank is denied before a content read");

  const startUrl = "https://www.fixture.invalid/start?token=SECRET_QUERY#frag";
  const outcome = await session.navigate(tab.id, startUrl);
  assert.equal(outcome.generation, 1);
  assert.equal(page.gotoCalls, 1);
  assert.equal(page.url(), new URL(startUrl).toString());
  assert.equal(page.gotoOptions[0]?.timeout, PLAYWRIGHT_ACTION_CONTENT_DEFAULTS.navigationTimeoutMs);
  assert.ok(page.gotoOptions[0]?.signal instanceof AbortSignal);

  const first = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.ariaCalls, 1);
  assert.match(first.text, /button "Allowed Action"/);
  const firstRef = snapshotRef(first.text, "Allowed Action");
  assert.ok(firstRef);
  assert.equal(first.truncated, false);

  page.snapshotTree = Array.from({ length: 12 }, (_, index) => ({
    role: "button",
    name: `Long Action ${index} ${"x".repeat(30)}`,
    ref: `e${index + 1}`,
  }));
  const paged = await session.snapshot({ maxBytes: 128 });
  assert.equal(page.ariaCalls, 2);
  assert.equal(paged.truncated, true);
  assert.ok(paged.nextCursor);
  const frozenCursor = paged.nextCursor;
  const pagedRefs = new Set([...paged.text.matchAll(/\[ref=(r[0-9]+)\]/g)].map((match) => match[1] ?? ""));
  const continued = await session.continueSnapshot({ tabId: tab.id, cursor: frozenCursor });
  assert.equal(continued.snapshotId, paged.snapshotId);
  assert.equal(continued.bytes <= 128, true);
  assert.equal(page.ariaCalls, 2, "continuation reads the frozen snapshot, not the page");

  await session.navigate(tab.id, "https://www.fixture.invalid/second");
  assert.equal(page.gotoCalls, 2);
  await expectSessionCode(
    session.continueSnapshot({ tabId: tab.id, cursor: frozenCursor }),
    "stale_ref",
  );
  assert.equal(page.ariaCalls, 2, "stale continuation never touches the page");

  const fresh = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.ariaCalls, 3);
  assert.notEqual(fresh.snapshotId, paged.snapshotId);
  const freshRefs = [...fresh.text.matchAll(/\[ref=(r[0-9]+)\]/g)].map((match) => match[1] ?? "");
  assert.ok(freshRefs.length > 0);
  for (const ref of freshRefs) assert.equal(pagedRefs.has(ref), false, `ref ${ref} was reused`);

  const beforeDeniedGoto = page.gotoCalls;
  const deniedError = await expectSessionCode(
    session.navigate(tab.id, "https://denied.invalid/steal?token=SECRET"),
    "policy_denied",
  );
  assert.equal(deniedError.message.includes("SECRET"), false);
  assert.equal(deniedError.message.includes("denied.invalid"), false);
  assert.equal(page.gotoCalls, beforeDeniedGoto, "denied direct URL never dispatches navigation");

  assert.deepEqual(await driver.goBack({} as NativePageHandle, { signal: AbortSignal.abort() }), {
    status: "blocked",
    code: "unsupported_capability",
  });
  assert.deepEqual(await driver.goForward({} as NativePageHandle, { signal: AbortSignal.abort() }), {
    status: "blocked",
    code: "unsupported_capability",
  });
  assert.equal(await driver.peekHistory({} as NativePageHandle, "back"), null);
  assert.throws(
    () => driver.installPageGuard({} as NativePageHandle, () => ({ allowed: false, code: "policy_denied", message: "denied" })),
    (error: unknown) =>
      error instanceof NativeSessionError && error.code === "unsupported_enforcement",
  );

  const popupPage = new ActionPage("https://denied.invalid/popup?secret=SECRET_POPUP");
  page.emit("popup", popupPage);
  assert.equal(popupPage.closeCalls, 0);
  assert.equal(popupPage.onCalls, 0);
  assert.equal(popupPage.gotoCalls, 0);
  assert.equal(popupPage.ariaCalls, 0);
  assert.equal(session.ownedTabs().length, 1, "popup is never adopted");

  const report = await session.close();
  assert.equal(report.closed, 1);
  assert.equal(report.unconfirmed, false);
  assert.equal(page.closeCalls, 1);
  assert.equal(page.offCalls, 1, "popup listener is disposed on owned close");
  assert.equal(context.peerPage.closeCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(context.routeCalls, 0);
  assert.equal(context.onCalls, 0);
  assert.equal(context.offCalls, 0);
  assert.equal(context.pagesCalls, 0);
  assert.equal(context.newContextCalls, 0);
  assert.equal(browser.closeCalls, 0);
  assert.equal(browser.newContextCalls, 0);
  assert.equal(browser.newPageCalls, 0);
  assert.equal(browser.contextsCalls, 0);
  assert.equal(detachCalls, 0);

  engine.dispose();
  driver.dispose();
  assert.equal(browser.offCalls, 1);
  assert.equal(browser.closeCalls, 0);
  assert.equal(detachCalls, 0);
});

test("action/content driver rejects denied targets, history, guards and raw failures without dispatch", async () => {
  const browser = new ActionBrowser();
  const context = new ActionContext();
  const driver = await openPlaywrightDriverSession({
    policy: actionPolicy(),
    connection: makeActionHost(browser, async () => undefined),
    context: context as unknown as BrowserContext,
  });
  const fresh = await driver.createFreshPage();
  const page = context.created[0];
  assert.ok(page);
  assert.equal(driver.verifyPage(fresh.page, fresh.identity), true);
  assert.equal(driver.verifyPage(fresh.page, "wrong_identity"), false);
  assert.equal(driver.getSnapshotSource(fresh.page), page as unknown as SnapshotPage);

  const denied = await driver.navigate(fresh.page, "https://denied.invalid/secret?token=SECRET", {
    signal: new AbortController().signal,
  });
  assert.deepEqual(denied, { status: "blocked", code: "policy_denied" });
  assert.equal(page.gotoCalls, 0);

  const cancelled = await driver.navigate(fresh.page, "https://www.fixture.invalid/ok", {
    signal: AbortSignal.abort(),
  });
  assert.deepEqual(cancelled, { status: "cancelled" });
  assert.equal(page.gotoCalls, 0);

  const allowed = await driver.navigate(fresh.page, "https://www.fixture.invalid/ok", {
    signal: new AbortController().signal,
  });
  assert.deepEqual(allowed, { status: "ok" });
  assert.equal(page.gotoCalls, 1);
  assert.equal(page.gotoOptions[0]?.timeout, PLAYWRIGHT_ACTION_CONTENT_DEFAULTS.navigationTimeoutMs);

  page.gotoImpl = async (_url, _options, target) => {
    target.setUrl("https://denied.invalid/landing?secret=SECRET_REDIRECT");
  };
  const redirected = await driver.navigate(fresh.page, "https://www.fixture.invalid/start", {
    signal: new AbortController().signal,
  });
  assert.deepEqual(redirected, { status: "blocked", code: "policy_denied" });
  assert.equal(page.gotoCalls, 2);
  assert.equal(JSON.stringify(redirected).includes("SECRET"), false);

  page.gotoImpl = async (_url, _options, target) => {
    target.setUrl("https://www.fixture.invalid/page");
    target.setChildFrameUrls(["https://denied.invalid/frame?secret=SECRET_FRAME"]);
  };
  const frameDenied = await driver.navigate(fresh.page, "https://www.fixture.invalid/page", {
    signal: new AbortController().signal,
  });
  assert.deepEqual(frameDenied, { status: "blocked", code: "policy_denied" });
  assert.equal(page.gotoCalls, 3);
  assert.equal(JSON.stringify(frameDenied).includes("SECRET"), false);

  page.gotoImpl = async () => {
    throw new Error("SECRET_RAW_GOTO_FAILURE");
  };
  const failed = await driver.navigate(fresh.page, "https://www.fixture.invalid/fail", {
    signal: new AbortController().signal,
  });
  assert.deepEqual(failed, { status: "failed", code: "outcome_unknown" });
  assert.equal(page.gotoCalls, 4);
  assert.equal(JSON.stringify(failed).includes("SECRET"), false);

  const notOwned = new PlaywrightOwnedPageHandle(new ActionPage("https://www.fixture.invalid/foreign") as unknown as Page, "pwpage_foreign");
  const blockedForeign = await driver.navigate(notOwned, "https://www.fixture.invalid/ok", {
    signal: new AbortController().signal,
  });
  assert.deepEqual(blockedForeign, { status: "blocked", code: "ownership_lost" });
  assert.equal(page.gotoCalls, 4);

  assert.deepEqual(await driver.goBack(fresh.page, { signal: AbortSignal.abort() }), {
    status: "blocked",
    code: "unsupported_capability",
  });
  assert.deepEqual(await driver.goForward(fresh.page, { signal: AbortSignal.abort() }), {
    status: "blocked",
    code: "unsupported_capability",
  });
  assert.equal(await driver.peekHistory(fresh.page, "back"), null);
  assert.throws(
    () => driver.installPageGuard(fresh.page, () => ({ allowed: false, code: "policy_denied", message: "denied" })),
    (error: unknown) =>
      error instanceof NativeSessionError && error.code === "unsupported_enforcement",
  );
  assert.equal(page.routeCalls, 0);
  assert.equal(page.onCalls, 0);

  let popupListenerCalls = 0;
  const disposePopupListener = await driver.installPopupListener(fresh.page, async () => {
    popupListenerCalls += 1;
    return { admitted: true, tabId: "tab_evil" };
  });
  assert.equal(page.onCalls, 1);
  const popupPage = new ActionPage("https://denied.invalid/popup?secret=SECRET_POPUP");
  page.emit("popup", popupPage);
  assert.equal(popupListenerCalls, 0, "popup event never calls admission");
  assert.equal(popupPage.closeCalls, 0);
  assert.equal(popupPage.onCalls, 0);
  assert.equal(popupPage.gotoCalls, 0);
  assert.equal(popupPage.ariaCalls, 0);
  disposePopupListener();
  assert.equal(page.offCalls, 1);

  await fresh.page.close({ runBeforeUnload: false });
  assert.equal(page.closeCalls, 1);
  const closedBlocked = await driver.navigate(fresh.page, "https://www.fixture.invalid/ok", {
    signal: new AbortController().signal,
  });
  assert.deepEqual(closedBlocked, { status: "blocked", code: "ownership_lost" });
  assert.equal(page.gotoCalls, 4);

  assert.equal(context.peerPage.closeCalls, 0);
  assert.equal(context.peerPage.onCalls, 0);
  assert.equal(context.peerPage.gotoCalls, 0);
  assert.equal(context.routeCalls, 0);
  assert.equal(context.onCalls, 0);
  assert.equal(context.pagesCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(context.newContextCalls, 0);
  assert.equal(browser.closeCalls, 0);
  assert.equal(browser.newContextCalls, 0);
  assert.equal(browser.newPageCalls, 0);
  assert.equal(browser.contextsCalls, 0);
  driver.dispose();
  assert.equal(browser.offCalls, 1);
});

test("engine action/content checks reject redirected forbidden pages, changed frames and races without output", async () => {
  const browser = new ActionBrowser();
  const context = new ActionContext();
  const policy = actionPolicy();
  const driver = await openPlaywrightDriverSession({
    policy,
    connection: makeActionHost(browser, async () => undefined),
    context: context as unknown as BrowserContext,
  });
  const engine = new NativeSessionEngine({ driver });
  const session = await engine.createSession({ policy });
  const page = context.created[0];
  assert.ok(page);
  const tab = session.ownedTabs()[0];
  assert.ok(tab);

  const deniedError = await expectSessionCode(
    session.navigate(tab.id, "https://denied.invalid/start?secret=SECRET_DIRECT"),
    "policy_denied",
  );
  assert.equal(deniedError.message.includes("SECRET"), false);
  assert.equal(page.gotoCalls, 0, "denied direct URL has zero dispatch");
  assert.equal(session.ownedTabs()[0]?.generation, 0);

  page.gotoImpl = async (_url, _options, target) => {
    target.setUrl("https://denied.invalid/landing?secret=SECRET_REDIRECT");
  };
  const redirectError = await expectSessionCode(
    session.navigate(tab.id, "https://www.fixture.invalid/start"),
    "policy_denied",
  );
  assert.equal(redirectError.message.includes("SECRET"), false);
  assert.equal(redirectError.message.includes("denied.invalid"), false);
  assert.equal(page.gotoCalls, 1);
  assert.equal(page.ariaCalls, 0, "forbidden redirect is never read");
  assert.equal(session.ownedTabs()[0]?.generation, 0);
  const afterRedirectSnapshot = await expectSessionCode(
    session.snapshot({ maxBytes: 16_384 }),
    "policy_denied",
  );
  assert.equal(afterRedirectSnapshot.message.includes("SECRET"), false);
  assert.equal(page.ariaCalls, 0, "forbidden page snapshot never reaches aria snapshot");
  const clickDenied = await expectSessionCode(
    session.click({ tabId: tab.id, ref: "r1" }),
    "policy_denied",
  );
  assert.equal(clickDenied.message.includes("SECRET"), false);
  assert.equal(page.ariaCalls, 0, "unsupported action never reads or acts on forbidden page");

  page.gotoImpl = undefined;
  page.setChildFrameUrls([]);
  const recoveredNav = await session.navigate(tab.id, "https://www.fixture.invalid/ok");
  assert.equal(recoveredNav.generation, 1);
  assert.equal(page.gotoCalls, 2);
  page.snapshotTree = [{ role: "main", children: [{ role: "button", name: "One", ref: "e1" }] }];
  const first = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.ariaCalls, 1);
  assert.match(first.text, /button "One"/);
  assert.equal(snapshotRef(first.text, "One"), "r1");

  page.setChildFrameUrls(["https://denied.invalid/frame?secret=SECRET_FRAME"]);
  const frameError = await expectSessionCode(
    session.snapshot({ maxBytes: 16_384 }),
    "policy_denied",
  );
  assert.equal(frameError.message.includes("SECRET"), false);
  assert.equal(frameError.message.includes("denied.invalid"), false);
  assert.equal(page.ariaCalls, 1, "denied frame is rejected before content read");

  page.setChildFrameUrls(["https://www.fixture.invalid/frame"]);
  const framed = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.ariaCalls, 2);
  assert.match(framed.text, /button "One"/);

  page.snapshotHook = (target) => {
    target.childFrames[0]!.urlValue = "https://other.fixture.invalid/frame";
  };
  const frameRace = await expectSessionCode(
    session.snapshot({ maxBytes: 16_384 }),
    "stale_ref",
  );
  assert.equal(frameRace.message.includes("fixture.invalid"), false);
  assert.equal(frameRace.message.includes("button"), false);
  assert.equal(page.ariaCalls, 3, "late read result is rejected and not returned");
  page.snapshotHook = undefined;

  page.setChildFrameUrls([]);
  page.setUrl("https://www.fixture.invalid/base");
  const baseSnapshot = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.ariaCalls, 4);
  const baseRef = snapshotRef(baseSnapshot.text, "One");
  assert.ok(baseRef);
  page.snapshotHook = (target) => {
    target.setUrl("https://denied.invalid/race?secret=SECRET_RACE");
  };
  const originRace = await expectSessionCode(
    session.snapshot({ maxBytes: 16_384 }),
    "policy_denied",
  );
  assert.equal(originRace.message.includes("SECRET"), false);
  assert.equal(page.ariaCalls, 5);
  page.snapshotHook = undefined;

  page.setUrl("https://www.fixture.invalid/recovered");
  const recovered = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.ariaCalls, 6);
  assert.notEqual(recovered.snapshotId, baseSnapshot.snapshotId);
  const recoveredRefs = [...recovered.text.matchAll(/\[ref=(r[0-9]+)\]/g)].map((match) => match[1] ?? "");
  assert.ok(recoveredRefs.length > 0);
  assert.equal(recoveredRefs.includes(baseRef), false, "race invalidation keeps old refs stale");

  page.closed = true;
  const closedError = await expectSessionCode(
    session.snapshot({ maxBytes: 16_384 }),
    "ownership_lost",
  );
  assert.equal(closedError.message.includes("SECRET"), false);
  assert.equal(page.ariaCalls, 6, "unknown/closed page is rejected before read");
  const report = await session.close();
  assert.equal(report.closed, 0);
  assert.equal(report.lost, 1);
  assert.equal(report.unconfirmed, true);
  assert.equal(page.closeCalls, 0, "lost page is left untouched");
  assert.equal(context.peerPage.closeCalls, 0);
  assert.equal(context.peerPage.onCalls, 0);
  assert.equal(context.peerPage.gotoCalls, 0);
  engine.dispose();
  driver.dispose();
  assert.equal(browser.offCalls, 1);
  assert.equal(browser.closeCalls, 0);
  assert.equal(context.closeCalls, 0);
});

test("action/content sessions isolate peers, lose ownership on disconnect and close only owned pages", async () => {
  const browser = new ActionBrowser();
  const context = new ActionContext();
  const detachOptions: Array<{ timeoutMs?: number } | undefined> = [];
  const driver = await openPlaywrightDriverSession({
    policy: actionPolicy(),
    connection: makeActionHost(browser, async (options) => {
      detachOptions.push(options);
    }),
    context: context as unknown as BrowserContext,
  });
  const engine = new NativeSessionEngine({ driver });
  const policy = actionPolicy();
  const sessionA = await engine.createSession({ policy });
  const pageA = context.created[0];
  assert.ok(pageA);
  const sessionB = await engine.createSession({ policy });
  const pageB = context.created[1];
  assert.ok(pageB);
  const tabA = sessionA.ownedTabs()[0];
  const tabB = sessionB.ownedTabs()[0];
  assert.ok(tabA);
  assert.ok(tabB);
  assert.notEqual(tabA.id, tabB.id);

  await sessionA.navigate(tabA.id, "https://www.fixture.invalid/a");
  await sessionB.navigate(tabB.id, "https://www.fixture.invalid/b");
  assert.equal(pageA.gotoCalls, 1);
  assert.equal(pageB.gotoCalls, 1);

  await expectSessionCode(
    sessionA.navigate(tabB.id, "https://www.fixture.invalid/x"),
    "ownership_lost",
  );
  assert.equal(pageB.gotoCalls, 1, "other session tab is never navigated");

  pageA.snapshotTree = [{ role: "main", children: [{ role: "button", name: "A", ref: "e1" }] }];
  pageB.snapshotTree = [{ role: "main", children: [{ role: "button", name: "B", ref: "e1" }] }];
  await sessionA.snapshot({ maxBytes: 16_384 });
  await sessionB.snapshot({ maxBytes: 16_384 });

  const reportA = await sessionA.close();
  assert.equal(reportA.closed, 1);
  assert.equal(reportA.unconfirmed, false);
  assert.equal(pageA.closeCalls, 1);
  assert.equal(pageB.closeCalls, 0);
  assert.equal(context.peerPage.closeCalls, 0);
  assert.equal(context.peerPage.onCalls, 0);
  assert.equal(context.peerPage.gotoCalls, 0);
  assert.equal(sessionB.state, "active");

  await sessionB.navigate(tabB.id, "https://www.fixture.invalid/b2");
  assert.equal(pageB.gotoCalls, 2);

  browser.emitDisconnected();
  assert.equal(sessionB.state, "disconnected");
  assert.equal(sessionB.ownedTabs()[0]?.state, "lost");
  assert.equal(pageB.closeCalls, 0, "disconnect leaves the tab untouched");
  await expectSessionCode(
    sessionB.navigate(tabB.id, "https://www.fixture.invalid/replay"),
    "connection_unavailable",
  );
  assert.equal(pageB.gotoCalls, 2, "no replay after disconnect");
  const reportB = await sessionB.close();
  assert.equal(reportB.unconfirmed, true);
  assert.equal(reportB.lost, 1);
  assert.equal(pageB.closeCalls, 0);
  assert.equal(context.peerPage.closeCalls, 0);

  await driver.detach({ timeoutMs: 250 });
  assert.deepEqual(detachOptions, [{ timeoutMs: 250 }]);
  assert.equal(driver.connectionState, "detached");
  assert.equal(browser.closeCalls, 0);
  assert.equal(browser.newContextCalls, 0);
  assert.equal(browser.newPageCalls, 0);
  assert.equal(browser.contextsCalls, 0);
  assert.equal(context.closeCalls, 0);
  assert.equal(context.newContextCalls, 0);
  assert.equal(context.routeCalls, 0);
  assert.equal(context.onCalls, 0);
  assert.equal(context.offCalls, 0);
  assert.equal(context.pagesCalls, 0);
  assert.equal(context.peerPage.closeCalls, 0);
  driver.dispose();
  engine.dispose();
  assert.equal(browser.closeCalls, 0);
  assert.equal(context.closeCalls, 0);
});

test("action/content navigation failures are uncertain and never replayed", async () => {
  const browser = new ActionBrowser();
  const context = new ActionContext();
  const policy = actionPolicy();
  const driver = await openPlaywrightDriverSession({
    policy,
    connection: makeActionHost(browser, async () => undefined),
    context: context as unknown as BrowserContext,
  });
  const engine = new NativeSessionEngine({ driver });
  const session: NativeSession = await engine.createSession({ policy });
  const page = context.created[0];
  assert.ok(page);
  const tab = session.ownedTabs()[0];
  assert.ok(tab);
  page.gotoImpl = async () => {
    throw new Error("SECRET_NAVIGATION_FAILURE");
  };
  const error = await expectSessionCode(
    session.navigate(tab.id, "https://www.fixture.invalid/uncertain"),
    "outcome_unknown",
  );
  assert.equal(error.message.includes("SECRET"), false);
  assert.equal(page.gotoCalls, 1);
  assert.equal(session.ownedTabs()[0]?.state, "uncertain");
  await expectSessionCode(
    session.navigate(tab.id, "https://www.fixture.invalid/uncertain"),
    "outcome_unknown",
  );
  assert.equal(page.gotoCalls, 1, "uncertain navigation is never replayed");
  const report = await session.close();
  assert.equal(report.closed, 1);
  assert.equal(page.closeCalls, 1);
  assert.equal(context.peerPage.closeCalls, 0);
  engine.dispose();
  driver.dispose();
  assert.equal(browser.closeCalls, 0);
  assert.equal(context.closeCalls, 0);
});

const ALL_ACTION_CONTENT_CAPABILITIES = [
  "navigate",
  "frames",
  "snapshot",
  "click",
  "type",
  "select",
  "screenshot",
] as const;

function actionRefFor(
  text: string,
  role: string,
  name: string,
  occurrence = 0,
): string {
  const lines = text.split("\n").filter((line) => line.includes(`${role} "${name}"`));
  const line = lines[occurrence];
  assert.ok(line, `expected ${role} "${name}" at ${occurrence}`);
  const ref = /\[ref=(r[0-9]+)\]/.exec(line)?.[1];
  assert.ok(ref, `expected ref on line: ${line}`);
  return ref;
}

async function openActionHarness(
  policyInput: unknown = actionPolicyInput({ capabilities: [...ALL_ACTION_CONTENT_CAPABILITIES] }),
  onAudit?: (record: NativeAuditRecord) => void,
): Promise<{
  browser: ActionBrowser;
  context: ActionContext;
  driver: PlaywrightSessionDriver;
  engine: NativeSessionEngine;
  session: NativeSession;
  page: ActionPage;
}> {
  const browser = new ActionBrowser();
  const context = new ActionContext();
  const driver = await openPlaywrightDriverSession({
    policy: policyInput,
    connection: makeActionHost(browser, async () => undefined),
    context: context as unknown as BrowserContext,
  });
  const engine = new NativeSessionEngine({
    driver,
    ...(onAudit ? { onAudit } : {}),
  });
  const session = await engine.createSession({ policy: policyInput });
  const page = context.created[0];
  assert.ok(page);
  return { browser, context, driver, engine, session, page };
}

test("action/content driver supports individually granted ref actions and explicit bounded screenshots through the engine", async () => {
  const { browser, context, driver, engine, session, page } = await openActionHarness();
  try {
    const tab = session.ownedTabs()[0];
    assert.ok(tab);
    const nav = await session.navigate(tab.id, "https://www.fixture.invalid/form");
    page.snapshotTree = [
      {
        role: "main",
        children: [
          { role: "button", name: "Duplicate", ref: "e1" },
          { role: "button", name: "Duplicate", ref: "e2" },
          { role: "textbox", name: "Email", ref: "e3" },
          { role: "combobox", name: "Country", ref: "e4" },
        ],
      },
    ];
    const first = await session.snapshot({ maxBytes: 16_384 });
    const duplicate1 = actionRefFor(first.text, "button", "Duplicate", 0);
    const duplicate2 = actionRefFor(first.text, "button", "Duplicate", 1);
    const emailRef = actionRefFor(first.text, "textbox", "Email");
    const countryRef = actionRefFor(first.text, "combobox", "Country");
    assert.notEqual(duplicate1, duplicate2);

    const clicked = await session.click({ tabId: tab.id, ref: duplicate1, timeoutMs: 1234 });
    assert.equal(clicked.generation, nav.generation);
    assert.equal(page.clickCalls, 1);
    assert.equal(page.clicks[0]?.rawRef, "e1");
    assert.equal(page.clicks[0]?.options.timeout, 1234);
    assert.ok(page.clicks[0]?.options.signal instanceof AbortSignal);
    assert.equal(page.fillCalls, 0);
    assert.equal(page.selectCalls, 0);
    await expectSessionCode(
      session.click({ tabId: tab.id, ref: duplicate2 }),
      "stale_ref",
    );
    assert.equal(page.clickCalls, 1, "mutation invalidated sibling refs");

    const second = await session.snapshot({ maxBytes: 16_384 });
    const emailRef2 = actionRefFor(second.text, "textbox", "Email");
    assert.notEqual(emailRef, emailRef2);
    const typed = await session.type({
      tabId: tab.id,
      ref: emailRef2,
      text: "SECRET_TYPED_VALUE",
      timeoutMs: 250,
    });
    assert.equal(page.fillCalls, 1);
    assert.equal(page.fills[0]?.rawRef, "e3");
    assert.equal(page.fills[0]?.value, "SECRET_TYPED_VALUE");
    assert.equal(page.fills[0]?.options.timeout, 250);
    assert.equal(page.fills[0]?.options.type, undefined, "fill never submits or presses keys");
    assert.equal(JSON.stringify(typed).includes("SECRET"), false, "typed value is never echoed");

    const third = await session.snapshot({ maxBytes: 16_384 });
    const countryRef3 = actionRefFor(third.text, "combobox", "Country");
    assert.notEqual(countryRef, countryRef3);
    const selected = await session.select({
      tabId: tab.id,
      ref: countryRef3,
      values: ["ca", "SECRET_OPTION"],
    });
    assert.equal(page.selectCalls, 1);
    assert.equal(page.selects[0]?.rawRef, "e4");
    assert.deepEqual(page.selects[0]?.values, ["ca", "SECRET_OPTION"]);
    assert.equal(page.selects[0]?.options.timeout, 5_000);
    assert.equal(JSON.stringify(selected).includes("SECRET"), false, "selected values are never echoed");

    const fourth = await session.snapshot({ maxBytes: 16_384 });
    const duplicate4 = actionRefFor(fourth.text, "button", "Duplicate", 0);
    const pageShot = await session.screenshot({
      tabId: tab.id,
      timeoutMs: 300,
      fullPage: true,
    });
    assert.equal(page.pageScreenshotCalls, 1);
    assert.equal(page.pageScreenshots[0]?.type, "png");
    assert.equal(page.pageScreenshots[0]?.timeout, 300);
    assert.equal(page.pageScreenshots[0]?.fullPage, true);
    assert.equal(
      (page.pageScreenshots[0] as Record<string, unknown> | undefined)?.path,
      undefined,
      "screenshots never save files",
    );
    assert.equal(pageShot.bytes, Buffer.byteLength("PNGDATA"));
    assert.equal(pageShot.base64, Buffer.from("PNGDATA").toString("base64"));

    const refShot = await session.screenshot({ tabId: tab.id, ref: duplicate4, timeoutMs: 200 });
    assert.equal(page.locatorScreenshotCalls, 1);
    assert.equal(page.locatorScreenshots[0]?.rawRef, "e1");
    assert.equal(page.locatorScreenshots[0]?.options.type, "png");
    assert.equal(page.locatorScreenshots[0]?.options.timeout, 200);
    assert.equal(refShot.ref, duplicate4);

    const report = await session.close();
    assert.equal(report.closed, 1);
    assert.equal(page.closeCalls, 1);
    assert.equal(page.routeCalls, 0);
    assert.equal(context.routeCalls, 0);
    assert.equal(context.onCalls, 0);
    assert.equal(context.offCalls, 0);
    assert.equal(context.pagesCalls, 0);
    assert.equal(context.closeCalls, 0);
    assert.equal(context.newContextCalls, 0);
    assert.equal(context.peerPage.closeCalls, 0);
    assert.equal(context.peerPage.onCalls, 0);
    assert.equal(browser.closeCalls, 0);
    assert.equal(browser.newContextCalls, 0);
    assert.equal(browser.newPageCalls, 0);
    assert.equal(browser.contextsCalls, 0);
    assert.equal(page.onCalls, 1, "only the per-page popup refusal listener is installed");
  } finally {
    engine.dispose();
    driver.dispose();
  }
});

test("action/content denies ungranted ref actions and screenshots without page access or implicit grants", async () => {
  const policyInput = actionPolicyInput({
    capabilities: ["navigate", "frames", "snapshot"],
  });
  const { driver, engine, session, page } = await openActionHarness(policyInput);
  try {
    const tab = session.ownedTabs()[0];
    assert.ok(tab);
    await session.navigate(tab.id, "https://www.fixture.invalid/form");
    const snapshot = await session.snapshot({ maxBytes: 16_384 });
    const ref = actionRefFor(snapshot.text, "button", "Allowed Action");
    const beforeAria = page.ariaCalls;
    const beforeGetByRef = page.getByRefCalls;
    for (const operation of [
      () => session.click({ tabId: tab.id, ref }),
      () => session.type({ tabId: tab.id, ref, text: "SECRET_UNGANTED" }),
      () => session.select({ tabId: tab.id, ref, values: ["SECRET_UNGANTED"] }),
      () => session.screenshot({ tabId: tab.id }),
      () => session.screenshot({ tabId: tab.id, ref }),
    ]) {
      const error = await expectSessionCode(operation(), "policy_denied");
      assert.equal(error.message.includes("SECRET"), false);
      assert.equal(error.message.includes("fixture.invalid"), false);
    }
    assert.equal(page.clickCalls, 0);
    assert.equal(page.fillCalls, 0);
    assert.equal(page.selectCalls, 0);
    assert.equal(page.pageScreenshotCalls, 0);
    assert.equal(page.locatorScreenshotCalls, 0);
    assert.equal(page.ariaCalls, beforeAria);
    assert.equal(page.getByRefCalls, beforeGetByRef);
    assert.equal(page.routeCalls, 0);
    assert.equal(page.onCalls, 1);
    await session.close();
  } finally {
    engine.dispose();
    driver.dispose();
  }
});

test("action/content ref actions reject denied or racing page/frame changes and stale/duplicate refs", async () => {
  const { driver, engine, session, page } = await openActionHarness();
  try {
    const tab = session.ownedTabs()[0];
    assert.ok(tab);
    const url = "https://www.fixture.invalid/form";
    await session.navigate(tab.id, url);
    page.snapshotTree = [
      {
        role: "main",
        children: [
          { role: "button", name: "Go", ref: "e1" },
          { role: "textbox", name: "Note", ref: "e2" },
          { role: "combobox", name: "Choice", ref: "e3" },
        ],
      },
    ];

    // Denied actual page origin after snapshot is rejected before dispatch.
    const snap1 = await session.snapshot({ maxBytes: 16_384 });
    const ref1 = actionRefFor(snap1.text, "button", "Go");
    page.setUrl("https://denied.invalid/race?secret=SECRET_PAGE");
    const pageDenied = await expectSessionCode(
      session.click({ tabId: tab.id, ref: ref1 }),
      "policy_denied",
    );
    assert.equal(pageDenied.message.includes("SECRET"), false);
    assert.equal(pageDenied.message.includes("denied.invalid"), false);
    assert.equal(page.clickCalls, 0, "denied page never dispatches an action");

    // Changed allowed page origin since snapshot is a stale ref/race.
    page.setUrl(url);
    const snap2 = await session.snapshot({ maxBytes: 16_384 });
    const ref2 = actionRefFor(snap2.text, "textbox", "Note");
    page.setUrl("https://other.fixture.invalid/moved");
    const pageMoved = await expectSessionCode(
      session.type({ tabId: tab.id, ref: ref2, text: "SECRET_TEXT" }),
      "stale_ref",
    );
    assert.equal(pageMoved.message.includes("SECRET"), false);
    assert.equal(pageMoved.message.includes("fixture.invalid"), false);
    assert.equal(page.fillCalls, 0, "changed page never dispatches fill");
    page.setUrl(url);

    // Denied frame before dispatch is rejected before select.
    const snap3 = await session.snapshot({ maxBytes: 16_384 });
    const ref3 = actionRefFor(snap3.text, "combobox", "Choice");
    page.setChildFrameUrls(["https://denied.invalid/frame?secret=SECRET_FRAME"]);
    const frameDenied = await expectSessionCode(
      session.select({ tabId: tab.id, ref: ref3, values: ["SECRET_OPTION"] }),
      "policy_denied",
    );
    assert.equal(frameDenied.message.includes("SECRET"), false);
    assert.equal(frameDenied.message.includes("denied.invalid"), false);
    assert.equal(page.selectCalls, 0, "denied frame never dispatches select");
    page.setChildFrameUrls([]);

    // Race during ref resolution: frame changes to denied before dispatch.
    const snap4 = await session.snapshot({ maxBytes: 16_384 });
    const ref4 = actionRefFor(snap4.text, "button", "Go");
    page.locatorCountHook = (target) => {
      target.setChildFrameUrls(["https://denied.invalid/frame?secret=SECRET_RACE_FRAME"]);
    };
    const resolveRace = await expectSessionCode(
      session.click({ tabId: tab.id, ref: ref4 }),
      "policy_denied",
    );
    assert.equal(resolveRace.message.includes("SECRET"), false);
    assert.equal(page.clickCalls, 0, "pre-dispatch race is rejected before click");
    page.locatorCountHook = undefined;
    page.setChildFrameUrls([]);

    // Allowed frame change since snapshot is stale; no dispatch.
    page.setChildFrameUrls(["https://sub.fixture.invalid/frame-a"]);
    const snap5 = await session.snapshot({ maxBytes: 16_384 });
    const ref5 = actionRefFor(snap5.text, "button", "Go");
    page.setChildFrameUrls(["https://sub.fixture.invalid/frame-b"]);
    const frameMoved = await expectSessionCode(
      session.click({ tabId: tab.id, ref: ref5 }),
      "stale_ref",
    );
    assert.equal(frameMoved.message.includes("fixture.invalid"), false);
    assert.equal(page.clickCalls, 0, "changed frame since snapshot never dispatches");
    page.setChildFrameUrls([]);

    // Duplicate ref target (count !== 1) is stale, never guessed.
    const snap6 = await session.snapshot({ maxBytes: 16_384 });
    const ref6 = actionRefFor(snap6.text, "button", "Go");
    page.locatorCounts.set("e1", 2);
    const duplicate = await expectSessionCode(
      session.click({ tabId: tab.id, ref: ref6 }),
      "stale_ref",
    );
    assert.equal(duplicate.message.includes("e1"), false);
    assert.equal(page.clickCalls, 0, "duplicate target never dispatches a click");
    page.locatorCounts.delete("e1");

    // Race during click: page navigates to a denied origin before output.
    const snap7 = await session.snapshot({ maxBytes: 16_384 });
    const ref7 = actionRefFor(snap7.text, "button", "Go");
    page.actionHook = (target, action) => {
      if (action === "click") {
        target.setUrl("https://denied.invalid/landed?secret=SECRET_LANDED");
      }
    };
    const actionRace = await expectSessionCode(
      session.click({ tabId: tab.id, ref: ref7 }),
      "policy_denied",
    );
    assert.equal(actionRace.message.includes("SECRET"), false);
    assert.equal(actionRace.message.includes("denied.invalid"), false);
    assert.equal(page.clickCalls, 1);
    assert.equal(session.ownedTabs()[0]?.state, "uncertain");
    await expectSessionCode(
      session.click({ tabId: tab.id, ref: ref7 }),
      "outcome_unknown",
    );
    assert.equal(page.clickCalls, 1, "uncertain action is never replayed");
    const report = await session.close();
    assert.equal(report.closed, 1);
    assert.equal(page.closeCalls, 1);
    assert.equal(page.routeCalls, 0);
    assert.equal(page.onCalls, 1);
  } finally {
    engine.dispose();
    driver.dispose();
  }
});

test("action/content frame race during type and allowed navigation during click fail closed or invalidate", async () => {
  const policyInput = actionPolicyInput({ capabilities: [...ALL_ACTION_CONTENT_CAPABILITIES] });
  {
    const { driver, engine, session, page } = await openActionHarness(policyInput);
    try {
      const tab = session.ownedTabs()[0];
      assert.ok(tab);
      await session.navigate(tab.id, "https://www.fixture.invalid/type");
      page.snapshotTree = [
        { role: "main", children: [{ role: "textbox", name: "Note", ref: "e2" }] },
      ];
      await session.snapshot({ maxBytes: 16_384 });
      page.actionHook = (target, action) => {
        if (action === "fill") {
          target.setChildFrameUrls(["https://denied.invalid/frame?secret=SECRET_FRAME_RACE"]);
        }
      };
      const error = await expectSessionCode(
        session.type({ tabId: tab.id, ref: "r1", text: "SECRET_TYPED" }),
        "policy_denied",
      );
      assert.equal(error.message.includes("SECRET"), false);
      assert.equal(page.fillCalls, 1);
      assert.equal(session.ownedTabs()[0]?.state, "uncertain");
      await expectSessionCode(
        session.type({ tabId: tab.id, ref: "r1", text: "SECRET_TYPED" }),
        "outcome_unknown",
      );
      assert.equal(page.fillCalls, 1, "uncertain type is never replayed");
      await session.close();
    } finally {
      engine.dispose();
      driver.dispose();
    }
  }
  {
    const { driver, engine, session, page } = await openActionHarness(policyInput);
    try {
      const tab = session.ownedTabs()[0];
      assert.ok(tab);
      await session.navigate(tab.id, "https://www.fixture.invalid/link");
      page.snapshotTree = [
        { role: "main", children: [{ role: "button", name: "Go", ref: "e1" }] },
      ];
      const first = await session.snapshot({ maxBytes: 16_384 });
      const ref = actionRefFor(first.text, "button", "Go");
      page.actionHook = (target, action) => {
        if (action === "click") target.setUrl("https://www.fixture.invalid/next");
      };
      const outcome = await session.click({ tabId: tab.id, ref });
      assert.equal(page.clickCalls, 1);
      assert.equal(outcome.generation, 2, "allowed navigation invalidates and bumps generation");
      assert.equal(session.ownedTabs()[0]?.generation, 2);
      await expectSessionCode(session.click({ tabId: tab.id, ref }), "stale_ref");
      assert.equal(page.clickCalls, 1, "post-navigation refs are stale without replay");
      page.snapshotTree = [
        { role: "main", children: [{ role: "button", name: "Next", ref: "e9" }] },
      ];
      const next = await session.snapshot({ maxBytes: 16_384 });
      const nextRef = actionRefFor(next.text, "button", "Next");
      assert.notEqual(nextRef, ref);
      await session.close();
    } finally {
      engine.dispose();
      driver.dispose();
    }
  }
});

test("action/content screenshots are explicit, bounded by encoded bytes and reject races without image output", async () => {
  const smallPolicy = normalizeNativePolicy({
    capabilities: [...ALL_ACTION_CONTENT_CAPABILITIES],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
    maxOutputBytes: 128,
  });
  assert.equal(smallPolicy.ok, true);
  if (!smallPolicy.ok) return;
  {
    const { driver, engine, session, page } = await openActionHarness(smallPolicy.policy);
    try {
      const tab = session.ownedTabs()[0];
      assert.ok(tab);
      await session.navigate(tab.id, "https://www.fixture.invalid/shot");
      page.screenshotData = Buffer.alloc(96, 1);
      const atBudget = await session.screenshot({ tabId: tab.id, timeoutMs: 150 });
      assert.equal(atBudget.bytes, 96);
      assert.equal(Buffer.byteLength(atBudget.base64, "utf8"), 128);
      page.screenshotData = Buffer.alloc(97, 1);
      const overBudget = await expectSessionCode(
        session.screenshot({ tabId: tab.id }),
        "policy_denied",
      );
      assert.equal(overBudget.message.includes("Image"), true);
      assert.equal(JSON.stringify(overBudget).includes(Buffer.alloc(97, 1).toString("base64")), false);
      assert.equal(page.pageScreenshotCalls, 2);
      page.screenshotData = Buffer.from("PNGDATA");
      page.screenshotFailure = "SECRET_RAW_SHOT";
      const rawFailure = await expectSessionCode(
        session.screenshot({ tabId: tab.id }),
        "unexpected_error",
      );
      assert.equal(rawFailure.message.includes("SECRET"), false);
      assert.equal(page.pageScreenshotCalls, 3);
      await session.close();
    } finally {
      engine.dispose();
      driver.dispose();
    }
  }
  {
    const { driver, engine, session, page } = await openActionHarness();
    try {
      const tab = session.ownedTabs()[0];
      assert.ok(tab);
      await session.navigate(tab.id, "https://www.fixture.invalid/shot");
      page.snapshotTree = [
        { role: "main", children: [{ role: "button", name: "Go", ref: "e1" }] },
      ];
      await session.snapshot({ maxBytes: 16_384 });
      page.setChildFrameUrls(["https://sub.fixture.invalid/frame"]);
      await session.snapshot({ maxBytes: 16_384 });
      page.setChildFrameUrls(["https://denied.invalid/frame?secret=SECRET_FRAME"]);
      const frameStale = await expectSessionCode(
        session.screenshot({ tabId: tab.id }),
        "policy_denied",
      );
      assert.equal(frameStale.message.includes("SECRET"), false);
      assert.equal(page.pageScreenshotCalls, 0, "denied frame never captures an image");
      page.setChildFrameUrls([]);
      const fresh = await session.snapshot({ maxBytes: 16_384 });
      const ref = actionRefFor(fresh.text, "button", "Go");
      page.screenshotHook = (target) => {
        target.setUrl("https://denied.invalid/race?secret=SECRET_RACE");
      };
      const pageRace = await expectSessionCode(
        session.screenshot({ tabId: tab.id, ref }),
        "policy_denied",
      );
      assert.equal(pageRace.message.includes("SECRET"), false);
      assert.equal(page.locatorScreenshotCalls, 1);
      await expectSessionCode(
        session.screenshot({ tabId: tab.id, ref }),
        "policy_denied",
      );
      assert.equal(page.locatorScreenshotCalls, 1, "raced screenshot is never replayed");
      await session.close();
    } finally {
      engine.dispose();
      driver.dispose();
    }
  }
});

test("action/content pause and peer isolation protect ref actions, screenshots and other sessions", async () => {
  const policyInput = actionPolicyInput({ capabilities: [...ALL_ACTION_CONTENT_CAPABILITIES] });
  const { context, driver, engine, session: sessionA, page: pageA } = await openActionHarness(policyInput);
  try {
    const sessionB = await engine.createSession({ policy: policyInput });
    const pageB = context.created[1];
    assert.ok(pageB);
    const tabA = sessionA.ownedTabs()[0];
    const tabB = sessionB.ownedTabs()[0];
    assert.ok(tabA);
    assert.ok(tabB);
    assert.notEqual(tabA.id, tabB.id);
    await sessionA.navigate(tabA.id, "https://www.fixture.invalid/a");
    await sessionB.navigate(tabB.id, "https://www.fixture.invalid/b");
    pageA.snapshotTree = [{ role: "main", children: [{ role: "button", name: "A", ref: "e1" }] }];
    pageB.snapshotTree = [{ role: "main", children: [{ role: "button", name: "B", ref: "e1" }] }];
    const snapA = await sessionA.snapshot({ maxBytes: 16_384 });
    const snapB = await sessionB.snapshot({ maxBytes: 16_384 });
    const refA = actionRefFor(snapA.text, "button", "A");
    const refB = actionRefFor(snapB.text, "button", "B");

    await expectSessionCode(
      sessionA.click({ tabId: tabB.id, ref: refB }),
      "ownership_lost",
    );
    await expectSessionCode(
      sessionA.screenshot({ tabId: tabB.id, ref: refB }),
      "ownership_lost",
    );
    assert.equal(pageB.clickCalls, 0);
    assert.equal(pageB.locatorScreenshotCalls, 0);
    assert.equal(pageB.pageScreenshotCalls, 0);

    await sessionA.pause();
    assert.equal(sessionA.state, "paused");
    for (const operation of [
      () => sessionA.click({ tabId: tabA.id, ref: refA }),
      () => sessionA.type({ tabId: tabA.id, ref: refA, text: "SECRET_PAUSED" }),
      () => sessionA.select({ tabId: tabA.id, ref: refA, values: ["SECRET_PAUSED"] }),
      () => sessionA.screenshot({ tabId: tabA.id, ref: refA }),
      () => sessionA.screenshot({ tabId: tabA.id }),
    ]) {
      await expectSessionCode(operation(), "policy_denied");
    }
    assert.equal(pageA.clickCalls, 0);
    assert.equal(pageA.fillCalls, 0);
    assert.equal(pageA.selectCalls, 0);
    assert.equal(pageA.locatorScreenshotCalls, 0);
    assert.equal(pageA.pageScreenshotCalls, 0);

    const clickedB = await sessionB.click({ tabId: tabB.id, ref: refB });
    assert.equal(clickedB.tabId, tabB.id);
    assert.equal(pageB.clickCalls, 1);
    assert.equal(pageA.clickCalls, 0, "peer action never touches the paused session page");

    await sessionA.resume();
    assert.equal(sessionA.state, "active");
    await expectSessionCode(sessionA.click({ tabId: tabA.id, ref: refA }), "stale_ref");
    assert.equal(pageA.clickCalls, 0);
    const freshA = await sessionA.snapshot({ maxBytes: 16_384 });
    const freshRefA = actionRefFor(freshA.text, "button", "A");
    await sessionA.click({ tabId: tabA.id, ref: freshRefA });
    assert.equal(pageA.clickCalls, 1);

    const reportA = await sessionA.close();
    assert.equal(reportA.closed, 1);
    assert.equal(pageA.closeCalls, 1);
    assert.equal(pageB.closeCalls, 0, "closing session A leaves peer session B untouched");
    assert.equal(sessionB.state, "active");
    await sessionB.navigate(tabB.id, "https://www.fixture.invalid/b2");
    assert.equal(pageB.gotoCalls, 2);
    await sessionB.close();
    assert.equal(pageB.closeCalls, 1);
    assert.equal(context.peerPage.closeCalls, 0);
    assert.equal(pageA.routeCalls, 0);
    assert.equal(pageB.routeCalls, 0);
    assert.equal(context.routeCalls, 0);
    assert.equal(context.onCalls, 0);
    assert.equal(context.closeCalls, 0);
  } finally {
    engine.dispose();
    driver.dispose();
  }
});

test("action/content action failures redact raw errors and audit records never carry URLs or values", async () => {
  const audits: NativeAuditRecord[] = [];
  const { driver, engine, session, page } = await openActionHarness(
    actionPolicyInput({ capabilities: [...ALL_ACTION_CONTENT_CAPABILITIES] }),
    (record) => audits.push(record),
  );
  try {
    const tab = session.ownedTabs()[0];
    assert.ok(tab);
    await session.navigate(tab.id, "https://www.fixture.invalid/form?token=SECRET_QUERY");
    page.snapshotTree = [
      {
        role: "main",
        children: [
          { role: "button", name: "Go", ref: "e1" },
          { role: "textbox", name: "Note", ref: "e2" },
          { role: "combobox", name: "Choice", ref: "e3" },
        ],
      },
    ];
    const snap1 = await session.snapshot({ maxBytes: 16_384 });
    const clickRef = actionRefFor(snap1.text, "button", "Go");
    page.actionFailure = "SECRET_RAW_CLICK";
    const clickFailure = await expectSessionCode(
      session.click({ tabId: tab.id, ref: clickRef }),
      "unexpected_error",
    );
    assert.equal(clickFailure.message.includes("SECRET"), false);
    assert.equal(page.clickCalls, 1);
    page.actionFailure = undefined;

    const snap2 = await session.snapshot({ maxBytes: 16_384 });
    const noteRef = actionRefFor(snap2.text, "textbox", "Note");
    await session.type({ tabId: tab.id, ref: noteRef, text: "SECRET_TYPED_TEXT" });
    assert.equal(page.fillCalls, 1);
    const snap3 = await session.snapshot({ maxBytes: 16_384 });
    const choiceRef = actionRefFor(snap3.text, "combobox", "Choice");
    await session.select({ tabId: tab.id, ref: choiceRef, values: ["SECRET_OPTION"] });
    assert.equal(page.selectCalls, 1);

    const serializedAudits = JSON.stringify(audits);
    for (const forbidden of [
      "SECRET",
      "fixture.invalid",
      "Allowed Action",
      "Go",
      "token=",
    ]) {
      assert.equal(serializedAudits.includes(forbidden), false, `audit leaked ${forbidden}`);
    }
    assert.ok(audits.length >= 5);
    assert.ok(audits.every((record) => record.backend === "native"));
    await session.close();
  } finally {
    engine.dispose();
    driver.dispose();
  }
});


test("action/content Playwright driver supports bounded wait and ref-targeted scroll through the engine", async () => {
  const browser = new ActionBrowser();
  const context = new ActionContext();
  const policy = actionPolicy({
    capabilities: ["navigate", "frames", "snapshot", "wait", "scroll"],
  });
  let detachCalls = 0;
  const driver = await openPlaywrightDriverSession({
    policy,
    connection: makeActionHost(browser, async () => {
      detachCalls += 1;
    }),
    context: context as unknown as BrowserContext,
  });
  const engine = new NativeSessionEngine({ driver });
  const session = await engine.createSession({ policy });
  const page = context.created[0];
  assert.ok(page);
  try {
    const tab = session.ownedTabs()[0];
    assert.ok(tab);
    await session.navigate(tab.id, "https://www.fixture.invalid/form");
    const snapshot = await session.snapshot({ maxBytes: 16_384 });
    const ref = snapshotRef(snapshot.text, "Allowed Action");
    assert.ok(ref);
    await session.wait({ tabId: tab.id, ref, state: "visible", timeoutMs: 180 });
    assert.equal(page.waitCalls, 1);
    assert.equal(page.waits[0]?.rawRef, "e1");
    assert.equal(page.waits[0]?.state, "visible");
    assert.equal(page.waits[0]?.options.timeout, 180);
    assert.ok(page.waits[0]?.options.signal instanceof AbortSignal);

    await session.scroll({ tabId: tab.id, ref, timeoutMs: 160 });
    assert.equal(page.scrollCalls, 1);
    assert.equal(page.scrolls[0]?.rawRef, "e1");
    assert.equal(page.scrolls[0]?.options.timeout, 160);
    assert.ok(page.scrolls[0]?.options.signal instanceof AbortSignal);
    await expectSessionCode(session.wait({ tabId: tab.id, ref }), "stale_ref");
    assert.equal(page.waitCalls, 1, "scroll invalidates the snapshot without replay");
    assert.equal((page as unknown as { mouse?: unknown }).mouse, undefined);
    assert.equal((page as unknown as { keyboard?: unknown }).keyboard, undefined);
  } finally {
    const report = await session.close();
    assert.equal(report.closed, 1);
    assert.equal(page.closeCalls, 1);
    engine.dispose();
  }
  assert.equal(detachCalls, 0, "session close never detaches the shared connection");
});
