/**
 * Native browser policy (Phase 3, unregistered and fail-closed).
 *
 * Pure capability, scheme, origin, frame, redirect, popup, output and agent
 * eligibility checks. Nothing here talks to a browser or network; callers must
 * still prove that the enforcement layer blocks requests before access.
 */
import { Buffer } from "node:buffer";

export type NativeErrorCode =
  | "invalid_configuration"
  | "policy_denied"
  | "unsupported_capability"
  | "unsupported_enforcement"
  | "ownership_lost"
  | "connection_unavailable"
  | "outcome_unknown"
  | "timeout"
  | "cancelled"
  | "stale_ref"
  | "main_document_changed"
  | "unconfirmed_cleanup"
  | "unexpected_error";

export const NATIVE_CAPABILITIES = [
  "navigate",
  "history",
  "frames",
  "popups",
  "snapshot",
  "click",
  "type",
  "select",
  "press",
  "scroll",
  "wait",
  "tabs",
  "close",
  "screenshot",
  "read_main_document",
] as const;

export type NativeCapability = (typeof NATIVE_CAPABILITIES)[number];

/** Known but not approved for the native engine in this phase. */
export const NATIVE_UNSUPPORTED_CAPABILITIES = [
  "evaluate",
  "upload",
  "download",
  "dialog",
  "hover",
  "network",
  "console",
  "file_transfer",
  "run_code",
] as const;

const SUPPORTED_CAPABILITY_SET = new Set<string>(NATIVE_CAPABILITIES);
const UNSUPPORTED_CAPABILITY_SET = new Set<string>(NATIVE_UNSUPPORTED_CAPABILITIES);
const MAX_URL_LENGTH = 8_192;

/**
 * Subframe URLs whose documents inherit their parent's origin (WHATWG HTML).
 * They add no origin of their own, so allowing them whenever subframes are
 * allowed cannot widen the policy's origin set. Real sites embed such frames
 * routinely (X, for example, injects a hidden `<iframe>` with no `src`).
 * Top-level navigation to these URLs stays denied.
 */
const INHERITED_ORIGIN_FRAME_URLS = new Set(["about:blank", "about:srcdoc"]);

export type EnforcementMode = "pre-request" | "action-content";

export const NATIVE_ENFORCEMENT_MODES: readonly EnforcementMode[] = Object.freeze([
  "pre-request",
  "action-content",
]);

/**
 * Capabilities the local Playwright action/content driver can enforce on a
 * verified owned page. Individually granted ref actions (`click`, `type`,
 * `select`), bounded non-editing scroll `press` keys, bounded ref state `wait`,
 * bounded ref-targeted `scroll` and explicit bounded `screenshot` are supported
 * on verified current refs/pages. History, popups, tab management and close
 * stay excluded and fail closed in this mode. Scroll is ref-targeted only and
 * never uses page-global wheel coordinates because those could dispatch into an
 * unknown frame. Press is limited to an explicit non-editing scroll key set,
 * never text entry, Enter, Tab, Escape or modifier combinations.
 */
export const NATIVE_ACTION_CONTENT_CAPABILITIES = Object.freeze([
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
] as const);

export type NativeActionContentCapability = (typeof NATIVE_ACTION_CONTENT_CAPABILITIES)[number];

/** Non-editing navigation keys permitted for action/content `press`. */
export const NATIVE_ACTION_CONTENT_PRESS_KEYS = Object.freeze([
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "ArrowUp",
  "ArrowDown",
] as const);

/**
 * Explicit opt-in read-only main-document mode. It is never granted implicitly
 * and cannot be combined with any other capability; grants are rejected as
 * incompatible rather than silently downgraded.
 */
export const NATIVE_MAIN_DOCUMENT_CAPABILITIES = Object.freeze(["read_main_document"] as const);

export type NativeMainDocumentCapability = (typeof NATIVE_MAIN_DOCUMENT_CAPABILITIES)[number];

