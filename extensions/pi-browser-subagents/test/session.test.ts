import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";

import {
  NativeSessionEngine,
  NativeSessionError,
  sessionErrorCode,
  type DriverFaultKind,
  type DriverOperationResult,
  type NativeAuditRecord,
  type NativeSession,
  type PageGuardHandle,
  type PopupAdmission,
  type PopupEvent,
  type PopupListener,
  type PreRequestGuard,
  type SessionDriver,
} from "../src/native/session.ts";
import type {
  ActionContentEnforcementSupport,
  EnforcementSupport,
  NativeErrorCode,
  NativePolicyInput,
  NormalizedNativePolicy,
} from "../src/native/policy.ts";
import { normalizeNativePolicy } from "../src/native/policy.ts";
import type { CleanupReport, NativePageHandle, OwnedTabInfo } from "../src/native/ownership.ts";
import type {
  SnapshotAriaOptions,
  SnapshotLocator,
  SnapshotPage,
} from "../src/native/snapshot.ts";

const ALL_ENFORCEMENT: EnforcementSupport = Object.freeze({
  preRequestNavigation: true,
  preRequestRedirects: true,
  preRequestFrames: true,
  preRequestPopupInitial: true,
  historyDestinationCheck: true,
  popupOpenerVerification: true,
});

interface RoutePlan {
  redirects?: string[];
  frames?: string[];
}
type NavigationHook = (url: string, signal: AbortSignal) => Promise<void>;
type CloseMode = "ok" | "throw" | "ignore" | "stall";

function normalizeUrl(url: string): string {
  try {
    return new URL(url).toString();
  } catch {
    return url;
  }
}

class FakePage implements NativePageHandle {
  closed = false;
  closeCalls = 0;
  closeMode: CloseMode = "ok";
  finishStalledClose?: () => void;
  guard?: PreRequestGuard;
  popupListener?: PopupListener;
  #url: string;
  readonly identity: string;

  constructor(identity: string, url = "about:blank") {
    this.identity = identity;
    this.#url = url;
  }

  setUrl(url: string): void {
    this.#url = url;
  }

  url(): string {
    return this.#url;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(_options?: { runBeforeUnload?: boolean }): Promise<void> {
    this.closeCalls += 1;
    if (this.closeMode === "throw") throw new Error("synthetic close failure with SECRET_DETAIL");
    if (this.closeMode === "ignore") return;
    if (this.closeMode === "stall") {
      await new Promise<void>((resolve) => {
        this.finishStalledClose = () => {
          this.closed = true;
          resolve();
        };
      });
      return;
    }
    this.closed = true;
  }
}

class FakeDriver implements SessionDriver {
  enforcement: Partial<EnforcementSupport> = ALL_ENFORCEMENT;
  readonly pages: FakePage[] = [];
  readonly identities = new Map<NativePageHandle, string>();
  readonly routes = new Map<string, RoutePlan>();
  readonly history = new Map<FakePage, { back?: string | null; forward?: string | null }>();
  readonly serverCounts = new Map<string, number>();
  readonly historyCounts = new Map<string, number>();

  createFreshCalls = 0;
  guardInstallCalls = 0;
  guardDisposals = 0;
  popupListenerInstallCalls = 0;
  popupListenerDisposals = 0;
  navigateCalls = 0;
  goBackCalls = 0;
  goForwardCalls = 0;
  peekCalls = 0;
  popupAttempts = 0;
  externalPopupAttempts = 0;
  faultUnsubscribeCalls = 0;

  failNextGuardInstall = false;
  failNextPopupListenerInstall = false;
  navigationHook?: NavigationHook;
  #idCounter = 0;
  readonly #faultListeners = new Set<(fault: DriverFaultKind) => void>();

  nextIdentity(): string {
    this.#idCounter += 1;
    return `identity_${this.#idCounter}`;
  }

  plan(url: string, plan: RoutePlan): void {
    this.routes.set(normalizeUrl(url), plan);
  }

  setHistory(page: FakePage, direction: "back" | "forward", destination: string | null): void {
    const entry = this.history.get(page) ?? {};
    entry[direction] = destination;
    this.history.set(page, entry);
  }

  #increment(map: Map<string, number>, url: string): void {
    const key = normalizeUrl(url);
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  count(url: string): number {
    return this.serverCounts.get(normalizeUrl(url)) ?? 0;
  }

  historyCount(url: string): number {
    return this.historyCounts.get(normalizeUrl(url)) ?? 0;
  }

  async createFreshPage(): Promise<{ page: NativePageHandle; identity: string }> {
    this.createFreshCalls += 1;
    const identity = this.nextIdentity();
    const page = new FakePage(identity);
    this.identities.set(page, identity);
    this.pages.push(page);
    return { page, identity };
  }

  verifyPage(page: NativePageHandle, identity: string): boolean {
    return this.identities.get(page) === identity;
  }

  revokeIdentity(page: FakePage): void {
    this.identities.delete(page);
  }

  async installPageGuard(page: NativePageHandle, guard: PreRequestGuard): Promise<PageGuardHandle> {
    this.guardInstallCalls += 1;
    if (this.failNextGuardInstall) {
      this.failNextGuardInstall = false;
      throw new Error("synthetic guard install failure");
    }
    const fake = page as FakePage;
    fake.guard = guard;
    return {
      dispose: () => {
        this.guardDisposals += 1;
        if (fake.guard === guard) fake.guard = undefined;
      },
    };
  }

  async installPopupListener(page: NativePageHandle, listener: PopupListener): Promise<() => void> {
    this.popupListenerInstallCalls += 1;
    if (this.failNextPopupListenerInstall) {
      this.failNextPopupListenerInstall = false;
      throw new Error("synthetic popup listener failure");
    }
    const fake = page as FakePage;
    fake.popupListener = listener;
    return () => {
      this.popupListenerDisposals += 1;
      if (fake.popupListener === listener) fake.popupListener = undefined;
    };
  }

  async navigate(
    page: NativePageHandle,
    url: string,
    options: { signal: AbortSignal },
  ): Promise<DriverOperationResult> {
    this.navigateCalls += 1;
    const fake = page as FakePage;
    if (!fake.guard) return { status: "blocked", code: "ownership_lost" };
    const decision = await fake.guard({ kind: "document", url });
    if (!decision.allowed) return { status: "blocked", code: decision.code };
    this.#increment(this.serverCounts, decision.normalizedUrl);
    fake.setUrl(decision.normalizedUrl);
    if (this.navigationHook) await this.navigationHook(decision.normalizedUrl, options.signal);
    const plan = this.routes.get(normalizeUrl(decision.normalizedUrl)) ?? {};
    for (const target of plan.redirects ?? []) {
      const redirect = await fake.guard({ kind: "redirect", url: target });
      if (!redirect.allowed) return { status: "blocked", code: redirect.code };
      this.#increment(this.serverCounts, redirect.normalizedUrl);
      fake.setUrl(redirect.normalizedUrl);
    }
    for (const frameUrl of plan.frames ?? []) {
      const frame = await fake.guard({ kind: "subframe", url: frameUrl });
      if (!frame.allowed) return { status: "blocked", code: frame.code };
      this.#increment(this.serverCounts, frame.normalizedUrl);
    }
    return { status: "ok" };
  }

  async goBack(page: NativePageHandle, options: { signal: AbortSignal }): Promise<DriverOperationResult> {
    return this.#historyNavigate(page, "back", options);
  }

  async goForward(page: NativePageHandle, options: { signal: AbortSignal }): Promise<DriverOperationResult> {
    return this.#historyNavigate(page, "forward", options);
  }

  #historyNavigate(
    page: NativePageHandle,
    direction: "back" | "forward",
    options: { signal: AbortSignal },
  ): DriverOperationResult {
    if (direction === "back") this.goBackCalls += 1;
    else this.goForwardCalls += 1;
    if (options.signal.aborted) return { status: "cancelled" };
    const destination = this.history.get(page as FakePage)?.[direction] ?? null;
    if (typeof destination === "string") {
      this.#increment(this.historyCounts, destination);
      (page as FakePage).setUrl(normalizeUrl(destination));
    }
    return { status: "ok" };
  }

  async peekHistory(page: NativePageHandle, direction: "back" | "forward"): Promise<string | null> {
    this.peekCalls += 1;
    await Promise.resolve();
    return this.history.get(page as FakePage)?.[direction] ?? null;
  }

  requestPopup(
    opener: FakePage,
    url: string,
  ): Promise<{ admitted: boolean; code?: NativeErrorCode; tabId?: string; external?: boolean; popupPage?: FakePage }> {
    return this.#requestPopup(opener, url);
  }

  async #requestPopup(
    opener: FakePage,
    url: string,
  ): Promise<{ admitted: boolean; code?: NativeErrorCode; tabId?: string; external?: boolean; popupPage?: FakePage }> {
    this.popupAttempts += 1;
    if (!opener.guard) {
      this.externalPopupAttempts += 1;
      return { admitted: false, external: true };
    }
    const decision = await opener.guard({ kind: "popup-initial", url });
    if (!decision.allowed) return { admitted: false, code: decision.code };
    this.#increment(this.serverCounts, decision.normalizedUrl);
    const identity = this.nextIdentity();
    const popupPage = new FakePage(identity, decision.normalizedUrl);
    this.identities.set(popupPage, identity);
    this.pages.push(popupPage);
    if (!opener.popupListener) return { admitted: false, code: "policy_denied", popupPage };
    const admission: PopupAdmission = await opener.popupListener({
      page: popupPage,
      identity,
      initialUrl: decision.normalizedUrl,
    });
    return { ...admission, popupPage };
  }

  onFault(listener: (fault: DriverFaultKind) => void): () => void {
    this.#faultListeners.add(listener);
    return () => {
      this.faultUnsubscribeCalls += 1;
      this.#faultListeners.delete(listener);
    };
  }

  emitFault(fault: DriverFaultKind): void {
    for (const listener of [...this.#faultListeners]) listener(fault);
  }
}

function makePolicy(overrides: Partial<NativePolicyInput> & { capabilities: readonly string[] }): NormalizedNativePolicy {
  const parsed = normalizeNativePolicy({
    allowedOrigins: ["https://*.fixture.invalid"],
    ...overrides,
  });
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.issues.join(","));
  if (!parsed.ok) throw new Error("invalid test policy");
  return parsed.policy;
}

function makeEngine(driver: FakeDriver, options: Partial<{ operationTimeoutMs: number; cleanupTimeoutMs: number; onAudit: (record: NativeAuditRecord) => void }> = {}): NativeSessionEngine {
  return new NativeSessionEngine({ driver, ...options });
}

async function expectCode(promise: Promise<unknown>, code: NativeErrorCode): Promise<NativeSessionError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof NativeSessionError, `expected NativeSessionError(${code}), got ${String(caught)}`);
  assert.equal(caught.code, code);
  return caught;
}

async function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readSession(driver: FakeDriver, policy: NormalizedNativePolicy): Promise<{ engine: NativeSessionEngine; session: NativeSession; page: FakePage }> {
  const engine = makeEngine(driver);
  const session = await engine.createSession({ policy });
  const page = driver.pages[0];
  assert.ok(page);
  return { engine, session, page };
}

