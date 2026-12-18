/**
 * System-prompt additions for a browser/memory agent.
 *
 * Memory is labelled as untrusted data. Browser access is described as the
 * user's real profile, with explicit confirmation rules for mutating actions.
 */
import {
  NATIVE_BACKEND_BLOCKED_REASON,
  resolveBrowserBackend,
  type BrowserConfig,
  type LoadedAgent,
} from "./config.ts";
import { formatMemoryPrompt, listMemoryFiles } from "./memory.ts";

function blockedPrompt(reason: string): string {
  return [
    "## Browser unavailable",
    "",
    reason,
    "",
    "Do not attempt the task with another tool. End with `## Handoff` and `### Status` set to `blocked`, then state exactly what is missing.",
  ].join("\n");
}

function browserPrompt(browser: BrowserConfig): string {
  const backend = resolveBrowserBackend(browser);
  if (backend === "native") {
    return blockedPrompt(
      `This agent selected the native browser backend, but it is unavailable: ${browser.error ?? NATIVE_BACKEND_BLOCKED_REASON}. No native browser tools are registered and no browser connection is attempted.`,
    );
  }
  if (backend === null) {
    return blockedPrompt(
      `This agent's browser configuration is invalid: ${browser.error ?? 'browser.backend must be "mcp" or "native"'}. No browser tools are registered.`,
    );
  }
  if (browser.error || !browser.token) {
    return blockedPrompt(
      `This agent requires Playwright MCP, but it could not start: ${browser.error ?? "token unavailable"}.`,
    );
  }

  const lines = [
    "## Browser",
    "",
    "You are connected to the user's real Chrome profile through the Playwright extension. Cookies and existing logins are available in the tabs you own.",
    "",
    "- You may navigate, click, type, and submit when the task explicitly requires it.",
    "- Do not post, reply, vote, send messages, purchase, or change account settings unless the task explicitly asks for that action.",
    "- Never read or report cookies, tokens, passwords, or other credentials.",
    "- Stay inside the task's scope; do not wander into unrelated accounts or sites.",
    `- Session name: ${browser.sessionName}`,
  ];
  if (browser.profileDirName) lines.push(`- Chrome profile: ${browser.profileDirName}`);
  if (browser.allowedOrigins.length > 0) {
    lines.push(`- Allowed origins: ${browser.allowedOrigins.join(", ")}`);
  }
  if (browser.blockedOrigins.length > 0) {
    lines.push(`- Blocked origins: ${browser.blockedOrigins.join(", ")}`);
  }
  if (browser.outputDir) {
    lines.push(`- Save screenshots and generated files under: ${browser.outputDir}`);
  }
  lines.push(
    "",
    "The tab group belongs to this run. If a page needs the user's attention, stop and state exactly what is needed.",
  );
  if (browser.closeOnSettle && browser.controlDir) {
    lines.push(
      "Tabs you open are closed automatically when the turn ends. Do not ask the user to close them, and say so if the task was meant to leave a page open for them to look at.",
    );
  }
  return lines.join("\n");
}

export async function buildAgentPrompt(agent: LoadedAgent): Promise<string> {
  const parts: string[] = [];

  if (agent.browser) parts.push(browserPrompt(agent.browser));

  if (agent.memory.enabled) {
    const snapshot = await listMemoryFiles(agent.memory.dir, agent.memory.maxFiles, agent.memory.maxIndexBytes);
    parts.push(
      formatMemoryPrompt({
        dir: agent.memory.dir,
        index: snapshot.index,
        files: snapshot.files,
        maxBytes: agent.memory.maxPromptBytes,
      }),
    );
  }

  return parts.join("\n\n");
}
