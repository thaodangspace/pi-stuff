/**
 * Fail-closed native browser session engine.
 *
 * Serializes session transitions and operations, creates fresh owned pages,
 * enforces policy before requests/operations through the driver contract,
 * admits only policy-approved owned-opener popups, and closes only verified
 * owned pages. Synthetic fixture tests exercise this contract; they do not
 * prove real browser behavior or bypass live prerequisites.
 */
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";

import {
  OwnershipRegistry,
  type CleanupReport,
  type CloseTabOutcome,
  type NativePageHandle,
  type OwnedTabInfo,
  type OwnershipResult,
} from "./ownership.ts";
import {
  boundOutput,
  checkCapability,
  evaluateDocumentOrigin,
  NATIVE_ACTION_CONTENT_PRESS_KEYS,
  evaluateFrame,
  evaluateMainDocumentUrl,
  evaluateNavigation,
  evaluatePageContentOrigins,
  evaluateRequest,
  missingActionContentEnforcement,
  missingEnforcement,
  normalizeNativePolicy,
  requiredActionContentEnforcement,
  requiredEnforcement,
  type ActionContentEnforcementSupport,
  type BoundedOutput,
  type EnforcementMode,
  type EnforcementSupport,
  type NativeErrorCode,
  type NormalizedNativePolicy,
  type PolicyDecision,
  type PolicyParseResult,
  type RequestKind,
} from "./policy.ts";
import {
  boundMainDocumentExtraction,
  canonicalizeMainDocumentLink,
  MainDocumentReadError,
  type MainDocumentLink,
} from "./main-document.ts";
import {
  SnapshotManager,
  type SnapshotAriaOptions,
  type SnapshotInvalidationReason,
  type SnapshotLocator,
  type SnapshotPage,
  type SnapshotResult,
} from "./snapshot.ts";
import {
  initialPacerState,
  nextNativePacingDelay,
  normalizeNativePacingConfig,
  PACED_NATIVE_OPERATIONS,
  type NativePacerState,
  type NativePacingConfig,
} from "./pacing.ts";

export type SessionState = "connecting" | "active" | "paused" | "disconnected" | "closed";

export type DriverFaultKind = "tunnel_lost" | "browser_crashed" | "connection_closed";

export interface FreshPage {
  page: NativePageHandle;
  identity: string;
}

export interface GuardedRequest {
  kind: RequestKind;
  url: string;
}

export type PreRequestGuard = (request: GuardedRequest) => PolicyDecision | Promise<PolicyDecision>;

export interface PageGuardHandle {
  dispose(): void;
}

export interface DriverOperationResult {
  status: "ok" | "blocked" | "cancelled" | "failed";
  code?: NativeErrorCode;
}

export interface DriverMainDocumentReadOptions {
  /** Exact approved main-document URL to navigate to before reading. */
  url?: string;
  signal?: AbortSignal;
}

export interface DriverMainDocumentReadOk {
  status: "ok";
  url: string;
  text: string;
  links: readonly MainDocumentLink[];
  truncated: boolean;
  navigated: boolean;
}

export type DriverMainDocumentResult =
  | DriverMainDocumentReadOk
  | { status: "blocked" | "cancelled" | "failed"; code?: NativeErrorCode };

export interface MainDocumentReadRequest {
  tabId?: string;
  /** Exact approved main-document URL; omitted reads the current approved page. */
  url?: string;
  signal?: AbortSignal;
}

export interface MainDocumentReadOutcome {
  tabId: string;
  generation: number;
  source: string;
  text: string;
  links: readonly MainDocumentLink[];
  truncated: boolean;
  bytes: number;
}

export interface PopupEvent {
  page: NativePageHandle;
  identity: string;
  initialUrl: string;
}

export interface PopupAdmission {
  admitted: boolean;
  tabId?: string;
  code?: NativeErrorCode;
}

export type PopupListener = (popup: PopupEvent) => Promise<PopupAdmission> | PopupAdmission;

/**
 * Trusted driver boundary. In the default strict `pre-request` mode a driver
 * must enforce the supplied guards before any network access (documents,
 * redirects, frames and popup initial requests) and must declare any guarantee
 * it cannot provide as false. An explicit `action-content` driver declares
 * `enforcementMode: "action-content"` plus every action/content guarantee and
 * capability, keeps all pre-request flags false, and enforces policy on direct
 * targets before dispatch and on actual page/frame origins afterwards.
 */
export interface SessionDriver {
  readonly enforcement: Partial<EnforcementSupport>;
  /** Omission means strict `pre-request`; explicit action/content is distinct. */
  readonly enforcementMode?: EnforcementMode;
  readonly actionContentEnforcement?: Partial<ActionContentEnforcementSupport>;
  readonly actionContentCapabilities?: readonly string[];
  createFreshPage(): Promise<FreshPage>;
  verifyPage(page: NativePageHandle, identity: string): boolean;
  installPageGuard(page: NativePageHandle, guard: PreRequestGuard): PageGuardHandle | Promise<PageGuardHandle>;
  installPopupListener(page: NativePageHandle, listener: PopupListener): (() => void) | Promise<() => void>;
  navigate(page: NativePageHandle, url: string, options: { signal: AbortSignal }): Promise<DriverOperationResult>;
  goBack(page: NativePageHandle, options: { signal: AbortSignal }): Promise<DriverOperationResult>;
  goForward(page: NativePageHandle, options: { signal: AbortSignal }): Promise<DriverOperationResult>;
  peekHistory(page: NativePageHandle, direction: "back" | "forward"): Promise<string | null>;
  onFault(listener: (fault: DriverFaultKind) => void): () => void;
  /** Stable public Playwright Page-shaped source for snapshot and locator tools. */
  getSnapshotSource?(page: NativePageHandle): SnapshotPage | null;
  /** Explicit capabilities supported only for main-document-only read sessions. */
  readonly mainDocumentCapabilities?: readonly string[];
  /** Revalidate the owned main frame/URL without reading content or child frames. */
  verifyMainDocument?(
    page: NativePageHandle,
    options?: { allowBlank?: boolean },
  ): DriverOperationResult | Promise<DriverOperationResult>;
  /** Bounded fixed-selector main-frame read; never enumerates child frames. */
  readMainDocument?(
    page: NativePageHandle,
    options: DriverMainDocumentReadOptions,
  ): Promise<DriverMainDocumentResult>;
}

export const NATIVE_SESSION_DEFAULTS = Object.freeze({
  operationTimeoutMs: 15_000,
  cleanupTimeoutMs: 5_000,
});

export const NATIVE_ACTION_DEFAULTS = Object.freeze({
  actionTimeoutMs: 5_000,
  waitTimeoutMs: 5_000,
  maxTimeoutMs: 60_000,
  maxScrollDelta: 2_000,
  maxTextChars: 8_192,
  maxSelectOptions: 50,
  maxSelectOptionLength: 256,
  maxRefLength: 64,
  maxKeyLength: 32,
});

export const NATIVE_WAIT_STATES = Object.freeze([
  "attached",
  "detached",
  "visible",
  "hidden",
] as const);

export type NativeWaitState = (typeof NATIVE_WAIT_STATES)[number];

export interface NativeAuditCleanup {
  readonly closed: number;
  readonly alreadyClosed: number;
  readonly failed: number;
  readonly lost: number;
  readonly unclosed: number;
  readonly unconfirmed: boolean;
  readonly cancelled: boolean;
}

/** Redacted observability record; never contains URLs, page content or secrets. */
export interface NativeAuditRecord {
  readonly backend: "native";
  readonly sessionId: string;
  readonly operation: string;
  readonly tabId: string | null;
  readonly durationMs: number;
  readonly outputBytes: number;
  readonly truncated: boolean;
  readonly errorCode: NativeErrorCode | null;
  readonly cleanup?: NativeAuditCleanup;
}

export interface NativeSessionEngineOptions {
  driver: SessionDriver;
  operationTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  onAudit?: (record: NativeAuditRecord) => void;
}

export interface CreateSessionOptions {
  policy: unknown;
  signal?: AbortSignal;
  /** Optional human-paced action spacing/cooldown guardrail. */
  pacing?: NativePacingConfig;
}

export interface SessionOperationOptions {
  signal?: AbortSignal;
}

export interface TabOutcome {
  tabId: string;
  generation: number;
}