test("fails closed on invalid policy and missing enforcement before creating any page", async () => {
  const driver = new FakeDriver();
  const engine = makeEngine(driver);
  await expectCode(
    engine.createSession({ policy: { capabilities: ["navigate", "evaluate"], allowedOrigins: ["https://*.fixture.invalid"] } }),
    "unsupported_capability",
  );
  assert.equal(driver.createFreshCalls, 0);
  assert.equal(driver.guardInstallCalls, 0);

  const basePolicy = { capabilities: ["navigate", "popups", "history"], allowedOrigins: ["https://*.fixture.invalid"] };
  const requiredKeys: (keyof EnforcementSupport)[] = [
    "preRequestNavigation",
    "preRequestRedirects",
    "preRequestFrames",
    "preRequestPopupInitial",
    "popupOpenerVerification",
    "historyDestinationCheck",
  ];
  for (const key of requiredKeys) {
    const missingDriver = new FakeDriver();
    missingDriver.enforcement = { ...ALL_ENFORCEMENT, [key]: false };
    const missingEngine = makeEngine(missingDriver);
    const error = await expectCode(missingEngine.createSession({ policy: basePolicy }), "unsupported_enforcement");
    assert.equal(error.message.includes("SECRET"), false);
    assert.equal(missingDriver.createFreshCalls, 0, `no fresh page for missing ${key}`);
    assert.equal(missingDriver.guardInstallCalls, 0);
  }

  // Missing popup initial request enforcement fails closed even when only popups are requested.
  const popupDriver = new FakeDriver();
  popupDriver.enforcement = { ...ALL_ENFORCEMENT, preRequestPopupInitial: false };
  await expectCode(
    makeEngine(popupDriver).createSession({
      policy: { capabilities: ["navigate", "popups"], allowedOrigins: ["https://*.fixture.invalid"] },
    }),
    "unsupported_enforcement",
  );
  assert.equal(popupDriver.createFreshCalls, 0);

  const badDriver = {} as unknown as SessionDriver;
  assert.throws(() => new NativeSessionEngine({ driver: badDriver }), (error: unknown) => {
    return error instanceof NativeSessionError && error.code === "invalid_configuration";
  });

  const engineDriver = new FakeDriver();
  const validEngine = makeEngine(engineDriver);
  await expectCode(
    validEngine.createSession({ policy: basePolicy, signal: AbortSignal.abort() }),
    "cancelled",
  );
  assert.equal(engineDriver.createFreshCalls, 0);
});

test("fresh page setup installs guards/listeners and fails closed cleanly on instrumentation failure", async () => {
  const driver = new FakeDriver();
  const humanPage = new FakePage("human_identity");
  const { session, page } = await readSession(driver, makePolicy({ capabilities: ["navigate"] }));
  assert.equal(session.state, "active");
  assert.equal(session.backend, "native");
  assert.match(session.id, /^sess_/);
  assert.equal(session.id.includes("fixture"), false);
  const tabs = session.ownedTabs();
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0]?.state, "open");
  assert.equal(tabs[0]?.id, session.activeTabId);
  assert.equal(tabs[0]?.id.includes("fixture"), false);
  assert.equal(driver.createFreshCalls, 1);
  assert.equal(driver.guardInstallCalls, 1);
  assert.equal(driver.popupListenerInstallCalls, 1);
  assert.ok(page.guard);
  assert.ok(page.popupListener);
  assert.equal(humanPage.closeCalls, 0);
  await session.close();
  assert.equal(humanPage.closeCalls, 0);
  assert.equal(driver.guardDisposals, 1);
  assert.equal(driver.popupListenerDisposals, 1);

  const guardFailDriver = new FakeDriver();
  guardFailDriver.failNextGuardInstall = true;
  const guardFailEngine = makeEngine(guardFailDriver);
  await expectCode(
    guardFailEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) }),
    "unsupported_enforcement",
  );
  assert.equal(guardFailDriver.pages[0]?.closeCalls, 1, "verified fresh page is closed on setup failure");
  assert.equal(guardFailDriver.pages[0]?.closed, true);

  const listenerFailDriver = new FakeDriver();
  listenerFailDriver.failNextPopupListenerInstall = true;
  const listenerFailEngine = makeEngine(listenerFailDriver);
  await expectCode(
    listenerFailEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) }),
    "unsupported_enforcement",
  );
  assert.equal(listenerFailDriver.pages[0]?.closeCalls, 1);
  assert.equal(listenerFailDriver.pages[0]?.closed, true);
  assert.equal(listenerFailDriver.guardDisposals, 1);
});

test("enforces capabilities and URL policy before driver access, with positive and negative controls", async () => {
  const driver = new FakeDriver();
  const engine = makeEngine(driver);
  const session = await engine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const page = driver.pages[0];
  assert.ok(page);
  const tab = session.ownedTabs()[0];
  assert.ok(tab);

  const allowedUrl = "https://www.fixture.invalid/start?token=SECRET_QUERY#SECRET_FRAG";
  const ok = await session.navigate(tab.id, allowedUrl);
  assert.equal(ok.tabId, tab.id);
  assert.equal(ok.generation, 1);
  assert.equal(driver.count(allowedUrl), 1);

  for (const deniedUrl of [
    "https://denied.invalid/steal?token=SECRET_QUERY",
    "javascript:alert('SECRET_QUERY')",
    "data:text/html,SECRET_QUERY",
    "file:///etc/passwd",
    "about:blank",
    "https://www.fixture.invalid:444/",
  ]) {
    const error = await expectCode(session.navigate(tab.id, deniedUrl), "policy_denied");
    assert.equal(error.message.includes("SECRET_QUERY"), false);
    assert.equal(error.message.includes("denied.invalid"), false);
    assert.equal(driver.count(deniedUrl), 0);
  }
  assert.equal(driver.navigateCalls, 1);
  assert.equal(session.ownedTabs()[0]?.generation, 1);

  const noNavigateDriver = new FakeDriver();
  const noNavigateEngine = makeEngine(noNavigateDriver);
  const noNavigateSession = await noNavigateEngine.createSession({
    policy: makePolicy({ capabilities: [] }),
  });
  const noNavigateTab = noNavigateSession.ownedTabs()[0];
  assert.ok(noNavigateTab);
  await expectCode(noNavigateSession.navigate(noNavigateTab.id, "https://www.fixture.invalid/"), "policy_denied");
  assert.equal(noNavigateDriver.navigateCalls, 0);
  assert.equal(noNavigateDriver.count("https://www.fixture.invalid/"), 0);

  const rawFailureDriver = new FakeDriver();
  rawFailureDriver.navigationHook = async () => {
    throw new Error("SECRET_RAW_DRIVER_ERROR");
  };
  const rawEngine = makeEngine(rawFailureDriver);
  const rawSession = await rawEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const rawTab = rawSession.ownedTabs()[0];
  assert.ok(rawTab);
  const rawError = await expectCode(rawSession.navigate(rawTab.id, "https://www.fixture.invalid/"), "unexpected_error");
  assert.equal(rawError.message.includes("SECRET_RAW_DRIVER_ERROR"), false);
});

test("redirect and frame requests are blocked before access using fixture counters", async () => {
  const positiveDriver = new FakeDriver();
  const positiveEngine = makeEngine(positiveDriver);
  const positive = await positiveEngine.createSession({
    policy: makePolicy({ capabilities: ["navigate", "frames"] }),
  });
  const positiveTab = positive.ownedTabs()[0];
  assert.ok(positiveTab);
  const startUrl = "https://www.fixture.invalid/start";
  const redirectUrl = "https://www.fixture.invalid/next";
  const frameUrl = "https://www.fixture.invalid/frame";
  positiveDriver.plan(startUrl, { redirects: [redirectUrl], frames: [frameUrl] });
  const okOutcome = await positive.navigate(positiveTab.id, startUrl);
  assert.equal(okOutcome.generation, 1);
  assert.equal(positiveDriver.count(startUrl), 1);
  assert.equal(positiveDriver.count(redirectUrl), 1);
  assert.equal(positiveDriver.count(frameUrl), 1);

  const redirectDriver = new FakeDriver();
  const redirectEngine = makeEngine(redirectDriver);
  const redirectSession = await redirectEngine.createSession({
    policy: makePolicy({ capabilities: ["navigate", "frames"] }),
  });
  const redirectTab = redirectSession.ownedTabs()[0];
  assert.ok(redirectTab);
  const deniedRedirect = "https://denied.invalid/next?secret=SECRET";
  redirectDriver.plan(startUrl, { redirects: [deniedRedirect] });
  await expectCode(redirectSession.navigate(redirectTab.id, startUrl), "policy_denied");
  assert.equal(redirectDriver.count(startUrl), 1);
  assert.equal(redirectDriver.count(deniedRedirect), 0, "redirect target blocked before request");

  const noFramesDriver = new FakeDriver();
  const noFramesEngine = makeEngine(noFramesDriver);
  const noFrames = await noFramesEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const noFramesTab = noFrames.ownedTabs()[0];
  assert.ok(noFramesTab);
  noFramesDriver.plan(startUrl, { frames: [frameUrl] });
  await expectCode(noFrames.navigate(noFramesTab.id, startUrl), "policy_denied");
  assert.equal(noFramesDriver.count(startUrl), 1);
  assert.equal(noFramesDriver.count(frameUrl), 0, "frame blocked before request without frames capability");

  const deniedFrameDriver = new FakeDriver();
  const deniedFrameEngine = makeEngine(deniedFrameDriver);
  const deniedFrame = await deniedFrameEngine.createSession({
    policy: makePolicy({ capabilities: ["navigate", "frames"] }),
  });
  const deniedFrameTab = deniedFrame.ownedTabs()[0];
  assert.ok(deniedFrameTab);
  deniedFrameDriver.plan(startUrl, { frames: ["https://denied.invalid/frame"] });
  await expectCode(deniedFrame.navigate(deniedFrameTab.id, startUrl), "policy_denied");
  assert.equal(deniedFrameDriver.count("https://denied.invalid/frame"), 0);
});

test("history destinations are validated before back/forward and missing enforcement fails closed", async () => {
  const driver = new FakeDriver();
  const { session, page } = await readSession(driver, makePolicy({ capabilities: ["navigate", "history"] }));
  const tab = session.ownedTabs()[0];
  assert.ok(tab);

  const allowedHistory = "https://www.fixture.invalid/previous";
  driver.setHistory(page, "back", allowedHistory);
  const outcome = await session.back(tab.id);
  assert.equal(outcome.generation, 1);
  assert.equal(driver.peekCalls, 1);
  assert.equal(driver.goBackCalls, 1);
  assert.equal(driver.historyCount(allowedHistory), 1);

  driver.setHistory(page, "forward", "https://denied.invalid/forward");
  driver.peekCalls = 0;
  await expectCode(session.forward(tab.id), "policy_denied");
  assert.equal(driver.peekCalls, 1);
  assert.equal(driver.goForwardCalls, 0, "disallowed history target never navigates");
  assert.equal(driver.historyCount("https://denied.invalid/forward"), 0);

  driver.setHistory(page, "back", null);
  driver.peekCalls = 0;
  await expectCode(session.back(tab.id), "policy_denied");
  assert.equal(driver.peekCalls, 1);
  assert.equal(driver.goBackCalls, 1, "no additional back call when destination is missing");

  const noHistoryDriver = new FakeDriver();
  const noHistoryEngine = makeEngine(noHistoryDriver);
  const noHistory = await noHistoryEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const noHistoryTab = noHistory.ownedTabs()[0];
  assert.ok(noHistoryTab);
  await expectCode(noHistory.back(noHistoryTab.id), "policy_denied");
  assert.equal(noHistoryDriver.peekCalls, 0);
  assert.equal(noHistoryDriver.goBackCalls, 0);
});

