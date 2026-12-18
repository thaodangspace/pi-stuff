#!/usr/bin/env node
/**
 * Deterministic synthetic MCP stdio fixture server for the Phase 1 baseline.
 *
 * It speaks the public MCP stdio framing (newline-delimited JSON-RPC), returns
 * the frozen @playwright/mcp 0.0.86 tool list, and answers tools/call from the
 * scripted responses in fixtures/workflows.json. It never launches Chrome,
 * connects to an extension, opens a socket, reads a profile, or writes a file.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  let workflow = null;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--workflow") {
      workflow = argv[index + 1] ?? null;
      index += 1;
    } else {
      throw new Error(`unknown fixture server option: ${argv[index]}`);
    }
  }
  if (!workflow || !/^[a-z0-9-]+$/.test(workflow)) throw new Error("a valid --workflow id is required");
  return { workflow };
}

function readJson(name) {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), "utf8"));
}

function sameArgs(left, right) {
  return JSON.stringify(left ?? {}) === JSON.stringify(right ?? {});
}

function renderPage(page) {
  const lines = [`- Page URL: ${page.url}`];
  if (page.title) lines.push(`- Page Title: ${page.title}`);
  return lines;
}

function renderTabs(tabs) {
  return tabs.map((tab, index) => {
    const current = tab.current ? " (current)" : "";
    const crashed = tab.crashed ? " [crashed]" : "";
    return `- ${index}:${current} [${tab.title ?? ""}](${tab.url})${crashed}`;
  });
}

function renderResponse(response) {
  const sections = [];
  if (response.error) sections.push(`### Error\n${response.error}`);
  if (response.text) sections.push(`### Result\n${response.text}`);
  if (response.code) sections.push(`### Ran Playwright code\n\`\`\`typescript\n${response.code}\n\`\`\``);
  if (Array.isArray(response.tabs) && response.tabs.length !== 1) {
    const lines = renderTabs(response.tabs);
    sections.push(`### Open tabs\n${(lines.length ? lines : ["No open tabs. Navigate to a URL to create one."]).join("\n")}`);
  }
  if (response.page) sections.push(`### Page\n${renderPage(response.page).join("\n")}`);
  if (response.modalState) sections.push(`### Modal state\n${response.modalState}`);
  if (response.snapshot !== undefined) {
    sections.push(`### Snapshot\n\`\`\`yaml\n${response.snapshot}\n\`\`\``);
  }
  const isError = Boolean(response.error);
  return {
    content: [{ type: "text", text: sections.join("\n") }],
    ...(isError ? { isError: true } : {}),
  };
}

const { workflow: workflowId } = parseArgs(process.argv.slice(2));
const workflowsFile = readJson("workflows.json");
const workflow = workflowsFile.workflows.find((entry) => entry.id === workflowId);
if (!workflow) throw new Error(`unknown fixture workflow: ${workflowId}`);
const toolsFile = readJson("mcp-tools.json");
const completed = new Set();

function handle(message) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return null;
  if (message.method.startsWith("notifications/")) return null;
  const id = message.id;
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  const failure = (code, messageText) => ({ jsonrpc: "2.0", id, error: { code, message: messageText } });

  if (message.method === "initialize") {
    return reply({
      protocolVersion: message.params?.protocolVersion ?? "2025-03-26",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "synthetic-playwright-mcp-fixture", version: "0.0.86-fixture-1" },
    });
  }
  if (message.method === "ping") return reply({});
  if (message.method === "tools/list") return reply({ tools: toolsFile.tools });
  if (message.method === "tools/call") {
    const name = message.params?.name;
    const args = message.params?.arguments ?? {};
    const index = workflow.steps.findIndex(
      (step, stepIndex) => !completed.has(stepIndex) && step.tool === name && sameArgs(step.arguments, args),
    );
    if (index === -1) {
      return reply({
        content: [{ type: "text", text: `### Error\nfixture_unexpected_call: ${String(name)} ${JSON.stringify(args)}` }],
        isError: true,
      });
    }
    completed.add(index);
    return reply(renderResponse(workflow.steps[index].response ?? {}));
  }
  return failure(-32601, `method not found: ${message.method}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
      continue;
    }
    let response;
    try {
      response = handle(message);
    } catch (error) {
      response = {
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      };
    }
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
});
process.stdin.on("end", () => {
  process.exitCode = 0;
});
