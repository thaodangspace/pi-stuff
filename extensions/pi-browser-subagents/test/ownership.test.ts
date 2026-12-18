import assert from "node:assert/strict";
import test from "node:test";

import {
  OwnershipRegistry,
  type AdmitPopupInput,
  type CleanupReport,
  type NativePageHandle,
  type OwnedTabInfo,
} from "../src/native/ownership.ts";
import { normalizeNativePolicy, type NormalizedNativePolicy } from "../src/native/policy.ts";

type CloseMode = "ok" | "throw" | "ignore" | "stall";

class FakePage implements NativePageHandle {
  closed = false;
  closeCalls = 0;
  closeMode: CloseMode = "ok";
  onClose?: () => void;
  finishStalledClose?: () => void;
  readonly #url: string;

  constructor(url: string, closed = false) {
    this.#url = url;
    this.closed = closed;
  }

  url(): string {
    return this.#url;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(_options?: { runBeforeUnload?: boolean }): Promise<void> {
    this.closeCalls += 1;
    this.onClose?.();
    if (this.closeMode === "throw") throw new Error("synthetic close failure with sensitive detail");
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

function policyOf(overrides: Partial<{ capabilities: string[]; allowedOrigins: string[] }> = {}): NormalizedNativePolicy {
  const parsed = normalizeNativePolicy({
    capabilities: overrides.capabilities ?? ["navigate", "popups", "close", "tabs"],
    allowedOrigins: overrides.allowedOrigins ?? ["https://*.fixture.invalid"],
  });
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.issues.join(","));
  if (!parsed.ok) throw new Error("unexpected invalid policy");
  return parsed.policy;
}

class RegistryFixture {
  readonly registry: OwnershipRegistry;
  readonly identities = new Map<NativePageHandle, string>();
  #next = 0;

  constructor() {
    this.registry = new OwnershipRegistry({
      verifyPage: (page, identity) => this.identities.get(page) === identity,
      idFactory: () => `tab_${(this.#next += 1)}`,
    });
  }

  fresh(sessionId: string, identity: string, url = "https://www.fixture.invalid/page"): { page: FakePage; tab: OwnedTabInfo } {
    const page = new FakePage(url);
    this.identities.set(page, identity);
    const result = this.registry.registerFreshTab({ sessionId, page, identity });
    assert.equal(result.ok, true, result.ok ? "" : result.message);
    if (!result.ok) throw new Error("registration failed");
    return { page, tab: result.tab };
  }

  popup(input: Omit<AdmitPopupInput, "page" | "identity">, identity: string): {
    page: FakePage;
    result: ReturnType<OwnershipRegistry["admitPopup"]>;
  } {
    const page = new FakePage(input.url);
    this.identities.set(page, identity);
    const result = this.registry.admitPopup({ ...input, page, identity });
    return { page, result };
  }
}

test("fresh tabs get opaque IDs, never adopt existing pages, and reject unverified/closed pages", () => {
  const fixture = new RegistryFixture();
  const url = "https://same-looking.fixture.invalid/path?secret=1";
  const first = fixture.fresh("sess_a", "identity_a", url);
  const second = fixture.fresh("sess_a", "identity_b", url);

  assert.notEqual(first.tab.id, second.tab.id);
  assert.match(first.tab.id, /^tab_[0-9]+$/);
  assert.equal(first.tab.id.includes("fixture"), false, "ID is not derived from URL");
  assert.equal(first.tab.openerTabId, null);
  assert.equal(first.tab.generation, 0);
  assert.equal(first.tab.state, "open");

  const adopted = fixture.registry.registerFreshTab({ sessionId: "sess_b", page: first.page, identity: "identity_a" });
  assert.equal(adopted.ok, false);
  if (!adopted.ok) assert.equal(adopted.code, "ownership_lost");
  assert.equal(first.page.closeCalls, 0);

  const duplicateIdentityPage = new FakePage("https://other.fixture.invalid/");
  fixture.identities.set(duplicateIdentityPage, "identity_a");
  const duplicate = fixture.registry.registerFreshTab({
    sessionId: "sess_b",
    page: duplicateIdentityPage,
    identity: "identity_a",
  });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.code, "ownership_lost");
  assert.equal(duplicateIdentityPage.closeCalls, 0);

  const unverifiedPage = new FakePage("https://other.fixture.invalid/");
  fixture.identities.set(unverifiedPage, "other_identity");
  const unverified = fixture.registry.registerFreshTab({
    sessionId: "sess_b",
    page: unverifiedPage,
    identity: "claimed_identity",
  });
  assert.equal(unverified.ok, false);
  if (!unverified.ok) assert.equal(unverified.code, "ownership_lost");
  assert.equal(unverifiedPage.closeCalls, 0);
  assert.equal(unverifiedPage.closed, false);

  const closedPage = new FakePage("https://other.fixture.invalid/", true);
  fixture.identities.set(closedPage, "closed_identity");
  const closed = fixture.registry.registerFreshTab({
    sessionId: "sess_b",
    page: closedPage,
    identity: "closed_identity",
  });
  assert.equal(closed.ok, false);
  if (!closed.ok) assert.equal(closed.code, "ownership_lost");
  assert.equal(closedPage.closeCalls, 0);

  // A rejected existing page must never become adoptable later.
  const retried = fixture.registry.registerFreshTab({
    sessionId: "sess_b",
    page: unverifiedPage,
    identity: "claimed_identity",
  });
  assert.equal(retried.ok, false);
});

