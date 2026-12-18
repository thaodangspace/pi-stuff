/**
 * Agent-side configuration for browser subagents.
 *
 * The package is loaded globally but only activates in a pi-interactive-subagents child
 * (`PI_INTERACTIVE_SUBAGENT=1`) whose agent definition opts in with `browser:` or
 * `memory:`. No browser config means no MCP server and no memory tools, so
 * ordinary delegated agents keep their existing behaviour.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

import { normalizeNativePolicy } from "./native/policy.ts";

export const SESSION_COLORS = [
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
] as const;

export type SessionColor = (typeof SESSION_COLORS)[number];

export const BROWSER_BACKENDS = ["mcp", "native"] as const;

export type BrowserBackend = (typeof BROWSER_BACKENDS)[number];

export const NATIVE_BACKEND_BLOCKED_REASON =
  "native browser backend is blocked in this local-only phase: live qualification gates have not passed";

export interface MemoryConfig {
  enabled: boolean;
  dir: string;
  maxIndexBytes: number;
  maxReadBytes: number;
  maxWriteBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  maxPromptBytes: number;
}

/**
 * Explicit per-agent native policy request. Connection details, destinations,
 * executable paths and secrets are never accepted here; they must come from a
 * trusted application-provided runtime binding.
 */
export interface BrowserNativeConfig {
  readonly enforcementMode: "action-content";
  readonly capabilities: readonly string[];
  readonly allowedMainDocumentUrls?: readonly string[];
  readonly allowedSchemes?: readonly string[];
  readonly maxOutputBytes?: number;
}

export interface BrowserConfig {
  /** Selected backend; omission resolves to "mcp"; null means an invalid selection. */
  backend?: BrowserBackend | null;
  serverName: string;
  command: string;
  args: string[];
  token: string | null;
  /** Set when the token file or browser config is unusable. */
  error: string | null;
  profileDirName: string | null;
  /** User data dir of a Chrome instance this agent must start before connecting. */
  chromeUserDataDir: string | null;
  sessionName: string;
  sessionColor: SessionColor | null;
  background: boolean;
  resumeSession: boolean;
  allowedOrigins: string[];
  blockedOrigins: string[];
  outputDir: string | null;
  /** Close the Chrome tabs opened by this run when the turn settles. */
  closeOnSettle: boolean;
  /** Directory the proxy watches for close requests; null without a run dir. */
  controlDir: string | null;
  timeoutSeconds: number;
  /** Parsed explicit native policy request; null unless backend native with a valid block. */
  native?: BrowserNativeConfig | null;
  /** Redacted validation error for browser.native; null when valid or absent. */
  nativeError?: string | null;
}

export interface LoadedAgent {
  agentName: string;
  agentFile: string;
  agentDir: string;
  runId: string | null;
  childId: string | null;
  memory: MemoryConfig;
  browser: BrowserConfig | null;
  /** Explicit tools allowlist from agent frontmatter (empty when omitted). */
  toolAllowlist?: readonly string[];
  warnings: string[];
}

export interface LoadAgentOptions {
  env?: NodeJS.ProcessEnv;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneLine(value: string, maxLength = 160): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function integerValue(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) continue;
    items.push(trimmed);
  }
  return items;
}

function stringList(value: unknown, separator: RegExp): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(separator)
      : [];
  const items: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) continue;
    items.push(trimmed);
  }
  return [...new Set(items)];
}

