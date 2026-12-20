import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import type { LoadedAgent } from "../src/config.ts";
import {
  createNativeChildExtension,
  createNativeChildPlaywrightExtension,
  createNativeChildResourceDependencies,
  createNativeChildSessionHandle,
  createPermittedNativeChildToolDefinitions,
  NATIVE_CHILD_TOOL_CAPABILITIES,
  NATIVE_CHILD_TOOL_NAMES,
  openPlaywrightNativeChildResources,
  permittedNativeChildToolNames,
  validateNativeChildPolicy,
  type NativeChildShutdownReport,
} from "../src/native/child.ts";
import type { NativeBrowserConnection, SshTunnelTransport } from "../src/native/connection.ts";
import {
  PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT,
  PLAYWRIGHT_PER_PAGE_ENFORCEMENT,
} from "../src/native/playwright-driver.ts";
import {
  evaluateMainDocumentUrl,
  NATIVE_ACTION_CONTENT_CAPABILITIES,
  NATIVE_MAIN_DOCUMENT_CAPABILITIES,
  normalizeNativePolicy,
  type ActionContentEnforcementSupport,
  type EnforcementSupport,
  type NormalizedNativePolicy,
} from "../src/native/policy.ts";
import {
  MAIN_DOCUMENT_LINK_SELECTOR,
  MAIN_DOCUMENT_TEXT_SELECTOR,
  readMainDocumentFrame,
  type MainDocumentLocator,
} from "../src/native/main-document.ts";
import type { NativePageHandle } from "../src/native/ownership.ts";
import {
  NativeSessionEngine,
  NativeSessionError,
  type DriverFaultKind,
  type DriverOperationResult,
  type NativeSession,
  type SessionDriver,
} from "../src/native/session.ts";
import type { SnapshotAriaOptions, SnapshotLocator, SnapshotPage } from "../src/native/snapshot.ts";

const CHILD_MODE_ENV = "PI_NATIVE_CHILD_TEST_MODE";
const CHILD_MODE_VALUE = "sdk-child";

const ACTION_CONTENT_POLICY = Object.freeze({
  capabilities: ["navigate", "frames", "snapshot", "click"],
  allowedOrigins: ["https://fixture.invalid"],
  allowedSchemes: ["https"],
  maxOutputBytes: 16_384,
  enforcementMode: "action-content",
});

const BOUNDED_ACTION_POLICY = Object.freeze({
  capabilities: ["navigate", "frames", "snapshot", "wait", "scroll"],
  allowedOrigins: ["https://fixture.invalid"],
  allowedSchemes: ["https"],
  maxOutputBytes: 16_384,
  enforcementMode: "action-content",
});

const MAIN_DOCUMENT_POLICY = Object.freeze({
  capabilities: ["read_main_document"],
  allowedOrigins: ["https://fixture.invalid"],
  allowedMainDocumentUrls: ["https://fixture.invalid/doc"],
  allowedSchemes: ["https"],
  maxOutputBytes: 4_096,
  enforcementMode: "action-content",
});

function fixtureAgent(): LoadedAgent {
  return {
    agentName: "native-child-fixture",
    agentFile: "/tmp/isolated-native-child-fixture.md",
    agentDir: "/tmp/isolated-native-child-fixture",
    runId: "synthetic-run",
    childId: "synthetic-child",
    memory: {
      enabled: false,
      dir: "/tmp/isolated-native-child-fixture/memory",
      maxIndexBytes: 8192,
      maxReadBytes: 32768,
      maxWriteBytes: 8192,
      maxFileBytes: 262144,
      maxFiles: 200,
      maxPromptBytes: 12288,
    },
    browser: null,
    warnings: [],
  };
}

const NO_PRE_REQUEST: EnforcementSupport = Object.freeze({
  preRequestNavigation: false,
  preRequestRedirects: false,
  preRequestFrames: false,
  preRequestPopupInitial: false,
  historyDestinationCheck: false,
  popupOpenerVerification: false,
});

interface SyntheticRawNode {
  role?: string;
  name?: string;
  ref?: string;
  level?: number;
  children?: SyntheticRawNode[];
}

const SYNTHETIC_TREE: SyntheticRawNode[] = [
  {
    role: "main",
    children: [
      { role: "heading", name: "Synthetic fixture", level: 1 },
      { role: "button", name: "Increment", ref: "e1" },
      { role: "textbox", name: "Email", ref: "e2" },
    ],
  },
];

function collectRawNodes(
  root: SyntheticRawNode | SyntheticRawNode[],
  map: Map<string, SyntheticRawNode>,
): void {
  if (Array.isArray(root)) {
    for (const node of root) collectRawNodes(node, map);
    return;
  }
  if (typeof root.ref === "string" && !map.has(root.ref)) map.set(root.ref, root);
  if (root.children) collectRawNodes(root.children, map);
}

class SyntheticLocator implements SnapshotLocator {
  readonly page: SyntheticPage;
  readonly rawRef: string;

  constructor(page: SyntheticPage, rawRef: string) {
    this.page = page;
    this.rawRef = rawRef;
  }

  async ariaSnapshotJSON(options?: SnapshotAriaOptions): Promise<unknown> {
    if (options?.mode !== "ai") throw new Error("invalid mode");
    const node = this.page.rawNodes.get(this.rawRef);
    if (!node) throw new Error("missing node");
    return structuredClone(node);
  }

  async count(): Promise<number> {
    return this.page.rawNodes.has(this.rawRef) ? 1 : 0;
  }

  async click(): Promise<void> {
    this.page.clickRefs.push(this.rawRef);
    this.page.clickCount += 1;
  }

  async fill(value: string): Promise<void> {
    this.page.fillValues.push({ rawRef: this.rawRef, value });
    this.page.fillCount += 1;
  }

  async selectOption(values: string[]): Promise<unknown> {
    this.page.selectValues.push({ rawRef: this.rawRef, values: [...values] });
    this.page.selectCount += 1;
    return [...values];
  }

  async press(): Promise<void> {
    this.page.pressCount += 1;
  }

  async waitFor(options: {
    state: string;
    timeout: number;
    signal: AbortSignal;
  }): Promise<void> {
    this.page.waitCount += 1;
    this.page.waitOptions.push({ rawRef: this.rawRef, ...options });
    if (this.page.waitTimedOut) {
      throw Object.assign(new Error("SECRET_WAIT_TIMEOUT"), { name: "TimeoutError" });
    }
  }

  async scrollIntoViewIfNeeded(options: {
    timeout: number;
    signal: AbortSignal;
  }): Promise<void> {
    this.page.scrollCount += 1;
    this.page.scrollRefs.push(this.rawRef);
    this.page.scrollOptions.push(options);
  }

  async screenshot(): Promise<Buffer> {
    this.page.screenshotCount += 1;
    return Buffer.from("PNGDATA");
  }
}

class SyntheticPage implements NativePageHandle, SnapshotPage<SyntheticLocator> {
  readonly identity: string;
  readonly rawNodes = new Map<string, SyntheticRawNode>();
  #url: string;
  closed = false;
  closeCalls = 0;
  snapshotCalls = 0;
  clickCount = 0;
  fillCount = 0;
  selectCount = 0;
  pressCount = 0;
  waitCount = 0;
  scrollCount = 0;
  screenshotCount = 0;
  waitTimedOut = false;
  mouseWheelCalls = 0;
  pageKeyPresses = 0;
  readonly waitOptions: Array<{ rawRef: string; state: string; timeout: number; signal: AbortSignal }> = [];
  readonly scrollRefs: string[] = [];
  readonly scrollOptions: Array<{ timeout: number; signal: AbortSignal }> = [];
  readonly clickRefs: string[] = [];
  readonly fillValues: Array<{ rawRef: string; value: string }> = [];
  readonly selectValues: Array<{ rawRef: string; values: string[] }> = [];
  readonly mouse = {
    wheel: async (): Promise<void> => {
      this.mouseWheelCalls += 1;
      throw new Error("SECRET_GLOBAL_WHEEL");
    },
  };
  readonly keyboard = {
    press: async (): Promise<void> => {
      this.pageKeyPresses += 1;
      throw new Error("SECRET_GLOBAL_KEYBOARD");
    },
  };

  constructor(identity: string, url = "about:blank") {
    this.identity = identity;
    this.#url = url;
    collectRawNodes(SYNTHETIC_TREE, this.rawNodes);
  }

