/**
 * Native browser tool definitions (Phase 4, unregistered).
 *
 * Model-facing adapters over NativeSession. Every action is validated again in
 * trusted session code, stays on public Playwright locator/page APIs, uses
 * bounded timeouts and output, and never implicitly submits, evaluates model
 * JavaScript or transfers files. Registration is performed only by the
 * native-only child runtime for explicitly granted capabilities.
 */
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";

import type { OwnedTabInfo } from "./ownership.ts";
import {
  checkCapability,
  type NativeErrorCode,
} from "./policy.ts";
import {
  serializeMainDocumentPayload,
  type MainDocumentLink,
} from "./main-document.ts";
import {
  NATIVE_ACTION_DEFAULTS,
  NATIVE_WAIT_STATES,
  NativeSessionError,
  sessionErrorCode,
  type NativeSession,
  type NativeWaitState,
  type SnapshotContinueRequest,
  type SnapshotRequest,
} from "./session.ts";
import type { SnapshotResult } from "./snapshot.ts";

export const NATIVE_TOOL_NAMES = Object.freeze([
  "browser_open",
  "browser_back",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_press",
  "browser_scroll",
  "browser_wait",
  "browser_tabs",
  "browser_close",
  "browser_screenshot",
] as const);

export const MAIN_DOCUMENT_TOOL_NAME = "browser_read_main_document" as const;

export type NativeToolName = (typeof NATIVE_TOOL_NAMES)[number] | typeof MAIN_DOCUMENT_TOOL_NAME;

export interface NativeToolError {
  code: NativeErrorCode;
  message: string;
  recovery: string;
}

export interface NativeTabInfo {
  id: string;
  state: string;
  generation: number;
  openerTabId: string | null;
  active: boolean;
}

export interface NativeToolDetails {
  status: "ok" | "error";
  tabId: string | null;
  operation?: NativeToolName;
  generation?: number;
  ref?: string;
  state?: NativeWaitState;
  key?: string;
  deltaX?: number;
  deltaY?: number;
  snapshotId?: string;
  text?: string;
  bytes?: number;
  truncated?: boolean;
  nextCursor?: string | null;
  action?: "list" | "open" | "select";
  activeTabId?: string | null;
  tabs?: NativeTabInfo[];
  tab?: NativeTabInfo;
  closeStatus?: "closed" | "already_closed";
  selected?: number;
  mimeType?: "image/png";
  fullPage?: boolean;
  scope?: "main-document-only";
  links?: MainDocumentLink[];
  error?: NativeToolError;
}

export interface NativeToolDefinition {
  name: NativeToolName;
  label: string;
  description: string;
  parameters: TSchema;
  execute(
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<NativeToolDetails>>;
}

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_URL_LENGTH = 8_192;
const MAX_ROOT_REF_LENGTH = 64;
const MAX_CURSOR_LENGTH = 128;

const RECOVERY: Readonly<Record<NativeErrorCode, string>> = Object.freeze({
  invalid_configuration: "Check the tool arguments against the schema and policy before retrying.",
  policy_denied: "Do not retry this denied operation; use only allowed origins/capabilities or stop.",
  unsupported_capability: "Stop; this capability is not supported by the native backend.",
  unsupported_enforcement: "Stop; the driver cannot enforce this operation safely.",
  ownership_lost: "Do not target this tab; list owned tabs with browser_tabs and use only owned IDs.",
  connection_unavailable: "Report connection_unavailable and stop; do not open another profile.",
  outcome_unknown: "Do not replay the action; verify page state with a fresh snapshot or report blocked.",
  timeout: "Verify page state with a fresh snapshot before deciding whether to retry.",
  cancelled: "Operation was cancelled; do not replay it implicitly.",
  stale_ref: "Request a fresh browser_snapshot and use only its new refs or continuation cursor.",
  main_document_changed: "Re-read the approved main document from the start; do not reuse previous output.",
  unconfirmed_cleanup: "Report unconfirmed cleanup; do not retry close blindly.",
  unexpected_error: "Report the failure without replaying; inspect page state with a fresh snapshot.",
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string): NativeSessionError {
  return new NativeSessionError("invalid_configuration", message);
}

function requireParams(params: unknown): Record<string, unknown> {
  if (!isRecord(params)) throw invalid("Invalid tool arguments");
  return params;
}

function optionalTabId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !OPAQUE_ID_PATTERN.test(value)) {
    throw invalid("Invalid tab identifier");
  }
  return value;
}