test("popups are admitted only for owned openers, fresh identity and policy approval", () => {
  const fixture = new RegistryFixture();
  const policy = policyOf();
  const opener = fixture.fresh("sess_a", "opener_a", "https://www.fixture.invalid/");
  const peer = fixture.fresh("sess_b", "opener_b", "https://www.fixture.invalid/");

  const allowed = fixture.popup(
    {
      sessionId: "sess_a",
      openerTabId: opener.tab.id,
      url: "https://www.fixture.invalid/popup",
      policy,
    },
    "popup_ok",
  );
  assert.equal(allowed.result.ok, true, allowed.result.ok ? "" : allowed.result.message);
  if (allowed.result.ok) {
    assert.equal(allowed.result.tab.openerTabId, opener.tab.id);
    assert.equal(allowed.result.tab.state, "open");
    assert.notEqual(allowed.result.tab.id, opener.tab.id);
    assert.equal(allowed.result.tab.id, "tab_3");
  }

  const unowned = fixture.popup({ sessionId: "sess_a", openerTabId: "tab_missing", url: "https://www.fixture.invalid/popup", policy }, "popup_unowned");
  assert.equal(unowned.result.ok, false);
  if (!unowned.result.ok) assert.equal(unowned.result.code, "ownership_lost");
  assert.equal(unowned.page.closeCalls, 0);

  const crossSession = fixture.popup(
    { sessionId: "sess_a", openerTabId: peer.tab.id, url: "https://www.fixture.invalid/popup", policy },
    "popup_cross",
  );
  assert.equal(crossSession.result.ok, false);
  if (!crossSession.result.ok) assert.equal(crossSession.result.code, "ownership_lost");
  assert.equal(crossSession.page.closeCalls, 0);

  const noPopupPolicy = policyOf({ capabilities: ["navigate"] });
  const deniedCapability = fixture.popup(
    { sessionId: "sess_a", openerTabId: opener.tab.id, url: "https://www.fixture.invalid/popup", policy: noPopupPolicy },
    "popup_cap",
  );
  assert.equal(deniedCapability.result.ok, false);
  if (!deniedCapability.result.ok) assert.equal(deniedCapability.result.code, "policy_denied");
  assert.equal(deniedCapability.page.closeCalls, 0);

  const deniedOrigin = fixture.popup(
    { sessionId: "sess_a", openerTabId: opener.tab.id, url: "https://denied.invalid/popup?token=secret", policy },
    "popup_origin",
  );
  assert.equal(deniedOrigin.result.ok, false);
  if (!deniedOrigin.result.ok) {
    assert.equal(deniedOrigin.result.code, "policy_denied");
    assert.equal(deniedOrigin.result.message.includes("secret"), false);
    assert.equal(deniedOrigin.result.message.includes("denied.invalid"), false);
  }
  assert.equal(deniedOrigin.page.closeCalls, 0);

  const schemeDenied = fixture.popup(
    { sessionId: "sess_a", openerTabId: opener.tab.id, url: "javascript:alert(1)", policy },
    "popup_scheme",
  );
  assert.equal(schemeDenied.result.ok, false);
  if (!schemeDenied.result.ok) assert.equal(schemeDenied.result.code, "policy_denied");

  const duplicate = fixture.popup(
    { sessionId: "sess_a", openerTabId: opener.tab.id, url: "https://www.fixture.invalid/popup", policy },
    "popup_ok",
  );
  assert.equal(duplicate.result.ok, false);
  if (!duplicate.result.ok) assert.equal(duplicate.result.code, "ownership_lost");

  // Closed or lost opener cannot admit popups.
  opener.page.closed = true;
  const closedOpener = fixture.popup(
    { sessionId: "sess_a", openerTabId: opener.tab.id, url: "https://www.fixture.invalid/popup", policy },
    "popup_closed_opener",
  );
  assert.equal(closedOpener.result.ok, false);
  if (!closedOpener.result.ok) assert.equal(closedOpener.result.code, "ownership_lost");
  assert.equal(closedOpener.page.closeCalls, 0);
});

