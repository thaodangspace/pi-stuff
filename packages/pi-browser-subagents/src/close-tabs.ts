/**
 * Extension side of the browser proxy: ask it to close this run's tabs.
 *
 * The proxy (src/mcp-proxy.mjs) owns the real MCP connection and is the only
 * place that can call `browser_tabs`. The two sides talk through files in the
 * run directory, so no socket, port, or extra credential is involved.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_CLOSE_TIMEOUT_MS = 8_000;
export const DEFAULT_CLOSE_POLL_MS = 120;

export interface CloseTabsOptions {
  /** Absolute path of the close request file. */
  controlFile: string;
  timeoutMs?: number;
  pollMs?: number;
}

export interface CloseTabsResult {
  ok: boolean;
  detail: string;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Write a close request and wait for the proxy's answer. Never throws: a
 * missing proxy, a dead MCP server, or a slow close all come back as `ok:false`
 * with a one-line reason, so a settle path cannot hang or fail a run.
 */
export async function requestTabClose(options: CloseTabsOptions): Promise<CloseTabsResult> {
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);
  const pollMs = Math.max(20, options.pollMs ?? DEFAULT_CLOSE_POLL_MS);
  const doneFile = `${options.controlFile}.done`;
  const requestId = `close-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    await mkdir(path.dirname(options.controlFile), { recursive: true, mode: 0o700 });
    await rm(doneFile, { force: true });
    await writeFile(
      options.controlFile,
      `${JSON.stringify({ requestId, at: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    return { ok: false, detail: `cannot write the close request: ${message(error)}` };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let raw: string | null = null;
    try {
      raw = await readFile(doneFile, "utf8");
    } catch {
      raw = null;
    }
    if (raw) {
      try {
        const answer = JSON.parse(raw);
        if (answer?.requestId === requestId) {
          await rm(doneFile, { force: true }).catch(() => {});
          await rm(options.controlFile, { force: true }).catch(() => {});
          return { ok: answer.ok === true, detail: String(answer.detail ?? "") };
        }
      } catch {
        // A partially written answer: try again on the next poll.
      }
    }
    await delay(pollMs);
  }

  await rm(options.controlFile, { force: true }).catch(() => {});
  return { ok: false, detail: "timed out waiting for the browser proxy" };
}
