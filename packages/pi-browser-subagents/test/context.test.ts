import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  agentLabel,
  buildSnapshot,
  declaredTools,
  diffSnapshots,
  estimateTokens,
  formatAgentTable,
  formatReport,
  isToolAllowed,
  matchesToolPattern,
  mcpServerOf,
  parseSession,
  projectAgent,
  summarize,
  summarizeLabel,
  type SessionSample,
} from "../bench/context.ts";

async function scratch(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "pi-browser-context-"));
}

function sessionFile(
  sections: Record<string, number>,
  tools: { name: string; chars: number }[],
  options: { userChars?: number; usage?: number } = {},
): string {
  const dot = "x".repeat(1);
  const rows = [
    { type: "session", version: 3, id: "s1", cwd: "/tmp" },
    {
      type: "message",
      message: {
        role: "system",
        content: "",
        sections: Object.fromEntries(Object.entries(sections).map(([key, chars]) => [key, dot.repeat(chars)])),
        toolsAdded: tools.map((tool) => ({ name: tool.name, description: dot.repeat(tool.chars) })),
      },
    },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "u".repeat(options.userChars ?? 0) }] } },
    {
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: options.usage ?? 0 } },
    },
  ];
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

test("estimateTokens divides and rounds", () => {
  assert.equal(estimateTokens(4000), 1000);
  assert.equal(estimateTokens(4010), 1003);
  assert.equal(estimateTokens(4000, 3), 1333);
});

test("mcpServerOf splits the server out of a tool name", () => {
  assert.equal(mcpServerOf("read"), null);
  assert.equal(mcpServerOf("mcp__browser__browser_click"), "browser");
  assert.equal(mcpServerOf("mcp__dev_radius__search"), "dev_radius");
  assert.equal(mcpServerOf("mcp__docs"), "docs");
});

test("matchesToolPattern supports exact names and globs", () => {
  assert.equal(matchesToolPattern("read", "read"), true);
  assert.equal(matchesToolPattern("read", "rea"), false);
  assert.equal(matchesToolPattern("mcp__browser__browser_click", "mcp__browser__*"), true);
  assert.equal(matchesToolPattern("agent_memory_write", "agent_memory_*"), true);
  assert.equal(matchesToolPattern("anything", "*"), true);
  // A tool name with regex characters must not be treated as a pattern.
  assert.equal(matchesToolPattern("mcp__dev-radius__search", "mcp__dev-radius__search"), true);
});

test("isToolAllowed follows pi's --tools semantics", () => {
  assert.equal(isToolAllowed([], "read"), true);
  assert.equal(isToolAllowed([], "mcp__browser__browser_click"), true);

  // An allowlist without any `mcp__` entry leaves MCP tools alone.
  assert.equal(isToolAllowed(["read"], "read"), true);
  assert.equal(isToolAllowed(["read"], "bash"), false);
  assert.equal(isToolAllowed(["read"], "mcp__browser__browser_click"), true);

  // One `mcp__` entry turns the list into an MCP allowlist too.
  const curated = ["read", "mcp__browser__browser_navigate", "mcp__browser__browser_close"];
  assert.equal(isToolAllowed(curated, "mcp__browser__browser_navigate"), true);
  assert.equal(isToolAllowed(curated, "mcp__browser__browser_click"), false);
  assert.equal(isToolAllowed(curated, "read"), true);
  assert.equal(isToolAllowed(curated, "grep"), false);

  // Removals and additions are relative to the defaults.
  assert.equal(isToolAllowed(["-mcp__browser__browser_drag"], "mcp__browser__browser_drag"), false);
  assert.equal(isToolAllowed(["-mcp__browser__browser_drag"], "mcp__browser__browser_click"), true);
  assert.equal(isToolAllowed(["+mcp__browser__browser_drag"], "mcp__browser__browser_drag"), true);
});

test("declaredTools reads block and inline lists, ignoring comments", () => {
  const block = [
    "name: reddit",
    "tools:",
    "  - read",
    "  # curated for schema size",
    "  - mcp__browser__browser_navigate",
    "access: read-only",
  ].join("\n");
  assert.deepEqual(declaredTools(block), ["read", "mcp__browser__browser_navigate"]);
  assert.deepEqual(declaredTools("tools: [read, grep]"), ["read", "grep"]);
  assert.deepEqual(declaredTools("tools: ['read']"), ["read"]);
  assert.deepEqual(declaredTools("name: x"), []);
});