test("verified close is scoped to the owning session and never touches human or peer pages", async () => {
  const fixture = new RegistryFixture();
  const a = fixture.fresh("sess_a", "id_a");
  const b = fixture.fresh("sess_b", "id_b");
  const humanPage = new FakePage("https://human.fixture.invalid/");

  const cross = await fixture.registry.closeVerifiedTab(b.tab.id, "sess_a");
  assert.equal(cross.ok, false);
  if (!cross.ok) assert.equal(cross.code, "ownership_lost");
  assert.equal(b.page.closeCalls, 0);
  assert.equal(b.page.closed, false);

  const verified = await fixture.registry.verifyForOperation(b.tab.id, "sess_a");
  assert.equal(verified.ok, false);
  if (!verified.ok) assert.equal(verified.code, "ownership_lost");

  const closed = await fixture.registry.closeVerifiedTab(a.tab.id, "sess_a");
  assert.equal(closed.ok, true);
  if (closed.ok) assert.equal(closed.tab.status, "closed");
  assert.equal(a.page.closeCalls, 1);
  assert.equal(a.page.closed, true);

  const again = await fixture.registry.closeVerifiedTab(a.tab.id, "sess_a");
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.tab.status, "already_closed");
  assert.equal(a.page.closeCalls, 1);

  // External close by a human: report already_closed without calling close.
  b.page.closed = true;
  const external = await fixture.registry.closeVerifiedTab(b.tab.id, "sess_b");
  assert.equal(external.ok, true);
  if (external.ok) assert.equal(external.tab.status, "already_closed");
  assert.equal(b.page.closeCalls, 0);
  assert.equal(humanPage.closeCalls, 0);
});

test("lost identity, failed or unconfirmed close reports uncertain outcomes and leaves pages untouched", async () => {
  const fixture = new RegistryFixture();
  const lost = fixture.fresh("sess_a", "id_lost");
  fixture.identities.delete(lost.page);
  const closeLost = await fixture.registry.closeVerifiedTab(lost.tab.id, "sess_a");
  assert.equal(closeLost.ok, false);
  if (!closeLost.ok) assert.equal(closeLost.code, "ownership_lost");
  assert.equal(lost.page.closeCalls, 0);
  const infoLost = fixture.registry.getTab(lost.tab.id, "sess_a");
  assert.equal(infoLost.ok, true);
  if (infoLost.ok) assert.equal(infoLost.tab.state, "lost");

  const failing = fixture.fresh("sess_a", "id_fail");
  failing.page.closeMode = "throw";
  const closeFailed = await fixture.registry.closeVerifiedTab(failing.tab.id, "sess_a");
  assert.equal(closeFailed.ok, false);
  if (!closeFailed.ok) {
    assert.equal(closeFailed.code, "outcome_unknown");
    assert.equal(closeFailed.message.includes("sensitive"), false);
  }
  assert.equal(failing.page.closeCalls, 1);
  assert.equal(failing.page.closed, false);
  const infoFailing = fixture.registry.getTab(failing.tab.id, "sess_a");
  assert.equal(infoFailing.ok, true);
  if (infoFailing.ok) assert.equal(infoFailing.tab.state, "uncertain");

  const ignored = fixture.fresh("sess_a", "id_ignore");
  ignored.page.closeMode = "ignore";
  const closeIgnored = await fixture.registry.closeVerifiedTab(ignored.tab.id, "sess_a");
  assert.equal(closeIgnored.ok, false);
  if (!closeIgnored.ok) assert.equal(closeIgnored.code, "outcome_unknown");
  assert.equal(ignored.page.closeCalls, 1);
  assert.equal(ignored.page.closed, false);
});

