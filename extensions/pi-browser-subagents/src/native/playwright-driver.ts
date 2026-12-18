/**
 * Playwright per-page driver feasibility and safe local primitives
 * (Phase 3 remediation, unregistered and fail-closed).
 *
 * The pinned public `playwright-core` per-page APIs cannot enforce the required
 * pre-request guarantees (initial popup requests, redirect targets, frame
 * requests across service workers, or history destinations) without a
 * shared-context hook. This module therefore:
 * - records the exact per-page API limitations and declares every unsupported
 *   enforcement guarantee as `false`;
 * - provides a fail-closed preflight/gate that refuses unsupported sessions
 *   before touching any browser, context, page or detach resource;
 * - provides only isolated typed primitives for future composition: fresh
 *   owned page creation/identity tracking and disconnect/detach lifecycle.
 *
 * It does not implement `SessionDriver`, does not install page/context hooks,
 * does not use raw CDP, never adopts existing pages, never launches Chrome and
 * never closes a browser or shared context. No production code imports it.
 */
import { randomUUID } from "node:crypto";

import type { Browser, BrowserContext, Page } from "playwright-core";

import { PLAYWRIGHT_CORE_PIN, type NativeBrowserConnection } from "./connection.ts";
import type { NativePageHandle } from "./ownership.ts";
import {
  missingEnforcement,
  normalizeNativePolicy,
  requiredEnforcement,
  type EnforcementKey,
  type EnforcementSupport,
  type NormalizedNativePolicy,
} from "./policy.ts";
import {
  NativeSessionError,
  type DriverFaultKind,
  type FreshPage,
  type SessionDriver,
} from "./session.ts";
import type { SnapshotPage } from "./snapshot.ts";

export const PLAYWRIGHT_DRIVER_API_PIN = PLAYWRIGHT_CORE_PIN;

export const PLAYWRIGHT_DRIVER_DEFAULTS = Object.freeze({
  pageIdentityPrefix: "pwpage_",
  identityMaxLength: 128,
});

export interface PlaywrightEnforcementLimitation {
  readonly supported: false;
  readonly publicApi: string;
  readonly limitation: string;
  readonly citation: string;
}

/**
 * Per-page public Playwright APIs cannot satisfy any required enforcement
 * guarantee. Each limitation is taken from the installed pinned public types
 * (`playwright-core@1.66.0-alpha-2026-11-18`, `types/types.d.ts`).
 */
export const PLAYWRIGHT_PER_PAGE_ENFORCEMENT: Readonly<EnforcementSupport> = Object.freeze({
  preRequestNavigation: false,
  preRequestRedirects: false,
  preRequestFrames: false,
  preRequestPopupInitial: false,
  historyDestinationCheck: false,
  popupOpenerVerification: false,
});

export const PLAYWRIGHT_ENFORCEMENT_LIMITATIONS: Readonly<
  Record<EnforcementKey, PlaywrightEnforcementLimitation>
> = Object.freeze({
  preRequestNavigation: Object.freeze({
    supported: false,
    publicApi: "page.route(url, handler)",
    limitation:
      "page.route() will not intercept requests intercepted by a Service Worker, and an attached persistent context cannot set serviceWorkers: 'block' at creation; a navigation request can reach the network without a guard.",
    citation:
      "types/types.d.ts Page.route notes (lines 4445-4449) and BrowserContextOptions.serviceWorkers (lines 26862-26868)",
  }),
  preRequestRedirects: Object.freeze({
    supported: false,
    publicApi: "page.route(url, handler)",
    limitation:
      "The page.route() handler will only be called for the first url if the response is a redirect; redirect target requests are not intercepted and Route has no pre-follow redirect callback.",
    citation:
      "types/types.d.ts Page.route note (line 4443); Route.continue/fallback docs (lines 23272-23400)",
  }),
  preRequestFrames: Object.freeze({
    supported: false,
    publicApi: "page.route(url, handler) / Frame",
    limitation:
      "Frame has no route() API; page.route() skips requests intercepted by a Service Worker and only handles the first url across redirects, while page.on('framenavigated') fires after navigation.",
    citation:
      "types/types.d.ts Frame interface (line 5963, no route method), Page.route notes (lines 4443-4449), Page.on('framenavigated') docs (line 1097)",
  }),
  preRequestPopupInitial: Object.freeze({
    supported: false,
    publicApi: "page.route(url, handler) / page.on('popup')",
    limitation:
      "page.route() will not intercept the first request of a popup page; page.on('popup') and browserContext.on('page') are only emitted after the initial URL request completes and its response starts loading; browserContext.route() is the only listed alternative and is a shared-context hook that must not be used.",
    citation:
      "types/types.d.ts Page.route note (lines 4451-4454), Page.on('popup') docs (lines 1120-1132), BrowserContext.on('page') docs (lines 9415-9429)",
  }),
  historyDestinationCheck: Object.freeze({
    supported: false,
    publicApi: "page.goBack() / page.goForward()",
    limitation:
      "No public API exposes the back/forward history destination before navigation; page.goBack()/page.goForward() navigate directly and resolve only afterwards, framenavigated fires after, and same-document history entries may not issue a request at all.",
    citation:
      "types/types.d.ts Page.goBack/goForward docs (lines 3420-3481), no history-peek API on Page or Frame",
  }),
  popupOpenerVerification: Object.freeze({
    supported: false,
    publicApi: "page.on('popup') / page.opener()",
    limitation:
      "Popup/opener correlation is only available after the popup page exists and its initial request has run; page.opener() returns null if the opener has already closed, so opener ownership cannot be verified before the initial popup request.",
    citation:
      "types/types.d.ts Page.on('popup') docs (lines 1120-1132) and Page.opener() docs (lines 4052-4055)",
  }),
});