test("popups require an owned opener and approved policy before the initial request", async () => {
  const driver = new FakeDriver();
  const { session, page } = await readSession(driver, makePolicy({ capabilities: ["navigate", "popups", "tabs"] }));
  const opener = session.ownedTabs()[0];
  assert.ok(opener);
  const popupUrl = "https://www.fixture.invalid/popup?token=SECRET";

  const positive = await driver.requestPopup(page, popupUrl);
  assert.equal(positive.admitted, true);
  assert.ok(positive.tabId);
  assert.equal(driver.count(popupUrl), 1);
  assert.equal(driver.pages.length, 2, "popup page created after allowed initial request");
  const tabs = session.ownedTabs();
  assert.equal(tabs.length, 2);
  const popupTab = tabs.find((tab) => tab.id === positive.tabId);
  assert.ok(popupTab);
  assert.equal(popupTab.openerTabId, opener.id);
  assert.notEqual(popupTab.id, opener.id);
  assert.equal(popupTab.id.includes("fixture"), false);
  assert.ok(positive.popupPage?.guard, "popup page receives its own guard");
  assert.equal(driver.guardInstallCalls, 2);
  assert.equal(driver.popupListenerInstallCalls, 2);

  const deniedOriginUrl = "https://denied.invalid/popup?token=SECRET";
  const deniedOrigin = await driver.requestPopup(page, deniedOriginUrl);
  assert.equal(deniedOrigin.admitted, false);
  assert.equal(deniedOrigin.code, "policy_denied");
  assert.equal(driver.count(deniedOriginUrl), 0);
  assert.equal(driver.pages.length, 2, "denied popup never creates a page");

  const noPopupDriver = new FakeDriver();
  const noPopupEngine = makeEngine(noPopupDriver);
  const noPopup = await noPopupEngine.createSession({
    policy: makePolicy({ capabilities: ["navigate"] }),
  });
  const noPopupPage = noPopupDriver.pages[0];
  assert.ok(noPopupPage);
  const deniedCapability = await noPopupDriver.requestPopup(noPopupPage, "https://www.fixture.invalid/popup");
  assert.equal(deniedCapability.admitted, false);
  assert.equal(deniedCapability.code, "policy_denied");
  assert.equal(noPopupDriver.count("https://www.fixture.invalid/popup"), 0);
  assert.equal(noPopupDriver.pages.length, 1);
  assert.equal(noPopup.ownedTabs().length, 1);

  const humanPage = new FakePage("human_popup_identity");
  const unowned = await driver.requestPopup(humanPage, "https://www.fixture.invalid/popup-human");
  assert.equal(unowned.admitted, false);
  assert.equal(unowned.external, true);
  assert.equal(session.ownedTabs().length, 2, "human popup is never adopted");

  driver.revokeIdentity(page);
  const lostOpener = await driver.requestPopup(page, "https://www.fixture.invalid/popup-lost");
  assert.equal(lostOpener.admitted, false);
  assert.equal(lostOpener.code, "ownership_lost");
  assert.equal(driver.count("https://www.fixture.invalid/popup-lost"), 0);
  assert.equal(session.ownedTabs().length, 2);
});

test("peer and human tabs are isolated across sessions and cleanup closes only owned verified pages", async () => {
  const driver = new FakeDriver();
  const engine = makeEngine(driver);
  const policy = makePolicy({ capabilities: ["navigate", "popups", "tabs", "close"] });
  const sessionA = await engine.createSession({ policy });
  const pageA = driver.pages[0];
  assert.ok(pageA);
  const sessionB = await engine.createSession({ policy });
  const pageB = driver.pages[1];
  assert.ok(pageB);
  const humanPage = new FakePage("human_external_identity", "https://human.fixture.invalid/");

  const tabA = sessionA.ownedTabs()[0];
  const tabB = sessionB.ownedTabs()[0];
  assert.ok(tabA);
  assert.ok(tabB);
  assert.notEqual(tabA.id, tabB.id);
  assert.equal(tabA.sessionId, sessionA.id);
  assert.equal(tabB.sessionId, sessionB.id);

  await sessionA.navigate(tabA.id, "https://www.fixture.invalid/a");
  await sessionB.navigate(tabB.id, "https://www.fixture.invalid/b");
  assert.equal(driver.count("https://www.fixture.invalid/a"), 1);
  assert.equal(driver.count("https://www.fixture.invalid/b"), 1);

  // Session A cannot close or operate on session B's tab.
  await expectCode(sessionA.closeTab(tabB.id), "ownership_lost");
  assert.equal(pageB.closeCalls, 0);
  assert.equal(pageB.closed, false);
  await expectCode(sessionA.navigate(tabB.id, "https://www.fixture.invalid/x"), "ownership_lost");
  assert.equal(driver.count("https://www.fixture.invalid/x"), 0);
  assert.equal(sessionB.ownedTabs()[0]?.state, "open");

  // Session B popup stays with B; A's tab list and pages are unchanged.
  const popup = await driver.requestPopup(pageB, "https://www.fixture.invalid/b-popup");
  assert.equal(popup.admitted, true);
  assert.equal(sessionA.ownedTabs().length, 1);
  assert.equal(sessionB.ownedTabs().length, 2);

  // A human popup on an unowned page is ignored.
  const humanPopup = await driver.requestPopup(humanPage, "https://www.fixture.invalid/human-popup");
  assert.equal(humanPopup.admitted, false);
  assert.equal(humanPopup.external, true);
  assert.equal(humanPage.closeCalls, 0);

  // Session A close closes only A's page; B and human remain intact.
  const reportA = await sessionA.close();
  assert.equal(reportA.closed, 1);
  assert.equal(reportA.unconfirmed, false);
  assert.equal(pageA.closeCalls, 1);
  assert.equal(pageB.closeCalls, 0);
  assert.equal(humanPage.closeCalls, 0);
  assert.equal(sessionA.state, "closed");
  assert.equal(sessionB.state, "active");
  await sessionB.navigate(tabB.id, "https://www.fixture.invalid/b2");
  assert.equal(driver.count("https://www.fixture.invalid/b2"), 1);

  const reportB = await sessionB.close();
  assert.equal(reportB.closed, 2);
  assert.equal(pageB.closeCalls, 1);
  assert.equal(popup.popupPage?.closeCalls, 1);
  assert.equal(humanPage.closeCalls, 0);
  assert.equal(humanPage.closed, false);
  engine.dispose();
  assert.equal(driver.faultUnsubscribeCalls, 1);
});

test("operations and transitions are serialized; queued cancellation never dispatches", async () => {
  const driver = new FakeDriver();
  const engine = makeEngine(driver);
  const session = await engine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const tab = session.ownedTabs()[0];
  assert.ok(tab);

  const startResolvers: Array<() => void> = [];
  const releaseResolvers: Array<() => void> = [];
  let hookCount = 0;
  const waitStart = (index: number): Promise<void> =>
    new Promise<void>((resolve) => {
      startResolvers[index] = resolve;
    });
  driver.navigationHook = () =>
    new Promise<void>((resolve) => {
      const index = hookCount;
      hookCount += 1;
      releaseResolvers[index] = resolve;
      startResolvers[index]?.();
    });

  const start1 = waitStart(0);
  const start2 = waitStart(1);
  const nav1 = session.navigate(tab.id, "https://www.fixture.invalid/one");
  await start1;
  const nav2 = session.navigate(tab.id, "https://www.fixture.invalid/two");
  const pause = session.pause();
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  assert.equal(driver.navigateCalls, 1, "second navigation waits for the first");
  assert.equal(session.state, "active", "pause waits behind queued operations");
  assert.equal(session.ownedTabs()[0]?.generation, 0);
  releaseResolvers[0]?.();
  const first = await nav1;
  assert.equal(first.generation, 1);
  await start2;
  assert.equal(driver.navigateCalls, 2);
  assert.equal(session.state, "active", "pause still waits for the second navigation");
  releaseResolvers[1]?.();
  const second = await nav2;
  assert.equal(second.generation, 2);
  await pause;
  assert.equal(session.state, "paused");
  await expectCode(session.navigate(tab.id, "https://www.fixture.invalid/three"), "policy_denied");
  assert.equal(driver.navigateCalls, 2);
  await session.resume();
  assert.equal(session.state, "active");

  // Abort a queued operation before it starts: no driver call.
  const start3 = waitStart(2);
  const gated = session.navigate(tab.id, "https://www.fixture.invalid/four");
  await start3;
  const controller = new AbortController();
  const queued = session.navigate(tab.id, "https://www.fixture.invalid/five", { signal: controller.signal });
  controller.abort();
  releaseResolvers[2]?.();
  await gated;
  await expectCode(queued, "cancelled");
  assert.equal(driver.navigateCalls, 3, "cancelled queued operation never reached the driver");
  assert.equal(driver.count("https://www.fixture.invalid/five"), 0);

  // Pre-aborted operation fails before any dispatch.
  await expectCode(
    session.navigate(tab.id, "https://www.fixture.invalid/six", { signal: AbortSignal.abort() }),
    "cancelled",
  );
  assert.equal(driver.navigateCalls, 3);
  assert.equal(driver.count("https://www.fixture.invalid/six"), 0);
  await session.close();
});

test("cancellation, timeout and tunnel loss mark uncertain outcomes without replay", async () => {
  const cancelDriver = new FakeDriver();
  let cancelStartedResolve!: () => void;
  const cancelStarted = new Promise<void>((resolve) => {
    cancelStartedResolve = resolve;
  });
  cancelDriver.navigationHook = (_url, signal) =>
    new Promise<void>((_resolve, reject) => {
      cancelStartedResolve();
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  const cancelEngine = makeEngine(cancelDriver);
  const cancelSession = await cancelEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const cancelTab = cancelSession.ownedTabs()[0];
  assert.ok(cancelTab);
  const controller = new AbortController();
  const cancelled = cancelSession.navigate(cancelTab.id, "https://www.fixture.invalid/cancel", {
    signal: controller.signal,
  });
  await cancelStarted;
  controller.abort();
  await expectCode(cancelled, "outcome_unknown");
  assert.equal(cancelDriver.navigateCalls, 1);
  assert.equal(cancelDriver.count("https://www.fixture.invalid/cancel"), 1);
  assert.equal(cancelSession.ownedTabs()[0]?.state, "uncertain");
  await expectCode(cancelSession.navigate(cancelTab.id, "https://www.fixture.invalid/cancel"), "outcome_unknown");
  assert.equal(cancelDriver.navigateCalls, 1, "uncertain action is never replayed");
  const retryReport = await cancelSession.close();
  assert.equal(retryReport.closed, 1);
  assert.equal(cancelDriver.pages[0]?.closeCalls, 1);

  const timeoutDriver = new FakeDriver();
  let timeoutStartedResolve!: () => void;
  const timeoutStarted = new Promise<void>((resolve) => {
    timeoutStartedResolve = resolve;
  });
  timeoutDriver.navigationHook = () => {
    timeoutStartedResolve();
    return new Promise<void>(() => {});
  };
  const timeoutEngine = makeEngine(timeoutDriver, { operationTimeoutMs: 40 });
  const timeoutSession = await timeoutEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const timeoutTab = timeoutSession.ownedTabs()[0];
  assert.ok(timeoutTab);
  const timedOut = timeoutSession.navigate(timeoutTab.id, "https://www.fixture.invalid/timeout");
  await timeoutStarted;
  await expectCode(timedOut, "outcome_unknown");
  assert.equal(timeoutSession.ownedTabs()[0]?.state, "uncertain");
  await expectCode(timeoutSession.navigate(timeoutTab.id, "https://www.fixture.invalid/timeout"), "outcome_unknown");
  assert.equal(timeoutDriver.navigateCalls, 1, "timed-out action is never replayed");
  const timeoutReport = await timeoutSession.close();
  assert.equal(timeoutReport.closed, 1);
  assert.equal(timeoutDriver.pages[0]?.closeCalls, 1);

  const faultDriver = new FakeDriver();
  let faultStartedResolve!: () => void;
  const faultStarted = new Promise<void>((resolve) => {
    faultStartedResolve = resolve;
  });
  faultDriver.navigationHook = (_url, signal) => {
    faultStartedResolve();
    return new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("tunnel gone")), { once: true });
    });
  };
  const faultEngine = makeEngine(faultDriver);
  const faultSession = await faultEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const faultTab = faultSession.ownedTabs()[0];
  const faultPage = faultDriver.pages[0];
  assert.ok(faultTab);
  assert.ok(faultPage);
  const inFlight = faultSession.navigate(faultTab.id, "https://www.fixture.invalid/fault");
  await faultStarted;
  faultDriver.emitFault("tunnel_lost");
  await expectCode(inFlight, "outcome_unknown");
  assert.equal(faultSession.state, "disconnected");
  assert.equal(faultSession.ownedTabs()[0]?.state, "lost");
  assert.equal(faultPage.closeCalls, 0);
  await expectCode(faultSession.navigate(faultTab.id, "https://www.fixture.invalid/after-fault"), "connection_unavailable");
  assert.equal(faultDriver.navigateCalls, 1, "no replay after tunnel loss");
  const faultReport = await faultSession.close();
  assert.equal(faultReport.unconfirmed, true);
  assert.equal(faultReport.lost, 1);
  assert.deepEqual(faultReport.unclosedTabIds, [faultTab.id]);
  assert.equal(faultPage.closeCalls, 0, "lost page is left untouched");
  assert.equal(faultPage.closed, false);

  const crashDriver = new FakeDriver();
  const { session: crashSession } = await readSession(crashDriver, makePolicy({ capabilities: ["navigate"] }));
  const crashPage = crashDriver.pages[0];
  assert.ok(crashPage);
  crashDriver.emitFault("browser_crashed");
  assert.equal(crashSession.state, "disconnected");
  assert.equal(crashSession.ownedTabs()[0]?.state, "lost");
  const crashReport = await crashSession.close();
  assert.equal(crashReport.unconfirmed, true);
  assert.equal(crashReport.lost, 1);
  assert.equal(crashPage.closeCalls, 0);
  assert.equal(crashPage.closed, false);
});

