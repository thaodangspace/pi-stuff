/**
 * Which Junie permission requests the provider approves.
 *
 *   node --test test/permission.test.ts
 *
 * This is a security boundary, so it is tested directly: Junie asks before every
 * MCP tool call, and the bridge never executes anything — but a request that is
 * not an MCP call from pi must never be approved, or Junie's own file and shell
 * tools (absent from `--allowed-tools`, so they should not exist at all) could
 * be unlocked by a future build.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { approveMcpToolCall } from "../index.ts";
import type { PermissionRequest } from "../src/acp.ts";

const OPTIONS = [
	{ optionId: "Yes", kind: "allow_once" },
	{ optionId: "No", kind: "reject_once" },
	{ optionId: "Always", kind: "allow_always" },
];

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
	return {
		sessionId: "s1",
		toolCall: {
			toolCallId: "call-1",
			title: "pi/read",
			status: "pending",
			content: [{ type: "content", content: { type: "text", text: '{\n    "path": "a.ts"\n}' } }],
			_meta: { is_mcp_tool_call: true },
		},
		options: OPTIONS,
		...overrides,
	};
}

test("approves a pi MCP tool call, once", () => {
	assert.deepEqual(approveMcpToolCall(request()), { outcome: { outcome: "selected", optionId: "Yes" } });
});

test("refuses a tool call that is not an MCP call", () => {
	const denied = approveMcpToolCall(request({ toolCall: { toolCallId: "c", title: "pi/bash", status: "pending" } }));
	assert.equal(denied, undefined);
});

test("refuses an MCP call from another server", () => {
	const denied = approveMcpToolCall(
		request({ toolCall: { toolCallId: "c", title: "other/read", status: "pending", _meta: { is_mcp_tool_call: true } } }),
	);
	assert.equal(denied, undefined);
});

test("refuses when no allow option is offered", () => {
	const denied = approveMcpToolCall(request({ options: [{ optionId: "No", kind: "reject_once" }] }));
	assert.equal(denied, undefined);
});

test("falls back to the first option if the kinds are unknown", () => {
	const approved = approveMcpToolCall(request({ options: [{ optionId: "OK" }] }));
	assert.deepEqual(approved, { outcome: { outcome: "selected", optionId: "OK" } });
});
