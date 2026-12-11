import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { requestTabClose } from "../src/close-tabs.ts";

async function scratch(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "pi-browser-close-"));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("waits for the proxy answer and reports success", async () => {
  const dir = await scratch();
  const controlFile = path.join(dir, "close.request");
  const doneFile = `${controlFile}.done`;

  const responder = (async () => {
    while (true) {
      await sleep(30);
      let raw: string;
      try {
        raw = await readFile(controlFile, "utf8");
      } catch {
        continue;
      }
      const request = JSON.parse(raw);
      await writeFile(doneFile, `${JSON.stringify({ requestId: request.requestId, ok: true, detail: "No open tabs." })}\n`);
      return;
    }
  })();

  try {
    const result = await requestTabClose({ controlFile, timeoutMs: 2_000, pollMs: 25 });
    await responder;
    assert.deepEqual(result, { ok: true, detail: "No open tabs." });
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a proxy failure is reported without throwing", async () => {
  const dir = await scratch();
  const controlFile = path.join(dir, "close.request");

  const responder = (async () => {
    while (true) {
      await sleep(30);
      let raw: string;
      try {
        raw = await readFile(controlFile, "utf8");
      } catch {
        continue;
      }
      const request = JSON.parse(raw);
      await writeFile(
        `${controlFile}.done`,
        `${JSON.stringify({ requestId: request.requestId, ok: false, detail: "timed out closing tabs" })}\n`,
      );
      return;
    }
  })();

  try {
    const result = await requestTabClose({ controlFile, timeoutMs: 2_000, pollMs: 25 });
    await responder;
    assert.equal(result.ok, false);
    assert.match(result.detail, /timed out closing tabs/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a stale answer from an earlier request is ignored", async () => {
  const dir = await scratch();
  const controlFile = path.join(dir, "close.request");
  try {
    await writeFile(`${controlFile}.done`, `${JSON.stringify({ requestId: "old", ok: true, detail: "old" })}\n`);
    const result = await requestTabClose({ controlFile, timeoutMs: 200, pollMs: 25 });
    assert.equal(result.ok, false);
    assert.match(result.detail, /timed out/);
    const left = await readdir(dir);
    assert.deepEqual(left, [], "the request and the stale answer are cleaned up");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("no proxy answers -> bounded timeout, no leftover request", async () => {
  const dir = await scratch();
  const controlFile = path.join(dir, "close.request");
  try {
    const started = Date.now();
    const result = await requestTabClose({ controlFile, timeoutMs: 150, pollMs: 25 });
    assert.equal(result.ok, false);
    assert.ok(Date.now() - started < 3_000);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unwritable control path is reported, not thrown", async () => {
  const dir = await scratch();
  try {
    const notADirectory = path.join(dir, "file");
    await writeFile(notADirectory, "");
    const result = await requestTabClose({
      controlFile: path.join(notADirectory, "close.request"), timeoutMs: 100, pollMs: 25,
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /cannot write the close request/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
