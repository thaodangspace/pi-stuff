import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";

const PROXY = new URL("../src/mcp-proxy.mjs", import.meta.url).pathname;

/** A minimal MCP server: answers initialize, records and answers tools/call. */
const FAKE_SERVER = `
import fs from "node:fs";
import readline from "node:readline";

const callsFile = process.env.FAKE_CALLS;
let tabCloses = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  let result;
  if (message.method === "initialize") {
    result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "0.0.0" } };
  } else if (message.method === "tools/call") {
    const name = message.params?.name;
    fs.appendFileSync(callsFile, JSON.stringify({ name, args: message.params?.arguments }) + "\\n");
    let text = "ok";
    if (name === "browser_tabs") {
      tabCloses += 1;
      text = tabCloses >= 3 ? "No open tabs." : "Closed tab " + tabCloses;
    }
    result = { content: [{ type: "text", text }] };
  } else {
    result = {};
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
`;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("proxy forwards frames and closes tabs on request", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-browser-proxy-"));
  const serverFile = path.join(dir, "fake-server.mjs");
  const callsFile = path.join(dir, "calls.jsonl");
  const controlFile = path.join(dir, "close.request");
  await writeFile(serverFile, FAKE_SERVER);

  const proxy = spawn(process.execPath, [PROXY], {
    env: {
      ...process.env,
      FAKE_CALLS: callsFile,
      PI_BROWSER_MCP_TARGET: JSON.stringify({ command: process.execPath, args: [serverFile] }),
      PI_BROWSER_CONTROL_FILE: controlFile,
      PI_BROWSER_CLOSE_TIMEOUT_MS: "4000",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const forwarded: string[] = [];
  readline.createInterface({ input: proxy.stdout }).on("line", (line) => forwarded.push(line));

  try {
    // A normal client frame must pass through untouched.
    proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    for (let i = 0; i < 50 && forwarded.length === 0; i += 1) await sleep(50);
    assert.equal(forwarded.length, 1);
    assert.equal(JSON.parse(forwarded[0] as string).id, 1);

    await writeFile(controlFile, `${JSON.stringify({ requestId: "r1" })}\n`);
    const doneFile = `${controlFile}.done`;
    let answer = null;
    for (let i = 0; i < 100 && !answer; i += 1) {
      await sleep(50);
      try {
        answer = JSON.parse(await readFile(doneFile, "utf8"));
      } catch {
        answer = null;
      }
    }

    assert.ok(answer, "the proxy writes an answer");
    assert.equal(answer.requestId, "r1");
    assert.equal(answer.ok, true);
    assert.equal(answer.detail, "No open tabs.");

    const calls = (await readFile(callsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      calls.map((call) => call.name),
      ["browser_tabs", "browser_tabs", "browser_tabs"],
      "only browser_tabs closes: no browser_close (it orphans the group) and no list (it opens a tab)",
    );
    assert.deepEqual(calls[0].args, { action: "close", index: 0 });

    // Injected ids never leak into the client stream.
    assert.ok(forwarded.every((line) => !line.includes("pi-browser-close-")));
  } finally {
    proxy.kill("SIGTERM");
    await sleep(150);
    await rm(dir, { recursive: true, force: true });
  }
});

test("proxy exits when its parent goes away", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-browser-proxy-"));
  const serverFile = path.join(dir, "fake-server.mjs");
  await writeFile(serverFile, FAKE_SERVER);

  // Spawn through a shell-less intermediate so the proxy's parent is this test's
  // child, which we then kill.
  const wrapper = `
    const { spawn } = await import("node:child_process");
    const proxy = spawn(process.execPath, [${JSON.stringify(PROXY)}], {
      env: { ...process.env, FAKE_CALLS: ${JSON.stringify(path.join(dir, "calls.jsonl"))},
        PI_BROWSER_MCP_TARGET: JSON.stringify({ command: process.execPath, args: [${JSON.stringify(serverFile)}] }) },
      stdio: "ignore",
    });
    console.log(proxy.pid);
    setInterval(() => {}, 1000);
  `;
  const wrapperFile = path.join(dir, "wrapper.mjs");
  await writeFile(wrapperFile, wrapper);

  const parent = spawn(process.execPath, [wrapperFile], { stdio: ["ignore", "pipe", "inherit"] });
  let proxyPid = 0;
  readline.createInterface({ input: parent.stdout }).on("line", (line) => {
    const parsed = Number(line.trim());
    if (Number.isInteger(parsed) && parsed > 0) proxyPid = parsed;
  });

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  try {
    for (let i = 0; i < 60 && proxyPid === 0; i += 1) await sleep(50);
    assert.ok(proxyPid > 0, "the wrapper reports the proxy pid");
    assert.equal(alive(proxyPid), true);

    parent.kill("SIGKILL");
    let gone = false;
    for (let i = 0; i < 120 && !gone; i += 1) {
      await sleep(100);
      gone = !alive(proxyPid);
    }
    assert.equal(gone, true, "the proxy stops within its watchdog window");
  } finally {
    parent.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});

test("a terminal hangup closes the run's tabs before the proxy exits", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-browser-proxy-"));
  const serverFile = path.join(dir, "fake-server.mjs");
  const callsFile = path.join(dir, "calls.jsonl");
  await writeFile(serverFile, FAKE_SERVER);

  // `detached` gives the proxy its own process group, which is what `hc kill`
  // signals (the whole pty group, pi included) — so the sibling hangup is real.
  const proxy = spawn(process.execPath, [PROXY], {
    env: {
      ...process.env,
      FAKE_CALLS: callsFile,
      PI_BROWSER_MCP_TARGET: JSON.stringify({ command: process.execPath, args: [serverFile] }),
      PI_BROWSER_CLOSE_TIMEOUT_MS: "4000",
      PI_BROWSER_SHUTDOWN_CLOSE_TIMEOUT_MS: "4000",
    },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });

  const forwarded: string[] = [];
  readline.createInterface({ input: proxy.stdout }).on("line", (line) => forwarded.push(line));
  const exited = new Promise<number | null>((resolve) => proxy.on("exit", (code) => resolve(code)));

  try {
    proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    for (let i = 0; i < 50 && forwarded.length === 0; i += 1) await sleep(50);
    assert.equal(forwarded.length, 1, "the server answered before the hangup");

    process.kill(-(proxy.pid as number), "SIGHUP");

    const code = await Promise.race([exited, sleep(6000).then(() => "timeout" as const)]);
    assert.notEqual(code, "timeout", "the proxy exits after a hangup");

    const calls = (await readFile(callsFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      calls.map((call) => call.name),
      ["browser_tabs", "browser_tabs", "browser_tabs"],
      "the hangup still closes the run's tabs",
    );
  } finally {
    try {
      process.kill(-(proxy.pid as number), "SIGKILL");
    } catch {}
    proxy.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});