const MAIN_DOCUMENT_CAPABILITY_SET = new Set<string>(NATIVE_MAIN_DOCUMENT_CAPABILITIES);
const ACTION_CONTENT_CAPABILITY_SET = new Set<string>(NATIVE_ACTION_CONTENT_CAPABILITIES);
const MAX_MAIN_DOCUMENT_URLS = 8;

export const NATIVE_POLICY_DEFAULTS: Readonly<{
  allowedSchemes: readonly ("http" | "https")[];
  maxOutputBytes: number;
  enforcementMode: EnforcementMode;
}> = Object.freeze({
  allowedSchemes: Object.freeze(["https"] as ("http" | "https")[]),
  maxOutputBytes: 16_384,
  enforcementMode: "pre-request" as const,
});

export const NATIVE_OUTPUT_LIMITS = Object.freeze({
  minBytes: 128,
  maxBytes: 1_048_576,
});

export const NATIVE_MAIN_DOCUMENT_LIMITS = Object.freeze({
  maxUrls: MAX_MAIN_DOCUMENT_URLS,
  maxUrlLength: MAX_URL_LENGTH,
});

export interface NativePolicyInput {
  capabilities: readonly string[];
  allowedOrigins: readonly string[];
  blockedOrigins?: readonly string[];
  allowedSchemes?: readonly string[];
  maxOutputBytes?: number;
  /** Omission stays strict pre-request; action/content is an explicit trusted opt-in. */
  enforcementMode?: EnforcementMode;
  /** Explicit exact main-document URLs; only valid with read_main_document alone. */
  allowedMainDocumentUrls?: readonly string[];
}

export interface NormalizedNativePolicy {
  readonly capabilities: readonly NativeCapability[];
  readonly allowedOrigins: readonly string[];
  readonly blockedOrigins: readonly string[];
  readonly allowedSchemes: readonly ("http" | "https")[];
  readonly maxOutputBytes: number;
  readonly enforcementMode: EnforcementMode;
  readonly mainDocumentOnly: boolean;
  readonly allowedMainDocumentUrls: readonly string[];
}

export type PolicyParseResult =
  | { ok: true; policy: NormalizedNativePolicy }
  | { ok: false; code: "invalid_configuration" | "unsupported_capability"; issues: string[] };

export interface PolicyAllowed {
  allowed: true;
  normalizedUrl: string;
  origin: string;
}

export interface PolicyDenied {
  allowed: false;
  code: NativeErrorCode;
  message: string;
}

export type PolicyDecision = PolicyAllowed | PolicyDenied;

export type CapabilityDecision =
  | { allowed: true }
  | { allowed: false; code: "policy_denied" | "unsupported_capability"; message: string };

export interface EnforcementSupport {
  preRequestNavigation: boolean;
  preRequestRedirects: boolean;
  preRequestFrames: boolean;
  preRequestPopupInitial: boolean;
  historyDestinationCheck: boolean;
  popupOpenerVerification: boolean;
}

export type EnforcementKey = keyof EnforcementSupport;

export const NATIVE_ENFORCEMENT_DEFAULTS: EnforcementSupport = Object.freeze({
  preRequestNavigation: false,
  preRequestRedirects: false,
  preRequestFrames: false,
  preRequestPopupInitial: false,
  historyDestinationCheck: false,
  popupOpenerVerification: false,
});

const ENFORCEMENT_KEYS: readonly EnforcementKey[] = [
  "preRequestNavigation",
  "preRequestRedirects",
  "preRequestFrames",
  "preRequestPopupInitial",
  "historyDestinationCheck",
  "popupOpenerVerification",
];

/**
 * Explicit trusted action/content guarantees for the FR5 revision. These do not
 * claim pre-request/network isolation: browser-generated requests can reach
 * other origins before action/content checks run.
 */
export interface ActionContentEnforcementSupport {
  directNavigationPreDispatch: boolean;
  postNavigationOriginRevalidation: boolean;
  frameOriginRevalidation: boolean;
  contentReadOriginRevalidation: boolean;
  outputOriginRevalidation: boolean;
  refActionPreDispatch: boolean;
  refActionPostDispatch: boolean;
  rejectsHistoryDestinations: boolean;
  rejectsPopupAdoption: boolean;
  rejectsUnsupportedActions: boolean;
}