function requiredTabId(value: unknown): string {
  const tabId = optionalTabId(value);
  if (tabId === undefined) throw invalid("Invalid tab identifier");
  return tabId;
}

function resultTabId(session: NativeSession, rawTabId: unknown): string | null {
  if (typeof rawTabId === "string" && OPAQUE_ID_PATTERN.test(rawTabId)) return rawTabId;
  if (rawTabId === undefined) return session.activeTabId;
  return null;
}

function requireActiveTabId(session: NativeSession, tabId: string | undefined): string {
  if (tabId !== undefined) return tabId;
  const active = session.activeTabId;
  if (typeof active !== "string" || !OPAQUE_ID_PATTERN.test(active)) {
    throw new NativeSessionError("ownership_lost", "No active owned tab");
  }
  return active;
}

function validateString(value: unknown, name: string, maxLength: number, minLength = 0): string {
  if (
    typeof value !== "string" ||
    value.length < minLength ||
    value.length > maxLength ||
    value.includes("\u0000")
  ) {
    throw invalid(`Invalid ${name}`);
  }
  return value;
}

function validateOptionalTimeout(value: unknown, field = "timeoutMs"): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > NATIVE_ACTION_DEFAULTS.maxTimeoutMs
  ) {
    throw invalid(`Invalid ${field}`);
  }
  return value;
}

function validateSnapshotTimeout(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 120_000
  ) {
    throw invalid("Invalid snapshot timeout");
  }
  return value;
}

function validateWaitState(value: unknown): NativeWaitState {
  if (value === undefined) return "visible";
  if (
    typeof value !== "string" ||
    !(NATIVE_WAIT_STATES as readonly string[]).includes(value)
  ) {
    throw invalid("Invalid wait condition");
  }
  return value as NativeWaitState;
}

function validateOptionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw invalid(`Invalid ${name}`);
  return value;
}

function validateOptionalScrollDelta(value: unknown): number {
  if (value === undefined) return 0;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    Math.abs(value) > NATIVE_ACTION_DEFAULTS.maxScrollDelta
  ) {
    throw invalid("Invalid scroll delta");
  }
  return value;
}

function requireSnapshotBudget(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 128 ||
    value > 1_048_576
  ) {
    throw invalid("Invalid snapshot output budget");
  }
  return value;
}

function requireSrcRef(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ROOT_REF_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw invalid("Invalid snapshot reference");
  }
  return value;
}

function tabInfo(session: NativeSession, tab: OwnedTabInfo): NativeTabInfo {
  return {
    id: tab.id,
    state: tab.state,
    generation: tab.generation,
    openerTabId: tab.openerTabId,
    active: tab.id === session.activeTabId,
  };
}

function okResult(details: NativeToolDetails): AgentToolResult<NativeToolDetails> {
  return {
    content: [{ type: "text", text: JSON.stringify(details) }],
    details,
  };
}

function errorResult(
  session: NativeSession,
  params: unknown,
  error: unknown,
): AgentToolResult<NativeToolDetails> {
  const rawTabId = isRecord(params) ? params.tabId : undefined;
  const tabId = resultTabId(session, rawTabId);
  const code = sessionErrorCode(error);
  const message =
    error instanceof NativeSessionError && error.message.length <= 256
      ? error.message
      : "Native tool operation failed";
  const details: NativeToolDetails = {
    status: "error",
    tabId,
    error: { code, message, recovery: RECOVERY[code] },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(details) }],
    details,
    isError: true,
  };
}

function snapshotContent(result: SnapshotResult): string {
  const meta = `snapshot=${result.snapshotId} tab=${result.tabId} generation=${result.generation} bytes=${result.bytes} truncated=${result.truncated}${result.nextCursor === null ? "" : ` nextCursor=${result.nextCursor}`}`;
  return `${meta}\n${result.text}`;
}

