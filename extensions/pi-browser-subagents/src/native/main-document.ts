/**
 * Read-only main-document mode helpers (explicit opt-in native capability).
 *
 * Pure, bounded extraction from an approved main document frame using only
 * public Playwright mainFrame locator APIs with fixed CSS selectors. It never
 * reads third-party frame content, never evaluates JavaScript, never uses raw
 * CDP, never captures screenshots, never emits snapshot refs and never enables
 * interactions. Output text and public links are sanitized and bounded; links
 * are filtered by scheme/origin policy and sensitive query parameters are
 * stripped. Callers remain responsible for ownership, navigation and origin
 * revalidation before and after reads.
 */
import { Buffer } from "node:buffer";

import {
  evaluateDocumentOrigin,
  evaluateMainDocumentUrl,
  type NativeErrorCode,
  type NormalizedNativePolicy,
} from "./policy.ts";

export const MAIN_DOCUMENT_READ_DEFAULTS = Object.freeze({
  navigationTimeoutMs: 15_000,
  locatorTimeoutMs: 3_000,
  maxElements: 80,
  maxTextChars: 8_192,
  maxLinks: 32,
  maxLinkTextChars: 200,
  maxUrlLength: 2_048,
});

/**
 * Fixed CSS selectors; no model- or page-supplied selectors are accepted.
 * Both are applied only to the main frame returned by `page.mainFrame()`.
 */
export const MAIN_DOCUMENT_TEXT_SELECTOR =
  "h1, h2, h3, h4, h5, h6, p, li, blockquote, figcaption, [role='heading']";
export const MAIN_DOCUMENT_LINK_SELECTOR = "a[href]";

const SENSITIVE_QUERY_PARAMETER =
  /(?:token|secret|password|passwd|pwd|auth|session|sid|signature|sig|credential|api[-_]?key|access[-_]?key|key|code|jwt|bearer|oauth|sso|state|nonce|ticket|invite|share|email)/i;
const SENSITIVE_TEXT_ASSIGNMENT =
  /\b(token|secret|password|passwd|pwd|access[-_]?token|api[-_]?key|authorization|bearer)\b(\s*[:=]\s*)([^\s,;]+)/gi;