export type ActionContentEnforcementKey = keyof ActionContentEnforcementSupport;

export const NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS: readonly ActionContentEnforcementKey[] = Object.freeze([
  "directNavigationPreDispatch",
  "postNavigationOriginRevalidation",
  "frameOriginRevalidation",
  "contentReadOriginRevalidation",
  "outputOriginRevalidation",
  "refActionPreDispatch",
  "refActionPostDispatch",
  "rejectsHistoryDestinations",
  "rejectsPopupAdoption",
  "rejectsUnsupportedActions",
]);

export const NATIVE_ACTION_CONTENT_ENFORCEMENT_DEFAULTS: ActionContentEnforcementSupport = Object.freeze({
  directNavigationPreDispatch: false,
  postNavigationOriginRevalidation: false,
  frameOriginRevalidation: false,
  contentReadOriginRevalidation: false,
  outputOriginRevalidation: false,
  refActionPreDispatch: false,
  refActionPostDispatch: false,
  rejectsHistoryDestinations: false,
  rejectsPopupAdoption: false,
  rejectsUnsupportedActions: false,
});

export type RequestKind = "document" | "redirect" | "subframe" | "popup-initial";

export interface RequestPolicyInput {
  kind: RequestKind;
  url: string;
  openerOwned?: boolean;
}

interface ParsedOriginPattern {
  scheme: "http" | "https";
  wildcard: boolean;
  /** Explicit `https://*` public-web wildcard; never matches local/private/IP hosts. */
  anyPublic: boolean;
  host: string;
  port: number;
}

const HOST_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const ORIGIN_PATTERN = /^(https?):\/\/(\*\.)?([^/?#@:\s]+)(?::([0-9]{1,5}))?\/?$/i;
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultPort(scheme: "http" | "https"): number {
  return scheme === "https" ? 443 : 80;
}

function parseOriginPattern(raw: unknown): { normalized: string; parsed: ParsedOriginPattern } | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 255 || raw !== raw.trim()) return null;
  if (/^https:\/\/\*\/?$/i.test(raw)) {
    return {
      normalized: "https://*",
      parsed: { scheme: "https", wildcard: false, anyPublic: true, host: "*", port: 443 },
    };
  }
  const match = ORIGIN_PATTERN.exec(raw);
  if (!match?.[1] || !match[3]) return null;
  const scheme = match[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https") return null;
  const wildcard = match[2] === "*.";
  const host = match[3].toLowerCase();
  if (!HOST_PATTERN.test(host)) return null;
  if (wildcard && (!host.includes(".") || IPV4_PATTERN.test(host))) return null;
  const portText = match[4];
  const explicitPort = portText === undefined ? null : Number(portText);
  if (explicitPort !== null && (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65_535)) {
    return null;
  }
  const port = explicitPort ?? defaultPort(scheme);
  const normalized = `${scheme}://${wildcard ? "*." : ""}${host}${port === defaultPort(scheme) ? "" : `:${port}`}`;
  return { normalized, parsed: { scheme, wildcard, anyPublic: false, host, port } };
}

function normalizeOriginList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const patterns: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const pattern = parseOriginPattern(item);
    if (!pattern) return null;
    if (seen.has(pattern.normalized)) continue;
    seen.add(pattern.normalized);
    patterns.push(pattern.normalized);
  }
  return patterns;
}

function parseSchemeList(value: unknown): { schemes: ("http" | "https")[] } | null {
  if (!Array.isArray(value)) return null;
  const schemes: ("http" | "https")[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (item !== "http" && item !== "https") return null;
    if (seen.has(item)) continue;
    seen.add(item);
    schemes.push(item);
  }
  return { schemes };
}

