/**
 * Phase 2 VM feasibility probe, Phase 3 security gate, Phase 4 tools gate,
 * Phase 5 child lifecycle gate and Phase 7 rollback rehearsal gate (live,
 * operator-approved only).
 *
 * `npm run test:vm -- --probe`, `--security`, `--tools`, `--child` and
 * `--rollback` fail closed before touching the VM, SSH, browser, MCP bridge or
 * token unless every operator prerequisite below is explicitly supplied.
 * `--security`, `--tools`, `--child` and `--rollback` additionally keep all
 * live evidence pending in this local-only phase: local synthetic fixtures are
 * not browser evidence and never turn a live gate into a pass. `--child`
 * additionally keeps native runtime registration/connection blocked, and
 * `--rollback` runs a synthetic offline rehearsal while live rollback
 * qualification remains blocked (exit 2) and no default switch is authorized.
 * The report is redacted: it never contains endpoints, target names, profile
 * paths, page URLs/content, command output, secrets, or raw protocol data.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BLOCKED_NATIVE_CHILD_DEPENDENCIES,
  createNativeChildLifecycle,
} from "../index.ts";
import {
  NATIVE_BACKEND_BLOCKED_REASON,
  resolveBrowserBackend,
  type BrowserConfig,
  type LoadedAgent,
} from "../src/config.ts";
import {
  PLAYWRIGHT_CORE_PIN,
  NativeConnectionError,
  connectNativeBrowser,
  connectionErrorCode,
  normalizeSshTunnelConfig,
  type NativeBrowserConnection,
  type SshTunnelConfig,
} from "../src/native/connection.ts";

export const VM_PROBE_ENV = Object.freeze({
  approved: "PI_VM_PROBE_APPROVED",
  target: "PI_VM_PROBE_TARGET",
  debugPort: "PI_VM_PROBE_DEBUG_PORT",
  machine: "PI_VM_PROBE_MACHINE",
  localPrincipalArgv: "PI_VM_PROBE_LOCAL_PRINCIPAL_ARGV",
  nonVmHostArgv: "PI_VM_PROBE_NON_VM_HOST_ARGV",
  operatorConfirm: "PI_VM_PROBE_OPERATOR_CONFIRM",
});

export const VM_PROBE_REQUIRED_CONFIRMATIONS = ["restart-login-retention", "vnc"] as const;

const MIN_CHROME_MAJOR = 136;
const SYNTHETIC_ARIA_HTML = `<!doctype html>
<html>
  <body>
    <main>
      <h1>Phase 2 probe fixture</h1>
      <button>Duplicate</button>
      <button>Duplicate</button>
      <label for="probe-name">Name</label>
      <input id="probe-name" />
      <ul id="probe-list">
        <li>First item</li>
      </ul>
      <iframe title="Probe frame" srcdoc="<button>Frame action</button>"></iframe>
      <a href="https://fixture.invalid/probe">Probe link</a>
    </main>
  </body>
</html>`;

export type ProbeCheckStatus = "passed" | "failed" | "blocked" | "not-run" | "operator-attested";

export interface VmProbeArgs {
  probe: boolean;
  security: boolean;
  tools: boolean;
  child: boolean;
  rollback: boolean;
  json: boolean;
  help: boolean;
}

export interface VmProbeConfig {
  tunnel: SshTunnelConfig;
  machine: string;
  localPrincipalArgv: string[];
  nonVmHostArgv: string[];
  confirmations: string[];
}

export interface ProbeConfigParse {
  config: VmProbeConfig | null;
  missing: string[];
}

export interface ListenerSummary {
  total: number;
  loopback4: number;
  loopback6: number;
  wildcard4: number;
  wildcard6: number;
  lan: number;
  other: number;
}

export interface DebugPortBinding {
  listening: boolean;
  loopbackOnly: boolean;
  summary: ListenerSummary;
}

export interface AriaRefSummary {
  refs: string[];
  duplicateLabelRefs: string[];
  listItemRefs: string[];
  frameButtonRefs: string[];
}

export interface VmProbeChecks {
  approval: ProbeCheckStatus;
  chromeVersion: ProbeCheckStatus;
  listenerSummary: ProbeCheckStatus;
  debugLoopbackOnly: ProbeCheckStatus;
  localPrincipalDenied: ProbeCheckStatus;
  nonVmHostDenied: ProbeCheckStatus;
  persistentContextConnected: ProbeCheckStatus;
  peerPagesPreserved: ProbeCheckStatus;
  ariaAiSnapshot: ProbeCheckStatus;
  ariaRefLookup: ProbeCheckStatus;
  safeDetach: ProbeCheckStatus;
  reconnect: ProbeCheckStatus;
  restartLoginRetention: ProbeCheckStatus;
  vnc: ProbeCheckStatus;
}

export interface VmProbeEvidence {
  pins: {
    playwrightCore: string;
    chromeVersion?: string;
    chromeMajor?: number;
    chrome136RequiresNonDefaultDataDir: true;
  };
  listenerSummary?: ListenerSummary;
  debugBinding?: {
    listening: boolean;
    loopbackOnly: boolean;
  };
  connection?: {
    contexts: number;
    peerPagesBefore: number;
    peerPagesAfter?: number;
    probeTabClosed: boolean;
    noDefaults: true;
  };
  aria?: {
    yamlSnapshotHasRefs: boolean;
    aiSnapshotRefs: number;
    duplicateLabelRefs: number;
    dynamicListRefs: number;
    frameRefLookupCount: number;
    refLookupCount: number;
  };
  manual?: {
    restartLoginRetention: "operator-attested" | "not-run";
    vnc: "operator-attested" | "not-run";
  };
}

export interface VmProbeReport {
  phase: 2;
  mode: "probe";
  generatedAt: string;
  status: "passed" | "failed" | "blocked";
  redacted: true;
  missing: string[];
  checks: VmProbeChecks;
  evidence: VmProbeEvidence;
  failures: string[];
  limitations: string[];
}

interface CommandResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError: boolean;
  stdout: string;
}

interface RunOptions {
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  capture: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyChecks(): VmProbeChecks {
  return {
    approval: "not-run",
    chromeVersion: "not-run",
    listenerSummary: "not-run",
    debugLoopbackOnly: "not-run",
    localPrincipalDenied: "not-run",
    nonVmHostDenied: "not-run",
    persistentContextConnected: "not-run",
    peerPagesPreserved: "not-run",
    ariaAiSnapshot: "not-run",
    ariaRefLookup: "not-run",
    safeDetach: "not-run",
    reconnect: "not-run",
    restartLoginRetention: "not-run",
    vnc: "not-run",
  };
}

function minimalEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "TMPDIR", "LANG", "LC_ALL"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.LC_ALL = env.LC_ALL ?? "C";
  return { ...env, ...extra };
}

function parseArgvJson(value: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const argv: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string" || item.length === 0 || /[\u0000-\u001f\u007f]/.test(item)) return null;
    argv.push(item);
  }
  if (!argv[0] || argv[0].startsWith("-")) return null;
  return argv;
}

/** Parse and validate operator prerequisites without echoing any supplied value. */
export function parseProbeConfig(env: NodeJS.ProcessEnv): ProbeConfigParse {
  const missing: string[] = [];
  const add = (issue: string): void => {
    if (!missing.includes(issue)) missing.push(issue);
  };
  if (env[VM_PROBE_ENV.approved] !== "1") {
    add(`${VM_PROBE_ENV.approved}=1 (explicit approval for an isolated test profile on the approved VM)`);
  }

  const rawTarget = env[VM_PROBE_ENV.target];
  const targetOk =
    typeof rawTarget === "string" &&
    rawTarget.length > 0 &&
    rawTarget.length <= 255 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(rawTarget);
  if (!targetOk) {
    add(`${VM_PROBE_ENV.target}=<user@approved-ssh-alias> (key-authenticated SSH destination; BatchMode=yes)`);
  }

  const rawPort = env[VM_PROBE_ENV.debugPort];
  const port = rawPort === undefined ? NaN : Number(rawPort);
  const portOk = Number.isInteger(port) && port >= 1 && port <= 65535;
  if (!portOk) {
    add(`${VM_PROBE_ENV.debugPort}=<1..65535> (VM loopback-only Chrome remote debugging port)`);
  }

  const rawMachine = env[VM_PROBE_ENV.machine];
  const machineOk =
    typeof rawMachine === "string" &&
    rawMachine.length > 0 &&
    rawMachine.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawMachine);
  if (!machineOk) {
    add(`${VM_PROBE_ENV.machine}=<approved OrbStack machine> (read-only Chrome version and ss checks)`);
  }

  const rawLocalArgv = env[VM_PROBE_ENV.localPrincipalArgv];
  const localPrincipalArgv = rawLocalArgv ? parseArgvJson(rawLocalArgv) : null;
  if (!localPrincipalArgv) {
    add(
      `${VM_PROBE_ENV.localPrincipalArgv}=<JSON argv array> (approved separate-local-principal negative probe; exit 0 only when access is denied)`,
    );
  }

  const rawRemoteArgv = env[VM_PROBE_ENV.nonVmHostArgv];
  const nonVmHostArgv = rawRemoteArgv ? parseArgvJson(rawRemoteArgv) : null;
  if (!nonVmHostArgv) {
    add(
      `${VM_PROBE_ENV.nonVmHostArgv}=<JSON argv array> (approved non-VM-host negative probe; exit 0 only when access is denied)`,
    );
  }

  const rawConfirm = env[VM_PROBE_ENV.operatorConfirm];
  const confirmations = rawConfirm ? rawConfirm.split(/[,\s]+/).filter(Boolean) : [];
  for (const required of VM_PROBE_REQUIRED_CONFIRMATIONS) {
    if (!confirmations.includes(required)) {
      add(`${VM_PROBE_ENV.operatorConfirm} must include ${required} (operator-attested manual check)`);
    }
  }

  if (missing.length > 0 || !targetOk || !portOk || !machineOk || !localPrincipalArgv || !nonVmHostArgv) {
    return { config: null, missing };
  }
  try {
    normalizeSshTunnelConfig({ target: rawTarget as string, remoteDebugPort: port });
  } catch {
    add(`${VM_PROBE_ENV.target}/${VM_PROBE_ENV.debugPort} (invalid tunnel configuration)`);
    return { config: null, missing };
  }
  return {
    config: {
      tunnel: { target: rawTarget, remoteDebugPort: port },
      machine: rawMachine,
      localPrincipalArgv,
      nonVmHostArgv,
      confirmations,
    },
    missing: [],
  };
}