  setUrl(url: string): void {
    this.#url = url;
  }

  url(): string {
    return this.#url;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.closed = true;
  }

  async ariaSnapshotJSON(options?: SnapshotAriaOptions): Promise<unknown> {
    this.snapshotCalls += 1;
    if (options?.mode !== "ai") throw new Error("invalid mode");
    return structuredClone(SYNTHETIC_TREE);
  }

  getByRef(ref: string): SyntheticLocator {
    return new SyntheticLocator(this, ref);
  }

  frames(): Array<{ isDetached(): boolean; parentFrame(): null; url(): string }> {
    return [
      {
        isDetached: () => false,
        parentFrame: () => null,
        url: () => this.#url,
      },
    ];
  }
}

class SyntheticDriver implements SessionDriver {
  readonly enforcement: Partial<EnforcementSupport> = NO_PRE_REQUEST;
  readonly enforcementMode = "action-content" as const;
  readonly actionContentEnforcement: ActionContentEnforcementSupport = PLAYWRIGHT_ACTION_CONTENT_ENFORCEMENT;
  readonly actionContentCapabilities = NATIVE_ACTION_CONTENT_CAPABILITIES;
  readonly pages: SyntheticPage[] = [];
  readonly identities = new Map<NativePageHandle, string>();
  readonly #faultListeners = new Set<(fault: DriverFaultKind) => void>();
  navigateCalls = 0;
  backCalls = 0;
  forwardCalls = 0;
  #counter = 0;

  createPage(identity: string): SyntheticPage {
    return new SyntheticPage(identity);
  }

  async createFreshPage(): Promise<{ page: NativePageHandle; identity: string }> {
    this.#counter += 1;
    const identity = `synthetic_pwpage_${this.#counter}`;
    const page = this.createPage(identity);
    this.identities.set(page, identity);
    this.pages.push(page);
    return { page, identity };
  }

  verifyPage(page: NativePageHandle, identity: string): boolean {
    return this.identities.get(page) === identity && page.isClosed() === false;
  }

  installPageGuard(): never {
    throw new NativeSessionError(
      "unsupported_enforcement",
      "Pre-request guards are unavailable in action/content mode",
    );
  }

  async installPopupListener(): Promise<() => void> {
    return () => undefined;
  }

  async navigate(
    page: NativePageHandle,
    url: string,
    options: { signal: AbortSignal },
  ): Promise<DriverOperationResult> {
    this.navigateCalls += 1;
    if (options.signal.aborted) return { status: "cancelled" };
    (page as SyntheticPage).setUrl(url);
    return { status: "ok" };
  }

  async goBack(): Promise<DriverOperationResult> {
    this.backCalls += 1;
    return { status: "blocked", code: "unsupported_capability" };
  }

  async goForward(): Promise<DriverOperationResult> {
    this.forwardCalls += 1;
    return { status: "blocked", code: "unsupported_capability" };
  }

  async peekHistory(): Promise<string | null> {
    return null;
  }

  onFault(listener: (fault: DriverFaultKind) => void): () => void {
    this.#faultListeners.add(listener);
    return () => {
      this.#faultListeners.delete(listener);
    };
  }

  getSnapshotSource(page: NativePageHandle): SnapshotPage | null {
    return page instanceof SyntheticPage ? page : null;
  }
}

class SyntheticMainDocumentLocator implements MainDocumentLocator {
  readonly frame: SyntheticMainDocumentFrame;
  readonly selector: string;
  readonly index: number;

  constructor(frame: SyntheticMainDocumentFrame, selector: string, index: number) {
    this.frame = frame;
    this.selector = selector;
    this.index = index;
  }

  async count(): Promise<number> {
    return this.frame.entriesFor(this.selector).length;
  }

  nth(index: number): MainDocumentLocator {
    return new SyntheticMainDocumentLocator(this.frame, this.selector, index);
  }

  async textContent(): Promise<string | null> {
    if (this.selector === MAIN_DOCUMENT_TEXT_SELECTOR) {
      return this.frame.texts[this.index] ?? null;
    }
    if (this.selector === MAIN_DOCUMENT_LINK_SELECTOR) {
      return this.frame.links[this.index]?.text ?? null;
    }
    return null;
  }

  async getAttribute(name: string): Promise<string | null> {
    if (this.selector === MAIN_DOCUMENT_LINK_SELECTOR && name === "href") {
      return this.frame.links[this.index]?.href ?? null;
    }
    return null;
  }
}

class SyntheticMainDocumentFrame {
  readonly page: SyntheticMainDocumentPage;
  urlValue: string;
  texts: string[] = [];
  links: Array<{ href: string; text: string }> = [];
  readonly selectors: string[] = [];

  constructor(page: SyntheticMainDocumentPage, urlValue: string) {
    this.page = page;
    this.urlValue = urlValue;
  }

  url(): string {
    return this.urlValue;
  }

  locator(selector: string): MainDocumentLocator {
    this.selectors.push(selector);
    if (selector !== MAIN_DOCUMENT_TEXT_SELECTOR && selector !== MAIN_DOCUMENT_LINK_SELECTOR) {
      throw new Error("RAW_SECRET_UNEXPECTED_SELECTOR");
    }
    return new SyntheticMainDocumentLocator(this, selector, -1);
  }

  entriesFor(selector: string): unknown[] {
    if (selector === MAIN_DOCUMENT_TEXT_SELECTOR) return this.texts;
    if (selector === MAIN_DOCUMENT_LINK_SELECTOR) return this.links;
    return [];
  }

  isDetached(): boolean {
    return false;
  }

  parentFrame(): null {
    return null;
  }
}

class SyntheticMainDocumentPage extends SyntheticPage {
  readonly frame: SyntheticMainDocumentFrame;
  readonly childFrame = {
    locatorCalls: 0,
    isDetached: () => false,
    parentFrame: (): null => null,
    url: (): string => "https://third-party.invalid/embed",
    locator: (): unknown => {
      this.childFrame.locatorCalls += 1;
      return new SyntheticMainDocumentLocator(this.frame, MAIN_DOCUMENT_TEXT_SELECTOR, -1);
    },
  };
  readonly eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  gotoCalls = 0;
  framesCalls = 0;
  ariaCalls = 0;

  constructor(identity: string) {
    super(identity);
    this.frame = new SyntheticMainDocumentFrame(this, "about:blank");
  }

  override setUrl(url: string): void {
    super.setUrl(url);
    this.frame.urlValue = url;
    if (url === "https://fixture.invalid/doc") {
      this.frame.texts = [
        "Synthetic approved heading",
        "Synthetic approved paragraph with token=RAW_SECRET_TEXT and https://denied.invalid/x?token=RAW_SECRET_URL",
      ];
      this.frame.links = [
        { href: "/post/1?token=RAW_SECRET_LINK&utm=keep", text: "Approved post" },
        { href: "https://denied.invalid/steal", text: "Denied post" },
      ];
    }
  }

  mainFrame(): SyntheticMainDocumentFrame {
    return this.frame;
  }

  override frames(): Array<{
    isDetached(): boolean;
    parentFrame(): null;
    url(): string;
  }> {
    this.framesCalls += 1;
    return [this.frame, this.childFrame];
  }

  override async ariaSnapshotJSON(): Promise<unknown> {
    this.ariaCalls += 1;
    return [{ role: "main", children: [{ role: "iframe", name: "THIRD_PARTY_MARKER" }] }];
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    let set = this.eventListeners.get(event);
    if (!set) {
      set = new Set();
      this.eventListeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    this.eventListeners.get(event)?.delete(listener);
    return this;
  }

  async goto(url: string): Promise<void> {
    this.gotoCalls += 1;
    this.setUrl(url);
    for (const listener of [...(this.eventListeners.get("framenavigated") ?? [])]) {
      listener(this.frame);
    }
  }
}

class SyntheticMainDocumentDriver extends SyntheticDriver {
  readonly mainDocumentCapabilities = NATIVE_MAIN_DOCUMENT_CAPABILITIES;
  readonly #mainPolicy: NormalizedNativePolicy;
  readMainDocumentCalls = 0;
  #counter = 0;

  constructor(policy: NormalizedNativePolicy) {
    super();
    this.#mainPolicy = policy;
  }

