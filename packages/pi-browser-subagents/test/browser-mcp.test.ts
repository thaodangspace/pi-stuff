import assert from "node:assert/strict";
import test from "node:test";

import { buildPlaywrightServer } from "../src/browser-mcp.ts";
import type { BrowserConfig } from "../src/config.ts";

function browser(overrides: Partial<BrowserConfig> = {}): BrowserConfig {
  return {
    serverName: "browser",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    token: "secret-token",
    error: null,
    profileDirName: "Profile 1",
    sessionName: "pi-hc-reddit-abcd1234",
    sessionColor: "orange",
    background: true,
    resumeSession: false,
    allowedOrigins: ["https://*.reddit.com"],
    blockedOrigins: ["https://example.com"],
    outputDir: "/tmp/run/browser",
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
