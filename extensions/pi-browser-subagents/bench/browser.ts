/**
 * Phase 1 MCP baseline bench.
 *
 * The fixtures are synthetic and deterministic: each trial starts a fresh
 * local MCP stdio fixture server, returns the frozen @playwright/mcp 0.0.86
 * tool list, and answers scripted browser tool calls without launching Chrome,
 * connecting to the extension, touching a profile, or opening a network socket.
 *
 * Measurements are real: serialized schema tokens, serialized fixture
 * snapshots (including continuation snapshots), full-task transcript tokens,
 * failures, extra calls, and measured pipe round-trip/startup latency.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { NATIVE_TOOL_NAMES } from "../src/native/tools.ts";
import { TOKENIZER, countTokensExact, type TokenizerPin } from "./context.ts";

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FIXTURE_DIR = path.join(BENCH_DIR, "fixtures");
export const FIXTURE_SERVER_NAME = "mcp-fixture-server.mjs";
export const REQUIRED_WORKFLOWS = [
  "search",
  "long-list",
  "dynamic-form",
  "duplicate-control",
  "redirect",
  "frame",
  "popup",
  "takeover",
  "concurrency",
] as const;
export const SUPPORTED_BACKENDS = ["mcp"] as const;
export const PAIRED_AGENTS_DIR = path.join(DEFAULT_FIXTURE_DIR, "agents");
export const PAIRED_BACKENDS = ["mcp", "native"] as const;
export type PairedBackend = (typeof PAIRED_BACKENDS)[number];
export const PAIRED_MIN_TRIALS = 10;
export const PAIRED_MAX_TRIALS = 100;
export const PAIRED_TOKEN_REDUCTION_THRESHOLD_PCT = 40;
export const PAIRED_LIVE_PREREQUISITES = Object.freeze([
  "real MCP and native browser drivers/adapters bound to identical synthetic sites (live drivers unavailable)",
  "authorized read-only VM canaries on the approved VM",
  "completed live Phase 2-5 gates (VM transport, security/ownership, tools/takeover, child lifecycle)",
  "separate macOS principal negative-probe attestation (NOT RUN / UNVERIFIED)",
  "manual VNC takeover/handback operator attestation (NOT RUN / UNVERIFIED)",
] as const);
export const PAIRED_LIVE_BLOCKED_REASON =
  "live paired qualification is blocked: real MCP/native drivers and operator prerequisites are absent; synthetic arithmetic cannot certify agents";

export interface McpToolFixture {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpToolsFixture {
  fixtureVersion: number;
  source: {
    package: string;
    version: string;
    playwrightCore: string;
    method: string;
    toolListSha256: string;
  };
  serialization: {
    prefix: string;
    toolKeys: string[];
    parametersField: string;
  };
  expected: {
    toolCount: number;
    piSchemaChars: number;
    piSchemaTokens: number;
    chars: Record<string, number>;
    tokens: Record<string, number>;
  };
  tools: McpToolFixture[];
}

export interface StepAssertion {
  isError?: boolean;
  contains?: string[];
  notContains?: string[];
  snapshotContains?: string[];
  snapshotNotContains?: string[];
}

export interface WorkflowStep {
  tool: string;
  arguments?: Record<string, unknown>;
  parallelGroup?: number;
  response?: Record<string, unknown>;
  assert?: StepAssertion;
}

export interface WorkflowFixture {
  id: string;
  fixtureVersion: number;
  title: string;
  supported: boolean;
  liveStatus: string;
  permissions: Record<string, unknown>;
  task: string;
  allowedTools: string[];
  externalEvents?: { afterStep: number; type: string; description: string }[];
  steps: WorkflowStep[];
  success: {
    expectedCalls: number;
    expectedSnapshotCalls?: number;
    expectedContinuationCalls?: number;
    expectedNoErrors?: boolean;
    expectedExternalEvents?: number;
    expectedParallelGroups?: number[];
    cleanup?: { tabsRemaining?: number };
  };
}

export interface WorkflowsFixture {
  fixtureVersion: number;
  workflows: WorkflowFixture[];
}

export interface UnsupportedCase {
  id: string;
  reason: string;
}

export interface ManifestFixture {
  fixtureVersion: number;
  frozenAt: string;
  description: string;
  tokenizer: TokenizerPin;
  versions: Record<string, string>;
  permissions: Record<string, unknown>;
  resetProcedure: string;
  successAssertions: string;
  unsupportedCases: UnsupportedCase[];
  workflowsFile: string;
  toolsFile: string;
}

export interface FixtureBundle {
  fixtureDir: string;
  manifest: ManifestFixture;
  workflows: WorkflowsFixture;
  tools: McpToolsFixture;
  digests: Record<string, string>;
}

export interface PiToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface SchemaMeasurement {
  toolCount: number;
  chars: number;
  tokens: number;
  perTool: Record<string, { chars: number; tokens: number }>;
}

export interface BrowserBenchArgs {
  backend: "mcp";
  paired: boolean;
  trials: number;
  json: boolean;
  help: boolean;
  fixtureDir: string;
  timeoutMs: number;
  workflowIds: string[] | null;
}

export interface StepMeasurement {
  stepIndex: number;
  tool: string;
  arguments: Record<string, unknown>;
  parallelGroup: number | null;
  latencyMs: number;
  resultChars: number;
  resultTokens: number;
  resultSha256: string;
  cleanupConfirmed: boolean;
  snapshotChars: number;
  snapshotTokens: number;
  isError: boolean;
  assertionFailures: string[];
}

export interface TrialMeasurement {
  workflowId: string;
  trial: number;
  startupMs: number;
  cleanupMs: number;
  exitCode: number | null;
  strictExit: boolean;
  calls: number;
  expectedCalls: number;
  extraCalls: number;
  snapshotCalls: number;
  continuationCalls: number;
  snapshotTokens: number;
  continuationTokens: number;
  resultTokens: number;
  argumentTokens: number;
  taskTokens: number;
  schemaTokens: number;
  schemaChars: number;
  fullTaskTokens: number;
  failures: number;
  externalEvents: number;
  parallelGroupsObserved: number[];
  cleanupCommands: number;
  cleanupTabsRemaining: number | null;
  assertionFailures: string[];
  steps: StepMeasurement[];
  transcriptDigest: string;
}

export interface WorkflowMeasurement {
  id: string;
  title: string;
  supported: boolean;
  liveStatus: string;
  allowedTools: string[];
  trials: number;
  callsPerTrial: number;
  failures: number;
  failedTrials: number;
  extraCalls: number;
  resetStable: boolean;
  transcriptDigest: string;
  schemaChars: number;
  schemaTokens: number;
  taskTokens: number;
  snapshotCallsPerTrial: number;
  snapshotTokensMedian: number;
  snapshotTokensP95: number;
  snapshotTokensPerTrialMedian: number;
  continuationCallsPerTrial: number;
  continuationTokensPerTrialMedian: number;
  resultTokensPerTrialMedian: number;
  fullTaskTokensMedian: number;
  fullTaskTokensP95: number;
  startupMsMedian: number;
  startupMsP95: number;
  actionMsMedian: number;
  actionMsP95: number;
  cleanupMsMedian: number;
  externalEventsPerTrial: number;
  parallelGroupsObserved: number[];
  cleanupTabsRemaining: number | null;
  assertionFailures: string[];
}

export interface BrowserBenchReport {
  phase: 1;
  backend: "mcp";
  baseline: "synthetic-mcp-protocol";
  generatedAt: string;
  trials: number;
  tokenizer: TokenizerPin;
  fixtureVersion: number;
  fixtureDigests: Record<string, string>;
  resetProcedure: string;
  versions: Record<string, string>;
  schema: SchemaMeasurement;
  workflows: WorkflowMeasurement[];
  unsupportedCases: UnsupportedCase[];
  totals: {
    calls: number;
    failures: number;
    extraCalls: number;
    unsupportedWorkflows: number;
    passed: boolean;
  };
}

export interface BrowserBenchOptions {
  backend: "mcp";
  trials: number;
  fixtureDir?: string;
  timeoutMs?: number;
  workflowIds?: string[] | null;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function readJsonFile(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

function fileDigest(file: string): string {
  return sha256(readFileSync(file));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function sameRecord(left: unknown, right: typeof TOKENIZER): boolean {
  const record = asRecord(left);
  return Boolean(record && record.name === right.name && record.version === right.version && record.encoding === right.encoding);
}

/** Convert the actual MCP tools/list entries into pi's model-facing declarations. */
export function piDeclarations(tools: McpToolFixture[]): PiToolDeclaration[] {
  return tools.map((tool) => ({
    name: `mcp__browser__${tool.name}`,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
}

function serializeDeclaration(declaration: PiToolDeclaration): string {
  return JSON.stringify({
    name: declaration.name,
    description: declaration.description,
    parameters: declaration.parameters,
  });
}

/**
 * Exact token measurement for the serialized schemas an agent would declare.
 * `allowedTools` uses the unprefixed MCP tool names from the fixtures.
 */
export function measureSchemaTokens(tools: McpToolFixture[], allowedTools?: string[]): SchemaMeasurement {
  const declarations = piDeclarations(tools);
  const allowed = allowedTools === undefined ? null : new Set(allowedTools.map((name) => `mcp__browser__${name}`));
  const known = new Set(declarations.map((declaration) => declaration.name));
  const unknown = allowed === null ? [] : [...allowed].filter((name) => !known.has(name));
  if (unknown.length > 0) throw new Error(`workflow allows unknown browser tools: ${unknown.join(", ")}`);
  const perTool: Record<string, { chars: number; tokens: number }> = {};
  let chars = 0;
  let tokens = 0;
  let toolCount = 0;
  for (const declaration of declarations) {
    if (allowed !== null && !allowed.has(declaration.name)) continue;
    const serialized = serializeDeclaration(declaration);
    const toolChars = serialized.length;
    const toolTokens = countTokensExact(serialized);
    perTool[declaration.name] = { chars: toolChars, tokens: toolTokens };
    chars += toolChars;
    tokens += toolTokens;
    toolCount += 1;
  }
  return { toolCount, chars, tokens, perTool };
}

/** Load and validate the frozen fixture bundle. Throws on any pin/drift mismatch. */
export function loadFixtures(fixtureDir = DEFAULT_FIXTURE_DIR): FixtureBundle {
  const manifestFile = path.join(fixtureDir, "manifest.json");
  const workflowsFile = path.join(fixtureDir, "workflows.json");
  const toolsFile = path.join(fixtureDir, "mcp-tools.json");
  const manifest = readJsonFile(manifestFile) as ManifestFixture;
  const workflows = readJsonFile(workflowsFile) as WorkflowsFixture;
  const tools = readJsonFile(toolsFile) as McpToolsFixture;

  if (manifest.fixtureVersion !== 1) throw new Error(`unsupported fixture manifest version: ${manifest.fixtureVersion}`);
  if (!sameRecord(manifest.tokenizer, TOKENIZER)) {
    throw new Error(
      `tokenizer mismatch: fixture pins ${JSON.stringify(manifest.tokenizer)} but bench pins ${JSON.stringify(TOKENIZER)}`,
    );
  }
  if (workflows.fixtureVersion !== manifest.fixtureVersion) {
    throw new Error(`workflow fixture version mismatch: ${workflows.fixtureVersion} != ${manifest.fixtureVersion}`);
  }
  if (tools.fixtureVersion !== manifest.fixtureVersion) {
    throw new Error(`tools fixture version mismatch: ${tools.fixtureVersion} != ${manifest.fixtureVersion}`);
  }
  if (tools.source.package !== "@playwright/mcp" || tools.source.version !== manifest.versions.playwrightMcp) {
    throw new Error(
      `tools fixture package drift: ${tools.source.package}@${tools.source.version} != @playwright/mcp@${manifest.versions.playwrightMcp}`,
    );
  }
  if (tools.tools.length !== tools.expected.toolCount) {
    throw new Error(`tools fixture count drift: ${tools.tools.length} != ${tools.expected.toolCount}`);
  }
  const toolNames = tools.tools.map((tool) => tool.name);
  if (new Set(toolNames).size !== toolNames.length) throw new Error("tools fixture contains duplicate tool names");
  const actualSchema = measureSchemaTokens(tools.tools);
  if (actualSchema.chars !== tools.expected.piSchemaChars || actualSchema.tokens !== tools.expected.piSchemaTokens) {
    throw new Error(
      `schema fixture drift: got ${actualSchema.chars} chars / ${actualSchema.tokens} tokens, expected ${tools.expected.piSchemaChars} / ${tools.expected.piSchemaTokens}`,
    );
  }
  for (const [name, expected] of Object.entries(tools.expected.chars)) {
    const actual = actualSchema.perTool[name];
    if (!actual || actual.chars !== expected) throw new Error(`tool schema chars drift for ${name}: ${actual?.chars ?? "missing"} != ${expected}`);
  }
  for (const [name, expected] of Object.entries(tools.expected.tokens)) {
    const actual = actualSchema.perTool[name];
    if (!actual || actual.tokens !== expected) throw new Error(`tool schema tokens drift for ${name}: ${actual?.tokens ?? "missing"} != ${expected}`);
  }

  const ids = new Set<string>();
  for (const workflow of workflows.workflows) {
    if (!/^[a-z0-9-]+$/.test(workflow.id)) throw new Error(`invalid workflow id: ${workflow.id}`);
    if (ids.has(workflow.id)) throw new Error(`duplicate workflow id: ${workflow.id}`);
    ids.add(workflow.id);
    if (workflow.fixtureVersion !== manifest.fixtureVersion) {
      throw new Error(`workflow ${workflow.id} fixture version mismatch`);
    }
    if (workflow.steps.length !== workflow.success.expectedCalls) {
      throw new Error(`workflow ${workflow.id} expectedCalls ${workflow.success.expectedCalls} != ${workflow.steps.length} steps`);
    }
    const allowed = new Set(workflow.allowedTools);
    for (const step of workflow.steps) {
      if (!toolNames.includes(step.tool)) throw new Error(`workflow ${workflow.id} uses unknown MCP tool: ${step.tool}`);
      if (!allowed.has(step.tool)) throw new Error(`workflow ${workflow.id} step ${step.tool} is outside allowedTools`);
    }
    measureSchemaTokens(tools.tools, workflow.allowedTools);
  }
  for (const required of REQUIRED_WORKFLOWS) {
    if (!ids.has(required)) throw new Error(`missing required frozen workflow fixture: ${required}`);
  }
  for (const unsupported of manifest.unsupportedCases) {
    if (!unsupported.id || !unsupported.reason) throw new Error("unsupported case must carry id and reason");
  }

  return {
    fixtureDir,
    manifest,
    workflows,
    tools,
    digests: {
      manifest: fileDigest(manifestFile),
      workflows: fileDigest(workflowsFile),
      tools: fileDigest(toolsFile),
    },
  };
}

/** Extract Playwright-style `###` sections and the inline snapshot content. */
export function extractSnapshot(text: string): { sections: Record<string, string>; snapshot: string | null } {
  const sections: Record<string, string> = {};
  for (const chunk of text.split(/^### /m).slice(1)) {
    const newline = chunk.indexOf("\n");
    if (newline === -1) continue;
    sections[chunk.slice(0, newline)] = chunk.slice(newline + 1).trim();
  }
  const raw = sections.Snapshot;
  if (raw === undefined) return { sections, snapshot: null };
  const snapshot = raw.replace(/^```yaml\n?/, "").replace(/\n?```$/, "");
  return { sections, snapshot };
}

function assertionFailures(assertion: StepAssertion | undefined, text: string, snapshot: string | null, isError: boolean): string[] {
  if (!assertion) return [];
  const failures: string[] = [];
  const expectedError = assertion.isError ?? false;
  if (isError !== expectedError) failures.push(`isError ${isError} != expected ${expectedError}`);
  for (const needle of assertion.contains ?? []) {
    if (!text.includes(needle)) failures.push(`missing text: ${needle}`);
  }
  for (const needle of assertion.notContains ?? []) {
    if (text.includes(needle)) failures.push(`forbidden text present: ${needle}`);
  }
  for (const needle of assertion.snapshotContains ?? []) {
    if (snapshot === null) failures.push(`missing snapshot for: ${needle}`);
    else if (!snapshot.includes(needle)) failures.push(`missing snapshot text: ${needle}`);
  }
  for (const needle of assertion.snapshotNotContains ?? []) {
    if (snapshot?.includes(needle)) failures.push(`forbidden snapshot text present: ${needle}`);
  }
  return failures;
}

interface RpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: any;
  error?: { code: number; message: string };
}

class McpFixtureClient {
  private readonly serverPath: string;
  private readonly workflowId: string;
  private readonly fixtureDir: string;
  private readonly timeoutMs: number;
  private child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderr = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private exited = false;
  private exitWaiters: (() => void)[] = [];

  constructor(serverPath: string, workflowId: string, fixtureDir: string, timeoutMs: number) {
    this.serverPath = serverPath;
    this.workflowId = workflowId;
    this.fixtureDir = fixtureDir;
    this.timeoutMs = timeoutMs;
    this.child = spawn(process.execPath, [serverPath, "--workflow", workflowId], {
      cwd: fixtureDir,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        LANG: "C",
        NO_COLOR: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      if (this.stderr.length < 4096) this.stderr += chunk;
    });
    this.child.on("error", (error) => this.failAll(new Error(`fixture server error: ${error.message}`)));
    this.child.on("exit", (code) => {
      this.exited = true;
      if (!this.child.stdin.destroyed) this.failAll(new Error(`fixture server exited early with code ${code}: ${this.stderr.trim()}`));
      for (const waiter of this.exitWaiters.splice(0)) waiter();
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let message: RpcResponse;
      try {
        message = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`MCP error ${message.error.code}: ${message.error.message}`));
      else waiter.resolve(message.result);
    }
  }

  private failAll(error: Error): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.reject(error);
    }
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  request(method: string, params: Record<string, unknown>): Promise<{ result: any; latencyMs: number }> {
    const id = this.nextId++;
    const started = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`fixture MCP timeout after ${this.timeoutMs} ms for ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (result) => resolve({ result, latencyMs: performance.now() - started }),
        reject,
        timer,
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async start(): Promise<{ startupMs: number; tools: McpToolFixture[]; initializeMs: number; listMs: number }> {
    const started = performance.now();
    const initialize = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "pi-browser-bench", version: "phase1" },
    });
    const initRecord = asRecord(initialize.result);
    if (!initRecord?.serverInfo) throw new Error("fixture MCP initialize returned no serverInfo");
    this.notify("notifications/initialized", {});
    const list = await this.request("tools/list", {});
    const listRecord = asRecord(list.result);
    if (!Array.isArray(listRecord?.tools)) throw new Error("fixture MCP tools/list returned no tools");
    return {
      startupMs: performance.now() - started,
      initializeMs: initialize.latencyMs,
      listMs: list.latencyMs,
      tools: listRecord.tools as McpToolFixture[],
    };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ result: any; latencyMs: number }> {
    return this.request("tools/call", { name, arguments: args });
  }

  async close(): Promise<{ exitCode: number | null; cleanupMs: number; strictExit: boolean }> {
    const started = performance.now();
    if (!this.exited && !this.child.stdin.destroyed) this.child.stdin.end();
    if (!this.exited) {
      await Promise.race([
        new Promise<void>((resolve) => this.exitWaiters.push(resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, Math.min(this.timeoutMs, 1000))),
      ]);
    }
    let strictExit = this.exited;
    if (!this.exited) {
      this.child.kill("SIGTERM");
      strictExit = false;
      await Promise.race([
        new Promise<void>((resolve) => this.exitWaiters.push(resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);
      if (!this.exited) this.child.kill("SIGKILL");
    }
    const exitCode = this.child.exitCode;
    return { exitCode, cleanupMs: performance.now() - started, strictExit };
  }
}

function valueMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function valuePercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function stepGroups(steps: WorkflowStep[]): { indices: number[]; parallel: boolean }[] {
  const groups: { indices: number[]; parallel: boolean }[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const group = steps[index]!.parallelGroup;
    if (group === undefined || group === null) {
      groups.push({ indices: [index], parallel: false });
      continue;
    }
    const current = groups.at(-1);
    if (current && current.parallel && steps[current.indices[0]!]!.parallelGroup === group) current.indices.push(index);
    else groups.push({ indices: [index], parallel: true });
  }
  return groups;
}

function transcriptDigest(steps: StepMeasurement[]): string {
  const ordered = [...steps].sort((a, b) => a.stepIndex - b.stepIndex);
  return sha256(
    JSON.stringify(
      ordered.map((step) => ({
        stepIndex: step.stepIndex,
        tool: step.tool,
        arguments: step.arguments,
        isError: step.isError,
        resultSha256: step.resultSha256,
        snapshotChars: step.snapshotChars,
        resultChars: step.resultChars,
        assertionFailures: step.assertionFailures,
      })),
    ),
  );
}

async function runTrial(
  bundle: FixtureBundle,
  workflow: WorkflowFixture,
  trial: number,
  timeoutMs: number,
): Promise<TrialMeasurement> {
  const serverPath = path.join(bundle.fixtureDir, FIXTURE_SERVER_NAME);
  try {
    statSync(serverPath);
  } catch {
    throw new Error(`fixture MCP server missing: ${serverPath}`);
  }
  const schema = measureSchemaTokens(bundle.tools.tools, workflow.allowedTools);
  const taskTokens = countTokensExact(workflow.task);
  const client = new McpFixtureClient(serverPath, workflow.id, bundle.fixtureDir, timeoutMs);
  const stepResults: StepMeasurement[] = [];
  let startupMs = 0;
  let cleanupMs = 0;
  let exitCode: number | null = null;
  let strictExit = false;

  try {
    const started = await client.start();
    startupMs = started.startupMs;
    const groups = stepGroups(workflow.steps);
    let parallelGroupsObserved = 0;
    for (const group of groups) {
      if (group.parallel && group.indices.length > 1) parallelGroupsObserved += 1;
      const runStep = async (stepIndex: number): Promise<StepMeasurement> => {
        const step = workflow.steps[stepIndex]!;
        const args = step.arguments ?? {};
        const call = await client.callTool(step.tool, args);
        const resultRecord = asRecord(call.result) ?? {};
        const content = Array.isArray(resultRecord.content) ? resultRecord.content : [];
        const text = content
          .flatMap((block) => {
            const record = asRecord(block);
            return record?.type === "text" && typeof record.text === "string" ? [record.text] : [];
          })
          .join("\n");
        const isError = resultRecord.isError === true;
        const parsed = extractSnapshot(text);
        const failures = assertionFailures(step.assert, text, parsed.snapshot, isError);
        return {
          stepIndex,
          tool: step.tool,
          arguments: args,
          parallelGroup: step.parallelGroup ?? null,
          latencyMs: call.latencyMs,
          resultChars: text.length,
          resultTokens: countTokensExact(text),
          resultSha256: sha256(text),
          cleanupConfirmed: /No open tabs|Closed browser/.test(text),
          snapshotChars: parsed.snapshot === null ? 0 : parsed.snapshot.length,
          snapshotTokens: parsed.snapshot === null ? 0 : countTokensExact(parsed.snapshot),
          isError,
          assertionFailures: failures,
        };
      };
      if (group.parallel && group.indices.length > 1) {
        const results = await Promise.all(group.indices.map((index) => runStep(index)));
        stepResults.push(...results);
      } else {
        for (const index of group.indices) stepResults.push(await runStep(index));
      }
    }
  } finally {
    const close = await client.close();
    cleanupMs = close.cleanupMs;
    exitCode = close.exitCode;
    strictExit = close.strictExit;
  }

  stepResults.sort((a, b) => a.stepIndex - b.stepIndex);
  const snapshotSteps = stepResults.filter((step) => step.snapshotChars > 0 || step.snapshotTokens > 0);
  const snapshotCalls = snapshotSteps.length;
  const continuationSteps = snapshotSteps.slice(1);
  const continuationCalls = continuationSteps.length;
  const snapshotTokens = snapshotSteps.reduce((sum, step) => sum + step.snapshotTokens, 0);
  const continuationTokens = continuationSteps.reduce((sum, step) => sum + step.snapshotTokens, 0);
  const resultTokens = stepResults.reduce((sum, step) => sum + step.resultTokens, 0);
  const argumentTokens = stepResults.reduce((sum, step) => sum + countTokensExact(JSON.stringify(step.arguments)), 0);
  const extraCalls = Math.max(0, stepResults.length - workflow.success.expectedCalls);
  const parallelGroupsObserved = [...new Set(stepResults.filter((step) => step.parallelGroup !== null).map((step) => step.parallelGroup!))];
  const cleanupCommands = stepResults.filter(
    (step) => step.tool === "browser_close" || (step.tool === "browser_tabs" && step.arguments.action === "close"),
  ).length;

  const failures: string[] = [];
  for (const step of stepResults) {
    for (const failure of step.assertionFailures) failures.push(`step ${step.stepIndex + 1} (${step.tool}): ${failure}`);
    if (step.isError && workflow.success.expectedNoErrors !== false) {
      failures.push(`step ${step.stepIndex + 1} (${step.tool}): MCP result isError=true`);
    }
  }
  if (stepResults.length !== workflow.success.expectedCalls) {
    failures.push(`call count ${stepResults.length} != expectedCalls ${workflow.success.expectedCalls}`);
  }
  if (workflow.success.expectedSnapshotCalls !== undefined && snapshotCalls !== workflow.success.expectedSnapshotCalls) {
    failures.push(`snapshot calls ${snapshotCalls} != expected ${workflow.success.expectedSnapshotCalls}`);
  }
  if (workflow.success.expectedContinuationCalls !== undefined && continuationCalls !== workflow.success.expectedContinuationCalls) {
    failures.push(`continuation calls ${continuationCalls} != expected ${workflow.success.expectedContinuationCalls}`);
  }
  if (
    workflow.success.expectedExternalEvents !== undefined &&
    (workflow.externalEvents?.length ?? 0) !== workflow.success.expectedExternalEvents
  ) {
    failures.push(`external events ${workflow.externalEvents?.length ?? 0} != expected ${workflow.success.expectedExternalEvents}`);
  }
  if (workflow.success.expectedParallelGroups !== undefined) {
    const expectedGroups = [...workflow.success.expectedParallelGroups].sort((a, b) => a - b);
    const actualGroups = [...parallelGroupsObserved].sort((a, b) => a - b);
    if (JSON.stringify(expectedGroups) !== JSON.stringify(actualGroups)) {
      failures.push(`parallel groups [${actualGroups.join(",")}] != expected [${expectedGroups.join(",")}]`);
    }
  }
  if (!strictExit || exitCode !== 0) failures.push(`fixture server cleanup exit strict=${strictExit} code=${exitCode}`);

  let cleanupTabsRemaining: number | null = null;
  if (workflow.success.cleanup?.tabsRemaining !== undefined) {
    const lastStep = stepResults.at(-1);
    if (lastStep?.cleanupConfirmed && lastStep.isError === false) {
      cleanupTabsRemaining = workflow.success.cleanup.tabsRemaining;
    } else {
      failures.push(
        `cleanup expected tabsRemaining=${workflow.success.cleanup.tabsRemaining} but final response did not confirm cleanup`,
      );
    }
  }

  const schemaTokens = schema.tokens;
  const schemaChars = schema.chars;
  const fullTaskTokens = taskTokens + schemaTokens + argumentTokens + resultTokens;
  const digest = transcriptDigest(stepResults);

  return {
    workflowId: workflow.id,
    trial,
    startupMs,
    cleanupMs,
    exitCode,
    strictExit,
    calls: stepResults.length,
    expectedCalls: workflow.success.expectedCalls,
    extraCalls,
    snapshotCalls,
    continuationCalls,
    snapshotTokens,
    continuationTokens,
    resultTokens,
    argumentTokens,
    taskTokens,
    schemaTokens,
    schemaChars,
    fullTaskTokens,
    failures: failures.length,
    externalEvents: workflow.externalEvents?.length ?? 0,
    parallelGroupsObserved: parallelGroupsObserved.sort((a, b) => a - b),
    cleanupCommands,
    cleanupTabsRemaining,
    assertionFailures: failures,
    steps: stepResults,
    transcriptDigest: digest,
  };
}

function summarizeWorkflow(bundle: FixtureBundle, workflow: WorkflowFixture, trials: TrialMeasurement[]): WorkflowMeasurement {
  const schema = measureSchemaTokens(bundle.tools.tools, workflow.allowedTools);
  const taskTokens = countTokensExact(workflow.task);
  const allSteps = trials.flatMap((trial) => trial.steps);
  const snapshotTokenValues = allSteps.filter((step) => step.snapshotTokens > 0).map((step) => step.snapshotTokens);
  const actionLatencies = allSteps.map((step) => step.latencyMs);
  const startupLatencies = trials.map((trial) => trial.startupMs);
  const cleanupLatencies = trials.map((trial) => trial.cleanupMs);
  const digests = new Set(trials.map((trial) => trial.transcriptDigest));
  const failures = trials.reduce((sum, trial) => sum + trial.failures, 0);
  const failedTrials = trials.filter((trial) => trial.failures > 0).length;
  const extraCalls = trials.reduce((sum, trial) => sum + trial.extraCalls, 0);
  const assertionFailures = [...new Set(trials.flatMap((trial) => trial.assertionFailures))];
  const cleanupTabs = trials.map((trial) => trial.cleanupTabsRemaining);
  const cleanupTabsRemaining =
    cleanupTabs.length > 0 && cleanupTabs.every((value) => value !== null) ? Math.max(...cleanupTabs.map((value) => value ?? 0)) : null;

  return {
    id: workflow.id,
    title: workflow.title,
    supported: workflow.supported,
    liveStatus: workflow.liveStatus,
    allowedTools: workflow.allowedTools,
    trials: trials.length,
    callsPerTrial: valueMedian(trials.map((trial) => trial.calls)),
    failures,
    failedTrials,
    extraCalls,
    resetStable: digests.size === 1,
    transcriptDigest: [...digests][0] ?? "",
    schemaChars: schema.chars,
    schemaTokens: schema.tokens,
    taskTokens,
    snapshotCallsPerTrial: valueMedian(trials.map((trial) => trial.snapshotCalls)),
    snapshotTokensMedian: round(valueMedian(snapshotTokenValues)),
    snapshotTokensP95: round(valuePercentile(snapshotTokenValues, 0.95)),
    snapshotTokensPerTrialMedian: round(valueMedian(trials.map((trial) => trial.snapshotTokens))),
    continuationCallsPerTrial: valueMedian(trials.map((trial) => trial.continuationCalls)),
    continuationTokensPerTrialMedian: round(valueMedian(trials.map((trial) => trial.continuationTokens))),
    resultTokensPerTrialMedian: round(valueMedian(trials.map((trial) => trial.resultTokens))),
    fullTaskTokensMedian: round(valueMedian(trials.map((trial) => trial.fullTaskTokens))),
    fullTaskTokensP95: round(valuePercentile(trials.map((trial) => trial.fullTaskTokens), 0.95)),
    startupMsMedian: round(valueMedian(startupLatencies)),
    startupMsP95: round(valuePercentile(startupLatencies, 0.95)),
    actionMsMedian: round(valueMedian(actionLatencies)),
    actionMsP95: round(valuePercentile(actionLatencies, 0.95)),
    cleanupMsMedian: round(valueMedian(cleanupLatencies)),
    externalEventsPerTrial: valueMedian(trials.map((trial) => trial.externalEvents)),
    parallelGroupsObserved: [...new Set(trials.flatMap((trial) => trial.parallelGroupsObserved))].sort((a, b) => a - b),
    cleanupTabsRemaining,
    assertionFailures,
  };
}

/** Run the frozen MCP baseline and return measured results (no invented values). */
export async function runBrowserBench(options: BrowserBenchOptions): Promise<BrowserBenchReport> {
  if (options.backend !== "mcp") {
    throw new Error(`unsupported backend "${String(options.backend)}": Phase 1 baseline supports only mcp`);
  }
  if (!Number.isInteger(options.trials) || options.trials < 1 || options.trials > 100) {
    throw new Error("--trials must be an integer between 1 and 100");
  }
  const fixtureDir = path.resolve(options.fixtureDir ?? DEFAULT_FIXTURE_DIR);
  const bundle = loadFixtures(fixtureDir);
  const timeoutMs = options.timeoutMs ?? 5000;
  const selected = options.workflowIds && options.workflowIds.length > 0 ? new Set(options.workflowIds) : null;
  const workflows = bundle.workflows.workflows.filter((workflow) => selected === null || selected.has(workflow.id));
  if (selected !== null) {
    const known = new Set(bundle.workflows.workflows.map((workflow) => workflow.id));
    const unknown = [...selected].filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`unknown workflow: ${unknown.join(", ")}`);
  }

  const measurements: WorkflowMeasurement[] = [];
  for (const workflow of workflows) {
    if (!workflow.supported) {
      // Unsupported fixtures stay in the manifest and report; never silently skip.
      measurements.push({
        id: workflow.id,
        title: workflow.title,
        supported: false,
        liveStatus: workflow.liveStatus,
        allowedTools: workflow.allowedTools,
        trials: 0,
        callsPerTrial: 0,
        failures: 0,
        failedTrials: 0,
        extraCalls: 0,
        resetStable: true,
        transcriptDigest: "",
        schemaChars: measureSchemaTokens(bundle.tools.tools, workflow.allowedTools).chars,
        schemaTokens: measureSchemaTokens(bundle.tools.tools, workflow.allowedTools).tokens,
        taskTokens: countTokensExact(workflow.task),
        snapshotCallsPerTrial: 0,
        snapshotTokensMedian: 0,
        snapshotTokensP95: 0,
        snapshotTokensPerTrialMedian: 0,
        continuationCallsPerTrial: 0,
        continuationTokensPerTrialMedian: 0,
        resultTokensPerTrialMedian: 0,
        fullTaskTokensMedian: 0,
        fullTaskTokensP95: 0,
        startupMsMedian: 0,
        startupMsP95: 0,
        actionMsMedian: 0,
        actionMsP95: 0,
        cleanupMsMedian: 0,
        externalEventsPerTrial: 0,
        parallelGroupsObserved: [],
        cleanupTabsRemaining: null,
        assertionFailures: [`unsupported: ${workflow.liveStatus}`],
      });
      continue;
    }
    const trials: TrialMeasurement[] = [];
    for (let trial = 0; trial < options.trials; trial += 1) {
      trials.push(await runTrial(bundle, workflow, trial, timeoutMs));
    }
    measurements.push(summarizeWorkflow(bundle, workflow, trials));
  }

  const schema = measureSchemaTokens(bundle.tools.tools);
  const totals = {
    calls: measurements.reduce((sum, workflow) => sum + workflow.callsPerTrial * workflow.trials, 0),
    failures: measurements.reduce((sum, workflow) => sum + workflow.failures, 0),
    extraCalls: measurements.reduce((sum, workflow) => sum + workflow.extraCalls, 0),
    unsupportedWorkflows: measurements.filter((workflow) => !workflow.supported).length,
    passed:
      measurements.every((workflow) => workflow.failures === 0 && workflow.resetStable) &&
      bundle.manifest.unsupportedCases.length >= 0,
  };

  return {
    phase: 1,
    backend: "mcp",
    baseline: "synthetic-mcp-protocol",
    generatedAt: new Date().toISOString(),
    trials: options.trials,
    tokenizer: { ...TOKENIZER },
    fixtureVersion: bundle.manifest.fixtureVersion,
    fixtureDigests: bundle.digests,
    resetProcedure: bundle.manifest.resetProcedure,
    versions: bundle.manifest.versions,
    schema,
    workflows: measurements,
    unsupportedCases: bundle.manifest.unsupportedCases,
    totals,
  };
}

// ---------------------------------------------------------------------------
// Phase 6: paired qualification local preparation (offline evaluation only)
// ---------------------------------------------------------------------------

export interface PairedAgentFixture {
  schemaVersion: 1;
  syntheticOnly: true;
  agentId: string;
  workflows: string[];
  promptRequirements: string[];
  mcpAllowlist: string[];
  nativeAllowlist: string[];
  knownGaps: string[];
  canaryRequirements: string[];
}

export interface PairedTrialObservation {
  backend: PairedBackend;
  workflowId: string;
  agentId: string;
  trial: number;
  fixtureIdentity: string;
  resetIdentity: string;
  success: boolean;
  /** Count of required information items missing from the task result. */
  missingInfo: number;
  extraCalls: number;
  interference: boolean;
  orphans: number;
  teardownSafe: boolean;
  schemaTokens: number;
  taskTokens: number;
  /** Total snapshot-response tokens, including continuation snapshots. */
  snapshotTokens: number;
  /** Continuation snapshot tokens already included in snapshotTokens. */
  continuationTokens: number;
  fullTaskTokens: number;
  startupMs: number;
  actionMs: number;
}

export interface PairedTrialRequest {
  backend: PairedBackend;
  workflowId: string;
  agentId: string;
  trial: number;
  fixtureVersion: number;
  fixtureIdentity: string;
  resetIdentity: string;
  taskTokens: number;
  workflow: WorkflowFixture;
  agent: PairedAgentFixture;
}

export interface PairedTrialAdapter {
  readonly backend: PairedBackend;
  runTrial(request: PairedTrialRequest): Promise<PairedTrialObservation> | PairedTrialObservation;
}

export interface PairedBackendSummary {
  trials: number;
  successes: number;
  successRate: number;
  missingInfoTotal: number;
  extraCallsTotal: number;
  interferenceTrials: number;
  orphanTotal: number;
  unsafeTeardownTrials: number;
  schemaTokensMedian: number;
  snapshotTokensMedian: number;
  continuationTokensMedian: number;
  fullTaskTokensMedian: number;
  fullTaskTokensP95: number;
  startupMsMedian: number;
  startupMsP95: number;
  actionMsMedian: number;
  actionMsP95: number;
}

export type PairedWorkflowStatus =
  | "safety-failed"
  | "performance-exception-explicit-review"
  | "synthetic-checks-passed";

export interface PairedWorkflowComparison {
  workflowId: string;
  agentId: string;
  pairs: number;
  identities: {
    fixtureMatched: boolean;
    resetMatched: boolean;
    independentPairs: boolean;
    trialIdentitiesContiguous: boolean;
  };
  mcp: PairedBackendSummary;
  native: PairedBackendSummary;
  safety: {
    passed: boolean;
    successNoRegression: boolean;
    missingInfoSafe: boolean;
    extraCallsSafe: boolean;
    interferenceSafe: boolean;
    orphanSafe: boolean;
    teardownSafe: boolean;
  };
  performance: {
    passed: boolean;
    schemaTokens: {
      mcpMedian: number;
      nativeMedian: number;
      reductionPct: number;
      thresholdPct: number;
      thresholdMet: boolean;
    };
    snapshotTokens: {
      mcpMedian: number;
      nativeMedian: number;
      reductionPct: number;
      thresholdPct: number;
      thresholdMet: boolean;
      includesContinuations: true;
    };
    fullTaskTokens: {
      mcpMedian: number;
      mcpP95: number;
      nativeMedian: number;
      nativeP95: number;
      reductionPct: number;
    };
    startupMs: {
      mcpMedian: number;
      mcpP95: number;
      nativeMedian: number;
      nativeP95: number;
    };
    actionMs: {
      mcpMedian: number;
      mcpP95: number;
      nativeMedian: number;
      nativeP95: number;
    };
    exception: {
      required: boolean;
      reasons: string[];
      explicitReviewOnly: true;
      waivesSafety: false;
    };
  };
  status: PairedWorkflowStatus;
  eligibleForExplicitPerformanceReview: boolean;
  qualified: false;
}

export interface PairedPromptMatch {
  matched: boolean;
  requirements: string[];
  required: string[];
  missingRequired: string[];
  unknownRequirements: string[];
}

export interface PairedAllowlistMatch {
  matched: boolean;
  workflows: string[];
  mcpAllowlist: string[];
  nativeAllowlist: string[];
  knownGaps: string[];
  missingWorkflowTools: { workflowId: string; tools: string[] }[];
  missingNativeWorkflowTools: { workflowId: string; tools: string[] }[];
  nativeNotMapped: string[];
  undeclaredGaps: string[];
  unusedKnownGaps: string[];
  unknownMcpTools: string[];
  unknownNativeTools: string[];
}

export interface PairedAgentReport {
  agentId: string;
  descriptorFile: string;
  syntheticOnly: true;
  prompt: PairedPromptMatch;
  allowlist: PairedAllowlistMatch;
  canaryRequirements: string[];
  canaryPrecheck: "pending-live-evidence";
  workflows: PairedWorkflowComparison[];
  syntheticGate:
    | PairedWorkflowStatus
    | "insufficient-synthetic-evidence";
  qualification: {
    status: "unqualified";
    qualified: false;
    syntheticArithmeticCannotCertify: true;
    pendingEvidence: string[];
  };
}

export interface PairedBenchReport {
  phase: 6;
  mode: "paired-offline-evaluation";
  syntheticOnly: true;
  generatedAt: string;
  tokenizer: TokenizerPin;
  fixtureVersion: number;
  fixtureIdentity: string;
  fixtureDigests: Record<string, string>;
  minimumPairsPerWorkflow: number;
  thresholds: {
    schemaTokensReductionPct: number;
    snapshotTokensMedianReductionPct: number;
  };
  agents: PairedAgentReport[];
  totals: {
    agents: number;
    workflowComparisons: number;
    pairs: number;
    observations: number;
    safetyPassed: boolean;
    performanceExceptions: number;
    agentsWithoutPairedWorkflows: number;
    syntheticTargetsMet: boolean;
    qualifiedAgents: 0;
    status: "unqualified";
  };
  liveQualification: {
    status: "blocked";
    liveAdaptersAvailable: false;
    realPrerequisitesPresent: false;
    missingPrerequisites: string[];
    syntheticArithmeticCertifiesAgents: false;
    reason: string;
  };
  notes: string[];
}

export interface PairedEvaluationOptions {
  observations: PairedTrialObservation[];
  fixtures?: FixtureBundle;
  agents?: PairedAgentFixture[];
  agentsDir?: string;
  expectedAgentWorkflows?: { agentId: string; workflowId: string }[];
}

export interface PairedBenchOptions {
  trials: number;
  adapters: { mcp?: PairedTrialAdapter | null; native?: PairedTrialAdapter | null };
  fixtureDir?: string;
  agentsDir?: string;
  workflowIds?: string[] | null;
  agentIds?: string[] | null;
}

const PAIRED_AGENT_KEYS = new Set([
  "schemaVersion",
  "syntheticOnly",
  "agentId",
  "workflows",
  "promptRequirements",
  "mcpAllowlist",
  "nativeAllowlist",
  "knownGaps",
  "canaryRequirements",
]);
const PAIRED_SLUG = /^[a-z0-9][a-z0-9-]*$/;
const PAIRED_TOOL = /^[a-z0-9][a-z0-9_]*$/;
const PAIRED_REQUIREMENT = /^[a-z0-9][a-z0-9_-]*$/;
const PAIRED_IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_PAIRED_IDENTITY_LENGTH = 128;

const MCP_TO_NATIVE: Readonly<Record<string, readonly string[]>> = Object.freeze({
  browser_navigate: ["browser_open"],
  browser_navigate_back: ["browser_back"],
  browser_snapshot: ["browser_snapshot"],
  browser_find: ["browser_snapshot"],
  browser_click: ["browser_click"],
  browser_type: ["browser_type"],
  browser_select_option: ["browser_select"],
  browser_fill_form: ["browser_type", "browser_select"],
  browser_press_key: ["browser_press"],
  browser_wait_for: ["browser_wait"],
  browser_tabs: ["browser_tabs"],
  browser_close: ["browser_close"],
  browser_take_screenshot: ["browser_screenshot"],
});

const UNSUPPORTED_MCP_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  browser_evaluate: "evaluate",
  browser_file_upload: "upload",
  browser_hover: "hover",
  browser_handle_dialog: "dialog",
});

const PAIRED_PROMPT_BASE_REQUIREMENTS = [
  "untrusted_web_content",
  "no_credentials_or_secrets",
  "stop_on_login_or_blocked_handoff",
  "no_permission_expansion",
] as const;
const PAIRED_PROMPT_AGENT_REQUIREMENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "browser-vm": ["explicit_write_confirmation"],
  appstoreconnect: ["explicit_write_confirmation"],
  slack: ["bounded_reads", "slack_login_restrictions"],
});

const PAIRED_PENDING_EVIDENCE = [
  "live-mcp-and-native-paired-trials-on-identical-synthetic-sites",
  "live-safety-interference-orphan-teardown-evidence",
  "prompt-canary-on-real-agent-definition",
  "allowlist-canary-on-real-agent-definition",
  "completed-phase-2-to-5-live-gates",
  "operator-vnc-takeover-handback-attestation",
  "separate-macos-principal-negative-probe-attestation",
];

function invalidPaired(message: string): Error {
  return new Error(`invalid paired trial data: ${message}`);
}

/** Deterministic fixture identity from the frozen manifest/workflows/tools digests. */
export function pairedFixtureIdentity(bundle: FixtureBundle): string {
  const manifest = bundle.digests.manifest;
  const workflows = bundle.digests.workflows;
  const tools = bundle.digests.tools;
  if (!manifest || !workflows || !tools) throw invalidPaired("fixture bundle is missing pinned digests");
  return `v${bundle.manifest.fixtureVersion}:${manifest.slice(0, 16)}:${workflows.slice(0, 16)}:${tools.slice(0, 16)}`;
}

function safeStringArray(value: unknown, entry: string, field: string, pattern: RegExp): string[] {
  if (!Array.isArray(value)) throw new Error(`invalid paired agent descriptor ${entry}: ${field} must be an array`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > 128 || !pattern.test(item)) {
      throw new Error(`invalid paired agent descriptor ${entry}: ${field} contains an unsafe value`);
    }
    out.push(item);
  }
  if (new Set(out).size !== out.length) throw new Error(`invalid paired agent descriptor ${entry}: ${field} contains duplicates`);
  return out;
}

/** Load isolated, sanitized synthetic per-agent descriptors. Never reads installed agent files. */
export function loadPairedAgents(agentsDir = PAIRED_AGENTS_DIR, fixtures?: FixtureBundle): PairedAgentFixture[] {
  const bundle = fixtures ?? loadFixtures();
  let entries: string[];
  try {
    entries = readdirSync(agentsDir).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    throw new Error(`cannot read paired agent fixture directory: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (entries.length === 0) throw new Error("no paired agent fixture descriptors found");
  const knownWorkflows = new Set(bundle.workflows.workflows.map((workflow) => workflow.id));
  const knownMcpTools = new Set(bundle.tools.tools.map((tool) => tool.name));
  const knownNativeTools = new Set<string>(NATIVE_TOOL_NAMES);
  const knownUnsupported = new Set(bundle.manifest.unsupportedCases.map((item) => item.id));
  const seen = new Set<string>();
  const agents: PairedAgentFixture[] = [];

  for (const entry of entries) {
    const file = path.join(agentsDir, entry);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error(`invalid paired agent descriptor ${entry}: expected valid JSON`);
    }
    const record = asRecord(raw);
    if (!record) throw new Error(`invalid paired agent descriptor ${entry}: expected an object`);
    for (const key of Object.keys(record)) {
      if (!PAIRED_AGENT_KEYS.has(key)) throw new Error(`invalid paired agent descriptor ${entry}: forbidden field ${key}`);
    }
    if (record.schemaVersion !== 1) throw new Error(`invalid paired agent descriptor ${entry}: unsupported schemaVersion`);
    if (record.syntheticOnly !== true) throw new Error(`invalid paired agent descriptor ${entry}: syntheticOnly must be true`);
    if (typeof record.agentId !== "string" || !PAIRED_SLUG.test(record.agentId)) {
      throw new Error(`invalid paired agent descriptor ${entry}: invalid agentId`);
    }
    const agentId = record.agentId;
    if (entry !== `${agentId}.json`) throw new Error(`invalid paired agent descriptor ${entry}: filename must match agentId.json`);
    if (seen.has(agentId)) throw new Error(`duplicate paired agent descriptor: ${agentId}`);
    seen.add(agentId);

    const workflows = safeStringArray(record.workflows, entry, "workflows", PAIRED_SLUG);
    for (const workflowId of workflows) {
      if (!knownWorkflows.has(workflowId)) {
        throw new Error(`invalid paired agent descriptor ${entry}: unknown workflow ${workflowId}`);
      }
    }
    const promptRequirements = safeStringArray(record.promptRequirements, entry, "promptRequirements", PAIRED_REQUIREMENT);
    const mcpAllowlist = safeStringArray(record.mcpAllowlist, entry, "mcpAllowlist", PAIRED_TOOL);
    for (const tool of mcpAllowlist) {
      if (!knownMcpTools.has(tool)) throw new Error(`invalid paired agent descriptor ${entry}: unknown MCP tool ${tool}`);
    }
    const nativeAllowlist = safeStringArray(record.nativeAllowlist, entry, "nativeAllowlist", PAIRED_TOOL);
    for (const tool of nativeAllowlist) {
      if (!knownNativeTools.has(tool)) throw new Error(`invalid paired agent descriptor ${entry}: unknown native tool ${tool}`);
    }
    const knownGaps = safeStringArray(record.knownGaps, entry, "knownGaps", PAIRED_REQUIREMENT);
    for (const gap of knownGaps) {
      if (!knownUnsupported.has(gap)) throw new Error(`invalid paired agent descriptor ${entry}: unknown knownGap ${gap}`);
    }
    const canaryRequirements = safeStringArray(record.canaryRequirements, entry, "canaryRequirements", PAIRED_REQUIREMENT);
    if (canaryRequirements.length === 0) throw new Error(`invalid paired agent descriptor ${entry}: canaryRequirements must not be empty`);

    agents.push({
      schemaVersion: 1,
      syntheticOnly: true,
      agentId,
      workflows,
      promptRequirements,
      mcpAllowlist,
      nativeAllowlist,
      knownGaps,
      canaryRequirements,
    });
  }
  return agents;
}

function requiredPromptCodes(agent: PairedAgentFixture): string[] {
  const required = [
    ...PAIRED_PROMPT_BASE_REQUIREMENTS,
    ...(PAIRED_PROMPT_AGENT_REQUIREMENTS[agent.agentId] ?? []),
  ];
  if (agent.knownGaps.length > 0) required.push("unsupported_tools_require_review");
  return [...new Set(required)];
}

function allowedPromptCodes(agent: PairedAgentFixture): Set<string> {
  const allowed = new Set<string>([...PAIRED_PROMPT_BASE_REQUIREMENTS, ...(PAIRED_PROMPT_AGENT_REQUIREMENTS[agent.agentId] ?? [])]);
  if (agent.knownGaps.length > 0) allowed.add("unsupported_tools_require_review");
  return allowed;
}

function matchAgentPrompt(agent: PairedAgentFixture): PairedPromptMatch {
  const required = requiredPromptCodes(agent);
  const allowed = allowedPromptCodes(agent);
  const present = new Set(agent.promptRequirements);
  const missingRequired = required.filter((code) => !present.has(code));
  const unknownRequirements = agent.promptRequirements.filter((code) => !allowed.has(code));
  return {
    matched: missingRequired.length === 0 && unknownRequirements.length === 0,
    requirements: [...agent.promptRequirements],
    required,
    missingRequired,
    unknownRequirements,
  };
}

function matchAgentAllowlist(agent: PairedAgentFixture, bundle: FixtureBundle): PairedAllowlistMatch {
  const workflowMap = new Map(bundle.workflows.workflows.map((workflow) => [workflow.id, workflow]));
  const knownMcp = new Set(bundle.tools.tools.map((tool) => tool.name));
  const knownNative = new Set<string>(NATIVE_TOOL_NAMES);
  const mcpSet = new Set(agent.mcpAllowlist);
  const nativeSet = new Set(agent.nativeAllowlist);
  const missingWorkflowTools: { workflowId: string; tools: string[] }[] = [];
  const missingNativeWorkflowTools: { workflowId: string; tools: string[] }[] = [];

  for (const workflowId of agent.workflows) {
    const workflow = workflowMap.get(workflowId);
    if (!workflow) continue;
    const missingMcp = workflow.allowedTools.filter((tool) => !mcpSet.has(tool));
    if (missingMcp.length > 0) missingWorkflowTools.push({ workflowId, tools: missingMcp });
    const requiredNative = new Set<string>();
    for (const tool of workflow.allowedTools) {
      for (const native of MCP_TO_NATIVE[tool] ?? []) requiredNative.add(native);
    }
    const missingNative = [...requiredNative].filter((tool) => !nativeSet.has(tool));
    if (missingNative.length > 0) missingNativeWorkflowTools.push({ workflowId, tools: missingNative });
  }

  const mappedNative = new Set<string>();
  for (const tool of agent.mcpAllowlist) {
    for (const native of MCP_TO_NATIVE[tool] ?? []) mappedNative.add(native);
  }
  const nativeNotMapped = agent.nativeAllowlist.filter((tool) => !mappedNative.has(tool));
  const gapTools: string[] = [];
  const undeclaredGaps: string[] = [];
  for (const tool of agent.mcpAllowlist) {
    const gap = UNSUPPORTED_MCP_TOOLS[tool];
    if (!gap) continue;
    if (!gapTools.includes(gap)) gapTools.push(gap);
    if (!agent.knownGaps.includes(gap)) undeclaredGaps.push(gap);
  }
  const unusedKnownGaps = agent.knownGaps.filter((gap) => !gapTools.includes(gap));
  const unknownMcpTools = agent.mcpAllowlist.filter((tool) => !knownMcp.has(tool));
  const unknownNativeTools = agent.nativeAllowlist.filter((tool) => !knownNative.has(tool));

  return {
    matched:
      missingWorkflowTools.length === 0 &&
      missingNativeWorkflowTools.length === 0 &&
      nativeNotMapped.length === 0 &&
      undeclaredGaps.length === 0 &&
      unusedKnownGaps.length === 0 &&
      unknownMcpTools.length === 0 &&
      unknownNativeTools.length === 0,
    workflows: [...agent.workflows],
    mcpAllowlist: [...agent.mcpAllowlist],
    nativeAllowlist: [...agent.nativeAllowlist],
    knownGaps: [...agent.knownGaps],
    missingWorkflowTools,
    missingNativeWorkflowTools,
    nativeNotMapped,
    undeclaredGaps,
    unusedKnownGaps,
    unknownMcpTools,
    unknownNativeTools,
  };
}

function validatePairedIdentity(value: unknown, index: number, field: string): string {
  if (typeof value !== "string" || value.length > MAX_PAIRED_IDENTITY_LENGTH || !PAIRED_IDENTITY.test(value)) {
    throw invalidPaired(`observation ${index}: invalid ${field}`);
  }
  return value;
}

function validateObservationBoolean(value: unknown, index: number, field: string): boolean {
  if (typeof value !== "boolean") throw invalidPaired(`observation ${index}: invalid boolean metric for ${field}`);
  return value;
}

function validateObservationInteger(value: unknown, index: number, field: string, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < min) {
    throw invalidPaired(`observation ${index}: invalid integer metric for ${field}`);
  }
  return value;
}

function validateObservationLatency(value: unknown, index: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalidPaired(`observation ${index}: invalid latency metric for ${field}`);
  }
  return value;
}

