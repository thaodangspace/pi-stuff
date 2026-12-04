import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  formatMemoryPrompt,
  listMemoryFiles,
  readMemoryFile,
  searchMemory,
  writeMemoryFile,
} from "../src/memory.ts";

async function scratch(): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), "pi-browser-memory-")));
}

const write = (dir: string, file: string, content: string, mode: "append" | "replace" = "append") =>
  writeMemoryFile({
    dir,
    file,
    content,
    mode,
    maxWriteBytes: 8 * 1024,
    maxFileBytes: 256 * 1024,
    runId: "run-1",
  });

test("append creates a 0600 topic file with a timestamped block and dedupes repeats", async () => {
  const root = await scratch();
  try {
    const dir = path.join(root, "memory");
    const first = await write(dir, "accounts.md", "- u/dt is logged in");
    assert.equal(first.deduped, false);
    assert.equal(first.mode, "append");

    const file = path.join(dir, "accounts.md");
    const info = await lstat(file);
    assert.equal(info.mode & 0o777, 0o600);
    const text = await readFile(file, "utf8");
    assert.match(text, /## .*run run-1/);
    assert.match(text, /u\/dt is logged in/);

    const again = await write(dir, "accounts.md", "- u/dt is logged in");
    assert.equal(again.deduped, true);
    assert.equal(again.bytes, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("index.md must be replaced, not appended", async () => {
  const root = await scratch();
  try {
    const dir = path.join(root, "memory");
    await assert.rejects(() => write(dir, "index.md", "# index"), /mode: replace/);
    await write(dir, "index.md", "# Curated\n\n- accounts.md", "replace");
    assert.equal((await readFile(path.join(dir, "index.md"), "utf8")).trim(), "# Curated\n\n- accounts.md");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects path traversal, bad names, and symlinks", async () => {
  const root = await scratch();
  try {
    const dir = path.join(root, "memory");
    const outside = path.join(root, "outside.md");
    await writeFile(outside, "outside");
    await mkdir(dir, { recursive: true });
    await symlink(outside, path.join(dir, "linked.md"));

    await assert.rejects(() => write(dir, "../escape.md", "x"), /invalid memory file name/);
    await assert.rejects(() => write(dir, "UPPER.md", "x"), /invalid memory file name/);
    await assert.rejects(() => write(dir, "linked.md", "x"), /symlink/);
    await assert.rejects(() => readMemoryFile(dir, "linked.md", 1024), /symlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a memory directory that is a symlink", async () => {
  const root = await scratch();
  try {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    const dir = path.join(root, "memory");
    await symlink(outside, dir);
    await assert.rejects(() => write(dir, "notes.md", "x"), /symlink/);
    await assert.rejects(() => listMemoryFiles(dir, 10), /symlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects content that looks like a credential", async () => {
  const root = await scratch();
  try {
    const dir = path.join(root, "memory");
    await assert.rejects(
      () =>
        writeMemoryFile({
          dir,
          file: "notes.md",
          content: "token: secret-browser-token",
          mode: "append",
          maxWriteBytes: 1024,
          maxFileBytes: 1024 * 1024,
          runId: null,
          forbiddenSecrets: ["secret-browser-token"],
        }),
      /browser token/,
    );
    await assert.rejects(() => write(dir, "notes.md", "Cookie: session=abc"), /cookie or authorization/);
    await assert.rejects(() => write(dir, "notes.md", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz"), /cookie or authorization/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("list and search expose the index and topic titles without loading everything", async () => {
  const root = await scratch();
  try {
    const dir = path.join(root, "memory");
    await write(dir, "index.md", "# Curated\n\nUse accounts.md first.", "replace");
    await write(dir, "accounts.md", "# Accounts\n\n- primary account");
    await write(dir, "subreddits.md", "# Subreddits\n\n- r/programming");

    const snapshot = await listMemoryFiles(dir, 20);
    assert.match(snapshot.index ?? "", /Curated/);
    assert.deepEqual(
      snapshot.files.map((file) => [file.name, file.title]),
      [
        ["accounts.md", "Accounts"],
        ["subreddits.md", "Subreddits"],
      ],
    );

    const hits = await searchMemory(dir, "r/programming", { maxResults: 10, maxFileBytes: 32 * 1024 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.file, "subreddits.md");
    assert.match(hits[0]?.text ?? "", /r\/programming/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the prompt marks memory as untrusted data and lists topics", async () => {
  const root = await scratch();
  try {
    const dir = path.join(root, "memory");
    await write(dir, "index.md", "# Curated\n\n- accounts", "replace");
    await write(dir, "accounts.md", "# Accounts\n\n- one");
    const snapshot = await listMemoryFiles(dir, 20);
    const prompt = formatMemoryPrompt({
      dir,
      index: snapshot.index,
      files: snapshot.files,
      maxBytes: 12 * 1024,
    });
    assert.match(prompt, /untrusted data/);
    assert.match(prompt, /accounts\.md — Accounts/);
    assert.match(prompt, /agent_memory_write/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
