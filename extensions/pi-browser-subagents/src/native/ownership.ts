/**
 * Native tab ownership registry (Phase 3, unregistered and fail-closed).
 *
 * Tracks owned tabs by opaque IDs and verified page identity, never by tab
 * index, title or URL. Only fresh pages and policy-approved popups whose
 * opener is already owned can be registered. Closing and cleanup touch only
 * verified owned pages; lost, unverified or external pages are reported and
 * left untouched.
 */
import { randomUUID } from "node:crypto";

import {
  checkCapability,
  evaluatePopup,
  type NativeErrorCode,
  type NormalizedNativePolicy,
} from "./policy.ts";

export interface NativePageHandle {
  isClosed(): boolean;
  url(): string;
  close(options?: { runBeforeUnload?: boolean }): Promise<void>;
}

export type OwnedTabState = "open" | "closed" | "lost" | "uncertain";

export interface OwnedTabInfo {
  readonly id: string;
  readonly sessionId: string;
  readonly state: OwnedTabState;
  readonly generation: number;
  readonly openerTabId: string | null;
}

export type OwnershipResult<T> =
  | { ok: true; tab: T }
  | { ok: false; code: NativeErrorCode; message: string };

export interface OwnershipRegistryOptions {
  /** Verifies page identity against a driver-issued token; never URL/title based. */
  verifyPage: (page: NativePageHandle, identity: string) => boolean;
  /** Optional opaque ID factory; IDs must be unique and log-safe. */
  idFactory?: () => string;
}

export interface RegisterFreshTabInput {
  sessionId: string;
  page: NativePageHandle;
  identity: string;
}

export interface AdmitPopupInput {
  sessionId: string;
  openerTabId: string;
  page: NativePageHandle;
  identity: string;
  url: string;
  policy: NormalizedNativePolicy;
}

export interface CloseTabOutcome {
  tab: OwnedTabInfo;
  status: "closed" | "already_closed";
}

export interface CleanupReport {
  readonly sessionId: string;
  readonly closed: number;
  readonly alreadyClosed: number;
  readonly failed: number;
  readonly lost: number;
  readonly unclosedTabIds: readonly string[];
  readonly unconfirmed: boolean;
  readonly cancelled: boolean;
}

interface TabRecord {
  id: string;
  sessionId: string;
  page: NativePageHandle;
  identity: string;
  state: OwnedTabState;
  generation: number;
  openerTabId: string | null;
}

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isValidHandle(page: unknown): page is NativePageHandle {
  return (
    typeof page === "object" &&
    page !== null &&
    typeof (page as NativePageHandle).isClosed === "function" &&
    typeof (page as NativePageHandle).url === "function" &&
    typeof (page as NativePageHandle).close === "function"
  );
}

function infoOf(record: TabRecord): OwnedTabInfo {
  return Object.freeze({
    id: record.id,
    sessionId: record.sessionId,
    state: record.state,
    generation: record.generation,
    openerTabId: record.openerTabId,
  });
}

function failure<T>(code: NativeErrorCode, message: string): OwnershipResult<T> {
  return { ok: false, code, message };
}

function isSafeClosed(page: NativePageHandle): boolean | null {
  try {
    return page.isClosed();
  } catch {
    return null;
  }
}

const CLOSE_ABORTED = Symbol("close_aborted");
type CloseWaitResult = "closed" | "failed" | "aborted";

/**
 * Race one close call against the caller's abort signal. A close that resolves
 * after the deadline is ignored so late completion cannot confirm success.
 */