export interface SnapshotRequest {
  tabId?: string;
  rootRef?: string;
  interactive?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SnapshotContinueRequest {
  tabId?: string;
  cursor: string;
  signal?: AbortSignal;
}

export interface RefRequest {
  tabId?: string;
  ref: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TypeRequest extends RefRequest {
  text: string;
}

export interface SelectRequest extends RefRequest {
  values: readonly string[];
}

export interface PressRequest {
  tabId?: string;
  ref?: string;
  key: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ScrollRequest {
  tabId?: string;
  /** Current visible ref; required in action/content mode for ref-targeted scroll. */
  ref?: string;
  /** Bounded wheel delta in strict/legacy mode only; rejected in action/content mode. */
  deltaX?: number;
  deltaY?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WaitRequest extends RefRequest {
  state?: NativeWaitState;
}

export interface ScreenshotRequest {
  tabId?: string;
  ref?: string;
  timeoutMs?: number;
  fullPage?: boolean;
  signal?: AbortSignal;
}

export type ActionOutcome = TabOutcome;

export interface ScreenshotOutcome {
  tabId: string;
  generation: number;
  mimeType: "image/png";
  bytes: number;
  base64: string;
  ref?: string;
}

export interface NativeSession {
  readonly id: string;
  readonly backend: "native";
  readonly state: SessionState;
  readonly activeTabId: string | null;
  readonly policy: NormalizedNativePolicy;
  readonly snapshots: SnapshotManager;
  ownedTabs(): OwnedTabInfo[];
  navigate(tabId: string, url: string, options?: SessionOperationOptions): Promise<TabOutcome>;
  back(tabId: string, options?: SessionOperationOptions): Promise<TabOutcome>;
  forward(tabId: string, options?: SessionOperationOptions): Promise<TabOutcome>;
  openTab(options?: SessionOperationOptions): Promise<OwnedTabInfo>;
  closeTab(tabId: string, options?: SessionOperationOptions): Promise<CloseTabOutcome>;
  selectTab(tabId: string, options?: SessionOperationOptions): Promise<ActionOutcome>;
  snapshot(request?: SnapshotRequest): Promise<SnapshotResult>;
  continueSnapshot(request: SnapshotContinueRequest): Promise<SnapshotResult>;
  click(request: RefRequest): Promise<ActionOutcome>;
  type(request: TypeRequest): Promise<ActionOutcome>;
  select(request: SelectRequest): Promise<ActionOutcome>;
  press(request: PressRequest): Promise<ActionOutcome>;
  scroll(request: ScrollRequest): Promise<ActionOutcome>;
  wait(request: WaitRequest): Promise<ActionOutcome>;
  screenshot(request?: ScreenshotRequest): Promise<ScreenshotOutcome>;
  readMainDocument(request?: MainDocumentReadRequest): Promise<MainDocumentReadOutcome>;
  pause(options?: SessionOperationOptions): Promise<void>;
  resume(options?: SessionOperationOptions): Promise<void>;
  close(options?: SessionOperationOptions): Promise<CleanupReport>;
  boundOutput(content: unknown): BoundedOutput;
}

export class NativeSessionError extends Error {
  readonly code: NativeErrorCode;

  constructor(code: NativeErrorCode, message: string) {
    super(message);
    this.name = "NativeSessionError";
    this.code = code;
  }
}

export function sessionErrorCode(error: unknown): NativeErrorCode {
  return error instanceof NativeSessionError ? error.code : "unexpected_error";
}

const KNOWN_ERROR_CODES = new Set<NativeErrorCode>([
  "invalid_configuration",
  "policy_denied",
  "unsupported_capability",
  "unsupported_enforcement",
  "ownership_lost",
  "connection_unavailable",
  "outcome_unknown",
  "timeout",
  "cancelled",
  "stale_ref",
  "main_document_changed",
  "unconfirmed_cleanup",
  "unexpected_error",
]);

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeCode(value: unknown, fallback: NativeErrorCode): NativeErrorCode {
  return typeof value === "string" && KNOWN_ERROR_CODES.has(value as NativeErrorCode)
    ? (value as NativeErrorCode)
    : fallback;
}

function normalizeError(error: unknown): NativeSessionError {
  if (error instanceof NativeSessionError) return error;
  return new NativeSessionError("unexpected_error", "Native session operation failed");
}

function invalidConfiguration(message: string): NativeSessionError {
  return new NativeSessionError("invalid_configuration", message);
}

function delayWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new NativeSessionError("cancelled", "Operation cancelled while pacing"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new NativeSessionError("cancelled", "Operation cancelled while pacing"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const KEY_TOKEN = "(?:[A-Za-z0-9]|Backspace|Tab|Delete|Escape|Enter|Arrow(?:Up|Down|Left|Right)|Home|End|Page(?:Up|Down)|Insert|Space|F(?:[1-9]|1[0-2]))";
const KEY_PATTERN = new RegExp(`^(?:(?:Control|Alt|Shift|Meta)\\+)*${KEY_TOKEN}$`);
const ACTION_CONTENT_PRESS_KEYS = new Set<string>(NATIVE_ACTION_CONTENT_PRESS_KEYS);
const WAIT_STATE_SET = new Set<string>(NATIVE_WAIT_STATES);

function validateOptionalTabId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !OPAQUE_ID_PATTERN.test(value)) {
    throw invalidConfiguration("Invalid tab identifier");
  }
  return value;
}

function validateRequiredTabId(value: unknown): string {
  const tabId = validateOptionalTabId(value);
  if (tabId === undefined) throw invalidConfiguration("Invalid tab identifier");
  return tabId;
}

function validateRefValue(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > NATIVE_ACTION_DEFAULTS.maxRefLength
  ) {
    throw invalidConfiguration("Invalid snapshot reference");
  }
  return value;
}

function validateActionTimeout(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > NATIVE_ACTION_DEFAULTS.maxTimeoutMs
  ) {
    throw invalidConfiguration("Invalid operation timeout");
  }
  return value;
}

function validateTextValue(value: unknown): string {
  if (typeof value !== "string" || value.length > NATIVE_ACTION_DEFAULTS.maxTextChars) {
    throw invalidConfiguration("Invalid text input");
  }
  return value;
}

function validateSelectValues(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > NATIVE_ACTION_DEFAULTS.maxSelectOptions
  ) {
    throw invalidConfiguration("Invalid select options");
  }
  const values: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.length === 0 ||
      item.length > NATIVE_ACTION_DEFAULTS.maxSelectOptionLength ||
      /[\u0000-\u001f\u007f]/.test(item)
    ) {
      throw invalidConfiguration("Invalid select options");
    }
    values.push(item);
  }
  return values;
}

function validateKeyValue(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > NATIVE_ACTION_DEFAULTS.maxKeyLength ||
    !KEY_PATTERN.test(value)
  ) {
    throw invalidConfiguration("Invalid key");
  }
  return value;
}

function validateActionContentPressKey(value: unknown): string {
  if (typeof value !== "string" || !ACTION_CONTENT_PRESS_KEYS.has(value)) {
    throw invalidConfiguration(
      "Action/content press accepts only PageUp, PageDown, Home, End, ArrowUp or ArrowDown",
    );
  }
  return value;
}

function validateScrollDelta(value: unknown): number {
  if (value === undefined) return 0;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    Math.abs(value) > NATIVE_ACTION_DEFAULTS.maxScrollDelta
  ) {
    throw invalidConfiguration("Invalid scroll delta");
  }
  return value;
}

function validateWaitState(value: unknown): NativeWaitState {
  if (value === undefined) return "visible";
  if (typeof value !== "string" || !WAIT_STATE_SET.has(value)) {
    throw invalidConfiguration("Invalid wait condition");
  }
  return value as NativeWaitState;
}

function isSnapshotSource(value: unknown): value is SnapshotPage {
  return (
    isRecord(value) &&
    typeof value.ariaSnapshotJSON === "function" &&
    typeof value.getByRef === "function"
  );
}

interface EngineContext {
  driver: SessionDriver;
  ownership: OwnershipRegistry;
  operationTimeoutMs: number;
  cleanupTimeoutMs: number;
  onAudit?: (record: NativeAuditRecord) => void;
  onSessionClosed(session: NativeSessionImpl): void;
}

interface SerializedResult<T> {
  value: T;
  outputBytes?: number;
  truncated?: boolean;
  auditErrorCode?: NativeErrorCode | null;
  cleanup?: NativeAuditCleanup;
}

function cleanupAudit(report: CleanupReport): NativeAuditCleanup {
  return {
    closed: report.closed,
    alreadyClosed: report.alreadyClosed,
    failed: report.failed,
    lost: report.lost,
    unclosed: report.unclosedTabIds.length,
    unconfirmed: report.unconfirmed,
    cancelled: report.cancelled,
  };
}

class NativeSessionImpl implements NativeSession {
  readonly id = `sess_${randomUUID()}`;
  readonly backend = "native" as const;
  readonly #context: EngineContext;
  readonly #policy: NormalizedNativePolicy;
  readonly #pacing: NativePacingConfig | null;
  #pacingState: NativePacerState = initialPacerState();
  readonly #snapshots: SnapshotManager;
  readonly #freshSnapshotTabs = new Set<string>();
  readonly #snapshotSources = new WeakMap<object, SnapshotPage>();
  readonly #contentFingerprints = new Map<string, string>();
  #tail = Promise.resolve();
  readonly #instruments = new Map<string, Array<() => void>>();
  #state: SessionState = "connecting";
  #activeTabId: string | null = null;
  #fault: DriverFaultKind | null = null;
  #activeController: AbortController | null = null;
  #closeReport: CleanupReport | null = null;

  constructor(context: EngineContext, policy: NormalizedNativePolicy, pacing?: NativePacingConfig) {
    this.#context = context;
    this.#policy = policy;
    this.#pacing = pacing ?? null;
    this.#snapshots = new SnapshotManager({ sessionId: this.id, policy });
  }

  get snapshots(): SnapshotManager {
    return this.#snapshots;
  }

  get state(): SessionState {
    return this.#state;
  }

  get policy(): NormalizedNativePolicy {
    return this.#policy;
  }