/** Validate and normalize agent policy input fail-closed. */
export function normalizeNativePolicy(input: unknown): PolicyParseResult {
  if (!isRecord(input)) {
    return { ok: false, code: "invalid_configuration", issues: ["policy must be an object"] };
  }
  const issues: string[] = [];
  let unsupportedCapability = false;

  let enforcementMode: EnforcementMode = NATIVE_POLICY_DEFAULTS.enforcementMode;
  if (input.enforcementMode !== undefined) {
    if (input.enforcementMode === "pre-request" || input.enforcementMode === "action-content") {
      enforcementMode = input.enforcementMode;
    } else {
      issues.push("enforcementMode must be \"pre-request\" or \"action-content\"");
    }
  }

  const rawCapabilities = input.capabilities;
  const capabilities: NativeCapability[] = [];
  if (!Array.isArray(rawCapabilities)) {
    issues.push("capabilities must be an array");
  } else {
    const seen = new Set<string>();
    for (const item of rawCapabilities) {
      if (typeof item !== "string" || item.length === 0 || item.length > 64) {
        issues.push("capability must be a non-empty string");
        unsupportedCapability = true;
        continue;
      }
      if (!SUPPORTED_CAPABILITY_SET.has(item)) {
        unsupportedCapability = true;
        issues.push(
          UNSUPPORTED_CAPABILITY_SET.has(item)
            ? "capability is not supported by the native backend"
            : "capability is unknown and denied",
        );
        continue;
      }
      if (MAIN_DOCUMENT_CAPABILITY_SET.has(item)) {
        if (enforcementMode !== "action-content") {
          unsupportedCapability = true;
          issues.push("main-document read capability requires explicit action-content enforcement");
          continue;
        }
      } else if (enforcementMode === "action-content" && !ACTION_CONTENT_CAPABILITY_SET.has(item)) {
        unsupportedCapability = true;
        issues.push("capability is not supported in action/content enforcement mode");
        continue;
      }
      if (seen.has(item)) continue;
      seen.add(item);
      capabilities.push(item as NativeCapability);
    }
  }

  const rawAllowedOrigins = input.allowedOrigins;
  let allowedOrigins: string[] = [];
  if (rawAllowedOrigins === undefined) {
    issues.push("allowedOrigins is required");
  } else {
    const patterns = normalizeOriginList(rawAllowedOrigins);
    if (!patterns) {
      issues.push("invalid allowedOrigins pattern");
    } else {
      allowedOrigins = patterns;
    }
  }

  let blockedOrigins: string[] = [];
  if (input.blockedOrigins !== undefined) {
    const normalized = normalizeOriginList(input.blockedOrigins);
    if (!normalized) {
      issues.push("invalid blockedOrigins pattern");
    } else {
      blockedOrigins = normalized;
    }
  }

  let allowedSchemes: ("http" | "https")[] = [...NATIVE_POLICY_DEFAULTS.allowedSchemes];
  if (input.allowedSchemes !== undefined) {
    const normalized = parseSchemeList(input.allowedSchemes);
    if (!normalized) {
      issues.push("allowedSchemes may contain only http and https");
    } else {
      allowedSchemes = normalized.schemes;
    }
  }

  let maxOutputBytes = NATIVE_POLICY_DEFAULTS.maxOutputBytes;
  if (input.maxOutputBytes !== undefined) {
    if (
      typeof input.maxOutputBytes !== "number" ||
      !Number.isInteger(input.maxOutputBytes) ||
      input.maxOutputBytes < NATIVE_OUTPUT_LIMITS.minBytes ||
      input.maxOutputBytes > NATIVE_OUTPUT_LIMITS.maxBytes
    ) {
      issues.push("maxOutputBytes is outside the supported range");
    } else {
      maxOutputBytes = input.maxOutputBytes;
    }
  }

  const mainDocumentRequested = capabilities.includes("read_main_document");
  let allowedMainDocumentUrls: string[] = [];
  const rawMainDocumentUrls = input.allowedMainDocumentUrls;
  if (mainDocumentRequested) {
    if (capabilities.length !== 1) {
      unsupportedCapability = true;
      issues.push("main-document-only read mode does not allow other capabilities");
    }
    if (rawMainDocumentUrls === undefined) {
      issues.push("allowedMainDocumentUrls is required for main-document-only read mode");
    } else if (
      !Array.isArray(rawMainDocumentUrls) ||
      rawMainDocumentUrls.length === 0 ||
      rawMainDocumentUrls.length > MAX_MAIN_DOCUMENT_URLS
    ) {
      issues.push("allowedMainDocumentUrls must be a bounded non-empty array");
    } else {
      const seenUrls = new Set<string>();
      for (const rawUrl of rawMainDocumentUrls) {
        if (
          typeof rawUrl !== "string" ||
          rawUrl.length === 0 ||
          rawUrl.length > MAX_URL_LENGTH ||
          /[\u0000-\u0020\u007f]/.test(rawUrl) ||
          rawUrl.includes("\\")
        ) {
          issues.push("invalid allowedMainDocumentUrls entry");
          continue;
        }
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          issues.push("invalid allowedMainDocumentUrls entry");
          continue;
        }
        if (parsed.href !== rawUrl) {
          issues.push("allowedMainDocumentUrls entries must be exact normalized URLs");
          continue;
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          issues.push("invalid allowedMainDocumentUrls entry");
          continue;
        }
        if (parsed.username !== "" || parsed.password !== "") {
          issues.push("invalid allowedMainDocumentUrls entry");
          continue;
        }
        if (parsed.search !== "" || parsed.hash !== "") {
          issues.push("allowedMainDocumentUrls entries cannot include query strings or fragments");
          continue;
        }
        const scheme = parsed.protocol === "https:" ? "https" : "http";
        if (!allowedSchemes.includes(scheme)) {
          issues.push("allowedMainDocumentUrls entry scheme is not permitted");
          continue;
        }
        if (compiledMatches(blockedOrigins, parsed, scheme)) {
          issues.push("allowedMainDocumentUrls entry origin is blocked");
          continue;
        }
        if (!compiledMatches(allowedOrigins, parsed, scheme)) {
          issues.push("allowedMainDocumentUrls entry origin is not permitted");
          continue;
        }
        if (seenUrls.has(rawUrl)) continue;
        seenUrls.add(rawUrl);
        allowedMainDocumentUrls.push(rawUrl);
      }
    }
  } else if (rawMainDocumentUrls !== undefined) {
    if (!Array.isArray(rawMainDocumentUrls) || rawMainDocumentUrls.length > 0) {
      issues.push("allowedMainDocumentUrls requires the explicit read_main_document capability");
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      code: unsupportedCapability ? "unsupported_capability" : "invalid_configuration",
      issues,
    };
  }

  const mainDocumentOnly =
    capabilities.length === 1 && capabilities[0] === "read_main_document";
  const policy: NormalizedNativePolicy = {
    capabilities: Object.freeze([...capabilities]),
    allowedOrigins: Object.freeze([...allowedOrigins]),
    blockedOrigins: Object.freeze([...blockedOrigins]),
    allowedSchemes: Object.freeze([...allowedSchemes]),
    maxOutputBytes,
    enforcementMode,
    mainDocumentOnly,
    allowedMainDocumentUrls: Object.freeze([...allowedMainDocumentUrls]),
  };
  return { ok: true, policy: Object.freeze(policy) };
}