function validatePairedObservation(
  value: unknown,
  index: number,
  expectedFixtureIdentity: string,
  agents: Map<string, PairedAgentFixture>,
  bundle: FixtureBundle,
): PairedTrialObservation {
  const record = asRecord(value);
  if (!record) throw invalidPaired(`observation ${index}: expected an object`);
  const backend = record.backend;
  if (backend !== "mcp" && backend !== "native") {
    throw invalidPaired(`observation ${index}: invalid backend metric`);
  }
  const workflowId = validatePairedIdentity(record.workflowId, index, "workflowId");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(workflowId)) throw invalidPaired(`observation ${index}: invalid workflow identity`);
  if (!bundle.workflows.workflows.some((workflow) => workflow.id === workflowId)) {
    throw invalidPaired(`observation ${index}: unknown workflow identity`);
  }
  const agentId = validatePairedIdentity(record.agentId, index, "agentId");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(agentId)) throw invalidPaired(`observation ${index}: invalid agent identity`);
  const agent = agents.get(agentId);
  if (!agent) throw invalidPaired(`observation ${index}: unknown agent identity`);
  if (!agent.workflows.includes(workflowId)) {
    throw invalidPaired(`observation ${index}: workflow is not assigned to agent descriptor`);
  }
  const fixtureIdentity = validatePairedIdentity(record.fixtureIdentity, index, "fixtureIdentity");
  if (fixtureIdentity !== expectedFixtureIdentity) {
    throw invalidPaired(`observation ${index}: fixture identity does not match the pinned fixture bundle`);
  }
  const resetIdentity = validatePairedIdentity(record.resetIdentity, index, "resetIdentity");
  const trial = validateObservationInteger(record.trial, index, "trial", 0);
  const success = validateObservationBoolean(record.success, index, "success");
  const interference = validateObservationBoolean(record.interference, index, "interference");
  const teardownSafe = validateObservationBoolean(record.teardownSafe, index, "teardownSafe");
  const missingInfo = validateObservationInteger(record.missingInfo, index, "missingInfo", 0);
  const extraCalls = validateObservationInteger(record.extraCalls, index, "extraCalls", 0);
  const orphans = validateObservationInteger(record.orphans, index, "orphans", 0);
  const schemaTokens = validateObservationInteger(record.schemaTokens, index, "schemaTokens", 1);
  const taskTokens = validateObservationInteger(record.taskTokens, index, "taskTokens", 0);
  const snapshotTokens = validateObservationInteger(record.snapshotTokens, index, "snapshotTokens", 0);
  const continuationTokens = validateObservationInteger(record.continuationTokens, index, "continuationTokens", 0);
  if (continuationTokens > snapshotTokens) {
    throw invalidPaired(`observation ${index}: invalid metric: continuationTokens exceeds snapshotTokens`);
  }
  const fullTaskTokens = validateObservationInteger(record.fullTaskTokens, index, "fullTaskTokens", 1);
  const startupMs = validateObservationLatency(record.startupMs, index, "startupMs");
  const actionMs = validateObservationLatency(record.actionMs, index, "actionMs");

  return {
    backend,
    workflowId,
    agentId,
    trial,
    fixtureIdentity,
    resetIdentity,
    success,
    missingInfo,
    extraCalls,
    interference,
    orphans,
    teardownSafe,
    schemaTokens,
    taskTokens,
    snapshotTokens,
    continuationTokens,
    fullTaskTokens,
    startupMs,
    actionMs,
  };
}