function snapshotDetails(
  operation: "browser_snapshot",
  result: SnapshotResult,
): NativeToolDetails {
  return {
    status: "ok",
    operation,
    tabId: result.tabId,
    generation: result.generation,
    snapshotId: result.snapshotId,
    text: result.text,
    bytes: result.bytes,
    truncated: result.truncated,
    nextCursor: result.nextCursor,
  };
}

const TabIdOptional = Type.Optional(
  Type.String({
    description: "Opaque owned tab ID; defaults to the active owned tab",
    minLength: 1,
    maxLength: 128,
    pattern: "^[A-Za-z0-9_-]+$",
  }),
);

const RefRequired = Type.String({
  description: "Visible snapshot reference from the current snapshot, for example r1",
  minLength: 1,
  maxLength: MAX_ROOT_REF_LENGTH,
});

const TimeoutOptional = Type.Optional(
  Type.Number({
    description: "Bounded operation timeout in milliseconds (default 5000, max 60000)",
    minimum: 1,
    maximum: NATIVE_ACTION_DEFAULTS.maxTimeoutMs,
  }),
);

const OpenParams = Type.Object({
  url: Type.String({
    description: "Approved absolute http(s) URL to open in an owned tab",
    minLength: 1,
    maxLength: MAX_URL_LENGTH,
  }),
  tabId: TabIdOptional,
});

const BackParams = Type.Object({
  tabId: TabIdOptional,
});

