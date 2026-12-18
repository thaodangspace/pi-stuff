/**
 * Native browser snapshot library (Phase 4, unregistered and offline-testable).
 *
 * Captures bounded compact ARIA snapshots from public Playwright locator APIs,
 * returns short session-local references bound to session/tab/generation, and
 * serves immutable continuation cursors from the frozen snapshot. Visible
 * references are never recycled within a session. Any navigation, replacement,
 * relevant mutation, tab switch, disconnect, handback, close or expiry makes
 * existing references and cursors stale without guessing a replacement.
 *
 * This module does not talk to a browser, register tools or log page content.
 * Later tool integration passes a Playwright Page-shaped source and uses the
 * returned public Locator-shaped target; arbitrary evaluation is never used.
 */
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";

import {
  checkCapability,
  NATIVE_OUTPUT_LIMITS,
  normalizeNativePolicy,
  type NormalizedNativePolicy,
} from "./policy.ts";
import { NativeSessionError } from "./session.ts";

export const SNAPSHOT_DEFAULTS = Object.freeze({
  maxBytes: 4_096,
  ttlMs: 300_000,
  timeoutMs: 5_000,
});

export const SNAPSHOT_LIMITS = Object.freeze({
  minBytes: NATIVE_OUTPUT_LIMITS.minBytes,
  maxTtlMs: 3_600_000,
  maxTimeoutMs: 120_000,
  maxNodes: 10_000,
  maxDepth: 128,
});

export type SnapshotInvalidationReason =
  | "navigation"
  | "replacement"
  | "mutation"
  | "tab_switch"
  | "disconnect"
  | "handback"
  | "expiry"
  | "closed";

/** Public Playwright `ariaSnapshotJSON` options used by this library. */
export interface SnapshotAriaOptions {
  readonly mode: "ai";
  readonly timeout?: number;
  readonly signal?: AbortSignal;
}

/** Structural subset of Playwright's public Locator API. */
export interface SnapshotLocator {
  ariaSnapshotJSON(options?: SnapshotAriaOptions): Promise<unknown>;
  count(): Promise<number>;
}

/** Structural subset of Playwright's public Page API. */
export interface SnapshotPage<L extends SnapshotLocator = SnapshotLocator> {
  ariaSnapshotJSON(options?: SnapshotAriaOptions): Promise<unknown>;
  getByRef(ref: string): L;
  isClosed?(): boolean;
}

export interface SnapshotManagerOptions {
  /** Opaque session ID from NativeSession; every reference/cursor is bound to it. */
  sessionId: string;
  policy: NormalizedNativePolicy;
  /** Snapshot/reference/cursor lifetime; default 300000 ms. */
  ttlMs?: number;
  /** Default aria snapshot timeout; default 5000 ms. */
  timeoutMs?: number;
  /** Injectable clock for deterministic expiry; default Date.now. */
  now?: () => number;
}

export interface SnapshotCaptureInput<L extends SnapshotLocator = SnapshotLocator> {
  tabId: string;
  generation: number;
  source: SnapshotPage<L>;
  /** Current visible ref whose subtree should be captured. */
  rootRef?: string;
  /** Keep only interactive controls plus frame/dialog context. */
  interactive?: boolean;
  /** Output budget in UTF-8 bytes; clamped by policy maxOutputBytes. */
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SnapshotContinueInput {
  tabId: string;
  generation: number;
  cursor: string;
  signal?: AbortSignal;
}

export interface SnapshotResolveInput<L extends SnapshotLocator = SnapshotLocator> {
  tabId: string;
  generation: number;
  ref: string;
  source: SnapshotPage<L>;
  signal?: AbortSignal;
}

export interface SnapshotResult {
  readonly snapshotId: string;
  readonly tabId: string;
  readonly generation: number;
  readonly text: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
}

export interface ResolvedSnapshotRef<L extends SnapshotLocator = SnapshotLocator> {
  readonly ref: string;
  readonly locator: L;
  readonly snapshotId: string;
  readonly tabId: string;
  readonly generation: number;
  readonly role: string | null;
  readonly name: string | null;
}

interface ParsedNode {
  role: string;
  name: string;
  text: string;
  rawRef: string | null;
  pointer: boolean;
  flags: string[];
  url: string;
  placeholder: string;
  children: ParsedNode[];
}

interface StoredRef {
  record: SnapshotRecord;
  rawRef: string;
  role: string | null;
  name: string | null;
}

interface CursorRecord {
  record: SnapshotRecord;
  index: number;
  id: string;
}

interface SnapshotRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly tabId: string;
  readonly generation: number;
  readonly source: SnapshotPage<SnapshotLocator>;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly chunks: readonly string[];
  readonly cursorIds: readonly (string | null)[];
  readonly refs: Set<string>;
  readonly cursors: Set<string>;
  active: boolean;
  invalidationReason: SnapshotInvalidationReason | null;
}