function matchesOrigin(pattern: ParsedOriginPattern, url: URL, scheme: "http" | "https"): boolean {
  if (pattern.scheme !== scheme) return false;
  const urlPort = url.port === "" ? defaultPort(scheme) : Number(url.port);
  if (pattern.port !== urlPort) return false;
  const host = url.hostname.toLowerCase();
  if (pattern.anyPublic) {
    // Public browsing only: explicit https, default port, public DNS host for
    // the default/typical port form (the check above already requires 443),
    // never IP literals or local/private names.
    if (scheme !== "https" || urlPort !== 443) return false;
    if (
      host.length === 0 ||
      host.length > 253 ||
      host.includes(":") ||
      host.startsWith("[") ||
      IPV4_PATTERN.test(host) ||
      !host.includes(".") ||
      !HOST_PATTERN.test(host) ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".lan") ||
      host.endsWith(".home.arpa")
    ) {
      return false;
    }
    return true;
  }
  if (!pattern.wildcard) return host === pattern.host;
  return host.length > pattern.host.length + 1 && host.endsWith(`.${pattern.host}`);
}

function compiledMatches(patterns: readonly string[], url: URL, scheme: "http" | "https"): boolean {
  for (const pattern of patterns) {
    const parsed = parseOriginPattern(pattern);
    if (parsed && matchesOrigin(parsed.parsed, url, scheme)) return true;
  }
  return false;
}