export function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function realOrResolved(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

/** Read the Playwright extension token from a user-owned 0600 file. */
export function readTokenFile(filePath: string): { ok: true; token: string } | { ok: false; error: string } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { ok: false, error: `token file does not exist: ${filePath}` };
  }
  if (!stat.isFile()) return { ok: false, error: `token path is not a regular file: ${filePath}` };
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    return { ok: false, error: `token file must not be group/world accessible; run: chmod 600 ${filePath}` };
  }
  if (stat.size > 4096) return { ok: false, error: `token file is larger than 4 KiB: ${filePath}` };
  let token: string;
  try {
    token = fs.readFileSync(filePath, "utf8").trim();
  } catch (error) {
    return { ok: false, error: `cannot read token file: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (token.length === 0) return { ok: false, error: `token file is empty: ${filePath}` };
  if (/[\u0000-\u001f\u007f]/.test(token)) return { ok: false, error: `token file contains control characters: ${filePath}` };
  return { ok: true, token };
}

function parseMemoryConfig(
  raw: unknown,
  agentDir: string,
  enabledByDefault: boolean,
  warnings: string[],
): MemoryConfig {
  const defaults: MemoryConfig = {
    enabled: enabledByDefault,
    dir: path.join(agentDir, "memory"),
    maxIndexBytes: 8 * 1024,
    maxReadBytes: 32 * 1024,
    maxWriteBytes: 8 * 1024,
    maxFileBytes: 256 * 1024,
    maxFiles: 200,
    maxPromptBytes: 12 * 1024,
  };

  if (raw === false) return { ...defaults, enabled: false };
  if (typeof raw === "string") {
    const dir = expandHome(raw);
    const resolved = path.isAbsolute(dir) ? dir : path.resolve(agentDir, dir);
    if (!isInside(agentDir, resolved)) {
      warnings.push(`memory.dir must stay inside ${agentDir}; memory disabled`);
      return { ...defaults, enabled: false };
    }
    return { ...defaults, dir: resolved };
  }
  if (!isRecord(raw)) return defaults;

  let dir = defaults.dir;
  const rawDir = stringValue(raw.dir);
  if (rawDir) {
    const expanded = expandHome(rawDir);
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(agentDir, expanded);
    if (!isInside(agentDir, resolved)) {
      warnings.push(`memory.dir must stay inside ${agentDir}; memory disabled`);
      return { ...defaults, enabled: false };
    }
    dir = resolved;
  }

  return {
    enabled: booleanValue(raw.enabled, enabledByDefault),
    dir,
    maxIndexBytes: integerValue(raw.maxIndexBytes, defaults.maxIndexBytes, 1024, 64 * 1024),
    maxReadBytes: integerValue(raw.maxReadBytes, defaults.maxReadBytes, 1024, 256 * 1024),
    maxWriteBytes: integerValue(raw.maxWriteBytes, defaults.maxWriteBytes, 256, 64 * 1024),
    maxFileBytes: integerValue(raw.maxFileBytes, defaults.maxFileBytes, 4096, 4 * 1024 * 1024),
    maxFiles: integerValue(raw.maxFiles, defaults.maxFiles, 1, 1000),
    maxPromptBytes: integerValue(raw.maxPromptBytes, defaults.maxPromptBytes, 1024, 64 * 1024),
  };
}

function parseSessionColor(value: string | undefined, warnings: string[]): SessionColor | null {
  if (!value) return null;
  if ((SESSION_COLORS as readonly string[]).includes(value)) return value as SessionColor;
  warnings.push(`browser.sessionColor must be one of ${SESSION_COLORS.join(", ")}; ignoring`);
  return null;
}

function parseBrowserBackend(
  value: unknown,
  present: boolean,
): { backend: BrowserBackend | null; error: string | null } {
  if (!present || value === undefined) return { backend: "mcp", error: null };
  if (value === "mcp" || value === "native") return { backend: value, error: null };
  return { backend: null, error: 'browser.backend must be "mcp" or "native"' };
}

export function resolveBrowserBackend(browser: BrowserConfig): BrowserBackend | null {
  return browser.backend === undefined ? "mcp" : browser.backend;
}

function parseChromeUserDataDir(value: unknown, warnings: string[]): string | null {
  const raw = stringValue(value);
  if (!raw) return null;
  const expanded = expandHome(raw);
  if (/[\u0000-\u001f\u007f]/.test(expanded)) {
    warnings.push("browser.chromeUserDataDir contains control characters; ignoring");
    return null;
  }
  if (!path.isAbsolute(expanded)) {
    warnings.push("browser.chromeUserDataDir must be an absolute path or start with ~/; ignoring");
    return null;
  }
  return expanded;
}

const NATIVE_CONFIG_KEYS = new Set([
  "enforcementMode",
  "capabilities",
  "allowedMainDocumentUrls",
  "allowedSchemes",
  "maxOutputBytes",
]);

const NATIVE_FORBIDDEN_BROWSER_KEYS = new Set([
  "ssh",
  "sshCommand",
  "sshTarget",
  "sshKey",
  "remoteNodePath",
  "remoteDebugPort",
  "remoteHost",
  "remoteUser",
  "target",
  "destination",
  "host",
  "hostname",
  "port",
  "connect",
  "command",
  "args",
  "shell",
  "program",
  "binary",
  "executable",
  "executablePath",
  "secret",
  "secrets",
  "password",
  "passphrase",
  "privateKey",
  "token",
  "tokenEnv",
  "apiKey",
  "credentials",
]);

function safeStringList(value: unknown, maxItems: number, maxLength: number): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) return null;
  const items: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.length === 0 ||
      item.length > maxLength ||
      /[\u0000-\u001f\u007f]/.test(item)
    ) {
      return null;
    }
    items.push(item);
  }
  return items;
}

function parseBrowserNativeConfig(
  raw: unknown,
  origins: {
    allowedOrigins: readonly string[];
    blockedOrigins: readonly string[];
  },
): { config: BrowserNativeConfig | null; error: string | null } {
  if (raw === undefined) return { config: null, error: null };
  if (!isRecord(raw)) {
    return { config: null, error: "browser.native configuration is invalid: expected an object" };
  }
  if (Object.keys(raw).some((key) => !NATIVE_CONFIG_KEYS.has(key))) {
    return {
      config: null,
      error: "browser.native configuration is invalid: only explicit policy fields are allowed",
    };
  }
  if (raw.enforcementMode !== "action-content") {
    return {
      config: null,
      error: 'browser.native.enforcementMode must be explicitly "action-content"',
    };
  }
  const capabilities = safeStringList(raw.capabilities, 64, 64);
  if (!capabilities) {
    return {
      config: null,
      error: "browser.native.capabilities must be a non-empty bounded string array",
    };
  }

  let allowedMainDocumentUrls: string[] | undefined;
  if (raw.allowedMainDocumentUrls !== undefined) {
    const urls = safeStringList(raw.allowedMainDocumentUrls, 8, 2048);
    if (!urls) {
      return {
        config: null,
        error: "browser.native.allowedMainDocumentUrls must be a non-empty bounded string array",
      };
    }
    allowedMainDocumentUrls = urls;
  }

  let allowedSchemes: string[] | undefined;
  if (raw.allowedSchemes !== undefined) {
    const schemes = safeStringList(raw.allowedSchemes, 2, 8);
    if (!schemes || schemes.some((scheme) => scheme !== "http" && scheme !== "https")) {
      return {
        config: null,
        error: "browser.native.allowedSchemes may contain only http and https",
      };
    }
    allowedSchemes = schemes;
  }

  let maxOutputBytes: number | undefined;
  if (raw.maxOutputBytes !== undefined) {
    if (
      typeof raw.maxOutputBytes !== "number" ||
      !Number.isInteger(raw.maxOutputBytes) ||
      raw.maxOutputBytes < 128 ||
      raw.maxOutputBytes > 1_048_576
    ) {
      return {
        config: null,
        error: "browser.native.maxOutputBytes is outside the supported range",
      };
    }
    maxOutputBytes = raw.maxOutputBytes;
  }

  if (origins.allowedOrigins.length === 0) {
    return {
      config: null,
      error: "browser.native requires explicit non-empty browser.allowedOrigins",
    };
  }

  const normalized = normalizeNativePolicy({
    enforcementMode: "action-content",
    capabilities,
    allowedOrigins: [...origins.allowedOrigins],
    blockedOrigins: [...origins.blockedOrigins],
    ...(allowedSchemes === undefined ? {} : { allowedSchemes }),
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
    ...(allowedMainDocumentUrls === undefined
      ? {}
      : { allowedMainDocumentUrls: [...allowedMainDocumentUrls] }),
  });
  if (!normalized.ok) {
    const issue = normalized.issues[0] ?? "policy is invalid";
    return {
      config: null,
      error: `browser.native configuration is invalid: ${issue}`,
    };
  }

  return {
    config: Object.freeze({
      enforcementMode: "action-content" as const,
      capabilities: Object.freeze([...capabilities]),
      ...(allowedMainDocumentUrls === undefined
        ? {}
        : { allowedMainDocumentUrls: Object.freeze([...allowedMainDocumentUrls]) }),
      ...(allowedSchemes === undefined
        ? {}
        : { allowedSchemes: Object.freeze([...allowedSchemes]) }),
      ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
    }),
    error: null,
  };
}

function parseBrowserConfig(
  raw: unknown,
  input: {
    agentName: string;
    agentDir: string;
    runDir: string | null;
    childId: string | null;
    warnings: string[];
  },
): BrowserConfig | null {
  if (raw === false || raw === undefined || raw === null) return null;
  if (raw !== true && !isRecord(raw)) {
    input.warnings.push("browser must be an object or true; browser disabled");
    return null;
  }
  const value = isRecord(raw) ? raw : {};
  const { agentName, agentDir, runDir, childId, warnings } = input;
  const backendSelection = parseBrowserBackend(
    value.backend,
    Object.prototype.hasOwnProperty.call(value, "backend"),
  );
  const backend = backendSelection.backend;
  const isMcp = backend === "mcp";

  let serverName = stringValue(value.serverName) ?? "browser";
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(serverName)) {
    warnings.push("browser.serverName must be 1-48 lowercase letters, digits, - or _; using browser");
    serverName = "browser";
  }
  const command = stringValue(value.command) ?? "npx";
  const configuredArgs = Array.isArray(value.args) ? stringArray(value.args) : null;
  const args = configuredArgs ?? ["-y", "@playwright/mcp@latest"];

  let token: string | null = null;
  let error: string | null = null;
  if (isMcp) {
    if (value.tokenEnv !== undefined) {
      warnings.push("browser.tokenEnv is not supported; use browser.tokenFile with mode 0600");
    }

    const rawTokenFile = stringValue(value.tokenFile);
    if (!rawTokenFile) {
      error = "browser.tokenFile is required";
    } else {
      const expanded = expandHome(rawTokenFile);
      const tokenFile = path.isAbsolute(expanded) ? expanded : path.resolve(agentDir, expanded);
      if (isInside(agentDir, tokenFile)) {
        warnings.push("browser.tokenFile should live outside the agent directory, for example ~/.pi/agent/secrets/");
      }
      const read = readTokenFile(tokenFile);
      if (read.ok) token = read.token;
      else error = read.error;
    }
  } else {
    error = backend === "native" ? NATIVE_BACKEND_BLOCKED_REASON : backendSelection.error;
  }

  const profileDirName = oneLine(stringValue(value.profileDirName) ?? "", 64) || null;
  const chromeUserDataDir = isMcp ? parseChromeUserDataDir(value.chromeUserDataDir, warnings) : null;
  const resumeSession = isMcp ? booleanValue(value.resumeSession, false) : false;
  const defaultSessionName = resumeSession
    ? `pi-ia-${agentName}`
    : `pi-ia-${agentName}${childId ? `-${childId.slice(0, 8)}` : ""}`;
  const sessionName = oneLine(stringValue(value.sessionName) ?? defaultSessionName, 80) || defaultSessionName;

  const outputSubdir = stringValue(value.outputSubdir) ?? "browser";
  let outputDir: string | null = null;
  if (runDir) {
    if (path.isAbsolute(outputSubdir) || outputSubdir.split(/[\\/]/).includes("..")) {
      warnings.push("browser.outputSubdir must be a relative path without ..; using browser");
      outputDir = path.join(runDir, "browser");
    } else {
      outputDir = path.join(runDir, outputSubdir);
    }
  }

  if (isMcp && resumeSession) {
    warnings.push(
      "browser.resumeSession needs a @playwright/mcp that supports --resume-session; 0.0.86 rejects the flag",
    );
  }

  const closeOnSettle = isMcp ? booleanValue(value.closeOnSettle, true) : false;
  const controlDir = isMcp && runDir ? path.join(runDir, "browser-control") : null;
  if (isMcp && closeOnSettle && !controlDir) {
    warnings.push("browser.closeOnSettle needs PI_INTERACTIVE_SUBAGENT_RUN_DIR; tabs are not closed when the turn settles");
  }

  const allowedOrigins = stringList(value.allowedOrigins, /[;,]/);
  const blockedOrigins = stringList(value.blockedOrigins, /[;,]/);
  let native: BrowserNativeConfig | null = null;
  let nativeError: string | null = null;

  if (backend === "native") {
    const forbidden = Object.keys(value).find((key) => NATIVE_FORBIDDEN_BROWSER_KEYS.has(key));
    if (forbidden !== undefined) {
      nativeError = "browser.native configuration cannot set connection, executable, or secret fields";
    } else {
      const parsedNative = parseBrowserNativeConfig(value.native, { allowedOrigins, blockedOrigins });
      native = parsedNative.config;
      nativeError = parsedNative.error;
    }
    if (nativeError !== null) {
      error = nativeError;
    } else {
      error = NATIVE_BACKEND_BLOCKED_REASON;
    }
  } else if (value.native !== undefined && backend !== null) {
    warnings.push("browser.native is ignored unless browser.backend is native");
  }

  return {
    backend,
    serverName,
    command,
    args,
    token,
    error,
    profileDirName,
    chromeUserDataDir,
    sessionName,
    sessionColor: parseSessionColor(stringValue(value.sessionColor), warnings),
    background: booleanValue(value.background, true),
    resumeSession,
    allowedOrigins,
    blockedOrigins,
    outputDir,
    closeOnSettle,
    controlDir,
    timeoutSeconds: integerValue(value.timeoutSeconds, 120, 10, 3600),
    native,
    nativeError,
  };
}

/**
 * Load the current child's agent config. Returns null for the parent session,
 * for non-delegated pi sessions, and for agents that do not opt into browser or
 * memory. A returned config may still contain `browser.error` when the agent
 * opted in but the token file is missing or unsafe.
 */
export function loadAgentConfig(options: LoadAgentOptions = {}): LoadedAgent | null {
  const env = options.env ?? process.env;
  if ((env.PI_INTERACTIVE_SUBAGENT ?? env.PI_HC_SUBAGENT) !== "1") return null;

  const rawAgentFile = stringValue(env.PI_INTERACTIVE_SUBAGENT_AGENT_FILE ?? env.PI_HC_AGENT_FILE);
  if (!rawAgentFile) return null;

  const agentFile = path.resolve(rawAgentFile);
  let content: string;
  try {
    content = fs.readFileSync(agentFile, "utf8");
  } catch {
    return null;
  }

  let frontmatter: Record<string, unknown> = {};
  try {
    const parsed = parseFrontmatter<Record<string, unknown>>(content.replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
    frontmatter = parsed.frontmatter ?? {};
  } catch {
    // A malformed agent file is pi-interactive-subagents' problem; do not add noise here.
    return null;
  }

  const dirName = path.basename(agentFile) === "index.md" ? path.basename(path.dirname(agentFile)) : null;
  const fallbackName = dirName ?? path.basename(agentFile, ".md");
  const agentName = stringValue(env.PI_INTERACTIVE_SUBAGENT_AGENT ?? env.PI_HC_AGENT)
    ?? stringValue(frontmatter.name) ?? fallbackName;
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(agentName)) return null;

  const parentDir = path.dirname(agentFile);
  const agentDir = dirName ? realOrResolved(parentDir) : path.join(realOrResolved(parentDir), agentName);

  const hasBrowser =
    frontmatter.browser !== undefined && frontmatter.browser !== false && frontmatter.browser !== null;
  const hasMemory = frontmatter.memory !== undefined && frontmatter.memory !== false;
  if (!hasBrowser && !hasMemory) return null;

  const warnings: string[] = [];
  const runDirRaw = stringValue(env.PI_INTERACTIVE_SUBAGENT_RUN_DIR ?? env.PI_HC_RUN_DIR);
  const runDir = runDirRaw ? path.resolve(runDirRaw) : null;
  const childId = stringValue(env.PI_INTERACTIVE_SUBAGENT_CHILD_ID ?? env.PI_HC_CHILD_ID) ?? null;
  const runId = stringValue(env.PI_INTERACTIVE_SUBAGENT_RUN_ID ?? env.PI_HC_RUN_ID) ?? null;

  const memory = parseMemoryConfig(frontmatter.memory, agentDir, hasBrowser || hasMemory, warnings);
  const browser = parseBrowserConfig(frontmatter.browser, {
    agentName,
    agentDir,
    runDir,
    childId,
    warnings,
  });

  // A `tools` allowlist is forwarded to `pi --tools`; if it is present it must
  // include the capability tools this extension registers.
  const toolList = stringList(frontmatter.tools, /,/);
  if (toolList.length > 0) {
    const allows = (pattern: string): boolean =>
      toolList.some((tool) => tool === "*" || tool === pattern || (pattern.endsWith("*") && tool.startsWith(pattern.slice(0, -1))));
    if (memory.enabled && !allows("agent_memory_*")) {
      warnings.push("agent tools do not include agent_memory_*; memory tools will be filtered out by --tools");
    }
    if (browser && resolveBrowserBackend(browser) === "mcp" && !allows(`mcp__${browser.serverName}__*`)) {
      warnings.push(
        `agent tools do not include mcp__${browser.serverName}__*; browser tools will be filtered out by --tools`,
      );
    }
  }

  return {
    agentName,
    agentFile,
    agentDir,
    runId,
    childId,
    memory,
    browser,
    toolAllowlist: Object.freeze([...toolList]),
    warnings: warnings.map((warning) => oneLine(warning)),
  };
}