const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RAW_REF = /^[A-Za-z0-9_-]{1,128}$/;
const BOOLEAN_FLAGS = [
  "checked",
  "disabled",
  "expanded",
  "active",
  "invalid",
  "pressed",
  "selected",
] as const;
const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "gridcell",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "scrollbar",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);
const CONTEXT_ROLES = new Set(["iframe", "dialog", "alertdialog"]);
const INVALIDATION_REASONS = new Set<SnapshotInvalidationReason>([
  "navigation",
  "replacement",
  "mutation",
  "tab_switch",
  "disconnect",
  "handback",
  "expiry",
  "closed",
]);
const SESSION_WIDE_REASONS = new Set<SnapshotInvalidationReason>([
  "tab_switch",
  "disconnect",
  "handback",
  "closed",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ID.test(value);
}

function isSnapshotLocator(value: unknown): value is SnapshotLocator {
  return (
    isRecord(value) &&
    typeof value.ariaSnapshotJSON === "function" &&
    typeof value.count === "function"
  );
}

function isSnapshotPage(value: unknown): value is SnapshotPage {
  return (
    isRecord(value) &&
    typeof value.ariaSnapshotJSON === "function" &&
    typeof value.getByRef === "function"
  );
}

function invalidConfiguration(message: string): NativeSessionError {
  return new NativeSessionError("invalid_configuration", message);
}

function staleRef(): NativeSessionError {
  return new NativeSessionError("stale_ref", "Reference or cursor is stale; request a new snapshot");
}

function cancelledOperation(): NativeSessionError {
  return new NativeSessionError("cancelled", "Snapshot operation was cancelled");
}

function validateBinding(tabId: unknown, generation: unknown): asserts tabId is string {
  if (!isSafeId(tabId)) throw invalidConfiguration("Invalid tab identifier");
  if (
    typeof generation !== "number" ||
    !Number.isInteger(generation) ||
    generation < 0 ||
    generation > Number.MAX_SAFE_INTEGER
  ) {
    throw invalidConfiguration("Invalid tab generation");
  }
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancelledOperation());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(cancelledOperation());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function sanitizeInline(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

function normalizeRole(value: string): string {
  const cleaned = sanitizeInline(value).toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 32) : "generic";
}

function normalizeTree(root: unknown): ParsedNode[] {
  let nodeCount = 0;
  const visit = (value: unknown, depth: number): ParsedNode[] => {
    if (depth > SNAPSHOT_LIMITS.maxDepth || nodeCount >= SNAPSHOT_LIMITS.maxNodes) return [];
    if (Array.isArray(value)) {
      const out: ParsedNode[] = [];
      for (const item of value) out.push(...visit(item, depth));
      return out;
    }
    if (!isRecord(value)) return [];
    const rawRole =
      typeof value.role === "string"
        ? value.role
        : typeof value.text === "string"
          ? "text"
          : "";
    const children = value.children === undefined ? [] : visit(value.children, depth + 1);
    if (rawRole.length === 0) return children;
    if (nodeCount >= SNAPSHOT_LIMITS.maxNodes) return [];
    nodeCount += 1;
    const rawRef = typeof value.ref === "string" && RAW_REF.test(value.ref) ? value.ref : null;
    const flags: string[] = [];
    for (const flag of BOOLEAN_FLAGS) {
      if (value[flag] === true) flags.push(flag);
    }
    if (
      typeof value.level === "number" &&
      Number.isInteger(value.level) &&
      value.level > 0 &&
      value.level <= 99
    ) {
      flags.push(`level=${value.level}`);
    }
    return [
      {
        role: normalizeRole(rawRole),
        name: sanitizeInline(value.name),
        text: sanitizeInline(value.text),
        rawRef,
        pointer: value.cursor === "pointer",
        flags,
        url: sanitizeInline(value.url),
        placeholder: sanitizeInline(value.placeholder),
        children,
      },
    ];
  };
  return visit(root, 0);
}

function filterInteractive(nodes: ParsedNode[]): ParsedNode[] {
  const visit = (node: ParsedNode): ParsedNode[] => {
    const children = node.children.flatMap(visit);
    if (INTERACTIVE_ROLES.has(node.role) || node.pointer) {
      return [{ ...node, children }];
    }
    if (CONTEXT_ROLES.has(node.role)) {
      return children.length > 0 ? [{ ...node, children }] : [];
    }
    return children;
  };
  return nodes.flatMap(visit);
}

function formatNode(node: ParsedNode, ref: string | null): string {
  let line = `- ${node.role}`;
  const displayName = node.name || node.text;
  if (displayName) line += ` ${JSON.stringify(displayName)}`;
  if (node.name && node.text && node.text !== node.name) {
    line += `: ${JSON.stringify(node.text)}`;
  }
  for (const flag of node.flags) line += ` [${flag}]`;
  if (node.url) line += ` [url=${JSON.stringify(node.url)}]`;
  if (node.placeholder) line += ` [placeholder=${JSON.stringify(node.placeholder)}]`;
  if (ref) line += ` [ref=${ref}]`;
  return line;
}

function buildLines(
  nodes: ParsedNode[],
  interactive: boolean,
  allocate: (node: ParsedNode) => string,
): string[] {
  const selected = interactive ? filterInteractive(nodes) : nodes;
  const seenRawRefs = new Set<string>();
  const lines: string[] = [];
  const walk = (node: ParsedNode, depth: number): void => {
    let ref: string | null = null;
    if (node.rawRef && !seenRawRefs.has(node.rawRef)) {
      seenRawRefs.add(node.rawRef);
      ref = allocate(node);
    }
    lines.push(`${"  ".repeat(depth)}${formatNode(node, ref)}`);
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const node of selected) walk(node, 0);
  return lines;
}

function chunkTextByBytes(text: string, maxBytes: number): string[] {
  if (text.length === 0) return [""];
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [text];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  const flush = (): void => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
  };
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (currentBytes + lineBytes <= maxBytes) {
      current += line;
      currentBytes += lineBytes;
      continue;
    }
    if (lineBytes <= maxBytes) {
      flush();
      current = line;
      currentBytes = lineBytes;
      continue;
    }
    flush();
    for (const char of line) {
      const charBytes = Buffer.byteLength(char, "utf8");
      if (currentBytes + charBytes > maxBytes) flush();
      current += char;
      currentBytes += charBytes;
    }
  }
  flush();
  return chunks.length > 0 ? chunks : [""];
}

