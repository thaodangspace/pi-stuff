/**
 * The MCP bridge Junie spawns for native tool calls.
 *
 *   node --test test/mcp-bridge.test.ts
 *
 * The bridge is the only piece that speaks MCP, and it is also the piece that
 * decides what pi is told to run, so its wire behaviour is asserted against a
 * real child process: a `tools/list` that matches the config, a `tools/call`
 * that appends to the call log and answers with a stub, and a `NativeToolBridge`
 * that reads the log incrementally.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { allowedToolsValue, bridgeScriptPath, junieToolName, NativeToolBridge, toMcpTools } from "../src/native-tools.ts";
import type { Tool } from "@earendil-works/pi-ai/compat";

const readTool = {
	name: "read",
	description: "Read the\ncontents of a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
} as unknown as Tool;

interface McpChild {
	call(message: Record<string, unknown>): Promise<Record<string, unknown>>;
	notify(message: Record<string, unknown>): void;
	close(): void;
}

async function startBridge(configPath: string): Promise<McpChild> {
	const child = spawn(process.execPath, [bridgeScriptPath(), configPath], { stdio: ["pipe", "pipe", "inherit"] });
	const lines = createInterface({ input: child.stdout });
	const waiting = new Map<number, (value: Record<string, unknown>) => void>();
	lines.on("line", (line) => {
		let message: Record<string, unknown>;
		try {
			message = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		const id = message.id;
		if (typeof id !== "number") return;
		waiting.get(id)?.(message);
		waiting.delete(id);
	});

	let nextId = 1;
	return {
		call(message) {
			const id = nextId++;
			return new Promise<Record<string, unknown>>((resolve) => {
				waiting.set(id, resolve);
				child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...message })}\n`);
			});
		},
		notify(message) {
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
		},
		close() {
			lines.close();
			child.kill("SIGKILL");
		},
	};
}

test("converts pi tools into MCP definitions", () => {
	const tools = toMcpTools([readTool]);

	assert.equal(tools.length, 1);
	assert.equal(tools[0]?.name, "read");
	// Descriptions are flattened: MCP clients show them on one line.
	assert.equal(tools[0]?.description, "Read the contents of a file");
	assert.deepEqual(tools[0]?.inputSchema, readTool.parameters);
});

test("maps tool names onto Junie's mcp_<server>_<tool> form", () => {
	assert.equal(junieToolName("read"), "mcp_pi_read");
	assert.equal(allowedToolsValue(["read", "bash"]), "mcp_pi_read,mcp_pi_bash");
	assert.equal(allowedToolsValue([]), "");
});

test("the bridge lists the configured tools and records calls", async () => {
	const directory = await mkdtemp(join(tmpdir(), "junie-bridge-test-"));
	const callsPath = join(directory, "calls.jsonl");
	const configPath = join(directory, "config.json");
	await writeFile(configPath, JSON.stringify({ callsPath, tools: toMcpTools([readTool]) }), "utf8");

	const bridge = await startBridge(configPath);
	try {
		const init = await bridge.call({
			method: "initialize",
			params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
		});
		assert.equal((init.result as { protocolVersion?: string }).protocolVersion, "2025-11-25");
		bridge.notify({ method: "notifications/initialized" });

		const list = await bridge.call({ method: "tools/list", params: {} });
		const tools = (list.result as { tools: Array<{ name: string }> }).tools;
		assert.deepEqual(tools.map((tool) => tool.name), ["read"]);

		const call = await bridge.call({
			method: "tools/call",
			params: { name: "read", arguments: { path: "a.ts", offset: 3 } },
		});
		const result = call.result as { content: Array<{ type: string; text: string }>; isError: boolean };
		assert.equal(result.isError, false);
		assert.match(result.content[0]?.text ?? "", /pi accepted the call to `read`/);

		const recorded = (await readFile(callsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(recorded.length, 1);
		assert.equal(recorded[0].name, "read");
		assert.deepEqual(recorded[0].arguments, { path: "a.ts", offset: 3 });
	} finally {
		bridge.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("the bridge answers unknown methods with a JSON-RPC error", async () => {
	const directory = await mkdtemp(join(tmpdir(), "junie-bridge-test-"));
	const configPath = join(directory, "config.json");
	await writeFile(configPath, JSON.stringify({ callsPath: join(directory, "calls.jsonl"), tools: [] }), "utf8");

	const bridge = await startBridge(configPath);
	try {
		const response = await bridge.call({ method: "resources/read", params: {} });
		assert.equal((response.error as { code?: number }).code, -32601);
	} finally {
		bridge.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("NativeToolBridge polls the call log incrementally", async () => {
	const bridge = await NativeToolBridge.create([readTool]);
	try {
		const server = bridge.mcpServer();
		assert.equal(server.name, "pi");
		assert.equal(server.command, process.execPath);
		assert.match(server.args?.[0] ?? "", /mcp-bridge\.mjs$/);

		assert.deepEqual(await bridge.poll(), [], "no calls yet");

		const config = JSON.parse(await readFile(join(bridge.directory, "config.json"), "utf8"));
		assert.deepEqual(config.tools.map((tool: { name: string }) => tool.name), ["read"]);

		// The bridge appends one line per call; polling must not replay them.
		await writeFile(
			bridge.callsPath,
			`${JSON.stringify({ name: "read", arguments: { path: "a.ts" } })}\n`,
			"utf8",
		);
		assert.deepEqual(await bridge.poll(), [{ name: "read", arguments: { path: "a.ts" } }]);
		assert.deepEqual(await bridge.poll(), []);

		// A half-written line waits for its newline instead of leaking a partial call.
		await writeFile(
			bridge.callsPath,
			`${JSON.stringify({ name: "read", arguments: { path: "a.ts" } })}\n${JSON.stringify({ name: "bash", arguments: { command: "ls" } })}`,
			"utf8",
		);
		assert.deepEqual(await bridge.poll(), []);
		await writeFile(
			bridge.callsPath,
			`${JSON.stringify({ name: "read", arguments: { path: "a.ts" } })}\n${JSON.stringify({ name: "bash", arguments: { command: "ls" } })}\n`,
			"utf8",
		);
		assert.deepEqual(await bridge.poll(), [{ name: "bash", arguments: { command: "ls" } }]);
		assert.equal(bridge.collected.length, 2);
	} finally {
		await bridge.dispose();
	}
});
