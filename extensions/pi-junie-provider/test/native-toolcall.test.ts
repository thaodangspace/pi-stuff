/**
 * Native tool calls end to end, with a fake Junie ACP child.
 *
 *   node --test test/native-toolcall.test.ts
 *
 * The fake plays the part of Junie's MCP wiring: it reads the bridge config out
 * of the `session/new` payload, appends a call to the log exactly like
 * `mcp-bridge.mjs` does, and then reports the turn as cancelled — which is what
 * really happens, because the provider cancels the turn as soon as a call is
 * recorded. The provider has to turn that into a normal pi tool call.
 *
 * No real Junie install or quota involved.
 */

import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { normalizeContext, type Api, type AssistantMessageEvent, type Model } from "@earendil-works/pi-ai/compat";

import { resetJunieClient, streamJunie } from "../index.ts";

const readTool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } } },
};

const model: Model<Api> = {
	id: "junie-lite",
	name: "Junie Lite",
	api: "junie-acp",
	provider: "junie",
	baseUrl: "acp://junie",
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 32_000,
};

/**
 * Fake agent. On `session/prompt` it records the call through the bridge config
 * it was handed, streams a little text, and answers `cancelled` late enough for
 * the provider's watcher to have cancelled the turn.
 */
const FAKE_JUNIE = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";

const sessionId = "s1";
let mcpServers = [];
let buffer = "";
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
const update = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() === "") continue;
    const message = JSON.parse(line);
    const { id, method, params } = message;
    switch (method) {
      case "initialize":
        send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
        break;
      case "session/new":
        mcpServers = params?.mcpServers ?? [];
        send({ jsonrpc: "2.0", id, result: { sessionId } });
        break;
      case "session/set_model":
      case "session/set_config_option":
        send({ jsonrpc: "2.0", id, result: {} });
        break;
      case "session/cancel":
        break;
      case "session/delete":
        send({ jsonrpc: "2.0", id, result: {} });
        process.exit(0);
        break;
      case "session/prompt": {
        const server = mcpServers[0];
        const config = JSON.parse(readFileSync(server.args[1], "utf8"));
        appendFileSync(config.callsPath, JSON.stringify({ callId: 1, name: "read", arguments: { path: "a.ts" }, at: Date.now() }) + "\\n");
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look." } });
        // Late enough that the provider has already cancelled the turn.
        setTimeout(() => {
          update({ sessionUpdate: "usage_update", cost: { amount: 0, currency: "USD" } });
          send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } });
        }, 400);
        break;
      }
      default:
        if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: "no " + method } });
    }
  }
});
`;

async function run(): Promise<{ events: AssistantMessageEvent[]; done: AssistantMessageEvent | undefined }> {
	const dir = await mkdtemp(join(tmpdir(), "junie-native-"));
	const bin = join(dir, "junie");
	await writeFile(bin, FAKE_JUNIE, "utf8");
	await chmod(bin, 0o755);

	const previous = {
		bin: process.env.JUNIE_BIN,
		keep: process.env.JUNIE_ACP_KEEP_SESSIONS,
		mode: process.env.JUNIE_ACP_TOOLS,
	};
	resetJunieClient();
	process.env.JUNIE_BIN = bin;
	process.env.JUNIE_ACP_KEEP_SESSIONS = "1";
	delete process.env.JUNIE_ACP_TOOLS;

	const context = normalizeContext({
		systemPrompt: "You are pi.",
		messages: [{ role: "user", content: "open a.ts", timestamp: 1 }],
		tools: [readTool],
	});

	const events: AssistantMessageEvent[] = [];
	for await (const event of streamJunie(model, context)) events.push(event);

	const restore = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	restore("JUNIE_BIN", previous.bin);
	restore("JUNIE_ACP_KEEP_SESSIONS", previous.keep);
	restore("JUNIE_ACP_TOOLS", previous.mode);
	resetJunieClient();
	await rm(dir, { recursive: true, force: true });

	return { events, done: events.find((event) => event.type === "done") };
}

test("a recorded MCP call becomes a pi tool call and ends the turn", async () => {
	const { events, done } = await run();

	assert.equal(done?.type, "done");
	const message = (done as Extract<AssistantMessageEvent, { type: "done" }>).message;
	assert.equal(message.stopReason, "toolUse");
	// The cancel the provider sent is not an abort: it is how the intercepted
	// turn ends, so the text the model wrote before its call survives.
	assert.deepEqual(
		message.content.map((block) => block.type),
		["text", "toolCall"],
	);

	const call = message.content.find((block) => block.type === "toolCall");
	assert.equal(call?.type === "toolCall" ? call.name : undefined, "read");
	assert.deepEqual(call?.type === "toolCall" ? call.arguments : undefined, { path: "a.ts" });

	const types = events.map((event) => event.type).filter((type) => type.startsWith("toolcall"));
	assert.deepEqual(types, ["toolcall_start", "toolcall_delta", "toolcall_end"]);
});

test("nativeness does not leak into the prompt protocol", async () => {
	const { done } = await run();
	const message = (done as Extract<AssistantMessageEvent, { type: "done" }>).message;
	const texts = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
	// The model wrote "Let me look." as prose; the tool call came from the bridge,
	// not from markup inside that text.
	assert.deepEqual(texts, ["Let me look."]);
});
