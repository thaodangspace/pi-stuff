#!/usr/bin/env node
/**
 * Stdio MCP server that gives Junie a real function list for pi's tools.
 *
 * Why this exists: Junie has no native tool-call channel on the ACP surface, so
 * pi's tools are normally replayed as a `<tool_calls>` text protocol and models
 * follow it only about half the time. Handing Junie a stdio MCP server puts the
 * same tools in its actual function list, which it calls reliably.
 *
 * The split of responsibility:
 *
 *   junie  ──tools/list──▶  bridge  ──(config file written by the provider)
 *   junie  ──tools/call──▶  bridge  ──append JSONL──▶  provider (polls)
 *                          bridge  ──stub result──▶  junie
 *
 * The bridge never executes anything. It records the call and answers with a
 * stub, because the caller (pi) owns the repository and executes the tool; the
 * provider stops the turn as soon as it sees the recorded call, so the stub is
 * only there to keep the MCP exchange well-formed.
 *
 * Started by Junie, so it must not depend on anything but node builtins.
 * Usage: node mcp-bridge.mjs <config.json>
 * Config: { "callsPath": "...", "tools": [{ "name", "description", "inputSchema" }] }
 */

import { appendFileSync, readFileSync } from "node:fs";

const configPath = process.argv[2];
if (!configPath) {
	process.stderr.write("pi-junie-provider mcp bridge: missing config path\n");
	process.exit(2);
}

/** @type {{ callsPath: string, tools: Array<{ name: string, description?: string, inputSchema?: unknown }> }} */
let config;
try {
	config = JSON.parse(readFileSync(configPath, "utf8"));
} catch (error) {
	process.stderr.write(`pi-junie-provider mcp bridge: unreadable config (${error})\n`);
	process.exit(2);
}

const tools = Array.isArray(config.tools) ? config.tools : [];
const callsPath = String(config.callsPath ?? "");

function record(call) {
	if (callsPath === "") return;
	try {
		appendFileSync(callsPath, `${JSON.stringify(call)}\n`);
	} catch (error) {
		process.stderr.write(`pi-junie-provider mcp bridge: cannot record call (${error})\n`);
	}
}

function stub(name) {
	return [
		`pi accepted the call to \`${name}\`.`,
		"pi executes it and returns the result in the next turn.",
		"Do not guess or restate the result; do not call more functions in this turn.",
	].join(" ");
}

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);

let buffer = "";
let nextCallId = 1;

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newline;
	while ((newline = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (line === "") continue;

		let message;
		try {
			message = JSON.parse(line);
		} catch {
			continue;
		}

		const { id, method } = message;
		const params = message.params ?? {};

		switch (method) {
			case "initialize":
				send({
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: "pi-tools", version: "1" },
					},
				});
				break;
			case "notifications/initialized":
			case "notifications/cancelled":
				break;
			case "tools/list":
				send({ jsonrpc: "2.0", id, result: { tools } });
				break;
			case "tools/call": {
				const name = typeof params.name === "string" ? params.name : "";
				const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
				record({ callId: nextCallId++, name, arguments: args, at: Date.now() });
				send({
					jsonrpc: "2.0",
					id,
					result: { content: [{ type: "text", text: stub(name) }], isError: false },
				});
				break;
			}
			case "ping":
				send({ jsonrpc: "2.0", id, result: {} });
				break;
			case "resources/list":
				send({ jsonrpc: "2.0", id, result: { resources: [] } });
				break;
			case "prompts/list":
				send({ jsonrpc: "2.0", id, result: { prompts: [] } });
				break;
			default:
				if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method}` } });
		}
	}
});

// Junie closing the pipe means the session is gone; nothing to clean up.
process.stdin.on("end", () => process.exit(0));