const RAW_URL_IN_TEXT = /https?:\/\/[^\s<>"')\]]+/gi;
const FORBIDDEN_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const FORBIDDEN_CONTROL_GLOBAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export class MainDocumentReadError extends Error {
  readonly code: NativeErrorCode;

  constructor(code: NativeErrorCode, message: string) {
    super(message);
    this.name = "MainDocumentReadError";
    this.code = code;
  }
}

export interface MainDocumentLocator {
  count(): Promise<number>;
  nth(index: number): MainDocumentLocator;
  textContent(options?: { timeout?: number; signal?: AbortSignal }): Promise<string | null>;
  getAttribute(
    name: string,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<string | null>;
}

export interface MainDocumentFrame {
  url(): string;
  locator(selector: string): MainDocumentLocator;
}

export interface MainDocumentLink {
  readonly text: string;
  readonly url: string;
}

export interface MainDocumentExtraction {
  readonly url: string;
  readonly text: string;
  readonly links: readonly MainDocumentLink[];
  readonly truncated: boolean;
}

export interface MainDocumentExtractionOptions {
  readonly signal?: AbortSignal;
  /** Caller revalidates ownership/main-frame identity/epoch before each step. */
  readonly check?: () => void;
}

export interface MainDocumentBoundResult {
  readonly source: string;
  readonly text: string;
  readonly links: readonly MainDocumentLink[];
  readonly truncated: boolean;
  readonly bytes: number;
  /** Compact serialized content payload, guaranteed <= maxOutputBytes. */
  readonly payload: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMainDocumentLocator(value: unknown): value is MainDocumentLocator {
  return (
    isRecord(value) &&
    typeof value.count === "function" &&
    typeof value.nth === "function" &&
    typeof value.textContent === "function" &&
    typeof value.getAttribute === "function"
  );
}

function isMainDocumentFrame(value: unknown): value is MainDocumentFrame {
  return (
    isRecord(value) &&
    typeof value.url === "function" &&
    typeof value.locator === "function"
  );
}

function normalizeWhitespace(value: string): string {
  return value.replace(FORBIDDEN_CONTROL_GLOBAL, " ").replace(/\s+/g, " ").trim();
}

function truncateChars(value: string, maxChars: number): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false };
  let out = "";
  let count = 0;
  for (const char of value) {
    if (count >= maxChars) break;
    out += char;
    count += 1;
  }
  return { text: out, truncated: true };
}

export function isSensitiveQueryParameter(name: string): boolean {
  return SENSITIVE_QUERY_PARAMETER.test(name);
}

/**
 * Canonicalize one page link against the approved main document. Relative
 * links resolve against the document URL; credentials, unsupported schemes,
 * non-allowed origins, fragments and sensitive query parameters are dropped or
 * rejected. Returns null for any unverifiable or disallowed link.
 */
export function canonicalizeMainDocumentLink(
  raw: unknown,
  documentUrl: string,
  policy: NormalizedNativePolicy,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAIN_DOCUMENT_READ_DEFAULTS.maxUrlLength ||
    FORBIDDEN_CONTROL.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("#")
  ) {
    return null;
  }
  let base: URL;
  let parsed: URL;
  try {
    base = new URL(documentUrl);
    parsed = new URL(trimmed, base);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  parsed.hash = "";
  for (const key of [...parsed.searchParams.keys()]) {
    if (isSensitiveQueryParameter(key)) parsed.searchParams.delete(key);
  }
  const sanitized = parsed.toString();
  if (
    sanitized.length > MAIN_DOCUMENT_READ_DEFAULTS.maxUrlLength ||
    FORBIDDEN_CONTROL.test(sanitized)
  ) {
    return null;
  }
  const decision = evaluateDocumentOrigin(policy, sanitized);
  if (!decision.allowed) return null;
  return decision.normalizedUrl;
}

function sanitizeReadableText(
  value: unknown,
  maxChars: number,
  documentUrl: string,
  policy: NormalizedNativePolicy,
): { text: string; truncated: boolean } {
  if (typeof value !== "string" || value.length === 0 || maxChars < 1) {
    return { text: "", truncated: false };
  }
  let text = normalizeWhitespace(value);
  text = text.replace(RAW_URL_IN_TEXT, (raw) => {
    const trimmed = raw.replace(/[.,;:!?]+$/u, "");
    const suffix = raw.slice(trimmed.length);
    const safe = canonicalizeMainDocumentLink(trimmed, documentUrl, policy);
    return `${safe ?? "[redacted-link]"}${suffix}`;
  });
  text = text.replace(SENSITIVE_TEXT_ASSIGNMENT, (_match, name: string, sep: string) => {
    return `${name}${sep}[redacted]`;
  });
  text = normalizeWhitespace(text);
  if (text.length === 0) return { text: "", truncated: false };
  return truncateChars(text, maxChars);
}

export { sanitizeReadableText as sanitizeMainDocumentText };

async function runBounded<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal?.aborted) throw new MainDocumentReadError("cancelled", "Main document read was cancelled");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const work = Promise.resolve().then(operation);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new MainDocumentReadError("timeout", "Main document read timed out"));
      }, timeoutMs);
      timer.unref?.();
      if (signal) {
        onAbort = () => {
          reject(new MainDocumentReadError("cancelled", "Main document read was cancelled"));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    return await Promise.race([work, timeout]);
  } catch (error) {
    if (error instanceof MainDocumentReadError) throw error;
    if (signal?.aborted) throw new MainDocumentReadError("cancelled", "Main document read was cancelled");
    throw new MainDocumentReadError("unexpected_error", "Main document read failed");
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function abortableCheck(signal: AbortSignal | undefined, check: (() => void) | undefined): void {
  if (signal?.aborted) throw new MainDocumentReadError("cancelled", "Main document read was cancelled");
  if (check) {
    try {
      check();
    } catch (error) {
      if (error instanceof MainDocumentReadError) throw error;
      throw new MainDocumentReadError("unexpected_error", "Main document state could not be verified");
    }
  }
}

/**
 * Read bounded readable text and verified public links from one approved main
 * frame. Only fixed CSS locators on the supplied main frame are used; child
 * frames are never enumerated, read or included.
 */
export async function readMainDocumentFrame(
  frame: MainDocumentFrame,
  policy: NormalizedNativePolicy,
  options: MainDocumentExtractionOptions = {},
): Promise<MainDocumentExtraction> {
  if (!policy.mainDocumentOnly) {
    throw new MainDocumentReadError("policy_denied", "Main-document-only read mode is not enabled");
  }
  if (!isMainDocumentFrame(frame)) {
    throw new MainDocumentReadError("unsupported_enforcement", "Main document frame is unavailable");
  }
  let initialUrl: string;
  try {
    initialUrl = frame.url();
  } catch {
    throw new MainDocumentReadError("ownership_lost", "Main document identity could not be verified");
  }
  const initialDecision = evaluateMainDocumentUrl(policy, initialUrl);
  if (!initialDecision.allowed) {
    throw new MainDocumentReadError("policy_denied", "Main document URL is not approved by policy");
  }
  const { signal, check } = options;
  const timeout = MAIN_DOCUMENT_READ_DEFAULTS.locatorTimeoutMs;
  const locatorOptions = signal ? { timeout, signal } : { timeout };
  let truncated = false;

  abortableCheck(signal, check);
  let textLocator: MainDocumentLocator;
  try {
    textLocator = frame.locator(MAIN_DOCUMENT_TEXT_SELECTOR);
  } catch {
    throw new MainDocumentReadError("unexpected_error", "Main document text could not be read");
  }
  if (!isMainDocumentLocator(textLocator)) {
    throw new MainDocumentReadError("unsupported_enforcement", "Main document locator is unavailable");
  }
  abortableCheck(signal, check);
  const textCountRaw = await runBounded(() => textLocator.count(), timeout, signal);
  abortableCheck(signal, check);
  const textCount = Number.isInteger(textCountRaw) && textCountRaw > 0 ? textCountRaw : 0;
  const textScan = Math.min(textCount, MAIN_DOCUMENT_READ_DEFAULTS.maxElements);
  if (textCount > textScan) truncated = true;
  const blocks: string[] = [];
  const seenBlocks = new Set<string>();
  let textChars = 0;
  for (let index = 0; index < textScan; index += 1) {
    abortableCheck(signal, check);
    let rawText: string | null;
    try {
      const element = textLocator.nth(index);
      if (!isMainDocumentLocator(element)) {
        throw new MainDocumentReadError("unexpected_error", "Main document text could not be read");
      }
      rawText = await runBounded(
        () => element.textContent(locatorOptions),
        timeout + 250,
        signal,
      );
    } catch (error) {
      if (error instanceof MainDocumentReadError) throw error;
      throw new MainDocumentReadError("unexpected_error", "Main document text could not be read");
    }
    abortableCheck(signal, check);
    if (typeof rawText !== "string") continue;
    const remaining = MAIN_DOCUMENT_READ_DEFAULTS.maxTextChars - textChars;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const sanitized = sanitizeReadableText(rawText, remaining, initialUrl, policy);
    if (sanitized.truncated) truncated = true;
    if (sanitized.text.length === 0) continue;
    if (seenBlocks.has(sanitized.text)) continue;
    seenBlocks.add(sanitized.text);
    blocks.push(sanitized.text);
    textChars += sanitized.text.length;
    if (sanitized.truncated) break;
  }

  abortableCheck(signal, check);
  let linkLocator: MainDocumentLocator;
  try {
    linkLocator = frame.locator(MAIN_DOCUMENT_LINK_SELECTOR);
  } catch {
    throw new MainDocumentReadError("unexpected_error", "Main document links could not be read");
  }
  if (!isMainDocumentLocator(linkLocator)) {
    throw new MainDocumentReadError("unsupported_enforcement", "Main document locator is unavailable");
  }
  abortableCheck(signal, check);
  const linkCountRaw = await runBounded(() => linkLocator.count(), timeout, signal);
  abortableCheck(signal, check);
  const linkCount = Number.isInteger(linkCountRaw) && linkCountRaw > 0 ? linkCountRaw : 0;
  const linkScan = Math.min(linkCount, MAIN_DOCUMENT_READ_DEFAULTS.maxElements);
  if (linkCount > linkScan) truncated = true;
  const links: MainDocumentLink[] = [];
  const seenUrls = new Set<string>();
  for (
    let index = 0;
    index < linkScan && links.length < MAIN_DOCUMENT_READ_DEFAULTS.maxLinks;
    index += 1
  ) {
    abortableCheck(signal, check);
    let element: MainDocumentLocator;
    let href: string | null;
    try {
      element = linkLocator.nth(index);
      if (!isMainDocumentLocator(element)) {
        throw new MainDocumentReadError("unexpected_error", "Main document links could not be read");
      }
      href = await runBounded(
        () => element.getAttribute("href", locatorOptions),
        timeout + 250,
        signal,
      );
    } catch (error) {
      if (error instanceof MainDocumentReadError) throw error;
      throw new MainDocumentReadError("unexpected_error", "Main document links could not be read");
    }
    abortableCheck(signal, check);
    if (typeof href !== "string") continue;
    const canonicalUrl = canonicalizeMainDocumentLink(href, initialUrl, policy);
    if (!canonicalUrl || seenUrls.has(canonicalUrl)) continue;
    let rawText: string | null = null;
    try {
      rawText = await runBounded(
        () => element.textContent(locatorOptions),
        timeout + 250,
        signal,
      );
    } catch {
      rawText = null;
    }
    abortableCheck(signal, check);
    const text = sanitizeReadableText(
      typeof rawText === "string" && rawText.trim().length > 0 ? rawText : canonicalUrl,
      MAIN_DOCUMENT_READ_DEFAULTS.maxLinkTextChars,
      initialUrl,
      policy,
    );
    if (text.truncated) truncated = true;
    if (text.text.length === 0) continue;
    seenUrls.add(canonicalUrl);
    links.push(Object.freeze({ text: text.text, url: canonicalUrl }));
  }
  if (
    linkCount > 0 &&
    links.length >= MAIN_DOCUMENT_READ_DEFAULTS.maxLinks &&
    linkScan > links.length
  ) {
    truncated = true;
  }
  abortableCheck(signal, check);
  return Object.freeze({
    url: initialUrl,
    text: blocks.join("\n"),
    links: Object.freeze(links),
    truncated,
  });
}

interface MainDocumentPayload {
  status: "ok";
  scope: "main-document-only";
  source: string;
  text: string;
  links: MainDocumentLink[];
  truncated: boolean;
}

function serializePayload(payload: MainDocumentPayload): string {
  return JSON.stringify(payload);
}

function payloadLinks(links: readonly MainDocumentLink[]): MainDocumentLink[] {
  return links.map((link) => ({ text: link.text, url: link.url }));
}

function fitText(
  source: string,
  text: string,
  links: readonly MainDocumentLink[],
  truncated: boolean,
  limitBytes: number,
): { text: string; payload: string; truncated: boolean } | null {
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  let bestText = "";
  let bestPayload: string | null = null;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidateText = chars.slice(0, mid).join("");
    const payload = serializePayload({
      status: "ok",
      scope: "main-document-only",
      source,
      text: candidateText,
      links: payloadLinks(links),
      truncated: truncated || mid < chars.length,
    });
    if (Buffer.byteLength(payload, "utf8") <= limitBytes) {
      bestText = candidateText;
      bestPayload = payload;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (bestPayload === null) return null;
  return { text: bestText, payload: bestPayload, truncated: truncated || bestText !== text };
}

/**
 * Bound the complete content payload by policy maxOutputBytes. Text is cut on
 * code-point boundaries; surplus links are dropped from the end; the smallest
 * structural payload must fit or the read fails closed.
 */
export function boundMainDocumentExtraction(
  policy: Pick<NormalizedNativePolicy, "maxOutputBytes">,
  extraction: {
    readonly url: string;
    readonly text: string;
    readonly links: readonly MainDocumentLink[];
    readonly truncated: boolean;
  },
): MainDocumentBoundResult {
  const limit = policy.maxOutputBytes;
  let links = payloadLinks(extraction.links);
  let text = extraction.text;
  let truncated = extraction.truncated;
  for (;;) {
    const fitted = fitText(extraction.url, text, links, truncated, limit);
    if (fitted) {
      return Object.freeze({
        source: extraction.url,
        text: fitted.text,
        links: Object.freeze(links.map((link) => Object.freeze({ ...link }))),
        truncated: fitted.truncated,
        bytes: Buffer.byteLength(fitted.payload, "utf8"),
        payload: fitted.payload,
      });
    }
    if (links.length > 0) {
      links = links.slice(0, -1);
      truncated = true;
      continue;
    }
    if (text.length > 0) {
      text = "";
      truncated = true;
      continue;
    }
    throw new MainDocumentReadError("policy_denied", "Main document output exceeds the output budget");
  }
}

export function serializeMainDocumentPayload(
  source: string,
  text: string,
  links: readonly MainDocumentLink[],
  truncated: boolean,
): { payload: string; bytes: number } {
  const payload = serializePayload({
    status: "ok",
    scope: "main-document-only",
    source,
    text,
    links: payloadLinks(links),
    truncated,
  });
  return { payload, bytes: Buffer.byteLength(payload, "utf8") };
}