function parseAddressPort(local: string): { host: string; port: number | null } {
  let host: string;
  let portText: string;
  if (local.startsWith("[")) {
    const close = local.indexOf("]");
    if (close < 0) return { host: "", port: null };
    host = local.slice(0, close + 1);
    if (local[close + 1] !== ":") return { host, port: null };
    portText = local.slice(close + 2);
  } else {
    const colon = local.lastIndexOf(":");
    if (colon < 0) return { host: local, port: null };
    host = local.slice(0, colon);
    portText = local.slice(colon + 1);
  }
  const port = Number(portText);
  return { host, port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null };
}

type AddressClass = "loopback4" | "loopback6" | "wildcard4" | "wildcard6" | "lan" | "other";

function classifyHost(host: string): AddressClass {
  const lower = host.toLowerCase();
  if (lower.startsWith("127.") || lower === "localhost") return "loopback4";
  if (lower === "::1" || lower === "[::1]") return "loopback6";
  if (lower === "0.0.0.0" || lower === "*") return "wildcard4";
  if (lower === "::" || lower === "[::]") return "wildcard6";
  if (/^10\./.test(lower) || /^192\.168\./.test(lower) || /^172\.(1[6-9]|2\d|3[01])\./.test(lower)) return "lan";
  if (lower.includes(":")) return "other";
  return "other";
}

function listenerRows(output: string): { host: string; port: number | null }[] {
  const rows: { host: string; port: number | null }[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("LISTEN")) continue;
    const match = /^LISTEN\s+\S+\s+\S+\s+(\S+)/.exec(line);
    if (!match?.[1]) continue;
    rows.push(parseAddressPort(match[1]));
  }
  return rows;
}

/** Redacted listener counts; no addresses or ports are returned. */
export function summarizeListeners(output: string): ListenerSummary {
  const summary: ListenerSummary = {
    total: 0,
    loopback4: 0,
    loopback6: 0,
    wildcard4: 0,
    wildcard6: 0,
    lan: 0,
    other: 0,
  };
  for (const row of listenerRows(output)) {
    summary.total += 1;
    summary[classifyHost(row.host)] += 1;
  }
  return summary;
}

/** Check that the configured debugging port is listening on loopback only. */
export function checkDebugPortBinding(output: string, debugPort: number): DebugPortBinding {
  const summary = summarizeListeners(output);
  const matches = listenerRows(output).filter((row) => row.port === debugPort);
  const loopbackOnly =
    matches.length > 0 && matches.every((row) => {
      const kind = classifyHost(row.host);
      return kind === "loopback4" || kind === "loopback6";
    });
  return { listening: matches.length > 0, loopbackOnly, summary };
}

/** Parse the Chrome version from `google-chrome --version` without retaining line noise. */
export function parseChromeVersion(output: string): { version: string; major: number } | null {
  const match = /Google Chrome\s+([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?(?:\.([0-9]+))?/.exec(output);
  if (!match?.[1]) return null;
  const major = Number(match[1]);
  const version = [match[1], match[2], match[3], match[4]].filter((part) => part !== undefined).join(".");
  return Number.isInteger(major) && major > 0 ? { version, major } : null;
}

/** Collect refs from `ariaSnapshotJSON({ mode: "ai" })` and the duplicate-label controls. */
export function summarizeAriaRefs(node: unknown): AriaRefSummary {
  const refs = new Set<string>();
  const duplicateLabelRefs = new Set<string>();
  const listItemRefs = new Set<string>();
  const frameButtonRefs = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    const ref = value.ref;
    if (typeof ref === "string" && ref.length > 0) {
      refs.add(ref);
      if (value.role === "button" && value.name === "Duplicate") duplicateLabelRefs.add(ref);
      if (value.role === "button" && value.name === "Frame action") frameButtonRefs.add(ref);
      if (value.role === "listitem") listItemRefs.add(ref);
    }
    if (value.children !== undefined) visit(value.children);
  };
  visit(node);
  return {
    refs: [...refs],
    duplicateLabelRefs: [...duplicateLabelRefs],
    listItemRefs: [...listItemRefs],
    frameButtonRefs: [...frameButtonRefs],
  };
}

function runCommand(argv: string[], options: RunOptions): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve) => {
    const [command, ...args] = argv;
    if (!command) {
      resolve({ exitCode: null, signal: null, timedOut: false, spawnError: true, stdout: "" });
      return;
    }
    let stdout = "";
    let settled = false;
    let timedOut = false;
    let spawnError = false;
    let child: ReturnType<typeof spawn>;
    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, signal, timedOut, spawnError, stdout });
    };
    try {
      child = spawn(command, args, {
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
    } catch {
      resolve({ exitCode: null, signal: null, timedOut: false, spawnError: true, stdout: "" });
      return;
    }
    const maxCapture = 262_144;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!options.capture || stdout.length >= maxCapture) return;
      stdout += chunk.toString("utf8").slice(0, maxCapture - stdout.length);
    });
    child.stderr?.on("data", () => {
      // Output is discarded: it must not reach logs or reports.
    });
    child.on("error", () => {
      spawnError = true;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), 500);
      killer.unref();
    }, options.timeoutMs);
    timer.unref();
  });
}