export class SnapshotManager {
  readonly #sessionId: string;
  readonly #policy: NormalizedNativePolicy;
  readonly #ttlMs: number;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  #nextRefNumber = 1;
  readonly #activeByTab = new Map<string, SnapshotRecord>();
  readonly #activeRecords = new Set<SnapshotRecord>();
  readonly #refIndex = new Map<string, StoredRef>();
  readonly #cursorIndex = new Map<string, CursorRecord>();

  constructor(options: SnapshotManagerOptions) {
    if (!isRecord(options)) throw invalidConfiguration("Invalid snapshot manager options");
    if (!isSafeId(options.sessionId)) throw invalidConfiguration("Invalid session identifier");
    const parsed = normalizeNativePolicy(options.policy);
    if (!parsed.ok) {
      throw new NativeSessionError(parsed.code, "Invalid native snapshot policy");
    }
    const ttlMs = options.ttlMs ?? SNAPSHOT_DEFAULTS.ttlMs;
    if (
      typeof ttlMs !== "number" ||
      !Number.isInteger(ttlMs) ||
      ttlMs < 1 ||
      ttlMs > SNAPSHOT_LIMITS.maxTtlMs
    ) {
      throw invalidConfiguration("Invalid snapshot ttlMs");
    }
    const timeoutMs = options.timeoutMs ?? SNAPSHOT_DEFAULTS.timeoutMs;
    if (
      typeof timeoutMs !== "number" ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > SNAPSHOT_LIMITS.maxTimeoutMs
    ) {
      throw invalidConfiguration("Invalid snapshot timeoutMs");
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw invalidConfiguration("Invalid snapshot clock");
    }
    this.#sessionId = options.sessionId;
    this.#policy = parsed.policy;
    this.#ttlMs = ttlMs;
    this.#timeoutMs = timeoutMs;
    this.#now = options.now ?? Date.now;
  }

