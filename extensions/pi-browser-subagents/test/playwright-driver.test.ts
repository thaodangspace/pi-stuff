import assert from "node:assert/strict";
import test from "node:test";

import type { Browser, BrowserContext, Page } from "playwright-core";

import {
  assertPlaywrightDriverSupported,
  assessPlaywrightPerPageEnforcement,
  openPlaywrightDriverSession,
  PLAYWRIGHT_DRIVER_API_PIN,
  PLAYWRIGHT_DRIVER_DEFAULTS,
  PLAYWRIGHT_ENFORCEMENT_LIMITATIONS,
  PLAYWRIGHT_PER_PAGE_ASSESSMENT,
  PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
  PlaywrightConnectionLifecycle,
  PlaywrightOwnedPageHandle,
  PlaywrightOwnedPageRegistry,
  preflightPlaywrightDriver,
  type PlaywrightConnectionHost,
  type PlaywrightDriverOpenOptions,
} from "../src/native/playwright-driver.ts";
import type { NativePageHandle } from "../src/native/ownership.ts";
import {
  NativeSessionEngine,
  NativeSessionError,
  type DriverFaultKind,
  type DriverOperationResult,
  type SessionDriver,
} from "../src/native/session.ts";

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