function probeFailures(checks: VmProbeChecks): VmProbeReport["status"] {
  if (Object.values(checks).some((status) => status === "failed" || status === "blocked")) return "failed";
  return "passed";
}

function newReport(): VmProbeReport {
  return {
    phase: 2,
    mode: "probe",
    generatedAt: new Date().toISOString(),
    status: "blocked",
    redacted: true,
    missing: [],
    checks: emptyChecks(),
    evidence: {
      pins: {
        playwrightCore: PLAYWRIGHT_CORE_PIN,
        chrome136RequiresNonDefaultDataDir: true,
      },
    },
    failures: [],
    limitations: [
      "Peer settings, downloads and permissions are not readable through public Playwright APIs; the probe uses noDefaults: true, never creates a context, and never closes peer pages.",
      "Chrome restart/login retention and VNC takeover are operator-attested manual checks; the probe does not restart Chrome or touch a live profile.",
    ],
  };
}

async function runNegativeProbe(argv: string[], config: VmProbeConfig): Promise<boolean> {
  const result = await runCommand(argv, {
    timeoutMs: 10_000,
    env: minimalEnv({
      [VM_PROBE_ENV.debugPort]: String(config.tunnel.remoteDebugPort),
      [VM_PROBE_ENV.target]: config.tunnel.target,
    }),
    capture: false,
  });
  return !result.spawnError && !result.timedOut && result.exitCode === 0;
}

async function verifyAria(page: import("playwright-core").Page): Promise<{
  ok: boolean;
  lookupOk: boolean;
  yamlHasRefs: boolean;
  refs: number;
  duplicateRefs: number;
  dynamicListRefs: number;
  frameRefLookupCount: number;
  lookupCount: number;
}> {
  let yamlHasRefs = false;
  let refs = 0;
  let duplicateRefs = 0;
  let dynamicListRefs = 0;
  let frameRefLookupCount = 0;
  let lookupCount = 0;
  let lookupOk = false;
  try {
    await page.setContent(SYNTHETIC_ARIA_HTML, { timeout: 5_000 });
    const yaml = await page.ariaSnapshot({ mode: "ai", timeout: 5_000 });
    const json = await page.ariaSnapshotJSON({ mode: "ai", timeout: 5_000 });
    const summary = summarizeAriaRefs(json);
    yamlHasRefs = /\[ref=[A-Za-z0-9_-]+\]/.test(yaml);
    refs = summary.refs.length;
    duplicateRefs = summary.duplicateLabelRefs.length;
    const duplicates = summary.duplicateLabelRefs;
    let duplicateLookupOk = duplicates.length === 2 && new Set(duplicates).size === 2;
    if (duplicateLookupOk) {
      let duplicateLookupCount = 0;
      for (const ref of duplicates) {
        const count = await page.getByRef(ref).count();
        duplicateLookupCount += count;
        if (count !== 1) duplicateLookupOk = false;
      }
      if (!duplicateLookupOk) duplicateLookupCount = 0;
      lookupCount += duplicateLookupCount;
    }
    const frameRefs = summary.frameButtonRefs;
    let frameLookupOk = false;
    if (frameRefs.length === 1 && frameRefs[0]) {
      frameRefLookupCount = await page.getByRef(frameRefs[0]).count();
      frameLookupOk = frameRefLookupCount === 1;
      lookupCount += frameRefLookupCount;
    }

    await page.evaluate(`(() => {
      const item = document.createElement("li");
      item.textContent = "Second item";
      document.getElementById("probe-list")?.appendChild(item);
    })()`);
    const dynamicJson = await page.ariaSnapshotJSON({ mode: "ai", timeout: 5_000 });
    const dynamicSummary = summarizeAriaRefs(dynamicJson);
    dynamicListRefs = dynamicSummary.listItemRefs.length;
    let dynamicListLookupOk =
      dynamicListRefs === 2 && new Set(dynamicSummary.listItemRefs).size === 2;
    if (dynamicListLookupOk) {
      let dynamicListLookupCount = 0;
      for (const ref of dynamicSummary.listItemRefs) {
        const count = await page.getByRef(ref).count();
        dynamicListLookupCount += count;
        if (count !== 1) dynamicListLookupOk = false;
      }
      if (!dynamicListLookupOk) dynamicListLookupCount = 0;
      lookupCount += dynamicListLookupCount;
    }
    lookupOk = duplicateLookupOk && frameLookupOk && dynamicListLookupOk && lookupCount === 5;
    return {
      ok: yamlHasRefs && refs >= 2 && dynamicListRefs === 2 && frameLookupOk,
      lookupOk,
      yamlHasRefs,
      refs,
      duplicateRefs,
      dynamicListRefs,
      frameRefLookupCount,
      lookupCount,
    };
  } catch {
    return {
      ok: false,
      lookupOk: false,
      yamlHasRefs,
      refs,
      duplicateRefs,
      dynamicListRefs,
      frameRefLookupCount,
      lookupCount,
    };
  }
}

