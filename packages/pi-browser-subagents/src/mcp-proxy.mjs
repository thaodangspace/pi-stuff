#!/usr/bin/env node
/**
 * Playwright MCP stdio proxy.
 *
 * pi-owns the MCP connection, so an extension cannot call `browser_tabs` on its
 * own. This proxy sits between pi and `@playwright/mcp`, forwards every frame
 * untouched, and injects one short request sequence when the extension asks for
 * it through a control file:
 *
 *   tools/call browser_tabs {action: "close", index: 0}   (repeat until none)
 *
 * `browser_tabs close` is the only thing that closes a real Chrome tab in
 * extension mode. Two traps in @playwright/mcp 0.0.86 shape that call:
 *
 *  - `close` without an index only works while the client still has a current
 *    tab; after the last close it answers `Error: Tab undefined not found`.
 *    Naming `index: 0` keeps working while the tab list shrinks.
 *  - `browser_tabs list` creates an about:blank tab when the client has none,
 *    and `browser_close` detaches the relay, after which the extension leaves
 *    the abandoned tab group behind with a fresh blank tab in it. Neither
 *    belongs in a cleanup path, so the proxy never calls them.
 *
 * The same close sequence also runs on the way out. `hc kill` (and a closed
 * terminal) sends SIGHUP to every process in the terminal's group at once, so
 * pi never gets to finish `session_shutdown` before this process is told to
 * die. The MCP server is therefore spawned in its own process group (a hangup
 * cannot take it down) and this process closes the tabs before terminating it.
 * Otherwise every killed run leaves its Playwright tab — usually the blank one
 * it opened at startup — behind in Chrome.
 *
 * Env:
 *   PI_BROWSER_MCP_TARGET    JSON {command, args} of the real server (required)
 *   PI_BROWSER_CONTROL_FILE  absolute path of the close request file
 *   PI_BROWSER_CLOSE_TIMEOUT_MS  per injected call timeout (default 8000)
 *   PI_BROWSER_SHUTDOWN_CLOSE_TIMEOUT_MS  budget for the close-on-exit run (default 2500)
 *
 * No dependencies, plain ESM: pi spawns it with the same node that runs pi.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

const CONTROL_POLL_MS = 250;
const MAX_TAB_CLOSES = 12;
const SHUTDOWN_KILL_GRACE_MS = 2000;

const target = readTarget();
const controlFile = process.env.PI_BROWSER_CONTROL_FILE || "";
const callTimeoutMs = Number(process.env.PI_BROWSER_CLOSE_TIMEOUT_MS || 8000);
const shutdownCloseTimeoutMs = Number(process.env.PI_BROWSER_SHUTDOWN_CLOSE_TIMEOUT_MS || 2500);
const chromeUserDataDir = (process.env.PI_BROWSER_CHROME_USER_DATA_DIR || "").trim();
const chromeProfileDir = (process.env.PI_BROWSER_CHROME_PROFILE_DIR || "").trim();
const chromeBinary = (process.env.PI_BROWSER_CHROME_BINARY || "").trim();
const chromeLaunchTimeoutMs = Number(process.env.PI_BROWSER_CHROME_LAUNCH_TIMEOUT_MS || 20000);
const parentPid = process.ppid;

if (!target) {
  process.stderr.write("pi-browser proxy: PI_BROWSER_MCP_TARGET is missing or invalid\n");
  process.exit(2);
}

// `detached` puts the server in its own process group on POSIX: a terminal
// hangup (SIGHUP, sent to the pty's foreground group) must not kill it before
// the tab close below can run. The pipes still end when this process dies, and
// Playwright MCP exits on stdin close, so nothing is left behind.
let child = null;
let ready = false;
let busy = false;
let stopping = false;
let injected = 0;
let activeClose = null;
const pendingInjected = new Map();
/** Stdin frames that arrived while Chrome was still starting. */
const bufferedInput = [];

process.stdin.on("data", (chunk) => {
  if (child && !child.stdin.destroyed) child.stdin.write(chunk);
  else bufferedInput.push(chunk);
});
// pi going away closes our stdin; a SIGKILLed pi leaves nothing but this.
process.stdin.on("end", () => {
  void shutdown(0);
});
process.stdin.on("error", () => {});

