/**
 * pi-statusbar — custom pi footer.
 *
 * Same layout as pi's built-in footer, with one change: the left column of
 * line 2 shows generation speed, cache-hit share, and context usage instead of
 * token totals.
 *
 *   ~/code/pi-stuff (main)
 *   42.3 tok/s | 45.2% CH | 12.4%/200k             provider/model • high
 *   opencode: 5h 1% | wk 35% | m 17%
 *   <statuses set with ctx.ui.setStatus()>
 *
 * Line 1 (cwd, git branch, session name) and the right column of line 2
 * (provider, model, thinking level) keep pi's built-in behavior. Line 3 shows
 * the active provider's quota windows when it is OpenCode or Command Code.
 */
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  fetchProviderUsage,
  usageLabelFor,
  type ProviderUsage,
  type WindowUsage,
} from "./usage.ts";

type FooterFactory = NonNullable<Parameters<ExtensionContext["ui"]["setFooter"]>[0]>;
type Theme = Parameters<FooterFactory>[1];

/** Rough characters per token, used only for the live estimate while streaming. */
const CHARS_PER_TOKEN = 4;
/** Minimum time between footer repaints triggered by stream deltas. */
const RENDER_THROTTLE_MS = 250;
/**
 * Below this output size one buffered burst can yield a meaningless tok/s
 * (e.g. a 4-token reply that arrived in 12 ms); keep the previous value then.
 */
const MIN_TOKENS_FOR_SPEED = 16;
/** How long a provider quota snapshot stays fresh before it is refetched. */
const USAGE_TTL_MS = 60_000;

let ctxRef: ExtensionContext | undefined;
let requestRender: (() => void) | undefined;
let lastRenderRequest = 0;
/** Cache-read share of the latest prompt, in percent. */
let cacheHitRate: number | undefined;
/** Latest quota snapshot and the provider id it belongs to. */
let usageData: ProviderUsage | undefined;
let usageProvider: string | undefined;
let usageFetchedAt = 0;
let usageInFlight = false;
let usageTimer: ReturnType<typeof setInterval> | undefined;

const stream = {
  active: false,
  chars: 0,
  /** Output tokens reported by the provider mid-stream, when it reports any. */
  reportedTokens: 0,
  /** When the assistant request started; includes time to first token. */
  requestStartedAt: 0,
  firstDeltaAt: undefined as number | undefined,
  /** tok/s of the last completed assistant message. */
  lastSpeed: undefined as number | undefined,
};

function resetStream(): void {
  stream.active = false;
  stream.chars = 0;
  stream.reportedTokens = 0;
  stream.requestStartedAt = 0;
  stream.firstDeltaAt = undefined;
}

/** tok/s for the current message, or the last completed one when idle. */
function currentSpeed(): number | undefined {
  if (!stream.active || stream.firstDeltaAt === undefined) return stream.lastSpeed;
  const elapsed = (Date.now() - stream.firstDeltaAt) / 1000;
  if (elapsed < 0.25) return stream.lastSpeed;
  const tokens = stream.reportedTokens > 0 ? stream.reportedTokens : stream.chars / CHARS_PER_TOKEN;
  if (tokens <= 0) return stream.lastSpeed;
  return tokens / elapsed;
}

/** Cache-read share of a prompt: what pi's built-in footer shows as CH%. */
function cacheHitFromUsage(usage: AssistantMessage["usage"] | undefined): number | undefined {
  if (!usage) return undefined;
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  if (promptTokens <= 0) return undefined;
  return (usage.cacheRead / promptTokens) * 100;
}

/** Rebuild the cache-hit rate from an existing session (resume/reload). */
function cacheHitFromSession(ctx: ExtensionContext): number | undefined {
  let rate: number | undefined;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "message" && entry.message.role === "assistant") {
      const entryRate = cacheHitFromUsage(entry.message.usage);
      if (entryRate !== undefined) rate = entryRate;
    }
  }
  return rate;
}

function formatSpeed(speed: number | undefined): string {
  if (speed === undefined || !Number.isFinite(speed) || speed <= 0) return "—";
  return speed >= 100 ? speed.toFixed(0) : speed.toFixed(1);
}