test("parseSession sizes the system prompt, the tool schemas and the real request", async () => {
  const dir = await scratch();
  const file = path.join(dir, "s.jsonl");
  await writeFile(
    file,
    sessionFile(
      { preamble: 400, rules: 1600 },
      [
        { name: "read", chars: 400 },
        { name: "mcp__browser__browser_click", chars: 800 },
        { name: "mcp__browser__browser_close", chars: 200 },
      ],
      { userChars: 200, usage: 2000 },
    ),
  );

  const sample = parseSession(file, "reddit");
  assert.ok(sample);
  assert.equal(sample.label, "reddit");
  assert.deepEqual(sample.sections, { preamble: 400, rules: 1600 });
  // Each declaration also carries its name and JSON envelope, so the recorded
  // size is a little larger than the description lengths in the fixture.
  assert.ok(sample.toolChars > 1400, `toolChars ${sample.toolChars}`);
  assert.ok(sample.toolChars < 1700, `toolChars ${sample.toolChars}`);
  assert.equal(sample.actualInput, 2000);
  assert.equal(sample.userTokens, 50);
});

test("parseSession returns null for a session with no recorded system prompt", async () => {
  const dir = await scratch();
  const file = path.join(dir, "s.jsonl");
  await writeFile(file, `${JSON.stringify({ type: "session", version: 3 })}\n`);
  assert.equal(parseSession(file, "parent"), null);
});

test("summarizeLabel splits built-in from per-server MCP schemas", () => {
  const samples: SessionSample[] = [
    {
      file: "a",
      label: "reddit",
      mtimeMs: 0,
      sections: { rules: 4000 },
      tools: [
        { name: "read", chars: 400 },
        { name: "mcp__browser__browser_click", chars: 800 },
        { name: "mcp__browser__browser_close", chars: 200 },
        { name: "mcp__docs__search", chars: 400 },
      ],
      toolChars: 1800,
      actualInput: 2050,
      userTokens: 50,
    },
  ];
  const summary = summarizeLabel("reddit", samples);
  assert.equal(summary.sessions, 1);
  assert.equal(summary.systemTokens, 1000);
  assert.equal(summary.builtinTokens, 100);
  assert.deepEqual(summary.mcpTokens, { browser: 250, docs: 100 });
  assert.equal(summary.totalTokens, 1450);
  assert.equal(summary.actualTokens, 2000);
});

test("projectAgent prices the tools an agent file declares", async () => {
  const dir = await scratch();
  const agentFile = path.join(dir, "reddit", "index.md");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(agentFile), { recursive: true });
  await writeFile(
    agentFile,
    [
      "---",
      "name: reddit",
      "tools:",
      "  - read",
      "  - mcp__browser__browser_navigate",
      "  - mcp__browser__browser_close",
      "browser:",
      "  tokenFile: ~/.pi/agent/secrets/t.token",
      "---",
      "",
      "# Reddit",
      "",
      "Do the thing.",
    ].join("\n"),
  );
  const table = {
    read: 400,
    grep: 400,
    "mcp__browser__browser_navigate": 200,
    "mcp__browser__browser_click": 900,
    "mcp__browser__browser_close": 200,
  };

  const projection = projectAgent(agentFile, table);
  assert.deepEqual(
    projection.resolved.map((tool) => tool.name).sort(),
    ["mcp__browser__browser_close", "mcp__browser__browser_navigate", "read"],
  );
  assert.equal(projection.browserEnabled, true);
  assert.equal(projection.schemaChars, 800);
  assert.equal(projection.builtinChars, 400);
  assert.deepEqual(projection.mcpChars, { browser: 400 });
  assert.equal(projection.unresolved.length, 0);
  assert.ok(projection.bodyChars > 0);
  assert.equal(projection.totalChars, projection.schemaChars + projection.bodyChars);
});

