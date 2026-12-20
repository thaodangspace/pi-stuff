/**
 * Native Playwright connection transport used by the production native runtime.
 *
 * Playwright Core runs on the Mac and attaches to the VM Chrome through the
 * public `ConnectOverCDPTransport` API. One authenticated SSH session per
 * connection carries newline-delimited CDP JSON to an ephemeral remote Node
 * bridge that opens the loopback-only Chrome WebSocket endpoint. There is no
 * local TCP listener, no general port forwarder, no Chrome launch and no
 * disposable-context fallback: failures close the tunnel and report a typed
 * error without endpoints, secrets, page content or raw protocol data.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";

import {
  chromium,
  type Browser,
  type ConnectOverCDPTransport,
} from "playwright-core";

export const PLAYWRIGHT_CORE_PIN = "1.66.0-alpha-2026-11-18" as const;

export const SSH_TUNNEL_DEFAULTS = Object.freeze({
  sshCommand: "ssh",
  remoteNodePath: "node",
  connectTimeoutMs: 5_000,
  readyTimeoutMs: 10_000,
  closeTimeoutMs: 2_000,
  maxFrameBytes: 32 * 1024 * 1024,
});

export const NATIVE_CONNECT_DEFAULTS = Object.freeze({
  connectTimeoutMs: 15_000,
  slowMo: 0,
  detachTimeoutMs: 5_000,
});

const BRIDGE_READY = "\u001eNATIVE_PI_CDP_BRIDGE_READY\u001e";

export type NativeConnectionErrorCode =
  | "invalid_configuration"
  | "connection_unavailable"
  | "handshake_timeout"
  | "tunnel_failed"
  | "tunnel_closed"
  | "frame_too_large"
  | "protocol_error";

export class NativeConnectionError extends Error {
  readonly code: NativeConnectionErrorCode;

  constructor(code: NativeConnectionErrorCode, message: string) {
    super(message);
    this.name = "NativeConnectionError";
    this.code = code;
  }
}

export function connectionErrorCode(error: unknown): NativeConnectionErrorCode {
  return error instanceof NativeConnectionError ? error.code : "connection_unavailable";
}

export interface SshTunnelConfig {
  /** OpenSSH destination alias or user@host with key-based authentication. */
  target: string;
  /** Chrome remote debugging port bound to VM loopback only. */
  remoteDebugPort: number;
  /** OpenSSH executable (default `ssh`). */
  sshCommand?: string;
  /** Node executable inside the VM (default `node`). */
  remoteNodePath?: string;
  /** SSH connect timeout (default 5000 ms). */
  connectTimeoutMs?: number;
  /** Time allowed for loopback discovery + WebSocket open (default 10000 ms). */
  readyTimeoutMs?: number;
  /** Grace period before the owned SSH child is terminated during close (default 2000 ms). */
  closeTimeoutMs?: number;
  /** Maximum single CDP JSON line in either direction (default 32 MiB). */
  maxFrameBytes?: number;
}

export interface NormalizedSshTunnelConfig {
  target: string;
  remoteDebugPort: number;
  sshCommand: string;
  remoteNodePath: string;
  connectTimeoutMs: number;
  readyTimeoutMs: number;
  closeTimeoutMs: number;
  maxFrameBytes: number;
}

export interface SshTunnelTransport extends ConnectOverCDPTransport {
  readonly opaqueSessionId: string;
  readonly state: "connecting" | "active" | "closed";
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;
  open(): void;
  send(message: object): void;
  close(): void;
  /** Kill only this session's SSH client; never touches Chrome. */
  terminate(): void;
  /** Resolve when the owned SSH child has exited, or false on timeout. */
  waitClosed(timeoutMs?: number): Promise<boolean>;
}

export interface NativeConnectOptions {
  tunnel: SshTunnelConfig;
  /** Timeout for the CDP connection handshake (default 15000 ms). */
  connectTimeoutMs?: number;
  /** Optional Playwright slowMo; default 0. */
  slowMo?: number;
}