/** Run the live probe; without complete operator prerequisites it stops before any external access. */
export async function runVmProbe(env: NodeJS.ProcessEnv = process.env): Promise<VmProbeReport> {
  const report = newReport();
  const parsed = parseProbeConfig(env);
  if (!parsed.config) {
    report.status = "blocked";
    report.missing = parsed.missing;
    report.checks.approval = "blocked";
    return report;
  }
  const config = parsed.config;
  report.checks.approval = "passed";
  report.checks.restartLoginRetention = "operator-attested";
  report.checks.vnc = "operator-attested";
  report.evidence.manual = { restartLoginRetention: "operator-attested", vnc: "operator-attested" };

  const orbEnv = minimalEnv();
  const versionRun = await runCommand(["orb", "-m", config.machine, "google-chrome", "--version"], {
    timeoutMs: 15_000,
    env: orbEnv,
    capture: true,
  });
  const version = !versionRun.spawnError && !versionRun.timedOut && versionRun.exitCode === 0
    ? parseChromeVersion(versionRun.stdout)
    : null;
  if (!version) {
    report.checks.chromeVersion = "failed";
    report.failures.push("chrome_version:read_failed");
  } else {
    report.evidence.pins.chromeVersion = version.version;
    report.evidence.pins.chromeMajor = version.major;
    if (version.major < MIN_CHROME_MAJOR) {
      report.checks.chromeVersion = "failed";
      report.failures.push("chrome_version:below_136");
    } else {
      report.checks.chromeVersion = "passed";
    }
  }

  const ssRun = await runCommand(["orb", "-m", config.machine, "ss", "-lnt"], {
    timeoutMs: 15_000,
    env: orbEnv,
    capture: true,
  });
  if (ssRun.spawnError || ssRun.timedOut || ssRun.exitCode !== 0) {
    report.checks.listenerSummary = "failed";
    report.checks.debugLoopbackOnly = "failed";
    report.failures.push("listeners:read_failed");
  } else {
    const binding = checkDebugPortBinding(ssRun.stdout, config.tunnel.remoteDebugPort);
    report.evidence.listenerSummary = binding.summary;
    report.evidence.debugBinding = { listening: binding.listening, loopbackOnly: binding.loopbackOnly };
    report.checks.listenerSummary = "passed";
    if (!binding.listening) {
      report.checks.debugLoopbackOnly = "failed";
      report.failures.push("debug_binding:not_listening");
    } else if (!binding.loopbackOnly) {
      report.checks.debugLoopbackOnly = "failed";
      report.failures.push("debug_binding:not_loopback_only");
    } else {
      report.checks.debugLoopbackOnly = "passed";
    }
  }

  if (report.failures.length > 0) {
    report.status = "failed";
    return report;
  }

  const localDenied = await runNegativeProbe(config.localPrincipalArgv, config);
  report.checks.localPrincipalDenied = localDenied ? "passed" : "failed";
  if (!localDenied) report.failures.push("negative:local_principal_not_denied");

  const remoteDenied = await runNegativeProbe(config.nonVmHostArgv, config);
  report.checks.nonVmHostDenied = remoteDenied ? "passed" : "failed";
  if (!remoteDenied) report.failures.push("negative:non_vm_host_not_denied");

  if (report.failures.length > 0) {
    report.status = "failed";
    return report;
  }

  let connection: NativeBrowserConnection | undefined;
  let reconnected: NativeBrowserConnection | undefined;
  try {
    connection = await connectNativeBrowser({ tunnel: config.tunnel });
    report.checks.persistentContextConnected = "passed";
    const contexts = connection.browser.contexts();
    const context = contexts[0];
    if (!context) {
      throw new NativeConnectionError("connection_unavailable", "No existing persistent browser context is available");
    }
    const peerPages = context.pages();
    report.evidence.connection = {
      contexts: contexts.length,
      peerPagesBefore: peerPages.length,
      probeTabClosed: false,
      noDefaults: true,
    };

    let probePage: import("playwright-core").Page | undefined;
    try {
      probePage = await context.newPage();
      const aria = await verifyAria(probePage);
      report.evidence.aria = {
        yamlSnapshotHasRefs: aria.yamlHasRefs,
        aiSnapshotRefs: aria.refs,
        duplicateLabelRefs: aria.duplicateRefs,
        dynamicListRefs: aria.dynamicListRefs,
        frameRefLookupCount: aria.frameRefLookupCount,
        refLookupCount: aria.lookupCount,
      };
      report.checks.ariaAiSnapshot = aria.ok ? "passed" : "failed";
      report.checks.ariaRefLookup = aria.lookupOk ? "passed" : "failed";
      if (!aria.ok) report.failures.push("aria:ai_snapshot_failed");
      if (!aria.lookupOk) report.failures.push("aria:ref_lookup_failed");
    } catch {
      report.checks.ariaAiSnapshot = "failed";
      report.checks.ariaRefLookup = "failed";
      report.failures.push("aria:probe_page_failed");
    } finally {
      if (probePage) {
        try {
          await probePage.close({ runBeforeUnload: false });
          report.evidence.connection.probeTabClosed = probePage.isClosed();
        } catch {
          report.evidence.connection.probeTabClosed = false;
        }
      }
    }

    const afterPages = context.pages();
    const peerPreserved =
      report.evidence.connection.probeTabClosed &&
      afterPages.length === peerPages.length &&
      peerPages.every((page) => !page.isClosed() && afterPages.includes(page)) &&
      afterPages.every((page) => !page.isClosed());
    report.checks.peerPagesPreserved = peerPreserved ? "passed" : "failed";
    if (!peerPreserved) report.failures.push("peer:pages_changed");

    try {
      await connection.detach();
      report.checks.safeDetach = connection.state === "detached" ? "passed" : "failed";
    } catch (error) {
      report.checks.safeDetach = "failed";
      report.failures.push(`detach:${connectionErrorCode(error)}`);
    }
    if (report.checks.safeDetach !== "passed") {
      report.status = "failed";
      return report;
    }

    try {
      reconnected = await connectNativeBrowser({ tunnel: config.tunnel });
      const contexts2 = reconnected.browser.contexts();
      const pages2 = contexts2[0]?.pages() ?? [];
      report.evidence.connection.peerPagesAfter = pages2.length;
      const reconnectOk =
        contexts2.length === report.evidence.connection.contexts &&
        pages2.length === peerPages.length &&
        pages2.every((page) => !page.isClosed());
      report.checks.reconnect = reconnectOk ? "passed" : "failed";
      if (!reconnectOk) report.failures.push("reconnect:state_changed");
    } catch (error) {
      report.checks.reconnect = "failed";
      report.failures.push(`reconnect:${connectionErrorCode(error)}`);
    }
  } catch (error) {
    report.checks.persistentContextConnected = "failed";
    report.failures.push(`connect:${connectionErrorCode(error)}`);
  } finally {
    if (reconnected && reconnected.state === "active") {
      try {
        await reconnected.detach();
      } catch (error) {
        report.failures.push(`detach:${connectionErrorCode(error)}`);
      }
    }
    if (connection && connection.state === "active") {
      try {
        await connection.detach();
      } catch (error) {
        report.failures.push(`detach:${connectionErrorCode(error)}`);
      }
    }
  }

  report.status = probeFailures(report.checks);
  if (report.failures.length > 0 && report.status === "passed") report.status = "failed";
  return report;
}

export interface VmSecurityChecks {
  approval: ProbeCheckStatus;
  livePrerequisites: ProbeCheckStatus;
  localSyntheticFixtures: "not-run";
  livePreRequestBlocking: "pending";
  livePopupInitialBlocking: "pending";
  livePeerHumanIsolation: "pending";
  liveCancellationFaultHandling: "pending";
  liveUnconfirmedCleanup: "pending";
}

export interface VmSecurityReport {
  phase: 3;
  mode: "security";
  generatedAt: string;
  status: "passed" | "failed" | "blocked";
  redacted: true;
  missing: string[];
  pending: string[];
  checks: VmSecurityChecks;
  evidence: {
    pins: {
      playwrightCore: string;
    };
    local: {
      runner: string;
      kind: "synthetic-fixtures-only";
      provesBrowserBehavior: false;
    };
    live: {
      status: "pending";
      externalAccessAttempted: false;
    };
  };
  limitations: string[];
}

export const VM_SECURITY_PENDING = Object.freeze([
  "live pre-request blocking proof (documents, redirects, frames and initial popup requests) with fixture-server counters",
  "live owned-opener popup admission and peer/human tab isolation proof",
  "live cancellation, crash, tunnel-loss, uncertain-outcome and unconfirmed-cleanup proof",
]);

/** Fail-closed Phase 3 live security gate; keeps all live evidence pending. */
export async function runVmSecurity(env: NodeJS.ProcessEnv = process.env): Promise<VmSecurityReport> {
  const report: VmSecurityReport = {
    phase: 3,
    mode: "security",
    generatedAt: new Date().toISOString(),
    status: "blocked",
    redacted: true,
    missing: [],
    pending: [...VM_SECURITY_PENDING],
    checks: {
      approval: "not-run",
      livePrerequisites: "not-run",
      localSyntheticFixtures: "not-run",
      livePreRequestBlocking: "pending",
      livePopupInitialBlocking: "pending",
      livePeerHumanIsolation: "pending",
      liveCancellationFaultHandling: "pending",
      liveUnconfirmedCleanup: "pending",
    },
    evidence: {
      pins: {
        playwrightCore: PLAYWRIGHT_CORE_PIN,
      },
      local: {
        runner: "node --test test/session.test.ts test/policy.test.ts test/ownership.test.ts",
        kind: "synthetic-fixtures-only",
        provesBrowserBehavior: false,
      },
      live: {
        status: "pending",
        externalAccessAttempted: false,
      },
    },
    limitations: [
      "Local security tests use an in-memory synthetic driver and fixture counters; passing them does not prove real browser behavior.",
      "Live Phase 3 security evidence is pending: this local-only phase refuses external access even when prerequisites are present and never reports a live pass.",
      "Separate macOS principal negative probe and manual VNC takeover/handback remain unverified from earlier phases.",
    ],
  };
  const parsed = parseProbeConfig(env);
  if (!parsed.config) {
    report.missing = parsed.missing;
    report.checks.approval = "blocked";
    report.checks.livePrerequisites = "blocked";
    return report;
  }
  report.checks.approval = "passed";
  report.checks.livePrerequisites = "passed";
  // Live security enforcement proof is not implemented/authorized in this
  // local-only phase; status stays blocked and no external command is attempted.
  return report;
}