function startServer() {
  child = spawn(target.command, target.args, {
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  child.on("error", (error) => {
    process.stderr.write(`pi-browser proxy: cannot start ${target.command}: ${error.message}\n`);
    process.exit(2);
  });
  child.on("exit", (code, signal) => {
    void shutdown(signal ? 0 : code ?? 0, { closeTabs: false });
  });

  readline.createInterface({ input: child.stdout }).on("line", onServerLine);

  for (const chunk of bufferedInput.splice(0)) {
    if (!child.stdin.destroyed) child.stdin.write(chunk);
  }
}

// Frames from the server: route injected responses to us, forward the rest.
function onServerLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.stdout.write(`${line}\n`);
    return;
  }
  if (typeof message.id === "string" && message.id.startsWith("pi-browser-")) {
    const entry = pendingInjected.get(message.id);
    if (entry) {
      pendingInjected.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(message);
    }
    return;
  }
  ready = true;
  process.stdout.write(`${line}\n`);
}

function readTarget() {
  const raw = process.env.PI_BROWSER_MCP_TARGET;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.command !== "string" || !Array.isArray(parsed.args)) return null;
    return { command: parsed.command, args: parsed.args.map(String) };
  } catch {
    return null;
  }
}

function writeFrame(message) {
  if (!child || child.stdin.destroyed) throw new Error("the MCP server is not accepting requests");
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function callTool(name, args) {
  const id = `pi-browser-close-${++injected}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingInjected.delete(id);
      resolve({ timedOut: true });
    }, callTimeoutMs);
    pendingInjected.set(id, { resolve, timer });
    try {
      writeFrame({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    } catch (error) {
      clearTimeout(timer);
      pendingInjected.delete(id);
      resolve({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}

/** First human-readable line of a tool result (Playwright prefixes "### Result"). */
function firstLine(text) {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("```")) continue;
    return line.slice(0, 120);
  }
  return "";
}

function textOf(response) {
  const content = response?.result?.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * Close every tab this client controls.
 *
 * `index: 0` is always the surviving tab, so the loop needs no `list` call (which
 * would create a blank tab). "No open tabs." and `Tab 0 not found` both mean the
 * run has nothing left; any other tool error is reported instead of being
 * swallowed as success — that swallowing is what used to leave one blank tab in
 * Chrome for every run.
 */
async function closeTabs() {
  const steps = [];
  for (let i = 0; i < MAX_TAB_CLOSES; i += 1) {
    const response = await callTool("browser_tabs", { action: "close", index: 0 });
    if (response?.timedOut) return { ok: false, detail: "timed out closing tabs", steps };
    if (response?.error) return { ok: false, detail: response.error, steps };
    const text = textOf(response);
    if (response?.result?.isError) {
      if (/tab 0 not found|no open tabs/i.test(text)) {
        return { ok: true, detail: steps.at(-1) ?? "no open tabs", steps };
      }
      return { ok: false, detail: firstLine(text) || "the tab close failed", steps };
    }
    if (/no open tabs/i.test(text)) {
      return { ok: true, detail: firstLine(text) || steps.at(-1) || "no open tabs", steps };
    }
    steps.push(firstLine(text));
  }
  return { ok: false, detail: `stopped after ${MAX_TAB_CLOSES} closes`, steps };
}

function writeDone(payload) {
  if (!controlFile) return;
  const doneFile = `${controlFile}.done`;
  const tempFile = `${doneFile}.tmp`;
  try {
    fs.writeFileSync(tempFile, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    fs.renameSync(tempFile, doneFile);
  } catch (error) {
    process.stderr.write(`pi-browser proxy: cannot write ${doneFile}: ${error?.message ?? error}\n`);
  }
}

async function handleRequest() {
  if (!controlFile || busy || stopping) return;
  let requested;
  try {
    requested = JSON.parse(fs.readFileSync(controlFile, "utf8"));
  } catch {
    return;
  }
  if (!ready) return;
  busy = true;
  const startedAt = Date.now();
  try {
    fs.unlinkSync(controlFile);
  } catch {}
  const result = await runClose();
  writeDone({ ...result, requestId: requested?.requestId ?? null, ms: Date.now() - startedAt });
  busy = false;
}

/** One close at a time: a shutdown can arrive while a settle close is running. */
function runClose() {
  if (!activeClose) {
    activeClose = closeTabs().finally(() => {
      activeClose = null;
    });
  }
  return activeClose;
}

/** Settle a promise, or `fallback` once the budget is spent. Never rejects. */
function withBudget(promise, budgetMs, fallback) {
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), budgetMs);
    timer.unref?.();
  });
  return Promise.race([promise, budget]).finally(() => clearTimeout(timer));
}

/** The requestId a pending close request is waiting for, if any. */
function pendingRequestId() {
  if (!controlFile) return null;
  try {
    return JSON.parse(fs.readFileSync(controlFile, "utf8"))?.requestId ?? null;
  } catch {
    return null;
  }
}

const controlTimer = controlFile ? setInterval(() => void handleRequest(), CONTROL_POLL_MS) : null;
controlTimer?.unref?.();