export interface NativeBrowserConnection {
  /** Opaque ID safe for logs; never derived from an endpoint. */
  readonly opaqueSessionId: string;
  readonly browser: Browser;
  readonly transport: SshTunnelTransport;
  readonly state: "active" | "detached";
  /** Close owned tabs first in later phases; this only disconnects from Chrome. */
  detach(options?: { timeoutMs?: number }): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function integerInRange(name: string, value: number | undefined, fallback: number, min: number, max: number): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== "number" || !Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new NativeConnectionError("invalid_configuration", `invalid tunnel ${name}`);
  }
  return resolved;
}

function safeTarget(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255) {
    throw new NativeConnectionError("invalid_configuration", "invalid tunnel target");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(value)) {
    throw new NativeConnectionError("invalid_configuration", "invalid tunnel target");
  }
  return value;
}

function safePathOrCommand(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    throw new NativeConnectionError("invalid_configuration", `invalid tunnel ${field}`);
  }
  if (value.startsWith("-") || !/^[A-Za-z0-9._/-]+$/.test(value)) {
    throw new NativeConnectionError("invalid_configuration", `invalid tunnel ${field}`);
  }
  if (value.split("/").includes("..")) {
    throw new NativeConnectionError("invalid_configuration", `invalid tunnel ${field}`);
  }
  return value;
}

/** Validate and normalize tunnel input fail-closed, without echoing values. */
export function normalizeSshTunnelConfig(config: SshTunnelConfig): NormalizedSshTunnelConfig {
  if (!isRecord(config)) {
    throw new NativeConnectionError("invalid_configuration", "invalid tunnel configuration");
  }
  const target = safeTarget(config.target);
  if (
    typeof config.remoteDebugPort !== "number" ||
    !Number.isInteger(config.remoteDebugPort) ||
    config.remoteDebugPort < 1 ||
    config.remoteDebugPort > 65535
  ) {
    throw new NativeConnectionError("invalid_configuration", "invalid tunnel remoteDebugPort");
  }
  const sshCommand =
    config.sshCommand === undefined ? SSH_TUNNEL_DEFAULTS.sshCommand : safePathOrCommand(config.sshCommand, "sshCommand");
  const remoteNodePath =
    config.remoteNodePath === undefined
      ? SSH_TUNNEL_DEFAULTS.remoteNodePath
      : safePathOrCommand(config.remoteNodePath, "remoteNodePath");
  return {
    target,
    remoteDebugPort: config.remoteDebugPort,
    sshCommand,
    remoteNodePath,
    connectTimeoutMs: integerInRange(
      "connectTimeoutMs",
      config.connectTimeoutMs,
      SSH_TUNNEL_DEFAULTS.connectTimeoutMs,
      1_000,
      60_000,
    ),
    readyTimeoutMs: integerInRange(
      "readyTimeoutMs",
      config.readyTimeoutMs,
      SSH_TUNNEL_DEFAULTS.readyTimeoutMs,
      1_000,
      120_000,
    ),
    closeTimeoutMs: integerInRange(
      "closeTimeoutMs",
      config.closeTimeoutMs,
      SSH_TUNNEL_DEFAULTS.closeTimeoutMs,
      200,
      30_000,
    ),
    maxFrameBytes: integerInRange(
      "maxFrameBytes",
      config.maxFrameBytes,
      SSH_TUNNEL_DEFAULTS.maxFrameBytes,
      1_024,
      128 * 1024 * 1024,
    ),
  };
}