test("cleanup closes only verified owned pages and reports unconfirmed leftovers", async () => {
  const fixture = new RegistryFixture();
  const a1 = fixture.fresh("sess_a", "id_a1");
  const a2 = fixture.fresh("sess_a", "id_a2");
  const b1 = fixture.fresh("sess_b", "id_b1");
  const human = new FakePage("https://human.fixture.invalid/");

  const report = await fixture.registry.cleanupSession("sess_a");
  assert.equal(report.closed, 2);
  assert.equal(report.unconfirmed, false);
  assert.equal(report.cancelled, false);
  assert.deepEqual(report.unclosedTabIds, []);
  assert.equal(a1.page.closeCalls, 1);
  assert.equal(a2.page.closeCalls, 1);
  assert.equal(b1.page.closeCalls, 0);
  assert.equal(b1.page.closed, false);
  assert.equal(human.closeCalls, 0);

  const lost = fixture.fresh("sess_b", "id_b_lost");
  fixture.identities.delete(lost.page);
  const reportLost = await fixture.registry.cleanupSession("sess_b");
  assert.equal(reportLost.closed, 1);
  assert.equal(reportLost.lost, 1);
  assert.equal(reportLost.unconfirmed, true);
  assert.deepEqual(reportLost.unclosedTabIds, [lost.tab.id]);
  assert.equal(lost.page.closeCalls, 0);
  assert.equal(lost.page.closed, false);
  assert.equal(b1.page.closeCalls, 1, "already-closed tab is not closed again");

  const failing = fixture.fresh("sess_c", "id_c_fail");
  failing.page.closeMode = "throw";
  const reportFailed = await fixture.registry.cleanupSession("sess_c");
  assert.equal(reportFailed.failed, 1);
  assert.equal(reportFailed.unconfirmed, true);
  assert.deepEqual(reportFailed.unclosedTabIds, [failing.tab.id]);
  assert.equal(failing.page.closeCalls, 1);
  assert.equal(failing.page.closed, false);

  // External close before cleanup counts as already closed, not unconfirmed.
  const external = fixture.fresh("sess_d", "id_external");
  external.page.closed = true;
  const reportExternal = await fixture.registry.cleanupSession("sess_d");
  assert.equal(reportExternal.alreadyClosed, 1);
  assert.equal(reportExternal.closed, 0);
  assert.equal(reportExternal.unconfirmed, false);
  assert.equal(external.page.closeCalls, 0);

  // markLostBySession leaves pages untouched and cleanup reports unconfirmed IDs.
  const lostSession = fixture.fresh("sess_e", "id_e");
  const lostTabs = fixture.registry.markLostBySession("sess_e");
  assert.deepEqual(lostTabs.map((tab) => tab.id), [lostSession.tab.id]);
  assert.equal(lostTabs[0]?.state, "lost");
  assert.equal(lostSession.page.closeCalls, 0);
  const reportE = await fixture.registry.cleanupSession("sess_e");
  assert.equal(reportE.lost, 1);
  assert.equal(reportE.unconfirmed, true);
  assert.deepEqual(reportE.unclosedTabIds, [lostSession.tab.id]);
  assert.equal(lostSession.page.closeCalls, 0);
  assert.equal(lostSession.page.closed, false);
});

