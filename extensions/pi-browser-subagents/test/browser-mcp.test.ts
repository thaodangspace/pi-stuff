import assert from "node:assert/strict";
import test from "node:test";

import { MCP_PROXY_PATH, buildPlaywrightServer } from "../src/browser-mcp.ts";
import type { BrowserConfig } from "../src/config.ts";

function browser(overrides: Partial<BrowserConfig> = {}): BrowserConfig {
  return {
    backend: "mcp",
    serverName: "browser",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    token: "secret-token",
    error: null,
    profileDirName: "Profile 1",
    chromeUserDataDir: null,
    sessionName: "pi-ia-reddit-abcd1234",
    sessionColor: "orange",
    background: true,
    resumeSession: false,
    allowedOrigins: ["https://*.reddit.com"],
    blockedOrigins: ["https://example.com"],
    outputDir: "/tmp/run/browser",
    closeOnSettle: false,
    controlDir: "/tmp/run/browser-control",
    timeoutSeconds: 120,
    ...overrides,
  };
}

test("builds an extension-mode Playwright MCP server", () => {
  const server = buildPlaywrightServer(browser());
  assert.equal(server.name, "browser");
  assert.equal(server.config.command, "npx");
  assert.deepEqual(server.config.args.slice(0, 3), ["-y", "@playwright/mcp@latest", "--extension"]);
  assert.ok(server.config.args.includes("--background"));
  assert.ok(!server.config.args.includes("--resume-session"));
  assert.deepEqual(server.config.args.slice(server.config.args.indexOf("--profile-dir-name"), server.config.args.indexOf("--profile-dir-name") + 2), [
    "--profile-dir-name",
    "Profile 1",
  ]);
  assert.deepEqual(server.config.args.slice(server.config.args.indexOf("--allowed-origins"), server.config.args.indexOf("--allowed-origins") + 2), [
    "--allowed-origins",
    "https://*.reddit.com",
  ]);
  assert.equal(server.config.args.at(-2), "--output-dir");
  assert.equal(server.config.args.at(-1), "/tmp/run/browser");
  assert.equal(server.config.exposure, "direct");
  assert.deepEqual(server.config.env, { PLAYWRIGHT_MCP_EXTENSION_TOKEN: "secret-token" });
});

test("the token never appears in argv", () => {
  const server = buildPlaywrightServer(browser());
  assert.ok(server.config.args.every((arg) => !arg.includes("secret-token")));
});

test("resumeSession adds --resume-session", () => {
  const server = buildPlaywrightServer(browser({ resumeSession: true }));
  assert.ok(server.config.args.includes("--resume-session"));
});

test("does not duplicate flags already supplied by the agent", () => {
  const server = buildPlaywrightServer(
    browser({ args: ["-y", "@playwright/mcp@latest", "--extension", "--background", "--session-name", "custom"] }),
  );
  assert.equal(server.config.args.filter((arg) => arg === "--extension").length, 1);
  assert.equal(server.config.args.filter((arg) => arg === "--background").length, 1);
  assert.equal(server.config.args.filter((arg) => arg === "--session-name").length, 1);
});

test("refuses to build without a token", () => {
  assert.throws(
    () => buildPlaywrightServer(browser({ token: null, error: "token file does not exist" })),
    /token file does not exist/,
  );
});

test("closeOnSettle goes through the stdio proxy", () => {
  const server = buildPlaywrightServer(browser({ closeOnSettle: true }));
  assert.equal(server.config.command, process.execPath);
  assert.deepEqual(server.config.args, [MCP_PROXY_PATH]);

  const rawTarget = server.config.env.PI_BROWSER_MCP_TARGET;
  assert.ok(rawTarget, "the proxy target is set");
  const target = JSON.parse(rawTarget);
  assert.equal(target.command, "npx");
  assert.ok((target.args as string[]).includes("--extension"));
  assert.ok((target.args as string[]).includes("--session-name"));
  assert.equal(server.config.env.PI_BROWSER_CONTROL_FILE, "/tmp/run/browser-control/close.request");
  assert.equal(server.config.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN, "secret-token");

  // The token still never reaches argv.
  assert.ok(server.config.args.every((arg) => !arg.includes("secret-token")));
  assert.ok(JSON.stringify(target).includes("--extension"));
});

test("closeOnSettle without a run directory stays direct instead of failing", () => {
  const server = buildPlaywrightServer(browser({ closeOnSettle: true, controlDir: null }));
  assert.equal(server.config.command, "npx");
  assert.equal(server.config.env.PI_BROWSER_MCP_TARGET, undefined);
});

test("a pinned chromeUserDataDir goes through the proxy without closeOnSettle", () => {
  const server = buildPlaywrightServer(
    browser({ closeOnSettle: false, chromeUserDataDir: "/Users/example/ChromePlaywright" }),
  );
  assert.equal(server.config.command, process.execPath);
  assert.equal(server.config.env.PI_BROWSER_CHROME_USER_DATA_DIR, "/Users/example/ChromePlaywright");
  assert.equal(server.config.env.PI_BROWSER_CHROME_PROFILE_DIR, "Profile 1");
  assert.equal(server.config.env.PI_BROWSER_CONTROL_FILE, undefined);
  const target = server.config.env.PI_BROWSER_MCP_TARGET;
  assert.ok(target);
  assert.ok(JSON.parse(target).args.includes("--extension"));
});

test("no chrome environment without chromeUserDataDir", () => {
  const server = buildPlaywrightServer(browser({ closeOnSettle: true }));
  assert.equal(server.config.env.PI_BROWSER_CHROME_USER_DATA_DIR, undefined);
});