function remoteBridgeScript(remoteDebugPort: number): string {
  return `"use strict";
const http = require("node:http");
const readline = require("node:readline");
const port = ${remoteDebugPort};
const ready = ${JSON.stringify(BRIDGE_READY)};
function fail() {
  process.stderr.write("bridge failed\\n");
  process.exit(2);
}
function connect(wsUrl) {
  if (typeof WebSocket !== "function") fail();
  const ws = new WebSocket(wsUrl);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = [];
  let open = false;
  ws.addEventListener("open", () => {
    open = true;
    process.stdout.write(ready + "\\n");
    for (const line of pending) ws.send(line);
    pending.length = 0;
  });
  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      fail();
      return;
    }
    process.stdout.write(event.data + "\\n");
  });
  ws.addEventListener("error", fail);
  ws.addEventListener("close", () => process.exit(0));
  rl.on("line", (line) => {
    if (!line) return;
    if (!open) {
      pending.push(line);
      return;
    }
    if (ws.readyState !== 1) return;
    ws.send(line);
  });
  rl.on("close", () => {
    try {
      if (ws.readyState <= 1) ws.close();
    } catch {}
    const timer = setTimeout(() => process.exit(0), 150);
    timer.unref();
  });
}
const req = http.get({ host: "127.0.0.1", port, path: "/json/version", timeout: 5000 }, (res) => {
  if (res.statusCode !== 200) {
    res.resume();
    fail();
    return;
  }
  let body = "";
  res.setEncoding("utf8");
  res.on("data", (chunk) => {
    body += chunk;
    if (body.length > 1048576) {
      req.destroy();
      fail();
    }
  });
  res.on("end", () => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      fail();
      return;
    }
    const raw = parsed && parsed.webSocketDebuggerUrl;
    if (typeof raw !== "string") {
      fail();
      return;
    }
    let url;
    try {
      url = new URL(raw);
    } catch {
      fail();
      return;
    }
    const loopback =
      url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1";
    const pathPrefix = "/devtools/browser/";
    const pathOk =
      url.pathname.startsWith(pathPrefix) &&
      url.pathname.length > pathPrefix.length &&
      /^[A-Za-z0-9_-]+$/.test(url.pathname.slice(pathPrefix.length));
    if (
      url.protocol !== "ws:" ||
      !loopback ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      Number(url.port) !== port ||
      !pathOk
    ) {
      fail();
      return;
    }
    connect(url.toString());
  });
});
req.on("timeout", () => req.destroy(new Error("timeout")));
req.on("error", fail);
`;
}