const UNSUPPORTED_ENFORCEMENT_KEYS: readonly EnforcementKey[] = Object.freeze([
  "preRequestNavigation",
  "preRequestRedirects",
  "preRequestFrames",
  "preRequestPopupInitial",
  "historyDestinationCheck",
  "popupOpenerVerification",
]);

export interface PlaywrightPerPageAssessment {
  readonly playwrightCorePin: typeof PLAYWRIGHT_CORE_PIN;
  readonly enforcement: Readonly<EnforcementSupport>;
  readonly limitations: Readonly<Record<EnforcementKey, PlaywrightEnforcementLimitation>>;
  readonly unsupportedEnforcement: readonly EnforcementKey[];
  readonly usesSharedContextHooks: false;
  readonly usesRawCdp: false;
  readonly adoptsExistingPages: false;
}

export const PLAYWRIGHT_PER_PAGE_ASSESSMENT: PlaywrightPerPageAssessment = Object.freeze({
  playwrightCorePin: PLAYWRIGHT_DRIVER_API_PIN,
  enforcement: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
  limitations: PLAYWRIGHT_ENFORCEMENT_LIMITATIONS,
  unsupportedEnforcement: UNSUPPORTED_ENFORCEMENT_KEYS,
  usesSharedContextHooks: false,
  usesRawCdp: false,
  adoptsExistingPages: false,
});

export function assessPlaywrightPerPageEnforcement(): PlaywrightPerPageAssessment {
  return PLAYWRIGHT_PER_PAGE_ASSESSMENT;
}

export interface PlaywrightDriverPreflightReady {
  readonly ok: true;
  readonly code: null;
  readonly policy: NormalizedNativePolicy;
  readonly required: EnforcementSupport;
  readonly supported: Readonly<EnforcementSupport>;
  readonly missing: readonly [];
  readonly issues: readonly string[];
  readonly message: string;
}

export interface PlaywrightDriverPreflightRefused {
  readonly ok: false;
  readonly code: "invalid_configuration" | "unsupported_capability" | "unsupported_enforcement";
  readonly policy: NormalizedNativePolicy | null;
  readonly required: EnforcementSupport | null;
  readonly supported: Readonly<EnforcementSupport>;
  readonly missing: readonly EnforcementKey[];
  readonly issues: readonly string[];
  readonly message: string;
}

export type PlaywrightDriverPreflight = PlaywrightDriverPreflightReady | PlaywrightDriverPreflightRefused;

const EMPTY_MISSING: readonly [] = Object.freeze([] as []);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function frozenEnforcement(support: EnforcementSupport): EnforcementSupport {
  return Object.freeze({ ...support });
}

/**
 * Pure fail-closed preflight. It never calls browser, context, page or detach
 * APIs and accepts no enforcement override flags.
 */
export function preflightPlaywrightDriver(policyInput: unknown): PlaywrightDriverPreflight {
  const parsed = normalizeNativePolicy(policyInput);
  if (!parsed.ok) {
    return Object.freeze({
      ok: false,
      code: parsed.code,
      policy: null,
      required: null,
      supported: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
      missing: Object.freeze([] as EnforcementKey[]),
      issues: Object.freeze([...parsed.issues]),
      message: `Invalid native policy for Playwright driver: ${parsed.issues.join("; ")}`,
    });
  }
  const required = frozenEnforcement(requiredEnforcement(parsed.policy));
  const missing = missingEnforcement(required, PLAYWRIGHT_PER_PAGE_ENFORCEMENT);
  if (missing.length > 0) {
    return Object.freeze({
      ok: false,
      code: "unsupported_enforcement",
      policy: parsed.policy,
      required,
      supported: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
      missing: Object.freeze([...missing]),
      issues: Object.freeze([] as string[]),
      message: `Playwright per-page APIs cannot enforce required pre-request guarantees: ${missing.join(", ")}`,
    });
  }
  return Object.freeze({
    ok: true,
    code: null,
    policy: parsed.policy,
    required,
    supported: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
    missing: EMPTY_MISSING,
    issues: Object.freeze([] as string[]),
    message: "Playwright per-page enforcement is supported",
  });
}

