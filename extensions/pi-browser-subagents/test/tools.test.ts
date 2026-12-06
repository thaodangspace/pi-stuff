import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { LoadedAgent } from "../src/config.ts";
import { registerMemoryTools } from "../src/tools.ts";

async function scratch(): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), "pi-browser-tools-")));
}

function agentFor(dir: string): LoadedAgent {
  return {
    agentName: "reddit",
    agentFile: path.join(dir, "index.md"),
    agentDir: dir,
    runId: "run-1",
    childId: "child-1",
    memory: {
      enabled: true,
      dir: path.join(dir, "memory"),
      maxIndexBytes: 8 * 1024,
      maxReadBytes: 32 * 1024,
      maxWriteBytes: 8 * 1024,
      maxFileBytes: 256 * 1024,
      maxFiles: 200,
      maxPromptBytes: 12 * 1024,
    },
    browser: null,
    warnings: [],
  };
}

type RegisteredTool = {
  name: string;
  execute: (...args: any[]) => Promise<any>;
};

function fakePi(): { pi: ExtensionAPI; tools: Map<string, RegisteredTool> } {
  const tools = new Map<string, RegisteredTool>();
  const pi = {
    registerTool(definition: RegisteredTool) {
      tools.set(definition.name, definition);
    },
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

async function call(tools: Map<string, RegisteredTool>, name: string, params: unknown) {
  const tool = tools.get(name);
  assert.ok(tool, `${name} was registered`);
  return tool.execute("call-id", params, undefined, undefined, {});
}

test("registers and executes the memory tool set", async () => {
  const root = await scratch();
  try {
    const agent = agentFor(root);
    const { pi, tools } = fakePi();
    registerMemoryTools(pi, agent);
    assert.deepEqual(
      [...tools.keys()].sort(),
      ["agent_memory_list", "agent_memory_read", "agent_memory_search", "agent_memory_write"],
    );

    const written = await call(tools, "agent_memory_write", {
      file: "accounts.md",
      content: "- primary account is logged in",
    });
    assert.equal(written.isError, undefined);
    assert.match(written.content[0].text, /Appended to accounts\.md/);

    const read = await call(tools, "agent_memory_read", { file: "accounts.md" });
    assert.match(read.content[0].text, /primary account is logged in/);

    const list = await call(tools, "agent_memory_list", {});
    assert.match(list.content[0].text, /accounts\.md/);

    const search = await call(tools, "agent_memory_search", { query: "primary" });
    assert.match(search.content[0].text, /accounts\.md:\d+:/);

    const bad = await call(tools, "agent_memory_write", { file: "index.md", content: "# index" });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /mode: replace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory tools are not registered when memory is disabled", () => {
  const { pi, tools } = fakePi();
  const agent = { ...agentFor("/tmp/unused"), memory: { ...agentFor("/tmp/unused").memory, enabled: false } };
  registerMemoryTools(pi, agent);
  assert.equal(tools.size, 0);
});
