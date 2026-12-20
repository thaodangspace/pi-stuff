/**
 * Turn agent browser config into a `pi.registerMcpServer()` entry.
 *
 * The token is passed only in the MCP server's environment. It never appears in
 * argv, run metadata, the system prompt, or the model's tool results.
 */
import { fileURLToPath } from "node:url";

import type { BrowserConfig } from "./config.ts";

/** Stdio proxy that can close the run's tabs when the extension asks for it. */
export const MCP_PROXY_PATH = fileURLToPath(new URL("./mcp-proxy.mjs", import.meta.url));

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
  // Legacy isolated builder only; the production extension no longer imports or
  // registers MCP. Config parsing rejects backend mcp/omission fail-closed.
  if (browser.backend !== "mcp") {
    throw new Error(browser.error ?? 'browser backend must be "mcp" to register Playwright MCP');
  }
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

  const tokenEnv = { PLAYWRIGHT_MCP_EXTENSION_TOKEN: browser.token };
  const chromeEnv: Record<string, string> = {};
  if (browser.chromeUserDataDir) {
    chromeEnv.PI_BROWSER_CHROME_USER_DATA_DIR = browser.chromeUserDataDir;
    if (browser.profileDirName) chromeEnv.PI_BROWSER_CHROME_PROFILE_DIR = browser.profileDirName;
  }

  // With close-on-settle the server is reached through a small stdio proxy: an
  // extension cannot call MCP tools itself, and nothing else closes the Chrome
  // tab of a finished run. The proxy injects the `browser_tabs close` sequence.
  // A pinned `chromeUserDataDir` also needs the proxy: it starts that Chrome
  // before the MCP server connects to the extension.
  if ((browser.closeOnSettle && browser.controlDir) || browser.chromeUserDataDir) {
    return {
      name: browser.serverName,
      config: {
        command: process.execPath,
        args: [MCP_PROXY_PATH],
        env: {
          ...tokenEnv,
          ...chromeEnv,
          PI_BROWSER_MCP_TARGET: JSON.stringify({ command: browser.command, args }),
          ...(browser.closeOnSettle && browser.controlDir
            ? { PI_BROWSER_CONTROL_FILE: `${browser.controlDir}/close.request` }
            : {}),
        },
        exposure: "direct",
        description:
          "Playwright MCP attached to the user's real Chrome profile through the Playwright extension; the proxy closes the tabs it opened when the turn settles.",
        timeout: browser.timeoutSeconds,
      },
    };
  }

  return {
    name: browser.serverName,
    config: {
      command: browser.command,
      args,
      env: tokenEnv,
      exposure: "direct",
      description: "Playwright MCP attached to the user's real Chrome profile through the Playwright extension.",
      timeout: browser.timeoutSeconds,
    },
  };
}
