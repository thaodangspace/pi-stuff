/**
 * Provider usage fetchers for the status bar's quota line.
 *
 * Supported providers:
 *   opencode-go  GET https://opencode.ai/zen/go/v1/usage
 *   commandcode  GET https://api.commandcode.ai/alpha/billing/credits
 *                GET https://api.commandcode.ai/alpha/usage/summary
 *
 * Both endpoints report already-metered percentages (or credit pairs that turn
 * into percentages), so this module only has to normalize them.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** One quota window; percent is 0-100 and `limited` comes from the provider. */
export interface WindowUsage {
  percent: number | undefined;
  limited: boolean;
}

export interface ProviderUsage {
  /** Human label shown before the windows, e.g. `opencode`. */
  label: string;
  fiveHour: WindowUsage;
  weekly: WindowUsage;
  monthly: WindowUsage;
}

const REQUEST_TIMEOUT_MS = 8_000;

/** Providers that can render the quota line. The key is the provider id. */
const PROVIDER_LABELS: Record<string, string> = {
  "opencode-go": "opencode",
  commandcode: "command-code",
};

export function usageLabelFor(provider: string | undefined): string | undefined {
  return provider ? PROVIDER_LABELS[provider] : undefined;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function percentValue(used: number | undefined, cap: number | undefined): number | undefined {
  if (used === undefined || cap === undefined || cap <= 0) return undefined;
  const percent = (used / cap) * 100;
  return Number.isFinite(percent) ? Math.max(0, percent) : undefined;
}

function credentialKey(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!isRecord(value)) return undefined;
  const type = value.type;
  if (type === "oauth") {
    const access = value.access;
    return typeof access === "string" && access.trim() ? access.trim() : undefined;
  }
  for (const field of ["key", "access", "apiKey"] as const) {
    const candidate = value[field];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function readAuthFile(path: string): JsonRecord | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function apiKeyFromFiles(files: readonly string[], providers: readonly string[]): string | undefined {
  for (const file of files) {
    const auth = readAuthFile(file);
    if (!auth) continue;
    for (const provider of providers) {
      const key = credentialKey(auth[provider]);
      if (key) return key;
    }
    // Legacy Command Code CLI shape: {"apiKey": "..."}.
    const legacy = credentialKey(auth.apiKey);
    if (legacy) return legacy;
  }
  return undefined;
}

function envKey(names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/** Resolve the OpenCode API key from env, pi's auth file, or the OpenCode CLI. */
export function opencodeApiKey(): string | undefined {
  return (
    envKey(["OPENCODE_API_KEY"]) ??
    apiKeyFromFiles(
      [join(agentDir(), "auth.json"), join(homedir(), ".local", "share", "opencode", "auth.json")],
      ["opencode-go", "opencode"],
    )
  );
}

/** Resolve the Command Code API key from env, its CLI, or pi's auth file. */
export function commandCodeApiKey(): string | undefined {
  return (
    envKey(["COMMAND_CODE_API_KEY", "COMMANDCODE_API_KEY"]) ??
    apiKeyFromFiles(
      [
        join(homedir(), ".commandcode", "auth.json"),
        join(agentDir(), "auth.json"),
      ],
      ["command-code", "commandcode"],
    )
  );
}

async function getJson(url: string, apiKey: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function emptyWindow(percent?: number, limited = false): WindowUsage {
  return { percent, limited };
}

/** `usage.rolling` → 5h, `usage.weekly` → wk, `usage.monthly` → m. */
export function parseOpencodeUsage(value: unknown): ProviderUsage | undefined {
  if (!isRecord(value) || !isRecord(value.usage)) return undefined;
  const usage = value.usage;

  const window = (key: string): WindowUsage => {
    const entry = usage[key];
    if (!isRecord(entry)) return emptyWindow();
    return emptyWindow(numberValue(entry.percent), entry.status === "rate-limited");
  };

  return { label: "opencode", fiveHour: window("rolling"), weekly: window("weekly"), monthly: window("monthly") };
}

function commandCodeWindowLimits(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined;
}

/** `credits.windowLimits.fiveHour/weekly` + spend-vs-pool for the month. */
export function parseCommandCodeUsage(creditsValue: unknown, summaryValue: unknown): ProviderUsage | undefined {
  if (!isRecord(creditsValue) || !isRecord(creditsValue.credits)) return undefined;
  const credits = creditsValue.credits;
  const limits = commandCodeWindowLimits(creditsValue.windowLimits);

  const window = (key: "fiveHour" | "weekly"): WindowUsage => {
    const entry = limits?.[key];
    if (!isRecord(entry)) return emptyWindow();
    return emptyWindow(
      percentValue(numberValue(entry.used), numberValue(entry.cap)),
      entry.exceeded === true,
    );
  };

  // Command Code exposes no monthly window; the billing-period spend against
  // the remaining credit pool (remaining + spent) is the monthly equivalent.
  const remainingParts = [
    numberValue(credits.monthlyCredits),
    numberValue(credits.purchasedCredits),
    numberValue(credits.freeCredits),
  ];
  const summedRemaining = remainingParts.some((part) => part !== undefined)
    ? remainingParts.reduce<number>((sum, part) => sum + (part ?? 0), 0)
    : undefined;
  const monthlyRemaining = numberValue(credits.remainingCredits) ?? summedRemaining;
  const spent = isRecord(summaryValue) ? numberValue(summaryValue.totalCost) : undefined;
  const monthlyPercent =
    monthlyRemaining === undefined || spent === undefined
      ? undefined
      : percentValue(spent, monthlyRemaining + spent);

  return {
    label: "command-code",
    fiveHour: window("fiveHour"),
    weekly: window("weekly"),
    monthly: emptyWindow(monthlyPercent),
  };
}

export async function fetchProviderUsage(provider: string): Promise<ProviderUsage | undefined> {
  switch (provider) {
    case "opencode-go": {
      const apiKey = opencodeApiKey();
      if (!apiKey) return undefined;
      return parseOpencodeUsage(await getJson("https://opencode.ai/zen/go/v1/usage", apiKey));
    }
    case "commandcode": {
      const apiKey = commandCodeApiKey();
      if (!apiKey) return undefined;
      const [credits, summary] = await Promise.all([
        getJson("https://api.commandcode.ai/alpha/billing/credits", apiKey),
        getJson("https://api.commandcode.ai/alpha/usage/summary", apiKey),
      ]);
      return parseCommandCodeUsage(credits, summary);
    }
    default:
      return undefined;
  }
}
