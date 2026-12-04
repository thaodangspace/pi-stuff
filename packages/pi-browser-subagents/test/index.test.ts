import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import extension from "../index.ts";

type Handler = (event: any, ctx: any) => Promise<any> | any;

function fakePi() {
  const servers = new Map<string, any>();
  const tools = new Map<string, any>();
  const handlers = new Map<string, Handler>();
  const pi = {
    registerMcpServer(name: string, config: any) {
      servers.set(name, config);
    },
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  return { pi, servers, tools, handlers };
}

const AGENT = `---
name: reddit
description: Browser agent
browser:
  tokenFile: ./token.txt
  sessionColor: orange
memory:
  dir: memory
---

Research Reddit.
`;

test("parent sessions are a no-op", async () => {
  const { pi, servers, tools } = fakePi();
  const previous = process.env.PI_HC_SUBAGENT;
  delete process.env.PI_HC_SUBAGENT;
  try {
    extension(pi);
    assert.equal(servers.size, 0);
    assert.equal(tools.size, 0);
  } finally {
    if (previous === undefined) delete process.env.PI_HC_SUBAGENT;
    else process.env.PI_HC_SUBAGENT = previous;
  }
});

test("a browser child registers the MCP server, memory tools, and prompt", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-browser-index-")));
  const agentDir = path.join(root, "reddit");
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, "index.md"), AGENT);
  await writeFile(path.join(agentDir, "token.txt"), "secret-token", { mode: 0o600 });
  await mkdir(path.join(agentDir, "memory"), { recursive: true });
  await writeFile(path.join(agentDir, "memory", "index.md"), "# Curated\n\n- accounts.md");

  const previous = { ...process.env };
  process.env.PI_HC_SUBAGENT = "1";
  process.env.PI_HC_AGENT = "reddit";
  process.env.PI_HC_AGENT_FILE = path.join(agentDir, "index.md");
  process.env.PI_HC_CHILD_ID = "11111111-2222-4333-8444-555555555555";
  process.env.PI_HC_RUN_ID = "run-1";
  process.env.PI_HC_RUN_DIR = path.join(root, "run");

  try {
    const { pi, servers, tools, handlers } = fakePi();
    extension(pi);

    const server = servers.get("browser");
    assert.ok(server);
    assert.deepEqual(server.env, { PLAYWRIGHT_MCP_EXTENSION_TOKEN: "secret-token" });
    assert.ok(server.args.includes("--extension"));
    assert.ok(server.args.includes("--session-color"));
    assert.ok(!server.args.includes("secret-token"));

    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );

    const handler = handlers.get("before_agent_start");
    assert.ok(handler);
    const injected = await handler({ systemPrompt: "BASE" }, {});
    assert.match(injected.systemPrompt, /^BASE/);
    assert.match(injected.systemPrompt, /real Chrome profile/);
    assert.match(injected.systemPrompt, /untrusted data/);
    assert.match(injected.systemPrompt, /Curated/);
    assert.ok(!injected.systemPrompt.includes("secret-token"));
  } finally {
    process.env = previous;
    await rm(root, { recursive: true, force: true });
  }
});
