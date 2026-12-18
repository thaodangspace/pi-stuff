/**
 * Init-context bench: what a session declares to the model before the first turn.
 *
 * Every pi session records the assembled system prompt (`sections`) and the
 * tool declarations (`toolsAdded`) it sent, plus the real `usage.input` of the
 * first request. That is enough to answer the two questions this bench exists
 * for:
 *
 *   1. Which agent/tool is spending the init budget? (report, --tools)
 *   2. What will a *new* agent cost before I spawn it? (--agent)
 *
 * A browser child is dominated by MCP tool schemas, not by its instructions:
 * `@playwright/mcp` 0.0.86 declares 25 tools (~4.7k tokens) against ~1.6k of
 * system prompt. Trimming `tools:` in the agent frontmatter is therefore the
 * cheapest context win available, and this bench is how the trim is verified.
 *
 * Estimation is `chars / charsPerToken` (default 4) and is always reported next
 * to the measured `usage.input`, so the error stays visible instead of being
 * hidden behind a plausible-looking number. Exact token counts for the serialized
 * declarations/sections use the pinned tokenizer in `TOKENIZER`
 * (`gpt-tokenizer@4.1.2`, `o200k_base`).
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { encode as encodeO200kBase } from "gpt-tokenizer/encoding/o200k_base";

export const DEFAULT_CHARS_PER_TOKEN = 4;
export const DEFAULT_DAYS = 30;

/** Pinned tokenizer for exact counts reported next to the chars/4 estimator. */
export const TOKENIZER = {
  name: "gpt-tokenizer",
  version: "4.1.2",
  encoding: "o200k_base",
} as const;

export interface TokenizerPin {
  name: string;
  version: string;
  encoding: string;
}

export interface ToolSize {
  name: string;
  chars: number;
  /** Exact tokens of the serialized declaration, when computed. */
  tokens?: number;
}

export interface ExactTokenSummary {
  systemTokens: number;
  builtinTokens: number;
  /** Exact MCP tool tokens per server name (`mcp__<server>__<tool>`). */
  mcpTokens: Record<string, number>;
  totalTokens: number;
}

export interface SessionSample {
  file: string;
  /** Agent name from the run metadata, or "parent" for a top-level session. */
  label: string;
  mtimeMs: number;
  /** System-prompt section sizes in characters, as recorded by pi. */
  sections: Record<string, number>;
  tools: ToolSize[];
  /** Tool declarations in characters. */
  toolChars: number;
  /** Model tokens actually billed for the first request, when recorded. */
  actualInput: number | null;
  /** Estimated tokens of the user's first message, subtracted from actualInput. */
  userTokens: number;
  /** Exact tokens of the recorded system-prompt sections, when computed. */
  systemTokensExact?: number | null;
}

export interface LabelSummary {
  label: string;
  sessions: number;
  systemTokens: number;
  builtinTokens: number;
  /** MCP tool tokens per server name (`mcp__<server>__<tool>`). */
  mcpTokens: Record<string, number>;
  totalTokens: number;
  actualTokens: number | null;
  /** Exact token medians; null when the samples were built without exact counts. */
  exact: ExactTokenSummary | null;
}

export interface Snapshot {
  version: 1;
  generatedAt: string;
  charsPerToken: number;
  tokenizer?: TokenizerPin;
  /** Largest observed declaration per tool name, in characters. */
  tools: Record<string, number>;
  /** Largest observed declaration per tool name, in exact tokens. */
  toolTokens?: Record<string, number>;
  labels: LabelSummary[];
}

function round(value: number): number {
  return Math.round(value);
}

/** Exact token count with the pinned tokenizer (`o200k_base`). */
export function countTokensExact(text: string): number {
  return encodeO200kBase(text).length;
}

export function estimateTokens(chars: number, charsPerToken = DEFAULT_CHARS_PER_TOKEN): number {
  return round(chars / charsPerToken);
}

/** `mcp__<server>__<tool>` → server name; built-in tools return null. */
export function mcpServerOf(toolName: string): string | null {
  if (!toolName.startsWith("mcp__")) return null;
  const rest = toolName.slice("mcp__".length);
  const separator = rest.indexOf("__");
  return separator === -1 ? rest : rest.slice(0, separator);
}

/** Tool name or `*` pattern matches, the same way pi's `--tools` reads it. */
export function matchesToolPattern(toolName: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === toolName;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(toolName);
}