/** Build the OpenSSH argv. No shell is used, and no forwarding options are passed. */
export function buildSshTunnelArgs(config: SshTunnelConfig): string[] {
  const normalized = normalizeSshTunnelConfig(config);
  const script = Buffer.from(remoteBridgeScript(normalized.remoteDebugPort), "utf8").toString("base64");
  const remoteCommand = `${normalized.remoteNodePath} -e "eval(Buffer.from('${script}','base64').toString())"`;
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    `ConnectTimeout=${Math.max(1, Math.ceil(normalized.connectTimeoutMs / 1_000))}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "LogLevel=ERROR",
    normalized.target,
    remoteCommand,
  ];
}

const SSH_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "TMPDIR",
  "LANG",
  "LC_ALL",
] as const;

function sshChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SSH_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.LC_ALL = env.LC_ALL ?? "C";
  return env;
}

class SshTunnelTransportImpl implements SshTunnelTransport {
  readonly opaqueSessionId = randomUUID();
  readonly #config: NormalizedSshTunnelConfig;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #closedPromise: Promise<void>;
  #resolveClosed!: () => void;
  #buffer = "";
  #readySettled = false;
  #readyResolve!: () => void;
  #readyReject!: (error: Error) => void;
  #readyPromise: Promise<void>;
  #exited = false;
  #closedNotified = false;
  #closeReason: NativeConnectionErrorCode = "tunnel_closed";
  #timers: NodeJS.Timeout[] = [];
  #pendingMessages: object[] = [];
  state: "connecting" | "active" | "closed" = "connecting";
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;

  constructor(config: NormalizedSshTunnelConfig) {
    this.#config = config;
    this.#readyPromise = new Promise<void>((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    this.#closedPromise = new Promise<void>((resolve) => {
      this.#resolveClosed = resolve;
    });
    this.#child = spawn(config.sshCommand, buildSshTunnelArgs(config), {
      env: sshChildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    this.#child.stdout.setEncoding("utf8");
    this.#child.stderr.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => this.#onStdout(chunk));
    this.#child.stderr.on("data", () => {
      // Drain stderr and never retain or report it: it may contain endpoints.
    });
    this.#child.stdin.on("error", () => {
      // A closed stdin is reported through the child exit path below.
    });
    this.#child.on("error", () => this.#failBeforeReady("tunnel_failed"));
    this.#child.on("close", () => this.#finalize("tunnel_closed"));
  }

  async start(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    // Keep the internal ready rejection observed even if the timeout wins.
    void this.#readyPromise.catch(() => {});
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new NativeConnectionError("handshake_timeout", "Native tunnel did not become ready in time"));
      }, this.#config.readyTimeoutMs);
      timer.unref();
    });
    try {
      await Promise.race([this.#readyPromise, timeout]);
    } catch (error) {
      this.terminate();
      await this.waitClosed(1_000);
      if (error instanceof NativeConnectionError) throw error;
      throw new NativeConnectionError("tunnel_failed", "Native tunnel could not establish the CDP bridge");
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #failBeforeReady(code: NativeConnectionErrorCode): void {
    if (this.#readySettled) return;
    this.#readySettled = true;
    this.state = "closed";
    this.#readyReject(new NativeConnectionError(code, "Native tunnel could not establish the CDP bridge"));
  }

  #onStdout(chunk: string): void {
    this.#buffer += chunk;
    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    if (Buffer.byteLength(this.#buffer, "utf8") > this.#config.maxFrameBytes) {
      this.#protocolFailure("frame_too_large");
      return;
    }
    for (const line of lines) {
      if (line.length === 0) continue;
      this.#onLine(line);
      if (this.#exited) return;
    }
  }

  #onLine(line: string): void {
    if (Buffer.byteLength(line, "utf8") > this.#config.maxFrameBytes) {
      this.#protocolFailure("frame_too_large");
      return;
    }
    if (this.state === "connecting") {
      if (line !== BRIDGE_READY) {
        this.#protocolFailure("protocol_error");
        return;
      }
      this.state = "active";
      this.#readySettled = true;
      this.#readyResolve();
      for (const pending of this.#pendingMessages.splice(0)) this.#deliver(pending);
      return;
    }
    if (this.state === "closed") return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.#protocolFailure("protocol_error");
      return;
    }
    if (!isRecord(message)) {
      this.#protocolFailure("protocol_error");
      return;
    }
    this.#deliver(message);
  }

  #deliver(message: object): void {
    if (this.onmessage) this.onmessage(message);
    else if (this.#pendingMessages.length < 1_024) this.#pendingMessages.push(message);
    else this.#protocolFailure("protocol_error");
  }

  #protocolFailure(code: NativeConnectionErrorCode): void {
    this.#closeReason = code;
    if (!this.#readySettled) this.#failBeforeReady(code);
    this.terminate();
  }

  #finalize(reason: NativeConnectionErrorCode): void {
    if (this.#exited) return;
    this.#exited = true;
    for (const timer of this.#timers.splice(0)) clearTimeout(timer);
    this.state = "closed";
    const finalReason = this.#closeReason === "tunnel_closed" ? reason : this.#closeReason;
    if (!this.#readySettled) this.#failBeforeReady(finalReason);
    this.#resolveClosed();
    if (!this.#closedNotified) {
      this.#closedNotified = true;
      const code: NativeConnectionErrorCode =
        finalReason === "protocol_error" || finalReason === "frame_too_large" ? finalReason : "tunnel_closed";
      this.onclose?.(code);
    }
  }

  open(): void {
    // The transport is opened before connectOverCDP is called.
  }

  send(message: object): void {
    if (this.state !== "active" || this.#child.stdin.destroyed) {
      throw new NativeConnectionError("tunnel_closed", "Native tunnel is not active");
    }
    let line: string;
    try {
      line = JSON.stringify(message);
    } catch {
      throw new NativeConnectionError("protocol_error", "Native tunnel message could not be serialized");
    }
    if (typeof line !== "string") {
      throw new NativeConnectionError("protocol_error", "Native tunnel message must be an object");
    }
    if (Buffer.byteLength(line, "utf8") > this.#config.maxFrameBytes) {
      this.#protocolFailure("frame_too_large");
      throw new NativeConnectionError("frame_too_large", "Native tunnel frame exceeds the configured limit");
    }
    try {
      this.#child.stdin.write(`${line}\n`);
    } catch {
      this.#protocolFailure("tunnel_closed");
      throw new NativeConnectionError("tunnel_closed", "Native tunnel could not send a frame");
    }
  }

  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    if (!this.#readySettled) this.#failBeforeReady("tunnel_closed");
    try {
      if (!this.#child.stdin.destroyed) this.#child.stdin.end();
    } catch {
      // The exit path completes cleanup.
    }
    const term = setTimeout(() => {
      if (!this.#exited) this.#child.kill("SIGTERM");
    }, this.#config.closeTimeoutMs);
    const kill = setTimeout(() => {
      if (!this.#exited) this.#child.kill("SIGKILL");
    }, this.#config.closeTimeoutMs + 500);
    term.unref();
    kill.unref();
    this.#timers.push(term, kill);
  }

  terminate(): void {
    if (this.#exited) return;
    this.state = "closed";
    if (!this.#readySettled) this.#failBeforeReady("tunnel_closed");
    try {
      this.#child.stdin.destroy();
    } catch {
      // Ignore; the child is killed next.
    }
    this.#child.kill("SIGTERM");
    const kill = setTimeout(() => {
      if (!this.#exited) this.#child.kill("SIGKILL");
    }, 500);
    kill.unref();
    this.#timers.push(kill);
  }

  waitClosed(timeoutMs?: number): Promise<boolean> {
    if (this.#exited) return Promise.resolve(true);
    if (timeoutMs === undefined) return this.#closedPromise.then(() => true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
      void this.#closedPromise.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Resolves once the tunnel is active and the remote bridge is connected. */
  ready(): Promise<void> {
    return this.#readyPromise;
  }
}

/** Open an authenticated, per-session SSH tunnel transport. */
export async function openSshTunnelTransport(config: SshTunnelConfig): Promise<SshTunnelTransport> {
  const normalized = normalizeSshTunnelConfig(config);
  const transport = new SshTunnelTransportImpl(normalized);
  await transport.start();
  return transport;
}

class NativeBrowserConnectionImpl implements NativeBrowserConnection {
  readonly opaqueSessionId = randomUUID();
  readonly browser: Browser;
  readonly transport: SshTunnelTransport;
  state: "active" | "detached" = "active";

  constructor(browser: Browser, transport: SshTunnelTransport) {
    this.browser = browser;
    this.transport = transport;
  }

  async detach(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.state === "detached") return;
    const timeoutMs = integerInRange(
      "detachTimeoutMs",
      options.timeoutMs,
      NATIVE_CONNECT_DEFAULTS.detachTimeoutMs,
      500,
      60_000,
    );
    const browserClose = this.browser.close().catch(() => undefined);
    this.transport.close();
    const closed = await this.transport.waitClosed(timeoutMs);
    if (!closed) {
      this.transport.terminate();
      await this.transport.waitClosed(1_000);
      throw new NativeConnectionError("connection_unavailable", "Native connection did not detach cleanly");
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      browserClose,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1_000);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    this.state = "detached";
  }
}

/** Attach Playwright to the existing persistent browser context over the tunnel. */
export async function connectNativeBrowser(options: NativeConnectOptions): Promise<NativeBrowserConnection> {
  if (!isRecord(options) || !isRecord(options.tunnel)) {
    throw new NativeConnectionError("invalid_configuration", "invalid native connection configuration");
  }
  const connectTimeoutMs = integerInRange(
    "connectTimeoutMs",
    options.connectTimeoutMs,
    NATIVE_CONNECT_DEFAULTS.connectTimeoutMs,
    1_000,
    120_000,
  );
  if (
    options.slowMo !== undefined &&
    (typeof options.slowMo !== "number" || !Number.isFinite(options.slowMo) || options.slowMo < 0 || options.slowMo > 60_000)
  ) {
    throw new NativeConnectionError("invalid_configuration", "invalid slowMo");
  }
  const transport = await openSshTunnelTransport(options.tunnel);
  let browser: Browser;
  try {
    browser = await chromium.connectOverCDP(transport, {
      timeout: connectTimeoutMs,
      noDefaults: true,
      ...(options.slowMo === undefined ? {} : { slowMo: options.slowMo }),
    });
  } catch {
    transport.close();
    if (!(await transport.waitClosed(1_000))) {
      transport.terminate();
      await transport.waitClosed(1_000);
    }
    throw new NativeConnectionError("connection_unavailable", "Native browser connection failed");
  }
  if (browser.contexts().length === 0) {
    try {
      await browser.close();
    } catch {
      // Best-effort detach; the failure below is what matters.
    }
    transport.close();
    if (!(await transport.waitClosed(1_000))) {
      transport.terminate();
      await transport.waitClosed(1_000);
    }
    throw new NativeConnectionError(
      "connection_unavailable",
      "No existing persistent browser context is available",
    );
  }
  return new NativeBrowserConnectionImpl(browser, transport);
}