function denied(message = "Operation denied by policy"): PolicyDenied {
  return { allowed: false, code: "policy_denied", message };
}

function allowUrl(policy: NormalizedNativePolicy, rawUrl: unknown): PolicyDecision {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    return denied("URL is not permitted by policy");
  }
  if (/[\u0000-\u0020\u007f]/.test(rawUrl)) {
    return denied("URL is not permitted by policy");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return denied("URL is not permitted by policy");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return denied("URL scheme is not permitted by policy");
  }
  const scheme = url.protocol === "https:" ? "https" : "http";
  if (!policy.allowedSchemes.includes(scheme)) {
    return denied("URL scheme is not permitted by policy");
  }
  if (url.username !== "" || url.password !== "") {
    return denied("URL credentials are not permitted by policy");
  }
  if (compiledMatches(policy.blockedOrigins, url, scheme)) {
    return denied("URL origin is blocked by policy");
  }
  if (!compiledMatches(policy.allowedOrigins, url, scheme)) {
    return denied("URL origin is not permitted by policy");
  }
  return { allowed: true, normalizedUrl: url.toString(), origin: url.origin };
}

export function checkCapability(policy: NormalizedNativePolicy, capability: string): CapabilityDecision {
  if (!SUPPORTED_CAPABILITY_SET.has(capability)) {
    return {
      allowed: false,
      code: "policy_denied",
      message: "Capability is not supported by the native backend",
    };
  }
  if (!policy.capabilities.includes(capability as NativeCapability)) {
    return { allowed: false, code: "policy_denied", message: "Capability is not permitted by policy" };
  }
  return { allowed: true };
}

export function evaluateRequest(policy: NormalizedNativePolicy, input: unknown): PolicyDecision {
  if (!isRecord(input)) return denied("Request is not permitted by policy");
  const kind = input.kind;
  const url = input.url;
  if (kind === "document" || kind === "redirect") {
    const capability = checkCapability(policy, "navigate");
    if (!capability.allowed) return denied(capability.message);
    return allowUrl(policy, url);
  }
  if (kind === "subframe") {
    const capability = checkCapability(policy, "frames");
    if (!capability.allowed) return denied(capability.message);
    if (typeof url === "string" && INHERITED_ORIGIN_FRAME_URLS.has(url)) {
      return { allowed: true, normalizedUrl: url, origin: "null" };
    }
    return allowUrl(policy, url);
  }
  if (kind === "popup-initial") {
    if (input.openerOwned !== true) return denied("Popup opener is not an owned tab");
    const capability = checkCapability(policy, "popups");
    if (!capability.allowed) return denied(capability.message);
    return allowUrl(policy, url);
  }
  return denied("Request kind is not supported by policy");
}

export function evaluateNavigation(policy: NormalizedNativePolicy, url: unknown): PolicyDecision {
  return evaluateRequest(policy, { kind: "document", url });
}

/**
 * Check the current top-level document origin/scheme independently of whether
 * the agent may trigger navigation itself (for post-navigation reads/output).
 */
export function evaluateDocumentOrigin(policy: NormalizedNativePolicy, url: unknown): PolicyDecision {
  if (policy.capabilities.includes("navigate")) return evaluateNavigation(policy, url);
  const probeCapabilities: NativeCapability[] = [...policy.capabilities, "navigate"];
  const probePolicy: NormalizedNativePolicy = {
    ...policy,
    capabilities: Object.freeze(probeCapabilities),
  };
  return evaluateNavigation(probePolicy, url);
}

