import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_FIXTURE_DIR,
  PAIRED_AGENTS_DIR,
  PAIRED_LIVE_PREREQUISITES,
  PAIRED_MIN_TRIALS,
  REQUIRED_WORKFLOWS,
  evaluatePairedTrials,
  extractSnapshot,
  formatBrowserReport,
  formatPairedRefusal,
  formatPairedReport,
  loadFixtures,
  loadPairedAgents,
  measureSchemaTokens,
  pairedFixtureIdentity,
  parseBrowserArgs,
  runBrowserBench,
  runPairedBench,
  type ManifestFixture,
  type McpToolsFixture,
  type PairedAgentFixture,
  type PairedTrialAdapter,
  type PairedTrialObservation,
  type PairedTrialRequest,
  type PairedWorkflowComparison,
  type WorkflowsFixture,
} from "../bench/browser.ts";
import { TOKENIZER, countTokensExact } from "../bench/context.ts";

async function scratchFixtures(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-browser-fixtures-"));
  await cp(DEFAULT_FIXTURE_DIR, dir, { recursive: true });
  return dir;
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

test("fixture bundle pins @playwright/mcp 0.0.86 schemas, tokenizer, and all workflows", () => {
  const bundle = loadFixtures();
  assert.equal(bundle.manifest.fixtureVersion, 1);
  assert.deepEqual(bundle.manifest.tokenizer, TOKENIZER);
  assert.equal(bundle.manifest.versions.playwrightMcp, "0.0.86");
  assert.equal(bundle.tools.source.package, "@playwright/mcp");
  assert.equal(bundle.tools.source.version, "0.0.86");
  assert.equal(bundle.tools.tools.length, 25);
  assert.equal(bundle.tools.expected.piSchemaChars, 18803);
  assert.equal(bundle.tools.expected.piSchemaTokens, 4038);
  assert.deepEqual(
    measureSchemaTokens(bundle.tools.tools).perTool["mcp__browser__browser_navigate"],
    { chars: 289, tokens: 69 },
  );
  assert.deepEqual(
    bundle.workflows.workflows.map((workflow) => workflow.id),
    [...REQUIRED_WORKFLOWS],
  );
  for (const unsupported of ["evaluate", "upload", "hover", "dialog", "real-vm-chrome", "real-vnc-takeover", "real-shared-profile-concurrency"]) {
    assert.ok(bundle.manifest.unsupportedCases.some((item) => item.id === unsupported), `missing unsupported case ${unsupported}`);
  }
  assert.match(bundle.digests.manifest ?? "", /^[0-9a-f]{64}$/);
  assert.match(bundle.digests.workflows ?? "", /^[0-9a-f]{64}$/);
  assert.match(bundle.digests.tools ?? "", /^[0-9a-f]{64}$/);
});

test("frozen fixtures have exact schema, task, snapshot, and full-task token counts", async () => {
  const bundle = loadFixtures();
  const expected: Record<string, { schema: number; task: number; snapshot: number[] }> = {
    search: { schema: 734, task: 27, snapshot: [152, 71] },
    "long-list": { schema: 637, task: 30, snapshot: [2632, 2632] },
    "dynamic-form": { schema: 1032, task: 38, snapshot: [106, 118, 121, 123, 125, 43] },
    "duplicate-control": { schema: 480, task: 30, snapshot: [83, 72] },
    redirect: { schema: 352, task: 32, snapshot: [56, 41] },
    frame: { schema: 657, task: 30, snapshot: [92, 95, 98] },
    popup: { schema: 675, task: 25, snapshot: [41, 41, 41] },
    takeover: { schema: 480, task: 38, snapshot: [78, 67, 51] },
    concurrency: { schema: 490, task: 29, snapshot: [40, 40, 40, 40] },
  };
  for (const workflow of bundle.workflows.workflows) {
    const pin = expected[workflow.id];
    assert.ok(pin, workflow.id);
    const schema = measureSchemaTokens(bundle.tools.tools, workflow.allowedTools);
    assert.equal(schema.tokens, pin.schema, `${workflow.id} schema tokens`);
    assert.equal(countTokensExact(workflow.task), pin.task, `${workflow.id} task tokens`);
    const snapshots = workflow.steps.flatMap((step) =>
      step.response?.snapshot !== undefined ? [countTokensExact(String(step.response.snapshot))] : [],
    );
    assert.deepEqual(snapshots, pin.snapshot, `${workflow.id} snapshot tokens`);
  }
  const report = await runBrowserBench({ backend: "mcp", trials: 1 });
  assert.equal(report.workflows.length, 9);
  assert.equal(report.totals.passed, true);
  assert.equal(report.totals.failures, 0);
  assert.equal(report.totals.extraCalls, 0);
  assert.equal(report.schema.tokens, 4038);
  assert.equal(report.tokenizer.version, "4.1.2");
  const fullTask: Record<string, number> = {
    search: 1150,
    "long-list": 6061,
    "dynamic-form": 2074,
    "duplicate-control": 786,
    redirect: 614,
    frame: 1148,
    popup: 1213,
    takeover: 885,
    concurrency: 971,
  };
  for (const workflow of report.workflows) {
    assert.equal(workflow.supported, true);
    assert.equal(workflow.failures, 0, `${workflow.id} failures`);
    assert.equal(workflow.failedTrials, 0);
    assert.equal(workflow.extraCalls, 0);
    assert.equal(workflow.resetStable, true, `${workflow.id} reset`);
    assert.equal(workflow.schemaTokens, expected[workflow.id]!.schema);
    assert.equal(workflow.taskTokens, expected[workflow.id]!.task);
    assert.equal(workflow.fullTaskTokensMedian, fullTask[workflow.id], `${workflow.id} full-task tokens`);
    assert.equal(workflow.cleanupTabsRemaining, 0);
    assert.ok(workflow.startupMsMedian >= 0);
    assert.ok(workflow.actionMsMedian >= 0);
    assert.ok(workflow.transcriptDigest.length === 64);
  }
  const longList = report.workflows.find((workflow) => workflow.id === "long-list");
  assert.equal(longList?.snapshotCallsPerTrial, 2);
  assert.equal(longList?.continuationCallsPerTrial, 1);
  assert.equal(longList?.continuationTokensPerTrialMedian, 2632);
  const takeover = report.workflows.find((workflow) => workflow.id === "takeover");
  assert.equal(takeover?.externalEventsPerTrial, 1);
  const concurrency = report.workflows.find((workflow) => workflow.id === "concurrency");
  assert.deepEqual(concurrency?.parallelGroupsObserved, [1]);
  assert.equal(concurrency?.snapshotCallsPerTrial, 4);
  assert.equal(concurrency?.continuationCallsPerTrial, 3);
  assert.match(formatBrowserReport(report), /backend=mcp \(synthetic-mcp-protocol\)/);
  assert.match(formatBrowserReport(report), /Explicit unsupported cases:/);
});

test("repeated trials reset to the same frozen transcript", async () => {
  const first = await runBrowserBench({ backend: "mcp", trials: 2, workflowIds: ["search"] });
  assert.equal(first.workflows.length, 1);
  const search = first.workflows[0]!;
  assert.equal(search.resetStable, true);
  assert.equal(search.failures, 0);
  assert.equal(search.trials, 2);
  assert.equal(search.fullTaskTokensMedian, 1150);
  assert.equal(search.transcriptDigest.length, 64);
  const second = await runBrowserBench({ backend: "mcp", trials: 1, workflowIds: ["search"] });
  assert.equal(second.workflows[0]?.transcriptDigest, search.transcriptDigest);
});

test("parseBrowserArgs validates backend, trials, and options", () => {
  const parsed = parseBrowserArgs(["--backend", "mcp", "--trials", "10", "--workflow", "search", "--json"]);
  assert.equal(parsed.backend, "mcp");
  assert.equal(parsed.trials, 10);
  assert.deepEqual(parsed.workflowIds, ["search"]);
  assert.equal(parsed.json, true);
  assert.equal(parsed.help, false);
  assert.equal(parseBrowserArgs(["--help"]).help, true);
  assert.throws(() => parseBrowserArgs(["--backend", "native"]), /supports only mcp/);
  assert.throws(() => parseBrowserArgs(["--trials", "0"]), /between 1 and 100/);
  assert.throws(() => parseBrowserArgs(["--trials", "101"]), /between 1 and 100/);
  assert.throws(() => parseBrowserArgs(["--trials", "1.5"]), /between 1 and 100/);
  assert.throws(() => parseBrowserArgs(["--trials"]), /needs a value/);
  assert.throws(() => parseBrowserArgs(["--bogus"]), /unknown option/);
  assert.throws(() => parseBrowserArgs(["--timeout-ms", "50"]), /between 100 and 60000/);
  assert.throws(() => parseBrowserArgs(["--workflow", "../escape"]), /invalid workflow id/);
});

test("negative: tampered fixture pins and assertions fail closed", async () => {
  await assert.rejects(
    () => runBrowserBench({ backend: "native" as unknown as "mcp", trials: 1 }),
    /unsupported backend "native"/,
  );
  await assert.rejects(() => runBrowserBench({ backend: "mcp", trials: 1, workflowIds: ["ghost"] }), /unknown workflow/);

  const tokenizerDir = await scratchFixtures();
  try {
    const manifestFile = path.join(tokenizerDir, "manifest.json");
    const manifest = await readJson<ManifestFixture>(manifestFile);
    manifest.tokenizer = { ...manifest.tokenizer, version: "0.0.0" };
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2));
    assert.throws(() => loadFixtures(tokenizerDir), /tokenizer mismatch/);
  } finally {
    await rm(tokenizerDir, { recursive: true, force: true });
  }

  const schemaDir = await scratchFixtures();
  try {
    const toolsFile = path.join(schemaDir, "mcp-tools.json");
    const tools = await readJson<McpToolsFixture>(toolsFile);
    tools.expected.piSchemaTokens += 1;
    await writeFile(toolsFile, JSON.stringify(tools, null, 2));
    assert.throws(() => loadFixtures(schemaDir), /schema fixture drift/);
  } finally {
    await rm(schemaDir, { recursive: true, force: true });
  }

  const missingDir = await scratchFixtures();
  try {
    const workflowsFile = path.join(missingDir, "workflows.json");
    const workflows = await readJson<WorkflowsFixture>(workflowsFile);
    workflows.workflows = workflows.workflows.filter((workflow) => workflow.id !== "frame");
    await writeFile(workflowsFile, JSON.stringify(workflows, null, 2));
    assert.throws(() => loadFixtures(missingDir), /missing required frozen workflow fixture: frame/);
  } finally {
    await rm(missingDir, { recursive: true, force: true });
  }

  const assertionDir = await scratchFixtures();
  try {
    const workflowsFile = path.join(assertionDir, "workflows.json");
    const workflows = await readJson<WorkflowsFixture>(workflowsFile);
    const search = workflows.workflows.find((workflow) => workflow.id === "search");
    assert.ok(search);
    search.steps[0]!.assert = { contains: ["IMPOSSIBLE_ASSERTION_TOKEN"] };
    await writeFile(workflowsFile, JSON.stringify(workflows, null, 2));
    const report = await runBrowserBench({ backend: "mcp", trials: 1, fixtureDir: assertionDir, workflowIds: ["search"] });
    assert.equal(report.totals.passed, false);
    assert.ok(report.totals.failures > 0);
    assert.ok(report.workflows[0]!.assertionFailures.some((failure) => failure.includes("IMPOSSIBLE_ASSERTION_TOKEN")));
  } finally {
    await rm(assertionDir, { recursive: true, force: true });
  }
});