// A hard-killed pi reparents this process; nothing else would stop the MCP
// server it left behind.
const watchdog = setInterval(() => {
  if (process.ppid !== parentPid) {
    void shutdown(0);
    return;
  }
  try {
    process.kill(parentPid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") void shutdown(0);
  }
}, 5000);
watchdog.unref?.();

/** SIGTERM the server's process group, then SIGKILL whatever is left. */
function stopChild() {
  const pid = child?.pid;
  const signal = (name) => {
    if (pid === undefined) return;
    try {
      // `detached` gave the server its own group (`npx` plus the real binary).
      if (process.platform === "win32") child.kill(name);
      else process.kill(-pid, name);
    } catch {}
  };
  try {
    if (child && !child.stdin.destroyed) child.stdin.end();
  } catch {}
  signal("SIGTERM");
  const force = setTimeout(() => signal("SIGKILL"), SHUTDOWN_KILL_GRACE_MS);
  force.unref?.();
}

/**
 * Leave without leaving Chrome behind. The tabs this run opened (including the
 * blank one Playwright starts with) belong to this process, so the close runs
 * here whenever the exit did not come from `session_shutdown` — a terminal
 * hangup reaches this process at the same moment as pi, before pi can ask.
 */
async function shutdown(code, options = {}) {
  if (stopping) return;
  stopping = true;
  if (controlTimer) clearInterval(controlTimer);
  clearInterval(watchdog);

  const closeOnExit = options.closeTabs !== false && ready;
  if (closeOnExit) {
    const startedAt = Date.now();
    const result = await withBudget(
      runClose().catch(() => ({ ok: false, detail: "the close failed" })),
      shutdownCloseTimeoutMs,
      { ok: false, detail: "timed out closing tabs on exit" },
    );
    writeDone({ ...result, requestId: pendingRequestId(), ms: Date.now() - startedAt, reason: "shutdown" });
    if (!result.ok) process.stderr.write(`pi-browser proxy: closing tabs on exit: ${result.detail}\n`);
  }

  stopChild();
  // Let buffered stdout flush before exiting.
  setTimeout(() => process.exit(code), 50);
}

/** Run a command quietly and resolve with its exit code, or null on error. */
function runQuietly(command, args) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(command, args, { stdio: "ignore" });
    } catch {
      resolve(null);
      return;
    }
    proc.on("error", () => resolve(null));
    proc.on("exit", (code) => resolve(code ?? null));
  });
}

/** True when a Chrome process already uses the agent's user-data-dir. */
async function chromeIsRunning() {
  const code = await runQuietly("pgrep", ["-f", `user-data-dir=${chromeUserDataDir}`]);
  return code === 0;
}

async function launchChrome() {
  const args = [`--user-data-dir=${chromeUserDataDir}`, "--no-first-run", "--no-default-browser-check"];
  if (chromeProfileDir) args.push(`--profile-directory=${chromeProfileDir}`);
  if (process.platform === "darwin") {
    await runQuietly("open", ["-na", chromeBinary || "Google Chrome", "--args", ...args]);
    return;
  }
  const command = chromeBinary || (process.platform === "win32" ? "chrome" : "google-chrome");
  const proc = spawn(command, args, { stdio: "ignore", detached: true });
  proc.on("error", (error) => {
    process.stderr.write(`pi-browser proxy: cannot start ${command}: ${error.message}\n`);
  });
  proc.unref();
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Start the pinned Chrome before the MCP server connects. In extension mode the
 * client attaches to a browser that is already running, and a dedicated profile
 * is not running until someone opens it.
 */
async function ensureChrome() {
  if (!chromeUserDataDir) return;
  if (await chromeIsRunning()) return;
  process.stderr.write(`pi-browser proxy: starting Chrome for ${chromeUserDataDir}\n`);
  await launchChrome();
  const deadline = Date.now() + chromeLaunchTimeoutMs;
  while (Date.now() < deadline) {
    await delay(250);
    if (await chromeIsRunning()) {
      // The extension service worker needs a moment to attach after startup.
      await delay(1500);
      return;
    }
  }
  process.stderr.write(
    `pi-browser proxy: Chrome did not start within ${chromeLaunchTimeoutMs} ms; connecting anyway\n`,
  );
}

async function main() {
  await ensureChrome().catch((error) => {
    process.stderr.write(`pi-browser proxy: cannot prepare Chrome: ${error?.message ?? error}\n`);
  });
  startServer();
}

void main();

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => void shutdown(0));
}
process.on("uncaughtException", (error) => {
  process.stderr.write(`pi-browser proxy: ${error?.stack ?? error}\n`);
  void shutdown(1, { closeTabs: false });
});
