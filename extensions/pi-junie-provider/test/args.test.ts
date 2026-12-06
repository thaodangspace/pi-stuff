/**
 * Assert the Junie process is launched with the tool protocol in its own system
 * prompt.
 *
 *   node --test test/args.test.ts
 *
 * Why this matters: with the protocol only inside the prompt text, Junie wraps
 * it in `<issue_description>` and its models answered "this interface provides
 * no `read` tool" on most turns. `--system-prompt` moved that from ~1/4 turns to
 * ~3/3, so losing the flag silently downgrades every tool-using turn.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { acpArgs } from "../index.ts";
import { JUNIE_SYSTEM_PROMPT, TOOL_OPEN_TAG } from "../src/toolcalls.ts";

function withEnv<T>(changes: Record<string, string | undefined>, body: () => T): T {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(changes)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return body();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("passes the tool protocol as Junie's own system prompt", () => {
	const args = withEnv({ JUNIE_ACP_ARGS: undefined, JUNIE_ACP_TOOL_AUTHORITY: undefined }, () => acpArgs());

	const systemPrompt = args.find((arg) => arg.startsWith("--system-prompt="));
	assert.ok(systemPrompt, "expected a --system-prompt argument");
	assert.equal(systemPrompt.slice("--system-prompt=".length), JUNIE_SYSTEM_PROMPT);
	assert.match(JUNIE_SYSTEM_PROMPT, new RegExp(TOOL_OPEN_TAG));
	assert.match(JUNIE_SYSTEM_PROMPT, /Never answer that a listed function is unavailable/);
	// Junie takes exactly one argument per flag, so the text must stay a single argv entry.
	assert.doesNotMatch(systemPrompt, /\n/);
});

test("keeps Junie's own tools disabled", () => {
	const args = withEnv({ JUNIE_ACP_ARGS: undefined, JUNIE_ACP_TOOL_AUTHORITY: undefined }, () => acpArgs());

	assert.ok(args.includes("--acp=true"));
	assert.ok(args.includes("--allowed-tools="));
});

test("JUNIE_ACP_TOOL_AUTHORITY=off drops the system prompt and keeps user args", () => {
	const args = withEnv({ JUNIE_ACP_ARGS: "--max-steps=3", JUNIE_ACP_TOOL_AUTHORITY: "off" }, () => acpArgs());

	assert.equal(args.some((arg) => arg.startsWith("--system-prompt=")), false);
	assert.deepEqual(args, ["--acp=true", "--skip-update-check", "--allowed-tools=", "--max-steps=3"]);
});

test("JUNIE_ACP_TOOLS=text keeps the prompt protocol", async () => {
	const { nativeToolsEnabled } = await import("../index.ts");
	const previous = process.env.JUNIE_ACP_TOOLS;
	try {
		delete process.env.JUNIE_ACP_TOOLS;
		assert.equal(nativeToolsEnabled(), true);
		process.env.JUNIE_ACP_TOOLS = "text";
		assert.equal(nativeToolsEnabled(), false);
	} finally {
		if (previous === undefined) delete process.env.JUNIE_ACP_TOOLS;
		else process.env.JUNIE_ACP_TOOLS = previous;
	}
});

test("native tools unlock exactly the mcp_ tools in Junie's allowlist", () => {
	const args = withEnv({ JUNIE_ACP_ARGS: undefined, JUNIE_ACP_TOOL_AUTHORITY: undefined }, () => acpArgs(["read", "bash"]));

	assert.ok(args.includes("--allowed-tools=mcp_pi_read,mcp_pi_bash"));
});