  override createPage(identity: string): SyntheticPage {
    return new SyntheticMainDocumentPage(identity);
  }

  override async createFreshPage(): Promise<{ page: NativePageHandle; identity: string }> {
    this.#counter += 1;
    const identity = `synthetic_pwpage_${this.#counter}`;
    const page = this.createPage(identity) as SyntheticMainDocumentPage;
    this.identities.set(page, identity);
    this.pages.push(page);
    return { page, identity };
  }

  verifyMainDocument(
    page: NativePageHandle,
    options: { allowBlank?: boolean } = {},
  ): DriverOperationResult {
    const identity = this.identities.get(page);
    if (!identity || this.verifyPage(page, identity) !== true) {
      return { status: "blocked", code: "ownership_lost" };
    }
    const synthetic = page as unknown as SyntheticMainDocumentPage;
    const pageUrl = synthetic.url();
    const mainUrl = synthetic.mainFrame().url();
    if (options.allowBlank === true && pageUrl === "about:blank" && mainUrl === "about:blank") {
      return { status: "ok" };
    }
    if (
      !evaluateMainDocumentUrl(this.#mainPolicy, pageUrl).allowed ||
      !evaluateMainDocumentUrl(this.#mainPolicy, mainUrl).allowed ||
      pageUrl !== mainUrl
    ) {
      return { status: "blocked", code: "policy_denied" };
    }
    return { status: "ok" };
  }

  async readMainDocument(
    page: NativePageHandle,
    options: { url?: string; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    this.readMainDocumentCalls += 1;
    if (options.signal?.aborted) return { status: "cancelled" };
    const synthetic = page as unknown as SyntheticMainDocumentPage;
    let navigated = false;
    if (options.url !== undefined) {
      if (!evaluateMainDocumentUrl(this.#mainPolicy, options.url).allowed) {
        return { status: "blocked", code: "policy_denied" };
      }
      await synthetic.goto(options.url);
      navigated = true;
    }
    const verification = this.verifyMainDocument(page);
    if (verification.status !== "ok") {
      return { status: "blocked", code: verification.code ?? "policy_denied" };
    }
    try {
      const extraction = await readMainDocumentFrame(synthetic.mainFrame(), this.#mainPolicy, {
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return {
        status: "ok",
        url: extraction.url,
        text: extraction.text,
        links: extraction.links,
        truncated: extraction.truncated,
        navigated,
      };
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "unexpected_error";
      if (code === "cancelled") return { status: "cancelled" };
      if (code === "policy_denied" || code === "ownership_lost") {
        return { status: "blocked", code };
      }
      return { status: "failed", code };
    }
  }
}

function isToolResultMessage(value: unknown, toolName: string): value is {
  role: "toolResult";
  toolName: string;
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { role?: unknown }).role === "toolResult" &&
    (value as { toolName?: unknown }).toolName === toolName
  );
}

function lastToolResultText(session: unknown, toolName: string): string {
  const messages = (session as { state?: { messages?: unknown[] } }).state?.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isToolResultMessage(message, toolName)) continue;
    const text = (message.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join(" ");
    return text;
  }
  return "";
}

interface ChildScenarioConfig {
  scenario:
    | "active"
    | "paused"
    | "main-document"
    | "bounded-actions"
    | "invalid-policy"
    | "unsupported-capability"
    | "activation-fail";
}

async function countFiles(root: string): Promise<number> {
  let count = 0;
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) count += await countFiles(full);
    else count += 1;
  }
  return count;
}

async function runSdkChildScenario(config: ChildScenarioConfig): Promise<Record<string, unknown>> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-native-child-sdk-")));
  const work = path.join(root, "work");
  const agentDir = path.join(root, "agent");
  await mkdir(work, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  try {
    const scenario = config.scenario;
    const policy =
      scenario === "invalid-policy"
        ? {
            capabilities: ["navigate", "snapshot"],
            allowedOrigins: ["https://fixture.invalid"],
          }
        : scenario === "unsupported-capability"
          ? {
              capabilities: ["navigate", "history"],
              allowedOrigins: ["https://fixture.invalid"],
              enforcementMode: "action-content",
            }
          : scenario === "main-document"
            ? MAIN_DOCUMENT_POLICY
            : scenario === "bounded-actions"
              ? BOUNDED_ACTION_POLICY
              : ACTION_CONTENT_POLICY;

    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
    });
    const faux = fauxProvider({
      provider: "native-child-mock",
      api: "native-child-mock-api",
      models: [
        {
          id: "mock-model",
          name: "Mock Native Child Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        },
      ],
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const model = modelRuntime.getModel("native-child-mock", "mock-model");
    if (!model) throw new Error("mock model missing");

    let openCount = 0;
    let detachCalls = 0;
    let disposeCalls = 0;
    const resourcesRef: {
      driver: SyntheticDriver | SyntheticMainDocumentDriver | null;
      engine: NativeSessionEngine | null;
      session: NativeSession | null;
    } = { driver: null, engine: null, session: null };
    const cleanupReports: NativeChildShutdownReport[] = [];
    const blockedMessages: string[] = [];

    const extension = createNativeChildExtension({
      agent: fixtureAgent(),
      policy,
      shutdownTimeoutMs: 250,
      detachTimeoutMs: 250,
      async openResources(_agent, validatedPolicy) {
        openCount += 1;
        if (scenario === "activation-fail") {
          throw new Error("RAW_SECRET_ACTIVATION_DETAIL");
        }
        const createdDriver =
          scenario === "main-document"
            ? new SyntheticMainDocumentDriver(validatedPolicy)
            : new SyntheticDriver();
        const createdEngine = new NativeSessionEngine({ driver: createdDriver });
        const createdSession = await createdEngine.createSession({ policy: validatedPolicy });
        resourcesRef.driver = createdDriver;
        resourcesRef.engine = createdEngine;
        resourcesRef.session = createdSession;
        return {
          session: createdSession,
          async detach(options?: { timeoutMs?: number }) {
            detachCalls += 1;
            if (options?.timeoutMs !== 250) throw new Error("unexpected detach timeout");
          },
          dispose() {
            disposeCalls += 1;
            createdEngine.dispose();
          },
        };
      },
      onCleanup(report) {
        cleanupReports.push(report);
      },
      onActivationBlocked(message) {
        blockedMessages.push(message);
      },
    });

    const resourceLoader = new DefaultResourceLoader({
      cwd: work,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      disabledBuiltinExtensions: ["mcp", "codemode", "tool_search"],
      extensionFactories: [extension],
    });
    await resourceLoader.reload();
    const extensionErrors = resourceLoader
      .getExtensions()
      .errors.map((entry) => entry.error.slice(0, 128));
    const sessionManager = SessionManager.inMemory(work);
    const created = await createAgentSession({
      cwd: work,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel: "off",
      resourceLoader,
      sessionManager,
      settingsManager,
      noTools: "builtin",
      sessionStartEvent: { type: "session_start", reason: "startup" },
    });
    const session = created.session;
    const activeToolsBeforeBind = [...session.getActiveToolNames()].sort();
    await session.bindExtensions({});
    const activeToolsAfterBind = [...session.getActiveToolNames()].sort();
    const registeredNames = session.extensionRunner
      .getAllRegisteredTools()
      .map((tool) => tool.definition.name)
      .sort();
    const sessionPersisted = sessionManager.isPersisted();
    const sessionFileIsNull = sessionManager.getSessionFile() === undefined;

    const toolEvents: Array<Record<string, unknown>> = [];
    let rawResultLeak = false;
    let thirdPartyMarkerLeak = false;
    let eventsUnsubscribe: (() => void) | null = null;
    if (
      scenario === "active" ||
      scenario === "paused" ||
      scenario === "main-document" ||
      scenario === "bounded-actions"
    ) {
      eventsUnsubscribe = session.subscribe((event: any) => {
        if (event?.type !== "tool_execution_end") return;
        const result = event.result;
        const details = result && typeof result === "object" ? result.details : undefined;
        const error = details && typeof details === "object" ? details.error : undefined;
        const contentText =
          result && Array.isArray(result.content)
            ? result.content
                .filter((block: any) => block?.type === "text" && typeof block.text === "string")
                .map((block: any) => block.text)
                .join(" ")
            : "";
        if (contentText.includes("RAW_SECRET")) rawResultLeak = true;
        if (contentText.includes("THIRD_PARTY_MARKER")) thirdPartyMarkerLeak = true;
        toolEvents.push({
          toolName: typeof event.toolName === "string" ? event.toolName : null,
          isError: event.isError === true || result?.isError === true,
          status: typeof details?.status === "string" ? details.status : null,
          code: typeof error?.code === "string" ? error.code : null,
          operation: typeof details?.operation === "string" ? details.operation : null,
          scope: typeof details?.scope === "string" ? details.scope : null,
          linkCount: Array.isArray(details?.links) ? details.links.length : null,
          bytes: typeof details?.bytes === "number" ? details.bytes : null,
          truncated: typeof details?.truncated === "boolean" ? details.truncated : null,
          ref: typeof details?.ref === "string" ? details.ref : null,
          state: typeof details?.state === "string" ? details.state : null,
        });
      });
    }

    async function promptTool(name: string, args: Record<string, any>): Promise<void> {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }),
        fauxAssistantMessage("step-complete"),
      ]);
      await session.prompt("synthetic step");
    }

    let snapshotRef: string | null = null;
    if (scenario === "active") {
      await promptTool("browser_open", { url: "https://fixture.invalid/form" });
      await promptTool("browser_open", {
        url: "https://denied.invalid/secret?token=RAW_SECRET_URL",
      });
      await promptTool("browser_snapshot", { maxBytes: 8192 });
      const snapshotText = lastToolResultText(session, "browser_snapshot");
      const incrementLine = snapshotText
        .split("\n")
        .find((line) => line.includes('button "Increment"'));
      const match = /\[ref=(r[0-9]+)\]/.exec(incrementLine ?? "");
      snapshotRef = match?.[1] ?? null;
      if (!snapshotRef) throw new Error("snapshot ref missing");
      await promptTool("browser_click", { ref: snapshotRef });
      await promptTool("browser_click", { ref: snapshotRef });
      await promptTool("browser_type", { ref: snapshotRef, text: "synthetic" });
    } else if (scenario === "paused") {
      if (!resourcesRef.session) throw new Error("session not active");
      await resourcesRef.session.pause();
      await promptTool("browser_open", { url: "https://fixture.invalid/paused" });
    } else if (scenario === "main-document") {
      await promptTool("browser_read_main_document", { url: "https://fixture.invalid/doc" });
      await promptTool("browser_read_main_document", {
        url: "https://denied.invalid/secret?token=RAW_SECRET_URL",
      });
      await promptTool("browser_read_main_document", { selector: "#RAW_SECRET_SELECTOR" });
      await promptTool("browser_click", { ref: "r1" });
    } else if (scenario === "bounded-actions") {
      const activePage = resourcesRef.driver?.pages[0];
      if (!activePage || !resourcesRef.session) throw new Error("bounded fixture page missing");
      await promptTool("browser_open", { url: "https://fixture.invalid/form" });
      await promptTool("browser_snapshot", { maxBytes: 8192 });
      const snapshotText = lastToolResultText(session, "browser_snapshot");
      const incrementLine = snapshotText
        .split("\n")
        .find((line) => line.includes('button "Increment"'));
      const match = /\[ref=(r[0-9]+)\]/.exec(incrementLine ?? "");
      snapshotRef = match?.[1] ?? null;
      if (!snapshotRef) throw new Error("snapshot ref missing");
      await promptTool("browser_wait", { ref: snapshotRef, state: "visible", timeoutMs: 250 });
      await promptTool("browser_wait", { state: "visible" });
      await promptTool("browser_wait", { ref: "r99999", state: "visible" });
      activePage.setUrl("https://denied.invalid/race?token=RAW_SECRET_URL");
      await promptTool("browser_wait", { ref: snapshotRef });
      activePage.setUrl("https://fixture.invalid/form");
      await promptTool("browser_snapshot", { maxBytes: 8192 });
      const secondText = lastToolResultText(session, "browser_snapshot");
      const secondLine = secondText
        .split("\n")
        .find((line) => line.includes('button "Increment"'));
      const secondRef = /\[ref=(r[0-9]+)\]/.exec(secondLine ?? "")?.[1] ?? null;
      if (!secondRef) throw new Error("second snapshot ref missing");
      await promptTool("browser_scroll", { ref: secondRef, timeoutMs: 200 });
      await promptTool("browser_scroll", {});
      await promptTool("browser_scroll", { ref: secondRef, deltaY: 100 });
      await promptTool("browser_wait", { ref: secondRef, state: "visible" });
      await promptTool("browser_press", { ref: secondRef, key: "PageDown" });
      await promptTool("browser_snapshot", { maxBytes: 8192 });
      const thirdText = lastToolResultText(session, "browser_snapshot");
      const thirdLine = thirdText
        .split("\n")
        .find((line) => line.includes('button "Increment"'));
      const thirdRef = /\[ref=(r[0-9]+)\]/.exec(thirdLine ?? "")?.[1] ?? null;
      if (!thirdRef) throw new Error("third snapshot ref missing");
      await resourcesRef.session.pause();
      await promptTool("browser_wait", { ref: thirdRef });
      await promptTool("browser_scroll", { ref: thirdRef });
      await resourcesRef.session.resume();
      await promptTool("browser_wait", { ref: thirdRef });
      await promptTool("browser_snapshot", { maxBytes: 8192 });
      const fourthText = lastToolResultText(session, "browser_snapshot");
      const fourthLine = fourthText
        .split("\n")
        .find((line) => line.includes('button "Increment"'));
      const fourthRef = /\[ref=(r[0-9]+)\]/.exec(fourthLine ?? "")?.[1] ?? null;
      if (!fourthRef) throw new Error("fourth snapshot ref missing");
      activePage.waitTimedOut = true;
      await promptTool("browser_wait", { ref: fourthRef, timeoutMs: 20 });
      activePage.waitTimedOut = false;
    }

    if (eventsUnsubscribe) eventsUnsubscribe();

    // Emit the real Pi shutdown event twice to verify single cleanup, no replay.
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });

    const activeDriver = resourcesRef.driver;
    const page = activeDriver?.pages[0] ?? null;
    const mainDocumentPage =
      scenario === "main-document" ? (page as unknown as SyntheticMainDocumentPage | null) : null;
    const mainDocumentDriver =
      scenario === "main-document"
        ? (activeDriver as unknown as SyntheticMainDocumentDriver | null)
        : null;
    const report = cleanupReports[0] ?? null;
    const tempFileCount = await countFiles(root);
    const summary = {
      ok: true,
      scenario,
      openCount,
      detachCalls,
      disposeCalls,
      cleanupReportCount: cleanupReports.length,
      report,
      blockedMessages,
      activeToolsBeforeBind,
      activeToolsAfterBind,
      registeredNames,
      extensionErrors,
      sessionPersisted,
      sessionFileIsNull,
      mockProviderCalls: faux.state.callCount,
      rawResultLeak,
      thirdPartyMarkerLeak,
      toolEvents,
      snapshotRefFound: snapshotRef !== null,
      driver: activeDriver
        ? {
            navigateCalls: activeDriver.navigateCalls,
            pageCount: activeDriver.pages.length,
            snapshotCalls: page?.snapshotCalls ?? 0,
            clickCount: page?.clickCount ?? 0,
            closeCalls: page?.closeCalls ?? 0,
            closed: page?.closed ?? false,
            fillCount: page?.fillCount ?? 0,
            waitCount: page?.waitCount ?? 0,
            scrollCount: page?.scrollCount ?? 0,
            pressCount: page?.pressCount ?? 0,
            mouseWheelCalls: page?.mouseWheelCalls ?? 0,
            pageKeyPresses: page?.pageKeyPresses ?? 0,
            readMainDocumentCalls: mainDocumentDriver?.readMainDocumentCalls ?? 0,
            gotoCalls: mainDocumentPage?.gotoCalls ?? 0,
            framesCalls: mainDocumentPage?.framesCalls ?? 0,
            childLocatorCalls: mainDocumentPage?.childFrame.locatorCalls ?? 0,
            ariaCalls: mainDocumentPage?.ariaCalls ?? 0,
          }
        : null,
      tempFileCount,
      envHasInteractiveChildMarker: process.env.PI_INTERACTIVE_SUBAGENT !== undefined,
      envHasApiKey: Object.keys(process.env).some((key) =>
        /(?:API_KEY|TOKEN)$/.test(key),
      ),
      sessionResourceState: resourcesRef.session?.state ?? null,
      engineDisposed: resourcesRef.engine !== null && disposeCalls > 0,
    };
    session.dispose();
    return summary;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runSdkChildFromStdin(): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChildScenarioConfig;
  if (!parsed || typeof parsed !== "object" || typeof parsed.scenario !== "string") {
    return { ok: false, code: "invalid_child_config" };
  }
  return await runSdkChildScenario(parsed);
}