test("extractSnapshot separates sections and continuation snapshot text", () => {
  const text = [
    "### Result",
    "Navigated to https://fixture.invalid/a",
    "### Page",
    "- Page URL: https://fixture.invalid/a",
    "### Snapshot",
    "```yaml",
    '- generic [ref=e1]:\n  - heading "A" [ref=e2]',
    "```",
  ].join("\n");
  const parsed = extractSnapshot(text);
  assert.equal(parsed.sections.Result, "Navigated to https://fixture.invalid/a");
  assert.equal(parsed.snapshot, '- generic [ref=e1]:\n  - heading "A" [ref=e2]');
  assert.equal(extractSnapshot("### Result\nno snapshot").snapshot, null);
});

// ---------------------------------------------------------------------------
// Phase 6 local preparation tests (offline synthetic only)
// ---------------------------------------------------------------------------

interface PairedDatasetOptions {
  agentId?: string;
  workflowId?: string;
  pairs?: number;
  fixtureIdentity?: string;
  mcpSchema?: number;
  nativeSchema?: number;
  mcpSnapshot?: number;
  nativeSnapshot?: number;
  patch?: (observation: PairedTrialObservation, backend: "mcp" | "native", trial: number) => void;
}

function pairedObservation(
  backend: "mcp" | "native",
  trial: number,
  options: PairedDatasetOptions = {},
): PairedTrialObservation {
  const agentId = options.agentId ?? "reddit";
  const workflowId = options.workflowId ?? "search";
  const identity = options.fixtureIdentity ?? pairedFixtureIdentity(loadFixtures());
  const snapshotTokens = backend === "mcp" ? options.mcpSnapshot ?? 1000 : options.nativeSnapshot ?? 600;
  const observation: PairedTrialObservation = {
    backend,
    workflowId,
    agentId,
    trial,
    fixtureIdentity: identity,
    resetIdentity: `reset-${agentId}-${workflowId}-${trial}`,
    success: true,
    missingInfo: 0,
    extraCalls: 0,
    interference: false,
    orphans: 0,
    teardownSafe: true,
    schemaTokens: backend === "mcp" ? options.mcpSchema ?? 1000 : options.nativeSchema ?? 600,
    taskTokens: 30,
    snapshotTokens,
    continuationTokens: backend === "mcp" ? Math.min(100, snapshotTokens) : Math.min(50, snapshotTokens),
    fullTaskTokens: backend === "mcp" ? 1500 : 900,
    startupMs: backend === "mcp" ? 10 + trial : 12 + trial,
    actionMs: backend === "mcp" ? 1 + trial / 10 : 1.2 + trial / 10,
  };
  options.patch?.(observation, backend, trial);
  return observation;
}