/** Throw the typed preflight refusal without accessing any browser resource. */
export function assertPlaywrightDriverSupported(policyInput: unknown): NormalizedNativePolicy {
  const preflight = preflightPlaywrightDriver(policyInput);
  if (!preflight.ok) throw new NativeSessionError(preflight.code, preflight.message);
  return preflight.policy;
}

export type PlaywrightConnectionHost = Pick<NativeBrowserConnection, "browser" | "detach">;

export interface PlaywrightDriverOpenOptions {
  readonly policy: unknown;
  /** Present for typed composition only; never accessed when preflight refuses. */
  readonly connection: PlaywrightConnectionHost;
  /** Existing persistent context; never created, closed or hooked by this module. */
  readonly context: BrowserContext;
}

/**
 * Session-facing gate. Any current native policy fails the per-page preflight,
 * so this rejects before touching connection, context, page or detach methods.
 */
export async function openPlaywrightDriverSession(options: PlaywrightDriverOpenOptions): Promise<never> {
  if (!isRecord(options)) {
    throw new NativeSessionError("invalid_configuration", "Invalid Playwright driver options");
  }
  const preflight = preflightPlaywrightDriver(options.policy);
  if (!preflight.ok) throw new NativeSessionError(preflight.code, preflight.message);
  // Defensive refusal even if the fixed assessment were ever revised.
  throw new NativeSessionError("unsupported_enforcement", "Playwright per-page session driver is unavailable");
}

const IDENTITY_PATTERN = new RegExp(
  `^[A-Za-z0-9_-]{1,${PLAYWRIGHT_DRIVER_DEFAULTS.identityMaxLength}}$`,
);

function isPlaywrightPage(value: unknown): value is Page {
  return (
    isRecord(value) &&
    typeof value.isClosed === "function" &&
    typeof value.url === "function" &&
    typeof value.close === "function"
  );
}

function snapshotPageOf(page: Page): SnapshotPage {
  return page as unknown as SnapshotPage;
}

/** Typed handle around one fresh Playwright page with its opaque identity. */
export class PlaywrightOwnedPageHandle implements NativePageHandle {
  readonly #page: Page;
  readonly identity: string;

  constructor(page: Page, identity: string) {
    if (!isPlaywrightPage(page)) {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright page handle");
    }
    if (typeof identity !== "string" || !IDENTITY_PATTERN.test(identity)) {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright page identity");
    }
    this.#page = page;
    this.identity = identity;
  }

  get page(): Page {
    return this.#page;
  }

  snapshotSource(): SnapshotPage {
    return snapshotPageOf(this.#page);
  }

  isClosed(): boolean {
    return this.#page.isClosed();
  }

  url(): string {
    return this.#page.url();
  }

  close(options?: { runBeforeUnload?: boolean }): Promise<void> {
    return this.#page.close({
      ...(options?.runBeforeUnload === undefined ? {} : { runBeforeUnload: options.runBeforeUnload }),
    });
  }
}

export interface PlaywrightOwnedPageRegistryOptions {
  readonly idFactory?: () => string;
}

/**
 * Fresh owned page creation and identity tracking primitive. It calls only the
 * existing context's public `newPage()` and never lists, adopts, routes or
 * listens to existing pages. It is not a SessionDriver and must only be
 * composed behind a passing preflight in a future supported architecture.
 */