test("cleanup reports unconfirmed outcomes for lost identity and failed closes", async () => {
  const driver = new FakeDriver();
  const { session, page } = await readSession(driver, makePolicy({ capabilities: ["navigate"] }));
  const tab = session.ownedTabs()[0];
  assert.ok(tab);
  driver.revokeIdentity(page);
  const report = await session.close();
  assert.equal(report.closed, 0);
  assert.equal(report.lost, 1);
  assert.equal(report.unconfirmed, true);
  assert.deepEqual(report.unclosedTabIds, [tab.id]);
  assert.equal(page.closeCalls, 0);
  assert.equal(page.closed, false);
  assert.equal(session.state, "closed");

  const failDriver = new FakeDriver();
  const { session: failSession, page: failPage } = await readSession(failDriver, makePolicy({ capabilities: ["navigate"] }));
  const failTab = failSession.ownedTabs()[0];
  assert.ok(failTab);
  failPage.closeMode = "throw";
  const failReport = await failSession.close();
  assert.equal(failReport.failed, 1);
  assert.equal(failReport.unconfirmed, true);
  assert.deepEqual(failReport.unclosedTabIds, [failTab.id]);
  assert.equal(failPage.closeCalls, 1);
  assert.equal(failPage.closed, false);
  assert.equal(failSession.state, "closed");

  const closeTabDriver = new FakeDriver();
  const { session: closeTabSession, page: closeTabPage } = await readSession(
    closeTabDriver,
    makePolicy({ capabilities: ["navigate", "close"] }),
  );
  const closeTab = closeTabSession.ownedTabs()[0];
  assert.ok(closeTab);
  closeTabPage.closeMode = "throw";
  await expectCode(closeTabSession.closeTab(closeTab.id), "outcome_unknown");
  assert.equal(closeTabPage.closeCalls, 1);
  assert.equal(closeTabPage.closed, false);
  assert.equal(closeTabSession.ownedTabs()[0]?.state, "uncertain");
  const cleanup = await closeTabSession.close();
  assert.equal(cleanup.unconfirmed, true);
  assert.equal(cleanup.failed, 1);
  assert.equal(closeTabPage.closeCalls, 2);
});

test("capabilities for tabs/close and bounded output are enforced by the session", async () => {
  const driver = new FakeDriver();
  const engine = makeEngine(driver);
  const session = await engine.createSession({
    policy: makePolicy({ capabilities: ["navigate", "tabs", "close"], maxOutputBytes: 128 }),
  });
  const initial = session.ownedTabs()[0];
  assert.ok(initial);
  const opened = await session.openTab();
  assert.equal(opened.id === initial.id, false);
  assert.equal(opened.state, "open");
  assert.equal(session.activeTabId, opened.id);
  assert.equal(driver.createFreshCalls, 2);
  await session.closeTab(opened.id);
  assert.equal(driver.pages[1]?.closed, true);
  assert.equal(driver.pages[1]?.closeCalls, 1);
  assert.equal(session.activeTabId, initial.id);

  const bounded = session.boundOutput("é".repeat(200));
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.bytes <= 128, true);
  assert.equal(bounded.text.includes("\uFFFD"), false);
  const small = session.boundOutput("ok");
  assert.equal(small.text, "ok");
  assert.equal(small.truncated, false);

  const noCloseDriver = new FakeDriver();
  const noCloseEngine = makeEngine(noCloseDriver);
  const noClose = await noCloseEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const noCloseTab = noClose.ownedTabs()[0];
  assert.ok(noCloseTab);
  await expectCode(noClose.closeTab(noCloseTab.id), "policy_denied");
  assert.equal(noCloseDriver.pages[0]?.closeCalls, 0);
  const trustedCleanup = await noClose.close();
  assert.equal(trustedCleanup.closed, 1);
  assert.equal(noCloseDriver.pages[0]?.closeCalls, 1);
});

test("audit records stay opaque and redacted across success, denial and cleanup", async () => {
  const theSecret = "SECRET_TOKEN_AUDIT_987";
  const deniedOrigin = "https://denied.invalid/private";
  const records: NativeAuditRecord[] = [];
  const driver = new FakeDriver();
  const engine = makeEngine(driver, { onAudit: (record) => records.push(record) });
  const session = await engine.createSession({
    policy: makePolicy({
      capabilities: ["navigate", "popups"],
      allowedOrigins: ["https://*.fixture.invalid"],
    }),
  });
  const tab = session.ownedTabs()[0];
  assert.ok(tab);
  const page = driver.pages[0];
  assert.ok(page);

  await session.navigate(tab.id, `https://www.fixture.invalid/page?token=${theSecret}#${theSecret}`);
  await expectCode(
    session.navigate(tab.id, `${deniedOrigin}/path?token=${theSecret}`),
    "policy_denied",
  );
  await expectCode(
    driver.requestPopup(page, `${deniedOrigin}/popup?token=${theSecret}`).then((result) => {
      if (result.admitted) throw new Error("popup should not be admitted");
      throw new NativeSessionError(result.code ?? "policy_denied", "popup denied");
    }),
    "policy_denied",
  );
  const report = await session.close();
  assert.equal(report.closed, 1);

  const allowedKeys = new Set([
    "backend",
    "sessionId",
    "operation",
    "tabId",
    "durationMs",
    "outputBytes",
    "truncated",
    "errorCode",
    "cleanup",
  ]);
  assert.ok(records.length >= 3);
  for (const record of records) {
    assert.equal(record.backend, "native");
    for (const key of Object.keys(record)) assert.equal(allowedKeys.has(key), true, `unexpected audit key ${key}`);
    assert.equal(record.sessionId, session.id);
    if (record.tabId !== null) assert.match(record.tabId, /^tab_/);
    const serialized = JSON.stringify(record);
    assert.equal(serialized.includes(theSecret), false);
    assert.equal(serialized.includes("fixture.invalid"), false);
    assert.equal(serialized.includes("denied.invalid"), false);
    assert.equal(serialized.includes("token="), false);
  }
  const closeRecord = records.find((record) => record.operation === "close");
  assert.ok(closeRecord);
  assert.equal(closeRecord.cleanup?.closed, 1);
  assert.equal(closeRecord.errorCode, null);

  const funkyDriver = new FakeDriver();
  const funkyRecords: NativeAuditRecord[] = [];
  const funkyEngine = makeEngine(funkyDriver, { onAudit: (record) => funkyRecords.push(record) });
  const funkySession = await funkyEngine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const funkyTab = funkySession.ownedTabs()[0];
  assert.ok(funkyTab);
  await expectCode(funkySession.navigate(funkyTab.id, "javascript:alert('SECRET')"), "policy_denied");
  assert.equal(JSON.stringify(funkyRecords).includes("SECRET"), false);
  assert.equal(sessionErrorCode(new Error("SECRET")), "unexpected_error");
});

class SessionSnapshotLocator implements SnapshotLocator {
  readonly page: SessionSnapshotPage;
  readonly rawRef: string;

  constructor(page: SessionSnapshotPage, rawRef: string) {
    this.page = page;
    this.rawRef = rawRef;
  }

  async ariaSnapshotJSON(_options?: SnapshotAriaOptions): Promise<unknown> {
    return { role: "button", name: "One", ref: this.rawRef };
  }

  async count(): Promise<number> {
    if (this.page.closed) return 0;
    return this.page.rawRefs.has(this.rawRef) ? 1 : 0;
  }

  async click(options: { timeout?: number; signal?: AbortSignal }): Promise<void> {
    this.page.clickCalls += 1;
    this.page.clickedRefs.push(this.rawRef);
    this.page.lastClickOptions = options;
  }
}

class SessionSnapshotPage extends FakePage implements SnapshotPage<SessionSnapshotLocator> {
  readonly rawRefs = new Set<string>(["e1", "e2"]);
  readonly snapshotGates: Promise<void>[] = [];
  onSnapshotStart?: () => void;
  clickCalls = 0;
  readonly clickedRefs: string[] = [];
  lastClickOptions: { timeout?: number; signal?: AbortSignal } | null = null;

  constructor(identity: string) {
    super(identity, "about:blank");
  }

  async ariaSnapshotJSON(_options?: SnapshotAriaOptions): Promise<unknown> {
    const gate = this.snapshotGates.shift();
    if (gate) {
      this.onSnapshotStart?.();
      await gate;
    }
    return [
      {
        role: "main",
        children: [
          { role: "button", name: "One", ref: "e1" },
          { role: "button", name: "Two", ref: "e2" },
        ],
      },
    ];
  }

  getByRef(ref: string): SessionSnapshotLocator {
    return new SessionSnapshotLocator(this, ref);
  }
}

class SessionSnapshotDriver extends FakeDriver {
  readonly snapshotPages: SessionSnapshotPage[] = [];

  override async createFreshPage(): Promise<{ page: NativePageHandle; identity: string }> {
    const identity = this.nextIdentity();
    const page = new SessionSnapshotPage(identity);
    this.identities.set(page, identity);
    this.pages.push(page);
    this.snapshotPages.push(page);
    return { page, identity };
  }

  getSnapshotSource(page: NativePageHandle): SnapshotPage | null {
    return page instanceof SessionSnapshotPage ? page : null;
  }
}

function snapshotRefFor(text: string, name: string): string {
  const line = text.split("\n").find((entry) => entry.includes(`button "${name}"`));
  assert.ok(line, `expected ${name} in snapshot`);
  const match = /\[ref=(r[0-9]+)\]/.exec(line);
  assert.ok(match?.[1], `expected ref in line: ${line}`);
  return match[1];
}