export function formatVmSecurityReport(report: VmSecurityReport): string {
  const lines = [
    `Phase 3 native VM security gate: status=${report.status} (redacted evidence)`,
    `pins: playwright-core=${report.evidence.pins.playwrightCore}`,
  ];
  if (report.missing.length > 0) {
    lines.push("missing operator prerequisites:");
    for (const item of report.missing) lines.push(`- ${item}`);
  }
  lines.push("check status:");
  for (const [name, status] of Object.entries(report.checks)) lines.push(`- ${name}: ${status}`);
  lines.push("live security evidence pending (not passed):");
  for (const item of report.pending) lines.push(`- ${item}`);
  lines.push(
    "local synthetic fixtures are verified separately with:",
    `- ${report.evidence.local.runner} (synthetic only; does not prove browser behavior)`,
  );
  if (report.missing.length > 0) {
    lines.push("No external command, SSH tunnel, browser connection, or live security check was attempted.");
  } else {
    lines.push("No external command, SSH tunnel, browser connection, or live security check was attempted; live evidence remains pending.");
  }
  if (report.limitations.length > 0) {
    lines.push("limitations:");
    for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  }
  return lines.join("\n");
}

export interface VmToolsChecks {
  approval: ProbeCheckStatus;
  livePrerequisites: ProbeCheckStatus;
  localSyntheticFixtures: "not-run";
  liveSnapshots: "pending";
  liveLocatorTools: "pending";
  liveTakeoverPauseHandback: "pending";
  liveBoundedWaitsImages: "pending";
}

export interface VmToolsReport {
  phase: 4;
  mode: "tools";
  generatedAt: string;
  status: "passed" | "failed" | "blocked";
  redacted: true;
  missing: string[];
  pending: string[];
  checks: VmToolsChecks;
  evidence: {
    pins: {
      playwrightCore: string;
    };
    local: {
      runner: string;
      kind: "synthetic-fixtures-only";
      provesBrowserBehavior: false;
    };
    live: {
      status: "pending";
      externalAccessAttempted: false;
    };
  };
  limitations: string[];
}

export const VM_TOOLS_PENDING = Object.freeze([
  "live snapshot invalidation across navigation, mutation, tab switch, disconnect, handback and close",
  "live public-locator click/type/select/press/scroll actions on duplicate controls and frames",
  "live takeover pause blocking automation/cleanup and explicit handback revalidation with fresh snapshot",
  "live bounded wait timeout and bounded PNG screenshot output checks",
]);

/** Fail-closed Phase 4 native tools gate; keeps all live evidence pending. */
export async function runVmTools(env: NodeJS.ProcessEnv = process.env): Promise<VmToolsReport> {
  const report: VmToolsReport = {
    phase: 4,
    mode: "tools",
    generatedAt: new Date().toISOString(),
    status: "blocked",
    redacted: true,
    missing: [],
    pending: [...VM_TOOLS_PENDING],
    checks: {
      approval: "not-run",
      livePrerequisites: "not-run",
      localSyntheticFixtures: "not-run",
      liveSnapshots: "pending",
      liveLocatorTools: "pending",
      liveTakeoverPauseHandback: "pending",
      liveBoundedWaitsImages: "pending",
    },
    evidence: {
      pins: {
        playwrightCore: PLAYWRIGHT_CORE_PIN,
      },
      local: {
        runner: "node --test test/snapshot.test.ts test/tools.test.ts test/session.test.ts",
        kind: "synthetic-fixtures-only",
        provesBrowserBehavior: false,
      },
      live: {
        status: "pending",
        externalAccessAttempted: false,
      },
    },
    limitations: [
      "Local Phase 4 tests use in-memory synthetic pages/locators and fixture counters; passing them does not prove real browser behavior.",
      "Live Phase 4 tool evidence is pending: this local-only slice refuses external access even when prerequisites are present and never reports a live pass.",
      "Separate macOS principal negative probe and manual VNC takeover/handback remain NOT RUN / UNVERIFIED from earlier phases.",
    ],
  };
  const parsed = parseProbeConfig(env);
  if (!parsed.config) {
    report.missing = parsed.missing;
    report.checks.approval = "blocked";
    report.checks.livePrerequisites = "blocked";
    return report;
  }
  report.checks.approval = "passed";
  report.checks.livePrerequisites = "passed";
  // Live tool enforcement/actions are not authorized or implemented in this
  // local-only slice; status stays blocked and no external command is attempted.
  return report;
}

export function formatVmToolsReport(report: VmToolsReport): string {
  const lines = [
    `Phase 4 native VM tools gate: status=${report.status} (redacted evidence)`,
    `pins: playwright-core=${report.evidence.pins.playwrightCore}`,
  ];
  if (report.missing.length > 0) {
    lines.push("missing operator prerequisites:");
    for (const item of report.missing) lines.push(`- ${item}`);
  }
  lines.push("check status:");
  for (const [name, status] of Object.entries(report.checks)) lines.push(`- ${name}: ${status}`);
  lines.push("live tools evidence pending (not passed):");
  for (const item of report.pending) lines.push(`- ${item}`);
  lines.push(
    "local synthetic fixtures are verified separately with:",
    `- ${report.evidence.local.runner} (synthetic only; does not prove browser behavior)`,
  );
  if (report.missing.length > 0) {
    lines.push(
      "No external command, SSH tunnel, browser connection, or live tools check was attempted.",
    );
  } else {
    lines.push(
      "No external command, SSH tunnel, browser connection, or live tools check was attempted; live evidence remains pending.",
    );
  }
  if (report.limitations.length > 0) {
    lines.push("limitations:");
    for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  }
  return lines.join("\n");
}

export interface VmChildChecks {
  approval: ProbeCheckStatus;
  livePrerequisites: ProbeCheckStatus;
  localSyntheticFixtures: "not-run";
  liveNativeBackendSelection: "pending";
  liveNativeRegistration: "pending";
  liveChildLifecycleShutdown: "pending";
  liveMcpRollbackExclusivity: "pending";
}

export interface VmChildReport {
  phase: 5;
  mode: "child";
  generatedAt: string;
  status: "passed" | "failed" | "blocked";
  redacted: true;
  missing: string[];
  pending: string[];
  checks: VmChildChecks;
  evidence: {
    pins: {
      playwrightCore: string;
    };
    local: {
      runner: string;
      kind: "synthetic-fixtures-only";
      provesBrowserBehavior: false;
    };
    nativeRuntime: {
      status: "blocked";
      registrationAttempted: false;
      connectionAttempted: false;
      overrideAvailable: false;
    };
    live: {
      status: "pending";
      externalAccessAttempted: false;
    };
  };
  limitations: string[];
}

export const VM_CHILD_PENDING = Object.freeze([
  "live native backend selection and child tool registration after qualification gates",
  "live native child lifecycle start and owned-tab shutdown cleanup",
  "live MCP/native exclusivity, memory-only and parent delegation behavior",
  "live native selection without MCP bridge/token and rollback behavior",
]);