export class PlaywrightOwnedPageRegistry
  implements Pick<SessionDriver, "createFreshPage" | "verifyPage">
{
  readonly #context: BrowserContext;
  readonly #idFactory: () => string;
  readonly #records = new Map<NativePageHandle, { page: Page; identity: string }>();
  readonly #seenPages = new Set<Page>();
  readonly #seenIdentities = new Set<string>();

  constructor(context: BrowserContext, options: PlaywrightOwnedPageRegistryOptions = {}) {
    if (!isRecord(context) || typeof context.newPage !== "function") {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright browser context");
    }
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright page registry options");
    }
    if (options.idFactory !== undefined && typeof options.idFactory !== "function") {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright page identity factory");
    }
    this.#context = context;
    this.#idFactory =
      options.idFactory ??
      (() => `${PLAYWRIGHT_DRIVER_DEFAULTS.pageIdentityPrefix}${randomUUID()}`);
  }

  #nextIdentity(): string | null {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      let identity: unknown;
      try {
        identity = this.#idFactory();
      } catch {
        return null;
      }
      if (
        typeof identity === "string" &&
        IDENTITY_PATTERN.test(identity) &&
        !this.#seenIdentities.has(identity)
      ) {
        return identity;
      }
    }
    return null;
  }

  async createFreshPage(): Promise<FreshPage> {
    let raw: unknown;
    try {
      raw = await this.#context.newPage();
    } catch {
      throw new NativeSessionError("connection_unavailable", "Playwright could not create a fresh page");
    }
    if (!isPlaywrightPage(raw)) {
      throw new NativeSessionError("connection_unavailable", "Playwright returned an invalid fresh page");
    }
    const page = raw;
    if (this.#seenPages.has(page)) {
      throw new NativeSessionError("ownership_lost", "Page was not created fresh for this session");
    }
    this.#seenPages.add(page);
    let closed: boolean;
    try {
      closed = page.isClosed();
    } catch {
      throw new NativeSessionError("ownership_lost", "Fresh page state could not be verified");
    }
    if (closed) {
      throw new NativeSessionError("ownership_lost", "Fresh page was already closed");
    }
    const identity = this.#nextIdentity();
    if (!identity) {
      try {
        await page.close({ runBeforeUnload: false });
      } catch {
        // Best-effort cleanup of a page created fresh by this primitive.
      }
      throw new NativeSessionError("invalid_configuration", "Could not allocate an opaque page identity");
    }
    const handle = new PlaywrightOwnedPageHandle(page, identity);
    this.#records.set(handle, { page, identity });
    this.#seenIdentities.add(identity);
    return { page: handle, identity };
  }

  verifyPage(page: NativePageHandle, identity: string): boolean {
    const record = this.#records.get(page);
    if (!record || record.identity !== identity) return false;
    try {
      return record.page.isClosed() === false;
    } catch {
      return false;
    }
  }

  isOwnedHandle(page: NativePageHandle): boolean {
    return this.#records.has(page);
  }

  getSnapshotSource(page: NativePageHandle): SnapshotPage | null {
    const record = this.#records.get(page);
    if (!record) return null;
    try {
      if (record.page.isClosed()) return null;
    } catch {
      return null;
    }
    return snapshotPageOf(record.page);
  }
}

export type PlaywrightConnectionLifecycleState = "connected" | "detached" | "disconnected";

/**
 * Disconnect/detach lifecycle primitive around the existing connection host.
 * It observes browser `disconnected` events and calls only the injected detach
 * callback; it never calls browser.close(), context.close(), newContext(),
 * page.close() or any page/context hook.
 */
export class PlaywrightConnectionLifecycle implements Pick<SessionDriver, "onFault"> {
  readonly #browser: Browser;
  readonly #detach: (options?: { timeoutMs?: number }) => Promise<void>;
  readonly #faultListeners = new Set<(fault: DriverFaultKind) => void>();
  #state: PlaywrightConnectionLifecycleState = "connected";
  #listening = false;

  readonly #onDisconnected = (): void => {
    if (this.#state !== "connected") return;
    this.#state = "disconnected";
    this.#emitFault("connection_closed");
  };

  constructor(host: PlaywrightConnectionHost) {
    if (
      !isRecord(host) ||
      !isRecord(host.browser) ||
      typeof host.detach !== "function" ||
      typeof host.browser.on !== "function" ||
      typeof host.browser.off !== "function"
    ) {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright connection host");
    }
    this.#browser = host.browser;
    const hostDetach = host.detach;
    this.#detach = (options) => hostDetach.call(host, options);
    this.#browser.on("disconnected", this.#onDisconnected);
    this.#listening = true;
  }

  get state(): PlaywrightConnectionLifecycleState {
    return this.#state;
  }

  onFault(listener: (fault: DriverFaultKind) => void): () => void {
    if (typeof listener !== "function") {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright fault listener");
    }
    this.#faultListeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.#faultListeners.delete(listener);
    };
  }

  #emitFault(fault: DriverFaultKind): void {
    for (const listener of [...this.#faultListeners]) {
      try {
        listener(fault);
      } catch {
        // Fault consumers must not affect lifecycle safety.
      }
    }
  }

  #removeBrowserListener(): void {
    if (!this.#listening) return;
    this.#listening = false;
    try {
      this.#browser.off("disconnected", this.#onDisconnected);
    } catch {
      // Best-effort local unsubscription; no browser resource is closed.
    }
  }

  dispose(): void {
    this.#removeBrowserListener();
  }

  async detach(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.#state === "detached") return;
    if (!isRecord(options)) {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright detach options");
    }
    try {
      await this.#detach(options);
    } catch {
      throw new NativeSessionError("connection_unavailable", "Playwright connection did not detach cleanly");
    }
    this.#state = "detached";
    this.#removeBrowserListener();
  }
}
