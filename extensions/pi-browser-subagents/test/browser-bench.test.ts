import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_FIXTURE_DIR,
  REQUIRED_WORKFLOWS,
  extractSnapshot,
  formatBrowserReport,
  loadFixtures,
  measureSchemaTokens,
  parseBrowserArgs,
  runBrowserBench,
  type ManifestFixture,
  type McpToolsFixture,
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