test("projectAgent reports patterns it has no measurement for", async () => {
  const dir = await scratch();
  const agentFile = path.join(dir, "x.md");
  await writeFile(agentFile, ["---", "tools:", "  - mcp__ghost__*", "browser: true", "---", "body"].join("\n"));
  const projection = projectAgent(agentFile, { read: 400 });
  assert.deepEqual(projection.unresolved, ["mcp__ghost__*"]);
  assert.equal(projection.schemaChars, 0);
});

test("projectAgent drops MCP tools for an agent without browser config", async () => {
  const dir = await scratch();
  const agentFile = path.join(dir, "architect.md");
  await writeFile(agentFile, ["---", "name: architect", "tools:", "  - read", "---", "body"].join("\n"));
  const projection = projectAgent(agentFile, { read: 400, "mcp__browser__browser_click": 800 });
  assert.equal(projection.browserEnabled, false);
  assert.deepEqual(projection.resolved.map((tool) => tool.name), ["read"]);
  assert.equal(projection.schemaChars, 400);
});

test("formatAgentTable leaves the projection empty without a tools list", async () => {
  const dir = await scratch();
  const withList = path.join(dir, "reddit", "index.md");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(withList), { recursive: true });
  await writeFile(withList, ["---", "tools:", "  - read", "browser: true", "---", "body"].join("\n"));
  const without = path.join(dir, "architect.md");
  await writeFile(without, ["---", "name: architect", "---", "body"].join("\n"));

  const table = formatAgentTable([
    projectAgent(withList, { read: 400 }),
    projectAgent(without, { read: 400, grep: 400 }),
  ]);
  const rows = table.split("\n");
  assert.match(rows[0] ?? "", /agent\s+mcp tools\s+builtin\s+mcp\s+body\s+projected\s+measured/);
  assert.match(rows[1] ?? "", /^reddit\s+0\s+100\s+0/);
  assert.match(rows[2] ?? "", /^architect\s+0\s+-\s+-\s+\d+\s+-\s+-/);
  assert.equal(agentLabel(withList), "reddit");
  assert.equal(agentLabel(without), "architect");
});

test("snapshots diff by tool and by agent", () => {
  const before = buildSnapshot([
    {
      file: "a",
      label: "reddit",
      mtimeMs: 0,
      sections: {},
      tools: [
        { name: "read", chars: 400 },
        { name: "mcp__browser__browser_drag", chars: 800 },
        { name: "mcp__browser__browser_click", chars: 400 },
      ],
      toolChars: 1600,
      actualInput: null,
      userTokens: 0,
    },
  ]);
  const after = buildSnapshot([
    {
      file: "b",
      label: "reddit",
      mtimeMs: 0,
      sections: {},
      tools: [
        { name: "read", chars: 400 },
        { name: "mcp__browser__browser_click", chars: 600 },
      ],
      toolChars: 1000,
      actualInput: null,
      userTokens: 0,
    },
  ]);

  const lines = diffSnapshots(before, after);
  assert.ok(lines.some((line) => line.startsWith("- mcp__browser__browser_drag")));
  assert.ok(lines.some((line) => line.startsWith("~ mcp__browser__browser_click")));
  assert.ok(lines.some((line) => line.startsWith("~ agent reddit: 400 → 250 tok")));
  assert.deepEqual(diffSnapshots(after, after), []);
});

test("formatReport keeps a stable header for every MCP server seen", () => {
  const labels = summarize([
    {
      file: "a",
      label: "reddit",
      mtimeMs: 0,
      sections: { rules: 400 },
      tools: [{ name: "mcp__browser__browser_click", chars: 400 }],
      toolChars: 400,
      actualInput: 200,
      userTokens: 0,
    },
    {
      file: "b",
      label: "parent",
      mtimeMs: 0,
      sections: { rules: 400 },
      tools: [{ name: "read", chars: 400 }],
      toolChars: 400,
      actualInput: null,
      userTokens: 0,
    },
  ]);
  const report = formatReport(labels);
  const [header, ...rows] = report.split("\n");
  assert.match(header ?? "", /agent\s+n\s+system\s+builtin\s+mcp:browser\s+init\s+measured/);
  assert.equal(rows.length, 2);
  assert.match(rows[0] ?? "", /reddit/);
});
