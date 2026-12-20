/**
 * Playwright per-page driver and safe local primitives (Phase 3 FR5
 * remediation, unregistered and local-only).
 *
 * The pinned public `playwright-core` per-page APIs cannot enforce pre-request
 * guarantees (initial popup requests, redirect targets, frame requests across
 * service workers, or history destinations) without a forbidden shared-context
 * hook. This module therefore:
 * - keeps strict `pre-request` policies refused fail-closed before touching any
 *   browser, context, page or detach resource, and never claims pre-request
 *   flags;
 * - implements an explicit trusted `action-content` mode for verified owned
 *   pages: bounded direct navigation, read-only snapshots, individually granted
 *   current-ref actions (`click`, `type`, `select`), bounded non-editing
 *   scroll-key `press`, bounded current-ref
 *   `wait`, bounded ref-targeted `scroll` (locator.scrollIntoViewIfNeeded
 *   only; never page-global mouse wheel coordinates) and explicit bounded
 *   screenshots, with pre-dispatch target validation and post-navigation /
 *   pre-dispatch / pre-read / pre-output page and frame origin checks. It is
 *   action/content enforcement, not network isolation: browser-generated
 *   network traffic (redirects, subframes, service workers, popup initial
 *   requests) can reach other origins before checks run;
 * - fails closed on history, popups, text-entry/Enter/Tab/Escape/modifier press
 *   keys, tab management, close, unknown frames and unsupported schemes; never
 *   uses shared-context hooks, raw CDP, JavaScript evaluation, arbitrary
 *   transfers, page adoption or browser close.
 *
 * This module is registered by the native-only production runtime after policy
 * and trusted binding/session qualification.
 */
import { randomUUID } from "node:crypto";

import type { Browser, BrowserContext, Page } from "playwright-core";

import { PLAYWRIGHT_CORE_PIN, type NativeBrowserConnection } from "./connection.ts";
import type { NativePageHandle } from "./ownership.ts";
import {
  evaluateMainDocumentUrl,
  evaluateNavigation,
  evaluatePageContentOrigins,
  missingActionContentEnforcement,
  missingEnforcement,
  NATIVE_ACTION_CONTENT_CAPABILITIES,
  NATIVE_MAIN_DOCUMENT_CAPABILITIES,
  normalizeNativePolicy,
  requiredActionContentEnforcement,
  requiredEnforcement,
  type ActionContentEnforcementKey,
  type ActionContentEnforcementSupport,
  type EnforcementKey,
  type EnforcementMode,
  type EnforcementSupport,
  type NormalizedNativePolicy,
} from "./policy.ts";
import {
  MAIN_DOCUMENT_READ_DEFAULTS,
  readMainDocumentFrame,
  MainDocumentReadError,
  type MainDocumentFrame,
} from "./main-document.ts";
import {
  NativeSessionError,
  type DriverFaultKind,
  type DriverMainDocumentReadOptions,
  type DriverMainDocumentResult,
  type DriverOperationResult,
  type FreshPage,
  type PageGuardHandle,
  type PopupListener,
  type PreRequestGuard,
  type SessionDriver,
} from "./session.ts";
import type { SnapshotPage } from "./snapshot.ts";

export const PLAYWRIGHT_DRIVER_API_PIN = PLAYWRIGHT_CORE_PIN;

export const PLAYWRIGHT_DRIVER_DEFAULTS = Object.freeze({
  pageIdentityPrefix: "pwpage_",
  identityMaxLength: 128,
});

export const PLAYWRIGHT_ACTION_CONTENT_CAPABILITIES = NATIVE_ACTION_CONTENT_CAPABILITIES;

export const PLAYWRIGHT_MAIN_DOCUMENT_CAPABILITIES = NATIVE_MAIN_DOCUMENT_CAPABILITIES;

export const PLAYWRIGHT_ACTION_CONTENT_DEFAULTS = Object.freeze({
  navigationTimeoutMs: 15_000,
});

export const PLAYWRIGHT_MAIN_DOCUMENT_DEFAULTS = Object.freeze({
  navigationTimeoutMs: MAIN_DOCUMENT_READ_DEFAULTS.navigationTimeoutMs,
});