function runSdkSubprocess(
  scenario: ChildScenarioConfig["scenario"],
): Promise<{ result: Record<string, unknown>; stdout: string; stderr: string }> {
  return new Promise(async (resolve, reject) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-native-child-spawn-")));
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      LANG: "C",
      LC_ALL: "C",
      PI_OFFLINE: "1",
      [CHILD_MODE_ENV]: CHILD_MODE_VALUE,
    };
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      rm(root, { recursive: true, force: true }).finally(() => reject(new Error("sdk child timed out")));
    }, 20_000);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 131_072) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 32_768) stderr = stderr.slice(0, 32_768);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rm(root, { recursive: true, force: true }).finally(() => reject(error));
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rm(root, { recursive: true, force: true }).finally(() => {
        if (code !== 0) {
          reject(new Error(`sdk child exited code=${String(code)} signal=${String(signal)}`));
          return;
        }
        try {
          const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
          const last = lines[lines.length - 1] ?? "";
          const result = JSON.parse(last) as Record<string, unknown>;
          resolve({ result, stdout, stderr });
        } catch {
          reject(new Error("sdk child output was not valid JSON"));
        }
      });
    });
    child.stdin.end(JSON.stringify({ scenario }));
  });
}

function fakeNativeSession(options: {
  state?: NativeSession["state"];
  closeImpl?: () => Promise<{ sessionId: string; closed: number; alreadyClosed: number; failed: number; lost: number; unclosedTabIds: readonly string[]; unconfirmed: boolean; cancelled: boolean }>;
  ownedTabsState?: "open" | "closed";
} = {}) {
  let state: NativeSession["state"] = options.state ?? "active";
  const closeCalls: Array<void> = [];
  const session = {
    id: "sess_synthetic",
    backend: "native" as const,
    get state(): NativeSession["state"] {
      return state;
    },
    activeTabId: "tab_synthetic",
    policy: {
      capabilities: ["navigate", "frames", "snapshot", "click"],
      allowedOrigins: ["https://fixture.invalid"],
      blockedOrigins: [],
      allowedSchemes: ["https"],
      maxOutputBytes: 16384,
      enforcementMode: "action-content",
    },
    snapshots: {},
    ownedTabs() {
      return [
        {
          id: "tab_synthetic",
          sessionId: "sess_synthetic",
          state: options.ownedTabsState ?? "open",
          generation: 0,
          openerTabId: null,
        },
      ];
    },
    async close() {
      closeCalls.push(undefined);
      if (options.closeImpl) return await options.closeImpl();
      state = "closed";
      return {
        sessionId: "sess_synthetic",
        closed: 1,
        alreadyClosed: 0,
        failed: 0,
        lost: 0,
        unclosedTabIds: [],
        unconfirmed: false,
        cancelled: false,
      };
    },
    async navigate() { throw new Error("not used"); },
    async back() { throw new Error("not used"); },
    async forward() { throw new Error("not used"); },
    async openTab() { throw new Error("not used"); },
    async closeTab() { throw new Error("not used"); },
    async selectTab() { throw new Error("not used"); },
    async snapshot() { throw new Error("not used"); },
    async continueSnapshot() { throw new Error("not used"); },
    async click() { throw new Error("not used"); },
    async type() { throw new Error("not used"); },
    async select() { throw new Error("not used"); },
    async press() { throw new Error("not used"); },
    async scroll() { throw new Error("not used"); },
    async wait() { throw new Error("not used"); },
    async screenshot() { throw new Error("not used"); },
    async pause() { state = "paused"; },
    async resume() { state = "active"; },
    boundOutput(content: unknown) {
      return { text: String(content), bytes: 0, originalBytes: 0, truncated: false, limitBytes: 16384 };
    },
  } as unknown as NativeSession;
  return {
    session,
    get closeCalls() {
      return closeCalls.length;
    },
  };
}