test("session invalidates snapshots per tab on mutation/navigation and session-wide on switch/close", async () => {
  const driver = new SessionSnapshotDriver();
  const engine = makeEngine(driver);
  const session = await engine.createSession({
    policy: makePolicy({ capabilities: ["navigate", "snapshot", "click", "tabs", "close"] }),
  });
  const page = driver.snapshotPages[0];
  assert.ok(page);
  const tab = session.ownedTabs()[0];
  assert.ok(tab);
  assert.ok(session.snapshots);

  const first = await session.snapshot({ maxBytes: 16_384 });
  const firstRef = snapshotRefFor(first.text, "One");
  const clicked = await session.click({ ref: firstRef });
  assert.equal(clicked.tabId, tab.id);
  assert.equal(page.clickCalls, 1);
  assert.equal(page.clickedRefs[0], "e1");
  assert.equal(page.lastClickOptions?.timeout, 5000);
  await expectCode(session.click({ ref: firstRef }), "stale_ref");
  assert.equal(page.clickCalls, 1);

  const second = await session.snapshot({ maxBytes: 16_384 });
  const secondRef = snapshotRefFor(second.text, "One");
  await session.navigate(tab.id, "https://www.fixture.invalid/next");
  await expectCode(session.click({ ref: secondRef }), "stale_ref");

  const third = await session.snapshot({ maxBytes: 16_384 });
  const thirdRef = snapshotRefFor(third.text, "One");
  const opened = await session.openTab();
  assert.equal(session.activeTabId, opened.id);
  await expectCode(session.click({ ref: thirdRef }), "stale_ref");

  const fourth = await session.snapshot({ tabId: tab.id, maxBytes: 16_384 });
  const fourthRef = snapshotRefFor(fourth.text, "One");
  await session.closeTab(opened.id);
  await expectCode(session.click({ tabId: tab.id, ref: fourthRef }), "stale_ref");
  const report = await session.close();
  assert.equal(report.closed, 1);
  assert.equal(report.unconfirmed, false);
  engine.dispose();
});

test("session pause blocks automation/cleanup and handback revalidates origin before requiring a fresh snapshot", async () => {
  const driver = new SessionSnapshotDriver();
  const engine = makeEngine(driver);
  const session = await engine.createSession({
    policy: makePolicy({ capabilities: ["navigate", "snapshot", "click"] }),
  });
  const page = driver.snapshotPages[0];
  assert.ok(page);
  const tab = session.ownedTabs()[0];
  assert.ok(tab);
  await session.navigate(tab.id, "https://www.fixture.invalid/start");
  const first = await session.snapshot({ maxBytes: 16_384 });
  const firstRef = snapshotRefFor(first.text, "One");

  await session.pause();
  assert.equal(session.state, "paused");
  await expectCode(session.click({ ref: firstRef }), "policy_denied");
  await expectCode(session.close(), "policy_denied");
  assert.equal(session.state, "paused");
  assert.equal(page.closeCalls, 0);
  assert.equal(page.clickCalls, 0);

  page.setUrl("https://denied.invalid/human");
  await expectCode(session.resume(), "policy_denied");
  assert.equal(session.state, "paused");
  assert.equal(page.closeCalls, 0);

  page.setUrl("https://www.fixture.invalid/after-human");
  await session.resume();
  assert.equal(session.state, "active");
  await expectCode(session.click({ ref: firstRef }), "stale_ref");
  assert.equal(page.clickCalls, 0);

  const fresh = await session.snapshot({ maxBytes: 16_384 });
  const freshRef = snapshotRefFor(fresh.text, "One");
  await session.click({ ref: freshRef });
  assert.equal(page.clickCalls, 1);
  assert.equal(page.clickedRefs[0], "e1");
  const report = await session.close();
  assert.equal(report.closed, 1);
  assert.equal(page.closeCalls, 1);
  engine.dispose();
});


test("stalled session cleanup respects cleanup deadline and late close never confirms", async () => {
  const driver = new FakeDriver();
  const engine = makeEngine(driver, { cleanupTimeoutMs: 40 });
  const session = await engine.createSession({ policy: makePolicy({ capabilities: ["navigate"] }) });
  const tab = session.ownedTabs()[0];
  const page = driver.pages[0];
  assert.ok(tab);
  assert.ok(page);
  page.closeMode = "stall";
  const report = await withDeadline(session.close(), 400, "session cleanup exceeded deadline");
  assert.equal(report.cancelled, true);
  assert.equal(report.closed, 0);
  assert.equal(report.failed, 1);
  assert.equal(report.unconfirmed, true);
  assert.deepEqual(report.unclosedTabIds, [tab.id]);
  assert.equal(session.state, "closed");
  assert.equal(page.closeCalls, 1);

  page.finishStalledClose?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(session.ownedTabs()[0]?.state, "uncertain");
  const cached = await session.close();
  assert.equal(cached.unconfirmed, true);
  assert.equal(cached.closed, 0);
  assert.equal(page.closeCalls, 1, "late close completion never permits cleanup replay");
  engine.dispose();
});

test("stalled closeTab respects operation deadline and late close stays uncertain without replay", async () => {
  const driver = new FakeDriver();
  const engine = makeEngine(driver, { operationTimeoutMs: 40 });
  const session = await engine.createSession({
    policy: makePolicy({ capabilities: ["navigate", "close"] }),
  });
  const tab = session.ownedTabs()[0];
  const page = driver.pages[0];
  assert.ok(tab);
  assert.ok(page);
  page.closeMode = "stall";
  await withDeadline(
    expectCode(session.closeTab(tab.id), "outcome_unknown"),
    400,
    "closeTab exceeded operation deadline",
  );
  assert.equal(session.ownedTabs()[0]?.state, "uncertain");
  assert.equal(page.closeCalls, 1);

  page.finishStalledClose?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(session.ownedTabs()[0]?.state, "uncertain");
  await expectCode(session.closeTab(tab.id), "outcome_unknown");
  assert.equal(page.closeCalls, 1, "late close completion never replays or confirms the close");
  await session.close();
  engine.dispose();
});

test("late snapshot capture after timeout or cancellation cannot mutate refs or allow unsafe followups", async () => {
  for (const mode of ["timeout", "cancel"] as const) {
    const driver = new SessionSnapshotDriver();
    const engine = makeEngine(driver, { operationTimeoutMs: 40 });
    const session = await engine.createSession({
      policy: makePolicy({ capabilities: ["navigate", "snapshot", "click"] }),
    });
    const page = driver.snapshotPages[0];
    const tab = session.ownedTabs()[0];
    assert.ok(page);
    assert.ok(tab);
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    page.snapshotGates.push(gate);
    page.onSnapshotStart = signalStarted;
    const controller = new AbortController();
    const first = session.snapshot({
      maxBytes: 16_384,
      ...(mode === "cancel" ? { signal: controller.signal } : {}),
    });
    await started;
    if (mode === "cancel") controller.abort();
    await expectCode(first, mode === "cancel" ? "cancelled" : "timeout");
    page.onSnapshotStart = undefined;
    const fresh = await session.snapshot({ maxBytes: 16_384 });
    const ref = snapshotRefFor(fresh.text, "One");
    releaseGate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await session.click({ ref });
    assert.equal(page.clickCalls, 1);
    await expectCode(session.click({ ref }), "stale_ref");
    assert.equal(page.clickCalls, 1, `${mode}: late snapshot must not resurrect invalidated refs`);
    await session.close();
    engine.dispose();
  }
});


