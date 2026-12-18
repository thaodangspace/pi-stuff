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
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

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

export function parseBrowserArgs(argv: string[]): BrowserBenchArgs {
  const options: BrowserBenchArgs = {
    backend: "mcp",
    trials: 10,
    json: false,
    help: false,
    fixtureDir: DEFAULT_FIXTURE_DIR,
    timeoutMs: 5000,
    workflowIds: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--backend": {
        const backend = next();
        if (backend !== "mcp") throw new Error(`unsupported backend "${backend}": Phase 1 baseline supports only mcp`);
        options.backend = backend;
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
  return options;
}

const HELP = `Phase 1 synthetic MCP browser baseline.

  node bench/browser.ts --backend mcp --trials 10

Options
  --backend <mcp>       backend to measure (Phase 1 supports only mcp)
  --trials <n>          fresh-process trials per workflow (default 10, 1..100)
  --workflow <id>       run only one workflow (repeatable)
  --fixture-dir <dir>   frozen fixtures directory (default bench/fixtures)
  --timeout-ms <n>      per MCP request timeout (default 5000)
  --json                raw report JSON

The fixtures are synthetic and never launch Chrome or touch a browser profile.
Exact token counts use ${TOKENIZER.name}@${TOKENIZER.version} (${TOKENIZER.encoding}).`;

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