/** Compact token counts, same thresholds as pi's built-in footer. */
function formatCount(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

/** Replace the home directory with ~, same behavior as pi's built-in footer. */
function formatCwd(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const separator = cwd.includes("\\") ? "\\" : "/";
  if (cwd === home) return "~";
  if (!cwd.startsWith(`${home}${separator}`)) return cwd;
  return `~${cwd.slice(home.length)}`;
}

function contextText(theme: Theme, ctx: ExtensionContext): string {
  const usage = ctx.getContextUsage();
  const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  const total = formatCount(contextWindow);
  const percent = usage?.percent;
  if (percent === null || percent === undefined) return theme.fg("dim", `?/${total}`);
  const text = `${percent.toFixed(1)}%/${total}`;
  if (percent > 90) return theme.fg("error", text);
  if (percent > 70) return theme.fg("warning", text);
  return theme.fg("dim", text);
}

function deltaLength(event: AssistantMessageEvent): number {
  switch (event.type) {
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta":
      return event.delta.length;
    default:
      return 0;
  }
}

/** Placeholder windows shown while the first quota request is in flight. */
function emptyUsage(label: string): ProviderUsage {
  const window: WindowUsage = { percent: undefined, limited: false };
  return { label, fiveHour: window, weekly: window, monthly: window };
}

function formatWindow(theme: Theme, label: string, window: WindowUsage): string {
  const name = theme.fg("dim", `${label} `);
  if (window.percent === undefined) return `${name}${theme.fg("dim", "—")}`;
  const percent = `${Math.round(window.percent)}%`;
  if (window.limited || window.percent >= 90) return `${name}${theme.fg("error", percent)}`;
  if (window.percent >= 70) return `${name}${theme.fg("warning", percent)}`;
  return `${name}${theme.fg("text", percent)}`;
}

function usageText(theme: Theme, usage: ProviderUsage): string {
  const windows = [
    formatWindow(theme, "5h", usage.fiveHour),
    formatWindow(theme, "wk", usage.weekly),
    formatWindow(theme, "m", usage.monthly),
  ];
  return `${theme.fg("dim", `${usage.label}:`)} ${windows.join(theme.fg("dim", " | "))}`;
}

/** Fetch the active provider's quota at most once per TTL (or on demand). */
function ensureUsage(ctx: ExtensionContext, force = false): void {
  const provider = ctx.model?.provider;
  const label = usageLabelFor(provider);
  if (!provider || !label) return;
  if (!force && usageProvider === provider && Date.now() - usageFetchedAt < USAGE_TTL_MS) return;
  if (usageInFlight) return;

  usageInFlight = true;
  const requested = provider;
  void fetchProviderUsage(provider)
    .then((data) => {
      // Drop a response that arrived after the session moved to another provider.
      if (ctxRef?.model?.provider !== requested) return;
      usageProvider = requested;
      usageData = data;
      usageFetchedAt = Date.now();
      requestRender?.();
    })
    .catch(() => {
      // A thrown fetch is still a completed attempt; cache the empty result so
      // the provider-switch retry in `finally` cannot spin.
      if (ctxRef?.model?.provider !== requested) return;
      usageProvider = requested;
      usageData = undefined;
      usageFetchedAt = Date.now();
      requestRender?.();
    })
    .finally(() => {
      usageInFlight = false;
      // The session may have switched providers mid-flight; fetch the new one.
      const current = ctxRef;
      if (current && current.model?.provider !== usageProvider) ensureUsage(current);
    });
}

function sanitizeStatus(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

const footer: FooterFactory = (tui, theme, footerData) => {
  requestRender = () => tui.requestRender();
  const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

  return {
    dispose() {
      unsubscribe();
      requestRender = undefined;
    },
    invalidate() {},
    render(width: number): string[] {
      const ctx = ctxRef;
      if (!ctx || width <= 0) return [];

      // Line 1: cwd, git branch, session name.
      let location = formatCwd(ctx.sessionManager.getCwd(), process.env.HOME || process.env.USERPROFILE);
      const branch = footerData.getGitBranch();
      if (branch) location += ` (${branch})`;
      const sessionName = ctx.sessionManager.getSessionName();
      if (sessionName) location += ` • ${sessionName}`;
      const locationLine = truncateToWidth(theme.fg("dim", location), width, theme.fg("dim", "..."));

      // Line 2, left: speed, cache hit rate, context usage.
      const cacheText =
        cacheHitRate === undefined ? "— CH" : `${cacheHitRate.toFixed(1)}% CH`;
      const left = `${theme.fg("dim", `${formatSpeed(currentSpeed())} tok/s`)}${theme.fg("dim", " | ")}${theme.fg("dim", cacheText)}${theme.fg("dim", " | ")}${contextText(theme, ctx)}`;

      // Line 2, right: provider, model, thinking level (built-in behavior).
      const model = ctx.model;
      const modelName = model?.id || "no-model";
      let right = modelName;
      if (model?.reasoning) {
        const thinking = ctx.thinkingLevel || "off";
        right = thinking === "off" ? `${modelName} • thinking off` : `${modelName} • ${thinking}`;
      }
      const rightWithProvider =
        model && footerData.getAvailableProviderCount() > 1 ? `(${model.provider}) ${right}` : right;

      const minPadding = 2;
      const leftWidth = visibleWidth(left);
      let rightSide = rightWithProvider;
      if (rightSide !== right && leftWidth + minPadding + visibleWidth(rightWithProvider) > width) {
        rightSide = right;
      }
      const rightWidth = visibleWidth(rightSide);

      let statsLine: string;
      if (leftWidth + minPadding + rightWidth <= width) {
        const padding = " ".repeat(width - leftWidth - rightWidth);
        statsLine = left + theme.fg("dim", padding + rightSide);
      } else {
        const availableForRight = width - leftWidth - minPadding;
        if (availableForRight > 0) {
          const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
          const truncatedWidth = visibleWidth(truncatedRight);
          const padding = " ".repeat(Math.max(0, width - leftWidth - truncatedWidth));
          statsLine = left + theme.fg("dim", padding + truncatedRight);
        } else {
          statsLine = truncateToWidth(left, width, theme.fg("dim", "..."));
        }
      }

      const lines = [locationLine, statsLine];

      // Line 3: quota windows for the provider in use, when it reports them.
      const usageLabel = usageLabelFor(ctx.model?.provider);
      if (usageLabel) {
        const usage =
          usageData && usageProvider === ctx.model?.provider
            ? usageData
            : emptyUsage(usageLabel);
        lines.push(truncateToWidth(usageText(theme, usage), width, theme.fg("dim", "...")));
      }

      // Statuses registered with ctx.ui.setStatus() keep their own trailing line.
      const statuses = footerData.getExtensionStatuses();
      if (statuses.size > 0) {
        const statusLine = Array.from(statuses.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, text]) => sanitizeStatus(text))
          .join(" ");
        lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "...")));
      }

      return lines;
    },
  };
};