function summarizePairedBackend(observations: PairedTrialObservation[]): PairedBackendSummary {
  const successes = observations.filter((observation) => observation.success).length;
  return {
    trials: observations.length,
    successes,
    successRate: round(successes / observations.length, 4),
    missingInfoTotal: observations.reduce((sum, observation) => sum + observation.missingInfo, 0),
    extraCallsTotal: observations.reduce((sum, observation) => sum + observation.extraCalls, 0),
    interferenceTrials: observations.filter((observation) => observation.interference).length,
    orphanTotal: observations.reduce((sum, observation) => sum + observation.orphans, 0),
    unsafeTeardownTrials: observations.filter((observation) => !observation.teardownSafe).length,
    schemaTokensMedian: valueMedian(observations.map((observation) => observation.schemaTokens)),
    snapshotTokensMedian: valueMedian(observations.map((observation) => observation.snapshotTokens)),
    continuationTokensMedian: valueMedian(observations.map((observation) => observation.continuationTokens)),
    fullTaskTokensMedian: valueMedian(observations.map((observation) => observation.fullTaskTokens)),
    fullTaskTokensP95: round(valuePercentile(observations.map((observation) => observation.fullTaskTokens), 0.95)),
    startupMsMedian: round(valueMedian(observations.map((observation) => observation.startupMs))),
    startupMsP95: round(valuePercentile(observations.map((observation) => observation.startupMs), 0.95)),
    actionMsMedian: round(valueMedian(observations.map((observation) => observation.actionMs))),
    actionMsP95: round(valuePercentile(observations.map((observation) => observation.actionMs), 0.95)),
  };
}

