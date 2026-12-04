/**
 * pi-browser-subagents — browser + persistent memory for pi-hc subagents.
 *
 * The package is loaded in every pi process, but it only activates inside a
 * pi-hc-subagents child whose agent definition opts in with `browser:` or
 * `memory:`. The parent orchestrator therefore never gets Playwright tools and
 * never sees the Chrome token.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { buildPlaywrightServer } from "./src/browser-mcp.ts";
import { loadAgentConfig } from "./src/config.ts";
import { buildAgentPrompt } from "./src/prompt.ts";
import { registerMemoryTools } from "./src/tools.ts";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function browserSubagentsExtension(pi: ExtensionAPI): void {
  const agent = loadAgentConfig();
  if (!agent) return;

  if (agent.browser) {
    if (agent.browser.error || !agent.browser.token) {
      agent.browser.error = agent.browser.error ?? "token unavailable";
    } else {
      try {
        const server = buildPlaywrightServer(agent.browser);
        pi.registerMcpServer(server.name, server.config);
      } catch (error) {
        agent.browser.error = `Playwright MCP could not be registered: ${errorText(error)}`;
      }
    }
  }

  registerMemoryTools(pi, agent);

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    try {
      for (const warning of agent.warnings) {
        ctx.ui.notify(`browser-subagents: ${warning}`, "warning");
      }
      if (agent.browser?.error) {
        ctx.ui.notify(`browser-subagents: ${agent.browser.error}`, "warning");
      }
    } catch {
      // A UI hiccup must not change the agent's behaviour.
    }
  });

  // Add the browser contract and memory index to the system prompt. The base
  // prompt is rebuilt by pi for each run, so this does not duplicate sections.
  pi.on("before_agent_start", async (event) => {
    let extra: string;
    try {
      extra = await buildAgentPrompt(agent);
    } catch (error) {
      extra = [
        "## Agent context unavailable",
        "",
        `The browser/memory extension could not load its context: ${errorText(error)}.`,
        "",
        "Do not guess. End with `## Handoff` and `### Status` set to `blocked`.",
      ].join("\n");
    }
    if (extra.trim().length === 0) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${extra}` };
  });
}