/** Fail-closed Phase 5 child lifecycle gate; keeps native runtime blocked and all live evidence pending. */
export async function runVmChild(env: NodeJS.ProcessEnv = process.env): Promise<VmChildReport> {
  const report: VmChildReport = {
    phase: 5,
    mode: "child",
    generatedAt: new Date().toISOString(),
    status: "blocked",
    redacted: true,
    missing: [],
    pending: [...VM_CHILD_PENDING],
    checks: {
      approval: "not-run",
      livePrerequisites: "not-run",
      localSyntheticFixtures: "not-run",
      liveNativeBackendSelection: "pending",
      liveNativeRegistration: "pending",
      liveChildLifecycleShutdown: "pending",
      liveMcpRollbackExclusivity: "pending",
    },
    evidence: {
      pins: {
        playwrightCore: PLAYWRIGHT_CORE_PIN,
      },
      local: {
        runner: "node --test test/index.test.ts test/config.test.ts test/prompt.test.ts",
        kind: "synthetic-fixtures-only",
        provesBrowserBehavior: false,
      },
      nativeRuntime: {
        status: "blocked",
        registrationAttempted: false,
        connectionAttempted: false,
        overrideAvailable: false,
      },
      live: {
        status: "pending",
        externalAccessAttempted: false,
      },
    },
    limitations: [
      "Local Phase 5 tests use synthetic pi/agent/session dependencies and temp fixtures; passing them does not prove live child lifecycle behavior.",
      "Native runtime registration and connection remain blocked in this local-only phase; no environment variable, config value, flag or permission can activate them.",
      "Live Phase 5 child evidence is pending: this gate refuses external access even when prerequisites are present and never reports a live pass.",
      "Separate macOS principal negative probe and manual VNC takeover/handback remain NOT RUN / UNVERIFIED from earlier phases.",
    ],
  };
  const parsed = parseProbeConfig(env);
  if (!parsed.config) {
    report.missing = parsed.missing;
    report.checks.approval = "blocked";
    report.checks.livePrerequisites = "blocked";
    return report;
  }
  report.checks.approval = "passed";
  report.checks.livePrerequisites = "passed";
  // Native child activation is blocked in this local-only phase and no
  // external command, MCP bridge, token read or browser connection is attempted.
  return report;
}

export function formatVmChildReport(report: VmChildReport): string {
  const lines = [
    `Phase 5 native child lifecycle gate: status=${report.status} (redacted evidence)`,
    `pins: playwright-core=${report.evidence.pins.playwrightCore}`,
  ];
  if (report.missing.length > 0) {
    lines.push("missing operator prerequisites:");
    for (const item of report.missing) lines.push(`- ${item}`);
  }
  lines.push(`native runtime: status=${report.evidence.nativeRuntime.status} registrationAttempted=${report.evidence.nativeRuntime.registrationAttempted} connectionAttempted=${report.evidence.nativeRuntime.connectionAttempted} overrideAvailable=${report.evidence.nativeRuntime.overrideAvailable}`);
  lines.push("check status:");
  for (const [name, status] of Object.entries(report.checks)) lines.push(`- ${name}: ${status}`);
  lines.push("live child evidence pending (not passed):");
  for (const item of report.pending) lines.push(`- ${item}`);
  lines.push(
    "local synthetic fixtures are verified separately with:",
    `- ${report.evidence.local.runner} (synthetic only; does not prove browser behavior)`,
  );
  if (report.missing.length > 0) {
    lines.push(
      "No external command, SSH tunnel, browser connection, MCP bridge, token read, or live child check was attempted.",
    );
  } else {
    lines.push(
      "No external command, SSH tunnel, browser connection, MCP bridge, token read, or live child check was attempted; native runtime remains blocked and live evidence remains pending.",
    );
  }
  if (report.limitations.length > 0) {
    lines.push("limitations:");
    for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  }
  return lines.join("\n");
}

export interface VmRollbackRehearsal {
  omittedBackendRejected: boolean;
  explicitMcpRejected: boolean;
  nativeRuntimeBlocked: boolean;
  inFlightNativeActivated: boolean;
  inFlightNativeDrainedOnce: boolean;
  ownedTabsClosedOnDrain: boolean;
  noReplayAfterRollback: boolean;
  humanTabsUntouched: boolean;
}

export interface VmRollbackChecks {
  approval: ProbeCheckStatus;
  livePrerequisites: ProbeCheckStatus;
  offlineRehearsal: "passed" | "failed" | "not-run";
  offlineOmissionRejected: "passed" | "failed" | "not-run";
  offlineExplicitMcpRejected: "passed" | "failed" | "not-run";
  offlineNativeRuntimeBlocked: "passed" | "failed" | "not-run";
  offlineInFlightDrainOnce: "passed" | "failed" | "not-run";
  offlineNoReplay: "passed" | "failed" | "not-run";
  offlineHumanTabsUntouched: "passed" | "failed" | "not-run";
  liveNewSessionsUseNative: "pending" | "failed";
  liveInFlightNativeDrain: "pending" | "failed";
  liveNativeNoReplay: "pending" | "failed";
  liveHumanTabsUntouched: "pending" | "failed";
}

export interface VmRollbackReport {
  phase: 7;
  mode: "rollback";
  generatedAt: string;
  status: "passed" | "failed" | "blocked";
  redacted: true;
  missing: string[];
  pending: string[];
  checks: VmRollbackChecks;
  evidence: {
    pins: {
      playwrightCore: string;
    };
    offline: {
      status: "passed" | "failed";
      syntheticOnly: true;
      provesBrowserBehavior: false;
      realCredentialsUsed: false;
      externalAccessAttempted: false;
      rehearsal: VmRollbackRehearsal;
    };
    local: {
      runner: string;
      kind: "synthetic-fixtures-only";
      provesBrowserBehavior: false;
    };
    nativeRuntime: {
      status: "blocked";
      registrationAttempted: false;
      connectionAttempted: false;
      overrideAvailable: false;
    };
    qualification: {
      qualifiedAgents: 0;
      totalAgents: 6;
      defaultSwitchAuthorized: false;
    };
    live: {
      status: "pending";
      externalAccessAttempted: false;
    };
  };
  failures: string[];
  limitations: string[];
}

export const VM_ROLLBACK_PENDING = Object.freeze([
  "live new child sessions selecting native explicitly with real agent definitions and rejecting legacy MCP/omission",
  "live in-flight native sessions draining once on shutdown without replaying uncertain actions",
  "live human and peer tabs unchanged across rollback drain",
  "live verification that no new registration or connection occurs after legacy configuration is rejected",
]);

function syntheticRollbackBrowserConfig(backend?: "mcp" | "native" | null): BrowserConfig {
  const config: BrowserConfig = {
    serverName: "browser",
    command: "npx",
    args: [],
    token: null,
    error: null,
    profileDirName: null,
    chromeUserDataDir: null,
    sessionName: "pi-ia-synthetic-rollback",
    sessionColor: null,
    background: true,
    resumeSession: false,
    allowedOrigins: [],
    blockedOrigins: [],
    outputDir: null,
    closeOnSettle: false,
    controlDir: null,
    timeoutSeconds: 120,
  };
  if (backend !== undefined) config.backend = backend;
  return config;
}