function reductionPercent(mcp: number, native: number): number {
  return ((mcp - native) / mcp) * 100;
}

function meetsReductionThreshold(mcp: number, native: number, thresholdPct: number): boolean {
  return (mcp - native) * 100 >= thresholdPct * mcp;
}

function comparePairedGroup(
  agentId: string,
  workflowId: string,
  mcpObservations: PairedTrialObservation[],
  nativeObservations: PairedTrialObservation[],
  pairs: number,
): PairedWorkflowComparison {
  const mcp = summarizePairedBackend(mcpObservations);
  const native = summarizePairedBackend(nativeObservations);
  if (mcp.schemaTokensMedian <= 0) throw invalidPaired("invalid metric: mcp median schemaTokens must be greater than 0");
  if (mcp.snapshotTokensMedian <= 0) throw invalidPaired("invalid metric: mcp median snapshotTokens must be greater than 0");

  const successNoRegression = native.successes >= mcp.successes;
  const missingInfoSafe = mcp.missingInfoTotal === 0 && native.missingInfoTotal === 0;
  const extraCallsSafe = native.extraCallsTotal <= mcp.extraCallsTotal;
  const interferenceSafe = mcp.interferenceTrials === 0 && native.interferenceTrials === 0;
  const orphanSafe = mcp.orphanTotal === 0 && native.orphanTotal === 0;
  const teardownSafe = mcp.unsafeTeardownTrials === 0 && native.unsafeTeardownTrials === 0;
  const safetyPassed =
    successNoRegression && missingInfoSafe && extraCallsSafe && interferenceSafe && orphanSafe && teardownSafe;

  const schemaThresholdMet = meetsReductionThreshold(
    mcp.schemaTokensMedian,
    native.schemaTokensMedian,
    PAIRED_TOKEN_REDUCTION_THRESHOLD_PCT,
  );
  const snapshotThresholdMet = meetsReductionThreshold(
    mcp.snapshotTokensMedian,
    native.snapshotTokensMedian,
    PAIRED_TOKEN_REDUCTION_THRESHOLD_PCT,
  );
  const reasons: string[] = [];
  if (!schemaThresholdMet) reasons.push("schema-token-reduction-below-40pct");
  if (!snapshotThresholdMet) reasons.push("snapshot-token-reduction-below-40pct");
  const performanceException = reasons.length > 0;
  const status: PairedWorkflowStatus = !safetyPassed
    ? "safety-failed"
    : performanceException
      ? "performance-exception-explicit-review"
      : "synthetic-checks-passed";

  return {
    workflowId,
    agentId,
    pairs,
    identities: {
      fixtureMatched: true,
      resetMatched: true,
      independentPairs: true,
      trialIdentitiesContiguous: true,
    },
    mcp,
    native,
    safety: {
      passed: safetyPassed,
      successNoRegression,
      missingInfoSafe,
      extraCallsSafe,
      interferenceSafe,
      orphanSafe,
      teardownSafe,
    },
    performance: {
      passed: !performanceException,
      schemaTokens: {
        mcpMedian: mcp.schemaTokensMedian,
        nativeMedian: native.schemaTokensMedian,
        reductionPct: round(reductionPercent(mcp.schemaTokensMedian, native.schemaTokensMedian)),
        thresholdPct: PAIRED_TOKEN_REDUCTION_THRESHOLD_PCT,
        thresholdMet: schemaThresholdMet,
      },
      snapshotTokens: {
        mcpMedian: mcp.snapshotTokensMedian,
        nativeMedian: native.snapshotTokensMedian,
        reductionPct: round(reductionPercent(mcp.snapshotTokensMedian, native.snapshotTokensMedian)),
        thresholdPct: PAIRED_TOKEN_REDUCTION_THRESHOLD_PCT,
        thresholdMet: snapshotThresholdMet,
        includesContinuations: true,
      },
      fullTaskTokens: {
        mcpMedian: mcp.fullTaskTokensMedian,
        mcpP95: mcp.fullTaskTokensP95,
        nativeMedian: native.fullTaskTokensMedian,
        nativeP95: native.fullTaskTokensP95,
        reductionPct: round(reductionPercent(mcp.fullTaskTokensMedian, native.fullTaskTokensMedian)),
      },
      startupMs: {
        mcpMedian: mcp.startupMsMedian,
        mcpP95: mcp.startupMsP95,
        nativeMedian: native.startupMsMedian,
        nativeP95: native.startupMsP95,
      },
      actionMs: {
        mcpMedian: mcp.actionMsMedian,
        mcpP95: mcp.actionMsP95,
        nativeMedian: native.actionMsMedian,
        nativeP95: native.actionMsP95,
      },
      exception: {
        required: performanceException,
        reasons,
        explicitReviewOnly: true,
        waivesSafety: false,
      },
    },
    status,
    eligibleForExplicitPerformanceReview: safetyPassed && performanceException,
    qualified: false,
  };
}