export default function statusBar(pi: ExtensionAPI): void {
  const refresh = () => {
    const now = Date.now();
    if (now - lastRenderRequest < RENDER_THROTTLE_MS) return;
    lastRenderRequest = now;
    requestRender?.();
  };

  pi.on("session_start", (_event, ctx) => {
    ctxRef = ctx;
    stream.lastSpeed = undefined;
    cacheHitRate = cacheHitFromSession(ctx);
    resetStream();
    usageData = undefined;
    usageProvider = undefined;
    usageFetchedAt = 0;
    if (usageTimer) clearInterval(usageTimer);
    usageTimer = undefined;
    if (ctx.hasUI) {
      ctx.ui.setFooter(footer);
      ensureUsage(ctx, true);
      usageTimer = setInterval(() => {
        const current = ctxRef;
        if (current) ensureUsage(current);
      }, USAGE_TTL_MS);
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (usageTimer) clearInterval(usageTimer);
    usageTimer = undefined;
    // A quota request may still resolve after shutdown; drop the stale ctx so
    // its callbacks never touch a replaced session.
    ctxRef = undefined;
    if (ctx.hasUI) ctx.ui.setFooter(undefined);
  });

  pi.on("message_start", (event, ctx) => {
    ctxRef = ctx;
    if (event.message.role !== "assistant") return;
    resetStream();
    stream.active = true;
    stream.requestStartedAt = Date.now();
  });

  pi.on("message_update", (event, ctx) => {
    ctxRef = ctx;
    if (event.message.role !== "assistant") return;
    const chunk = event.assistantMessageEvent;
    const chars = deltaLength(chunk);
    if (chars > 0) {
      stream.chars += chars;
      stream.firstDeltaAt ??= Date.now();
    }
    const reported = "partial" in chunk ? (chunk.partial.usage?.output ?? 0) : 0;
    if (reported > 0) stream.reportedTokens = reported;
    refresh();
  });

  pi.on("message_end", (event, ctx) => {
    ctxRef = ctx;
    if (event.message.role !== "assistant") return;
    const usage = event.message.usage;
    const tokens = usage?.output ?? 0;
    const hitRate = cacheHitFromUsage(usage);
    if (hitRate !== undefined) cacheHitRate = hitRate;
    if (tokens >= MIN_TOKENS_FOR_SPEED) {
      const endedAt = Date.now();
      // Providers that deliver the whole response in one burst (or replay a
      // cached turn) leave too small a delta window; fall back to the request
      // duration so the number stays meaningful.
      let startedAt = stream.firstDeltaAt ?? stream.requestStartedAt;
      if (endedAt - startedAt < 50 && stream.requestStartedAt > 0) startedAt = stream.requestStartedAt;
      if (startedAt > 0) stream.lastSpeed = tokens / Math.max((endedAt - startedAt) / 1000, 0.001);
    }
    resetStream();
    requestRender?.();
    ensureUsage(ctx);
  });

  pi.on("agent_end", (_event, ctx) => {
    resetStream();
    requestRender?.();
    ensureUsage(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    ctxRef = ctx;
    requestRender?.();
    ensureUsage(ctx, true);
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    ctxRef = ctx;
    requestRender?.();
  });
}