async function rehearseRollback(): Promise<{ rehearsal: VmRollbackRehearsal; failures: string[] }> {
  const syntheticAgent = { agentName: "synthetic-rollback" } as unknown as LoadedAgent;
  const omittedBackend = resolveBrowserBackend(syntheticRollbackBrowserConfig());
  const explicitLegacy = resolveBrowserBackend(syntheticRollbackBrowserConfig("mcp"));

  const blockedLifecycle = createNativeChildLifecycle(BLOCKED_NATIVE_CHILD_DEPENDENCIES);
  const blockedActivation = await blockedLifecycle.activate(syntheticAgent);
  const nativeRuntimeBlocked =
    blockedActivation.status === "blocked" &&
    blockedActivation.error === NATIVE_BACKEND_BLOCKED_REASON &&
    !blockedLifecycle.active;
  await blockedLifecycle.shutdown("rollback-rehearsal");

  type SyntheticTab = { id: string; kind: "owned" | "human"; closed: boolean };
  const tabs: SyntheticTab[] = [
    { id: "synthetic-owned-tab", kind: "owned", closed: false },
    { id: "synthetic-human-tab-1", kind: "human", closed: false },
    { id: "synthetic-human-tab-2", kind: "human", closed: false },
  ];
  const nativeOperations: string[] = [];
  const shutdownReasons: string[] = [];
  let activations = 0;
  const lifecycle = createNativeChildLifecycle({
    activate() {
      activations += 1;
      nativeOperations.push("initial-operation");
      return {
        status: "active",
        session: {
          shutdown(reason: string) {
            shutdownReasons.push(reason);
            for (const tab of tabs) {
              if (tab.kind === "owned" && !tab.closed) tab.closed = true;
            }
          },
        },
      };
    },
  });

  const activation = await lifecycle.activate(syntheticAgent);
  const inFlightNativeActivated = activation.status === "active" && lifecycle.active && activations === 1;
  await lifecycle.shutdown("rollback-drain");
  const inFlightNativeDrainedOnce =
    !lifecycle.active &&
    shutdownReasons.length === 1 &&
    shutdownReasons[0] === "rollback-drain" &&
    activations === 1;
  await lifecycle.shutdown("rollback-second-shutdown");
  const afterRollbackActivation = await lifecycle.activate(syntheticAgent);
  const ownedClosed = tabs
    .filter((tab) => tab.kind === "owned")
    .every((tab) => tab.closed);
  const humanUntouched = tabs
    .filter((tab) => tab.kind === "human")
    .every((tab) => !tab.closed);
  const noReplayAfterRollback =
    shutdownReasons.length === 1 &&
    activations === 1 &&
    nativeOperations.length === 1 &&
    afterRollbackActivation.status === "blocked";

  const rehearsal: VmRollbackRehearsal = {
    omittedBackendRejected: omittedBackend === null,
    explicitMcpRejected: explicitLegacy === null && resolveBrowserBackend(syntheticRollbackBrowserConfig("native")) === "native",
    nativeRuntimeBlocked,
    inFlightNativeActivated,
    inFlightNativeDrainedOnce,
    ownedTabsClosedOnDrain: ownedClosed,
    noReplayAfterRollback,
    humanTabsUntouched: humanUntouched,
  };
  const failures: string[] = [];
  for (const [name, passed] of Object.entries(rehearsal)) {
    if (!passed) failures.push(`rollback-rehearsal:${name}`);
  }
  return { rehearsal, failures };
}

/** Fail-closed Phase 7 rollback gate; runs synthetic offline rehearsal and keeps live qualification blocked. */
export async function runVmRollback(env: NodeJS.ProcessEnv = process.env): Promise<VmRollbackReport> {
  const report: VmRollbackReport = {
    phase: 7,
    mode: "rollback",
    generatedAt: new Date().toISOString(),
    status: "blocked",
    redacted: true,
    missing: [],
    pending: [...VM_ROLLBACK_PENDING],
    checks: {
      approval: "not-run",
      livePrerequisites: "not-run",
      offlineRehearsal: "not-run",
      offlineOmissionRejected: "not-run",
      offlineExplicitMcpRejected: "not-run",
      offlineNativeRuntimeBlocked: "not-run",
      offlineInFlightDrainOnce: "not-run",
      offlineNoReplay: "not-run",
      offlineHumanTabsUntouched: "not-run",
      liveNewSessionsUseNative: "pending",
      liveInFlightNativeDrain: "pending",
      liveNativeNoReplay: "pending",
      liveHumanTabsUntouched: "pending",
    },
    evidence: {
      pins: {
        playwrightCore: PLAYWRIGHT_CORE_PIN,
      },
      offline: {
        status: "failed",
        syntheticOnly: true,
        provesBrowserBehavior: false,
        realCredentialsUsed: false,
        externalAccessAttempted: false,
        rehearsal: {
          omittedBackendRejected: false,
          explicitMcpRejected: false,
          nativeRuntimeBlocked: false,
          inFlightNativeActivated: false,
          inFlightNativeDrainedOnce: false,
          ownedTabsClosedOnDrain: false,
          noReplayAfterRollback: false,
          humanTabsUntouched: false,
        },
      },
      local: {
        runner: "node --test test/config.test.ts",
        kind: "synthetic-fixtures-only",
        provesBrowserBehavior: false,
      },
      nativeRuntime: {
        status: "blocked",
        registrationAttempted: false,
        connectionAttempted: false,
        overrideAvailable: false,
      },
      qualification: {
        qualifiedAgents: 0,
        totalAgents: 6,
        defaultSwitchAuthorized: false,
      },
      live: {
        status: "pending",
        externalAccessAttempted: false,
      },
    },
    failures: [],
    limitations: [
      "Offline rollback rehearsal uses synthetic in-memory config and lifecycle fixtures only; passing it does not prove live browser, child, tab or agent behavior and certifies no agent.",
      "All agents remain unqualified (0/6); default switching is not authorized and native runtime registration/connection remain blocked in this local-only phase.",
      "Live Phase 7 rollback evidence is pending: this gate refuses external access even when prerequisites are present and never reports a live pass or fake success.",
      "Separate macOS principal negative probe and manual VNC takeover/handback remain NOT RUN / UNVERIFIED from earlier phases.",
    ],
  };

  try {
    const { rehearsal, failures } = await rehearseRollback();
    report.evidence.offline.rehearsal = rehearsal;
    report.evidence.offline.status = failures.length === 0 ? "passed" : "failed";
    report.failures.push(...failures);
    report.checks.offlineRehearsal = failures.length === 0 ? "passed" : "failed";
    report.checks.offlineOmissionRejected = rehearsal.omittedBackendRejected ? "passed" : "failed";
    report.checks.offlineExplicitMcpRejected = rehearsal.explicitMcpRejected ? "passed" : "failed";
    report.checks.offlineNativeRuntimeBlocked = rehearsal.nativeRuntimeBlocked ? "passed" : "failed";
    report.checks.offlineInFlightDrainOnce =
      rehearsal.inFlightNativeActivated && rehearsal.inFlightNativeDrainedOnce && rehearsal.ownedTabsClosedOnDrain
        ? "passed"
        : "failed";
    report.checks.offlineNoReplay = rehearsal.noReplayAfterRollback ? "passed" : "failed";
    report.checks.offlineHumanTabsUntouched = rehearsal.humanTabsUntouched ? "passed" : "failed";
  } catch {
    report.checks.offlineRehearsal = "failed";
    report.failures.push("rollback-rehearsal:unexpected_error");
  }

  const parsed = parseProbeConfig(env);
  if (!parsed.config) {
    report.missing = parsed.missing;
    report.checks.approval = "blocked";
    report.checks.livePrerequisites = "blocked";
  } else {
    report.checks.approval = "passed";
    report.checks.livePrerequisites = "passed";
  }

  // Offline rehearsal can pass, but live rollback qualification is not
  // available in this local-only phase: the gate never reports passed and no
  // default switch is authorized.
  report.status = report.failures.length > 0 ? "failed" : "blocked";
  return report;
}