const IS_CHILD_MODE = process.env[CHILD_MODE_ENV] === CHILD_MODE_VALUE;

if (IS_CHILD_MODE) {
  try {
    const result = await runSdkChildFromStdin();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(0);
  } catch (error) {
    const code =
      error instanceof NativeSessionError
        ? error.code
        : error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "child_failed";
    process.stdout.write(`${JSON.stringify({ ok: false, code })}\n`);
    process.exit(0);
  }
} else {
  test("validates explicit action-content policy and permits only explicitly granted tools", () => {
    const valid = validateNativeChildPolicy(ACTION_CONTENT_POLICY);
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.policy.enforcementMode, "action-content");
      assert.deepEqual([...valid.policy.capabilities], [
        "navigate",
        "frames",
        "snapshot",
        "click",
      ]);
    }

    const strictOmitted = {
      capabilities: ["navigate", "snapshot"],
      allowedOrigins: ["https://fixture.invalid"],
    };
    const strict = validateNativeChildPolicy(strictOmitted);
    assert.equal(strict.ok, false);
    assert.equal(strict.ok ? null : strict.code, "unsupported_enforcement");

    const explicitPreRequest = validateNativeChildPolicy({
      ...strictOmitted,
      enforcementMode: "pre-request",
    });
    assert.equal(explicitPreRequest.ok, false);
    assert.equal(explicitPreRequest.ok ? null : explicitPreRequest.code, "unsupported_enforcement");

    const unsupported = validateNativeChildPolicy({
      ...ACTION_CONTENT_POLICY,
      capabilities: ["navigate", "history"],
    });
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.ok ? null : unsupported.code, "unsupported_capability");

    const invalid = validateNativeChildPolicy({ capabilities: "navigate" });
    assert.equal(invalid.ok, false);

    const pressSupported = validateNativeChildPolicy({
      ...ACTION_CONTENT_POLICY,
      capabilities: ["navigate", "press"],
    });
    assert.equal(pressSupported.ok, true);
    if (pressSupported.ok) {
      assert.deepEqual([...pressSupported.policy.capabilities], ["navigate", "press"]);
    }
    assert.deepEqual(permittedNativeChildToolNames({
      ...ACTION_CONTENT_POLICY,
      capabilities: ["snapshot", "press"],
    }), [
      "browser_snapshot",
      "browser_press",
    ]);

    assert.deepEqual(
      permittedNativeChildToolNames(ACTION_CONTENT_POLICY),
      ["browser_open", "browser_snapshot", "browser_click"],
    );
    assert.deepEqual(permittedNativeChildToolNames({
      ...ACTION_CONTENT_POLICY,
      capabilities: ["snapshot", "type", "select", "screenshot"],
    }), [
      "browser_snapshot",
      "browser_type",
      "browser_select",
      "browser_screenshot",
    ]);
    assert.deepEqual(permittedNativeChildToolNames({
      ...ACTION_CONTENT_POLICY,
      capabilities: ["snapshot", "wait", "scroll"],
    }), [
      "browser_snapshot",
      "browser_wait",
      "browser_scroll",
    ]);
    assert.deepEqual(permittedNativeChildToolNames(strictOmitted), []);
    assert.equal(Object.keys(NATIVE_CHILD_TOOL_CAPABILITIES).includes("browser_back"), false);
    assert.equal(NATIVE_CHILD_TOOL_NAMES.includes("browser_back" as never), false);
    assert.equal(Object.keys(NATIVE_CHILD_TOOL_CAPABILITIES).includes("browser_press"), true);
    assert.equal(NATIVE_CHILD_TOOL_NAMES.includes("browser_press" as never), true);
  });

  test("resource dependencies refuse invalid policy before opening and redact activation failures", async () => {
    let opens = 0;
    const deps = createNativeChildResourceDependencies({
      policy: {
        capabilities: ["navigate", "snapshot"],
        allowedOrigins: ["https://fixture.invalid"],
      },
      async open() {
        opens += 1;
        throw new Error("RAW_SECRET_OPEN");
      },
    });
    const blocked = await deps.activate(fixtureAgent());
    assert.equal(blocked.status, "blocked");
    assert.equal(opens, 0);
    assert.ok(blocked.status === "blocked" && !blocked.error.includes("RAW_SECRET_OPEN"));
    assert.match(blocked.status === "blocked" ? blocked.error : "", /action-content/);

    const throwing = createNativeChildResourceDependencies({
      policy: ACTION_CONTENT_POLICY,
      async open() {
        opens += 1;
        throw new Error("RAW_SECRET_STARTUP");
      },
    });
    const failed = await throwing.activate(fixtureAgent());
    assert.equal(failed.status, "blocked");
    assert.equal(opens, 1);
    assert.equal(failed.status === "blocked" ? failed.error : null, "native child activation failed");
    assert.equal(JSON.stringify(failed).includes("RAW_SECRET_STARTUP"), false);
  });

  test("session handle bounds cleanup once, preserves paused tabs, detaches, disposes and redacts errors", async () => {
    const first = fakeNativeSession();
    let detachCalls = 0;
    let disposeCalls = 0;
    const cleanupReports: NativeChildShutdownReport[] = [];
    const handle = createNativeChildSessionHandle(
      {
        session: first.session,
        async detach(options) {
          detachCalls += 1;
          assert.equal(options?.timeoutMs, 100);
        },
        dispose() {
          disposeCalls += 1;
        },
      },
      {
        shutdownTimeoutMs: 100,
        detachTimeoutMs: 100,
        onCleanup(report) {
          cleanupReports.push(report);
        },
      },
    );
    await Promise.all([handle.shutdown("quit"), handle.shutdown("reload")]);
    await handle.shutdown("again");
    assert.equal(first.closeCalls, 1);
    assert.equal(detachCalls, 1);
    assert.equal(disposeCalls, 1);
    assert.equal(cleanupReports.length, 1);
    assert.equal(handle.report?.closeCompleted, true);
    assert.equal(handle.report?.cleanup?.closed, 1);
    assert.equal(handle.report?.cleanup?.unconfirmed, false);
    assert.equal(handle.report?.detachCompleted, true);
    assert.equal(handle.report?.disposed, true);
    assert.equal(handle.report?.reason, "quit");
    assert.deepEqual(handle.report?.errorCodes, []);

    // Unsafe reason is not copied into the report.
    const unsafe = fakeNativeSession();
    const unsafeHandle = createNativeChildSessionHandle(
      { session: unsafe.session, detach: async () => undefined, dispose: () => undefined },
      { shutdownTimeoutMs: 100, detachTimeoutMs: 100 },
    );
    await unsafeHandle.shutdown("RAW_SECRET reason");
    assert.equal(unsafeHandle.report?.reason, "shutdown");

    // Paused session: no close attempt, owned tab preserved, transport detached once.
    const paused = fakeNativeSession({
      state: "paused",
      closeImpl: async () => {
        throw new Error("close must not run while paused");
      },
    });
    let pausedDetach = 0;
    let pausedDispose = 0;
    const pausedHandle = createNativeChildSessionHandle(
      {
        session: paused.session,
        detach: async () => {
          pausedDetach += 1;
        },
        dispose: () => {
          pausedDispose += 1;
        },
      },
      { shutdownTimeoutMs: 100, detachTimeoutMs: 100 },
    );
    await pausedHandle.shutdown("quit");
    assert.equal(paused.closeCalls, 0);
    assert.equal(pausedHandle.report?.pausedPreserved, true);
    assert.equal(pausedHandle.report?.closeAttempted, false);
    assert.equal(pausedHandle.report?.cleanup, null);
    assert.equal(pausedDetach, 1);
    assert.equal(pausedDispose, 1);

    // Throwing close: redacted report, detach/dispose still attempted once.
    const throwing = fakeNativeSession({
      closeImpl: async () => {
        throw new Error("RAW_SECRET_CLOSE");
      },
    });
    let throwDetach = 0;
    const throwHandle = createNativeChildSessionHandle(
      {
        session: throwing.session,
        detach: async () => {
          throwDetach += 1;
        },
        dispose: () => undefined,
      },
      { shutdownTimeoutMs: 100, detachTimeoutMs: 100 },
    );
    await throwHandle.shutdown("quit");
    assert.equal(throwHandle.report?.closeAttempted, true);
    assert.equal(throwHandle.report?.closeCompleted, false);
    assert.equal(throwHandle.report?.cleanup?.unconfirmed, true);
    assert.equal(throwDetach, 1);
    assert.deepEqual(throwHandle.report?.errorCodes, ["unexpected_error"]);
    assert.equal(JSON.stringify(throwHandle.report).includes("RAW_SECRET_CLOSE"), false);

    // Hanging close is bounded; detach still runs and no replay happens.
    const hanging = fakeNativeSession({
      closeImpl: () => new Promise(() => undefined),
    });
    let hangDetach = 0;
    const hangHandle = createNativeChildSessionHandle(
      {
        session: hanging.session,
        detach: async () => {
          hangDetach += 1;
        },
        dispose: () => undefined,
      },
      { shutdownTimeoutMs: 30, detachTimeoutMs: 30 },
    );
    const started = Date.now();
    await hangHandle.shutdown("quit");
    assert.ok(Date.now() - started < 1000);
    assert.equal(hangHandle.report?.closeCompleted, false);
    assert.equal(hangHandle.report?.cleanup?.unconfirmed, true);
    assert.equal(hangDetach, 1);
    assert.deepEqual(hangHandle.report?.errorCodes, ["timeout"]);

    // Throwing detach is redacted and does not prevent dispose.
    const detachFail = fakeNativeSession();
    let detachFailDispose = 0;
    const detachFailHandle = createNativeChildSessionHandle(
      {
        session: detachFail.session,
        detach: async () => {
          throw new NativeSessionError("connection_unavailable", "detach failed");
        },
        dispose: () => {
          detachFailDispose += 1;
        },
      },
      { shutdownTimeoutMs: 100, detachTimeoutMs: 100 },
    );
    await detachFailHandle.shutdown("quit");
    assert.equal(detachFailHandle.report?.detachCompleted, false);
    assert.equal(detachFailHandle.report?.disposed, true);
    assert.deepEqual(detachFailHandle.report?.errorCodes, ["connection_unavailable"]);
    assert.equal(detachFailDispose, 1);
  });

  test("failed Playwright resource activation detaches the owned connection without fallback", async () => {
    let detachCalls = 0;
    const connection = {
      state: "active",
      browser: {
        contexts() {
          return [];
        },
      },
      async detach() {
        detachCalls += 1;
      },
    } as unknown as NativeBrowserConnection;
    await assert.rejects(
      () =>
        openPlaywrightNativeChildResources(ACTION_CONTENT_POLICY, {
          async connect() {
            return connection;
          },
        }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        (error as { code?: unknown }).code === "connection_unavailable",
    );
    assert.equal(detachCalls, 1);
  });

  test("Playwright child extension helper fails closed before registering tools on invalid context", async () => {
    let connectCalls = 0;
    let detachCalls = 0;
    const blocked: string[] = [];
    const extension = createNativeChildPlaywrightExtension({
      agent: fixtureAgent(),
      policy: ACTION_CONTENT_POLICY,
      shutdownTimeoutMs: 100,
      detachTimeoutMs: 100,
      onActivationBlocked(message) {
        blocked.push(message);
      },
      async connect() {
        connectCalls += 1;
        return {
          state: "active",
          browser: {
            contexts() {
              return [];
            },
          },
          async detach() {
            detachCalls += 1;
          },
        } as unknown as NativeBrowserConnection;
      },
    });
    const handlers = new Map<string, (event: any, ctx: any) => Promise<void> | void>();
    const tools = new Map<string, { name: string }>();
    const fakePi = {
      on(event: string, handler: (event: any, ctx: any) => Promise<void> | void) {
        handlers.set(event, handler);
      },
      registerTool(definition: { name: string }) {
        tools.set(definition.name, definition);
      },
    } as unknown as ExtensionAPI;
    extension(fakePi);
    assert.equal(connectCalls, 0);
    assert.equal(tools.size, 0);
    await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, { hasUI: false });
    assert.equal(connectCalls, 1);
    assert.equal(detachCalls, 1);
    assert.equal(tools.size, 0);
    assert.equal(blocked.length, 1);
    assert.match(blocked[0] ?? "", /connection_unavailable/);
    assert.equal(JSON.stringify(blocked).includes("RAW"), false);
    await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, {});
    assert.equal(tools.size, 0);
  });

  test("isolated Pi SDK child process drives permitted tools, blocks ungranted tools and drains once", async () => {
    const { result, stdout, stderr } = await runSdkSubprocess("active");
    assert.equal(stderr, "");
    assert.equal(stdout.includes("RAW_SECRET"), false);
    assert.equal(result.ok, true);
    assert.equal(result.extensionErrors instanceof Array ? result.extensionErrors.length : -1, 0);
    assert.deepEqual(result.activeToolsBeforeBind, []);
    assert.deepEqual(result.activeToolsAfterBind, [
      "browser_click",
      "browser_open",
      "browser_snapshot",
    ]);
    assert.deepEqual(result.registeredNames, [
      "browser_click",
      "browser_open",
      "browser_snapshot",
    ]);
    assert.equal(result.openCount, 1);
    assert.equal(result.sessionPersisted, false);
    assert.equal(result.sessionFileIsNull, true);
    assert.equal(result.tempFileCount, 0);
    assert.equal(result.envHasInteractiveChildMarker, false);
    assert.equal(result.envHasApiKey, false);
    assert.ok(typeof result.mockProviderCalls === "number" && result.mockProviderCalls >= 8);
    assert.equal(result.snapshotRefFound, true);
    assert.equal(result.rawResultLeak, false);
    const driver = result.driver as Record<string, unknown>;
    assert.equal(driver.navigateCalls, 1, "denied navigation must not reach the driver");
    assert.equal(driver.snapshotCalls, 1);
    assert.equal(driver.clickCount, 1, "stale click and ungranted tools must not dispatch");
    assert.equal(driver.fillCount, 0);
    assert.equal(driver.pageCount, 1);
    assert.equal(driver.closeCalls, 1);
    assert.equal(driver.closed, true);
    const events = result.toolEvents as Array<Record<string, unknown>>;
    const names = events.map((entry) => entry.toolName);
    assert.deepEqual(names, [
      "browser_open",
      "browser_open",
      "browser_snapshot",
      "browser_click",
      "browser_click",
      "browser_type",
    ]);
    assert.equal(events[0]?.isError, false);
    assert.equal(events[0]?.operation, "browser_open");
    assert.equal(events[1]?.isError, true);
    assert.equal(events[1]?.code, "policy_denied");
    assert.equal(events[2]?.isError, false);
    assert.equal(events[2]?.operation, "browser_snapshot");
    assert.equal(events[3]?.isError, false);
    assert.equal(events[3]?.operation, "browser_click");
    assert.equal(events[4]?.isError, true);
    assert.equal(events[4]?.code, "stale_ref");
    assert.equal(events[5]?.isError, true, "ungranted browser_type tool is absent");
    assert.equal(result.cleanupReportCount, 1);
    assert.equal(result.detachCalls, 1);
    assert.equal(result.disposeCalls, 1);
    assert.deepEqual(result.blockedMessages, []);
    const report = result.report as Record<string, unknown>;
    assert.equal(report.pausedPreserved, false);
    assert.equal(report.closeAttempted, true);
    assert.equal(report.closeCompleted, true);
    assert.equal(report.detachCompleted, true);
    assert.equal(report.disposed, true);
    const cleanup = report.cleanup as Record<string, unknown>;
    assert.equal(cleanup.closed, 1);
    assert.equal(cleanup.unconfirmed, false);
    assert.equal(result.sessionResourceState, "closed");
    assert.equal(result.engineDisposed, true);
  });

  test("isolated Pi SDK child dispatch reads the main document with only the read tool", async () => {
    const { result, stdout, stderr } = await runSdkSubprocess("main-document");
    assert.equal(stderr, "");
    assert.equal(stdout.includes("RAW_SECRET"), false);
    assert.equal(result.ok, true);
    assert.equal(result.thirdPartyMarkerLeak, false);
    assert.deepEqual(result.activeToolsBeforeBind, []);
    assert.deepEqual(result.activeToolsAfterBind, ["browser_read_main_document"]);
    assert.deepEqual(result.registeredNames, ["browser_read_main_document"]);
    assert.equal(result.openCount, 1);
    assert.equal(result.sessionPersisted, false);
    assert.equal(result.sessionFileIsNull, true);
    assert.equal(result.tempFileCount, 0);
    assert.equal(result.rawResultLeak, false);
    const driver = result.driver as Record<string, unknown>;
    assert.equal(driver.readMainDocumentCalls, 1, "denied and malformed calls never dispatch");
    assert.equal(driver.gotoCalls, 1);
    assert.equal(driver.framesCalls, 0, "child frames are never enumerated");
    assert.equal(driver.childLocatorCalls, 0, "third-party frame is never read");
    assert.equal(driver.ariaCalls, 0, "AI snapshots with iframe content are never used");
    assert.equal(driver.closeCalls, 1);
    assert.equal(driver.closed, true);
    const events = result.toolEvents as Array<Record<string, unknown>>;
    assert.deepEqual(
      events.map((entry) => entry.toolName),
      [
        "browser_read_main_document",
        "browser_read_main_document",
        "browser_read_main_document",
        "browser_click",
      ],
    );
    assert.equal(events[0]?.isError, false);
    assert.equal(events[0]?.operation, "browser_read_main_document");
    assert.equal(events[0]?.scope, "main-document-only");
    assert.equal(events[0]?.linkCount, 1);
    assert.equal(typeof events[0]?.bytes === "number" && (events[0]?.bytes as number) <= 4_096, true);
    assert.equal(events[0]?.truncated, false);
    assert.equal(events[1]?.isError, true);
    assert.equal(events[1]?.code, "policy_denied");
    assert.equal(events[2]?.isError, true);
    assert.equal(events[2]?.code, "invalid_configuration");
    assert.equal(events[3]?.isError, true, "interaction tools are absent in main-document mode");
    assert.equal(result.cleanupReportCount, 1);
    assert.equal(result.detachCalls, 1);
    assert.equal(result.disposeCalls, 1);
    assert.deepEqual(result.blockedMessages, []);
    const report = result.report as Record<string, unknown>;
    assert.equal(report.closeAttempted, true);
    assert.equal(report.closeCompleted, true);
    assert.equal(report.detachCompleted, true);
    const cleanup = report.cleanup as Record<string, unknown>;
    assert.equal(cleanup.closed, 1);
    assert.equal(cleanup.unconfirmed, false);
    assert.equal(result.sessionResourceState, "closed");
  });

  test("isolated Pi SDK child drives granted wait/scroll through the real engine and denies implicit or unsafe actions", async () => {
    const { result, stdout, stderr } = await runSdkSubprocess("bounded-actions");
    assert.equal(stderr, "");
    assert.equal(stdout.includes("RAW_SECRET"), false);
    assert.equal(result.ok, true);
    assert.deepEqual(result.activeToolsBeforeBind, []);
    assert.deepEqual(result.activeToolsAfterBind, [
      "browser_open",
      "browser_scroll",
      "browser_snapshot",
      "browser_wait",
    ]);
    assert.deepEqual(result.registeredNames, [
      "browser_open",
      "browser_scroll",
      "browser_snapshot",
      "browser_wait",
    ]);
    assert.equal(result.openCount, 1);
    assert.equal(result.sessionPersisted, false);
    assert.equal(result.sessionFileIsNull, true);
    assert.equal(result.tempFileCount, 0);
    assert.equal(result.rawResultLeak, false);
    const driver = result.driver as Record<string, unknown>;
    assert.equal(driver.navigateCalls, 1, "denied navigation must not reach the driver");
    assert.equal(driver.snapshotCalls, 4);
    assert.equal(driver.waitCount, 2, "wait dispatches once on success and once on timeout only");
    assert.equal(driver.scrollCount, 1, "scroll dispatches once only with a current ref");
    assert.equal(driver.pressCount, 0);
    assert.equal(driver.mouseWheelCalls, 0, "action/content scroll never uses global mouse wheel");
    assert.equal(driver.pageKeyPresses, 0, "ungranted browser_press is absent and never dispatches");
    assert.equal(driver.pageCount, 1);
    assert.equal(driver.closeCalls, 1);
    assert.equal(driver.closed, true);

    const events = result.toolEvents as Array<Record<string, unknown>>;
    assert.deepEqual(
      events.map((entry) => entry.toolName),
      [
        "browser_open",
        "browser_snapshot",
        "browser_wait",
        "browser_wait",
        "browser_wait",
        "browser_wait",
        "browser_snapshot",
        "browser_scroll",
        "browser_scroll",
        "browser_scroll",
        "browser_wait",
        "browser_press",
        "browser_snapshot",
        "browser_wait",
        "browser_scroll",
        "browser_wait",
        "browser_snapshot",
        "browser_wait",
      ],
    );
    assert.equal(events[0]?.isError, false);
    assert.equal(events[1]?.isError, false);
    assert.equal(events[2]?.isError, false);
    assert.equal(events[2]?.operation, "browser_wait");
    assert.equal(events[2]?.state, "visible");
    assert.equal(events[3]?.isError, true);
    assert.equal(events[3]?.code, null, "missing required ref is rejected before tool dispatch");
    assert.equal(events[4]?.isError, true);
    assert.equal(events[4]?.code, "stale_ref", "unknown ref is rejected");
    assert.equal(events[5]?.isError, true);
    assert.equal(events[5]?.code, "policy_denied", "origin race rejects wait before dispatch");
    assert.equal(events[6]?.isError, false);
    assert.equal(events[7]?.isError, false);
    assert.equal(events[7]?.operation, "browser_scroll");
    assert.equal(typeof events[7]?.ref, "string");
    assert.equal(events[8]?.isError, true);
    assert.equal(events[8]?.code, "invalid_configuration", "missing scroll ref is rejected");
    assert.equal(events[9]?.isError, true);
    assert.equal(events[9]?.code, "invalid_configuration", "wheel delta is rejected in action/content mode");
    assert.equal(events[10]?.isError, true);
    assert.equal(events[10]?.code, "stale_ref", "scroll invalidated the old ref");
    assert.equal(events[11]?.isError, true, "browser_press is absent without a supported safe capability");
    assert.equal(events[12]?.isError, false);
    assert.equal(events[13]?.isError, true);
    assert.equal(events[13]?.code, "policy_denied", "paused session denies wait before dispatch");
    assert.equal(events[14]?.isError, true);
    assert.equal(events[14]?.code, "policy_denied", "paused session denies scroll before dispatch");
    assert.equal(events[15]?.isError, true);
    assert.equal(events[15]?.code, "stale_ref", "handback requires a fresh snapshot");
    assert.equal(events[16]?.isError, false);
    assert.equal(events[17]?.isError, true);
    assert.equal(events[17]?.code, "timeout", "bounded wait timeout is reported without replay");

    assert.equal(result.cleanupReportCount, 1);
    assert.equal(result.detachCalls, 1);
    assert.equal(result.disposeCalls, 1);
    assert.deepEqual(result.blockedMessages, []);
    const report = result.report as Record<string, unknown>;
    assert.equal(report.pausedPreserved, false);
    assert.equal(report.closeAttempted, true);
    assert.equal(report.closeCompleted, true);
    assert.equal(report.detachCompleted, true);
    assert.equal(report.disposed, true);
    const cleanup = report.cleanup as Record<string, unknown>;
    assert.equal(cleanup.closed, 1);
    assert.equal(cleanup.unconfirmed, false);
    assert.equal(result.sessionResourceState, "closed");
    assert.equal(result.engineDisposed, true);
  });

  test("isolated Pi SDK child preserves paused sessions on shutdown", async () => {
    const { result, stdout, stderr } = await runSdkSubprocess("paused");
    assert.equal(stderr, "");
    assert.equal(stdout.includes("RAW_SECRET"), false);
    assert.equal(result.ok, true);
    assert.deepEqual(result.activeToolsAfterBind, [
      "browser_click",
      "browser_open",
      "browser_snapshot",
    ]);
    assert.equal(result.snapshotRefFound, false);
    const driver = result.driver as Record<string, unknown>;
    assert.equal(driver.navigateCalls, 0, "paused tool call must be denied before dispatch");
    assert.equal(driver.clickCount, 0);
    assert.equal(driver.closeCalls, 0, "paused shutdown must not close owned tabs");
    assert.equal(driver.closed, false);
    const events = result.toolEvents as Array<Record<string, unknown>>;
    assert.equal(events.length, 1);
    assert.equal(events[0]?.toolName, "browser_open");
    assert.equal(events[0]?.isError, true);
    assert.equal(events[0]?.code, "policy_denied");
    assert.equal(result.cleanupReportCount, 1);
    assert.equal(result.detachCalls, 1);
    assert.equal(result.disposeCalls, 1);
    const report = result.report as Record<string, unknown>;
    assert.equal(report.pausedPreserved, true);
    assert.equal(report.closeAttempted, false);
    assert.equal(report.detachCompleted, true);
    assert.equal(report.disposed, true);
    assert.equal(report.cleanup, null);
    assert.equal(result.sessionResourceState, "paused");
    assert.equal(result.detachCalls, 1, "repeated shutdown events must not replay detach");
  });

  test("invalid policy and failed initialization register no tools or connections", async () => {
    const invalid = await runSdkSubprocess("invalid-policy");
    assert.equal(invalid.stderr, "");
    assert.equal(invalid.result.ok, true);
    assert.equal(invalid.result.openCount, 0);
    assert.deepEqual(invalid.result.activeToolsAfterBind, []);
    assert.deepEqual(invalid.result.registeredNames, []);
    assert.equal(invalid.result.cleanupReportCount, 0);
    assert.equal((invalid.result.blockedMessages as string[]).length, 1);
    assert.match((invalid.result.blockedMessages as string[])[0] ?? "", /action-content/);
    assert.equal(invalid.result.driver, null);

    const unsupported = await runSdkSubprocess("unsupported-capability");
    assert.equal(unsupported.stderr, "");
    assert.equal(unsupported.result.ok, true);
    assert.equal(unsupported.result.openCount, 0);
    assert.deepEqual(unsupported.result.activeToolsAfterBind, []);
    assert.deepEqual(unsupported.result.registeredNames, []);
    assert.ok((unsupported.result.blockedMessages as string[]).length === 1);
    assert.match((unsupported.result.blockedMessages as string[])[0] ?? "", /unsupported_capability/);

    const failed = await runSdkSubprocess("activation-fail");
    assert.equal(failed.stderr, "");
    assert.equal(failed.stdout.includes("RAW_SECRET_ACTIVATION_DETAIL"), false);
    assert.equal(failed.result.ok, true);
    assert.equal(failed.result.openCount, 1);
    assert.deepEqual(failed.result.activeToolsAfterBind, []);
    assert.deepEqual(failed.result.registeredNames, []);
    assert.deepEqual(failed.result.cleanupReportCount, 0);
    const blocked = failed.result.blockedMessages as string[];
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0], "native child activation failed");
    assert.equal(failed.result.driver, null);
  });

  test("createPermittedNativeChildToolDefinitions requires action-content session policy", async () => {
    const strict = normalizeNativePolicy({
      capabilities: ["navigate", "snapshot"],
      allowedOrigins: ["https://fixture.invalid"],
    });
    assert.equal(strict.ok, true);
    if (!strict.ok) return;
    const fakeSession = {
      policy: strict.policy,
    } as unknown as NativeSession;
    assert.deepEqual(createPermittedNativeChildToolDefinitions(fakeSession), []);

    const valid = normalizeNativePolicy(ACTION_CONTENT_POLICY);
    assert.equal(valid.ok, true);
    if (!valid.ok) return;
    const driver = new SyntheticDriver();
    const engine = new NativeSessionEngine({ driver });
    const session = await engine.createSession({ policy: valid.policy });
    try {
      const names = createPermittedNativeChildToolDefinitions(session).map(
        (definition) => definition.name,
      );
      assert.deepEqual(names, ["browser_open", "browser_snapshot", "browser_click"]);
      assert.deepEqual(
        createPermittedNativeChildToolDefinitions(session, {
          ...ACTION_CONTENT_POLICY,
          capabilities: ["navigate"],
        }).map((definition) => definition.name),
        ["browser_open"],
      );
    } finally {
      await session.close();
      engine.dispose();
    }
  });
}