const ACTION_CONTENT_ENFORCEMENT: ActionContentEnforcementSupport = Object.freeze({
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

const NO_PRE_REQUEST_ENFORCEMENT: EnforcementSupport = Object.freeze({
  preRequestNavigation: false,
  preRequestRedirects: false,
  preRequestFrames: false,
  preRequestPopupInitial: false,
  historyDestinationCheck: false,
  popupOpenerVerification: false,
});

class SessionActionPage extends FakePage implements SnapshotPage<SnapshotLocator> {
  snapshotTree: unknown = [
    { role: "main", children: [{ role: "button", name: "One", ref: "e1" }] },
  ];
  readonly childFrameUrls: string[] = [];
  readonly locatorCounts = new Map<string, number>();
  snapshotHook?: (page: SessionActionPage) => void;
  actionHook?: (page: SessionActionPage, action: "click" | "fill" | "select" | "wait" | "scroll") => void;
  screenshotHook?: (page: SessionActionPage) => void;
  countHook?: (page: SessionActionPage, ref: string) => void;
  waitHook?: (page: SessionActionPage, options: { timeout: number; signal: AbortSignal }) => Promise<void>;
  scrollHook?: (page: SessionActionPage, options: { timeout: number; signal: AbortSignal }) => Promise<void>;
  waitError: Error | null = null;
  scrollError: Error | null = null;
  screenshotData: Uint8Array = Buffer.from("PNGDATA");
  actionAriaCalls = 0;
  actionGetByRefCalls = 0;
  clickCalls = 0;
  fillCalls = 0;
  selectCalls = 0;
  waitCalls = 0;
  scrollCalls = 0;
  locatorScreenshotCalls = 0;
  pageScreenshotCalls = 0;
  readonly clickedRawRefs: string[] = [];
  readonly filledValues: string[] = [];
  readonly selectedValues: string[][] = [];
  readonly waitCallsList: Array<{ rawRef: string; state: string; timeout: number; signal: AbortSignal }> = [];
  readonly scrollCallsList: Array<{ rawRef: string; options: { timeout: number; signal: AbortSignal } }> = [];

  constructor(identity: string) {
    super(identity, "about:blank");
  }

  async ariaSnapshotJSON(_options?: SnapshotAriaOptions): Promise<unknown> {
    this.actionAriaCalls += 1;
    this.snapshotHook?.(this);
    return structuredClone(this.snapshotTree);
  }

  getByRef(ref: string): SnapshotLocator {
    this.actionGetByRefCalls += 1;
    return {
      ariaSnapshotJSON: async () => structuredClone(this.snapshotTree),
      count: async () => {
        this.countHook?.(this, ref);
        return this.locatorCounts.get(ref) ?? 1;
      },
      click: async (_options: { timeout: number; signal: AbortSignal }) => {
        this.clickCalls += 1;
        this.clickedRawRefs.push(ref);
        this.actionHook?.(this, "click");
      },
      fill: async (value: string, _options: { timeout: number; signal: AbortSignal }) => {
        this.fillCalls += 1;
        this.filledValues.push(value);
        this.actionHook?.(this, "fill");
      },
      selectOption: async (
        values: string[],
        _options: { timeout: number; signal: AbortSignal },
      ) => {
        this.selectCalls += 1;
        this.selectedValues.push([...values]);
        this.actionHook?.(this, "select");
        return [...values];
      },
      waitFor: async (options: {
        state: "attached" | "detached" | "visible" | "hidden";
        timeout: number;
        signal: AbortSignal;
      }) => {
        this.waitCalls += 1;
        this.waitCallsList.push({
          rawRef: ref,
          state: options.state,
          timeout: options.timeout,
          signal: options.signal,
        });
        this.actionHook?.(this, "wait");
        if (this.waitError) throw this.waitError;
        if (this.waitHook) await this.waitHook(this, options);
      },
      scrollIntoViewIfNeeded: async (options: { timeout: number; signal: AbortSignal }) => {
        this.scrollCalls += 1;
        this.scrollCallsList.push({ rawRef: ref, options });
        this.actionHook?.(this, "scroll");
        if (this.scrollError) throw this.scrollError;
        if (this.scrollHook) await this.scrollHook(this, options);
      },
      screenshot: async (_options: { type: "png"; timeout: number; signal: AbortSignal }) => {
        this.locatorScreenshotCalls += 1;
        this.screenshotHook?.(this);
        return Buffer.from(this.screenshotData);
      },
    } as unknown as SnapshotLocator;
  }

  async screenshot(_options: {
    type: "png";
    timeout: number;
    signal: AbortSignal;
    fullPage?: boolean;
  }): Promise<Uint8Array> {
    this.pageScreenshotCalls += 1;
    this.screenshotHook?.(this);
    return Buffer.from(this.screenshotData);
  }

  frames(): Array<{
    isDetached(): boolean;
    parentFrame(): unknown;
    url(): string;
  }> {
    const mainFrame = {
      isDetached: () => false,
      parentFrame: () => null,
      url: () => this.url(),
    };
    return [
      mainFrame,
      ...this.childFrameUrls.map((frameUrl) => ({
        isDetached: () => false,
        parentFrame: () => mainFrame,
        url: () => frameUrl,
      })),
    ];
  }
}

class SessionActionDriver extends FakeDriver {
  override enforcement: Partial<EnforcementSupport> = NO_PRE_REQUEST_ENFORCEMENT;
  readonly enforcementMode = "action-content" as const;
  actionContentEnforcement: Partial<ActionContentEnforcementSupport> = ACTION_CONTENT_ENFORCEMENT;
  actionContentCapabilities: readonly string[] = [
    "navigate",
    "frames",
    "snapshot",
    "click",
    "type",
    "select",
    "wait",
    "scroll",
    "screenshot",
  ];
  readonly actionPages: SessionActionPage[] = [];
  actionGuardCalls = 0;
  navigateDestination?: (page: SessionActionPage) => void;

  override async createFreshPage(): Promise<{ page: NativePageHandle; identity: string }> {
    this.createFreshCalls += 1;
    const identity = this.nextIdentity();
    const page = new SessionActionPage(identity);
    this.identities.set(page, identity);
    this.pages.push(page);
    this.actionPages.push(page);
    return { page, identity };
  }

  getSnapshotSource(page: NativePageHandle): SnapshotPage | null {
    return page instanceof SessionActionPage ? page : null;
  }

  override async installPageGuard(
    _page: NativePageHandle,
    _guard: PreRequestGuard,
  ): Promise<PageGuardHandle> {
    this.actionGuardCalls += 1;
    throw new NativeSessionError(
      "unsupported_enforcement",
      "Action/content mode has no pre-request page guard",
    );
  }

  override async navigate(
    page: NativePageHandle,
    url: string,
    options: { signal: AbortSignal },
  ): Promise<DriverOperationResult> {
    this.navigateCalls += 1;
    if (options.signal.aborted) return { status: "cancelled" };
    const actionPage = page as SessionActionPage;
    actionPage.setUrl(url);
    this.navigateDestination?.(actionPage);
    return { status: "ok" };
  }
}

test("action/content mode requires explicit matching driver mode and guarantees before creating pages", async () => {
  const strictPolicy = {
    capabilities: ["navigate", "snapshot"],
    allowedOrigins: ["https://*.fixture.invalid"],
  };
  const actionPolicy = {
    capabilities: ["navigate", "frames", "snapshot"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
  } as const;

  const strictDriver = new FakeDriver();
  const strictEngine = makeEngine(strictDriver);
  await expectCode(strictEngine.createSession({ policy: actionPolicy }), "unsupported_enforcement");
  assert.equal(strictDriver.createFreshCalls, 0);
  assert.equal(strictDriver.guardInstallCalls, 0);

  const strictPolicyDriver = new SessionActionDriver();
  const strictPolicyEngine = makeEngine(strictPolicyDriver);
  await expectCode(strictPolicyEngine.createSession({ policy: strictPolicy }), "unsupported_enforcement");
  assert.equal(strictPolicyDriver.createFreshCalls, 0);
  assert.equal(strictPolicyDriver.guardInstallCalls, 0);
  assert.equal(strictPolicyDriver.actionGuardCalls, 0);

  const missingGuarantee = new SessionActionDriver();
  missingGuarantee.actionContentEnforcement = {
    ...ACTION_CONTENT_ENFORCEMENT,
    rejectsPopupAdoption: false,
  };
  const missingEngine = makeEngine(missingGuarantee);
  await expectCode(missingEngine.createSession({ policy: actionPolicy }), "unsupported_enforcement");
  assert.equal(missingGuarantee.createFreshCalls, 0);

  const missingCapability = new SessionActionDriver();
  missingCapability.actionContentCapabilities = ["navigate", "snapshot"];
  const missingCapabilityEngine = makeEngine(missingCapability);
  await expectCode(
    missingCapabilityEngine.createSession({ policy: actionPolicy }),
    "unsupported_capability",
  );
  assert.equal(missingCapability.createFreshCalls, 0);

  const missingActionCapability = new SessionActionDriver();
  missingActionCapability.actionContentCapabilities = ["navigate", "frames", "snapshot"];
  const missingActionEngine = makeEngine(missingActionCapability);
  await expectCode(
    missingActionEngine.createSession({
      policy: {
        capabilities: ["navigate", "frames", "snapshot", "click"],
        allowedOrigins: ["https://*.fixture.invalid"],
        enforcementMode: "action-content",
      },
    }),
    "unsupported_capability",
  );
  assert.equal(missingActionCapability.createFreshCalls, 0);
  missingActionEngine.dispose();

  for (const capability of ["history", "popups", "tabs", "close"]) {
    const driver = new SessionActionDriver();
    const engine = makeEngine(driver);
    await expectCode(
      engine.createSession({
        policy: {
          capabilities: ["navigate", "snapshot", capability],
          allowedOrigins: ["https://*.fixture.invalid"],
          enforcementMode: "action-content",
        },
      }),
      "unsupported_capability",
    );
    assert.equal(driver.createFreshCalls, 0);
    engine.dispose();
  }

  const okDriver = new SessionActionDriver();
  const okEngine = makeEngine(okDriver);
  const session = await okEngine.createSession({ policy: actionPolicy });
  const page = okDriver.actionPages[0];
  assert.ok(page);
  assert.equal(okDriver.createFreshCalls, 1);
  assert.equal(okDriver.actionGuardCalls, 0, "action/content installs no pre-request guard");
  assert.equal(okDriver.popupListenerInstallCalls, 1);
  assert.equal(session.state, "active");
  const report = await session.close();
  assert.equal(report.closed, 1);
  assert.equal(page.closeCalls, 1);
  okEngine.dispose();
});

test("action/content session revalidates actual page/frame origins and rejects races before read/output", async () => {
  const driver = new SessionActionDriver();
  const engine = makeEngine(driver);
  const policy = makePolicy({
    capabilities: ["navigate", "frames", "snapshot"],
    enforcementMode: "action-content",
  });
  const session = await engine.createSession({ policy });
  const page = driver.actionPages[0];
  assert.ok(page);
  const tab = session.ownedTabs()[0];
  assert.ok(tab);

  driver.navigateDestination = (target) => {
    target.setUrl("https://denied.invalid/redirect?secret=SECRET_REDIRECT");
  };
  const redirectError = await expectCode(
    session.navigate(tab.id, "https://www.fixture.invalid/start"),
    "policy_denied",
  );
  assert.equal(redirectError.message.includes("SECRET"), false);
  assert.equal(driver.navigateCalls, 1);
  assert.equal(session.ownedTabs()[0]?.generation, 0);
  assert.equal(page.actionAriaCalls, 0);
  await expectCode(session.snapshot({ maxBytes: 16_384 }), "policy_denied");
  assert.equal(page.actionAriaCalls, 0, "forbidden redirect is never read");

  driver.navigateDestination = (target) => target.setUrl("https://www.fixture.invalid/ok");
  const nav = await session.navigate(tab.id, "https://www.fixture.invalid/ok");
  assert.equal(nav.generation, 1);
  const initial = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.actionAriaCalls, 1);
  assert.equal(snapshotRefFor(initial.text, "One"), "r1");

  page.snapshotTree = Array.from({ length: 8 }, (_, index) => ({
    role: "button",
    name: `Action ${index} ${"y".repeat(30)}`,
    ref: `e${index + 1}`,
  }));
  const paged = await session.snapshot({ maxBytes: 128 });
  assert.equal(page.actionAriaCalls, 2);
  assert.ok(paged.nextCursor);
  const oldCursor = paged.nextCursor;
  const oldRefs = new Set([...paged.text.matchAll(/\[ref=(r[0-9]+)\]/g)].map((match) => match[1] ?? ""));
  const continued = await session.continueSnapshot({ tabId: tab.id, cursor: oldCursor });
  assert.equal(continued.snapshotId, paged.snapshotId);
  assert.equal(page.actionAriaCalls, 2, "continuation uses the frozen snapshot");

  page.snapshotTree = [{ role: "main", children: [{ role: "button", name: "One", ref: "e1" }] }];
  driver.navigateDestination = (target) => target.setUrl("https://www.fixture.invalid/second");
  await session.navigate(tab.id, "https://www.fixture.invalid/second");
  assert.equal(session.ownedTabs()[0]?.generation, 2);
  await expectCode(session.continueSnapshot({ tabId: tab.id, cursor: oldCursor }), "stale_ref");
  const fresh = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.actionAriaCalls, 3);
  assert.notEqual(fresh.snapshotId, paged.snapshotId);
  const freshRef = snapshotRefFor(fresh.text, "One");
  assert.equal(oldRefs.has(freshRef), false, "visible refs are never reused");

  page.childFrameUrls.push("https://denied.invalid/frame?secret=SECRET_FRAME");
  const frameError = await expectCode(session.snapshot({ maxBytes: 16_384 }), "policy_denied");
  assert.equal(frameError.message.includes("SECRET"), false);
  assert.equal(frameError.message.includes("denied.invalid"), false);
  assert.equal(page.actionAriaCalls, 3, "denied frame is rejected before read");
  page.childFrameUrls.length = 0;

  driver.navigateDestination = undefined;
  page.setUrl("https://www.fixture.invalid/base");
  const base = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.actionAriaCalls, 4);
  const baseRef = snapshotRefFor(base.text, "One");

  page.snapshotHook = (target) => {
    target.childFrameUrls.length = 0;
    target.childFrameUrls.push("https://other.fixture.invalid/frame");
  };
  const frameRace = await expectCode(session.snapshot({ maxBytes: 16_384 }), "stale_ref");
  assert.equal(frameRace.message.includes("fixture.invalid"), false);
  assert.equal(page.actionAriaCalls, 5);
  page.snapshotHook = undefined;
  page.childFrameUrls.length = 0;

  page.setUrl("https://www.fixture.invalid/base");
  const baseAgain = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.actionAriaCalls, 6);
  const baseAgainRef = snapshotRefFor(baseAgain.text, "One");
  assert.notEqual(baseAgainRef, baseRef);

  page.snapshotHook = (target) => target.setUrl("https://denied.invalid/race?secret=SECRET_RACE");
  const originRace = await expectCode(session.snapshot({ maxBytes: 16_384 }), "policy_denied");
  assert.equal(originRace.message.includes("SECRET"), false);
  assert.equal(page.actionAriaCalls, 7);
  page.snapshotHook = undefined;

  page.setUrl("https://www.fixture.invalid/recovered");
  const recovered = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.actionAriaCalls, 8);
  const recoveredRef = snapshotRefFor(recovered.text, "One");
  assert.notEqual(recoveredRef, baseAgainRef);

  page.closed = true;
  const closedError = await expectCode(session.snapshot({ maxBytes: 16_384 }), "ownership_lost");
  assert.equal(closedError.message.includes("SECRET"), false);
  assert.equal(page.actionAriaCalls, 8, "closed/unknown page is rejected before read");
  const report = await session.close();
  assert.equal(report.lost, 1);
  assert.equal(report.unconfirmed, true);
  assert.equal(page.closeCalls, 0);
  engine.dispose();
});