test("cancelled cleanup stops before remaining tabs and reports them unclosed", async () => {
  const fixture = new RegistryFixture();
  const first = fixture.fresh("sess_a", "id_1");
  const second = fixture.fresh("sess_a", "id_2");
  const controller = new AbortController();
  first.page.onClose = () => controller.abort();
  const report: CleanupReport = await fixture.registry.cleanupSession("sess_a", { signal: controller.signal });
  assert.equal(report.cancelled, true);
  assert.equal(report.closed, 1);
  assert.equal(report.unconfirmed, true);
  assert.deepEqual(report.unclosedTabIds, [second.tab.id]);
  assert.equal(first.page.closeCalls, 1);
  assert.equal(second.page.closeCalls, 0);
  assert.equal(second.page.closed, false);
});

test("stalled cleanup respects bounded abort deadline and late close completion never confirms success", async () => {
  const fixture = new RegistryFixture();
  const first = fixture.fresh("sess_a", "id_stall");
  const second = fixture.fresh("sess_a", "id_after");
  first.page.closeMode = "stall";
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 20);
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  let report: CleanupReport;
  try {
    report = await Promise.race([
      fixture.registry.cleanupSession("sess_a", { signal: controller.signal }),
      new Promise<never>((_resolve, reject) => {
        guardTimer = setTimeout(() => reject(new Error("cleanup exceeded deadline")), 300);
      }),
    ]);
  } finally {
    clearTimeout(abortTimer);
    if (guardTimer !== undefined) clearTimeout(guardTimer);
  }
  assert.equal(report.cancelled, true);
  assert.equal(report.closed, 0);
  assert.equal(report.failed, 1);
  assert.equal(report.lost, 0);
  assert.equal(report.unconfirmed, true);
  assert.deepEqual(report.unclosedTabIds, [first.tab.id, second.tab.id]);
  assert.equal(first.page.closeCalls, 1);
  assert.equal(second.page.closeCalls, 0);
  const mid = fixture.registry.getTab(first.tab.id, "sess_a");
  assert.equal(mid.ok, true);
  if (mid.ok) assert.equal(mid.tab.state, "uncertain");

  first.page.finishStalledClose?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const after = fixture.registry.getTab(first.tab.id, "sess_a");
  assert.equal(after.ok, true);
  if (after.ok) assert.equal(after.tab.state, "uncertain");
  assert.equal(first.page.closed, true);
});

test("generation bumps only on verified owned tabs and uncertain tabs cannot be used", async () => {
  const fixture = new RegistryFixture();
  const owned = fixture.fresh("sess_a", "id_a");
  const peer = fixture.fresh("sess_b", "id_b");

  const bump = fixture.registry.bumpGeneration(owned.tab.id, "sess_a");
  assert.equal(bump.ok, true);
  if (bump.ok) assert.equal(bump.tab.generation, 1);
  const crossBump = fixture.registry.bumpGeneration(peer.tab.id, "sess_a");
  assert.equal(crossBump.ok, false);
  if (!crossBump.ok) assert.equal(crossBump.code, "ownership_lost");
  const peerInfo = fixture.registry.getTab(peer.tab.id, "sess_b");
  assert.equal(peerInfo.ok, true);
  if (peerInfo.ok) assert.equal(peerInfo.tab.generation, 0);

  fixture.registry.markUncertain(owned.tab.id, "sess_a");
  const uncertain = fixture.registry.verifyForOperation(owned.tab.id, "sess_a");
  assert.equal(uncertain.ok, false);
  if (!uncertain.ok) assert.equal(uncertain.code, "outcome_unknown");
  const crossUncertain = fixture.registry.markUncertain(peer.tab.id, "sess_a");
  assert.equal(crossUncertain.ok, false);
  if (!crossUncertain.ok) assert.equal(crossUncertain.code, "ownership_lost");
  const peerInfo2 = fixture.registry.getTab(peer.tab.id, "sess_b");
  assert.equal(peerInfo2.ok, true);
  if (peerInfo2.ok) assert.equal(peerInfo2.tab.state, "open");
});