/**
 * pi's `--tools` semantics, which the agent frontmatter `tools:` list forwards:
 * a plain entry allowlists built-in/extension tools, while MCP tools stay kept
 * unless at least one entry starts with `mcp__` (docs/cli.md, "MCP tools").
 */
export function isToolAllowed(tools: readonly string[], toolName: string): boolean {
  const entries = tools.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (entries.length === 0) return true;

  const selectors = entries.filter((entry) => !entry.startsWith("+") && !entry.startsWith("-"));
  const additions = entries.filter((entry) => entry.startsWith("+")).map((entry) => entry.slice(1));
  const removals = entries.filter((entry) => entry.startsWith("-")).map((entry) => entry.slice(1));
  const matches = (patterns: string[]): boolean => patterns.some((pattern) => matchesToolPattern(toolName, pattern));

  if (matches(removals)) return false;
  if (matches(additions)) return true;

  if (toolName.startsWith("mcp__")) {
    const mcpSelectors = selectors.filter((entry) => entry.startsWith("mcp__"));
    // No `mcp__` entry means MCP tools are kept whatever the allowlist says.
    return mcpSelectors.length === 0 || matches(mcpSelectors);
  }

  const builtinSelectors = selectors.filter((entry) => !entry.startsWith("mcp__"));
  if (builtinSelectors.length === 0) return additions.length > 0;
  return matches(builtinSelectors);
}

function safeReadJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Concatenated text of a message content, used to size the first user turn. */
function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    const record = asRecord(part);
    if (!record) continue;
    const text = record.text;
    if (typeof text === "string") total += text.length;
    else total += JSON.stringify(record).length;
  }
  return total;
}

/**
 * Parse one session JSONL file. Returns null when the file has no recorded
 * system prompt (old sessions, aborted starts) — a session we cannot size is
 * not a sample.
 */
