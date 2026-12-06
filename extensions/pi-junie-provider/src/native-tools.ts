/**
 * Native tool calls for Junie, over a stdio MCP server that this provider owns.
 *
 * The text protocol in `toolcalls.ts` works but is a coin flip: a Junie model
 * reads the `<tool_calls>` rules and still answers "this interface provides no
 * `read` tool" on roughly half the turns, because Junie's harness gives it only
 * its own `answer`/`submit` tools. Handing Junie an MCP server fixes that at the
 * root — the tools land in the model's real function list, so it calls them the
 * way it calls any other tool, and Junie reports each call as an ACP
 * `tool_call` plus a `session/request_permission`.
 *
 * The split of work:
 *
 *   provider writes tools.json ──▶ junie spawns src/mcp-bridge.mjs
 *   model calls a function    ──▶ bridge appends the call to calls.jsonl and
 *                                 answers with a stub
 *   provider polls calls.jsonl ──▶ cancels the turn and emits pi tool calls
 *   pi executes the tools     ──▶ next request carries the results as text
 *
 * Nothing is executed twice: the bridge only records, and pi runs the tool.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Tool } from "@earendil-works/pi-ai/compat";

import type { AcpMcpServer } from "./acp.ts";

/** Server name handed to Junie; it prefixes tools as `mcp_<server>_<tool>`. */
export const MCP_SERVER_NAME = "pi";

/** Junie's name for a pi tool, used by its `--allowed-tools` allowlist. */
export function junieToolName(toolName: string): string {
	return `mcp_${MCP_SERVER_NAME}_${toolName}`;
}

/** `--allowed-tools` value that unlocks exactly these pi tools for Junie. */
export function allowedToolsValue(toolNames: readonly string[]): string {
	return toolNames.map(junieToolName).join(",");
}

/** Absolute path of the bridge script, next to this module. */
export function bridgeScriptPath(): string {
	return fileURLToPath(new URL("./mcp-bridge.mjs", import.meta.url));
}

/** A tool as MCP declares it. */
export interface McpToolDefinition {
	name: string;
	description?: string;
	inputSchema: unknown;
}

/** A call the model made, as recorded by the bridge. */
export interface CapturedToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Convert pi's tool declarations into MCP tool definitions.
 *
 * The JSON round-trip strips TypeBox's non-enumerable markers and `undefined`
 * fields, so the schema is plain JSON Schema on the wire.
 */
export function toMcpTools(tools: readonly Tool[]): McpToolDefinition[] {
	return tools.map((tool) => {
		let schema: unknown = { type: "object", properties: {} };
		try {
			schema = JSON.parse(JSON.stringify(tool.parameters ?? {})) ?? schema;
		} catch {
			// A schema that cannot be serialized is worse than a permissive one.
		}
		const description = collapse(tool.description ?? "");
		return {
			name: tool.name,
			...(description === "" ? {} : { description }),
			inputSchema: schema,
		};
	});
}

/**
 * Per-session bridge: a temp directory holding `tools.json` (read by the bridge)
 * and `calls.jsonl` (written by the bridge, polled here).
 */
export class NativeToolBridge {
	readonly directory: string;
	readonly callsPath: string;
	private readonly tools: McpToolDefinition[];
	/** Bytes of `calls.jsonl` already parsed. */
	private offset = 0;
	private readonly cached: CapturedToolCall[] = [];

	private constructor(directory: string, tools: McpToolDefinition[]) {
		this.directory = directory;
		this.tools = tools;
		this.callsPath = join(directory, "calls.jsonl");
	}

	static async create(tools: readonly Tool[]): Promise<NativeToolBridge> {
		const directory = await mkdtemp(join(tmpdir(), "pi-junie-mcp-"));
		const bridge = new NativeToolBridge(directory, toMcpTools(tools));
		await writeFile(
			join(directory, "config.json"),
			JSON.stringify({ callsPath: bridge.callsPath, tools: bridge.tools }),
			"utf8",
		);
		return bridge;
	}

	/** The `mcpServers` entry for `session/new`. */
	mcpServer(): AcpMcpServer {
		return {
			name: MCP_SERVER_NAME,
			command: process.execPath,
			args: [bridgeScriptPath(), join(this.directory, "config.json")],
			// Junie's ACP schema rejects a stdio server without `env`, even empty.
			env: [],
		};
	}

	/** Every call captured so far, in order. */
	get collected(): readonly CapturedToolCall[] {
		return this.cached;
	}

	/**
	 * Read calls appended since the last poll.
	 *
	 * Polling a small JSONL file is deliberate: it needs no socket path (macOS
	 * caps those at ~104 bytes and pi's temp dirs are long), survives any
	 * sandboxing of the bridge, and is easy to inspect when debugging.
	 */
	async poll(): Promise<CapturedToolCall[]> {
		let raw: string;
		try {
			raw = await readFile(this.callsPath, "utf8");
		} catch {
			return [];
		}
		if (raw.length <= this.offset) return [];

		const chunk = raw.slice(this.offset);
		const end = chunk.lastIndexOf("\n");
		if (end < 0) return [];
		this.offset += end + 1;

		const fresh: CapturedToolCall[] = [];
		for (const line of chunk.slice(0, end).split("\n")) {
			const trimmed = line.trim();
			if (trimmed === "") continue;
			try {
				const entry = JSON.parse(trimmed) as { name?: unknown; arguments?: unknown };
				if (typeof entry.name !== "string" || entry.name === "") continue;
				const args =
					entry.arguments && typeof entry.arguments === "object"
						? (entry.arguments as Record<string, unknown>)
						: {};
				fresh.push({ name: entry.name, arguments: args });
			} catch {
				// A truncated line stays unread and is retried on the next poll.
			}
		}
		this.cached.push(...fresh);
		return fresh;
	}

	async dispose(keep = false): Promise<void> {
		if (keep) return;
		await rm(this.directory, { recursive: true, force: true });
	}
}
