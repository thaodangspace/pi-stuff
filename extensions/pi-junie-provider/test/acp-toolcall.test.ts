/**
 * End-to-end stream test with a fake Junie ACP child.
 *
 *   node --test test/acp-toolcall.test.ts
 *
 * The fake speaks just enough JSON-RPC over stdio to answer
 * initialize/new_session/set_model/prompt, so the real provider code — prompt
 * building, notification mapping, tool-call extraction, event emission — runs
 * unmodified. No Junie install or quota is involved.
 */

import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { normalizeContext, type Api, type AssistantMessageEvent, type Model } from "@earendil-works/pi-ai/compat";

import { streamJunie, resetJunieClient } from "../index.ts";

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

/** Fake agent: streams the given chunks, then answers with end_turn. */
const FAKE_JUNIE = `#!/usr/bin/env node
const chunks = JSON.parse(process.env.FAKE_CHUNKS ?? "[]");
const stopReason = process.env.FAKE_STOP_REASON ?? "end_turn";
const sessionId = "s1";
let buffer = "";

function send(payload) {
	process.stdout.write(JSON.stringify(payload) + "\\n");
}

function update(update) {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newline;
	while ((newline = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, newline);
		buffer = buffer.slice(newline + 1);
		if (line.trim() === "") continue;
		const message = JSON.parse(line);
		const { id, method } = message;
		switch (method) {
			case "initialize":
				send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
				break;
			case "session/new":
				send({ jsonrpc: "2.0", id, result: { sessionId } });
				break;
			case "session/set_model":
			case "session/set_config_option":
				send({ jsonrpc: "2.0", id, result: {} });
				break;
			case "session/delete":
				send({ jsonrpc: "2.0", id, result: {} });
				process.exit(0);
				break;
			case "session/prompt":
				for (const chunk of chunks) {
					if (chunk.thinking !== undefined) {
						update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: chunk.thinking } });
					}
					if (chunk.text !== undefined) {
						update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk.text } });
					}
				}
				update({ sessionUpdate: "usage_update", cost: { amount: 0, currency: "USD" } });
				send({
					jsonrpc: "2.0",
					id,
					result: {
						stopReason,
						usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
					},
				});
				break;
			default:
				send({ jsonrpc: "2.0", id, error: { code: -32601, message: "no " + method } });
		}
	}
});
`;

interface RunResult {
	events: AssistantMessageEvent[];
	done: Extract<AssistantMessageEvent, { type: "done" }> | undefined;
	error: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
}

async function run(
	chunks: Array<{ text?: string; thinking?: string }>,
	options: { tools?: boolean; stopReason?: string } = {},
): Promise<RunResult> {
	const dir = await mkdtemp(join(tmpdir(), "junie-fake-"));
	const bin = join(dir, "junie");
	await writeFile(bin, FAKE_JUNIE, "utf8");
	await chmod(bin, 0o755);

	const previous = {
		bin: process.env.JUNIE_BIN,
		chunks: process.env.FAKE_CHUNKS,
		keep: process.env.JUNIE_ACP_KEEP_SESSIONS,
		mode: process.env.JUNIE_ACP_TOOLS,
	};
	// The provider caches one Junie process per cwd, and the fake reads its
	// chunks at startup, so every run needs its own child or it replays the
	// chunks of whichever test ran first.
	resetJunieClient();
	process.env.JUNIE_BIN = bin;
	process.env.FAKE_CHUNKS = JSON.stringify(chunks);
	process.env.FAKE_STOP_REASON = options.stopReason ?? "end_turn";
	process.env.JUNIE_ACP_KEEP_SESSIONS = "1"; // the fake exits on session/delete anyway
	// These tests cover the prompt protocol; native (MCP) tool calls have their
	// own file and would offer no `[tools]` section at all.
	process.env.JUNIE_ACP_TOOLS = "text";

	const context = normalizeContext({
		systemPrompt: "You are pi.",
		messages: [{ role: "user", content: "open a.ts", timestamp: 1 }],
		...(options.tools === false ? {} : { tools: [readTool] }),
	});

	const events: AssistantMessageEvent[] = [];
	const stream = streamJunie(model, context);
	for await (const event of stream) events.push(event);

	if (previous.bin === undefined) delete process.env.JUNIE_BIN;
	else process.env.JUNIE_BIN = previous.bin;
	if (previous.chunks === undefined) delete process.env.FAKE_CHUNKS;
	else process.env.FAKE_CHUNKS = previous.chunks;
	if (previous.keep === undefined) delete process.env.JUNIE_ACP_KEEP_SESSIONS;
	else process.env.JUNIE_ACP_KEEP_SESSIONS = previous.keep;
	if (previous.mode === undefined) delete process.env.JUNIE_ACP_TOOLS;
	else process.env.JUNIE_ACP_TOOLS = previous.mode;
	resetJunieClient();
	await rm(dir, { recursive: true, force: true });

	return {
		events,
		done: events.find((event) => event.type === "done") as RunResult["done"],
		error: events.find((event) => event.type === "error") as RunResult["error"],
	};
}