export function formatVmRollbackReport(report: VmRollbackReport): string {
  const lines = [
    `Phase 7 native rollback rehearsal gate: status=${report.status} (redacted evidence)`,
    `pins: playwright-core=${report.evidence.pins.playwrightCore}`,
  ];
  if (report.missing.length > 0) {
    lines.push("missing operator prerequisites:");
    for (const item of report.missing) lines.push(`- ${item}`);
  }
  lines.push(
    `native runtime: status=${report.evidence.nativeRuntime.status} registrationAttempted=${report.evidence.nativeRuntime.registrationAttempted} connectionAttempted=${report.evidence.nativeRuntime.connectionAttempted} overrideAvailable=${report.evidence.nativeRuntime.overrideAvailable}`,
  );
  lines.push(
    `qualification: qualifiedAgents=${report.evidence.qualification.qualifiedAgents}/${report.evidence.qualification.totalAgents} defaultSwitchAuthorized=${report.evidence.qualification.defaultSwitchAuthorized}`,
  );
  const r = report.evidence.offline.rehearsal;
  lines.push(
    `offline rehearsal (synthetic only, provesBrowserBehavior=${report.evidence.offline.provesBrowserBehavior}, realCredentialsUsed=${report.evidence.offline.realCredentialsUsed}): status=${report.evidence.offline.status} omittedRejected=${r.omittedBackendRejected} explicitMcpRejected=${r.explicitMcpRejected} nativeBlocked=${r.nativeRuntimeBlocked} inFlightActivated=${r.inFlightNativeActivated} drainedOnce=${r.inFlightNativeDrainedOnce} ownedClosed=${r.ownedTabsClosedOnDrain} noReplay=${r.noReplayAfterRollback} humanTabsUntouched=${r.humanTabsUntouched}`,
  );
  lines.push("check status:");
  for (const [name, status] of Object.entries(report.checks)) lines.push(`- ${name}: ${status}`);
  lines.push("live rollback evidence pending (not passed):");
  for (const item of report.pending) lines.push(`- ${item}`);
  lines.push(
    "local synthetic fixtures are verified separately with:",
    `- ${report.evidence.local.runner} (synthetic only; does not prove browser behavior)`,
  );
  if (report.missing.length > 0) {
    lines.push(
      "No external command, SSH tunnel, browser connection, MCP bridge, token read, or live rollback check was attempted.",
    );
  } else {
    lines.push(
      "No external command, SSH tunnel, browser connection, MCP bridge, token read, or live rollback check was attempted; live rollback evidence remains pending and default switching stays unauthorized.",
    );
  }
  if (report.failures.length > 0) {
    lines.push("failures:");
    for (const failure of report.failures) lines.push(`- ${failure}`);
  }
  if (report.limitations.length > 0) {
    lines.push("limitations:");
    for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  }
  return lines.join("\n");
}

export function parseVmProbeArgs(argv: string[]): VmProbeArgs {
  const options: VmProbeArgs = {
    probe: false,
    security: false,
    tools: false,
    child: false,
    rollback: false,
    json: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--probe") options.probe = true;
    else if (arg === "--security") options.security = true;
    else if (arg === "--tools") options.tools = true;
    else if (arg === "--child") options.child = true;
    else if (arg === "--rollback") options.rollback = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  const selected: string[] = [];
  if (options.probe) selected.push("--probe");
  if (options.security) selected.push("--security");
  if (options.tools) selected.push("--tools");
  if (options.child) selected.push("--child");
  if (options.rollback) selected.push("--rollback");
  if (selected.length > 1) throw new Error(`${selected.join(" and ")} are mutually exclusive`);
  return options;
}

const HELP = `Phase 2 native VM feasibility probe, Phase 3 security gate, Phase 4 tools gate, Phase 5 child lifecycle gate and Phase 7 rollback rehearsal gate (live, operator-approved only).

  npm run test:vm -- --probe
  npm run test:vm -- --security
  npm run test:vm -- --tools
  npm run test:vm -- --child
  npm run test:vm -- --rollback

Required environment (all fail-closed; see docs/native-rollout.md):
  ${VM_PROBE_ENV.approved}=1
  ${VM_PROBE_ENV.target}=<user@approved-ssh-alias>
  ${VM_PROBE_ENV.debugPort}=<1..65535>
  ${VM_PROBE_ENV.machine}=<approved OrbStack machine>
  ${VM_PROBE_ENV.localPrincipalArgv}=<JSON argv array>
  ${VM_PROBE_ENV.nonVmHostArgv}=<JSON argv array>
  ${VM_PROBE_ENV.operatorConfirm}=restart-login-retention,vnc

Options
  --probe     run the live probe only when every prerequisite is supplied
  --security  fail-closed Phase 3 live security gate (local-only phase keeps live evidence pending)
  --tools     fail-closed Phase 4 native tools gate (local-only phase keeps live evidence pending)
  --child     fail-closed Phase 5 child lifecycle gate (local-only phase keeps native runtime blocked)
  --rollback  fail-closed Phase 7 rollback gate (runs synthetic offline rehearsal; live qualification stays blocked)
  --json      print the redacted report as JSON
  --help      show this help

The report never includes endpoints, targets, profile paths, page content or command output.
Pinned runtime: playwright-core ${PLAYWRIGHT_CORE_PIN}`;

export function formatVmProbeReport(report: VmProbeReport): string {
  const lines = [
    `Phase 2 native VM probe: status=${report.status} (redacted evidence)`,
    `pins: playwright-core=${report.evidence.pins.playwrightCore} chrome=${report.evidence.pins.chromeVersion ?? "not-checked"}`,
  ];
  if (report.missing.length > 0) {
    lines.push("missing operator prerequisites:");
    for (const item of report.missing) lines.push(`- ${item}`);
    lines.push("No external command, SSH tunnel, or browser connection was attempted.");
    return lines.join("\n");
  }
  if (report.evidence.listenerSummary) {
    const summary = report.evidence.listenerSummary;
    lines.push(
      `listeners: total=${summary.total} loopback4=${summary.loopback4} loopback6=${summary.loopback6} wildcard4=${summary.wildcard4} wildcard6=${summary.wildcard6} lan=${summary.lan} other=${summary.other}`,
    );
  }
  if (report.evidence.debugBinding) {
    lines.push(
      `debug-binding: listening=${report.evidence.debugBinding.listening} loopbackOnly=${report.evidence.debugBinding.loopbackOnly}`,
    );
  }
  if (report.evidence.connection) {
    const c = report.evidence.connection;
    lines.push(
      `connection: contexts=${c.contexts} peerPagesBefore=${c.peerPagesBefore} peerPagesAfter=${c.peerPagesAfter ?? "not-run"} probeTabClosed=${c.probeTabClosed} noDefaults=${c.noDefaults}`,
    );
  }
  if (report.evidence.aria) {
    const a = report.evidence.aria;
    lines.push(
      `aria: yamlRefs=${a.yamlSnapshotHasRefs} refs=${a.aiSnapshotRefs} duplicateLabelRefs=${a.duplicateLabelRefs} dynamicListRefs=${a.dynamicListRefs} frameRefLookupCount=${a.frameRefLookupCount} lookupCount=${a.refLookupCount}`,
    );
  }
  lines.push("checks:");
  for (const [name, status] of Object.entries(report.checks)) lines.push(`- ${name}: ${status}`);
  if (report.failures.length > 0) {
    lines.push("failures:");
    for (const failure of report.failures) lines.push(`- ${failure}`);
  }
  if (report.limitations.length > 0) {
    lines.push("limitations:");
    for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  }
  return lines.join("\n");
}

async function main(argv: string[]): Promise<number> {
  const options = parseVmProbeArgs(argv);
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (!options.probe && !options.security && !options.tools && !options.child && !options.rollback) {
    process.stderr.write(`${HELP}\n`);
    return 2;
  }
  if (options.child) {
    const report = await runVmChild(process.env);
    process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatVmChildReport(report)}\n`);
    return report.status === "passed" ? 0 : report.status === "blocked" ? 2 : 1;
  }
  if (options.rollback) {
    const report = await runVmRollback(process.env);
    process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatVmRollbackReport(report)}\n`);
    return report.status === "passed" ? 0 : report.status === "blocked" ? 2 : 1;
  }
  if (options.tools) {
    const report = await runVmTools(process.env);
    process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatVmToolsReport(report)}\n`);
    return report.status === "passed" ? 0 : report.status === "blocked" ? 2 : 1;
  }
  if (options.security) {
    const report = await runVmSecurity(process.env);
    process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatVmSecurityReport(report)}\n`);
    return report.status === "passed" ? 0 : report.status === "blocked" ? 2 : 1;
  }
  const report = await runVmProbe(process.env);
  process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatVmProbeReport(report)}\n`);
  if (report.status === "passed") return 0;
  return report.status === "blocked" ? 2 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