export function parseSession(file: string, label: string, charsPerToken = DEFAULT_CHARS_PER_TOKEN): SessionSample | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }

  let sections: Record<string, number> | null = null;
  let systemTokensExact: number | null = null;
  let tools: ToolSize[] = [];
  let firstUsage: Record<string, unknown> | null = null;
  let userChars: number | null = null;

  for (const line of raw.split("\n")) {
    if (line.length === 0) continue;
    // Cheap prefilter: the three roles we need always appear as a quoted value.
    if (!line.includes('"system"') && !line.includes('"assistant"') && !line.includes('"user"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const message = asRecord(asRecord(row)?.message);
    if (!message) continue;
    const role = message.role;
    if (role === "system" && sections === null) {
      const recorded = asRecord(message.sections) ?? {};
      sections = {};
      systemTokensExact = 0;
      for (const [key, value] of Object.entries(recorded)) {
        if (typeof value !== "string") continue;
        sections[key] = value.length;
        systemTokensExact += countTokensExact(value);
      }
      const declared = message.toolsAdded;
      if (Array.isArray(declared)) {
        tools = declared.flatMap((entry): ToolSize[] => {
          const record = asRecord(entry);
          const name = record?.name;
          if (!record || typeof name !== "string") return [];
          const serialized = JSON.stringify(record);
          return [{ name, chars: serialized.length, tokens: countTokensExact(serialized) }];
        });
      }
    } else if (role === "user" && userChars === null) {
      userChars = contentChars(message.content);
    } else if (role === "assistant" && firstUsage === null) {
      firstUsage = asRecord(message.usage) ?? {};
    }
    if (sections !== null && firstUsage !== null && userChars !== null) break;
  }

  if (sections === null) return null;
  const billed = firstUsage
    ? (numberValue(firstUsage.input) ?? 0) +
      (numberValue(firstUsage.cacheRead) ?? 0) +
      (numberValue(firstUsage.cacheWrite) ?? 0)
    : 0;
  const userTokens = Math.ceil((userChars ?? 0) / charsPerToken);

  return {
    file,
    label,
    mtimeMs: statSync(file).mtimeMs,
    sections,
    tools,
    toolChars: tools.reduce((sum, tool) => sum + tool.chars, 0),
    actualInput: billed > 0 ? billed : null,
    userTokens,
    systemTokensExact,
  };
}

export function totalTokens(sample: SessionSample, charsPerToken = DEFAULT_CHARS_PER_TOKEN): number {
  return estimateTokens(sample.toolChars + Object.values(sample.sections).reduce((sum, chars) => sum + chars, 0), charsPerToken);
}

/** Exact token total for one sample, or null when exact counts are incomplete. */
export function totalTokensExact(sample: SessionSample): number | null {
  const system = sample.systemTokensExact;
  if (typeof system !== "number") return null;
  let tools = 0;
  for (const tool of sample.tools) {
    if (typeof tool.tokens !== "number") return null;
    tools += tool.tokens;
  }
  return system + tools;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? round(((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2) : (sorted[middle] ?? 0);
}

export function summarizeLabel(label: string, samples: SessionSample[], cpt = DEFAULT_CHARS_PER_TOKEN): LabelSummary {
  const system: number[] = [];
  const builtin: number[] = [];
  const mcp: Record<string, number[]> = {};
  const total: number[] = [];
  const actual: number[] = [];
  const exactSystem: number[] = [];
  const exactBuiltin: number[] = [];
  const exactMcp: Record<string, number[]> = {};
  const exactTotal: number[] = [];
  let exactComplete = true;

  for (const sample of samples) {
    system.push(estimateTokens(Object.values(sample.sections).reduce((sum, chars) => sum + chars, 0), cpt));
    let builtinChars = 0;
    const perServer: Record<string, number> = {};
    for (const tool of sample.tools) {
      const server = mcpServerOf(tool.name);
      if (server === null) builtinChars += tool.chars;
      else perServer[server] = (perServer[server] ?? 0) + tool.chars;
    }
    builtin.push(estimateTokens(builtinChars, cpt));
    for (const [server, chars] of Object.entries(perServer)) (mcp[server] ??= []).push(estimateTokens(chars, cpt));
    total.push(totalTokens(sample, cpt));
    if (sample.actualInput !== null) actual.push(Math.max(0, sample.actualInput - sample.userTokens));

    const sampleExactTotal = totalTokensExact(sample);
    if (sampleExactTotal === null || typeof sample.systemTokensExact !== "number") {
      exactComplete = false;
      continue;
    }
    let exactBuiltinSample = 0;
    const exactPerServer: Record<string, number> = {};
    for (const tool of sample.tools) {
      const tokens = tool.tokens ?? 0;
      const server = mcpServerOf(tool.name);
      if (server === null) exactBuiltinSample += tokens;
      else exactPerServer[server] = (exactPerServer[server] ?? 0) + tokens;
    }
    exactSystem.push(sample.systemTokensExact);
    exactBuiltin.push(exactBuiltinSample);
    for (const [server, tokens] of Object.entries(exactPerServer)) (exactMcp[server] ??= []).push(tokens);
    exactTotal.push(sampleExactTotal);
  }

  return {
    label,
    sessions: samples.length,
    systemTokens: median(system),
    builtinTokens: median(builtin),
    mcpTokens: Object.fromEntries(Object.entries(mcp).map(([server, values]) => [server, median(values)])),
    totalTokens: median(total),
    actualTokens: actual.length === 0 ? null : median(actual),
    exact:
      exactComplete && exactSystem.length === samples.length && samples.length > 0
        ? {
            systemTokens: median(exactSystem),
            builtinTokens: median(exactBuiltin),
            mcpTokens: Object.fromEntries(Object.entries(exactMcp).map(([server, values]) => [server, median(values)])),
            totalTokens: median(exactTotal),
          }
        : null,
  };
}

export function summarize(samples: SessionSample[], cpt = DEFAULT_CHARS_PER_TOKEN): LabelSummary[] {
  const byLabel = new Map<string, SessionSample[]>();
  for (const sample of samples) {
    const list = byLabel.get(sample.label) ?? [];
    list.push(sample);
    byLabel.set(sample.label, list);
  }
  return [...byLabel.entries()]
    .map(([label, list]) => summarizeLabel(label, list, cpt))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

/** Largest observed declaration per tool name: the size a re-added tool costs. */
export function toolTable(samples: SessionSample[]): Record<string, number> {
  const table: Record<string, number> = {};
  for (const sample of samples) {
    for (const tool of sample.tools) table[tool.name] = Math.max(table[tool.name] ?? 0, tool.chars);
  }
  return table;
}

/** Largest observed exact token count per tool name, when every declaration carries one. */
export function toolTokenTable(samples: SessionSample[]): Record<string, number> {
  const table: Record<string, number> = {};
  const seen = new Set<string>();
  const incomplete = new Set<string>();
  for (const sample of samples) {
    for (const tool of sample.tools) {
      seen.add(tool.name);
      if (typeof tool.tokens !== "number") {
        incomplete.add(tool.name);
        continue;
      }
      table[tool.name] = Math.max(table[tool.name] ?? 0, tool.tokens);
    }
  }
  for (const name of seen) if (incomplete.has(name) || table[name] === undefined) delete table[name];
  return table;
}

export interface Projection {
  agentFile: string;
  bodyChars: number;
  declaredTools: string[];
  resolved: ToolSize[];
  unresolved: string[];
  /** Built-in/extension schema characters (read, grep, agent_memory_*, …). */
  builtinChars: number;
  /** MCP schema characters per server name. */
  mcpChars: Record<string, number>;
  /** `browser:` in frontmatter: without it no MCP server is registered at all. */
  browserEnabled: boolean;
  schemaChars: number;
  /** System prompt size estimate; the real one also carries rules/skills/docs. */
  totalChars: number;
  /** Exact tokens of the agent body (pinned tokenizer). */
  bodyTokens: number;
  /** Exact tokens of resolved schemas, or null when a tool has no exact measurement. */
  exactSchemaTokens: number | null;
  /** Exact projected total (schemas + body), or null when schemas are incomplete. */
  exactTotalTokens: number | null;
}

function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.startsWith("---\n")) return { frontmatter: "", body: normalized };
  const end = normalized.indexOf("\n---", 3);
  if (end === -1) return { frontmatter: "", body: normalized };
  const after = normalized.indexOf("\n", end + 1);
  return {
    frontmatter: normalized.slice(4, end),
    body: after === -1 ? "" : normalized.slice(after + 1),
  };
}

/** `tools:` entries from frontmatter, tolerating both block and inline lists. */
export function declaredTools(frontmatter: string): string[] {
  const lines = frontmatter.split("\n");
  const tools: string[] = [];
  let inBlock = false;
  let blockIndent = 0;
  for (const line of lines) {
    if (!inBlock) {
      const inline = /^tools:\s*\[(.*)\]\s*$/.exec(line);
      if (inline) {
        for (const item of (inline[1] ?? "").split(",")) {
          const value = item.trim().replace(/^["']|["']$/g, "");
          if (value.length > 0) tools.push(value);
        }
        continue;
      }
      if (/^tools:\s*$/.test(line)) {
        inBlock = true;
        blockIndent = 0;
      }
      continue;
    }
    if (line.trim().length === 0) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) break; // next top-level key
    blockIndent = blockIndent === 0 ? indent : blockIndent;
    const item = /^\s*-\s*(.+?)\s*$/.exec(line);
    if (item && indent === blockIndent) {
      const value = (item[1] ?? "").trim().replace(/^["']|["']$/g, "");
      if (value.length > 0) tools.push(value);
    }
  }
  return tools;
}

/**
 * Project the init cost of an agent file that has not run yet.
 *
 * Tool schemas come from `table` (measured declarations), so a tool the table
 * has never seen is reported as unresolved instead of silently costing zero.
 */
export function projectAgent(
  agentFile: string,
  table: Record<string, number>,
  cpt = DEFAULT_CHARS_PER_TOKEN,
  tokenTable: Record<string, number> = {},
): Projection {
  const content = readFileSync(agentFile, "utf8");
  const { frontmatter, body } = splitFrontmatter(content);
  const declared = declaredTools(frontmatter);

  // An agent without `browser:` never registers the MCP server, so its tools
  // cannot appear however broad the `tools:` list is.
  const browserEnabled = /^browser:[ \t]*(?!false|null)[^\n]*$/m.test(frontmatter);
  const resolved: ToolSize[] = [];
  const unresolved: string[] = [];
  for (const [name, chars] of Object.entries(table).sort((a, b) => b[1] - a[1])) {
    if (!browserEnabled && name.startsWith("mcp__")) continue;
    const allowed = declared.length === 0 || isToolAllowed(declared, name);
    if (!allowed) continue;
    const tokens = tokenTable[name];
    resolved.push(tokens === undefined ? { name, chars } : { name, chars, tokens });
  }
  // Patterns that match nothing measured are worth flagging: the agent will
  // request a tool the bench has no size for.
  for (const pattern of declared) {
    if (pattern.startsWith("+") || pattern.startsWith("-")) continue;
    if (!browserEnabled && pattern.startsWith("mcp__")) continue;
    if (!Object.keys(table).some((name) => matchesToolPattern(name, pattern))) unresolved.push(pattern);
  }

  const schemaChars = resolved.reduce((sum, tool) => sum + tool.chars, 0);
  const builtinChars = resolved
    .filter((tool) => mcpServerOf(tool.name) === null)
    .reduce((sum, tool) => sum + tool.chars, 0);
  const mcpChars: Record<string, number> = {};
  for (const tool of resolved) {
    const server = mcpServerOf(tool.name);
    if (server !== null) mcpChars[server] = (mcpChars[server] ?? 0) + tool.chars;
  }
  const bodyTokens = countTokensExact(body);
  let exactSchemaTokens: number | null = 0;
  for (const tool of resolved) {
    if (typeof tool.tokens !== "number") {
      exactSchemaTokens = null;
      break;
    }
    exactSchemaTokens += tool.tokens;
  }
  // The agent body is appended to a system prompt that already contains rules,
  // skills, docs and the agent catalog; that fixed part is reported separately
  // by `report`, not guessed here.
  return {
    agentFile,
    bodyChars: body.length,
    declaredTools: declared,
    resolved,
    unresolved,
    browserEnabled,
    builtinChars,
    mcpChars,
    schemaChars,
    totalChars: schemaChars + body.length,
    bodyTokens,
    exactSchemaTokens,
    exactTotalTokens: exactSchemaTokens === null ? null : exactSchemaTokens + bodyTokens,
  };
}

export function diffSnapshots(before: Snapshot, after: Snapshot, cpt = DEFAULT_CHARS_PER_TOKEN): string[] {
  const lines: string[] = [];
  const names = new Set([...Object.keys(before.tools), ...Object.keys(after.tools)]);
  for (const name of [...names].sort()) {
    const from = before.tools[name];
    const to = after.tools[name];
    if (from === to) continue;
    if (from === undefined) lines.push(`+ ${name} (${estimateTokens(to ?? 0, cpt)} tok)`);
    else if (to === undefined) lines.push(`- ${name} (${estimateTokens(from, cpt)} tok)`);
    else lines.push(`~ ${name} ${estimateTokens(from, cpt)} → ${estimateTokens(to, cpt)} tok`);
  }
  for (const label of after.labels) {
    const previous = before.labels.find((entry) => entry.label === label.label);
    if (!previous) {
      lines.push(`+ agent ${label.label}: ${label.totalTokens} tok init`);
      continue;
    }
    const delta = label.totalTokens - previous.totalTokens;
    if (delta !== 0) lines.push(`~ agent ${label.label}: ${previous.totalTokens} → ${label.totalTokens} tok (${delta > 0 ? "+" : ""}${delta})`);
  }
  return lines;
}

interface DiscoverOptions {
  sessionsDir?: string;
  runsDir?: string;
  days?: number;
  now?: number;
}

function recentFiles(dir: string, since: number, filter: (name: string) => boolean, depth = 0): string[] {
  if (depth > 3) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) files.push(...recentFiles(full, since, filter, depth + 1));
    else if (filter(entry) && stat.mtimeMs >= since) files.push(full);
  }
  return files;
}

/** Parent sessions and interactive child runs, labelled so the report reads per agent. */
export function discoverSamples(options: DiscoverOptions = {}, cpt = DEFAULT_CHARS_PER_TOKEN): SessionSample[] {
  const agentDir = process.env.PI_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
  const sessionsDir = options.sessionsDir ?? path.join(agentDir, "sessions");
  const runRoots = options.runsDir === undefined
    ? [path.join(agentDir, "interactive-subagents", "runs"), path.join(agentDir, "hc-subagents", "runs")]
    : [options.runsDir];
  const now = options.now ?? Date.now();
  const since = now - (options.days ?? DEFAULT_DAYS) * 86_400_000;

  const samples: SessionSample[] = [];
  for (const file of recentFiles(sessionsDir, since, (name) => name.endsWith(".jsonl"))) {
    const sample = parseSession(file, "parent", cpt);
    if (sample) samples.push(sample);
  }

  for (const root of runRoots) {
    let runs: string[];
    try {
      runs = readdirSync(root);
    } catch {
      continue;
    }
    for (const run of runs) {
      const runDir = path.join(root, run);
      const meta = asRecord(safeReadJson(path.join(runDir, "run.json"))) ?? {};
      const label = typeof meta.agent === "string" ? meta.agent : "child";
      for (const file of recentFiles(path.join(runDir, "sessions"), since, (name) => name.endsWith(".jsonl"))) {
        const sample = parseSession(file, label, cpt);
        if (sample) samples.push(sample);
      }
    }
  }
  return samples;
}

export function buildSnapshot(samples: SessionSample[], cpt = DEFAULT_CHARS_PER_TOKEN): Snapshot {
  const toolTokens = toolTokenTable(samples);
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    charsPerToken: cpt,
    tokenizer: { ...TOKENIZER },
    tools: toolTable(samples),
    ...(Object.keys(toolTokens).length === 0 ? {} : { toolTokens }),
    labels: summarize(samples, cpt),
  };
}

function pad(value: string | number, width: number): string {
  return String(value).padStart(width);
}

export function formatReport(labels: LabelSummary[]): string {
  const servers = [...new Set(labels.flatMap((label) => Object.keys(label.mcpTokens)))].sort();
  const hasExact = labels.some((label) => label.exact !== null);
  const header = [
    "agent",
    "n",
    "system",
    "builtin",
    ...servers.map((s) => `mcp:${s}`),
    "init",
    "measured",
    ...(hasExact ? ["exact"] : []),
  ];
  const rows = labels.map((label) => [
    label.label,
    label.sessions,
    label.systemTokens,
    label.builtinTokens,
    ...servers.map((server) => label.mcpTokens[server] ?? "-"),
    label.totalTokens,
    label.actualTokens ?? "-",
    ...(hasExact ? [label.exact?.totalTokens ?? "-"] : []),
  ]);
  const widths = header.map((cell, index) => Math.max(cell.length, ...rows.map((row) => String(row[index]).length)));
  const line = (cells: (string | number)[]) =>
    cells
      .map((cell, index) => (index === 0 ? String(cell).padEnd(widths[index] ?? 0) : pad(cell, widths[index] ?? 0)))
      .join("  ");
  return [line(header), ...rows.map(line)].join("\n");
}

export function formatTools(samples: SessionSample[], cpt = DEFAULT_CHARS_PER_TOKEN, limit = 40): string {
  const exact = toolTokenTable(samples);
  const table = Object.entries(toolTable(samples))
    .map(([name, chars]) => ({
      name,
      chars,
      tokens: estimateTokens(chars, cpt),
      exactTokens: exact[name] ?? null,
      server: mcpServerOf(name),
    }))
    .sort((a, b) => b.chars - a.chars)
    .slice(0, limit);
  const total = Object.values(toolTable(samples)).reduce((sum, chars) => sum + chars, 0);
  const totalExact = Object.values(exact).reduce((sum, tokens) => sum + tokens, 0);
  const header = ["tool", "server", "tok", ...(table.some((tool) => tool.exactTokens !== null) ? ["exact"] : [])];
  const rows = table.map((tool) => [
    tool.name,
    tool.server ?? "-",
    tool.tokens,
    ...(header.includes("exact") ? [tool.exactTokens ?? "-"] : []),
  ]);
  const widths = header.map((cell, index) => Math.max(cell.length, ...rows.map((row) => String(row[index]).length)));
  const line = (cells: (string | number)[]) =>
    cells
      .map((cell, index) => (index === 0 ? String(cell).padEnd(widths[index] ?? 0) : pad(cell, widths[index] ?? 0)))
      .join("  ");
  const exactSummary = Object.keys(exact).length === 0 ? "" : ` (exact ${totalExact} tok)`;
  return [...[line(header)], ...rows.map((row) => line(row)), "", `all declared tools: ${estimateTokens(total, cpt)} tok${exactSummary}`].join("\n");
}

export function formatProjection(projection: Projection, cpt = DEFAULT_CHARS_PER_TOKEN): string {
  const rows = projection.resolved.map((tool) => [tool.name, estimateTokens(tool.chars, cpt)]);
  const widths = [Math.max(4, ...rows.map((row) => String(row[0]).length)), 6];
  const line = (cells: (string | number)[]) =>
    `${String(cells[0]).padEnd(widths[0] ?? 0)}  ${pad(cells[1] ?? 0, widths[1] ?? 0)}`;
  const parts = [
    agentLabel(projection.agentFile),
    `declared tools: ${projection.declaredTools.length === 0 ? "(none — all tools)" : projection.declaredTools.join(", ")}`,
    "",
    ...rows.map(line),
    "",
    `builtin schemas ${estimateTokens(projection.builtinChars, cpt)} tok`,
    ...Object.entries(projection.mcpChars)
      .sort((a, b) => b[1] - a[1])
      .map(([server, chars]) => `mcp:${server} schemas ${estimateTokens(chars, cpt)} tok`),
    `agent body      ${estimateTokens(projection.bodyChars, cpt)} tok`,
    `projected       ${estimateTokens(projection.totalChars, cpt)} tok (before rules/skills/docs)`,
    ...(projection.exactTotalTokens === null
      ? []
      : [
          `exact schemas   ${projection.exactSchemaTokens ?? 0} tok`,
          `exact body      ${projection.bodyTokens} tok`,
          `exact projected ${projection.exactTotalTokens} tok (${TOKENIZER.encoding})`,
        ]),
  ];
  if (projection.unresolved.length > 0) {
    parts.push("", `no measured size for: ${projection.unresolved.join(", ")} — run an agent with them first`);
  }
  return parts.join("\n");
}

/** `reddit/index.md` → `reddit`, `architect.md` → `architect`. */
export function agentLabel(file: string): string {
  const base = path.basename(file);
  return base === "index.md" ? path.basename(path.dirname(file)) : base.replace(/\.md$/, "");
}

/**
 * One row per agent file: the "before adding agents" overview.
 *
 * `projected` comes from the file's own `tools:` list plus the largest measured
 * declaration per tool. Without a list the projection would have to assume every
 * tool the bench has ever seen, which overstates a child, so the column stays
 * empty unless a real session has been measured.
 */
export function formatAgentTable(
  projections: Projection[],
  labels: LabelSummary[] = [],
  cpt = DEFAULT_CHARS_PER_TOKEN,
): string {
  const measured = new Map(labels.map((label) => [label.label, label]));
  const hasExact = projections.some((projection) => projection.exactTotalTokens !== null);
  const header = [
    "agent",
    "mcp tools",
    "builtin",
    "mcp",
    "body",
    "projected",
    "measured",
    ...(hasExact ? ["exact"] : []),
  ];
  const rows = projections.map((projection) => {
    const label = measured.get(agentLabel(projection.agentFile));
    const hasList = projection.declaredTools.length > 0;
    return [
      agentLabel(projection.agentFile),
      projection.resolved.filter((tool) => mcpServerOf(tool.name) !== null).length,
      hasList ? estimateTokens(projection.builtinChars, cpt) : "-",
      hasList ? estimateTokens(projection.schemaChars - projection.builtinChars, cpt) : "-",
      estimateTokens(projection.bodyChars, cpt),
      hasList ? estimateTokens(projection.totalChars, cpt) : "-",
      label?.totalTokens ?? "-",
      ...(hasExact ? [projection.exactTotalTokens ?? "-"] : []),
    ];
  });
  const widths = header.map((cell, index) => Math.max(cell.length, ...rows.map((row) => String(row[index]).length)));
  const line = (cells: (string | number)[]) =>
    cells
      .map((cell, index) => (index === 0 ? String(cell).padEnd(widths[index] ?? 0) : pad(cell, widths[index] ?? 0)))
      .join("  ");
  const width = Math.max(...widths);
  return [
    line(header),
    ...rows.map((row) => line(row)),
    "",
    "projected = tools from the agent file, measured = median of real sessions".padEnd(width),
    `exact = pinned ${TOKENIZER.name}@${TOKENIZER.version} (${TOKENIZER.encoding})`.padEnd(width),
    "tool schemas and agent body only; rules/skills/docs and the agent catalog are separate".padEnd(width),
  ].join("\n");
}

/** Every agent definition under `dir`: `<name>/index.md` and `<name>.md`. */
export function discoverAgentFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries.sort()) {
    const full = path.join(dir, entry);
    try {
      if (statSync(full).isDirectory()) {
        const index = path.join(full, "index.md");
        if (statSync(index).isFile()) files.push(index);
      } else if (entry.endsWith(".md")) {
        files.push(full);
      }
    } catch {
      continue;
    }
  }
  return files;
}