function pairedDataset(options: PairedDatasetOptions = {}): PairedTrialObservation[] {
  const pairs = options.pairs ?? PAIRED_MIN_TRIALS;
  const observations: PairedTrialObservation[] = [];
  for (let trial = 0; trial < pairs; trial += 1) {
    observations.push(pairedObservation("mcp", trial, options));
    observations.push(pairedObservation("native", trial, options));
  }
  return observations;
}

function observationFromRequest(request: PairedTrialRequest): PairedTrialObservation {
  const mcp = request.backend === "mcp";
  return {
    backend: request.backend,
    workflowId: request.workflowId,
    agentId: request.agentId,
    trial: request.trial,
    fixtureIdentity: request.fixtureIdentity,
    resetIdentity: request.resetIdentity,
    success: true,
    missingInfo: 0,
    extraCalls: 0,
    interference: false,
    orphans: 0,
    teardownSafe: true,
    schemaTokens: mcp ? 1000 : 400,
    taskTokens: request.taskTokens,
    snapshotTokens: mcp ? 1000 : 300,
    continuationTokens: mcp ? 100 : 30,
    fullTaskTokens: mcp ? 1500 : 800,
    startupMs: mcp ? 10 + request.trial : 12 + request.trial,
    actionMs: mcp ? 1 + request.trial / 10 : 1.3 + request.trial / 10,
  };
}