async function closePageWithSignal(
  page: NativePageHandle,
  signal: AbortSignal | undefined,
): Promise<CloseWaitResult> {
  if (signal?.aborted) return "aborted";
  let closePromise: Promise<void>;
  try {
    closePromise = Promise.resolve(page.close({ runBeforeUnload: false }));
  } catch {
    return "failed";
  }
  if (!signal) {
    try {
      await closePromise;
      return "closed";
    } catch {
      return "failed";
    }
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<typeof CLOSE_ABORTED>((resolve) => {
    if (signal.aborted) {
      resolve(CLOSE_ABORTED);
      return;
    }
    onAbort = () => resolve(CLOSE_ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([closePromise, abortPromise]);
    return result === CLOSE_ABORTED ? "aborted" : "closed";
  } catch {
    return signal.aborted ? "aborted" : "failed";
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export class OwnershipRegistry {
  readonly #verifyPage: (page: NativePageHandle, identity: string) => boolean;
  readonly #idFactory: () => string;
  readonly #tabs = new Map<string, TabRecord>();
  readonly #sessionTabs = new Map<string, Set<string>>();
  readonly #seenPages = new Set<NativePageHandle>();
  readonly #seenIdentities = new Set<string>();

  constructor(options: OwnershipRegistryOptions) {
    if (!options || typeof options !== "object" || typeof options.verifyPage !== "function") {
      throw new TypeError("ownership verifyPage is required");
    }
    if (options.idFactory !== undefined && typeof options.idFactory !== "function") {
      throw new TypeError("ownership idFactory must be a function");
    }
    this.#verifyPage = options.verifyPage;
    this.#idFactory = options.idFactory ?? (() => `tab_${randomUUID()}`);
  }

  #nextId(): string | null {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      let id: unknown;
      try {
        id = this.#idFactory();
      } catch {
        return null;
      }
      if (typeof id === "string" && OPAQUE_ID_PATTERN.test(id) && !this.#tabs.has(id)) return id;
    }
    return null;
  }

  #verified(page: NativePageHandle, identity: string): boolean {
    if (isSafeClosed(page) !== false) return false;
    try {
      return this.#verifyPage(page, identity) === true;
    } catch {
      return false;
    }
  }

  #rememberSeen(page: NativePageHandle, identity: unknown): void {
    this.#seenPages.add(page);
    if (typeof identity === "string" && identity.length > 0 && identity.length <= 256) {
      this.#seenIdentities.add(identity);
    }
  }

  #freshPageCheck(
    page: unknown,
    identity: unknown,
  ): { ok: true; page: NativePageHandle; identity: string } | { ok: false; code: NativeErrorCode; message: string } {
    if (!isValidHandle(page)) return { ok: false, code: "invalid_configuration", message: "Invalid page handle" };
    if (typeof identity !== "string" || identity.length === 0 || identity.length > 256) {
      this.#rememberSeen(page, identity);
      return { ok: false, code: "ownership_lost", message: "Page identity could not be verified" };
    }
    if (this.#seenPages.has(page) || this.#seenIdentities.has(identity)) {
      this.#rememberSeen(page, identity);
      return { ok: false, code: "ownership_lost", message: "Page was not created fresh for this session" };
    }
    if (!this.#verified(page, identity)) {
      this.#rememberSeen(page, identity);
      return { ok: false, code: "ownership_lost", message: "Page ownership could not be verified" };
    }
    return { ok: true, page, identity };
  }

  #addRecord(record: TabRecord): void {
    this.#tabs.set(record.id, record);
    let set = this.#sessionTabs.get(record.sessionId);
    if (!set) {
      set = new Set<string>();
      this.#sessionTabs.set(record.sessionId, set);
    }
    set.add(record.id);
    this.#seenPages.add(record.page);
    this.#seenIdentities.add(record.identity);
  }

  #ownRecord(tabId: unknown, sessionId: unknown): TabRecord | null {
    if (typeof tabId !== "string" || typeof sessionId !== "string") return null;
    const record = this.#tabs.get(tabId);
    if (!record || record.sessionId !== sessionId) return null;
    return record;
  }

  /** Register a freshly created page. Existing or previously seen pages are rejected. */
  registerFreshTab(input: RegisterFreshTabInput): OwnershipResult<OwnedTabInfo> {
    if (
      !input ||
      typeof input !== "object" ||
      typeof input.sessionId !== "string" ||
      input.sessionId.length === 0 ||
      input.sessionId.length > 128
    ) {
      return failure("invalid_configuration", "Invalid session identifier");
    }
    const checked = this.#freshPageCheck(input.page, input.identity);
    if (!checked.ok) return failure(checked.code, checked.message);
    const id = this.#nextId();
    if (!id) return failure("invalid_configuration", "Could not allocate an opaque tab identifier");
    const record: TabRecord = {
      id,
      sessionId: input.sessionId,
      page: checked.page,
      identity: checked.identity,
      state: "open",
      generation: 0,
      openerTabId: null,
    };
    this.#addRecord(record);
    return { ok: true, tab: infoOf(record) };
  }

  /** Admit a popup only when its opener is owned, its identity is fresh and policy permits it. */
  admitPopup(input: AdmitPopupInput): OwnershipResult<OwnedTabInfo> {
    const pageHandle = isValidHandle(input?.page) ? input.page : null;
    const opener = this.#ownRecord(input?.openerTabId, input?.sessionId);
    if (!opener) {
      if (pageHandle) this.#rememberSeen(pageHandle, input?.identity);
      return failure("ownership_lost", "Popup opener is not an owned tab");
    }
    if (opener.state !== "open") {
      if (pageHandle) this.#rememberSeen(pageHandle, input?.identity);
      return failure("ownership_lost", "Popup opener is no longer an owned open tab");
    }
    const openerOk = this.#verified(opener.page, opener.identity);
    if (!openerOk) {
      opener.state = "lost";
      if (pageHandle) this.#rememberSeen(pageHandle, input?.identity);
      return failure("ownership_lost", "Popup opener ownership could not be verified");
    }
    if (!input.policy || typeof input.policy !== "object") {
      if (pageHandle) this.#rememberSeen(pageHandle, input?.identity);
      return failure("invalid_configuration", "Invalid popup policy");
    }
    if ((input.policy as NormalizedNativePolicy).enforcementMode === "action-content") {
      if (pageHandle) this.#rememberSeen(pageHandle, input?.identity);
      return failure("policy_denied", "Popups are not supported in action/content enforcement mode");
    }
    const capability = checkCapability(input.policy, "popups");
    if (!capability.allowed) {
      if (pageHandle) this.#rememberSeen(pageHandle, input?.identity);
      return failure("policy_denied", "Popup capability is not permitted by policy");
    }
    const decision = evaluatePopup(input.policy, input.url, true);
    if (!decision.allowed) {
      if (pageHandle) this.#rememberSeen(pageHandle, input?.identity);
      return failure("policy_denied", "Popup URL is not permitted by policy");
    }
    const checked = this.#freshPageCheck(input.page, input.identity);
    if (!checked.ok) return failure(checked.code, checked.message);
    const id = this.#nextId();
    if (!id) return failure("invalid_configuration", "Could not allocate an opaque tab identifier");
    const record: TabRecord = {
      id,
      sessionId: input.sessionId,
      page: checked.page,
      identity: checked.identity,
      state: "open",
      generation: 0,
      openerTabId: opener.id,
    };
    this.#addRecord(record);
    return { ok: true, tab: infoOf(record) };
  }

  listTabs(sessionId: string): OwnedTabInfo[] {
    const ids = this.#sessionTabs.get(sessionId);
    if (!ids) return [];
    const tabs: OwnedTabInfo[] = [];
    for (const id of ids) {
      const record = this.#tabs.get(id);
      if (record) tabs.push(infoOf(record));
    }
    return tabs;
  }

  getTab(tabId: string, sessionId: string): OwnershipResult<OwnedTabInfo> {
    const record = this.#ownRecord(tabId, sessionId);
    if (!record) return failure("ownership_lost", "Tab is not owned by this session");
    return { ok: true, tab: infoOf(record) };
  }

  /** Verify ownership and page identity for an agent operation. */
  verifyForOperation(
    tabId: string,
    sessionId: string,
  ): OwnershipResult<{ info: OwnedTabInfo; page: NativePageHandle; identity: string }> {
    const record = this.#ownRecord(tabId, sessionId);
    if (!record) return failure("ownership_lost", "Tab is not owned by this session");
    if (record.state === "uncertain") return failure("outcome_unknown", "Tab state is uncertain");
    if (record.state !== "open") return failure("ownership_lost", "Tab ownership was lost");
    if (!this.#verified(record.page, record.identity)) {
      record.state = "lost";
      return failure("ownership_lost", "Tab ownership could not be verified");
    }
    return {
      ok: true,
      tab: { info: infoOf(record), page: record.page, identity: record.identity },
    };
  }

  bumpGeneration(
    tabId: string,
    sessionId: string,
  ): OwnershipResult<OwnedTabInfo> {
    const verified = this.verifyForOperation(tabId, sessionId);
    if (!verified.ok) return failure(verified.code, verified.message);
    const record = this.#ownRecord(tabId, sessionId);
    if (!record) return failure("ownership_lost", "Tab is not owned by this session");
    record.generation += 1;
    return { ok: true, tab: infoOf(record) };
  }

  markUncertain(tabId: string, sessionId: string): OwnershipResult<OwnedTabInfo> {
    const record = this.#ownRecord(tabId, sessionId);
    if (!record) return failure("ownership_lost", "Tab is not owned by this session");
    if (record.state === "open") record.state = "uncertain";
    return { ok: true, tab: infoOf(record) };
  }

  /** On connection loss, leave every owned page untouched and report the opaque tab IDs. */
  markLostBySession(sessionId: string): OwnedTabInfo[] {
    const ids = this.#sessionTabs.get(sessionId);
    if (!ids) return [];
    const lost: OwnedTabInfo[] = [];
    for (const id of ids) {
      const record = this.#tabs.get(id);
      if (!record) continue;
      if (record.state === "open" || record.state === "uncertain") record.state = "lost";
      if (record.state !== "closed") lost.push(infoOf(record));
    }
    return lost;
  }

  /** Close one verified owned page. Never touches unowned or unverified pages. */
  async closeVerifiedTab(
    tabId: string,
    sessionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<OwnershipResult<CloseTabOutcome>> {
    const record = this.#ownRecord(tabId, sessionId);
    if (!record) return failure("ownership_lost", "Tab is not owned by this session");
    if (record.state === "closed") {
      return { ok: true, tab: { tab: infoOf(record), status: "already_closed" } };
    }
    if (record.state === "uncertain") return failure("outcome_unknown", "Tab state is uncertain");
    if (record.state === "lost") return failure("ownership_lost", "Tab ownership was lost");

    const closed = isSafeClosed(record.page);
    if (closed === null) {
      record.state = "lost";
      return failure("ownership_lost", "Tab ownership could not be verified");
    }
    let identityOk = false;
    try {
      identityOk = this.#verifyPage(record.page, record.identity) === true;
    } catch {
      identityOk = false;
    }
    if (!identityOk) {
      record.state = "lost";
      return failure("ownership_lost", "Tab ownership could not be verified");
    }
    if (closed) {
      record.state = "closed";
      return { ok: true, tab: { tab: infoOf(record), status: "already_closed" } };
    }
    if (options.signal?.aborted) {
      return failure("cancelled", "Tab close was cancelled before dispatch");
    }
    const closeResult = await closePageWithSignal(record.page, options.signal);
    if (closeResult !== "closed") {
      record.state = "uncertain";
      return failure("outcome_unknown", "Tab close outcome is uncertain");
    }
    const after = isSafeClosed(record.page);
    if (after !== true) {
      record.state = "uncertain";
      return failure("outcome_unknown", "Tab close could not be confirmed");
    }
    record.state = "closed";
    return { ok: true, tab: { tab: infoOf(record), status: "closed" } };
  }

  /** Normal-exit cleanup of verified owned pages only; reports unconfirmed leftovers. */
  async cleanupSession(
    sessionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<CleanupReport> {
    const ids = this.#sessionTabs.get(sessionId);
    const targets = ids ? [...ids] : [];
    let closed = 0;
    let alreadyClosed = 0;
    let failed = 0;
    let lost = 0;
    const unclosedTabIds: string[] = [];
    let cancelled = false;
    const addRemainingUnclosed = (startIndex: number): void => {
      for (const restId of targets.slice(startIndex)) {
        const rest = this.#tabs.get(restId);
        if (rest && rest.state !== "closed") unclosedTabIds.push(rest.id);
      }
    };

    for (let index = 0; index < targets.length; index += 1) {
      const id = targets[index];
      if (!id) continue;
      const record = this.#tabs.get(id);
      if (!record || record.state === "closed") continue;
      if (options.signal?.aborted) {
        cancelled = true;
        addRemainingUnclosed(index);
        break;
      }
      if (record.state === "lost") {
        lost += 1;
        unclosedTabIds.push(record.id);
        continue;
      }
      let identityOk = false;
      try {
        identityOk = this.#verifyPage(record.page, record.identity) === true;
      } catch {
        identityOk = false;
      }
      if (!identityOk) {
        record.state = "lost";
        lost += 1;
        unclosedTabIds.push(record.id);
        continue;
      }
      const initiallyClosed = isSafeClosed(record.page);
      if (initiallyClosed === null) {
        record.state = "lost";
        lost += 1;
        unclosedTabIds.push(record.id);
        continue;
      }
      if (initiallyClosed) {
        record.state = "closed";
        alreadyClosed += 1;
        continue;
      }
      if (options.signal?.aborted) {
        cancelled = true;
        addRemainingUnclosed(index);
        break;
      }
      const closeResult = await closePageWithSignal(record.page, options.signal);
      if (closeResult === "aborted") {
        record.state = "uncertain";
        failed += 1;
        unclosedTabIds.push(record.id);
        cancelled = true;
        addRemainingUnclosed(index + 1);
        break;
      }
      if (closeResult !== "closed") {
        record.state = "uncertain";
        failed += 1;
        unclosedTabIds.push(record.id);
        continue;
      }
      const closeOk = isSafeClosed(record.page) === true;
      if (!closeOk) {
        record.state = "uncertain";
        failed += 1;
        unclosedTabIds.push(record.id);
        continue;
      }
      record.state = "closed";
      closed += 1;
    }

    return Object.freeze({
      sessionId,
      closed,
      alreadyClosed,
      failed,
      lost,
      unclosedTabIds: Object.freeze([...unclosedTabIds]),
      unconfirmed: unclosedTabIds.length > 0,
      cancelled,
    });
  }
}