export const PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT: Readonly<ActionContentEnforcementSupport> =
  Object.freeze({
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

export const PLAYWRIGHT_ACTION_CONTENT_LIMITATION =
  "Action/content enforcement validates explicit navigation URLs before dispatch, rechecks actual page and relevant frame origins after navigation/redirect, immediately before individually granted ref click/type/select/press/wait/scroll dispatch and before content reads, screenshot and action output, and invalidates on mutation/navigation. Bounded press accepts only PageUp, PageDown, Home, End, ArrowUp or ArrowDown without modifiers, text entry, Enter, Tab or Escape; bounded wait checks a declared element state on a current ref with a timeout; bounded scroll is ref-targeted scrollIntoViewIfNeeded only and never uses page-global mouse wheel coordinates that could target an unknown frame. It is not pre-request or network isolation: browser-generated requests (including redirects, service workers, subframes and popup initial requests) can reach other origins before detection. History destinations, popups, text-entry/modifier keyboard press, tab management, close, evaluation, transfers and arbitrary actions are excluded and fail closed.";

export const PLAYWRIGHT_MAIN_DOCUMENT_LIMITATION =
  "Main-document-only read mode uses fixed public mainFrame CSS locators on the exact policy-approved main document URL and never reads child-frame content, evaluates JavaScript, uses raw CDP, captures screenshots or emits interaction refs. Links are filtered by scheme/origin policy with sensitive query parameters stripped, and output is bounded. It is action/content enforcement, not pre-request or network isolation: browser-generated requests and third-party frames can still load before checks, and generic readable-text extraction is limited to fixed heading/paragraph/list/quote/caption selectors rather than arbitrary page structure or model-supplied selectors.";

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
  readonly mode: EnforcementMode;
  readonly policy: NormalizedNativePolicy;
  readonly required: EnforcementSupport;
  readonly supported: Readonly<EnforcementSupport>;
  readonly actionContentRequired: ActionContentEnforcementSupport;
  readonly actionContentSupported: Readonly<ActionContentEnforcementSupport>;
  readonly missing: readonly [];
  readonly missingActionContent: readonly [];
  readonly issues: readonly string[];
  readonly message: string;
}

export interface PlaywrightDriverPreflightRefused {
  readonly ok: false;
  readonly code: "invalid_configuration" | "unsupported_capability" | "unsupported_enforcement";
  readonly mode: EnforcementMode | null;
  readonly policy: NormalizedNativePolicy | null;
  readonly required: EnforcementSupport | null;
  readonly supported: Readonly<EnforcementSupport>;
  readonly actionContentRequired: ActionContentEnforcementSupport | null;
  readonly actionContentSupported: Readonly<ActionContentEnforcementSupport>;
  readonly missing: readonly EnforcementKey[];
  readonly missingActionContent: readonly ActionContentEnforcementKey[];
  readonly issues: readonly string[];
  readonly message: string;
}

export type PlaywrightDriverPreflight = PlaywrightDriverPreflightReady | PlaywrightDriverPreflightRefused;

const EMPTY_MISSING: readonly [] = Object.freeze([] as []);
const EMPTY_MISSING_ACTION: readonly [] = Object.freeze([] as []);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function frozenEnforcement(support: EnforcementSupport): EnforcementSupport {
  return Object.freeze({ ...support });
}

function frozenActionContent(
  support: ActionContentEnforcementSupport,
): Readonly<ActionContentEnforcementSupport> {
  return Object.freeze({ ...support });
}

/**
 * Pure fail-closed preflight. It never calls browser, context, page or detach
 * APIs and accepts no enforcement override flags. Omitted enforcementMode stays
 * strict pre-request and remains refused by the per-page Playwright driver.
 */
export function preflightPlaywrightDriver(policyInput: unknown): PlaywrightDriverPreflight {
  const parsed = normalizeNativePolicy(policyInput);
  if (!parsed.ok) {
    return Object.freeze({
      ok: false,
      code: parsed.code,
      mode: null,
      policy: null,
      required: null,
      supported: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
      actionContentRequired: null,
      actionContentSupported: PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT,
      missing: Object.freeze([] as EnforcementKey[]),
      missingActionContent: EMPTY_MISSING_ACTION,
      issues: Object.freeze([...parsed.issues]),
      message: `Invalid native policy for Playwright driver: ${parsed.issues.join("; ")}`,
    });
  }
  const mode = parsed.policy.enforcementMode;
  if (mode === "pre-request") {
    const required = frozenEnforcement(requiredEnforcement(parsed.policy));
    const missing = missingEnforcement(required, PLAYWRIGHT_PER_PAGE_ENFORCEMENT);
    return Object.freeze({
      ok: false,
      code: "unsupported_enforcement",
      mode,
      policy: parsed.policy,
      required,
      supported: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
      actionContentRequired: null,
      actionContentSupported: PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT,
      missing: Object.freeze([...missing]),
      missingActionContent: EMPTY_MISSING_ACTION,
      issues: Object.freeze([] as string[]),
      message: `Playwright per-page APIs cannot enforce required pre-request guarantees: ${missing.join(", ")}`,
    });
  }
  const actionContentRequired = frozenActionContent(requiredActionContentEnforcement(parsed.policy));
  const missingActionContent = missingActionContentEnforcement(
    actionContentRequired,
    PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT,
  );
  const preRequestRequired = frozenEnforcement(requiredEnforcement(parsed.policy));
  if (missingActionContent.length > 0) {
    return Object.freeze({
      ok: false,
      code: "unsupported_enforcement",
      mode,
      policy: parsed.policy,
      required: preRequestRequired,
      supported: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
      actionContentRequired,
      actionContentSupported: PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT,
      missing: EMPTY_MISSING,
      missingActionContent: Object.freeze([...missingActionContent]),
      issues: Object.freeze([] as string[]),
      message: `Playwright action/content enforcement is incomplete: ${missingActionContent.join(", ")}`,
    });
  }
  const supportedContentCapabilities = new Set<string>(
    parsed.policy.mainDocumentOnly
      ? PLAYWRIGHT_MAIN_DOCUMENT_CAPABILITIES
      : PLAYWRIGHT_ACTION_CONTENT_CAPABILITIES,
  );
  const unsupportedCapabilities = parsed.policy.capabilities.filter(
    (capability) => !supportedContentCapabilities.has(capability),
  );
  if (unsupportedCapabilities.length > 0) {
    return Object.freeze({
      ok: false,
      code: "unsupported_capability",
      mode,
      policy: parsed.policy,
      required: preRequestRequired,
      supported: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
      actionContentRequired,
      actionContentSupported: PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT,
      missing: EMPTY_MISSING,
      missingActionContent: EMPTY_MISSING_ACTION,
      issues: Object.freeze(
        unsupportedCapabilities.map(
          (capability) => `capability ${capability} is not supported in action/content enforcement mode`,
        ),
      ),
      message: `Playwright action/content driver does not support requested capabilities: ${unsupportedCapabilities.join(", ")}`,
    });
  }
  return Object.freeze({
    ok: true,
    code: null,
    mode,
    policy: parsed.policy,
    required: preRequestRequired,
    supported: PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
    actionContentRequired,
    actionContentSupported: PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT,
    missing: EMPTY_MISSING,
    missingActionContent: EMPTY_MISSING_ACTION,
    issues: Object.freeze([] as string[]),
    message: "Playwright action/content enforcement is supported for verified owned pages",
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
 * Open the concrete Playwright action/content driver after a passing preflight.
 * Strict pre-request policies and unsupported capabilities are refused before
 * touching connection, context, page or detach methods.
 */
export async function openPlaywrightDriverSession(
  options: PlaywrightDriverOpenOptions,
): Promise<PlaywrightSessionDriver> {
  return new PlaywrightSessionDriver(options);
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

function currentFrameOf(
  rawPage: unknown,
  mainFrameRef: unknown,
  pageRecord: Record<string, unknown>,
): MainDocumentFrame {
  let main: unknown;
  try {
    main = (pageRecord.mainFrame as () => unknown).call(rawPage);
  } catch {
    throw new MainDocumentReadError("ownership_lost", "Page identity could not be verified");
  }
  if (main !== mainFrameRef) {
    throw new MainDocumentReadError("ownership_lost", "Page identity could not be verified");
  }
  return main as MainDocumentFrame;
}

interface PlaywrightContentState {
  readonly url: string;
  readonly frameUrls: readonly string[];
  readonly fingerprint: string;
}

/** Inspect the actual page and relevant child-frame origins via public APIs only. */
function inspectPlaywrightContentState(page: Page): PlaywrightContentState {
  const pageRecord = page as unknown as Record<string, unknown>;
  if (typeof pageRecord.url !== "function") {
    throw new NativeSessionError("unexpected_error", "Page state could not be verified");
  }
  let pageUrl: unknown;
  try {
    pageUrl = (pageRecord.url as () => unknown).call(page);
  } catch {
    throw new NativeSessionError("unexpected_error", "Page state could not be verified");
  }
  if (typeof pageUrl !== "string" || pageUrl.length === 0) {
    throw new NativeSessionError("unexpected_error", "Page state could not be verified");
  }
  if (typeof pageRecord.frames !== "function") {
    throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
  }
  let frames: unknown;
  try {
    frames = (pageRecord.frames as () => unknown).call(page);
  } catch {
    throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
  }
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
  }
  const frameUrls: string[] = [];
  for (const frame of frames) {
    if (!isRecord(frame)) {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    if (typeof frame.isDetached !== "function" || typeof frame.parentFrame !== "function") {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    let detached: unknown;
    try {
      detached = (frame.isDetached as () => unknown).call(frame);
    } catch {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    if (typeof detached !== "boolean") {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    if (detached) continue;
    let parent: unknown;
    try {
      parent = (frame.parentFrame as () => unknown).call(frame);
    } catch {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    if (parent === null) continue;
    if (typeof frame.url !== "function") {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    let frameUrl: unknown;
    try {
      frameUrl = (frame.url as () => unknown).call(frame);
    } catch {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    if (typeof frameUrl !== "string") {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    frameUrls.push(frameUrl);
  }
  return {
    url: pageUrl,
    frameUrls,
    fingerprint: JSON.stringify([pageUrl, frameUrls]),
  };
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

/**
 * Concrete SessionDriver for explicit trusted action/content policies only.
 *
 * It uses the existing fresh-page identity registry and disconnect/detach
 * lifecycle, keeps every pre-request flag honestly false, and exposes only
 * bounded direct navigation plus read-only snapshot sources for verified owned
 * pages. History, popup admission, interactive actions, pre-request guards and
 * page adoption fail closed.
 */
export class PlaywrightSessionDriver implements SessionDriver {
  readonly enforcement: Readonly<EnforcementSupport> = PLAYWRIGHT_PER_PAGE_ENFORCEMENT;
  readonly enforcementMode = "action-content" as const;
  readonly actionContentEnforcement = PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT;
  readonly actionContentCapabilities = PLAYWRIGHT_ACTION_CONTENT_CAPABILITIES;
  readonly mainDocumentCapabilities = PLAYWRIGHT_MAIN_DOCUMENT_CAPABILITIES;
  readonly #policy: NormalizedNativePolicy;
  readonly #registry: PlaywrightOwnedPageRegistry;
  readonly #lifecycle: PlaywrightConnectionLifecycle;
  readonly #faultCleanupUnsubscribe: () => void;
  readonly #popupDisposers = new Set<() => void>();

  constructor(options: PlaywrightDriverOpenOptions) {
    if (!isRecord(options)) {
      throw new NativeSessionError("invalid_configuration", "Invalid Playwright driver options");
    }
    const preflight = preflightPlaywrightDriver(options.policy);
    if (!preflight.ok) throw new NativeSessionError(preflight.code, preflight.message);
    this.#policy = preflight.policy;
    this.#registry = new PlaywrightOwnedPageRegistry(options.context);
    this.#lifecycle = new PlaywrightConnectionLifecycle(options.connection);
    this.#faultCleanupUnsubscribe = this.#lifecycle.onFault(() => {
      this.#disposePopupListeners();
    });
  }

  get connectionState(): PlaywrightConnectionLifecycleState {
    return this.#lifecycle.state;
  }

  createFreshPage(): Promise<FreshPage> {
    return this.#registry.createFreshPage();
  }

  verifyPage(page: NativePageHandle, identity: string): boolean {
    return this.#registry.verifyPage(page, identity);
  }

  getSnapshotSource(page: NativePageHandle): SnapshotPage | null {
    return this.#registry.getSnapshotSource(page);
  }

  installPageGuard(_page: NativePageHandle, _guard: PreRequestGuard): PageGuardHandle {
    throw new NativeSessionError(
      "unsupported_enforcement",
      "Pre-request page guards are not supported in action/content enforcement mode",
    );
  }

  async installPopupListener(
    page: NativePageHandle,
    _listener: PopupListener,
  ): Promise<() => void> {
    const rawPage = this.#ownedRawPage(page);
    if (!rawPage) throw new NativeSessionError("ownership_lost", "Page is not an owned open tab");
    const pageRecord = rawPage as unknown as Record<string, unknown>;
    if (typeof pageRecord.on !== "function" || typeof pageRecord.off !== "function") {
      throw new NativeSessionError("unsupported_enforcement", "Popup observation is unavailable");
    }
    // Popup initial requests may already have been sent. Never admit, adopt,
    // route, inspect, navigate or close a popup page from this listener.
    const handler = (_popup: unknown): void => undefined;
    try {
      (pageRecord.on as (event: string, listener: (popup: unknown) => void) => unknown).call(
        rawPage,
        "popup",
        handler,
      );
    } catch {
      throw new NativeSessionError("unsupported_enforcement", "Popup observation is unavailable");
    }
    let active = true;
    const dispose = (): void => {
      if (!active) return;
      active = false;
      this.#popupDisposers.delete(dispose);
      try {
        (pageRecord.off as (event: string, listener: (popup: unknown) => void) => unknown).call(
          rawPage,
          "popup",
          handler,
        );
      } catch {
        // Best-effort local unsubscription; no page resource is closed.
      }
    };
    this.#popupDisposers.add(dispose);
    return dispose;
  }

  async navigate(
    page: NativePageHandle,
    url: string,
    options: { signal: AbortSignal },
  ): Promise<DriverOperationResult> {
    const signal = options?.signal;
    if (signal?.aborted) return { status: "cancelled" };
    const rawPage = this.#ownedRawPage(page);
    if (!rawPage) return { status: "blocked", code: "ownership_lost" };
    const decision = evaluateNavigation(this.#policy, url);
    if (!decision.allowed) return { status: "blocked", code: decision.code };
    const pageRecord = rawPage as unknown as Record<string, unknown>;
    if (typeof pageRecord.goto !== "function") {
      return { status: "blocked", code: "unsupported_enforcement" };
    }
    if (signal?.aborted) return { status: "cancelled" };
    try {
      await (pageRecord.goto as (url: string, options: {
        signal?: AbortSignal;
        timeout?: number;
      }) => Promise<unknown>).call(rawPage, decision.normalizedUrl, {
        signal,
        timeout: PLAYWRIGHT_ACTION_CONTENT_DEFAULTS.navigationTimeoutMs,
      });
    } catch {
      // After dispatch the navigation outcome is uncertain; never replay it.
      return { status: "failed", code: "outcome_unknown" };
    }
    if (!this.#ownedRawPage(page)) {
      return { status: "failed", code: "outcome_unknown" };
    }
    let state: PlaywrightContentState;
    try {
      state = inspectPlaywrightContentState(rawPage);
    } catch {
      return { status: "failed", code: "outcome_unknown" };
    }
    const content = evaluatePageContentOrigins(this.#policy, {
      url: state.url,
      frameUrls: state.frameUrls,
    });
    if (!content.allowed) return { status: "blocked", code: content.code };
    return { status: "ok" };
  }

  async goBack(_page: NativePageHandle, _options: { signal: AbortSignal }): Promise<DriverOperationResult> {
    return { status: "blocked", code: "unsupported_capability" };
  }

  async goForward(_page: NativePageHandle, _options: { signal: AbortSignal }): Promise<DriverOperationResult> {
    return { status: "blocked", code: "unsupported_capability" };
  }

  async peekHistory(_page: NativePageHandle, _direction: "back" | "forward"): Promise<string | null> {
    return null;
  }

  onFault(listener: (fault: DriverFaultKind) => void): () => void {
    return this.#lifecycle.onFault(listener);
  }

  async detach(options: { timeoutMs?: number } = {}): Promise<void> {
    await this.#lifecycle.detach(options);
    this.#disposePopupListeners();
  }

  dispose(): void {
    this.#disposePopupListeners();
    try {
      this.#faultCleanupUnsubscribe();
    } catch {
      // Best-effort local unsubscription.
    }
    this.#lifecycle.dispose();
  }

  verifyMainDocument(
    page: NativePageHandle,
    options: { allowBlank?: boolean } = {},
  ): DriverOperationResult {
    if (!this.#policy.mainDocumentOnly) {
      return { status: "blocked", code: "policy_denied" };
    }
    const rawPage = this.#ownedRawPage(page);
    if (!rawPage) return { status: "blocked", code: "ownership_lost" };
    const pageRecord = rawPage as unknown as Record<string, unknown>;
    if (typeof pageRecord.mainFrame !== "function" || typeof pageRecord.url !== "function") {
      return { status: "blocked", code: "unsupported_enforcement" };
    }
    let mainFrame: unknown;
    let pageUrl: unknown;
    try {
      mainFrame = (pageRecord.mainFrame as () => unknown).call(rawPage);
      pageUrl = (pageRecord.url as () => unknown).call(rawPage);
    } catch {
      return { status: "blocked", code: "ownership_lost" };
    }
    if (
      !isRecord(mainFrame) ||
      typeof mainFrame.url !== "function" ||
      typeof mainFrame.locator !== "function"
    ) {
      return { status: "blocked", code: "ownership_lost" };
    }
    if (typeof mainFrame.isDetached === "function") {
      try {
        if ((mainFrame.isDetached as () => unknown).call(mainFrame) === true) {
          return { status: "blocked", code: "ownership_lost" };
        }
      } catch {
        return { status: "blocked", code: "ownership_lost" };
      }
    }
    let mainUrl: unknown;
    try {
      mainUrl = (mainFrame.url as () => unknown).call(mainFrame);
    } catch {
      return { status: "blocked", code: "ownership_lost" };
    }
    if (options.allowBlank === true && pageUrl === "about:blank" && mainUrl === "about:blank") {
      return { status: "ok" };
    }
    if (
      !evaluateMainDocumentUrl(this.#policy, pageUrl).allowed ||
      !evaluateMainDocumentUrl(this.#policy, mainUrl).allowed ||
      pageUrl !== mainUrl
    ) {
      return { status: "blocked", code: "policy_denied" };
    }
    return { status: "ok" };
  }

  async readMainDocument(
    page: NativePageHandle,
    options: DriverMainDocumentReadOptions,
  ): Promise<DriverMainDocumentResult> {
    const signal = options?.signal;
    if (!isRecord(options) || (signal !== undefined && !(signal instanceof AbortSignal))) {
      return { status: "failed", code: "invalid_configuration" };
    }
    if (signal?.aborted) return { status: "cancelled" };
    if (!this.#policy.mainDocumentOnly) {
      return { status: "blocked", code: "policy_denied" };
    }
    const rawPage = this.#ownedRawPage(page);
    if (!rawPage) return { status: "blocked", code: "ownership_lost" };
    const rawRequestedUrl = (options as Record<string, unknown>).url;
    if (rawRequestedUrl !== undefined && typeof rawRequestedUrl !== "string") {
      return { status: "failed", code: "invalid_configuration" };
    }
    const requestedUrl = rawRequestedUrl as string | undefined;
    if (requestedUrl !== undefined) {
      const targetDecision = evaluateMainDocumentUrl(this.#policy, requestedUrl);
      if (!targetDecision.allowed) return { status: "blocked", code: "policy_denied" };
    }
    const pageRecord = rawPage as unknown as Record<string, unknown>;
    if (
      typeof pageRecord.mainFrame !== "function" ||
      typeof pageRecord.on !== "function" ||
      typeof pageRecord.off !== "function" ||
      typeof pageRecord.url !== "function"
    ) {
      return { status: "blocked", code: "unsupported_enforcement" };
    }
    let initialMain: unknown;
    let initialMainUrl: unknown;
    let initialPageUrl: unknown;
    try {
      initialMain = (pageRecord.mainFrame as () => unknown).call(rawPage);
      if (!isRecord(initialMain) || typeof initialMain.url !== "function" || typeof initialMain.locator !== "function") {
        return { status: "blocked", code: "ownership_lost" };
      }
      initialMainUrl = (initialMain.url as () => unknown).call(initialMain);
      initialPageUrl = (pageRecord.url as () => unknown).call(rawPage);
    } catch {
      return { status: "blocked", code: "ownership_lost" };
    }
    if (requestedUrl === undefined) {
      if (
        typeof initialMainUrl !== "string" ||
        typeof initialPageUrl !== "string" ||
        initialMainUrl !== initialPageUrl ||
        !evaluateMainDocumentUrl(this.#policy, initialMainUrl).allowed
      ) {
        return { status: "blocked", code: "policy_denied" };
      }
    } else {
      const allowedCurrent = (value: unknown): boolean =>
        value === "about:blank" || evaluateMainDocumentUrl(this.#policy, value).allowed;
      if (!allowedCurrent(initialMainUrl) || !allowedCurrent(initialPageUrl)) {
        return { status: "blocked", code: "policy_denied" };
      }
    }

    const mainFrameRef = initialMain;
    let navEpoch = 0;
    let reading = false;
    let readInvalidated = false;
    const onNavigate = (frame: unknown): void => {
      let currentMain: unknown = null;
      try {
        currentMain = (pageRecord.mainFrame as () => unknown).call(rawPage);
      } catch {
        currentMain = null;
      }
      if (frame === mainFrameRef || (currentMain !== null && frame === currentMain)) {
        navEpoch += 1;
        if (reading) readInvalidated = true;
      }
    };
    const onClose = (): void => {
      if (reading) readInvalidated = true;
    };
    const on = pageRecord.on as (event: string, listener: (...args: unknown[]) => void) => unknown;
    const off = pageRecord.off as (event: string, listener: (...args: unknown[]) => void) => unknown;
    try {
      on.call(rawPage, "framenavigated", onNavigate);
      on.call(rawPage, "close", onClose);
    } catch {
      try {
        off.call(rawPage, "framenavigated", onNavigate);
      } catch {
        // Best-effort cleanup after partial listener registration.
      }
      try {
        off.call(rawPage, "close", onClose);
      } catch {
        // Best-effort cleanup after partial listener registration.
      }
      return { status: "blocked", code: "unsupported_enforcement" };
    }
    try {
      let expectedUrl: string;
      let expectedEpoch: number;
      let navigated = false;
      if (requestedUrl !== undefined) {
        const targetUrl: string = requestedUrl;
        const gotoFn = pageRecord.goto;
        if (typeof gotoFn !== "function") {
          return { status: "blocked", code: "unsupported_enforcement" };
        }
        if (signal?.aborted) return { status: "cancelled" };
        try {
          await (gotoFn as (url: string, options: Record<string, unknown>) => Promise<unknown>).call(
            rawPage,
            targetUrl,
            {
              waitUntil: "domcontentloaded",
              timeout: PLAYWRIGHT_MAIN_DOCUMENT_DEFAULTS.navigationTimeoutMs,
              ...(signal ? { signal } : {}),
            },
          );
        } catch {
          if (signal?.aborted) return { status: "cancelled" };
          return { status: "failed", code: "outcome_unknown" };
        }
        navigated = true;
        if (signal?.aborted) return { status: "cancelled" };
        if (this.#ownedRawPage(page) !== rawPage) {
          return { status: "blocked", code: "ownership_lost" };
        }
        let currentMain: unknown;
        let currentMainUrl: unknown;
        let currentPageUrl: unknown;
        try {
          currentMain = (pageRecord.mainFrame as () => unknown).call(rawPage);
          if (!isRecord(currentMain) || typeof currentMain.url !== "function") {
            return { status: "blocked", code: "ownership_lost" };
          }
          currentMainUrl = (currentMain.url as () => unknown).call(currentMain);
          currentPageUrl = (pageRecord.url as () => unknown).call(rawPage);
        } catch {
          return { status: "blocked", code: "ownership_lost" };
        }
        if (currentMain !== mainFrameRef) {
          return { status: "blocked", code: "ownership_lost" };
        }
        if (
          typeof currentMainUrl !== "string" ||
          typeof currentPageUrl !== "string" ||
          currentMainUrl !== currentPageUrl ||
          !evaluateMainDocumentUrl(this.#policy, currentMainUrl).allowed
        ) {
          return { status: "blocked", code: "policy_denied" };
        }
        expectedUrl = currentMainUrl;
        expectedEpoch = navEpoch;
      } else {
        expectedUrl = initialMainUrl as string;
        expectedEpoch = navEpoch;
      }

      const checkState = (): void => {
        if (signal?.aborted) {
          throw new MainDocumentReadError("cancelled", "Main document read was cancelled");
        }
        if (readInvalidated || navEpoch !== expectedEpoch) {
          throw new MainDocumentReadError(
            "main_document_changed",
            "Main document navigation invalidated the read",
          );
        }
        if (this.#ownedRawPage(page) !== rawPage) {
          throw new MainDocumentReadError("ownership_lost", "Page identity could not be verified");
        }
        let currentMain: unknown;
        let currentMainUrl: unknown;
        let currentPageUrl: unknown;
        try {
          currentMain = (pageRecord.mainFrame as () => unknown).call(rawPage);
          if (!isRecord(currentMain) || typeof currentMain.url !== "function") {
            throw new Error("main frame unavailable");
          }
          currentMainUrl = (currentMain.url as () => unknown).call(currentMain);
          currentPageUrl = (pageRecord.url as () => unknown).call(rawPage);
        } catch {
          throw new MainDocumentReadError("ownership_lost", "Page identity could not be verified");
        }
        if (currentMain !== mainFrameRef) {
          throw new MainDocumentReadError("ownership_lost", "Page identity could not be verified");
        }
        if (
          typeof currentMainUrl !== "string" ||
          typeof currentPageUrl !== "string" ||
          currentMainUrl !== expectedUrl ||
          currentPageUrl !== expectedUrl
        ) {
          if (
            typeof currentMainUrl === "string" &&
            typeof currentPageUrl === "string" &&
            currentMainUrl === currentPageUrl &&
            evaluateMainDocumentUrl(this.#policy, currentMainUrl).allowed
          ) {
            throw new MainDocumentReadError(
              "main_document_changed",
              "Main document navigation invalidated the read",
            );
          }
          throw new MainDocumentReadError("policy_denied", "Main document URL is not approved by policy");
        }
        if (!evaluateMainDocumentUrl(this.#policy, currentMainUrl).allowed) {
          throw new MainDocumentReadError("policy_denied", "Main document URL is not approved by policy");
        }
      };

      reading = true;
      readInvalidated = false;
      const readEpoch = navEpoch;
      if (readEpoch !== expectedEpoch) {
        throw new MainDocumentReadError(
          "main_document_changed",
          "Main document navigation invalidated the read",
        );
      }
      const extraction = await readMainDocumentFrame(
        currentFrameOf(rawPage, mainFrameRef, pageRecord),
        this.#policy,
        { signal, check: checkState },
      );
      checkState();
      return {
        status: "ok",
        url: extraction.url,
        text: extraction.text,
        links: extraction.links,
        truncated: extraction.truncated,
        navigated,
      };
    } catch (error) {
      if (error instanceof MainDocumentReadError) {
        if (error.code === "cancelled") return { status: "cancelled" };
        if (
          error.code === "main_document_changed" ||
          error.code === "timeout" ||
          error.code === "outcome_unknown" ||
          error.code === "unexpected_error" ||
          error.code === "connection_unavailable"
        ) {
          return { status: "failed", code: error.code };
        }
        return { status: "blocked", code: error.code };
      }
      return { status: "failed", code: "unexpected_error" };
    } finally {
      reading = false;
      try {
        off.call(rawPage, "framenavigated", onNavigate);
      } catch {
        // Best-effort local listener cleanup; no page resource is closed.
      }
      try {
        off.call(rawPage, "close", onClose);
      } catch {
        // Best-effort local listener cleanup; no page resource is closed.
      }
    }
  }

  #ownedRawPage(page: NativePageHandle): Page | null {
    if (!(page instanceof PlaywrightOwnedPageHandle)) return null;
    if (!this.#registry.isOwnedHandle(page)) return null;
    let closed: boolean;
    try {
      closed = page.isClosed();
    } catch {
      return null;
    }
    if (closed) return null;
    return page.page;
  }

  #disposePopupListeners(): void {
    for (const dispose of [...this.#popupDisposers]) {
      try {
        dispose();
      } catch {
        // Best-effort local unsubscription.
      }
    }
  }
}
