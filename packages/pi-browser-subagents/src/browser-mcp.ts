/**
 * Turn agent browser config into a `pi.registerMcpServer()` entry.
 *
 * The token is passed only in the MCP server's environment. It never appears in
 * argv, run metadata, the system prompt, or the model's tool results.
 */
import type { BrowserConfig } from "./config.ts";

export interface PlaywrightServerRegistration {
  name: string;
  config: {
    command: string;
    args: string[];
    env: Record<string, string>;
    exposure: "direct";
    description: string;
    timeout: number;
  };
}

function hasFlag(args: string[], name: string): boolean {
  return args.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

function addValue(args: string[], name: string, value: string | null): void {
  if (!value) return;
  if (hasFlag(args, name)) return;
  args.push(name, value);
}

export function buildPlaywrightServer(browser: BrowserConfig): PlaywrightServerRegistration {
  if (!browser.token) {
    throw new Error(browser.error ?? "browser token is unavailable");
  }

  const args = [...browser.args];
  if (!hasFlag(args, "--extension")) args.push("--extension");
  if (browser.background && !hasFlag(args, "--background")) args.push("--background");
  if (browser.resumeSession && !hasFlag(args, "--resume-session")) args.push("--resume-session");
  addValue(args, "--profile-dir-name", browser.profileDirName);
  addValue(args, "--session-name", browser.sessionName);
  addValue(args, "--session-color", browser.sessionColor);
  if (browser.allowedOrigins.length > 0) {
    addValue(args, "--allowed-origins", browser.allowedOrigins.join(";"));
  }
  if (browser.blockedOrigins.length > 0) {
    addValue(args, "--blocked-origins", browser.blockedOrigins.join(";"));
  }
  addValue(args, "--output-dir", browser.outputDir);

  return {
    name: browser.serverName,
    config: {
      command: browser.command,
      args,
      env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: browser.token },
      exposure: "direct",
      description: "Playwright MCP attached to the user's real Chrome profile through the Playwright extension.",
      timeout: browser.timeoutSeconds,
    },
  };
}