  get activeTabId(): string | null {
    const tabs = this.#context.ownership.listTabs(this.id);
    if (this.#activeTabId !== null) {
      const current = tabs.find((tab) => tab.id === this.#activeTabId && tab.state === "open");
      if (current) return current.id;
    }
    return tabs.find((tab) => tab.state === "open")?.id ?? null;
  }

  ownedTabs(): OwnedTabInfo[] {
    return this.#context.ownership.listTabs(this.id);
  }

  async start(): Promise<void> {
    const started = Date.now();
    try {
      const tab = await this.#createAndRegisterFreshTab();
      if (this.#state !== "connecting" && this.#state !== "disconnected") {
        throw new NativeSessionError("connection_unavailable", "Native session changed state during setup");
      }
      if (this.#fault || this.#state === "disconnected") {
        this.#state = "closed";
        await this.#context.ownership.cleanupSession(this.id);
        throw new NativeSessionError("connection_unavailable", "Native connection was lost during setup");
      }
      this.#activeTabId = tab.id;
      this.#state = "active";
      this.#emitAudit({
        operation: "session_open",
        tabId: tab.id,
        durationMs: Math.max(0, Date.now() - started),
        outputBytes: 0,
        truncated: false,
        errorCode: null,
      });
    } catch (error) {
      this.#state = "closed";
      const mapped = normalizeError(error);
      this.#emitAudit({
        operation: "session_open",
        tabId: null,
        durationMs: Math.max(0, Date.now() - started),
        outputBytes: 0,
        truncated: false,
        errorCode: mapped.code,
      });
      throw mapped;
    }
  }

  #emitAudit(input: {
    operation: string;
    tabId: string | null;
    durationMs: number;
    outputBytes: number;
    truncated: boolean;
    errorCode: NativeErrorCode | null;
    cleanup?: NativeAuditCleanup;
  }): void {
    const record: NativeAuditRecord = Object.freeze({
      backend: "native" as const,
      sessionId: this.id,
      operation: input.operation,
      tabId: input.tabId,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      outputBytes: Math.max(0, Math.round(input.outputBytes)),
      truncated: input.truncated,
      errorCode: input.errorCode,
      ...(input.cleanup ? { cleanup: Object.freeze({ ...input.cleanup }) } : {}),
    });
    if (!this.#context.onAudit) return;
    try {
      this.#context.onAudit(record);
    } catch {
      // Audit consumers must not affect session safety.
    }
  }

  #auditTabId(tabId: string | null): string | null {
    if (typeof tabId !== "string" || !OPAQUE_ID_PATTERN.test(tabId)) return null;
    return this.#context.ownership.listTabs(this.id).some((tab) => tab.id === tabId) ? tabId : null;
  }

  #serialize<T>(
    operation: string,
    tabId: string | null,
    signal: AbortSignal | undefined,
    execute: () => Promise<SerializedResult<T>>,
  ): Promise<T> {
    const started = Date.now();
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      let outputBytes = 0;
      let truncated = false;
      let errorCode: NativeErrorCode | null = null;
      let cleanup: NativeAuditCleanup | undefined;
      try {
        await previous;
        if (signal?.aborted) {
          throw new NativeSessionError("cancelled", "Operation cancelled before start");
        }
        if (this.#pacing && PACED_NATIVE_OPERATIONS.has(operation)) {
          await this.#paceAction(this.#pacing, signal);
        }
        const result = await execute();
        outputBytes = result.outputBytes ?? 0;
        truncated = result.truncated ?? false;
        errorCode = result.auditErrorCode ?? null;
        cleanup = result.cleanup;
        return result.value;
      } catch (error) {
        const mapped = normalizeError(error);
        errorCode = mapped.code;
        throw mapped;
      } finally {
        release();
        this.#emitAudit({
          operation,
          tabId: this.#auditTabId(tabId),
          durationMs: Date.now() - started,
          outputBytes,
          truncated,
          errorCode,
          ...(cleanup ? { cleanup } : {}),
        });
      }
    })();
  }

  async #paceAction(config: NativePacingConfig, signal: AbortSignal | undefined): Promise<void> {
    const decision = nextNativePacingDelay(config, this.#pacingState, Date.now());
    if (decision.delayMs > 0) {
      await delayWithSignal(decision.delayMs, signal);
    }
    if (signal?.aborted) {
      throw new NativeSessionError("cancelled", "Operation cancelled while pacing");
    }
    this.#pacingState = Object.freeze({
      lastActionAt: Date.now(),
      actions: this.#pacingState.actions + 1,
    });
  }

  #assertActive(): void {
    if (this.#fault || this.#state === "disconnected") {
      throw new NativeSessionError("connection_unavailable", "Native connection is unavailable");
    }
    if (this.#state !== "active") {
      throw new NativeSessionError("policy_denied", "Native session is not active");
    }
  }

  #requireCapability(capability: string): void {
    const decision = checkCapability(this.#policy, capability);
    if (!decision.allowed) {
      throw new NativeSessionError("policy_denied", decision.message);
    }
  }

  #optionalSnapshotSource(page: NativePageHandle): SnapshotPage | null {
    try {
      const driver = this.#context.driver;
      const source =
        typeof driver.getSnapshotSource === "function"
          ? driver.getSnapshotSource(page)
          : page;
      return isSnapshotSource(source) ? source : null;
    } catch {
      return null;
    }
  }

  #snapshotSourceForHandback(page: NativePageHandle): SnapshotPage | null {
    const driver = this.#context.driver;
    if (typeof driver.getSnapshotSource === "function") {
      let source: unknown;
      try {
        source = driver.getSnapshotSource(page);
      } catch {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      if (source === null) return null;
      if (!isSnapshotSource(source)) {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      return source;
    }
    return isSnapshotSource(page) ? page : null;
  }

  #wrapSnapshotSource(source: SnapshotPage): SnapshotPage {
    const key = source as unknown as object;
    const existing = this.#snapshotSources.get(key);
    if (existing) return existing;
    const wrapped = new Proxy(key, {
      get(target, property) {
        if (property === "ariaSnapshotJSON") {
          return async (options?: SnapshotAriaOptions): Promise<unknown> => {
            const raw = await (target as unknown as SnapshotPage).ariaSnapshotJSON(options);
            if (options?.signal?.aborted) {
              throw new NativeSessionError("cancelled", "Snapshot operation was cancelled");
            }
            return raw;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as SnapshotPage;
    this.#snapshotSources.set(key, wrapped);
    return wrapped;
  }

  #getSnapshotSource(page: NativePageHandle): SnapshotPage {
    const source = this.#optionalSnapshotSource(page);
    if (!source) {
      throw new NativeSessionError("unsupported_enforcement", "Snapshot page source is unavailable");
    }
    return this.#wrapSnapshotSource(source);
  }

  #resolveTarget(tabId?: string): {
    tabId: string;
    info: OwnedTabInfo;
    page: NativePageHandle;
    source: SnapshotPage;
  } {
    const targetId = tabId ?? this.activeTabId;
    if (!targetId) {
      throw new NativeSessionError("ownership_lost", "No active owned tab");
    }
    const verified = this.#context.ownership.verifyForOperation(targetId, this.id);
    if (!verified.ok) throw new NativeSessionError(verified.code, verified.message);
    const source = this.#getSnapshotSource(verified.tab.page);
    return { tabId: targetId, info: verified.tab.info, page: verified.tab.page, source };
  }

  #evaluateTopLevelOrigin(url: unknown): PolicyDecision {
    return evaluateDocumentOrigin(this.#policy, url);
  }

  #invalidateSnapshots(reason: SnapshotInvalidationReason, tabId?: string): void {
    this.#snapshots.invalidate(reason, tabId);
    if (
      tabId === undefined ||
      reason === "tab_switch" ||
      reason === "disconnect" ||
      reason === "handback" ||
      reason === "closed"
    ) {
      this.#contentFingerprints.clear();
    } else {
      this.#contentFingerprints.delete(tabId);
    }
  }

  #inspectActionContentState(
    page: NativePageHandle,
    source: SnapshotPage,
  ): { url: string; frameUrls: string[]; fingerprint: string } {
    let pageUrl: unknown;
    try {
      pageUrl = page.url();
    } catch {
      throw new NativeSessionError("unexpected_error", "Page state could not be verified");
    }
    if (typeof pageUrl !== "string" || pageUrl.length === 0) {
      throw new NativeSessionError("unexpected_error", "Page state could not be verified");
    }
    const maybe = source as unknown as { frames?: unknown };
    if (typeof maybe.frames !== "function") {
      throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
    }
    let frames: unknown;
    try {
      frames = (maybe.frames as () => unknown).call(source);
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
      const isDetached = frame.isDetached;
      if (typeof isDetached !== "function") {
        throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
      }
      let detached: unknown;
      try {
        detached = (isDetached as () => unknown).call(frame);
      } catch {
        throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
      }
      if (typeof detached !== "boolean") {
        throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
      }
      if (detached) continue;
      const parentFrame = frame.parentFrame;
      if (typeof parentFrame !== "function") {
        throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
      }
      let parent: unknown;
      try {
        parent = (parentFrame as () => unknown).call(frame);
      } catch {
        throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
      }
      if (parent === null) continue;
      const urlFn = frame.url;
      if (typeof urlFn !== "function") {
        throw new NativeSessionError("unexpected_error", "Page frames could not be verified");
      }
      let frameUrl: unknown;
      try {
        frameUrl = (urlFn as () => unknown).call(frame);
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

  #assertActionContentState(
    tabId: string,
    page: NativePageHandle,
    source: SnapshotPage,
  ): { fingerprint: string } {
    const verified = this.#context.ownership.verifyForOperation(tabId, this.id);
    if (!verified.ok) throw new NativeSessionError(verified.code, verified.message);
    if (verified.tab.page !== page) {
      throw new NativeSessionError("ownership_lost", "Page identity could not be verified");
    }
    const state = this.#inspectActionContentState(page, source);
    const decision = evaluatePageContentOrigins(this.#policy, {
      url: state.url,
      frameUrls: state.frameUrls,
    });
    if (!decision.allowed) {
      throw new NativeSessionError(decision.code, decision.message);
    }
    return { fingerprint: state.fingerprint };
  }

  #assertFreshSnapshot(tabId: string): void {
    if (this.#freshSnapshotTabs.has(tabId)) {
      throw new NativeSessionError("stale_ref", "Fresh snapshot required after handback");
    }
  }

  #actionContentBefore(
    tabId: string,
    page: NativePageHandle,
    source: SnapshotPage,
    requireSnapshotFingerprint: boolean,
  ): string | null {
    if (this.#policy.enforcementMode !== "action-content") return null;
    let fingerprint: string;
    try {
      fingerprint = this.#assertActionContentState(tabId, page, source).fingerprint;
    } catch (error) {
      this.#invalidateSnapshots("navigation", tabId);
      throw error;
    }
    const stored = this.#contentFingerprints.get(tabId);
    if (
      (requireSnapshotFingerprint && stored === undefined) ||
      (stored !== undefined && stored !== fingerprint)
    ) {
      this.#invalidateSnapshots("navigation", tabId);
      throw new NativeSessionError("stale_ref", "Reference or cursor is stale; request a new snapshot");
    }
    return fingerprint;
  }

  #revalidateActionContentBeforeDispatch(
    tabId: string,
    page: NativePageHandle,
    source: SnapshotPage,
    expectedFingerprint: string,
  ): void {
    let fingerprint: string;
    try {
      fingerprint = this.#assertActionContentState(tabId, page, source).fingerprint;
    } catch (error) {
      this.#invalidateSnapshots("navigation", tabId);
      throw error;
    }
    if (fingerprint !== expectedFingerprint) {
      this.#invalidateSnapshots("navigation", tabId);
      throw new NativeSessionError("stale_ref", "Reference or cursor is stale; request a new snapshot");
    }
  }

  #revalidateActionContentAfterDispatch(
    tabId: string,
    page: NativePageHandle,
    source: SnapshotPage,
    beforeFingerprint: string,
  ): number | null {
    let afterFingerprint: string;
    try {
      afterFingerprint = this.#assertActionContentState(tabId, page, source).fingerprint;
    } catch (error) {
      this.#invalidateSnapshots("navigation", tabId);
      this.#context.ownership.markUncertain(tabId, this.id);
      throw error;
    }
    if (afterFingerprint !== beforeFingerprint) {
      this.#invalidateSnapshots("navigation", tabId);
      const bumped = this.#context.ownership.bumpGeneration(tabId, this.id);
      if (!bumped.ok) {
        this.#context.ownership.markUncertain(tabId, this.id);
        throw new NativeSessionError(bumped.code, bumped.message);
      }
      return bumped.tab.generation;
    }
    return null;
  }

  #revalidateActionContentAfterRead(
    tabId: string,
    page: NativePageHandle,
    source: SnapshotPage,
    beforeFingerprint: string,
  ): void {
    let afterFingerprint: string;
    try {
      afterFingerprint = this.#assertActionContentState(tabId, page, source).fingerprint;
    } catch (error) {
      this.#invalidateSnapshots("navigation", tabId);
      throw error;
    }
    if (afterFingerprint !== beforeFingerprint) {
      this.#invalidateSnapshots("navigation", tabId);
      throw new NativeSessionError("stale_ref", "Reference or cursor is stale; request a new snapshot");
    }
  }

  #validateFramesAfterHandback(source: SnapshotPage): void {
    const maybe = source as unknown as { frames?: unknown };
    if (maybe.frames === undefined) return;
    if (typeof maybe.frames !== "function") {
      throw new NativeSessionError("unexpected_error", "Page state could not be verified");
    }
    let frames: unknown;
    try {
      frames = (maybe.frames as () => unknown).call(source);
    } catch {
      throw new NativeSessionError("unexpected_error", "Page state could not be verified");
    }
    if (!Array.isArray(frames)) {
      throw new NativeSessionError("unexpected_error", "Page state could not be verified");
    }
    for (const frame of frames) {
      if (!isRecord(frame)) {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      const isDetached = frame.isDetached;
      if (typeof isDetached !== "function") {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      let detached: boolean;
      try {
        detached = (isDetached as () => unknown).call(frame) === true;
      } catch {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      if (detached) continue;
      const parentFrame = frame.parentFrame;
      if (typeof parentFrame !== "function") {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      let parent: unknown;
      try {
        parent = (parentFrame as () => unknown).call(frame);
      } catch {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      if (parent === null) continue;
      const url = frame.url;
      if (typeof url !== "function") {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      let frameUrl: unknown;
      try {
        frameUrl = (url as () => unknown).call(frame);
      } catch {
        throw new NativeSessionError("unexpected_error", "Page state could not be verified");
      }
      const decision = evaluateFrame(this.#policy, frameUrl);
      if (!decision.allowed) {
        throw new NativeSessionError("policy_denied", "Frame origin is not permitted by policy after handback");
      }
    }
  }

  #makeGuard(tabId: string): PreRequestGuard {
    return (request: GuardedRequest): PolicyDecision => {
      if (this.#state !== "active") {
        return {
          allowed: false,
          code: this.#fault || this.#state === "disconnected" ? "connection_unavailable" : "policy_denied",
          message: "Native session is not active",
        };
      }
      const verified = this.#context.ownership.verifyForOperation(tabId, this.id);
      if (!verified.ok) {
        return { allowed: false, code: verified.code, message: verified.message };
      }
      if (!isRecord(request) || typeof request.url !== "string") {
        return { allowed: false, code: "policy_denied", message: "Request is not permitted by policy" };
      }
      if (request.kind === "popup-initial") {
        return evaluateRequest(this.#policy, {
          kind: "popup-initial",
          url: request.url,
          openerOwned: true,
        });
      }
      return evaluateRequest(this.#policy, { kind: request.kind, url: request.url });
    };
  }

  #makePopupListener(openerTabId: string): PopupListener {
    return async (popup: PopupEvent): Promise<PopupAdmission> => {
      try {
        return await this.#serialize("popup", openerTabId, undefined, async () => {
          this.#assertActive();
          const opener = this.#context.ownership.verifyForOperation(openerTabId, this.id);
          if (!opener.ok) throw new NativeSessionError(opener.code, opener.message);
          if (!isRecord(popup) || typeof popup.identity !== "string" || typeof popup.initialUrl !== "string") {
            throw new NativeSessionError("invalid_configuration", "Invalid popup event");
          }
          const admitted = this.#context.ownership.admitPopup({
            sessionId: this.id,
            openerTabId,
            page: popup.page,
            identity: popup.identity,
            url: popup.initialUrl,
            policy: this.#policy,
          });
          if (!admitted.ok) throw new NativeSessionError(admitted.code, admitted.message);
          try {
            await this.#installTabInstruments(admitted.tab.id, popup.page);
          } catch (error) {
            const closed = await this.#context.ownership.closeVerifiedTab(admitted.tab.id, this.id);
            if (!closed.ok && closed.code === "outcome_unknown") {
              throw new NativeSessionError("outcome_unknown", "Popup enforcement failed with uncertain cleanup");
            }
            throw error;
          }
          return { value: { admitted: true, tabId: admitted.tab.id } };
        });
      } catch (error) {
        return { admitted: false, code: normalizeError(error).code };
      }
    };
  }

  async #installTabInstruments(tabId: string, page: NativePageHandle): Promise<void> {
    let guard: PageGuardHandle | undefined;
    try {
      if (this.#policy.enforcementMode !== "action-content") {
        const result = await this.#context.driver.installPageGuard(page, this.#makeGuard(tabId));
        if (!result || typeof result !== "object" || typeof result.dispose !== "function") {
          throw new NativeSessionError("unsupported_enforcement", "Page request enforcement is unavailable");
        }
        guard = result;
      }
      const unsubscribe = await this.#context.driver.installPopupListener(page, this.#makePopupListener(tabId));
      if (typeof unsubscribe !== "function") {
        throw new NativeSessionError("unsupported_enforcement", "Popup enforcement is unavailable");
      }
      const disposers: Array<() => void> = [];
      if (guard) {
        const installedGuard = guard;
        disposers.push(() => {
          try {
            installedGuard.dispose();
          } catch {
            // Best-effort disposal of a closed page hook.
          }
        });
      }
      disposers.push(() => {
        try {
          unsubscribe();
        } catch {
          // Best-effort disposal of a closed page listener.
        }
      });
      this.#instruments.set(tabId, disposers);
    } catch (error) {
      try {
        guard?.dispose();
      } catch {
        // Ignore disposal failure; the enforcement error is what matters.
      }
      if (error instanceof NativeSessionError) throw error;
      throw new NativeSessionError("unsupported_enforcement", "Required page enforcement is unavailable");
    }
  }

  #disposeInstruments(tabId: string): void {
    const disposers = this.#instruments.get(tabId);
    if (!disposers) return;
    this.#instruments.delete(tabId);
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // Ignore best-effort hook cleanup.
      }
    }
  }

  async #createAndRegisterFreshTab(): Promise<OwnedTabInfo> {
    let fresh: FreshPage;
    try {
      fresh = await this.#context.driver.createFreshPage();
    } catch {
      throw new NativeSessionError("connection_unavailable", "Native browser could not create a fresh tab");
    }
    if (!isRecord(fresh)) {
      throw new NativeSessionError("connection_unavailable", "Native browser returned an invalid fresh tab");
    }
    const registered = this.#context.ownership.registerFreshTab({
      sessionId: this.id,
      page: fresh.page,
      identity: fresh.identity,
    });
    if (!registered.ok) {
      throw new NativeSessionError(registered.code, registered.message);
    }
    try {
      await this.#installTabInstruments(registered.tab.id, fresh.page as NativePageHandle);
    } catch (error) {
      const closed = await this.#context.ownership.closeVerifiedTab(registered.tab.id, this.id);
      this.#disposeInstruments(registered.tab.id);
      if (!closed.ok && closed.code === "outcome_unknown") {
        throw new NativeSessionError("outcome_unknown", "Page enforcement failed with uncertain cleanup");
      }
      throw error;
    }
    return registered.tab;
  }

  async #dispatchCall<T>(
    sideEffect: boolean,
    tabId: string | null,
    signal: AbortSignal | undefined,
    call: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new NativeSessionError("cancelled", "Operation cancelled before dispatch");
    }
    const controller = new AbortController();
    let timedOut = false;
    let abortReason: unknown = null;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#context.operationTimeoutMs);
    timer.unref?.();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#activeController = controller;
    let dispatched = false;
    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => {
            abortReason = new Error("aborted");
            reject(abortReason);
          },
          { once: true },
        );
      });
      dispatched = true;
      return await Promise.race([Promise.resolve().then(() => call(controller.signal)), abortPromise]);
    } catch (error) {
      if (error instanceof NativeSessionError) {
        if (timedOut && !sideEffect && error.code === "cancelled") {
          throw new NativeSessionError("timeout", "Operation timed out");
        }
        throw error;
      }
      const errorName = error instanceof Error ? error.name : "";
      const actionTimedOut = errorName === "TimeoutError";
      const abortedByUs = error === abortReason || controller.signal.aborted || this.#fault !== null;
      if (abortedByUs || actionTimedOut) {
        if (sideEffect && dispatched && tabId) {
          this.#context.ownership.markUncertain(tabId, this.id);
          throw new NativeSessionError("outcome_unknown", "Operation outcome is uncertain");
        }
        if (timedOut || actionTimedOut) throw new NativeSessionError("timeout", "Operation timed out");
        if (signal?.aborted) throw new NativeSessionError("cancelled", "Operation was cancelled");
        throw new NativeSessionError("connection_unavailable", "Native connection is unavailable");
      }
      throw new NativeSessionError("unexpected_error", "Native operation failed");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (this.#activeController === controller) this.#activeController = null;
    }
  }

  #driverResultError(result: DriverOperationResult): NativeSessionError | null {
    if (!isRecord(result)) {
      return new NativeSessionError("unexpected_error", "Native driver returned an invalid result");
    }
    if (result.status === "ok") return null;
    if (result.status === "blocked") {
      return new NativeSessionError(
        safeCode(result.code, "policy_denied"),
        "Operation denied by policy or ownership",
      );
    }
    if (result.status === "cancelled") {
      return new NativeSessionError("cancelled", "Operation was cancelled");
    }
    if (result.status === "failed") {
      return new NativeSessionError(
        safeCode(result.code, "connection_unavailable"),
        "Native driver operation failed",
      );
    }
    return new NativeSessionError("unexpected_error", "Native driver returned an invalid result");
  }

  async #callDriver(
    sideEffect: boolean,
    tabId: string,
    signal: AbortSignal | undefined,
    call: (signal: AbortSignal) => Promise<DriverOperationResult>,
  ): Promise<void> {
    const result = await this.#dispatchCall(sideEffect, tabId, signal, call);
    const error = this.#driverResultError(result);
    if (error) {
      if (sideEffect && error.code === "outcome_unknown") {
        this.#context.ownership.markUncertain(tabId, this.id);
      }
      throw error;
    }
  }

  #operationSignal(options: SessionOperationOptions | undefined): AbortSignal | undefined {
    return options?.signal;
  }

  navigate(tabId: string, url: string, options?: SessionOperationOptions): Promise<TabOutcome> {
    const signal = this.#operationSignal(options);
    return this.#serialize("navigate", tabId, signal, async () => {
      this.#assertActive();
      this.#requireCapability("navigate");
      const verified = this.#context.ownership.verifyForOperation(tabId, this.id);
      if (!verified.ok) throw new NativeSessionError(verified.code, verified.message);
      const decision = evaluateNavigation(this.#policy, url);
      if (!decision.allowed) throw new NativeSessionError("policy_denied", decision.message);
      const page = verified.tab.page;
      this.#invalidateSnapshots("navigation", tabId);
      await this.#callDriver(true, tabId, signal, (opSignal) =>
        this.#context.driver.navigate(page, decision.normalizedUrl, { signal: opSignal }),
      );
      if (this.#policy.enforcementMode === "action-content") {
        try {
          const source = this.#getSnapshotSource(page);
          this.#assertActionContentState(tabId, page, source);
        } catch (error) {
          this.#invalidateSnapshots("navigation", tabId);
          throw error;
        }
      }
      const bumped = this.#context.ownership.bumpGeneration(tabId, this.id);
      if (!bumped.ok) throw new NativeSessionError(bumped.code, bumped.message);
      return { value: { tabId, generation: bumped.tab.generation } };
    });
  }

  #history(direction: "back" | "forward", tabId: string, options?: SessionOperationOptions): Promise<TabOutcome> {
    const operation = direction === "back" ? "back" : "forward";
    const signal = this.#operationSignal(options);
    return this.#serialize(operation, tabId, signal, async () => {
      this.#assertActive();
      this.#requireCapability("history");
      const verified = this.#context.ownership.verifyForOperation(tabId, this.id);
      if (!verified.ok) throw new NativeSessionError(verified.code, verified.message);
      const page = verified.tab.page;
      const rawDestination = await this.#dispatchCall(false, tabId, signal, () =>
        Promise.resolve()
          .then(() => this.#context.driver.peekHistory(page, direction))
          .catch(() => null),
      );
      if (typeof rawDestination !== "string" || rawDestination.length === 0) {
        throw new NativeSessionError("policy_denied", "History destination could not be validated");
      }
      const decision = evaluateNavigation(this.#policy, rawDestination);
      if (!decision.allowed) throw new NativeSessionError("policy_denied", decision.message);
      this.#invalidateSnapshots("navigation", tabId);
      await this.#callDriver(true, tabId, signal, (opSignal) =>
        direction === "back"
          ? this.#context.driver.goBack(page, { signal: opSignal })
          : this.#context.driver.goForward(page, { signal: opSignal }),
      );
      const bumped = this.#context.ownership.bumpGeneration(tabId, this.id);
      if (!bumped.ok) throw new NativeSessionError(bumped.code, bumped.message);
      return { value: { tabId, generation: bumped.tab.generation } };
    });
  }

  back(tabId: string, options?: SessionOperationOptions): Promise<TabOutcome> {
    return this.#history("back", tabId, options);
  }

  forward(tabId: string, options?: SessionOperationOptions): Promise<TabOutcome> {
    return this.#history("forward", tabId, options);
  }

  openTab(options?: SessionOperationOptions): Promise<OwnedTabInfo> {
    const signal = this.#operationSignal(options);
    return this.#serialize("open_tab", null, signal, async () => {
      this.#assertActive();
      this.#requireCapability("tabs");
      if (signal?.aborted) throw new NativeSessionError("cancelled", "Operation cancelled before start");
      const previous = this.activeTabId;
      const tab = await this.#createAndRegisterFreshTab();
      this.#activeTabId = tab.id;
      if (previous !== tab.id) this.#invalidateSnapshots("tab_switch");
      return { value: tab };
    });
  }

  closeTab(tabId: string, options?: SessionOperationOptions): Promise<CloseTabOutcome> {
    const signal = this.#operationSignal(options);
    return this.#serialize("close_tab", tabId, signal, async () => {
      this.#assertActive();
      this.#requireCapability("close");
      if (signal?.aborted) {
        throw new NativeSessionError("cancelled", "Operation cancelled before dispatch");
      }
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.#context.operationTimeoutMs);
      timer.unref?.();
      const onAbort = (): void => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      let closed: OwnershipResult<CloseTabOutcome>;
      try {
        closed = await this.#context.ownership.closeVerifiedTab(tabId, this.id, {
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
      if (!closed.ok) {
        if (closed.code === "outcome_unknown") {
          this.#invalidateSnapshots("closed", tabId);
          this.#freshSnapshotTabs.delete(tabId);
        }
        if (closed.code === "cancelled") {
          throw new NativeSessionError(timedOut ? "timeout" : "cancelled", "Operation was cancelled");
        }
        throw new NativeSessionError(closed.code, closed.message);
      }
      this.#disposeInstruments(closed.tab.tab.id);
      this.#invalidateSnapshots("closed", closed.tab.tab.id);
      this.#freshSnapshotTabs.delete(closed.tab.tab.id);
      if (this.#activeTabId === closed.tab.tab.id) this.#activeTabId = null;
      return { value: closed.tab };
    });
  }

  selectTab(tabId: string, options?: SessionOperationOptions): Promise<ActionOutcome> {
    const signal = this.#operationSignal(options);
    return this.#serialize("select_tab", tabId, signal, async () => {
      this.#assertActive();
      this.#requireCapability("tabs");
      const id = validateRequiredTabId(tabId);
      const verified = this.#context.ownership.verifyForOperation(id, this.id);
      if (!verified.ok) throw new NativeSessionError(verified.code, verified.message);
      const previous = this.activeTabId;
      this.#activeTabId = id;
      if (previous !== id) this.#invalidateSnapshots("tab_switch");
      return { value: { tabId: id, generation: verified.tab.info.generation } };
    });
  }

  snapshot(request?: SnapshotRequest): Promise<SnapshotResult> {
    const input: unknown = request === undefined ? {} : request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("snapshot", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid snapshot request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("snapshot");
      const tabId = validateOptionalTabId(input.tabId);
      if (
        input.rootRef !== undefined &&
        (typeof input.rootRef !== "string" ||
          input.rootRef.length === 0 ||
          input.rootRef.length > NATIVE_ACTION_DEFAULTS.maxRefLength)
      ) {
        throw invalidConfiguration("Invalid snapshot root reference");
      }
      if (input.interactive !== undefined && typeof input.interactive !== "boolean") {
        throw invalidConfiguration("Invalid interactive filter");
      }
      const target = this.#resolveTarget(tabId);
      let contentBefore: { fingerprint: string } | null = null;
      if (this.#policy.enforcementMode === "action-content") {
        try {
          contentBefore = this.#assertActionContentState(target.tabId, target.page, target.source);
        } catch (error) {
          this.#invalidateSnapshots("navigation", target.tabId);
          throw error;
        }
      }
      const result = await this.#dispatchCall(false, target.tabId, signal, async (opSignal) => {
        const captured = await this.#snapshots.capture({
          tabId: target.tabId,
          generation: target.info.generation,
          source: target.source,
          ...(input.rootRef !== undefined ? { rootRef: input.rootRef as string } : {}),
          ...(input.interactive !== undefined ? { interactive: input.interactive as boolean } : {}),
          ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes as number } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs as number } : {}),
          signal: opSignal,
        });
        if (this.#policy.enforcementMode === "action-content") {
          try {
            const contentAfter = this.#assertActionContentState(target.tabId, target.page, target.source);
            if (!contentBefore || contentAfter.fingerprint !== contentBefore.fingerprint) {
              throw new NativeSessionError("stale_ref", "Reference or cursor is stale; request a new snapshot");
            }
          } catch (error) {
            this.#invalidateSnapshots("navigation", target.tabId);
            throw error;
          }
        }
        return captured;
      });
      if (contentBefore) this.#contentFingerprints.set(target.tabId, contentBefore.fingerprint);
      this.#freshSnapshotTabs.delete(target.tabId);
      return { value: result, outputBytes: result.bytes, truncated: result.truncated };
    });
  }

  continueSnapshot(request: SnapshotContinueRequest): Promise<SnapshotResult> {
    const input: unknown = request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("snapshot_continue", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid snapshot continuation request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("snapshot");
      const tabId = validateOptionalTabId(input.tabId);
      if (
        typeof input.cursor !== "string" ||
        input.cursor.length === 0 ||
        input.cursor.length > 128
      ) {
        throw new NativeSessionError("stale_ref", "Reference or cursor is stale; request a new snapshot");
      }
      const target = this.#resolveTarget(tabId);
      this.#assertFreshSnapshot(target.tabId);
      let contentBefore: { fingerprint: string } | null = null;
      if (this.#policy.enforcementMode === "action-content") {
        try {
          contentBefore = this.#assertActionContentState(target.tabId, target.page, target.source);
        } catch (error) {
          this.#invalidateSnapshots("navigation", target.tabId);
          throw error;
        }
        const expected = this.#contentFingerprints.get(target.tabId);
        if (expected === undefined || expected !== contentBefore.fingerprint) {
          this.#invalidateSnapshots("navigation", target.tabId);
          throw new NativeSessionError("stale_ref", "Reference or cursor is stale; request a new snapshot");
        }
      }
      const result = await this.#dispatchCall(false, target.tabId, signal, async (opSignal) => {
        const continued = await this.#snapshots.continue({
          tabId: target.tabId,
          generation: target.info.generation,
          cursor: input.cursor as string,
          signal: opSignal,
        });
        if (this.#policy.enforcementMode === "action-content") {
          try {
            const contentAfter = this.#assertActionContentState(target.tabId, target.page, target.source);
            if (!contentBefore || contentAfter.fingerprint !== contentBefore.fingerprint) {
              throw new NativeSessionError("stale_ref", "Reference or cursor is stale; request a new snapshot");
            }
          } catch (error) {
            this.#invalidateSnapshots("navigation", target.tabId);
            throw error;
          }
        }
        return continued;
      });
      return { value: result, outputBytes: result.bytes, truncated: result.truncated };
    });
  }

  click(request: RefRequest): Promise<ActionOutcome> {
    const input: unknown = request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("click", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid click request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("click");
      const tabId = validateOptionalTabId(input.tabId);
      const ref = validateRefValue(input.ref);
      const timeoutMs = validateActionTimeout(
        input.timeoutMs,
        NATIVE_ACTION_DEFAULTS.actionTimeoutMs,
      );
      const target = this.#resolveTarget(tabId);
      this.#assertFreshSnapshot(target.tabId);
      const expectedFingerprint = this.#actionContentBefore(
        target.tabId,
        target.page,
        target.source,
        true,
      );
      let generation = target.info.generation;
      await this.#dispatchCall(true, target.tabId, signal, async (opSignal) => {
        const resolved = await this.#snapshots.resolveRef({
          tabId: target.tabId,
          generation: target.info.generation,
          ref,
          source: target.source,
          signal: opSignal,
        });
        const locator = resolved.locator as unknown as {
          click?: (options: { timeout: number; signal: AbortSignal }) => Promise<void>;
        };
        if (typeof locator.click !== "function") {
          throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
        }
        if (expectedFingerprint !== null) {
          this.#revalidateActionContentBeforeDispatch(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
        }
        this.#invalidateSnapshots("mutation", target.tabId);
        await locator.click({ timeout: timeoutMs, signal: opSignal });
        if (expectedFingerprint !== null) {
          const nextGeneration = this.#revalidateActionContentAfterDispatch(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
          if (nextGeneration !== null) generation = nextGeneration;
        }
      });
      return { value: { tabId: target.tabId, generation } };
    });
  }

  type(request: TypeRequest): Promise<ActionOutcome> {
    const input: unknown = request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("type", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid type request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("type");
      const tabId = validateOptionalTabId(input.tabId);
      const ref = validateRefValue(input.ref);
      const text = validateTextValue(input.text);
      const timeoutMs = validateActionTimeout(
        input.timeoutMs,
        NATIVE_ACTION_DEFAULTS.actionTimeoutMs,
      );
      const target = this.#resolveTarget(tabId);
      this.#assertFreshSnapshot(target.tabId);
      const expectedFingerprint = this.#actionContentBefore(
        target.tabId,
        target.page,
        target.source,
        true,
      );
      let generation = target.info.generation;
      await this.#dispatchCall(true, target.tabId, signal, async (opSignal) => {
        const resolved = await this.#snapshots.resolveRef({
          tabId: target.tabId,
          generation: target.info.generation,
          ref,
          source: target.source,
          signal: opSignal,
        });
        const locator = resolved.locator as unknown as {
          fill?: (
            value: string,
            options: { timeout: number; signal: AbortSignal },
          ) => Promise<void>;
        };
        if (typeof locator.fill !== "function") {
          throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
        }
        if (expectedFingerprint !== null) {
          this.#revalidateActionContentBeforeDispatch(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
        }
        this.#invalidateSnapshots("mutation", target.tabId);
        await locator.fill(text, { timeout: timeoutMs, signal: opSignal });
        if (expectedFingerprint !== null) {
          const nextGeneration = this.#revalidateActionContentAfterDispatch(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
          if (nextGeneration !== null) generation = nextGeneration;
        }
      });
      return { value: { tabId: target.tabId, generation } };
    });
  }

  select(request: SelectRequest): Promise<ActionOutcome> {
    const input: unknown = request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("select", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid select request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("select");
      const tabId = validateOptionalTabId(input.tabId);
      const ref = validateRefValue(input.ref);
      const values = validateSelectValues(input.values);
      const timeoutMs = validateActionTimeout(
        input.timeoutMs,
        NATIVE_ACTION_DEFAULTS.actionTimeoutMs,
      );
      const target = this.#resolveTarget(tabId);
      this.#assertFreshSnapshot(target.tabId);
      const expectedFingerprint = this.#actionContentBefore(
        target.tabId,
        target.page,
        target.source,
        true,
      );
      let generation = target.info.generation;
      await this.#dispatchCall(true, target.tabId, signal, async (opSignal) => {
        const resolved = await this.#snapshots.resolveRef({
          tabId: target.tabId,
          generation: target.info.generation,
          ref,
          source: target.source,
          signal: opSignal,
        });
        const locator = resolved.locator as unknown as {
          selectOption?: (
            values: string[],
            options: { timeout: number; signal: AbortSignal },
          ) => Promise<unknown>;
        };
        if (typeof locator.selectOption !== "function") {
          throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
        }
        if (expectedFingerprint !== null) {
          this.#revalidateActionContentBeforeDispatch(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
        }
        this.#invalidateSnapshots("mutation", target.tabId);
        await locator.selectOption(values, { timeout: timeoutMs, signal: opSignal });
        if (expectedFingerprint !== null) {
          const nextGeneration = this.#revalidateActionContentAfterDispatch(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
          if (nextGeneration !== null) generation = nextGeneration;
        }
      });
      return { value: { tabId: target.tabId, generation } };
    });
  }

  press(request: PressRequest): Promise<ActionOutcome> {
    const input: unknown = request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("press", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid press request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("press");
      const actionContent = this.#policy.enforcementMode === "action-content";
      const tabId = validateOptionalTabId(input.tabId);
      const ref = input.ref === undefined ? undefined : validateRefValue(input.ref);
      const key = actionContent
        ? validateActionContentPressKey(input.key)
        : validateKeyValue(input.key);
      const timeoutMs = validateActionTimeout(
        input.timeoutMs,
        NATIVE_ACTION_DEFAULTS.actionTimeoutMs,
      );
      const target = this.#resolveTarget(tabId);
      this.#assertFreshSnapshot(target.tabId);
      const expectedFingerprint = actionContent
        ? this.#actionContentBefore(target.tabId, target.page, target.source, true)
        : null;
      let generation = target.info.generation;
      await this.#dispatchCall(true, target.tabId, signal, async (opSignal) => {
        if (ref !== undefined) {
          const resolved = await this.#snapshots.resolveRef({
            tabId: target.tabId,
            generation: target.info.generation,
            ref,
            source: target.source,
            signal: opSignal,
          });
          const locator = resolved.locator as unknown as {
            press?: (
              key: string,
              options: { timeout: number; signal: AbortSignal },
            ) => Promise<void>;
          };
          if (typeof locator.press !== "function") {
            throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
          }
          if (expectedFingerprint !== null) {
            this.#revalidateActionContentBeforeDispatch(
              target.tabId,
              target.page,
              target.source,
              expectedFingerprint,
            );
          }
          this.#invalidateSnapshots("mutation", target.tabId);
          await locator.press(key, { timeout: timeoutMs, signal: opSignal });
        } else {
          if (expectedFingerprint !== null) {
            this.#revalidateActionContentBeforeDispatch(
              target.tabId,
              target.page,
              target.source,
              expectedFingerprint,
            );
          }
          const page = target.source as unknown as {
            keyboard?: { press?: (key: string) => Promise<void> };
          };
          if (!page.keyboard || typeof page.keyboard.press !== "function") {
            throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
          }
          this.#invalidateSnapshots("mutation", target.tabId);
          await page.keyboard.press(key);
        }
        if (expectedFingerprint !== null) {
          const nextGeneration = this.#revalidateActionContentAfterDispatch(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
          if (nextGeneration !== null) generation = nextGeneration;
        }
      });
      return { value: { tabId: target.tabId, generation } };
    });
  }

  scroll(request: ScrollRequest): Promise<ActionOutcome> {
    const input: unknown = request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("scroll", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid scroll request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("scroll");
      const tabId = validateOptionalTabId(input.tabId);
      const actionContent = this.#policy.enforcementMode === "action-content";
      const ref = actionContent ? validateRefValue(input.ref) : undefined;
      const deltaX = validateScrollDelta(input.deltaX);
      const deltaY = validateScrollDelta(input.deltaY);
      const timeoutMs = validateActionTimeout(
        input.timeoutMs,
        NATIVE_ACTION_DEFAULTS.actionTimeoutMs,
      );
      if (actionContent) {
        if (deltaX !== 0 || deltaY !== 0) {
          throw invalidConfiguration("Invalid scroll delta");
        }
      } else if (deltaX === 0 && deltaY === 0) {
        throw invalidConfiguration("Invalid scroll delta");
      }
      const target = this.#resolveTarget(tabId);
      this.#assertFreshSnapshot(target.tabId);
      if (actionContent) {
        const expectedFingerprint = this.#actionContentBefore(
          target.tabId,
          target.page,
          target.source,
          true,
        );
        let generation = target.info.generation;
        await this.#dispatchCall(true, target.tabId, signal, async (opSignal) => {
          const resolved = await this.#snapshots.resolveRef({
            tabId: target.tabId,
            generation: target.info.generation,
            ref: ref as string,
            source: target.source,
            signal: opSignal,
          });
          const locator = resolved.locator as unknown as {
            scrollIntoViewIfNeeded?: (options: {
              timeout: number;
              signal: AbortSignal;
            }) => Promise<void>;
          };
          if (typeof locator.scrollIntoViewIfNeeded !== "function") {
            throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
          }
          if (expectedFingerprint !== null) {
            this.#revalidateActionContentBeforeDispatch(
              target.tabId,
              target.page,
              target.source,
              expectedFingerprint,
            );
          }
          this.#invalidateSnapshots("mutation", target.tabId);
          await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs, signal: opSignal });
          if (expectedFingerprint !== null) {
            const nextGeneration = this.#revalidateActionContentAfterDispatch(
              target.tabId,
              target.page,
              target.source,
              expectedFingerprint,
            );
            if (nextGeneration !== null) generation = nextGeneration;
          }
        });
        return { value: { tabId: target.tabId, generation } };
      }
      await this.#dispatchCall(true, target.tabId, signal, async () => {
        const page = target.source as unknown as {
          mouse?: { wheel?: (deltaX: number, deltaY: number) => Promise<void> };
        };
        if (!page.mouse || typeof page.mouse.wheel !== "function") {
          throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
        }
        this.#invalidateSnapshots("mutation", target.tabId);
        await page.mouse.wheel(deltaX, deltaY);
      });
      return { value: { tabId: target.tabId, generation: target.info.generation } };
    });
  }

  wait(request: WaitRequest): Promise<ActionOutcome> {
    const input: unknown = request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("wait", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid wait request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("wait");
      const tabId = validateOptionalTabId(input.tabId);
      const ref = validateRefValue(input.ref);
      const state = validateWaitState(input.state);
      const timeoutMs = validateActionTimeout(
        input.timeoutMs,
        NATIVE_ACTION_DEFAULTS.waitTimeoutMs,
      );
      const target = this.#resolveTarget(tabId);
      this.#assertFreshSnapshot(target.tabId);
      const expectedFingerprint = this.#actionContentBefore(
        target.tabId,
        target.page,
        target.source,
        true,
      );
      await this.#dispatchCall(false, target.tabId, signal, async (opSignal) => {
        const resolved = await this.#snapshots.resolveRef({
          tabId: target.tabId,
          generation: target.info.generation,
          ref,
          source: target.source,
          signal: opSignal,
        });
        const locator = resolved.locator as unknown as {
          waitFor?: (options: {
            state: NativeWaitState;
            timeout: number;
            signal: AbortSignal;
          }) => Promise<void>;
        };
        if (typeof locator.waitFor !== "function") {
          throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
        }
        if (expectedFingerprint !== null) {
          this.#revalidateActionContentBeforeDispatch(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
        }
        try {
          await locator.waitFor({ state, timeout: timeoutMs, signal: opSignal });
        } catch (error) {
          if (expectedFingerprint !== null) {
            this.#revalidateActionContentAfterRead(
              target.tabId,
              target.page,
              target.source,
              expectedFingerprint,
            );
          }
          throw error;
        }
        if (expectedFingerprint !== null) {
          this.#revalidateActionContentAfterRead(
            target.tabId,
            target.page,
            target.source,
            expectedFingerprint,
          );
        }
      });
      return { value: { tabId: target.tabId, generation: target.info.generation } };
    });
  }

  screenshot(request?: ScreenshotRequest): Promise<ScreenshotOutcome> {
    const input: unknown = request === undefined ? {} : request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("screenshot", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid screenshot request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("screenshot");
      const tabId = validateOptionalTabId(input.tabId);
      const ref = input.ref === undefined ? undefined : validateRefValue(input.ref);
      const timeoutMs = validateActionTimeout(
        input.timeoutMs,
        NATIVE_ACTION_DEFAULTS.actionTimeoutMs,
      );
      if (input.fullPage !== undefined && typeof input.fullPage !== "boolean") {
        throw invalidConfiguration("Invalid screenshot scope");
      }
      const fullPage = input.fullPage as boolean | undefined;
      const target = this.#resolveTarget(tabId);
      this.#assertFreshSnapshot(target.tabId);
      const beforeFingerprint = this.#actionContentBefore(
        target.tabId,
        target.page,
        target.source,
        ref !== undefined,
      );
      const outcome = await this.#dispatchCall(false, target.tabId, signal, async (opSignal) => {
        let buffer: unknown;
        let resolvedRef: string | undefined;
        if (ref !== undefined) {
          const resolved = await this.#snapshots.resolveRef({
            tabId: target.tabId,
            generation: target.info.generation,
            ref,
            source: target.source,
            signal: opSignal,
          });
          const locator = resolved.locator as unknown as {
            screenshot?: (options: {
              type: "png";
              timeout: number;
              signal: AbortSignal;
            }) => Promise<unknown>;
          };
          if (typeof locator.screenshot !== "function") {
            throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
          }
          if (beforeFingerprint !== null) {
            this.#revalidateActionContentBeforeDispatch(
              target.tabId,
              target.page,
              target.source,
              beforeFingerprint,
            );
          }
          buffer = await locator.screenshot({ type: "png", timeout: timeoutMs, signal: opSignal });
          resolvedRef = ref;
        } else {
          const page = target.source as unknown as {
            screenshot?: (options: {
              type: "png";
              timeout: number;
              signal: AbortSignal;
              fullPage?: boolean;
            }) => Promise<unknown>;
          };
          if (typeof page.screenshot !== "function") {
            throw new NativeSessionError("unsupported_enforcement", "Required page action is unavailable");
          }
          if (beforeFingerprint !== null) {
            this.#revalidateActionContentBeforeDispatch(
              target.tabId,
              target.page,
              target.source,
              beforeFingerprint,
            );
          }
          buffer = await page.screenshot({
            type: "png",
            timeout: timeoutMs,
            signal: opSignal,
            ...(fullPage === undefined ? {} : { fullPage }),
          });
        }
        if (beforeFingerprint !== null) {
          this.#revalidateActionContentAfterRead(
            target.tabId,
            target.page,
            target.source,
            beforeFingerprint,
          );
        }
        if (!(buffer instanceof Uint8Array) || buffer.byteLength === 0) {
          throw new NativeSessionError("unexpected_error", "Screenshot could not be captured");
        }
        const bytes = buffer.byteLength;
        if (bytes > this.#policy.maxOutputBytes) {
          throw new NativeSessionError("policy_denied", "Image exceeds output budget");
        }
        const base64 = Buffer.from(buffer).toString("base64");
        const encodedBytes = Buffer.byteLength(base64, "utf8");
        if (encodedBytes > this.#policy.maxOutputBytes) {
          throw new NativeSessionError("policy_denied", "Image exceeds output budget");
        }
        return {
          tabId: target.tabId,
          generation: target.info.generation,
          mimeType: "image/png" as const,
          bytes,
          base64,
          ...(resolvedRef === undefined ? {} : { ref: resolvedRef }),
        };
      });
      return {
        value: outcome,
        outputBytes: Buffer.byteLength(outcome.base64, "utf8"),
        truncated: false,
      };
    });
  }

  readMainDocument(request?: MainDocumentReadRequest): Promise<MainDocumentReadOutcome> {
    const input: unknown = request === undefined ? {} : request;
    const signal = isRecord(input) && input.signal instanceof AbortSignal ? input.signal : undefined;
    const auditTab =
      isRecord(input) && typeof input.tabId === "string" ? input.tabId : this.activeTabId;
    return this.#serialize("read_main_document", auditTab, signal, async () => {
      if (!isRecord(input)) throw invalidConfiguration("Invalid main document read request");
      if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) {
        throw invalidConfiguration("Invalid abort signal");
      }
      this.#assertActive();
      this.#requireCapability("read_main_document");
      if (!this.#policy.mainDocumentOnly) {
        throw new NativeSessionError("policy_denied", "Main-document-only read mode is not enabled");
      }
      const tabId = validateOptionalTabId(input.tabId);
      if (input.url !== undefined && typeof input.url !== "string") {
        throw invalidConfiguration("Invalid main document URL");
      }
      const requestedUrl = input.url as string | undefined;
      if (requestedUrl !== undefined) {
        const targetDecision = evaluateMainDocumentUrl(this.#policy, requestedUrl);
        if (!targetDecision.allowed) {
          throw new NativeSessionError("policy_denied", "Main document URL is not approved by policy");
        }
      }
      const targetId = tabId ?? this.activeTabId;
      if (!targetId) throw new NativeSessionError("ownership_lost", "No active owned tab");
      const verified = this.#context.ownership.verifyForOperation(targetId, this.id);
      if (!verified.ok) throw new NativeSessionError(verified.code, verified.message);
      const targetPage = verified.tab.page;
      if (requestedUrl === undefined) {
        let currentUrl: unknown;
        try {
          currentUrl = targetPage.url();
        } catch {
          throw new NativeSessionError("ownership_lost", "Main document identity could not be verified");
        }
        const currentDecision = evaluateMainDocumentUrl(this.#policy, currentUrl);
        if (!currentDecision.allowed) {
          throw new NativeSessionError("policy_denied", "Main document URL is not approved by policy");
        }
      }
      const driver = this.#context.driver;
      if (
        typeof driver.readMainDocument !== "function" ||
        typeof driver.verifyMainDocument !== "function"
      ) {
        throw new NativeSessionError(
          "unsupported_enforcement",
          "Main-document read driver support is unavailable",
        );
      }
      if (requestedUrl !== undefined) {
        const preDispatch = await this.#dispatchCall(false, targetId, signal, () =>
          Promise.resolve(driver.verifyMainDocument!(targetPage, { allowBlank: true })),
        );
        const preDispatchError = this.#driverResultError(preDispatch);
        if (preDispatchError) throw preDispatchError;
      }
      this.#invalidateSnapshots("navigation", targetId);
      let rawResult: DriverMainDocumentResult;
      try {
        rawResult = await this.#dispatchCall(
          requestedUrl !== undefined,
          targetId,
          signal,
          (opSignal) =>
            driver.readMainDocument!(targetPage, {
              ...(requestedUrl === undefined ? {} : { url: requestedUrl }),
              signal: opSignal,
            }),
        );
      } catch (error) {
        this.#invalidateSnapshots("navigation", targetId);
        throw error;
      }
      const resultError = this.#driverResultError(rawResult as unknown as DriverOperationResult);
      if (resultError) {
        if (requestedUrl !== undefined && resultError.code === "outcome_unknown") {
          this.#context.ownership.markUncertain(targetId, this.id);
        }
        throw resultError;
      }
      const raw: unknown = rawResult;
      if (!isRecord(raw) || raw.status !== "ok") {
        throw new NativeSessionError("unexpected_error", "Native driver returned an invalid result");
      }
      if (
        typeof raw.url !== "string" ||
        typeof raw.text !== "string" ||
        typeof raw.truncated !== "boolean" ||
        typeof raw.navigated !== "boolean" ||
        !Array.isArray(raw.links)
      ) {
        throw new NativeSessionError("unexpected_error", "Native driver returned an invalid result");
      }
      const resultUrl = raw.url;
      const resultText = raw.text;
      const resultTruncated = raw.truncated;
      const resultNavigated = raw.navigated;
      const resultLinks = raw.links;
      const resultDecision = evaluateMainDocumentUrl(this.#policy, resultUrl);
      if (!resultDecision.allowed) {
        throw new NativeSessionError("policy_denied", "Main document URL is not approved by policy");
      }
      const safeLinks: MainDocumentLink[] = [];
      const seenUrls = new Set<string>();
      for (const link of resultLinks) {
        if (!isRecord(link) || typeof link.url !== "string") {
          throw new NativeSessionError("unexpected_error", "Native driver returned an invalid result");
        }
        const canonical = canonicalizeMainDocumentLink(link.url, resultUrl, this.#policy);
        if (!canonical || seenUrls.has(canonical)) continue;
        const rawText = typeof link.text === "string" ? link.text : canonical;
        const normalized = rawText.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
        if (normalized.length === 0) continue;
        seenUrls.add(canonical);
        safeLinks.push({
          text: normalized.slice(0, 200),
          url: canonical,
        });
      }
      const verifiedAfter = this.#context.ownership.verifyForOperation(targetId, this.id);
      if (!verifiedAfter.ok) {
        throw new NativeSessionError(verifiedAfter.code, verifiedAfter.message);
      }
      if (verifiedAfter.tab.page !== targetPage) {
        throw new NativeSessionError("ownership_lost", "Page identity could not be verified");
      }
      let currentUrl: unknown;
      try {
        currentUrl = targetPage.url();
      } catch {
        throw new NativeSessionError("ownership_lost", "Main document identity could not be verified");
      }
      if (currentUrl !== resultUrl) {
        throw new NativeSessionError(
          "main_document_changed",
          "Main document changed while it was being read",
        );
      }
      let bounded;
      try {
        bounded = boundMainDocumentExtraction(this.#policy, {
          url: resultUrl,
          text: resultText,
          links: safeLinks,
          truncated: resultTruncated,
        });
      } catch (error) {
        if (error instanceof MainDocumentReadError) {
          throw new NativeSessionError(error.code, "Main document content could not be bounded safely");
        }
        throw new NativeSessionError("unexpected_error", "Main document content could not be bounded safely");
      }
      let generation = verifiedAfter.tab.info.generation;
      if (resultNavigated) {
        const bumped = this.#context.ownership.bumpGeneration(targetId, this.id);
        if (!bumped.ok) throw new NativeSessionError(bumped.code, bumped.message);
        generation = bumped.tab.generation;
      }
      this.#invalidateSnapshots("navigation", targetId);
      return {
        value: {
          tabId: targetId,
          generation,
          source: bounded.source,
          text: bounded.text,
          links: bounded.links,
          truncated: bounded.truncated,
          bytes: bounded.bytes,
        },
        outputBytes: bounded.bytes,
        truncated: bounded.truncated,
      };
    });
  }

  pause(options?: SessionOperationOptions): Promise<void> {
    const signal = this.#operationSignal(options);
    return this.#serialize("pause", null, signal, async () => {
      if (this.#fault || this.#state === "disconnected") {
        throw new NativeSessionError("connection_unavailable", "Native connection is unavailable");
      }
      if (this.#state === "closed") {
        throw new NativeSessionError("policy_denied", "Native session is closed");
      }
      if (this.#state === "active") this.#state = "paused";
      return { value: undefined };
    });
  }

  resume(options?: SessionOperationOptions): Promise<void> {
    const signal = this.#operationSignal(options);
    return this.#serialize("resume", null, signal, async () => {
      if (this.#fault || this.#state === "disconnected") {
        throw new NativeSessionError("connection_unavailable", "Native connection is unavailable");
      }
      if (this.#state === "closed") {
        throw new NativeSessionError("policy_denied", "Native session is closed");
      }
      if (this.#state === "paused") {
        const tabs = this.#context.ownership.listTabs(this.id).filter((tab) => tab.state === "open");
        for (const tab of tabs) {
          const verified = this.#context.ownership.verifyForOperation(tab.id, this.id);
          if (!verified.ok) throw new NativeSessionError(verified.code, verified.message);
          let currentUrl: unknown;
          try {
            currentUrl = verified.tab.page.url();
          } catch {
            throw new NativeSessionError("unexpected_error", "Page state could not be verified");
          }
          if (this.#policy.mainDocumentOnly) {
            const mainDecision = evaluateMainDocumentUrl(this.#policy, currentUrl);
            if (!mainDecision.allowed) {
              throw new NativeSessionError(
                "policy_denied",
                "Main document URL is not approved by policy after handback",
              );
            }
            const driver = this.#context.driver;
            if (typeof driver.verifyMainDocument !== "function") {
              throw new NativeSessionError(
                "unsupported_enforcement",
                "Main-document read driver support is unavailable",
              );
            }
            let verifiedResult: DriverOperationResult;
            try {
              verifiedResult = await Promise.resolve(driver.verifyMainDocument(verified.tab.page));
            } catch {
              throw new NativeSessionError("unexpected_error", "Page state could not be verified");
            }
            const verifyError = this.#driverResultError(verifiedResult);
            if (verifyError) throw verifyError;
            continue;
          }
          const decision = this.#evaluateTopLevelOrigin(currentUrl);
          if (!decision.allowed) {
            throw new NativeSessionError("policy_denied", "Page origin is not permitted by policy after handback");
          }
          const source = this.#snapshotSourceForHandback(verified.tab.page);
          if (this.#policy.enforcementMode === "action-content") {
            if (!source) {
              throw new NativeSessionError("unexpected_error", "Page state could not be verified");
            }
            this.#assertActionContentState(tab.id, verified.tab.page, source);
          } else if (source) {
            this.#validateFramesAfterHandback(source);
          }
        }
        this.#invalidateSnapshots("handback");
        this.#freshSnapshotTabs.clear();
        for (const tab of this.#context.ownership.listTabs(this.id)) {
          if (tab.state === "open") this.#freshSnapshotTabs.add(tab.id);
        }
        this.#state = "active";
      }
      return { value: undefined };
    });
  }

  async #cleanup(signal: AbortSignal | undefined): Promise<CleanupReport> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.#context.cleanupTimeoutMs);
    timer.unref?.();
    try {
      return await this.#context.ownership.cleanupSession(this.id, { signal: controller.signal });
    } catch {
      const tabs = this.#context.ownership.listTabs(this.id).filter((tab) => tab.state !== "closed");
      const unclosedTabIds = tabs.map((tab) => tab.id);
      return Object.freeze({
        sessionId: this.id,
        closed: 0,
        alreadyClosed: 0,
        failed: tabs.length,
        lost: 0,
        unclosedTabIds: Object.freeze(unclosedTabIds),
        unconfirmed: unclosedTabIds.length > 0,
        cancelled: controller.signal.aborted,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  close(options?: SessionOperationOptions): Promise<CleanupReport> {
    const signal = this.#operationSignal(options);
    return this.#serialize("close", null, signal, async () => {
      if (this.#state === "paused") {
        throw new NativeSessionError("policy_denied", "Native session is paused for takeover");
      }
      if (this.#state === "closed" && this.#closeReport) {
        return {
          value: this.#closeReport,
          auditErrorCode: this.#closeReport.unconfirmed ? "unconfirmed_cleanup" : null,
          cleanup: cleanupAudit(this.#closeReport),
        };
      }
      this.#invalidateSnapshots("closed");
      this.#freshSnapshotTabs.clear();
      const report = await this.#cleanup(signal);
      this.#state = "closed";
      this.#activeTabId = null;
      this.#closeReport = report;
      for (const tab of this.#context.ownership.listTabs(this.id)) {
        if (tab.state === "closed") this.#disposeInstruments(tab.id);
      }
      this.#context.onSessionClosed(this);
      return {
        value: report,
        auditErrorCode: report.unconfirmed ? "unconfirmed_cleanup" : null,
        cleanup: cleanupAudit(report),
      };
    });
  }

  boundOutput(content: unknown): BoundedOutput {
    return boundOutput(this.#policy, content);
  }

  /** Called synchronously by the engine on a driver fault. Leaves pages untouched. */
  handleFault(fault: DriverFaultKind): void {
    if (this.#state === "closed" || this.#state === "disconnected") return;
    this.#fault = fault;
    this.#activeController?.abort();
    const lostTabs = this.#context.ownership.markLostBySession(this.id);
    this.#invalidateSnapshots("disconnect");
    this.#freshSnapshotTabs.clear();
    this.#state = "disconnected";
    this.#activeTabId = null;
    this.#emitAudit({
      operation: "connection_lost",
      tabId: null,
      durationMs: 0,
      outputBytes: 0,
      truncated: false,
      errorCode: "connection_unavailable",
      cleanup: {
        closed: 0,
        alreadyClosed: 0,
        failed: 0,
        lost: lostTabs.length,
        unclosed: lostTabs.length,
        unconfirmed: lostTabs.length > 0,
        cancelled: false,
      },
    });
  }
}

const DRIVER_METHODS = [
  "createFreshPage",
  "verifyPage",
  "installPageGuard",
  "installPopupListener",
  "navigate",
  "goBack",
  "goForward",
  "peekHistory",
  "onFault",
] as const;

export class NativeSessionEngine {
  readonly #driver: SessionDriver;
  readonly #ownership: OwnershipRegistry;
  readonly #operationTimeoutMs: number;
  readonly #cleanupTimeoutMs: number;
  readonly #onAudit?: (record: NativeAuditRecord) => void;
  readonly #sessions = new Set<NativeSessionImpl>();
  readonly #faultUnsubscribe: () => void;
  readonly #context: EngineContext;

  constructor(options: NativeSessionEngineOptions) {
    if (!isRecord(options) || !isRecord(options.driver)) {
      throw new NativeSessionError("invalid_configuration", "Invalid native session engine options");
    }
    const driver = options.driver as unknown as SessionDriver;
    for (const method of DRIVER_METHODS) {
      if (typeof (driver as unknown as Record<string, unknown>)[method] !== "function") {
        throw new NativeSessionError("invalid_configuration", "Native session driver is incomplete");
      }
    }
    if (options.onAudit !== undefined && typeof options.onAudit !== "function") {
      throw new NativeSessionError("invalid_configuration", "Invalid audit callback");
    }
    const operationTimeoutMs = options.operationTimeoutMs ?? NATIVE_SESSION_DEFAULTS.operationTimeoutMs;
    if (
      typeof operationTimeoutMs !== "number" ||
      !Number.isInteger(operationTimeoutMs) ||
      operationTimeoutMs < 10 ||
      operationTimeoutMs > 120_000
    ) {
      throw new NativeSessionError("invalid_configuration", "Invalid operationTimeoutMs");
    }
    const cleanupTimeoutMs = options.cleanupTimeoutMs ?? NATIVE_SESSION_DEFAULTS.cleanupTimeoutMs;
    if (
      typeof cleanupTimeoutMs !== "number" ||
      !Number.isInteger(cleanupTimeoutMs) ||
      cleanupTimeoutMs < 10 ||
      cleanupTimeoutMs > 60_000
    ) {
      throw new NativeSessionError("invalid_configuration", "Invalid cleanupTimeoutMs");
    }
    this.#driver = driver;
    this.#operationTimeoutMs = operationTimeoutMs;
    this.#cleanupTimeoutMs = cleanupTimeoutMs;
    this.#onAudit = options.onAudit;
    this.#ownership = new OwnershipRegistry({
      verifyPage: (page, identity) => {
        try {
          return driver.verifyPage(page, identity) === true;
        } catch {
          return false;
        }
      },
    });
    this.#context = {
      driver,
      ownership: this.#ownership,
      operationTimeoutMs: this.#operationTimeoutMs,
      cleanupTimeoutMs: this.#cleanupTimeoutMs,
      onAudit: this.#onAudit,
      onSessionClosed: (session) => {
        this.#sessions.delete(session);
      },
    };
    let unsubscribe: unknown;
    try {
      unsubscribe = driver.onFault((fault) => {
        const normalized: DriverFaultKind =
          fault === "tunnel_lost" || fault === "browser_crashed" || fault === "connection_closed"
            ? fault
            : "connection_closed";
        for (const session of this.#sessions) session.handleFault(normalized);
      });
    } catch {
      throw new NativeSessionError("invalid_configuration", "Native driver fault listener is unavailable");
    }
    if (typeof unsubscribe !== "function") {
      throw new NativeSessionError("invalid_configuration", "Native driver did not return a fault unsubscriber");
    }
    this.#faultUnsubscribe = unsubscribe as () => void;
  }

  /** Create one unregistered, fail-closed session with a fresh owned tab. */
  async createSession(options: CreateSessionOptions): Promise<NativeSession> {
    if (!isRecord(options)) {
      throw new NativeSessionError("invalid_configuration", "Invalid session options");
    }
    const parsed: PolicyParseResult = normalizeNativePolicy(options.policy);
    if (!parsed.ok) {
      throw new NativeSessionError(parsed.code, `Invalid native policy: ${parsed.issues.join("; ")}`);
    }
    const driverMode = this.#driver.enforcementMode;
    if (driverMode !== undefined && driverMode !== "pre-request" && driverMode !== "action-content") {
      throw new NativeSessionError("unsupported_enforcement", "Native driver enforcement mode is not supported");
    }
    if (parsed.policy.enforcementMode === "action-content") {
      if (driverMode !== "action-content") {
        throw new NativeSessionError(
          "unsupported_enforcement",
          "Action/content policy requires a driver with explicit action/content enforcement",
        );
      }
      const requiredAction = requiredActionContentEnforcement(parsed.policy);
      const missingAction = missingActionContentEnforcement(
        requiredAction,
        this.#driver.actionContentEnforcement,
      );
      if (missingAction.length > 0) {
        throw new NativeSessionError(
          "unsupported_enforcement",
          `Missing required action/content enforcement: ${missingAction.join(", ")}`,
        );
      }
      if (parsed.policy.mainDocumentOnly) {
        if (
          typeof this.#driver.readMainDocument !== "function" ||
          typeof this.#driver.verifyMainDocument !== "function"
        ) {
          throw new NativeSessionError(
            "unsupported_capability",
            "Main-document read operations are not supported by the driver",
          );
        }
        if (!Array.isArray(this.#driver.mainDocumentCapabilities)) {
          throw new NativeSessionError(
            "unsupported_capability",
            "Main-document capabilities are unavailable",
          );
        }
        const supported = new Set<string>();
        for (const capability of this.#driver.mainDocumentCapabilities) {
          if (typeof capability === "string") supported.add(capability);
        }
        for (const capability of parsed.policy.capabilities) {
          if (!supported.has(capability)) {
            throw new NativeSessionError(
              "unsupported_capability",
              "Capability is not supported by the driver in main-document-only read mode",
            );
          }
        }
      } else {
        if (!Array.isArray(this.#driver.actionContentCapabilities)) {
          throw new NativeSessionError("unsupported_enforcement", "Action/content capabilities are unavailable");
        }
        const supported = new Set<string>();
        for (const capability of this.#driver.actionContentCapabilities) {
          if (typeof capability === "string") supported.add(capability);
        }
        for (const capability of parsed.policy.capabilities) {
          if (!supported.has(capability)) {
            throw new NativeSessionError(
              "unsupported_capability",
              "Capability is not supported by the driver in action/content enforcement mode",
            );
          }
        }
      }
    } else {
      if (driverMode === "action-content") {
        throw new NativeSessionError(
          "unsupported_enforcement",
          "Action/content driver cannot satisfy a strict pre-request policy",
        );
      }
      const required = requiredEnforcement(parsed.policy);
      const missing = missingEnforcement(required, this.#driver.enforcement);
      if (missing.length > 0) {
        throw new NativeSessionError(
          "unsupported_enforcement",
          `Missing required enforcement: ${missing.join(", ")}`,
        );
      }
    }
    let pacing: NativePacingConfig | undefined;
    if (options.pacing !== undefined) {
      const parsedPacing = normalizeNativePacingConfig(options.pacing);
      if (!parsedPacing.ok) {
        throw new NativeSessionError(
          "invalid_configuration",
          `Invalid native pacing: ${parsedPacing.issue}`,
        );
      }
      pacing = parsedPacing.config;
    }
    if (options.signal?.aborted) {
      throw new NativeSessionError("cancelled", "Session creation was cancelled");
    }
    const session = new NativeSessionImpl(this.#context, parsed.policy, pacing);
    await session.start();
    this.#sessions.add(session);
    return session;
  }

  /** Release the engine fault subscription. Sessions must be closed separately. */
  dispose(): void {
    try {
      this.#faultUnsubscribe();
    } catch {
      // Best-effort local unsubscription.
    }
  }
}