test("streams text and keeps a tool call out of the visible reply", async () => {
	const { events, done, error } = await run([
		{ text: "Let me look.\n" },
		{ text: '<tool_calls>[{"name":"read","arguments":{"path":"a.ts"}}]</tool_calls>' },
		{ text: "One moment." },
	]);

	assert.equal(error, undefined);
	assert.equal(done?.reason, "toolUse");

	const message = done?.message;
	assert.equal(message?.stopReason, "toolUse");
	assert.deepEqual(
		message?.content.map((block) => block.type),
		["text", "toolCall", "text"],
	);
	assert.deepEqual(
		message?.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
		["Let me look.\n", "One moment."],
	);

	const call = message?.content.find((block) => block.type === "toolCall");
	assert.equal(call?.type === "toolCall" ? call.name : undefined, "read");
	assert.deepEqual(call?.type === "toolCall" ? call.arguments : undefined, { path: "a.ts" });
	assert.ok(call?.type === "toolCall" && /^call_[0-9a-f]{32}$/.test(call.id));
});

test("emits the pi tool-call event sequence in order", async () => {
	const { events } = await run([{ text: '<tool_calls>[{"name":"read","arguments":{"path":"a.ts"}}]</tool_calls>' }]);

	const types = events.map((event) => event.type).filter((type) => type.startsWith("toolcall"));
	assert.deepEqual(types, ["toolcall_start", "toolcall_delta", "toolcall_end"]);

	const delta = events.find((event) => event.type === "toolcall_delta");
	assert.equal(delta?.type === "toolcall_delta" ? delta.delta : undefined, '{"path":"a.ts"}');
	assert.deepEqual(
		delta?.type === "toolcall_delta" ? delta.partial.content.at(-1) : undefined,
		{ type: "toolCall", id: (delta as { partial: { content: Array<{ id?: string }> } }).partial.content.at(-1)?.id, name: "read", arguments: { path: "a.ts" } },
	);
});

test("reports malformed arguments instead of dropping the call", async () => {
	const { done } = await run([{ text: '<tool_calls>[{"name":"read","arguments":"{oops"}]</tool_calls>' }]);

	const call = done?.message.content.find((block) => block.type === "toolCall");
	assert.equal(call?.type === "toolCall" ? call.name : undefined, "read");
	assert.deepEqual(call?.type === "toolCall" ? call.arguments : undefined, {});
	assert.match(call?.type === "toolCall" ? (call.argumentsError ?? "") : "", /./);
});

test("keeps markup as text when no tools were advertised", async () => {
	const { done } = await run([{ text: '<tool_calls>[{"name":"read","arguments":{}}]</tool_calls>' }], { tools: false });

	assert.equal(done?.reason, "stop");
	assert.deepEqual(
		done?.message.content.map((block) => block.type),
		["text"],
	);
	assert.match(
		done?.message.content[0]?.type === "text" ? done.message.content[0].text : "",
		/<tool_calls>/,
	);
});

test("maps thinking chunks onto thinking blocks", async () => {
	const { done } = await run([{ thinking: "hmm" }, { text: "ok" }]);

	assert.deepEqual(
		done?.message.content.map((block) => block.type),
		["thinking", "text"],
	);
	assert.equal(done?.reason, "stop");
});

test("surfaces usage from the ACP response", async () => {
	const { done } = await run([{ text: "hi" }]);

	assert.equal(done?.message.usage.input, 11);
	assert.equal(done?.message.usage.output, 7);
	assert.equal(done?.message.usage.cost.totalFromProvider, true);
});
