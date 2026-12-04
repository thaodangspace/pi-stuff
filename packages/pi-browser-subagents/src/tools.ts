/**
 * Model-facing memory tools for a browser subagent.
 *
 * These tools are scoped to one agent directory. They are deliberately small:
 * list, read, append/replace, and search. All writes are bounded and reject
 * anything that looks like a credential.
 */
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

import type { LoadedAgent } from "./config.ts";
import {
  INDEX_FILE,
  listMemoryFiles,
  readMemoryFile,
  searchMemory,
  writeMemoryFile,
} from "./memory.ts";

const ListParams = Type.Object({});

const ReadParams = Type.Object({
  file: Type.String({ description: "Memory file name, for example accounts.md" }),
  maxBytes: Type.Optional(Type.Number({ minimum: 256, maximum: 256 * 1024 })),
});

const WriteParams = Type.Object({
  file: Type.String({ description: "Memory file name, for example accounts.md or index.md" }),
  content: Type.String({ description: "Markdown content. Keep it short and factual." }),
  mode: Type.Optional(
    Type.Union([Type.Literal("append"), Type.Literal("replace")], {
      description: "append (default) for topic notes; replace for memory/index.md curation",
    }),
  ),
});

const SearchParams = Type.Object({
  query: Type.String({ description: "Case-insensitive text to find in memory files" }),
  maxResults: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
});

type ReadParamsType = Static<typeof ReadParams>;
type WriteParamsType = Static<typeof WriteParams>;
type SearchParamsType = Static<typeof SearchParams>;

function result(text: string, details: Record<string, unknown> = {}, isError = false): AgentToolResult {
  return {
    content: [{ type: "text", text }],
    details: details as AgentToolResult["details"],
    ...(isError ? { isError: true } : {}),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function registerMemoryTools(pi: ExtensionAPI, agent: LoadedAgent): void {
  if (!agent.memory.enabled) return;
  const memory = agent.memory;
  const forbiddenSecrets = agent.browser?.token ? [agent.browser.token] : [];

  pi.registerTool({
    name: "agent_memory_list",
    label: "Agent Memory List",
    description: "List this agent's persistent memory topics and whether memory/index.md exists.",
    parameters: ListParams,
    async execute(): Promise<AgentToolResult> {
      try {
        const snapshot = await listMemoryFiles(memory.dir, memory.maxFiles, memory.maxIndexBytes);
        const lines = [
          `Memory directory: ${memory.dir}`,
          `Curated index: ${snapshot.index !== null ? INDEX_FILE : "(missing)"}`,
          "",
          snapshot.files.length === 0 ? "No topic files yet." : "Topic files:",
          ...snapshot.files.map(
            (file) => `- ${file.name}${file.title ? ` — ${file.title}` : ""} (${file.bytes} B, ${file.updatedAt})`,
          ),
        ];
        return result(lines.join("\n"), {
          dir: memory.dir,
          files: snapshot.files.map((file) => file.name),
          hasIndex: snapshot.index !== null,
        });
      } catch (error) {
        return result(`Cannot list memory: ${errorText(error)}`, { dir: memory.dir }, true);
      }
    },
  });

  pi.registerTool({
    name: "agent_memory_read",
    label: "Agent Memory Read",
    description: "Read one persistent memory file, bounded to this agent's memory directory.",
    parameters: ReadParams,
    async execute(_toolCallId: string, params: ReadParamsType): Promise<AgentToolResult> {
      try {
        const maxBytes = Math.min(params.maxBytes ?? memory.maxReadBytes, memory.maxReadBytes);
        const text = await readMemoryFile(memory.dir, params.file, maxBytes);
        return result(text, { file: params.file, bytes: Buffer.byteLength(text, "utf8") });
      } catch (error) {
        return result(`Cannot read memory: ${errorText(error)}`, { file: params.file }, true);
      }
    },
  });

  pi.registerTool({
    name: "agent_memory_write",
    label: "Agent Memory Write",
    description:
      "Append durable notes to a memory topic, or replace memory/index.md to curate it. Never write secrets.",
    parameters: WriteParams,
    async execute(_toolCallId: string, params: WriteParamsType): Promise<AgentToolResult> {
      try {
        const written = await writeMemoryFile({
          dir: memory.dir,
          file: params.file,
          content: params.content,
          mode: params.mode ?? "append",
          maxWriteBytes: memory.maxWriteBytes,
          maxFileBytes: memory.maxFileBytes,
          runId: agent.runId,
          forbiddenSecrets,
        });
        if (written.deduped) {
          return result(`Memory unchanged: the same content is already in ${written.file}.`, { ...written });
        }
        return result(
          `${written.mode === "replace" ? "Replaced" : "Appended to"} ${written.file} (${written.bytes} bytes).`,
          { ...written },
        );
      } catch (error) {
        return result(`Cannot write memory: ${errorText(error)}`, { file: params.file }, true);
      }
    },
  });

  pi.registerTool({
    name: "agent_memory_search",
    label: "Agent Memory Search",
    description: "Search this agent's memory files for a case-insensitive text query.",
    parameters: SearchParams,
    async execute(_toolCallId: string, params: SearchParamsType): Promise<AgentToolResult> {
      try {
        const hits = await searchMemory(memory.dir, params.query, {
          maxResults: params.maxResults ?? 20,
          maxFileBytes: memory.maxReadBytes,
        });
        if (hits.length === 0) return result(`No memory matches for ${JSON.stringify(params.query)}.`);
        return result(
          hits.map((hit) => `${hit.file}:${hit.line}: ${hit.text}`).join("\n"),
          { query: params.query, hits: hits.length },
        );
      } catch (error) {
        return result(`Cannot search memory: ${errorText(error)}`, { query: params.query }, true);
      }
    },
  });
}