const SnapshotParams = Type.Object({
  tabId: TabIdOptional,
  rootRef: Type.Optional(
    Type.String({
      description: "Current visible ref whose subtree should be captured",
      minLength: 1,
      maxLength: MAX_ROOT_REF_LENGTH,
    }),
  ),
  interactive: Type.Optional(
    Type.Boolean({ description: "Keep only interactive controls plus frame/dialog context" }),
  ),
  maxBytes: Type.Optional(
    Type.Number({
      description: "Bounded UTF-8 output budget in bytes",
      minimum: 128,
      maximum: 1_048_576,
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Number({
      description: "Bounded snapshot timeout in milliseconds (default 5000, max 120000)",
      minimum: 1,
      maximum: 120_000,
    }),
  ),
  cursor: Type.Optional(
    Type.String({
      description: "Opaque continuation cursor from the same frozen snapshot",
      minLength: 1,
      maxLength: MAX_CURSOR_LENGTH,
    }),
  ),
});

const ClickParams = Type.Object({
  tabId: TabIdOptional,
  ref: RefRequired,
  timeoutMs: TimeoutOptional,
});

const TypeParams = Type.Object({
  tabId: TabIdOptional,
  ref: RefRequired,
  text: Type.String({
    description: "Text to fill into the control; never presses Enter or submits",
    maxLength: NATIVE_ACTION_DEFAULTS.maxTextChars,
  }),
  timeoutMs: TimeoutOptional,
});

const SelectParams = Type.Object({
  tabId: TabIdOptional,
  ref: RefRequired,
  values: Type.Array(
    Type.String({
      description: "Option value to select; never submits the form",
      minLength: 1,
      maxLength: NATIVE_ACTION_DEFAULTS.maxSelectOptionLength,
    }),
    {
      minItems: 1,
      maxItems: NATIVE_ACTION_DEFAULTS.maxSelectOptions,
    },
  ),
  timeoutMs: TimeoutOptional,
});

const PressParams = Type.Object({
  tabId: TabIdOptional,
  ref: Type.Optional(
    Type.String({
      description: "Optional current visible ref to focus before pressing",
      minLength: 1,
      maxLength: MAX_ROOT_REF_LENGTH,
    }),
  ),
  key: Type.String({
    description: "Validated key name; action/content mode accepts only PageUp, PageDown, Home, End, ArrowUp or ArrowDown (no modifiers, text entry, Enter, Tab or Escape). Strict/legacy mode accepts validated key combinations.",
    minLength: 1,
    maxLength: NATIVE_ACTION_DEFAULTS.maxKeyLength,
  }),
  timeoutMs: TimeoutOptional,
});

const ScrollParams = Type.Object({
  tabId: TabIdOptional,
  ref: Type.Optional(
    Type.String({
      description: "Current visible ref to scroll into view; required in action/content mode",
      minLength: 1,
      maxLength: MAX_ROOT_REF_LENGTH,
    }),
  ),
  deltaX: Type.Optional(
    Type.Number({
      description: "Bounded horizontal wheel delta (strict/legacy mode only; rejected in action/content mode)",
      minimum: -NATIVE_ACTION_DEFAULTS.maxScrollDelta,
      maximum: NATIVE_ACTION_DEFAULTS.maxScrollDelta,
    }),
  ),
  deltaY: Type.Optional(
    Type.Number({
      description: "Bounded vertical wheel delta (strict/legacy mode only; rejected in action/content mode)",
      minimum: -NATIVE_ACTION_DEFAULTS.maxScrollDelta,
      maximum: NATIVE_ACTION_DEFAULTS.maxScrollDelta,
    }),
  ),
  timeoutMs: TimeoutOptional,
});

const WaitParams = Type.Object({
  tabId: TabIdOptional,
  ref: RefRequired,
  state: Type.Optional(
    Type.Union([
      Type.Literal("attached"),
      Type.Literal("detached"),
      Type.Literal("visible"),
      Type.Literal("hidden"),
    ], { description: "Declared element state to wait for (default visible)" }),
  ),
  timeoutMs: TimeoutOptional,
});

const TabsParams = Type.Object({
  action: Type.Union(
    [Type.Literal("list"), Type.Literal("open"), Type.Literal("select")],
    { description: "List owned tabs, open a fresh owned tab, or select an owned tab" },
  ),
  tabId: TabIdOptional,
});

const CloseParams = Type.Object({
  tabId: Type.String({
    description: "Opaque ID of the owned tab to close",
    minLength: 1,
    maxLength: 128,
    pattern: "^[A-Za-z0-9_-]+$",
  }),
});

const ScreenshotParams = Type.Object({
  tabId: TabIdOptional,
  ref: Type.Optional(
    Type.String({
      description: "Optional current visible ref to restrict the screenshot to",
      minLength: 1,
      maxLength: MAX_ROOT_REF_LENGTH,
    }),
  ),
  timeoutMs: TimeoutOptional,
  fullPage: Type.Optional(
    Type.Boolean({ description: "Capture the full page within the output budget" }),
  ),
});

const MainDocumentParams = Type.Object({
  tabId: TabIdOptional,
  url: Type.Optional(
    Type.String({
      description: "Exact policy-approved main document URL to open before reading; omit to read the current approved page",
      minLength: 1,
      maxLength: MAX_URL_LENGTH,
    }),
  ),
});

function isMainDocumentOnlyPolicy(policy: NativeSession["policy"]): boolean {
  return policy.mainDocumentOnly === true;
}

/**
 * Main-document-only read tool. It exposes no selector, ref, cursor or action
 * parameters and returns bounded readable text plus verified public links; no
 * interaction, screenshot or snapshot fallback is available in this mode.
 */
export function createMainDocumentToolDefinition(session: NativeSession): NativeToolDefinition {
  return {
    name: MAIN_DOCUMENT_TOOL_NAME,
    label: "Browser Read Main Document",
    description:
      "Read bounded readable text and verified public links from the exact policy-approved main document of an owned tab only. Uses fixed main-frame CSS locators, ignores third-party frames without reading them, strips sensitive query parameters from links, and returns no refs. Never clicks, types, submits, evaluates scripts or captures screenshots.",
    parameters: MainDocumentParams,
    async execute(_toolCallId, params, signal) {
      try {
        const input = requireParams(params);
        for (const key of Object.keys(input)) {
          if (key !== "tabId" && key !== "url") throw invalid("Unexpected main document read argument");
        }
        const tabId = optionalTabId(input.tabId);
        const url =
          input.url === undefined ? undefined : validateString(input.url, "main document URL", MAX_URL_LENGTH, 1);
        if (!isMainDocumentOnlyPolicy(session.policy)) {
          throw new NativeSessionError("policy_denied", "Main-document-only read mode is not enabled");
        }
        const result = await session.readMainDocument({
          ...(tabId === undefined ? {} : { tabId }),
          ...(url === undefined ? {} : { url }),
          ...(signal === undefined ? {} : { signal }),
        });
        const payload = serializeMainDocumentPayload(
          result.source,
          result.text,
          result.links,
          result.truncated,
        );
        const details: NativeToolDetails = {
          status: "ok",
          operation: MAIN_DOCUMENT_TOOL_NAME,
          tabId: result.tabId,
          generation: result.generation,
          scope: "main-document-only",
          text: result.text,
          links: [...result.links],
          bytes: payload.bytes,
          truncated: result.truncated,
        };
        return {
          content: [{ type: "text", text: payload.payload }],
          details,
        };
      } catch (error) {
        return errorResult(session, params, error);
      }
    },
  };
}

export function createNativeToolDefinitions(session: NativeSession): NativeToolDefinition[] {
  if (isMainDocumentOnlyPolicy(session.policy)) {
    return [createMainDocumentToolDefinition(session)];
  }
  const definitions: NativeToolDefinition[] = [
    {
      name: "browser_open",
      label: "Browser Open",
      description:
        "Open an approved absolute http(s) URL in an owned tab after validating the destination.",
      parameters: OpenParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const url = validateString(input.url, "URL", MAX_URL_LENGTH, 1);
          if (!tabId && !session.activeTabId) {
            throw new NativeSessionError("ownership_lost", "No active owned tab");
          }
          const target = requireActiveTabId(session, tabId);
          const outcome = await session.navigate(target, url, signal ? { signal } : {});
          return okResult({
            status: "ok",
            operation: "browser_open",
            tabId: outcome.tabId,
            generation: outcome.generation,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_back",
      label: "Browser Back",
      description: "Go back one entry in an owned tab after validating the history destination.",
      parameters: BackParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const target = requireActiveTabId(session, tabId);
          const outcome = await session.back(target, signal ? { signal } : {});
          return okResult({
            status: "ok",
            operation: "browser_back",
            tabId: outcome.tabId,
            generation: outcome.generation,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_snapshot",
      label: "Browser Snapshot",
      description:
        "Capture a bounded compact snapshot with short refs, or continue a frozen snapshot with an opaque cursor.",
      parameters: SnapshotParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          if (input.cursor !== undefined) {
            if (
              input.rootRef !== undefined ||
              input.interactive !== undefined ||
              input.maxBytes !== undefined ||
              input.timeoutMs !== undefined
            ) {
              throw invalid("A continuation cursor cannot be combined with capture options");
            }
            const cursor = validateString(input.cursor, "cursor", MAX_CURSOR_LENGTH, 1);
            const request: SnapshotContinueRequest = {
              tabId,
              cursor,
              signal,
            };
            const result = await session.continueSnapshot(request);
            const details = snapshotDetails("browser_snapshot", result);
            return {
              content: [{ type: "text", text: snapshotContent(result) }],
              details,
            };
          }
          const rootRef =
            input.rootRef === undefined ? undefined : requireSrcRef(input.rootRef);
          const interactive = validateOptionalBoolean(input.interactive, "interactive filter");
          const maxBytes = requireSnapshotBudget(input.maxBytes);
          const timeoutMs = validateSnapshotTimeout(input.timeoutMs);
          const request: SnapshotRequest = {
            tabId,
            rootRef,
            interactive,
            maxBytes,
            timeoutMs,
            signal,
          };
          const result = await session.snapshot(request);
          const details = snapshotDetails("browser_snapshot", result);
          return {
            content: [{ type: "text", text: snapshotContent(result) }],
            details,
          };
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_click",
      label: "Browser Click",
      description:
        "Click a current snapshot ref in an owned tab. Explicit click only; no implicit submit or evaluation.",
      parameters: ClickParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const ref = requireSrcRef(input.ref);
          const timeoutMs = validateOptionalTimeout(input.timeoutMs);
          const outcome = await session.click({
            tabId,
            ref,
            timeoutMs,
            signal,
          });
          return okResult({
            status: "ok",
            operation: "browser_click",
            tabId: outcome.tabId,
            generation: outcome.generation,
            ref,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_type",
      label: "Browser Type",
      description:
        "Fill text into a current snapshot ref in an owned tab. Never presses Enter or submits.",
      parameters: TypeParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const ref = requireSrcRef(input.ref);
          const text = validateString(input.text, "text", NATIVE_ACTION_DEFAULTS.maxTextChars);
          const timeoutMs = validateOptionalTimeout(input.timeoutMs);
          const outcome = await session.type({
            tabId,
            ref,
            text,
            timeoutMs,
            signal,
          });
          return okResult({
            status: "ok",
            operation: "browser_type",
            tabId: outcome.tabId,
            generation: outcome.generation,
            ref,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_select",
      label: "Browser Select",
      description:
        "Select one or more option values on a current snapshot ref. Never submits the form.",
      parameters: SelectParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const ref = requireSrcRef(input.ref);
          if (!Array.isArray(input.values)) throw invalid("Invalid select options");
          const values: string[] = [];
          for (const value of input.values) {
            values.push(
              validateString(
                value,
                "select option",
                NATIVE_ACTION_DEFAULTS.maxSelectOptionLength,
                1,
              ),
            );
          }
          if (
            values.length === 0 ||
            values.length > NATIVE_ACTION_DEFAULTS.maxSelectOptions ||
            values.some((value) => /[\u0000-\u001f\u007f]/.test(value))
          ) {
            throw invalid("Invalid select options");
          }
          const timeoutMs = validateOptionalTimeout(input.timeoutMs);
          const outcome = await session.select({
            tabId,
            ref,
            values,
            timeoutMs,
            signal,
          });
          return okResult({
            status: "ok",
            operation: "browser_select",
            tabId: outcome.tabId,
            generation: outcome.generation,
            ref,
            selected: values.length,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_press",
      label: "Browser Press",
      description:
        "Press one validated key on an owned tab, optionally focusing a current snapshot ref first. In action/content mode only the non-editing scroll keys PageUp, PageDown, Home, End, ArrowUp and ArrowDown are accepted on a fresh snapshot state; text entry, Enter, Tab, Escape and modifiers are rejected.",
      parameters: PressParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const ref =
            input.ref === undefined ? undefined : requireSrcRef(input.ref);
          const key = validateString(
            input.key,
            "key",
            NATIVE_ACTION_DEFAULTS.maxKeyLength,
            1,
          );
          const timeoutMs = validateOptionalTimeout(input.timeoutMs);
          const outcome = await session.press({
            tabId,
            ref,
            key,
            timeoutMs,
            signal,
          });
          return okResult({
            status: "ok",
            operation: "browser_press",
            tabId: outcome.tabId,
            generation: outcome.generation,
            ...(ref === undefined ? {} : { ref }),
            key,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_scroll",
      label: "Browser Scroll",
      description:
        "Scroll an owned page. In action/content mode requires a current snapshot ref and scrolls it into view with a bounded ref-targeted locator action (never global wheel coordinates); strict/legacy mode accepts a bounded wheel delta.",
      parameters: ScrollParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const ref = input.ref === undefined ? undefined : requireSrcRef(input.ref);
          const deltaX = validateOptionalScrollDelta(input.deltaX);
          const deltaY = validateOptionalScrollDelta(input.deltaY);
          if (deltaX === 0 && deltaY === 0 && ref === undefined) {
            throw invalid("Invalid scroll delta");
          }
          const timeoutMs = validateOptionalTimeout(input.timeoutMs);
          const outcome = await session.scroll({
            tabId,
            ...(ref === undefined ? {} : { ref }),
            deltaX,
            deltaY,
            timeoutMs,
            signal,
          });
          return okResult({
            status: "ok",
            operation: "browser_scroll",
            tabId: outcome.tabId,
            generation: outcome.generation,
            ...(ref === undefined ? {} : { ref }),
            deltaX,
            deltaY,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_wait",
      label: "Browser Wait",
      description:
        "Wait boundedly for a declared element state on a current snapshot ref. No arbitrary scripts.",
      parameters: WaitParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const ref = requireSrcRef(input.ref);
          const state = validateWaitState(input.state);
          const timeoutMs = validateOptionalTimeout(input.timeoutMs);
          const outcome = await session.wait({
            tabId,
            ref,
            state,
            timeoutMs,
            signal,
          });
          return okResult({
            status: "ok",
            operation: "browser_wait",
            tabId: outcome.tabId,
            generation: outcome.generation,
            ref,
            state,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_tabs",
      label: "Browser Tabs",
      description: "List, open or select owned browser tabs by opaque ID.",
      parameters: TabsParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const action = input.action;
          if (action !== "list" && action !== "open" && action !== "select") {
            throw invalid("Invalid tabs action");
          }
          const tabId = optionalTabId(input.tabId);
          if (action === "list") {
            if (tabId !== undefined) throw invalid("tabId is not valid for tabs list");
            const decision = checkCapability(session.policy, "tabs");
            if (!decision.allowed) {
              throw new NativeSessionError("policy_denied", decision.message);
            }
            const tabs = session.ownedTabs().map((tab) => tabInfo(session, tab));
            const activeTabId = session.activeTabId;
            return okResult({
              status: "ok",
              operation: "browser_tabs",
              tabId: activeTabId,
              action,
              activeTabId,
              tabs,
            });
          }
          if (action === "open") {
            if (tabId !== undefined) throw invalid("tabId is not valid for tabs open");
            const opened = await session.openTab(signal ? { signal } : {});
            const summary = tabInfo(session, opened);
            return okResult({
              status: "ok",
              operation: "browser_tabs",
              tabId: opened.id,
              generation: opened.generation,
              action,
              activeTabId: session.activeTabId,
              tab: summary,
            });
          }
          if (tabId === undefined) throw invalid("tabId is required for tabs select");
          const outcome = await session.selectTab(tabId, signal ? { signal } : {});
          const found = session.ownedTabs().find((tab) => tab.id === outcome.tabId);
          if (!found) {
            throw new NativeSessionError("ownership_lost", "Owned tab is unavailable");
          }
          return okResult({
            status: "ok",
            operation: "browser_tabs",
            tabId: outcome.tabId,
            generation: outcome.generation,
            action,
            activeTabId: session.activeTabId,
            tab: tabInfo(session, found),
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_close",
      label: "Browser Close",
      description:
        "Close one verified owned tab by opaque ID. Never closes unowned or other-session tabs.",
      parameters: CloseParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = requiredTabId(input.tabId);
          const outcome = await session.closeTab(tabId, signal ? { signal } : {});
          return okResult({
            status: "ok",
            operation: "browser_close",
            tabId: outcome.tab.id,
            generation: outcome.tab.generation,
            closeStatus: outcome.status,
          });
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
    {
      name: "browser_screenshot",
      label: "Browser Screenshot",
      description:
        "Take an explicit bounded PNG screenshot of an owned page or current snapshot ref.",
      parameters: ScreenshotParams,
      async execute(_toolCallId, params, signal) {
        try {
          const input = requireParams(params);
          const tabId = optionalTabId(input.tabId);
          const ref = input.ref === undefined ? undefined : requireSrcRef(input.ref);
          const timeoutMs = validateOptionalTimeout(input.timeoutMs);
          const fullPage = validateOptionalBoolean(input.fullPage, "screenshot scope");
          const outcome = await session.screenshot({
            tabId,
            ref,
            timeoutMs,
            fullPage,
            signal,
          });
          const details: NativeToolDetails = {
            status: "ok",
            operation: "browser_screenshot",
            tabId: outcome.tabId,
            generation: outcome.generation,
            ...(outcome.ref === undefined ? {} : { ref: outcome.ref }),
            ...(fullPage === undefined ? {} : { fullPage }),
            mimeType: outcome.mimeType,
            bytes: outcome.bytes,
          };
          return {
            content: [
              { type: "text", text: JSON.stringify(details) },
              { type: "image", data: outcome.base64, mimeType: outcome.mimeType },
            ],
            details,
          };
        } catch (error) {
          return errorResult(session, params, error);
        }
      },
    },
  ];
  return definitions;
}

/** Register all native tools for a normal action/content session. */
export function registerNativeTools(pi: ExtensionAPI, session: NativeSession): void {
  for (const definition of createNativeToolDefinitions(session)) {
    pi.registerTool(definition);
  }
}