test("action/content takeover blocks automation and revalidates page/frame origins on handback", async () => {
  const driver = new SessionActionDriver();
  const engine = makeEngine(driver);
  const policy = makePolicy({
    capabilities: ["navigate", "frames", "snapshot"],
    enforcementMode: "action-content",
  });
  const session = await engine.createSession({ policy });
  const page = driver.actionPages[0];
  assert.ok(page);
  const tab = session.ownedTabs()[0];
  assert.ok(tab);
  driver.navigateDestination = (target) => target.setUrl("https://www.fixture.invalid/start");
  await session.navigate(tab.id, "https://www.fixture.invalid/start");
  const initial = await session.snapshot({ maxBytes: 16_384 });
  const oldRef = snapshotRefFor(initial.text, "One");
  assert.equal(page.actionAriaCalls, 1);

  await session.pause();
  assert.equal(session.state, "paused");
  await expectCode(session.navigate(tab.id, "https://www.fixture.invalid/next"), "policy_denied");
  assert.equal(driver.navigateCalls, 1);
  await expectCode(session.snapshot({ maxBytes: 16_384 }), "policy_denied");
  assert.equal(page.actionAriaCalls, 1);
  await expectCode(session.close(), "policy_denied");
  assert.equal(page.closeCalls, 0);

  page.childFrameUrls.push("https://denied.invalid/frame");
  await expectCode(session.resume(), "policy_denied");
  assert.equal(session.state, "paused");
  page.childFrameUrls.length = 0;
  page.setUrl("https://denied.invalid/handback");
  await expectCode(session.resume(), "policy_denied");
  assert.equal(session.state, "paused");

  page.setUrl("https://www.fixture.invalid/after");
  await session.resume();
  assert.equal(session.state, "active");
  await expectCode(session.continueSnapshot({ tabId: tab.id, cursor: "cur_fake" }), "stale_ref");
  const fresh = await session.snapshot({ maxBytes: 16_384 });
  assert.equal(page.actionAriaCalls, 2);
  const freshRef = snapshotRefFor(fresh.text, "One");
  assert.notEqual(freshRef, oldRef);
  await session.close();
  assert.equal(page.closeCalls, 1);
  engine.dispose();
});

test("action/content sessions enforce granted ref actions, screenshots, pause and peer isolation", async () => {
  const driver = new SessionActionDriver();
  const engine = makeEngine(driver);
  const policy = makePolicy({
    capabilities: ["navigate", "frames", "snapshot", "click", "type", "select", "screenshot"],
    enforcementMode: "action-content",
  });
  const peerPolicy = makePolicy({
    capabilities: ["navigate", "frames", "snapshot", "click", "type", "select", "screenshot"],
    enforcementMode: "action-content",
  });
  const session = await engine.createSession({ policy });
  const peer = await engine.createSession({ policy: peerPolicy });
  const page = driver.actionPages[0];
  const peerPage = driver.actionPages[1];
  assert.ok(page);
  assert.ok(peerPage);
  const tab = session.ownedTabs()[0];
  const peerTab = peer.ownedTabs()[0];
  assert.ok(tab);
  assert.ok(peerTab);

  const nav = await session.navigate(tab.id, "https://www.fixture.invalid/form");
  await peer.navigate(peerTab.id, "https://www.fixture.invalid/peer");
  page.snapshotTree = [
    {
      role: "main",
      children: [
        { role: "button", name: "One", ref: "e1" },
        { role: "textbox", name: "Note", ref: "e2" },
        { role: "combobox", name: "Choice", ref: "e3" },
      ],
    },
  ];
  peerPage.snapshotTree = [
    { role: "main", children: [{ role: "button", name: "Peer", ref: "e1" }] },
  ];

  const snap = await session.snapshot({ maxBytes: 16_384 });
  const buttonRef = snapshotRefFor(snap.text, "One");
  const clicked = await session.click({ tabId: tab.id, ref: buttonRef, timeoutMs: 800 });
  assert.equal(clicked.generation, nav.generation);
  assert.equal(page.clickCalls, 1);
  assert.deepEqual(page.clickedRawRefs, ["e1"]);
  await expectCode(session.click({ tabId: tab.id, ref: buttonRef }), "stale_ref");
  assert.equal(page.clickCalls, 1);

  const snap2 = await session.snapshot({ maxBytes: 16_384 });
  const noteRef = snapshotRefFor(snap2.text, "One");
  assert.notEqual(noteRef, buttonRef);
  // Use the note control line explicitly.
  const noteLine = snap2.text.split("\n").find((line) => line.includes('textbox "Note"'));
  assert.ok(noteLine);
  const noteRef2 = /\[ref=(r[0-9]+)\]/.exec(noteLine)?.[1];
  assert.ok(noteRef2);
  await session.type({ tabId: tab.id, ref: noteRef2, text: "SECRET_TYPED" });
  assert.equal(page.fillCalls, 1);
  assert.deepEqual(page.filledValues, ["SECRET_TYPED"]);

  const snap3 = await session.snapshot({ maxBytes: 16_384 });
  const choiceLine = snap3.text.split("\n").find((line) => line.includes('combobox "Choice"'));
  assert.ok(choiceLine);
  const choiceRef = /\[ref=(r[0-9]+)\]/.exec(choiceLine)?.[1];
  assert.ok(choiceRef);
  await session.select({ tabId: tab.id, ref: choiceRef, values: ["a", "SECRET_OPTION"] });
  assert.equal(page.selectCalls, 1);
  assert.deepEqual(page.selectedValues, [["a", "SECRET_OPTION"]]);

  const pageShot = await session.screenshot({ tabId: tab.id });
  assert.equal(page.pageScreenshotCalls, 1);
  assert.equal(pageShot.bytes, Buffer.byteLength("PNGDATA"));
  const snap4 = await session.snapshot({ maxBytes: 16_384 });
  const shotRefLine = snap4.text.split("\n").find((line) => line.includes('button "One"'));
  assert.ok(shotRefLine);
  const shotRef = /\[ref=(r[0-9]+)\]/.exec(shotRefLine)?.[1];
  assert.ok(shotRef);
  const refShot = await session.screenshot({ tabId: tab.id, ref: shotRef, timeoutMs: 200 });
  assert.equal(page.locatorScreenshotCalls, 1);
  assert.equal(refShot.ref, shotRef);

  const peerSnap = await peer.snapshot({ tabId: peerTab.id, maxBytes: 16_384 });
  const peerRef = snapshotRefFor(peerSnap.text, "Peer");
  await session.pause();
  for (const operation of [
    () => session.click({ tabId: tab.id, ref: shotRef }),
    () => session.type({ tabId: tab.id, ref: shotRef, text: "SECRET_PAUSED" }),
    () => session.select({ tabId: tab.id, ref: shotRef, values: ["SECRET_PAUSED"] }),
    () => session.screenshot({ tabId: tab.id }),
    () => session.screenshot({ tabId: tab.id, ref: shotRef }),
  ]) {
    await expectCode(operation(), "policy_denied");
  }
  assert.equal(page.clickCalls, 1);
  assert.equal(page.fillCalls, 1);
  assert.equal(page.selectCalls, 1);
  assert.equal(page.pageScreenshotCalls, 1);
  assert.equal(page.locatorScreenshotCalls, 1);
  await peer.click({ tabId: peerTab.id, ref: peerRef });
  assert.equal(peerPage.clickCalls, 1);
  assert.equal(page.clickCalls, 1, "peer action never touches the paused session page");

  await session.resume();
  await expectCode(session.click({ tabId: tab.id, ref: shotRef }), "stale_ref");
  const fresh = await session.snapshot({ maxBytes: 16_384 });
  const freshRef = snapshotRefFor(fresh.text, "One");
  page.locatorCounts.set("e1", 2);
  await expectCode(session.click({ tabId: tab.id, ref: freshRef }), "stale_ref");
  assert.equal(page.clickCalls, 1, "duplicate ref never dispatches");
  page.locatorCounts.delete("e1");
  page.actionHook = (target, action) => {
    if (action === "click") target.setUrl("https://denied.invalid/race?secret=SECRET_RACE");
  };
  const raceError = await expectCode(
    session.click({ tabId: tab.id, ref: freshRef }),
    "policy_denied",
  );
  assert.equal(raceError.message.includes("SECRET"), false);
  assert.equal(page.clickCalls, 2);
  assert.equal(session.ownedTabs()[0]?.state, "uncertain");
  await expectCode(session.click({ tabId: tab.id, ref: freshRef }), "outcome_unknown");
  assert.equal(page.clickCalls, 2, "uncertain action is never replayed");

  const report = await session.close();
  assert.equal(report.closed, 1);
  assert.equal(page.closeCalls, 1);
  assert.equal(peerPage.closeCalls, 0);
  await peer.close();
  assert.equal(peerPage.closeCalls, 1);
  engine.dispose();
});