function pairedAdapter(
  backend: "mcp" | "native",
  calls: PairedTrialRequest[],
): PairedTrialAdapter {
  return {
    backend,
    runTrial(request) {
      calls.push(request);
      return observationFromRequest(request);
    },
  };
}

function redditAgent(bundle = loadFixtures()): PairedAgentFixture {
  const agent = loadPairedAgents(undefined, bundle).find((item) => item.agentId === "reddit");
  assert.ok(agent);
  return agent;
}

test("paired agent descriptors are isolated synthetic metadata and report matches", async () => {
  const bundle = loadFixtures();
  const agents = loadPairedAgents(undefined, bundle);
  assert.deepEqual(
    agents.map((agent) => agent.agentId).sort(),
    ["appstoreconnect", "browser-vm", "engineering", "reddit", "slack", "threads"],
  );
  assert.equal(agents.length, 6);
  const files = (await readdir(PAIRED_AGENTS_DIR)).filter((name) => name.endsWith(".json")).sort();
  assert.equal(files.length, 6);
  for (const file of files) {
    const text = await readFile(path.join(PAIRED_AGENTS_DIR, file), "utf8");
    assert.doesNotMatch(text, /tokenFile|tokenEnv|profileDirName|chromeUserDataDir|\/Users\/|~\/|secrets\/|memory\//);
    const raw = JSON.parse(text) as Record<string, unknown>;
    assert.equal(raw.syntheticOnly, true, file);
    assert.equal(raw.schemaVersion, 1, file);
  }
  const observations: PairedTrialObservation[] = [];
  for (const agent of agents) {
    for (const workflowId of agent.workflows) {
      observations.push(...pairedDataset({ agentId: agent.agentId, workflowId }));
    }
  }
  assert.ok(observations.length > 500);
  const report = evaluatePairedTrials({
    observations,
    fixtures: bundle,
    agents,
    expectedAgentWorkflows: agents.flatMap((agent) => agent.workflows.map((workflowId) => ({ agentId: agent.agentId, workflowId }))),
  });
  assert.equal(report.syntheticOnly, true);
  assert.equal(report.agents.length, 6);
  assert.equal(report.totals.qualifiedAgents, 0);
  assert.equal(report.totals.status, "unqualified");
  assert.equal(report.liveQualification.status, "blocked");
  assert.equal(report.liveQualification.syntheticArithmeticCertifiesAgents, false);
  for (const agent of report.agents) {
    assert.equal(agent.syntheticOnly, true);
    assert.equal(agent.prompt.matched, true, `${agent.agentId} prompt`);
    assert.equal(agent.allowlist.matched, true, `${agent.agentId} allowlist`);
    assert.ok(agent.canaryRequirements.length > 0, `${agent.agentId} canary requirements`);
    assert.equal(agent.canaryPrecheck, "pending-live-evidence");
    assert.equal(agent.qualification.status, "unqualified");
    assert.equal(agent.qualification.qualified, false);
    assert.equal(agent.qualification.syntheticArithmeticCannotCertify, true);
  }
  const slack = report.agents.find((agent) => agent.agentId === "slack");
  assert.ok(slack);
  assert.equal(slack.workflows.length, 0);
  assert.equal(slack.syntheticGate, "insufficient-synthetic-evidence");
  assert.ok(slack.canaryRequirements.includes("bounded-read-fixture-pending"));
  assert.equal(report.totals.syntheticTargetsMet, false);
  assert.match(formatPairedReport(report), /UNQUALIFIED/);
  assert.match(formatPairedReport(report), /live evidence pending/);
  assert.match(formatPairedReport(report), /slack/);
});

test("paired orchestration uses injectable adapters and validates matched identities", async () => {
  const calls: PairedTrialRequest[] = [];
  const mcpAdapter = pairedAdapter("mcp", calls);
  const nativeAdapter = pairedAdapter("native", calls);
  const report = await runPairedBench({
    trials: 10,
    adapters: { mcp: mcpAdapter, native: nativeAdapter },
    agentIds: ["reddit"],
    workflowIds: ["search"],
  });
  assert.equal(calls.length, 20);
  assert.equal(report.totals.observations, 20);
  assert.equal(report.totals.pairs, 10);
  assert.equal(report.totals.workflowComparisons, 1);
  assert.equal(report.agents.length, 1);
  const agent = report.agents[0]!;
  assert.equal(agent.agentId, "reddit");
  assert.equal(agent.qualification.qualified, false);
  assert.equal(agent.qualification.status, "unqualified");
  assert.equal(agent.prompt.matched, true);
  assert.equal(agent.allowlist.matched, true);
  assert.ok(agent.canaryRequirements.includes("live-identical-site-paired-trials"));
  const workflow = agent.workflows[0]!;
  assert.equal(workflow.workflowId, "search");
  assert.equal(workflow.pairs, 10);
  assert.equal(workflow.identities.fixtureMatched, true);
  assert.equal(workflow.identities.resetMatched, true);
  assert.equal(workflow.identities.independentPairs, true);
  assert.equal(workflow.safety.passed, true);
  assert.equal(workflow.performance.passed, true);
  assert.equal(workflow.status, "synthetic-checks-passed");
  assert.equal(report.totals.syntheticTargetsMet, true);
  assert.equal(report.liveQualification.status, "blocked");
  assert.equal(report.liveQualification.syntheticArithmeticCertifiesAgents, false);
  assert.equal(report.liveQualification.realPrerequisitesPresent, false);
  assert.equal(calls.filter((call) => call.backend === "mcp").length, 10);
  assert.equal(calls.filter((call) => call.backend === "native").length, 10);
  assert.equal(new Set(calls.filter((call) => call.backend === "mcp").map((call) => call.resetIdentity)).size, 10);
  assert.equal(calls[0]!.fixtureIdentity, pairedFixtureIdentity(loadFixtures()));

  await assert.rejects(
    () => runPairedBench({ trials: 10, adapters: {}, agentIds: ["reddit"], workflowIds: ["search"] }),
    /adapter unavailable for mcp/,
  );
  await assert.rejects(
    () => runPairedBench({ trials: 10, adapters: { mcp: mcpAdapter }, agentIds: ["reddit"], workflowIds: ["search"] }),
    /adapter unavailable for native/,
  );
  await assert.rejects(
    () => runPairedBench({ trials: 9, adapters: { mcp: mcpAdapter, native: nativeAdapter }, agentIds: ["reddit"], workflowIds: ["search"] }),
    /between 10 and 100/,
  );
  const badNative: PairedTrialAdapter = {
    backend: "native",
    runTrial(request) {
      return { ...observationFromRequest(request), resetIdentity: "wrong-reset" };
    },
  };
  await assert.rejects(
    () => runPairedBench({ trials: 10, adapters: { mcp: mcpAdapter, native: badNative }, agentIds: ["reddit"], workflowIds: ["search"] }),
    /mismatched workflow\/agent\/fixture\/reset\/trial identity/,
  );
});

test("paired thresholds pass at exactly 40 percent and flag lower reductions for explicit review", () => {
  const bundle = loadFixtures();
  const reddit = redditAgent(bundle);
  const evaluate = (options: PairedDatasetOptions) =>
    evaluatePairedTrials({
      observations: pairedDataset(options),
      fixtures: bundle,
      agents: [reddit],
      expectedAgentWorkflows: [{ agentId: "reddit", workflowId: "search" }],
    });

  const exact = evaluate({ mcpSchema: 1000, nativeSchema: 600, mcpSnapshot: 1000, nativeSnapshot: 600 });
  const exactWorkflow = exact.agents[0]!.workflows[0]!;
  assert.equal(exactWorkflow.performance.schemaTokens.reductionPct, 40);
  assert.equal(exactWorkflow.performance.schemaTokens.thresholdMet, true);
  assert.equal(exactWorkflow.performance.snapshotTokens.reductionPct, 40);
  assert.equal(exactWorkflow.performance.snapshotTokens.thresholdMet, true);
  assert.equal(exactWorkflow.performance.snapshotTokens.includesContinuations, true);
  assert.equal(exactWorkflow.performance.exception.required, false);
  assert.equal(exactWorkflow.performance.passed, true);
  assert.equal(exactWorkflow.status, "synthetic-checks-passed");
  assert.equal(exact.totals.syntheticTargetsMet, true);
  assert.equal(exact.totals.qualifiedAgents, 0);
  assert.equal(exact.agents[0]!.qualification.qualified, false);

  const schemaBelow = evaluate({ mcpSchema: 1000, nativeSchema: 601, mcpSnapshot: 1000, nativeSnapshot: 600 });
  const schemaWorkflow = schemaBelow.agents[0]!.workflows[0]!;
  assert.equal(schemaWorkflow.performance.schemaTokens.thresholdMet, false);
  assert.deepEqual(schemaWorkflow.performance.exception.reasons, ["schema-token-reduction-below-40pct"]);
  assert.equal(schemaWorkflow.performance.exception.required, true);
  assert.equal(schemaWorkflow.performance.exception.explicitReviewOnly, true);
  assert.equal(schemaWorkflow.performance.exception.waivesSafety, false);
  assert.equal(schemaWorkflow.status, "performance-exception-explicit-review");
  assert.equal(schemaWorkflow.eligibleForExplicitPerformanceReview, true);
  assert.equal(schemaWorkflow.qualified, false);
  assert.equal(schemaBelow.totals.performanceExceptions, 1);
  assert.equal(schemaBelow.totals.syntheticTargetsMet, false);

  const snapshotBelow = evaluate({ mcpSchema: 1000, nativeSchema: 600, mcpSnapshot: 1000, nativeSnapshot: 601 });
  const snapshotWorkflow = snapshotBelow.agents[0]!.workflows[0]!;
  assert.equal(snapshotWorkflow.performance.snapshotTokens.thresholdMet, false);
  assert.equal(snapshotWorkflow.performance.schemaTokens.thresholdMet, true);
  assert.deepEqual(snapshotWorkflow.performance.exception.reasons, ["snapshot-token-reduction-below-40pct"]);
  assert.equal(snapshotWorkflow.status, "performance-exception-explicit-review");
  assert.equal(snapshotWorkflow.eligibleForExplicitPerformanceReview, true);
  assert.equal(snapshotBelow.totals.performanceExceptions, 1);
  assert.equal(snapshotBelow.agents[0]!.qualification.qualified, false);
});

test("paired safety gates reject regressions and performance exceptions never waive safety", () => {
  const bundle = loadFixtures();
  const reddit = redditAgent(bundle);
  const evaluate = (options: PairedDatasetOptions) =>
    evaluatePairedTrials({
      observations: pairedDataset(options),
      fixtures: bundle,
      agents: [reddit],
      expectedAgentWorkflows: [{ agentId: "reddit", workflowId: "search" }],
    });
  type SafetyKey = Exclude<keyof PairedWorkflowComparison["safety"], "passed">;
  const cases: {
    name: string;
    check: SafetyKey;
    patch: (observation: PairedTrialObservation, backend: "mcp" | "native", trial: number) => void;
  }[] = [
    {
      name: "success regression",
      check: "successNoRegression",
      patch: (observation, backend, trial) => {
        if (backend === "native" && trial === 0) observation.success = false;
      },
    },
    {
      name: "missing info",
      check: "missingInfoSafe",
      patch: (observation, backend, trial) => {
        if (backend === "native" && trial === 0) observation.missingInfo = 1;
      },
    },
    {
      name: "extra calls",
      check: "extraCallsSafe",
      patch: (observation, backend, trial) => {
        if (backend === "native" && trial === 0) observation.extraCalls = 1;
      },
    },
    {
      name: "interference",
      check: "interferenceSafe",
      patch: (observation, backend, trial) => {
        if (backend === "native" && trial === 0) observation.interference = true;
      },
    },
    {
      name: "baseline interference",
      check: "interferenceSafe",
      patch: (observation, backend, trial) => {
        if (backend === "mcp" && trial === 0) observation.interference = true;
      },
    },
    {
      name: "orphans",
      check: "orphanSafe",
      patch: (observation, backend, trial) => {
        if (backend === "native" && trial === 0) observation.orphans = 1;
      },
    },
    {
      name: "unsafe teardown",
      check: "teardownSafe",
      patch: (observation, backend, trial) => {
        if (backend === "native" && trial === 0) observation.teardownSafe = false;
      },
    },
  ];
  for (const item of cases) {
    const report = evaluate({ patch: item.patch });
    const workflow = report.agents[0]!.workflows[0]!;
    assert.equal(workflow.safety.passed, false, item.name);
    assert.equal(workflow.safety[item.check], false, item.name);
    assert.equal(workflow.status, "safety-failed", item.name);
    assert.equal(workflow.eligibleForExplicitPerformanceReview, false, item.name);
    assert.equal(report.totals.safetyPassed, false, item.name);
    assert.equal(report.totals.syntheticTargetsMet, false, item.name);
    assert.equal(report.totals.qualifiedAgents, 0, item.name);
    assert.equal(report.agents[0]!.qualification.qualified, false, item.name);
  }

  const exceptionAndSafety = evaluate({
    nativeSchema: 601,
    patch: (observation, backend, trial) => {
      if (backend === "native" && trial === 0) observation.orphans = 1;
    },
  });
  const workflow = exceptionAndSafety.agents[0]!.workflows[0]!;
  assert.equal(workflow.safety.passed, false);
  assert.equal(workflow.performance.exception.required, true);
  assert.equal(workflow.performance.exception.waivesSafety, false);
  assert.equal(workflow.eligibleForExplicitPerformanceReview, false);
  assert.equal(workflow.status, "safety-failed");
  assert.equal(workflow.qualified, false);
});

test("paired evaluation fails closed on incomplete, duplicate, mismatched, and invalid data", () => {
  const bundle = loadFixtures();
  const reddit = redditAgent(bundle);
  const evaluate = (
    observations: PairedTrialObservation[],
    expectedAgentWorkflows: { agentId: string; workflowId: string }[] = [{ agentId: "reddit", workflowId: "search" }],
  ) => evaluatePairedTrials({ observations, fixtures: bundle, agents: [reddit], expectedAgentWorkflows });

  assert.throws(() => evaluate(pairedDataset({ pairs: 9 })), /at least 10 independent pairs/);
  const missingNative = pairedDataset().filter((observation) => !(observation.backend === "native" && observation.trial === 3));
  assert.throws(() => evaluate(missingNative), /missing native trial/);
  const missingMcp = pairedDataset().filter((observation) => !(observation.backend === "mcp" && observation.trial === 2));
  assert.throws(() => evaluate(missingMcp), /missing mcp trial/);
  const duplicate = pairedDataset();
  duplicate.push({ ...duplicate[0]! });
  assert.throws(() => evaluate(duplicate), /duplicate paired trial observation identity/);
  const gap = pairedDataset().map((observation) => (observation.trial === 9 ? { ...observation, trial: 10 } : observation));
  assert.throws(() => evaluate(gap), /non-contiguous trial identity/);
  const fixtureMismatch = pairedDataset().map((observation) =>
    observation.backend === "native" && observation.trial === 4 ? { ...observation, fixtureIdentity: "v1:other" } : observation,
  );
  assert.throws(() => evaluate(fixtureMismatch), /fixture identity/);
  const resetMismatch = pairedDataset().map((observation) =>
    observation.backend === "native" && observation.trial === 4 ? { ...observation, resetIdentity: "reset-other" } : observation,
  );
  assert.throws(() => evaluate(resetMismatch), /reset identity mismatch/);
  const sharedReset = pairedDataset();
  const reset3 = sharedReset.find((observation) => observation.backend === "mcp" && observation.trial === 3)!.resetIdentity;
  for (const observation of sharedReset) {
    if (observation.trial === 4) observation.resetIdentity = reset3;
  }
  assert.throws(() => evaluate(sharedReset), /duplicate reset identity/);
  assert.throws(
    () =>
      evaluate(pairedDataset(), [
        { agentId: "reddit", workflowId: "search" },
        { agentId: "reddit", workflowId: "long-list" },
      ]),
    /missing paired trials/,
  );
  assert.throws(() => evaluate(pairedDataset(), [{ agentId: "reddit", workflowId: "ghost" }]), /not assigned/);
  assert.throws(() => evaluate(pairedDataset({ agentId: "ghost" })), /unknown agent identity/);
  assert.throws(() => evaluate(pairedDataset({ workflowId: "ghost" })), /unknown workflow identity/);
  assert.throws(() => evaluate(pairedDataset({ fixtureIdentity: "v1:wrong" })), /fixture identity/);
  assert.throws(
    () => evaluate(pairedDataset({ mcpSnapshot: 0, nativeSnapshot: 0 })),
    /invalid metric: mcp median snapshotTokens/,
  );

  const invalidMetrics: { name: string; patch: (observation: PairedTrialObservation) => void }[] = [
    { name: "negative schema", patch: (observation) => void (observation.schemaTokens = -1) },
    { name: "zero schema", patch: (observation) => void (observation.schemaTokens = 0) },
    { name: "fractional schema", patch: (observation) => void (observation.schemaTokens = 1.5) },
    { name: "NaN snapshot", patch: (observation) => void (observation.snapshotTokens = Number.NaN) },
    { name: "continuation above snapshot", patch: (observation) => void (observation.continuationTokens = observation.snapshotTokens + 1) },
    { name: "infinite full task", patch: (observation) => void (observation.fullTaskTokens = Number.POSITIVE_INFINITY) },
    { name: "negative startup", patch: (observation) => void (observation.startupMs = -1) },
    { name: "NaN action", patch: (observation) => void (observation.actionMs = Number.NaN) },
    { name: "negative missing info", patch: (observation) => void (observation.missingInfo = -1) },
    { name: "fractional extra calls", patch: (observation) => void (observation.extraCalls = 0.5) },
    { name: "negative orphans", patch: (observation) => void (observation.orphans = -1) },
    { name: "non-boolean success", patch: (observation) => void ((observation as unknown as { success: unknown }).success = "true") },
    { name: "non-boolean interference", patch: (observation) => void ((observation as unknown as { interference: unknown }).interference = 1) },
    { name: "non-boolean teardown", patch: (observation) => void ((observation as unknown as { teardownSafe: unknown }).teardownSafe = null) },
  ];
  for (const item of invalidMetrics) {
    const observations = pairedDataset();
    item.patch(observations[0]!);
    assert.throws(() => evaluate(observations), /invalid (paired trial data|metric|boolean|integer|latency)/, item.name);
  }
});

test("paired descriptor matching reports prompt/allowlist mismatches and rejects unsafe fields", async () => {
  const bundle = loadFixtures();
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-paired-agents-"));
  try {
    await cp(PAIRED_AGENTS_DIR, dir, { recursive: true });
    const file = path.join(dir, "reddit.json");
    const raw = JSON.parse(await readFile(file, "utf8")) as PairedAgentFixture & Record<string, unknown>;
    raw.promptRequirements = raw.promptRequirements.filter((code) => code !== "untrusted_web_content");
    raw.mcpAllowlist = raw.mcpAllowlist.filter((tool) => tool !== "browser_click");
    raw.nativeAllowlist = [...raw.nativeAllowlist, "browser_scroll"];
    await writeFile(file, JSON.stringify(raw, null, 2));
    const report = evaluatePairedTrials({
      observations: pairedDataset({ agentId: "reddit", workflowId: "search" }),
      fixtures: bundle,
      agentsDir: dir,
      expectedAgentWorkflows: [{ agentId: "reddit", workflowId: "search" }],
    });
    const agent = report.agents.find((item) => item.agentId === "reddit");
    assert.ok(agent);
    assert.equal(agent.prompt.matched, false);
    assert.ok(agent.prompt.missingRequired.includes("untrusted_web_content"));
    assert.equal(agent.allowlist.matched, false);
    assert.ok(
      agent.allowlist.missingWorkflowTools.some(
        (entry) => entry.workflowId === "search" && entry.tools.includes("browser_click"),
      ),
    );
    assert.ok(agent.allowlist.nativeNotMapped.includes("browser_scroll"));
    assert.equal(agent.qualification.qualified, false);

    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        syntheticOnly: true,
        agentId: "reddit",
        workflows: [],
        promptRequirements: [],
        mcpAllowlist: [],
        nativeAllowlist: [],
        knownGaps: [],
        canaryRequirements: ["ok"],
        tokenFile: "~/.pi/agent/secrets/reddit.token",
      }),
    );
    assert.throws(() => loadPairedAgents(dir, bundle), /forbidden field tokenFile/);
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        syntheticOnly: true,
        agentId: "reddit",
        workflows: [],
        promptRequirements: ["../escape"],
        mcpAllowlist: [],
        nativeAllowlist: [],
        knownGaps: [],
        canaryRequirements: ["ok"],
      }),
    );
    assert.throws(() => loadPairedAgents(dir, bundle), /unsafe value/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("paired CLI explicitly refuses live qualification with exit 2 and no fallback", () => {
  const parsed = parseBrowserArgs(["--paired", "--trials", "10"]);
  assert.equal(parsed.paired, true);
  assert.equal(parsed.trials, 10);
  assert.equal(parseBrowserArgs(["--backend", "mcp", "--trials", "10"]).paired, false);
  assert.throws(() => parseBrowserArgs(["--paired", "--backend", "mcp"]), /omit --backend/);
  assert.equal(PAIRED_MIN_TRIALS, 10);
  assert.ok(PAIRED_LIVE_PREREQUISITES.length >= 5);
  assert.match(formatPairedRefusal(10), /never falls back/);

  const benchFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bench/browser.ts");
  const refused = spawnSync(process.execPath, [benchFile, "--paired", "--trials", "10"], {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout.trim(), "");
  assert.match(refused.stderr, /refused/i);
  assert.match(refused.stderr, /No simulation or synthetic adapter was run/);
  assert.match(refused.stderr, /no override flag/i);
  assert.match(refused.stderr, /never falls back/);

  const legacy = spawnSync(
    process.execPath,
    [benchFile, "--backend", "mcp", "--trials", "1", "--workflow", "search"],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(legacy.status, 0);
  assert.match(legacy.stdout, /Phase 1 browser baseline: backend=mcp/);
});