/**
 * Validate an exact policy-approved main document URL for main-document-only
 * read mode. Denials stay generic and never echo the URL or query string.
 */
export function evaluateMainDocumentUrl(
  policy: NormalizedNativePolicy,
  url: unknown,
): PolicyDecision {
  if (!policy.mainDocumentOnly) {
    return denied("Main-document-only read mode is not enabled");
  }
  if (
    typeof url !== "string" ||
    url.length === 0 ||
    url.length > MAX_URL_LENGTH ||
    /[\u0000-\u0020\u007f]/.test(url) ||
    url.includes("\\")
  ) {
    return denied("URL is not an approved main document");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return denied("URL is not an approved main document");
  }
  if (
    parsed.href !== url ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return denied("URL is not an approved main document");
  }
  if (!policy.allowedMainDocumentUrls.includes(url)) {
    return denied("URL is not an approved main document");
  }
  const allowed = allowUrl(policy, url);
  if (!allowed.allowed) return denied("URL is not an approved main document");
  return { allowed: true, normalizedUrl: url, origin: parsed.origin };
}

export interface PageContentOriginInput {
  url: unknown;
  frameUrls: unknown;
}

/**
 * Check the actual page URL and every relevant child-frame origin. Denied
 * decisions stay generic and never echo URLs, origins or query strings.
 */
export function evaluatePageContentOrigins(
  policy: NormalizedNativePolicy,
  input: unknown,
): PolicyDecision {
  if (!isRecord(input) || !Array.isArray(input.frameUrls)) {
    return denied("Page content is not permitted by policy");
  }
  const top = evaluateDocumentOrigin(policy, input.url);
  if (!top.allowed) return top;
  for (const frameUrl of input.frameUrls) {
    const decision = evaluateFrame(policy, frameUrl);
    if (!decision.allowed) return decision;
  }
  return top;
}

export function evaluateRedirect(policy: NormalizedNativePolicy, url: unknown): PolicyDecision {
  return evaluateRequest(policy, { kind: "redirect", url });
}

export function evaluateFrame(policy: NormalizedNativePolicy, url: unknown): PolicyDecision {
  return evaluateRequest(policy, { kind: "subframe", url });
}

export function evaluatePopup(
  policy: NormalizedNativePolicy,
  url: unknown,
  openerOwned: boolean,
): PolicyDecision {
  return evaluateRequest(policy, { kind: "popup-initial", url, openerOwned });
}

/** Pre-request enforcement the driver must declare before a strict policy may create a page. */
export function requiredEnforcement(
  policy: Pick<NormalizedNativePolicy, "capabilities"> & { enforcementMode?: EnforcementMode },
): EnforcementSupport {
  if ((policy.enforcementMode ?? "pre-request") === "action-content") {
    return {
      preRequestNavigation: false,
      preRequestRedirects: false,
      preRequestFrames: false,
      preRequestPopupInitial: false,
      historyDestinationCheck: false,
      popupOpenerVerification: false,
    };
  }
  return {
    preRequestNavigation: true,
    preRequestRedirects: true,
    preRequestFrames: true,
    preRequestPopupInitial: true,
    historyDestinationCheck: policy.capabilities.includes("history"),
    popupOpenerVerification: true,
  };
}

export function missingEnforcement(
  required: EnforcementSupport,
  support: Partial<EnforcementSupport> | undefined,
): EnforcementKey[] {
  const missing: EnforcementKey[] = [];
  for (const key of ENFORCEMENT_KEYS) {
    if (required[key] && support?.[key] !== true) missing.push(key);
  }
  return missing;
}

export function requiredActionContentEnforcement(
  _policy?: Pick<NormalizedNativePolicy, "capabilities" | "enforcementMode">,
): ActionContentEnforcementSupport {
  return {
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
  };
}