test("action/content wait and ref scroll require explicit capabilities, current refs and revalidate origins", async () => {
  const driver = new SessionActionDriver();
  const engine = makeEngine(driver, { operationTimeoutMs: 300 });
  const policy = makePolicy({
    capabilities: ["navigate", "frames", "snapshot", "wait", "scroll"],
    enforcementMode: "action-content",
  });
  const limitedPolicy = makePolicy({
    capabilities: ["navigate", "frames", "snapshot"],
    enforcementMode: "action-content",
  });
  const session = await engine.createSession({ policy });
  const limited = await engine.createSession({ policy: limitedPolicy });
  const tab = session.ownedTabs()[0];
  const limitedTab = limited.ownedTabs()[0];
  const page = driver.actionPages[0];
  const limitedPage = driver.actionPages[1];
  assert.ok(tab);
  assert.ok(limitedTab);
  assert.ok(page);
  assert.ok(limitedPage);
  try {
    await session.navigate(tab.id, "https://www.fixture.invalid/form");
    await limited.navigate(limitedTab.id, "https://www.fixture.invalid/limited");

    const limitedSnap = await limited.snapshot({ maxBytes: 16_384 });
    const limitedRef = snapshotRefFor(limitedSnap.text, "One");
    await expectCode(limited.wait({ tabId: limitedTab.id, ref: limitedRef }), "policy_denied");
    await expectCode(limited.scroll({ tabId: limitedTab.id, ref: limitedRef }), "policy_denied");
    assert.equal(limitedPage.waitCalls, 0, "ungranted wait never resolves or dispatches");
    assert.equal(limitedPage.scrollCalls, 0, "ungranted scroll never resolves or dispatches");

    await expectCode(session.wait({ tabId: tab.id } as never), "invalid_configuration");
    await expectCode(session.scroll({ tabId: tab.id }), "invalid_configuration");
    assert.equal(page.waitCalls, 0);
    assert.equal(page.scrollCalls, 0);

    const snap = await session.snapshot({ maxBytes: 16_384 });
    const ref = snapshotRefFor(snap.text, "One");
    const waited = await session.wait({ tabId: tab.id, ref, state: "visible", timeoutMs: 200 });
    assert.equal(waited.tabId, tab.id);
    assert.equal(page.waitCalls, 1);
    assert.deepEqual(
      { rawRef: page.waitCallsList[0]?.rawRef, state: page.waitCallsList[0]?.state, timeout: page.waitCallsList[0]?.timeout },
      { rawRef: "e1", state: "visible", timeout: 200 },
    );
    assert.ok(page.waitCallsList[0]?.signal instanceof AbortSignal);

    const scrolled = await session.scroll({ tabId: tab.id, ref, timeoutMs: 180 });
    assert.equal(scrolled.tabId, tab.id);
    assert.equal(page.scrollCalls, 1);
    assert.equal(page.scrollCallsList[0]?.rawRef, "e1");
    assert.equal(page.scrollCallsList[0]?.options.timeout, 180);
    assert.ok(page.scrollCallsList[0]?.options.signal instanceof AbortSignal);
    await expectCode(session.wait({ tabId: tab.id, ref }), "stale_ref");
    assert.equal(page.waitCalls, 1, "scroll invalidation prevents ref reuse");

    const snap2 = await session.snapshot({ maxBytes: 16_384 });
    const ref2 = snapshotRefFor(snap2.text, "One");
    await expectCode(
      session.scroll({ tabId: tab.id, ref: ref2, deltaY: 100 }),
      "invalid_configuration",
    );
    assert.equal(page.scrollCalls, 1, "wheel delta is rejected in action/content mode");
    await expectCode(session.wait({ tabId: tab.id, ref: "r99999" }), "stale_ref");
    await expectCode(session.scroll({ tabId: tab.id, ref: "r99999" }), "stale_ref");
    assert.equal(page.waitCalls, 1);
    assert.equal(page.scrollCalls, 1);

    page.setUrl("https://denied.invalid/race?secret=SECRET_RACE");
    const originError = await expectCode(session.wait({ tabId: tab.id, ref: ref2 }), "policy_denied");
    assert.equal(originError.message.includes("SECRET"), false);
    assert.equal(page.waitCalls, 1, "denied page origin is rejected before dispatch");
    page.setUrl("https://www.fixture.invalid/form");

    const snap3 = await session.snapshot({ maxBytes: 16_384 });
    const ref3 = snapshotRefFor(snap3.text, "One");
    page.childFrameUrls.push("https://denied.invalid/frame");
    await expectCode(session.scroll({ tabId: tab.id, ref: ref3 }), "policy_denied");
    assert.equal(page.scrollCalls, 1, "denied frame origin is rejected before dispatch");
    page.childFrameUrls.length = 0;

    const snap4 = await session.snapshot({ maxBytes: 16_384 });
    const ref4 = snapshotRefFor(snap4.text, "One");
    await session.pause();
    await expectCode(session.wait({ tabId: tab.id, ref: ref4 }), "policy_denied");
    await expectCode(session.scroll({ tabId: tab.id, ref: ref4 }), "policy_denied");
    assert.equal(page.waitCalls, 1);
    assert.equal(page.scrollCalls, 1);
    await session.resume();
    await expectCode(session.wait({ tabId: tab.id, ref: ref4 }), "stale_ref");
    const snap5 = await session.snapshot({ maxBytes: 16_384 });
    const ref5 = snapshotRefFor(snap5.text, "One");
    await session.wait({ tabId: tab.id, ref: ref5, timeoutMs: 120 });
    assert.equal(page.waitCalls, 2);

    page.waitError = Object.assign(new Error("SECRET_WAIT_TIMEOUT"), { name: "TimeoutError" });
    const waitTimeout = await expectCode(session.wait({ tabId: tab.id, ref: ref5, timeoutMs: 20 }), "timeout");
    assert.equal(waitTimeout.message.includes("SECRET"), false);
    assert.equal(page.waitCalls, 3, "wait timeout is never replayed");
    page.waitError = null;

    page.scrollError = Object.assign(new Error("SECRET_SCROLL_TIMEOUT"), { name: "TimeoutError" });
    const scrollTimeout = await expectCode(session.scroll({ tabId: tab.id, ref: ref5, timeoutMs: 20 }), "outcome_unknown");
    assert.equal(scrollTimeout.message.includes("SECRET"), false);
    assert.equal(page.scrollCalls, 2, "scroll timeout is never replayed");
    assert.equal(session.ownedTabs()[0]?.state, "uncertain");
    page.scrollError = null;
  } finally {
    await session.close();
    await limited.close();
    engine.dispose();
  }
});

test("action/content wait and scroll reject origin races before/after dispatch and ignore late results after disconnect", async () => {
  const driver = new SessionActionDriver();
  const engine = makeEngine(driver, { operationTimeoutMs: 300 });
  const policy = makePolicy({
    capabilities: ["navigate", "frames", "snapshot", "wait", "scroll"],
    enforcementMode: "action-content",
  });
  const session = await engine.createSession({ policy });
  const tab = session.ownedTabs()[0];
  const page = driver.actionPages[0];
  assert.ok(tab);
  assert.ok(page);
  try {
    await session.navigate(tab.id, "https://www.fixture.invalid/form");
    const snap = await session.snapshot({ maxBytes: 16_384 });
    const ref = snapshotRefFor(snap.text, "One");
    page.countHook = (target) => {
      target.countHook = undefined;
      target.setUrl("https://denied.invalid/pre-dispatch?secret=SECRET_PRE");
    };
    const preDispatch = await expectCode(session.wait({ tabId: tab.id, ref }), "policy_denied");
    assert.equal(preDispatch.message.includes("SECRET"), false);
    assert.equal(page.waitCalls, 0, "pre-dispatch origin race never dispatches");
    page.setUrl("https://www.fixture.invalid/form");

    const snap2 = await session.snapshot({ maxBytes: 16_384 });
    const ref2 = snapshotRefFor(snap2.text, "One");
    page.actionHook = (target, action) => {
      if (action === "wait") target.setUrl("https://denied.invalid/after-wait?secret=SECRET_WAIT");
    };
    const waitRace = await expectCode(session.wait({ tabId: tab.id, ref: ref2 }), "policy_denied");
    assert.equal(waitRace.message.includes("SECRET"), false);
    assert.equal(page.waitCalls, 1);
    assert.equal(session.ownedTabs()[0]?.state, "open");
    page.actionHook = undefined;
    page.setUrl("https://www.fixture.invalid/form");
    await expectCode(session.wait({ tabId: tab.id, ref: ref2 }), "stale_ref");
    assert.equal(page.waitCalls, 1, "wait race invalidates and never replays");

    const snap3 = await session.snapshot({ maxBytes: 16_384 });
    const ref3 = snapshotRefFor(snap3.text, "One");
    page.actionHook = (target, action) => {
      if (action === "scroll") target.setUrl("https://denied.invalid/after-scroll?secret=SECRET_SCROLL");
    };
    const scrollRace = await expectCode(session.scroll({ tabId: tab.id, ref: ref3 }), "policy_denied");
    assert.equal(scrollRace.message.includes("SECRET"), false);
    assert.equal(page.scrollCalls, 1);
    assert.equal(session.ownedTabs()[0]?.state, "uncertain");
    await expectCode(session.scroll({ tabId: tab.id, ref: ref3 }), "outcome_unknown");
    assert.equal(page.scrollCalls, 1, "uncertain scroll is never replayed");
  } finally {
    await session.close();
    engine.dispose();
  }

  const faultDriver = new SessionActionDriver();
  const faultEngine = makeEngine(faultDriver, { operationTimeoutMs: 500 });
  const faultSession = await faultEngine.createSession({ policy });
  const faultTab = faultSession.ownedTabs()[0];
  const faultPage = faultDriver.actionPages[0];
  assert.ok(faultTab);
  assert.ok(faultPage);
  try {
    await faultSession.navigate(faultTab.id, "https://www.fixture.invalid/form");
    const faultSnap = await faultSession.snapshot({ maxBytes: 16_384 });
    const faultRef = snapshotRefFor(faultSnap.text, "One");
    let releaseWait!: () => void;
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });
    faultPage.waitHook = () => waitGate;
    const pendingWait = faultSession.wait({ tabId: faultTab.id, ref: faultRef });
    while (faultPage.waitCalls === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    faultDriver.emitFault("tunnel_lost");
    await expectCode(pendingWait, "connection_unavailable");
    releaseWait();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(faultPage.waitCalls, 1, "late wait result after disconnect is ignored");
    assert.equal(faultSession.state, "disconnected");
    assert.equal(faultPage.closeCalls, 0);
  } finally {
    const report = await faultSession.close();
    assert.equal(report.unconfirmed, true);
    faultEngine.dispose();
  }

  const scrollFaultDriver = new SessionActionDriver();
  const scrollFaultEngine = makeEngine(scrollFaultDriver, { operationTimeoutMs: 500 });
  const scrollFaultSession = await scrollFaultEngine.createSession({ policy });
  const scrollFaultTab = scrollFaultSession.ownedTabs()[0];
  const scrollFaultPage = scrollFaultDriver.actionPages[0];
  assert.ok(scrollFaultTab);
  assert.ok(scrollFaultPage);
  try {
    await scrollFaultSession.navigate(scrollFaultTab.id, "https://www.fixture.invalid/form");
    const faultSnap = await scrollFaultSession.snapshot({ maxBytes: 16_384 });
    const faultRef = snapshotRefFor(faultSnap.text, "One");
    let releaseScroll!: () => void;
    const scrollGate = new Promise<void>((resolve) => {
      releaseScroll = resolve;
    });
    scrollFaultPage.scrollHook = () => scrollGate;
    const pendingScroll = scrollFaultSession.scroll({ tabId: scrollFaultTab.id, ref: faultRef });
    while (scrollFaultPage.scrollCalls === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    scrollFaultDriver.emitFault("tunnel_lost");
    await expectCode(pendingScroll, "outcome_unknown");
    releaseScroll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(scrollFaultPage.scrollCalls, 1, "late scroll result after disconnect is ignored");
    assert.equal(scrollFaultSession.state, "disconnected");
    assert.equal(scrollFaultPage.closeCalls, 0);
  } finally {
    const report = await scrollFaultSession.close();
    assert.equal(report.unconfirmed, true);
    scrollFaultEngine.dispose();
  }
});

test("paces page-affecting actions, honors cooldowns and cancels during a pacing wait", async () => {
  const driver = new FakeDriver();
  const engine = makeEngine(driver);
  const policy = makePolicy({ capabilities: ["navigate"] });
  const session = await engine.createSession({
    policy,
    pacing: {
      minIntervalMs: 35,
      maxIntervalMs: 35,
      cooldownEvery: 2,
      cooldownMs: 70,
    },
  });
  const tab = session.ownedTabs()[0];
  assert.ok(tab);
  try {
    await session.navigate(tab.id, "https://www.fixture.invalid/one");
    const afterFirst = Date.now();

    await session.navigate(tab.id, "https://www.fixture.invalid/two");
    const afterSecond = Date.now();
    assert.ok(afterSecond - afterFirst >= 25, `second action waited for minInterval: ${afterSecond - afterFirst}ms`);

    await session.navigate(tab.id, "https://www.fixture.invalid/three");
    const afterThird = Date.now();
    assert.ok(afterThird - afterSecond >= 55, `third action waited for cooldown: ${afterThird - afterSecond}ms`);
    assert.equal(driver.navigateCalls, 3);
  } finally {
    await session.close();
    engine.dispose();
  }

  const abortDriver = new FakeDriver();
  const abortEngine = makeEngine(abortDriver);
  const abortSession = await abortEngine.createSession({
    policy,
    pacing: {
      minIntervalMs: 500,
      maxIntervalMs: 500,
      cooldownEvery: 0,
      cooldownMs: 0,
    },
  });
  const abortTab = abortSession.ownedTabs()[0];
  assert.ok(abortTab);
  try {
    await abortSession.navigate(abortTab.id, "https://www.fixture.invalid/one");
    const controller = new AbortController();
    const pending = abortSession.navigate(abortTab.id, "https://www.fixture.invalid/two", {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 25);
    await expectCode(pending, "cancelled");
    assert.equal(abortDriver.navigateCalls, 1, "aborted pacing wait never dispatches the action");
  } finally {
    await abortSession.close();
    abortEngine.dispose();
  }
});