  #nowMs(): number {
    let value: unknown;
    try {
      value = this.#now();
    } catch {
      throw new NativeSessionError("unexpected_error", "Snapshot clock failed");
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new NativeSessionError("unexpected_error", "Snapshot clock failed");
    }
    return value;
  }

  #requireSnapshotCapability(): void {
    const decision = checkCapability(this.#policy, "snapshot");
    if (!decision.allowed) {
      throw new NativeSessionError("policy_denied", decision.message);
    }
  }

  #resolveMaxBytes(requested: unknown): number {
    if (requested === undefined) {
      return Math.max(
        SNAPSHOT_LIMITS.minBytes,
        Math.min(SNAPSHOT_DEFAULTS.maxBytes, this.#policy.maxOutputBytes),
      );
    }
    if (
      typeof requested !== "number" ||
      !Number.isInteger(requested) ||
      requested < SNAPSHOT_LIMITS.minBytes ||
      requested > this.#policy.maxOutputBytes
    ) {
      throw invalidConfiguration("Invalid snapshot output budget");
    }
    return requested;
  }

  #resolveTimeout(requested: unknown): number {
    const timeoutMs = requested === undefined ? this.#timeoutMs : requested;
    if (
      typeof timeoutMs !== "number" ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > SNAPSHOT_LIMITS.maxTimeoutMs
    ) {
      throw invalidConfiguration("Invalid snapshot timeout");
    }
    return timeoutMs;
  }

  #sourceClosed(source: SnapshotPage<SnapshotLocator>): boolean {
    if (typeof source.isClosed !== "function") return false;
    try {
      return source.isClosed() === true;
    } catch {
      return true;
    }
  }

  #removeRecord(record: SnapshotRecord, reason: SnapshotInvalidationReason): void {
    if (!record.active) return;
    record.active = false;
    record.invalidationReason = reason;
    if (this.#activeByTab.get(record.tabId) === record) {
      this.#activeByTab.delete(record.tabId);
    }
    for (const ref of record.refs) this.#refIndex.delete(ref);
    for (const cursor of record.cursors) this.#cursorIndex.delete(cursor);
    this.#activeRecords.delete(record);
  }

  #assertRecordUsable(record: SnapshotRecord): void {
    if (!record.active || !this.#activeRecords.has(record)) throw staleRef();
    const now = this.#nowMs();
    if (now >= record.expiresAt) {
      this.#removeRecord(record, "expiry");
      throw staleRef();
    }
  }

  async #resolveLocator<L extends SnapshotLocator>(
    stored: StoredRef,
    source: SnapshotPage<L>,
    signal: AbortSignal | undefined,
  ): Promise<L> {
    const record = stored.record;
    if (record.source !== (source as SnapshotPage<SnapshotLocator>)) throw staleRef();
    if (this.#sourceClosed(record.source)) {
      this.#removeRecord(record, "disconnect");
      throw staleRef();
    }
    if (signalAborted(signal)) throw cancelledOperation();
    let locator: L;
    try {
      locator = source.getByRef(stored.rawRef);
    } catch {
      throw staleRef();
    }
    if (!isSnapshotLocator(locator)) throw staleRef();
    let count: unknown;
    try {
      count = await awaitWithSignal(locator.count(), signal);
    } catch (error) {
      if (error instanceof NativeSessionError) throw error;
      if (signalAborted(signal)) throw cancelledOperation();
      throw staleRef();
    }
    if (signalAborted(signal)) throw cancelledOperation();
    if (count !== 1) throw staleRef();
    if (!record.active || !this.#activeRecords.has(record)) throw staleRef();
    if (this.#sourceClosed(record.source)) {
      this.#removeRecord(record, "disconnect");
      throw staleRef();
    }
    return locator;
  }

  /**
   * Capture a fresh bounded snapshot, replacing any active snapshot for this tab.
   * With `rootRef`, the current reference is resolved and verified before the
   * old snapshot is replaced; a stale or invalid root ref leaves it untouched.
   */
  async capture<L extends SnapshotLocator>(
    input: SnapshotCaptureInput<L>,
  ): Promise<SnapshotResult> {
    if (!isRecord(input)) throw invalidConfiguration("Invalid snapshot capture input");
    validateBinding(input.tabId, input.generation);
    if (!isSnapshotPage(input.source)) throw invalidConfiguration("Invalid snapshot source");
    if (input.interactive !== undefined && typeof input.interactive !== "boolean") {
      throw invalidConfiguration("Invalid interactive filter");
    }
    const maxBytes = this.#resolveMaxBytes(input.maxBytes);
    const timeoutMs = this.#resolveTimeout(input.timeoutMs);
    const signal = input.signal;
    if (signalAborted(signal)) throw cancelledOperation();
    this.#requireSnapshotCapability();

    const tabId = input.tabId;
    const generation = input.generation;
    const source = input.source;
    let rootLocator: L | null = null;
    if (input.rootRef !== undefined) {
      const rootRef = input.rootRef;
      const stored =
        typeof rootRef === "string" && rootRef.length > 0 && rootRef.length <= 64
          ? this.#refIndex.get(rootRef)
          : undefined;
      if (!stored) throw staleRef();
      this.#assertRecordUsable(stored.record);
      if (
        stored.record.tabId !== tabId ||
        stored.record.generation !== generation ||
        stored.record.source !== (source as SnapshotPage<SnapshotLocator>)
      ) {
        throw staleRef();
      }
      rootLocator = await this.#resolveLocator(stored, source, signal);
      if (signalAborted(signal)) throw cancelledOperation();
    }

    if (this.#sourceClosed(source as SnapshotPage<SnapshotLocator>)) {
      throw new NativeSessionError("connection_unavailable", "Native page is unavailable");
    }
    const previous = this.#activeByTab.get(tabId);
    if (previous) this.#removeRecord(previous, "replacement");
    if (signalAborted(signal)) throw cancelledOperation();

    const ariaOptions: SnapshotAriaOptions = {
      mode: "ai",
      timeout: timeoutMs,
      ...(signal ? { signal } : {}),
    };
    let raw: unknown;
    try {
      raw = await (rootLocator ?? source).ariaSnapshotJSON(ariaOptions);
    } catch (error) {
      if (error instanceof NativeSessionError) throw error;
      if (signalAborted(signal)) throw cancelledOperation();
      throw new NativeSessionError("unexpected_error", "Snapshot could not be captured");
    }

    const tree = normalizeTree(raw);
    const refs = new Map<string, Omit<StoredRef, "record">>();
    const lines = buildLines(tree, input.interactive === true, (node) => {
      const ref = `r${this.#nextRefNumber}`;
      this.#nextRefNumber += 1;
      refs.set(ref, {
        rawRef: node.rawRef as string,
        role: node.role,
        name: node.name || node.text || null,
      });
      return ref;
    });
    const fullText = lines.join("\n");
    const chunks = chunkTextByBytes(fullText, maxBytes);
    const createdAt = this.#nowMs();
    const cursorIds: (string | null)[] = chunks.map(() => null);
    const cursors = new Set<string>();
    for (let index = 1; index < chunks.length; index += 1) {
      let cursorId: string;
      do {
        cursorId = `cur_${randomUUID()}`;
      } while (this.#cursorIndex.has(cursorId) || cursors.has(cursorId));
      cursorIds[index] = cursorId;
      cursors.add(cursorId);
    }
    const storedRecord: SnapshotRecord = {
      id: `snap_${randomUUID()}`,
      sessionId: this.#sessionId,
      tabId,
      generation,
      source: source as SnapshotPage<SnapshotLocator>,
      createdAt,
      expiresAt: createdAt + this.#ttlMs,
      chunks,
      cursorIds: Object.freeze(cursorIds),
      refs: new Set<string>(refs.keys()),
      cursors,
      active: true,
      invalidationReason: null,
    };
    for (const [ref, info] of refs) {
      this.#refIndex.set(ref, { record: storedRecord, ...info });
    }
    for (let index = 1; index < cursorIds.length; index += 1) {
      const cursorId = cursorIds[index];
      if (cursorId) {
        this.#cursorIndex.set(cursorId, { record: storedRecord, index, id: cursorId });
      }
    }
    this.#activeByTab.set(tabId, storedRecord);
    this.#activeRecords.add(storedRecord);

    const firstChunk = storedRecord.chunks[0] ?? "";
    const nextCursor = storedRecord.cursorIds[1] ?? null;
    return Object.freeze({
      snapshotId: storedRecord.id,
      tabId,
      generation,
      text: firstChunk,
      bytes: Buffer.byteLength(firstChunk, "utf8"),
      truncated: nextCursor !== null,
      nextCursor,
    });
  }

  /** Read the next immutable chunk of the same frozen snapshot; never touches the page. */
  async continue(input: SnapshotContinueInput): Promise<SnapshotResult> {
    if (!isRecord(input)) throw invalidConfiguration("Invalid snapshot continuation input");
    validateBinding(input.tabId, input.generation);
    if (signalAborted(input.signal)) throw cancelledOperation();
    if (
      typeof input.cursor !== "string" ||
      input.cursor.length === 0 ||
      input.cursor.length > 128
    ) {
      throw staleRef();
    }
    this.#requireSnapshotCapability();
    const cursor = this.#cursorIndex.get(input.cursor);
    if (!cursor) throw staleRef();
    const record = cursor.record;
    if (record.sessionId !== this.#sessionId) throw staleRef();
    this.#assertRecordUsable(record);
    if (record.tabId !== input.tabId || record.generation !== input.generation) {
      throw staleRef();
    }
    if (this.#sourceClosed(record.source)) {
      this.#removeRecord(record, "disconnect");
      throw staleRef();
    }
    if (signalAborted(input.signal)) throw cancelledOperation();
    const chunk = record.chunks[cursor.index];
    if (chunk === undefined) throw staleRef();
    const nextCursor = record.cursorIds[cursor.index + 1] ?? null;
    return Object.freeze({
      snapshotId: record.id,
      tabId: record.tabId,
      generation: record.generation,
      text: chunk,
      bytes: Buffer.byteLength(chunk, "utf8"),
      truncated: nextCursor !== null,
      nextCursor,
    });
  }

  /** Verify a visible ref and return its public Locator-shaped target. */
  async resolveRef<L extends SnapshotLocator>(
    input: SnapshotResolveInput<L>,
  ): Promise<ResolvedSnapshotRef<L>> {
    if (!isRecord(input)) throw invalidConfiguration("Invalid snapshot ref input");
    validateBinding(input.tabId, input.generation);
    if (!isSnapshotPage(input.source)) throw invalidConfiguration("Invalid snapshot source");
    if (signalAborted(input.signal)) throw cancelledOperation();
    if (typeof input.ref !== "string" || input.ref.length === 0 || input.ref.length > 64) {
      throw staleRef();
    }
    const stored = this.#refIndex.get(input.ref);
    if (!stored) throw staleRef();
    const record = stored.record;
    if (record.sessionId !== this.#sessionId) throw staleRef();
    this.#assertRecordUsable(record);
    if (
      record.tabId !== input.tabId ||
      record.generation !== input.generation ||
      record.source !== (input.source as SnapshotPage<SnapshotLocator>)
    ) {
      throw staleRef();
    }
    const locator = await this.#resolveLocator(stored, input.source, input.signal);
    if (signalAborted(input.signal)) throw cancelledOperation();
    this.#assertRecordUsable(record);
    return Object.freeze({
      ref: input.ref,
      locator,
      snapshotId: record.id,
      tabId: record.tabId,
      generation: record.generation,
      role: stored.role,
      name: stored.name,
    });
  }

  /**
   * Invalidate active snapshots, refs and cursors.
   * Tab-scoped reasons (`navigation`, `mutation`, `replacement`, `expiry`) affect
   * only `tabId` when supplied. Tab switches, disconnects, handbacks and closes
   * always invalidate every tab in the session.
   */
  invalidate(reason: SnapshotInvalidationReason, tabId?: string): void {
    if (typeof reason !== "string" || !INVALIDATION_REASONS.has(reason)) {
      throw invalidConfiguration("Invalid snapshot invalidation reason");
    }
    if (tabId !== undefined && !isSafeId(tabId)) {
      throw invalidConfiguration("Invalid tab identifier");
    }
    if (tabId === undefined || SESSION_WIDE_REASONS.has(reason)) {
      for (const record of [...this.#activeRecords]) this.#removeRecord(record, reason);
      return;
    }
    const record = this.#activeByTab.get(tabId);
    if (record) this.#removeRecord(record, reason);
  }

  /** Invalidate every active snapshot/ref/cursor for this session. */
  close(): void {
    this.invalidate("closed");
  }
}
