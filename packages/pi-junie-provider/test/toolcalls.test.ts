/**
 * Unit tests for prompt-based tool calling.
 *
 *   node --test test/toolcalls.test.ts
 *
 * No Junie process involved: these assert what the provider advertises and how
 * a streamed reply is split back into text and calls.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { Tool } from "@earendil-works/pi-ai/compat";

import {
	MAX_TOOL_CALLS,
	ToolCallExtractor,
	parseToolCallBlock,
	renderToolSection,
} from "../src/toolcalls.ts";

const readTool: Tool = {
	name: "read",
	description: "Read a file\nfrom disk.",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function collect(deltas: string[]): { text: string; names: string[]; args: string[] } {
	const extractor = new ToolCallExtractor();
	let text = "";
	const calls: Array<{ name: string; argumentsText: string }> = [];
	for (const delta of deltas) {
		const result = extractor.push(delta);
		text += result.text;
		calls.push(...result.calls);
	}
	const tail = extractor.finish();
	text += tail.text;
	calls.push(...tail.calls);
	return { text, names: calls.map((call) => call.name), args: calls.map((call) => call.argumentsText) };
}

test("renders the tool protocol with names, descriptions and parameters", () => {
	const section = renderToolSection([readTool]);

	assert.match(section, /^\[tools\]/);
	assert.match(section, /<tool_calls>/);
	assert.match(section, /\[tool result: <function>\]/);
	assert.match(section, /- read: Read a file from disk\./);
	assert.match(section, /parameters: \{"type":"object","properties":\{"path":\{"type":"string"\}\},"required":\["path"\]\}/);
	assert.doesNotMatch(section, /must call at least one function/);
});

test("renderToolSection is empty without tools", () => {
	assert.equal(renderToolSection([]), "");
});

test("requireTool adds the hard requirement", () => {
	assert.match(renderToolSection([readTool], true), /must call at least one function/);
});

test("parses an array of calls", () => {
	const calls = parseToolCallBlock('[{"name":"read","arguments":{"path":"a.ts"}},{"name":"bash","arguments":{"command":"ls"}}]');

	assert.deepEqual(calls, [
		{ name: "read", argumentsText: '{"path":"a.ts"}' },
		{ name: "bash", argumentsText: '{"command":"ls"}' },
	]);
});

test("parses a single object, a wrapped object and fenced payloads", () => {
	assert.deepEqual(parseToolCallBlock('{"name":"read","arguments":{"path":"a.ts"}}'), [
		{ name: "read", argumentsText: '{"path":"a.ts"}' },
	]);
	assert.deepEqual(parseToolCallBlock('{"tool_calls":[{"name":"read","args":{"path":"a.ts"}}]}'), [
		{ name: "read", argumentsText: '{"path":"a.ts"}' },
	]);
	assert.deepEqual(parseToolCallBlock('```json\n[{"name":"read","parameters":{}}]\n```'), [
		{ name: "read", argumentsText: "{}" },
	]);
});

test("tolerates function wrappers, string arguments and missing arguments", () => {
	assert.deepEqual(parseToolCallBlock('[{"function":{"name":"read","arguments":"{\\"path\\":\\"a.ts\\"}"}}]'), [
		{ name: "read", argumentsText: '{"path":"a.ts"}' },
	]);
	assert.deepEqual(parseToolCallBlock('[{"tool":"bash"},{"arguments":{}}]'), [
		{ name: "bash", argumentsText: "{}" },
	]);
});

test("rejects payloads that cannot be salvaged", () => {
	assert.deepEqual(parseToolCallBlock("not json"), []);
	assert.deepEqual(parseToolCallBlock(""), []);
	assert.deepEqual(parseToolCallBlock("[1,2]"), []);
});

test("caps one turn at MAX_TOOL_CALLS", () => {
	const entries = Array.from({ length: MAX_TOOL_CALLS + 4 }, () => ({ name: "read", arguments: {} }));
	const extractor = new ToolCallExtractor();
	const result = extractor.push(`<tool_calls>${JSON.stringify(entries)}</tool_calls>`);

	assert.equal(result.calls.length, MAX_TOOL_CALLS);
	assert.equal(extractor.droppedCount, 4);
});

test("passes prose through untouched", () => {
	const result = collect(["Hello", " there", ", done."]);

	assert.equal(result.text, "Hello there, done.");
	assert.deepEqual(result.names, []);
});

test("splits a block out of the text around it", () => {
	const result = collect(['Let me look.\n<tool_calls>[{"name":"read","arguments":{"path":"a.ts"}}]</tool_calls>']);

	assert.equal(result.text, "Let me look.\n");
	assert.deepEqual(result.names, ["read"]);
	assert.deepEqual(result.args, ['{"path":"a.ts"}']);
});

test("notices tags and payload split across chunks", () => {
	const chunks = [
		"Checking",
		"<tool_",
		'calls>[{"name":"re',
		'ad","arguments":{"path":',
		'"a.ts"}}]</tool_',
		"calls>",
		" done",
	];
	const result = collect(chunks);

	assert.equal(result.text, "Checking done");
	assert.deepEqual(result.names, ["read"]);
	assert.deepEqual(result.args, ['{"path":"a.ts"}']);
});

test("emits several blocks in one turn", () => {
	const result = collect([
		'<tool_calls>[{"name":"read","arguments":{"path":"a.ts"}}]</tool_calls>',
		" and ",
		'<tool_calls>[{"name":"bash","arguments":{"command":"ls"}}]</tool_calls>',
	]);

	assert.equal(result.text, " and ");
	assert.deepEqual(result.names, ["read", "bash"]);
});

test("waits for the closing tag before treating payload as a call", () => {
	const extractor = new ToolCallExtractor();
	const partial = extractor.push('<tool_calls>[{"name":"read","arguments":{"path":"a.ts"}}]');

	assert.equal(partial.text, "");
	assert.deepEqual(partial.calls, []);

	const closed = extractor.push("</tool_calls>");
	assert.deepEqual(closed.calls.map((call) => call.name), ["read"]);
});

test("salvages an unterminated block at the end of a turn", () => {
	const result = collect(['<tool_calls>[{"name":"read","arguments":{"path":"a.ts"}}]']);

	assert.equal(result.text, "");
	assert.deepEqual(result.names, ["read"]);
});

test("falls back to text when an unterminated block is not parseable", () => {
	const result = collect(["<tool_calls>oops"]);

	assert.equal(result.text, "<tool_calls>oops");
	assert.deepEqual(result.names, []);
});

test("holds back a possible partial tag suffix", () => {
	const extractor = new ToolCallExtractor();

	assert.equal(extractor.push("checking <tool_").text, "checking ");
	assert.equal(extractor.push("calls>").text, "");
	assert.equal(extractor.finish().text, "<tool_calls>");
});

test("does not hold back text after a finished block", () => {
	const extractor = new ToolCallExtractor();
	extractor.push('<tool_calls>[{"name":"read","arguments":{}}]</tool_calls>');

	assert.equal(extractor.push("tail").text, "tail");
});