export function missingActionContentEnforcement(
  required: ActionContentEnforcementSupport,
  support: Partial<ActionContentEnforcementSupport> | undefined,
): ActionContentEnforcementKey[] {
  const missing: ActionContentEnforcementKey[] = [];
  for (const key of NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS) {
    if (required[key] && support?.[key] !== true) missing.push(key);
  }
  return missing;
}

export interface BoundedOutput {
  text: string;
  bytes: number;
  originalBytes: number;
  truncated: boolean;
  limitBytes: number;
}

/** Bound untrusted output by UTF-8 bytes without splitting a code point. */
export function boundOutput(policy: Pick<NormalizedNativePolicy, "maxOutputBytes">, content: unknown): BoundedOutput {
  if (typeof content !== "string") {
    throw new TypeError("output must be a string");
  }
  const limitBytes = policy.maxOutputBytes;
  const originalBytes = Buffer.byteLength(content, "utf8");
  if (originalBytes <= limitBytes) {
    return { text: content, bytes: originalBytes, originalBytes, truncated: false, limitBytes };
  }
  let text = "";
  let bytes = 0;
  for (const char of content) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > limitBytes) break;
    text += char;
    bytes += charBytes;
  }
  return { text, bytes, originalBytes, truncated: true, limitBytes };
}

export interface AgentNativeRequirements {
  agentId?: string;
  capabilities: readonly string[];
}

export interface AgentNativeAssessment {
  agentId: string;
  eligible: boolean;
  excluded: boolean;
  reasons: string[];
  unsupportedCapabilities: string[];
}

function safeLabel(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : fallback;
}

/** Exclude agents whose capabilities or enforcement support cannot be satisfied. */
export function assessNativeAgent(
  requirements: AgentNativeRequirements,
  support: Partial<EnforcementSupport> | undefined,
): AgentNativeAssessment {
  const raw: Record<string, unknown> = isRecord(requirements) ? requirements : {};
  const agentId = safeLabel(raw.agentId, "unknown");
  const reasons: string[] = [];
  const unsupportedCapabilities: string[] = [];
  const supportedCapabilities: NativeCapability[] = [];
  const seen = new Set<string>();
  const rawCapabilities = raw.capabilities;

  if (!Array.isArray(rawCapabilities)) {
    reasons.push("invalid_capabilities");
  } else {
    for (const item of rawCapabilities) {
      if (typeof item !== "string" || item.length === 0 || item.length > 64) {
        reasons.push("invalid_capabilities");
        continue;
      }
      if (seen.has(item)) continue;
      seen.add(item);
      if (!SUPPORTED_CAPABILITY_SET.has(item)) {
        unsupportedCapabilities.push(safeLabel(item, "invalid"));
        reasons.push("unsupported_capability");
        continue;
      }
      supportedCapabilities.push(item as NativeCapability);
    }
  }
  if (supportedCapabilities.length === 0 && !reasons.includes("invalid_capabilities")) {
    reasons.push("no_supported_capabilities");
  }
  if (unsupportedCapabilities.length > 0 && !reasons.includes("unsupported_capability")) {
    reasons.push("unsupported_capability");
  }
  const required = requiredEnforcement({ capabilities: supportedCapabilities });
  for (const key of missingEnforcement(required, support)) {
    reasons.push(`unsupported_enforcement:${key}`);
  }
  const uniqueReasons = [...new Set(reasons)];
  return {
    agentId,
    eligible: uniqueReasons.length === 0,
    excluded: uniqueReasons.length > 0,
    reasons: uniqueReasons,
    unsupportedCapabilities,
  };
}

export function partitionNativeAgents(
  agents: readonly AgentNativeRequirements[],
  support: Partial<EnforcementSupport> | undefined,
): { eligible: AgentNativeAssessment[]; excluded: AgentNativeAssessment[] } {
  const eligible: AgentNativeAssessment[] = [];
  const excluded: AgentNativeAssessment[] = [];
  for (const agent of agents) {
    const assessment = assessNativeAgent(agent, support);
    if (assessment.eligible) eligible.push(assessment);
    else excluded.push(assessment);
  }
  return { eligible, excluded };
}