interface CliOptions {
  mode: "report" | "tools" | "agent" | "agents" | "help";
  days: number;
  charsPerToken: number;
  limit: number;
  json: boolean;
  save: string | null;
  baseline: string | null;
  agentFile: string | null;
  agentsDir: string | null;
  label: string | null;
  sessionsDir: string | null;
  runsDir: string | null;
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    mode: "report",
    days: DEFAULT_DAYS,
    charsPerToken: DEFAULT_CHARS_PER_TOKEN,
    limit: 40,
    json: false,
    save: null,
    baseline: null,
    agentFile: null,
    agentsDir: null,
    label: null,
    sessionsDir: null,
    runsDir: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--tools":
        options.mode = "tools";
        break;
      case "--agent":
        options.mode = "agent";
        options.agentFile = next();
        break;
      case "--agents-dir":
        options.mode = "agents";
        options.agentsDir = next();
        break;
      case "--days":
        options.days = Number(next());
        break;
      case "--chars-per-token":
        options.charsPerToken = Number(next());
        break;
      case "--limit":
        options.limit = Number(next());
        break;
      case "--label":
        options.label = next();
        break;
      case "--json":
        options.json = true;
        break;
      case "--save":
        options.save = next();
        break;
      case "--baseline":
        options.baseline = next();
        break;
      case "--sessions":
        options.sessionsDir = next();
        break;
      case "--runs":
        options.runsDir = next();
        break;
      case "--help":
      case "-h":
        options.mode = "help";
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  for (const [name, value] of [
    ["--days", options.days],
    ["--chars-per-token", options.charsPerToken],
    ["--limit", options.limit],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  }
  return options;
}

const HELP = `Init-context bench for pi sessions and browser agents.

  node bench/context.ts                      # per-agent init cost (last 30 days)
  node bench/context.ts --tools              # per-tool schema cost
  node bench/context.ts --agent <index.md>   # projected init for one agent file
  node bench/context.ts --agents-dir <dir>   # projected init for every agent file
  node bench/context.ts --save before.json   # snapshot, then compare with:
  node bench/context.ts --baseline before.json

Options
  --days <n>              lookback window (default ${DEFAULT_DAYS})
  --label <name>          only samples from this agent (or "parent")
  --limit <n>             rows in --tools (default 40)
  --chars-per-token <n>   estimator divisor (default ${DEFAULT_CHARS_PER_TOKEN})
  --sessions <dir>        parent session dir (default ~/.pi/agent/sessions)
  --runs <dir>            child run directory (default: interactive-subagents/runs and legacy hc-subagents/runs under the agent dir)
  --json                  raw output
  --save <file>           write a snapshot
  --baseline <file>       diff against a snapshot

The estimator is chars / chars-per-token. "measured" is the real usage.input of
the first request minus the user message, so the estimator error stays visible.
The "exact" columns use ${TOKENIZER.name}@${TOKENIZER.version} (${TOKENIZER.encoding})
over the serialized tool declarations and recorded prompt sections.`;

function main(argv: string[]): number {
  const options = parseArgs(argv);
  if (options.mode === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }

  const cpt = options.charsPerToken;
  const samples = discoverSamples(
    {
      ...(options.sessionsDir === null ? {} : { sessionsDir: options.sessionsDir }),
      ...(options.runsDir === null ? {} : { runsDir: options.runsDir }),
      days: options.days,
    },
    cpt,
  );
  const scoped = options.label === null ? samples : samples.filter((sample) => sample.label === options.label);
  if (scoped.length === 0) {
    process.stderr.write(`no sessions in the last ${options.days} days${options.label ? ` for ${options.label}` : ""}\n`);
    return 1;
  }

  const snapshot = buildSnapshot(scoped, cpt);
  if (options.save) {
    writeFileSync(options.save, `${JSON.stringify(snapshot, null, 2)}\n`);
    process.stderr.write(`snapshot written: ${options.save}\n`);
  }

  if (options.mode === "agent") {
    if (options.agentFile === null) throw new Error("--agent needs a path");
    const projection = projectAgent(options.agentFile, snapshot.tools, cpt, snapshot.toolTokens ?? {});
    process.stdout.write(`${options.json ? JSON.stringify(projection, null, 2) : formatProjection(projection, cpt)}\n`);
    return 0;
  }

  if (options.mode === "agents") {
    if (options.agentsDir === null) throw new Error("--agents-dir needs a path");
    const files = discoverAgentFiles(options.agentsDir);
    if (files.length === 0) throw new Error(`no agent definitions under ${options.agentsDir}`);
    const projections = files.map((file) => projectAgent(file, snapshot.tools, cpt, snapshot.toolTokens ?? {}));
    process.stdout.write(
      `${options.json ? JSON.stringify(projections, null, 2) : formatAgentTable(projections, snapshot.labels, cpt)}\n`,
    );
    return 0;
  }

  if (options.mode === "tools") {
    process.stdout.write(`${options.json ? JSON.stringify(snapshot.tools, null, 2) : formatTools(scoped, cpt, options.limit)}\n`);
    return 0;
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(`${formatReport(snapshot.labels)}\n`);
  if (options.baseline) {
    const previous = safeReadJson(options.baseline) as Snapshot | null;
    if (!previous || previous.version !== 1) throw new Error(`not a bench snapshot: ${options.baseline}`);
    const lines = diffSnapshots(previous, snapshot, cpt);
    process.stdout.write(`\nvs ${options.baseline}:\n${lines.length === 0 ? "  (no change)" : lines.map((line) => `  ${line}`).join("\n")}\n`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