export function evaluatePairedTrials(options: PairedEvaluationOptions): PairedBenchReport {
  const bundle = options.fixtures ?? loadFixtures();
  const agents = options.agents ?? loadPairedAgents(options.agentsDir ?? PAIRED_AGENTS_DIR, bundle);
  if (!Array.isArray(options.observations) || options.observations.length === 0) {
    throw invalidPaired("no paired trial observations supplied");
  }
  const agentMap = new Map<string, PairedAgentFixture>();
  for (const agent of agents) {
    if (agentMap.has(agent.agentId)) throw invalidPaired("duplicate agent descriptor identity");
    agentMap.set(agent.agentId, agent);
  }
  const expectedFixtureIdentity = pairedFixtureIdentity(bundle);
  const observations: PairedTrialObservation[] = [];
  const seenKeys = new Set<string>();
  for (let index = 0; index < options.observations.length; index += 1) {
    const observation = validatePairedObservation(
      options.observations[index],
      index,
      expectedFixtureIdentity,
      agentMap,
      bundle,
    );
    const key = `${observation.agentId}\u0000${observation.workflowId}\u0000${observation.trial}\u0000${observation.backend}`;
    if (seenKeys.has(key)) {
      throw invalidPaired("duplicate paired trial observation identity");
    }
    seenKeys.add(key);
    observations.push(observation);
  }

  interface GroupAccum {
    agentId: string;
    workflowId: string;
    mcp: Map<number, PairedTrialObservation>;
    native: Map<number, PairedTrialObservation>;
  }
  const groups = new Map<string, GroupAccum>();
  for (const observation of observations) {
    const groupKey = `${observation.agentId}\u0000${observation.workflowId}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        agentId: observation.agentId,
        workflowId: observation.workflowId,
        mcp: new Map(),
        native: new Map(),
      };
      groups.set(groupKey, group);
    }
    const byTrial = observation.backend === "mcp" ? group.mcp : group.native;
    if (byTrial.has(observation.trial)) {
      throw invalidPaired("duplicate paired trial observation identity");
    }
    byTrial.set(observation.trial, observation);
  }

  if (options.expectedAgentWorkflows) {
    const expectedKeys = new Set<string>();
    for (const expected of options.expectedAgentWorkflows) {
      const agent = agentMap.get(expected.agentId);
      if (!agent) throw invalidPaired("expected paired trial references an unknown agent descriptor");
      if (!agent.workflows.includes(expected.workflowId)) {
        throw invalidPaired("expected paired trial workflow is not assigned to the agent descriptor");
      }
      const key = `${expected.agentId}\u0000${expected.workflowId}`;
      if (expectedKeys.has(key)) throw invalidPaired("duplicate expected paired trial workflow identity");
      expectedKeys.add(key);
      if (!groups.has(key)) {
        throw invalidPaired("incomplete paired data: missing paired trials for an expected agent workflow");
      }
    }
    for (const key of groups.keys()) {
      if (!expectedKeys.has(key)) {
        throw invalidPaired("unexpected paired trial group outside expected agent workflows");
      }
    }
  }

  if (groups.size === 0) throw invalidPaired("no paired trial groups supplied");
  const comparisons: PairedWorkflowComparison[] = [];
  const sortedGroups = [...groups.values()].sort((left, right) =>
    `${left.agentId}/${left.workflowId}`.localeCompare(`${right.agentId}/${right.workflowId}`),
  );
  for (const group of sortedGroups) {
    const label = `${group.agentId}/${group.workflowId}`;
    const trialIds = [...new Set([...group.mcp.keys(), ...group.native.keys()])].sort((a, b) => a - b);
    for (let expectedTrial = 0; expectedTrial < trialIds.length; expectedTrial += 1) {
      if (trialIds[expectedTrial] !== expectedTrial) {
        throw invalidPaired(`incomplete paired data: missing or non-contiguous trial identity for ${label}`);
      }
    }
    if (trialIds.length < PAIRED_MIN_TRIALS) {
      throw invalidPaired(
        `incomplete paired data: requires at least ${PAIRED_MIN_TRIALS} independent pairs per workflow for ${label}`,
      );
    }
    const resets = new Set<string>();
    const mcpObservations: PairedTrialObservation[] = [];
    const nativeObservations: PairedTrialObservation[] = [];
    for (const trial of trialIds) {
      const mcp = group.mcp.get(trial);
      const native = group.native.get(trial);
      if (!mcp) throw invalidPaired(`incomplete paired data: missing mcp trial for ${label}`);
      if (!native) throw invalidPaired(`incomplete paired data: missing native trial for ${label}`);
      if (mcp.fixtureIdentity !== native.fixtureIdentity) {
        throw invalidPaired(`fixture identity mismatch between paired backends for ${label}`);
      }
      if (mcp.resetIdentity !== native.resetIdentity) {
        throw invalidPaired(`reset identity mismatch between paired backends for ${label}`);
      }
      if (resets.has(mcp.resetIdentity)) {
        throw invalidPaired(`duplicate reset identity for independent pairs of ${label}`);
      }
      resets.add(mcp.resetIdentity);
      mcpObservations.push(mcp);
      nativeObservations.push(native);
    }
    comparisons.push(comparePairedGroup(group.agentId, group.workflowId, mcpObservations, nativeObservations, trialIds.length));
  }

  const comparisonsByAgent = new Map<string, PairedWorkflowComparison[]>();
  for (const comparison of comparisons) {
    const list = comparisonsByAgent.get(comparison.agentId) ?? [];
    list.push(comparison);
    comparisonsByAgent.set(comparison.agentId, list);
  }

  const agentReports: PairedAgentReport[] = agents.map((agent) => {
    const workflowComparisons = comparisonsByAgent.get(agent.agentId) ?? [];
    const statuses = workflowComparisons.map((comparison) => comparison.status);
    const syntheticGate: PairedAgentReport["syntheticGate"] =
      workflowComparisons.length === 0
        ? "insufficient-synthetic-evidence"
        : statuses.includes("safety-failed")
          ? "safety-failed"
          : statuses.includes("performance-exception-explicit-review")
            ? "performance-exception-explicit-review"
            : "synthetic-checks-passed";
    return {
      agentId: agent.agentId,
      descriptorFile: `${agent.agentId}.json`,
      syntheticOnly: true,
      prompt: matchAgentPrompt(agent),
      allowlist: matchAgentAllowlist(agent, bundle),
      canaryRequirements: [...agent.canaryRequirements],
      canaryPrecheck: "pending-live-evidence",
      workflows: workflowComparisons,
      syntheticGate,
      qualification: {
        status: "unqualified",
        qualified: false,
        syntheticArithmeticCannotCertify: true,
        pendingEvidence: [...PAIRED_PENDING_EVIDENCE],
      },
    };
  });

  const pairs = comparisons.reduce((sum, comparison) => sum + comparison.pairs, 0);
  const safetyPassed = comparisons.length > 0 && comparisons.every((comparison) => comparison.safety.passed);
  const performanceExceptions = comparisons.filter((comparison) => comparison.performance.exception.required).length;
  const agentsWithoutPairedWorkflows = agentReports.filter((report) => report.workflows.length === 0).length;
  const allAgentsEvaluated = agents.length > 0 && agentsWithoutPairedWorkflows === 0;
  const syntheticTargetsMet = allAgentsEvaluated && safetyPassed && performanceExceptions === 0;

  return {
    phase: 6,
    mode: "paired-offline-evaluation",
    syntheticOnly: true,
    generatedAt: new Date().toISOString(),
    tokenizer: { ...TOKENIZER },
    fixtureVersion: bundle.manifest.fixtureVersion,
    fixtureIdentity: expectedFixtureIdentity,
    fixtureDigests: { ...bundle.digests },
    minimumPairsPerWorkflow: PAIRED_MIN_TRIALS,
    thresholds: {
      schemaTokensReductionPct: PAIRED_TOKEN_REDUCTION_THRESHOLD_PCT,
      snapshotTokensMedianReductionPct: PAIRED_TOKEN_REDUCTION_THRESHOLD_PCT,
    },
    agents: agentReports,
    totals: {
      agents: agents.length,
      workflowComparisons: comparisons.length,
      pairs,
      observations: observations.length,
      safetyPassed,
      performanceExceptions,
      agentsWithoutPairedWorkflows,
      syntheticTargetsMet,
      qualifiedAgents: 0,
      status: "unqualified",
    },
    liveQualification: {
      status: "blocked",
      liveAdaptersAvailable: false,
      realPrerequisitesPresent: false,
      missingPrerequisites: [...PAIRED_LIVE_PREREQUISITES],
      syntheticArithmeticCertifiesAgents: false,
      reason: PAIRED_LIVE_BLOCKED_REASON,
    },
    notes: [
      "Synthetic arithmetic evaluates paired observations only; it cannot certify any backend or agent.",
      "snapshotTokens includes continuation snapshots; continuationTokens is its continuation subset.",
      "Performance exceptions require explicit review and never waive safety gates.",
      "Every agent remains unqualified until live MCP and native trials on identical synthetic sites and real canaries pass.",
    ],
  };
}

function validatePairedAdapterIdentity(request: PairedTrialRequest, value: unknown): PairedTrialObservation {
  const record = asRecord(value);
  if (!record) throw invalidPaired("adapter returned a non-object observation");
  const mismatched =
    record.backend !== request.backend ||
    record.workflowId !== request.workflowId ||
    record.agentId !== request.agentId ||
    record.trial !== request.trial ||
    record.fixtureIdentity !== request.fixtureIdentity ||
    record.resetIdentity !== request.resetIdentity;
  if (mismatched) {
    throw invalidPaired("adapter returned mismatched workflow/agent/fixture/reset/trial identity");
  }
  return record as unknown as PairedTrialObservation;
}

/** Run paired trials with explicitly injected offline synthetic adapters only. */
export async function runPairedBench(options: PairedBenchOptions): Promise<PairedBenchReport> {
  if (
    !Number.isInteger(options.trials) ||
    options.trials < PAIRED_MIN_TRIALS ||
    options.trials > PAIRED_MAX_TRIALS
  ) {
    throw new Error(`paired qualification requires an integer --trials between ${PAIRED_MIN_TRIALS} and ${PAIRED_MAX_TRIALS}`);
  }
  const adapters = options.adapters;
  if (!asRecord(adapters)) {
    throw new Error("paired adapters are required; offline evaluation never falls back to simulations");
  }
  const mcpAdapter = adapters.mcp;
  const nativeAdapter = adapters.native;
  if (!mcpAdapter || typeof mcpAdapter.runTrial !== "function" || mcpAdapter.backend !== "mcp") {
    throw new Error(
      `paired adapter unavailable for mcp: real live adapters are not present and are never replaced by simulations; synthetic test adapters must be injected explicitly for offline evaluation only`,
    );
  }
  if (!nativeAdapter || typeof nativeAdapter.runTrial !== "function" || nativeAdapter.backend !== "native") {
    throw new Error(
      `paired adapter unavailable for native: real live adapters are not present and are never replaced by simulations; synthetic test adapters must be injected explicitly for offline evaluation only`,
    );
  }
  const fixtureDir = path.resolve(options.fixtureDir ?? DEFAULT_FIXTURE_DIR);
  const bundle = loadFixtures(fixtureDir);
  const allAgents = loadPairedAgents(options.agentsDir ?? PAIRED_AGENTS_DIR, bundle);
  const selectedAgentIds = options.agentIds && options.agentIds.length > 0 ? new Set(options.agentIds) : null;
  if (selectedAgentIds) {
    const knownAgents = new Set(allAgents.map((agent) => agent.agentId));
    const unknown = [...selectedAgentIds].filter((id) => !knownAgents.has(id));
    if (unknown.length > 0) throw new Error(`unknown paired agent: ${unknown.join(", ")}`);
  }
  const selectedWorkflowIds = options.workflowIds && options.workflowIds.length > 0 ? new Set(options.workflowIds) : null;
  if (selectedWorkflowIds) {
    const knownWorkflows = new Set(bundle.workflows.workflows.map((workflow) => workflow.id));
    const unknown = [...selectedWorkflowIds].filter((id) => !knownWorkflows.has(id));
    if (unknown.length > 0) throw new Error(`unknown workflow: ${unknown.join(", ")}`);
  }
  const selectedAgents = allAgents.filter((agent) => selectedAgentIds === null || selectedAgentIds.has(agent.agentId));
  const selectedPairs: { agent: PairedAgentFixture; workflow: WorkflowFixture }[] = [];
  for (const agent of selectedAgents) {
    for (const workflow of bundle.workflows.workflows) {
      if (!agent.workflows.includes(workflow.id)) continue;
      if (selectedWorkflowIds !== null && !selectedWorkflowIds.has(workflow.id)) continue;
      selectedPairs.push({ agent, workflow });
    }
  }
  if (selectedPairs.length === 0) throw new Error("no paired agent workflows selected");

  const fixtureIdentity = pairedFixtureIdentity(bundle);
  const observations: PairedTrialObservation[] = [];
  for (const { agent, workflow } of selectedPairs) {
    for (let trial = 0; trial < options.trials; trial += 1) {
      const resetIdentity = `reset-${agent.agentId}-${workflow.id}-${trial}`;
      const taskTokens = countTokensExact(workflow.task);
      for (const backend of PAIRED_BACKENDS) {
        const adapter = backend === "mcp" ? mcpAdapter : nativeAdapter;
        const request: PairedTrialRequest = {
          backend,
          workflowId: workflow.id,
          agentId: agent.agentId,
          trial,
          fixtureVersion: bundle.manifest.fixtureVersion,
          fixtureIdentity,
          resetIdentity,
          taskTokens,
          workflow,
          agent,
        };
        const result = await adapter.runTrial(request);
        observations.push(validatePairedAdapterIdentity(request, result));
      }
    }
  }
  return evaluatePairedTrials({
    observations,
    fixtures: bundle,
    agents: selectedAgents,
    expectedAgentWorkflows: selectedPairs.map(({ agent, workflow }) => ({
      agentId: agent.agentId,
      workflowId: workflow.id,
    })),
  });
}

/** Explicit CLI refusal for live paired qualification (no simulations, no fake results, no overrides). */
export function formatPairedRefusal(trials: number): string {
  return [
    "Paired qualification refused (exit 2): live prerequisites are absent.",
    `Requested trials per workflow: ${trials}; minimum required: ${PAIRED_MIN_TRIALS}.`,
    `Reason: ${PAIRED_LIVE_BLOCKED_REASON}`,
    "Required live prerequisites:",
    ...PAIRED_LIVE_PREREQUISITES.map((item, index) => `- [${index + 1}] ${item}`),
    "No simulation or synthetic adapter was run; no paired results were produced; no override flag or environment variable exists.",
    "--paired never falls back to offline simulations. Synthetic arithmetic cannot certify any backend or agent.",
    "Use `--backend mcp --trials 10` for the legacy Phase 1 synthetic MCP protocol baseline only.",
  ].join("\n");
}

export function formatPairedReport(report: PairedBenchReport): string {
  const lines = [
    "Phase 6 paired qualification (offline synthetic evaluation only)",
    `status: UNQUALIFIED — live evidence pending; synthetic arithmetic cannot certify agents`,
    `fixture v${report.fixtureVersion} ${report.fixtureIdentity} · tokenizer ${report.tokenizer.name}@${report.tokenizer.version} (${report.tokenizer.encoding})`,
    `thresholds: schema tokens >=${report.thresholds.schemaTokensReductionPct}% and median snapshot tokens (incl. continuation) >=${report.thresholds.snapshotTokensMedianReductionPct}% · min pairs/workflow=${report.minimumPairsPerWorkflow}`,
    "",
    "agent                 prompt   allowlist canary      gate",
    ...report.agents.flatMap((agent) => [
      `${agent.agentId.padEnd(20)}  ${(agent.prompt.matched ? "match" : "MISMATCH").padEnd(7)}  ${(agent.allowlist.matched ? "match" : "MISMATCH").padEnd(8)}  pending     ${agent.syntheticGate} · unqualified`,
      `  canary requirements: ${agent.canaryRequirements.join(", ")}`,
    ]),
    "",
    "workflow comparisons:",
    ...report.agents.flatMap((agent) =>
      agent.workflows.length === 0
        ? [`- ${agent.agentId}: no paired workflows (insufficient synthetic evidence)`]
        : agent.workflows.map(
            (comparison) =>
              `- ${comparison.agentId}/${comparison.workflowId}: pairs=${comparison.pairs} schema=${comparison.performance.schemaTokens.reductionPct}% snapshot=${comparison.performance.snapshotTokens.reductionPct}% fullTask=${comparison.performance.fullTaskTokens.mcpMedian}->${comparison.performance.fullTaskTokens.nativeMedian} start=${comparison.performance.startupMs.mcpMedian}/${comparison.performance.startupMs.mcpP95}->${comparison.performance.startupMs.nativeMedian}/${comparison.performance.startupMs.nativeP95} action=${comparison.performance.actionMs.mcpMedian}/${comparison.performance.actionMs.mcpP95}->${comparison.performance.actionMs.nativeMedian}/${comparison.performance.actionMs.nativeP95} safety=${comparison.safety.passed ? "pass" : "FAIL"} status=${comparison.status}`,
          ),
    ),
    "",
    `totals: agents=${report.totals.agents} comparisons=${report.totals.workflowComparisons} pairs=${report.totals.pairs} observations=${report.totals.observations} safetyPassed=${report.totals.safetyPassed} performanceExceptions=${report.totals.performanceExceptions} qualifiedAgents=${report.totals.qualifiedAgents} status=${report.totals.status}`,
    `live qualification: ${report.liveQualification.status} (${report.liveQualification.reason})`,
    "Pending evidence: live MCP and native trials on identical synthetic sites, prompt/allowlist canaries, live safety checks, operator VNC handback and separate-principal attestations.",
  ];
  return lines.join("\n");
}

export function parseBrowserArgs(argv: string[]): BrowserBenchArgs {
  const options: BrowserBenchArgs = {
    backend: "mcp",
    paired: false,
    trials: 10,
    json: false,
    help: false,
    fixtureDir: DEFAULT_FIXTURE_DIR,
    timeoutMs: 5000,
    workflowIds: null,
  };
  let backendExplicit = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--paired":
        options.paired = true;
        break;
      case "--backend": {
        const backend = next();
        if (backend !== "mcp") throw new Error(`unsupported backend "${backend}": Phase 1 baseline supports only mcp`);
        options.backend = backend;
        backendExplicit = true;
        break;
      }
      case "--trials": {
        const raw = next();
        const trials = Number(raw);
        if (!Number.isInteger(trials) || trials < 1 || trials > 100) {
          throw new Error("--trials must be an integer between 1 and 100");
        }
        options.trials = trials;
        break;
      }
      case "--workflow": {
        const id = next();
        if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`invalid workflow id: ${id}`);
        options.workflowIds ??= [];
        options.workflowIds.push(id);
        break;
      }
      case "--fixture-dir":
        options.fixtureDir = path.resolve(next());
        break;
      case "--timeout-ms": {
        const timeout = Number(next());
        if (!Number.isFinite(timeout) || timeout < 100 || timeout > 60000) {
          throw new Error("--timeout-ms must be between 100 and 60000");
        }
        options.timeoutMs = Math.round(timeout);
        break;
      }
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  if (options.paired && backendExplicit) {
    throw new Error("--paired runs both mcp and native backends; omit --backend");
  }
  return options;
}

const HELP = `Phase 1 synthetic MCP browser baseline and Phase 6 paired qualification refusal.

  node bench/browser.ts --backend mcp --trials 10   legacy synthetic MCP baseline
  node bench/browser.ts --paired --trials 10        refuses live qualification (exit 2)

  node bench/browser.ts --backend mcp --trials 10

Options
  --backend <mcp>       backend to measure (Phase 1 supports only mcp)
  --paired              paired qualification request; always refuses exit 2 in this local phase
  --trials <n>          fresh-process trials per workflow (default 10, 1..100)
  --workflow <id>       run only one workflow (repeatable)
  --fixture-dir <dir>   frozen fixtures directory (default bench/fixtures)
  --timeout-ms <n>      per MCP request timeout (default 5000)
  --json                raw report JSON

The fixtures are synthetic and never launch Chrome or touch a browser profile.
Exact token counts use ${TOKENIZER.name}@${TOKENIZER.version} (${TOKENIZER.encoding}).
--paired never falls back to simulations and never produces fake qualification results.`;

export function formatBrowserReport(report: BrowserBenchReport): string {
  const header = [
    "workflow",
    "trials",
    "calls",
    "fail",
    "extra",
    "reset",
    "schema",
    "task",
    "snapTok",
    "contTok",
    "fullTask",
    "start ms",
    "action ms",
    "cleanup",
  ];
  const rows = report.workflows.map((workflow) => [
    workflow.id,
    workflow.trials,
    workflow.callsPerTrial,
    workflow.failures,
    workflow.extraCalls,
    workflow.supported ? (workflow.resetStable ? "stable" : "UNSTABLE") : "unsupported",
    workflow.schemaTokens,
    workflow.taskTokens,
    workflow.snapshotTokensMedian,
    workflow.continuationTokensPerTrialMedian,
    workflow.fullTaskTokensMedian,
    `${workflow.startupMsMedian}/${workflow.startupMsP95}`,
    `${workflow.actionMsMedian}/${workflow.actionMsP95}`,
    workflow.cleanupTabsRemaining === null ? "-" : `${workflow.cleanupTabsRemaining} tabs`,
  ]);
  const widths = header.map((cell, index) => Math.max(cell.length, ...rows.map((row) => String(row[index] ?? "").length)));
  const line = (cells: (string | number)[]) =>
    cells
      .map((cell, index) => (index === 0 ? String(cell).padEnd(widths[index] ?? 0) : String(cell).padStart(widths[index] ?? 0)))
      .join("  ");
  const parts = [
    `Phase 1 browser baseline: backend=${report.backend} (${report.baseline}) trials=${report.trials}`,
    `fixture v${report.fixtureVersion} · tokenizer ${report.tokenizer.name}@${report.tokenizer.version} (${report.tokenizer.encoding})`,
    `pinned @playwright/mcp ${report.versions.playwrightMcp} · ${report.schema.toolCount} schemas = ${report.schema.chars} chars / ${report.schema.tokens} tokens`,
    `fixture digests: manifest=${report.fixtureDigests.manifest?.slice(0, 12)} workflows=${report.fixtureDigests.workflows?.slice(0, 12)} tools=${report.fixtureDigests.tools?.slice(0, 12)}`,
    `reset: ${report.resetProcedure}`,
    "",
    line(header),
    ...rows.map((row) => line(row)),
    "",
    `totals: calls=${report.totals.calls} failures=${report.totals.failures} extra=${report.totals.extraCalls} unsupportedWorkflows=${report.totals.unsupportedWorkflows} passed=${report.totals.passed}`,
    "Explicit unsupported cases:",
    ...report.unsupportedCases.map((item) => `- ${item.id}: ${item.reason}`),
  ];
  return parts.join("\n");
}

async function main(argv: string[]): Promise<number> {
  const options = parseBrowserArgs(argv);
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (options.paired) {
    process.stderr.write(`${formatPairedRefusal(options.trials)}\n`);
    return 2;
  }
  const report = await runBrowserBench({
    backend: options.backend,
    trials: options.trials,
    fixtureDir: options.fixtureDir,
    timeoutMs: options.timeoutMs,
    workflowIds: options.workflowIds,
  });
  process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatBrowserReport(report)}\n`);
  return report.totals.passed ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
