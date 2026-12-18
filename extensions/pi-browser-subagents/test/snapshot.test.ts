import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";

import type { Locator, Page } from "playwright-core";

import {
  normalizeNativePolicy,
  type NormalizedNativePolicy,
} from "../src/native/policy.ts";
import { NativeSessionError } from "../src/native/session.ts";
import {
  SNAPSHOT_DEFAULTS,
  SNAPSHOT_LIMITS,
  SnapshotManager,
  type ResolvedSnapshotRef,
  type SnapshotAriaOptions,
  type SnapshotLocator,
  type SnapshotPage,
  type SnapshotResult,
} from "../src/native/snapshot.ts";

// Compile-time compatibility with the pinned public Playwright APIs only.
type AssertTrue<T extends true> = T;
type _PageIsSnapshotPage = AssertTrue<Page extends SnapshotPage<Locator> ? true : false>;
type _LocatorIsSnapshotLocator = AssertTrue<Locator extends SnapshotLocator ? true : false>;
const _pageCompatibility = {} as unknown as Page satisfies SnapshotPage<Locator>;
const _locatorCompatibility = {} as unknown as Locator satisfies SnapshotLocator;
void _pageCompatibility;
void _locatorCompatibility;

interface RawNode {
  role?: string;
  name?: string;
  text?: string;
  ref?: string;
  children?: RawNode[];
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  active?: boolean;
  invalid?: boolean;
  pressed?: boolean;
  selected?: boolean;
  level?: number;
  cursor?: string;
  url?: string;
  placeholder?: string;
}

function collectRawNodes(root: RawNode | RawNode[], map: Map<string, RawNode>): void {
  if (Array.isArray(root)) {
    for (const item of root) collectRawNodes(item, map);
    return;
  }
  if (typeof root.ref === "string" && !map.has(root.ref)) map.set(root.ref, root);
  if (root.children) collectRawNodes(root.children, map);
}

class FakeLocator implements SnapshotLocator {
  readonly rawRef: string;
  readonly page: FakePage;
  countCalls = 0;
  subtreeSnapshotCalls = 0;

  constructor(page: FakePage, rawRef: string) {
    this.page = page;
    this.rawRef = rawRef;
  }

  async ariaSnapshotJSON(options?: SnapshotAriaOptions): Promise<unknown> {
    this.page.locatorSnapshotCalls += 1;
    this.subtreeSnapshotCalls += 1;
    if (options?.mode !== "ai") throw new Error("SECRET_MODE");
    if (options?.signal?.aborted) throw new Error("SECRET_ABORT");
    if (this.page.failSnapshot !== null) throw new Error(this.page.failSnapshot);
    const node = this.page.rawNodes.get(this.rawRef);
    if (!node) throw new Error("SECRET_MISSING_SUBTREE");
    return structuredClone(node);
  }

  async count(): Promise<number> {
    this.countCalls += 1;
    if (this.page.countThrows.has(this.rawRef)) throw new Error("SECRET_COUNT_FAILURE");
    if (this.page.closed) return 0;
    const configured = this.page.locatorCounts.get(this.rawRef);
    if (configured !== undefined) return configured;
    return this.page.rawNodes.has(this.rawRef) ? 1 : 0;
  }
}

class FakePage implements SnapshotPage<FakeLocator> {
  readonly tree: RawNode | RawNode[];
  readonly rawNodes = new Map<string, RawNode>();
  readonly snapshotOptions: SnapshotAriaOptions[] = [];
  readonly locatorCounts = new Map<string, number>();
  readonly countThrows = new Set<string>();
  readonly getByRefThrows = new Set<string>();
  readonly getByRefReturnsInvalid = new Set<string>();
  snapshotCalls = 0;
  getByRefCalls = 0;
  locatorSnapshotCalls = 0;
  closed = false;
  failSnapshot: string | null = null;

  constructor(tree: RawNode | RawNode[]) {
    this.tree = tree;
    collectRawNodes(tree, this.rawNodes);
  }

  async ariaSnapshotJSON(options?: SnapshotAriaOptions): Promise<unknown> {
    this.snapshotCalls += 1;
    if (options) this.snapshotOptions.push(options);
    if (options?.mode !== "ai") throw new Error("SECRET_MODE");
    if (options?.signal?.aborted) throw new Error("SECRET_ABORT");
    if (this.failSnapshot !== null) throw new Error(this.failSnapshot);
    return structuredClone(this.tree);
  }

  getByRef(ref: string): FakeLocator {
    this.getByRefCalls += 1;
    if (this.getByRefThrows.has(ref)) throw new Error("SECRET_GET_BY_REF");
    if (this.getByRefReturnsInvalid.has(ref)) return null as unknown as FakeLocator;
    return new FakeLocator(this, ref);
  }

  isClosed(): boolean {
    return this.closed;
  }
}

function policy(
  capabilities: readonly string[] = ["snapshot", "navigate", "click", "type"],
  maxOutputBytes?: number,
): NormalizedNativePolicy {
  const parsed = normalizeNativePolicy({
    capabilities,
    allowedOrigins: ["https://*.fixture.invalid"],
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
  });
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.issues.join(","));
  if (!parsed.ok) throw new Error("invalid fixture policy");
  return parsed.policy;
}

const SESSION_ID = "sess_snapshot_test_001";
const TAB_A = "tab_snapshot_a";
const TAB_B = "tab_snapshot_b";

function makeManager(
  options: Partial<{
    sessionId: string;
    policy: NormalizedNativePolicy;
    ttlMs: number;
    timeoutMs: number;
    now: () => number;
  }> = {},
): SnapshotManager {
  return new SnapshotManager({
    sessionId: options.sessionId ?? SESSION_ID,
    policy: options.policy ?? policy(),
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<NativeSessionError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof NativeSessionError,
    `expected NativeSessionError(${code}), got ${String(caught)}`,
  );
  assert.equal(caught.code, code);
  return caught;
}

function expectSyncCode(fn: () => void, code: string): NativeSessionError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof NativeSessionError,
    `expected NativeSessionError(${code}), got ${String(caught)}`,
  );
  assert.equal(caught.code, code);
  return caught;
}

function refsIn(text: string): string[] {
  const refs: string[] = [];
  for (const match of text.matchAll(/\[ref=(r[0-9]+)\]/g)) {
    if (match[1]) refs.push(match[1]);
  }
  return refs;
}

function refForLine(text: string, needle: string): string {
  const line = text.split("\n").find((entry) => entry.includes(needle));
  assert.ok(line, `expected a snapshot line containing ${needle}`);
  const match = /\[ref=(r[0-9]+)\]/.exec(line);
  assert.ok(match?.[1], `expected ref on line: ${line}`);
  return match[1];
}

function refForExactLine(text: string, lineNeedle: string, occurrence: number): string {
  const lines = text.split("\n").filter((entry) => entry.includes(lineNeedle));
  const line = lines[occurrence];
  assert.ok(line, `expected occurrence ${occurrence} of ${lineNeedle}`);
  const match = /\[ref=(r[0-9]+)\]/.exec(line);
  assert.ok(match?.[1], `expected ref on line: ${line}`);
  return match[1];
}

function duplicateFrameTree(): RawNode[] {
  return [
    {
      role: "main",
      children: [
        { role: "heading", name: "Fixture page", level: 1 },
        { role: "paragraph", children: [{ role: "text", text: "Static paragraph text" }] },
        { role: "button", name: "Duplicate", ref: "e1" },
        { role: "button", name: "Duplicate", ref: "e2" },
        { role: "textbox", name: "Email", ref: "e3", placeholder: "you@fixture.invalid" },
        {
          role: "checkbox",
          name: "Remember",
          ref: "e4",
          checked: true,
          disabled: true,
        },
        {
          role: "iframe",
          name: "Frame panel",
          children: [
            { role: "button", name: "Frame action", ref: "f1e3" },
            {
              role: "link",
              name: "Frame link",
              ref: "f1e4",
              url: "https://fixture.invalid/frame-link",
            },
          ],
        },
        {
          role: "dialog",
          name: "Confirm",
          children: [{ role: "button", name: "Confirm", ref: "e5" }],
        },
        {
          role: "list",
          children: [
            {
              role: "listitem",
              children: [
                {
                  role: "link",
                  name: "Home",
                  ref: "e6",
                  url: "https://fixture.invalid/home",
                },
              ],
            },
            { role: "listitem", children: [{ role: "text", text: "End of list" }] },
          ],
        },
      ],
    },
  ];
}

function longListTree(count: number): RawNode[] {
  return [
    {
      role: "main",
      children: [
        { role: "heading", name: "Long list", level: 1 },
        {
          role: "list",
          children: Array.from({ length: count }, (_, index) => ({
            role: "listitem",
            children: [
              {
                role: "link",
                name: `Item ${String(index).padStart(3, "0")} é 😀`,
                ref: `e${index + 100}`,
                url: `https://fixture.invalid/item/${index}`,
              },
            ],
          })),
        },
        { role: "button", name: "é".repeat(300), ref: "e999" },
      ],
    },
  ];
}

function subtreeTree(): RawNode[] {
  return [
    {
      role: "main",
      children: [
        {
          role: "region",
          name: "Form area",
          ref: "e20",
          children: [
            { role: "textbox", name: "Username", ref: "e21" },
            { role: "button", name: "Save", ref: "e22" },
          ],
        },
        { role: "button", name: "Outside", ref: "e23" },
      ],
    },
  ];
}

async function followContinuations(
  manager: SnapshotManager,
  first: SnapshotResult,
  tabId: string,
  generation: number,
): Promise<{ results: SnapshotResult[]; text: string }> {
  const results: SnapshotResult[] = [first];
  let chunk = first;
  while (chunk.nextCursor !== null) {
    chunk = await manager.continue({
      tabId,
      generation,
      cursor: chunk.nextCursor,
    });
    assert.equal(chunk.snapshotId, first.snapshotId);
    assert.equal(chunk.tabId, tabId);
    assert.equal(chunk.generation, generation);
    results.push(chunk);
  }
  return { results, text: results.map((entry) => entry.text).join("") };
}

test("returns bounded UTF-8 snapshots with immutable continuations and no reused visible refs", async () => {
  const page = new FakePage(longListTree(48));
  const manager = makeManager({ policy: policy(["snapshot", "navigate"], 16_384) });
  const budget = 512;
  const first = await manager.capture({
    tabId: TAB_A,
    generation: 2,
    source: page,
    maxBytes: budget,
  });
  assert.match(first.snapshotId, /^snap_/);
  assert.equal(first.tabId, TAB_A);
  assert.equal(first.generation, 2);
  assert.equal(first.truncated, true);
  assert.match(first.nextCursor ?? "", /^cur_/);
  assert.equal(first.bytes, Buffer.byteLength(first.text, "utf8"));
  assert.equal(first.bytes <= budget, true);
  assert.equal(page.snapshotCalls, 1);
  assert.equal(page.locatorSnapshotCalls, 0);
  assert.equal(page.snapshotOptions[0]?.mode, "ai");
  assert.equal(page.snapshotOptions[0]?.timeout, SNAPSHOT_DEFAULTS.timeoutMs);

  const cursor = first.nextCursor;
  assert.ok(cursor);
  const repeated = await manager.continue({ tabId: TAB_A, generation: 2, cursor });
  const repeatedAgain = await manager.continue({ tabId: TAB_A, generation: 2, cursor });
  assert.deepEqual(repeated, repeatedAgain);
  assert.equal(page.snapshotCalls, 1, "continuation never accesses the page");
  assert.equal(page.getByRefCalls, 0);

  const continuation = await followContinuations(manager, first, TAB_A, 2);
  assert.ok(continuation.results.length > 2, "fixture produces several bounded pages");
  assert.equal(continuation.results.at(-1)?.nextCursor, null);
  assert.equal(continuation.results.at(-1)?.truncated, false);
  for (const result of continuation.results) {
    assert.equal(result.snapshotId, first.snapshotId);
    assert.equal(result.bytes, Buffer.byteLength(result.text, "utf8"));
    assert.equal(result.bytes <= budget, true, `chunk exceeds budget: ${result.bytes}`);
    assert.equal(result.text.includes("\uFFFD"), false);
    assert.equal(result.truncated, result.nextCursor !== null);
  }
  assert.equal(continuation.text, continuation.results.map((entry) => entry.text).join(""));
  assert.equal(continuation.text.includes("é".repeat(300)), true, "UTF-8 long line survives chunking");
  assert.equal(continuation.text.includes("Item 047 é 😀"), true);
  assert.equal(continuation.text.includes("Item 000 é 😀"), true);
  assert.equal(continuation.text.includes("\uFFFD"), false);
  assert.equal(page.snapshotCalls, 1);

  const firstSnapshotRefs = new Set(refsIn(continuation.text));
  assert.ok(firstSnapshotRefs.size >= 49);
  assert.equal(firstSnapshotRefs.size, refsIn(continuation.text).length, "refs unique within snapshot");

  const second = await manager.capture({
    tabId: TAB_A,
    generation: 2,
    source: page,
    maxBytes: 16_384,
  });
  assert.equal(second.truncated, false);
  assert.equal(second.nextCursor, null);
  assert.equal(second.bytes, Buffer.byteLength(second.text, "utf8"));
  assert.equal(second.bytes <= 16_384, true);
  const secondRefs = new Set(refsIn(second.text));
  assert.ok(secondRefs.size >= 49);
  for (const ref of secondRefs) {
    assert.equal(firstSnapshotRefs.has(ref), false, `visible ref ${ref} was reused`);
  }
  await expectCode(
    manager.continue({ tabId: TAB_A, generation: 2, cursor }),
    "stale_ref",
  );
});

test("captures a subtree from a current root ref and preserves the active snapshot on stale root input", async () => {
  const page = new FakePage(subtreeTree());
  const manager = makeManager();
  const full = await manager.capture({ tabId: TAB_A, generation: 0, source: page });
  assert.equal(full.truncated, false);
  assert.match(full.text, /button "Outside"/);
  const regionRef = refForLine(full.text, 'region "Form area"');
  const saveRef = refForLine(full.text, 'button "Save"');
  const oldRefs = new Set(refsIn(full.text));

  const resolvedBefore = await manager.resolveRef({
    tabId: TAB_A,
    generation: 0,
    ref: saveRef,
    source: page,
  });
  assert.equal(resolvedBefore.locator.rawRef, "e22");

  const subtree = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: page,
    rootRef: regionRef,
  });
  assert.equal(page.snapshotCalls, 1);
  assert.equal(page.locatorSnapshotCalls, 1);
  assert.equal(page.getByRefCalls, 2, "resolved ref plus subtree root lookup");
  assert.match(subtree.text, /region "Form area"/);
  assert.match(subtree.text, /textbox "Username"/);
  assert.match(subtree.text, /button "Save"/);
  assert.equal(subtree.text.includes('"Outside"'), false);
  assert.notEqual(subtree.snapshotId, full.snapshotId);
  const subtreeRefs = new Set(refsIn(subtree.text));
  assert.equal(subtreeRefs.size, 3);
  for (const ref of subtreeRefs) {
    assert.equal(oldRefs.has(ref), false, "subtree snapshot must use fresh visible refs");
  }
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: saveRef, source: page }),
    "stale_ref",
  );

  // A bad root ref must not destroy the currently active snapshot.
  const activeSaveRef = refForLine(subtree.text, 'button "Save"');
  await expectCode(
    manager.capture({
      tabId: TAB_A,
      generation: 0,
      source: page,
      rootRef: "r999999",
    }),
    "stale_ref",
  );
  const stillActive = await manager.resolveRef({
    tabId: TAB_A,
    generation: 0,
    ref: activeSaveRef,
    source: page,
  });
  assert.equal(stillActive.locator.rawRef, "e22");
  assert.equal(page.snapshotCalls, 1, "failed root lookup never re-captured page");
});

test("resolves duplicate controls and frame targets through public locator APIs", async () => {
  const page = new FakePage(duplicateFrameTree());
  const manager = makeManager();
  const snapshot = await manager.capture({
    tabId: TAB_A,
    generation: 4,
    source: page,
    maxBytes: 16_384,
  });
  const duplicateLines = snapshot.text
    .split("\n")
    .filter((line) => line.includes('button "Duplicate"'));
  assert.equal(duplicateLines.length, 2);
  const duplicateRef1 = refForExactLine(snapshot.text, 'button "Duplicate"', 0);
  const duplicateRef2 = refForExactLine(snapshot.text, 'button "Duplicate"', 1);
  assert.notEqual(duplicateRef1, duplicateRef2);
  assert.equal(duplicateLines[0]?.includes(duplicateRef1), true);
  assert.equal(duplicateLines[1]?.includes(duplicateRef2), true);
  assert.match(snapshot.text, /textbox "Email".*\[placeholder="you@fixture\.invalid"\].*\[ref=r/);
  assert.match(snapshot.text, /checkbox "Remember" \[checked\] \[disabled\] \[ref=r/);
  assert.match(snapshot.text, /iframe "Frame panel"/);

  const first: ResolvedSnapshotRef<FakeLocator> = await manager.resolveRef({
    tabId: TAB_A,
    generation: 4,
    ref: duplicateRef1,
    source: page,
  });
  const second = await manager.resolveRef({
    tabId: TAB_A,
    generation: 4,
    ref: duplicateRef2,
    source: page,
  });
  assert.equal(first.locator.rawRef, "e1");
  assert.equal(second.locator.rawRef, "e2");
  assert.notEqual(first.locator, second.locator);
  assert.equal(first.locator.countCalls, 1);
  assert.equal(second.locator.countCalls, 1);
  assert.equal(first.role, "button");
  assert.equal(first.name, "Duplicate");

  const frameRef = refForLine(snapshot.text, 'button "Frame action"');
  const frameTarget = await manager.resolveRef({
    tabId: TAB_A,
    generation: 4,
    ref: frameRef,
    source: page,
  });
  assert.equal(frameTarget.locator.rawRef, "f1e3");
  assert.equal(frameTarget.locator.countCalls, 1);
  assert.equal(frameTarget.role, "button");
  assert.equal(frameTarget.name, "Frame action");

  const frameLinkRef = refForLine(snapshot.text, 'link "Frame link"');
  const frameLink = await manager.resolveRef({
    tabId: TAB_A,
    generation: 4,
    ref: frameLinkRef,
    source: page,
  });
  assert.equal(frameLink.locator.rawRef, "f1e4");
  assert.match(snapshot.text, /\[url="https:\/\/fixture\.invalid\/frame-link"\]/);
  assert.equal(page.snapshotCalls, 1, "resolution never takes another snapshot");
  assert.equal(page.locatorSnapshotCalls, 0);
});

test("interactive-only snapshots keep controls and frame/dialog context with fresh refs", async () => {
  const page = new FakePage(duplicateFrameTree());
  const manager = makeManager();
  const full = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: page,
    maxBytes: 16_384,
  });
  const interactive = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: page,
    interactive: true,
    maxBytes: 16_384,
  });
  assert.equal(interactive.truncated, false);
  for (const expected of [
    'button "Duplicate"',
    'textbox "Email"',
    'checkbox "Remember"',
    'iframe "Frame panel"',
    'button "Frame action"',
    'link "Frame link"',
    'dialog "Confirm"',
    'button "Confirm"',
    'link "Home"',
  ]) {
    assert.equal(interactive.text.includes(expected), true, `missing ${expected}`);
  }
  for (const omitted of [
    'heading "Fixture page"',
    "Static paragraph text",
    "End of list",
    '- list',
    '- listitem',
  ]) {
    assert.equal(interactive.text.includes(omitted), false, `interactive mode kept ${omitted}`);
  }
  const frameLineIndex = interactive.text.split("\n").findIndex((line) => line.includes('iframe "Frame panel"'));
  const frameButtonIndex = interactive.text
    .split("\n")
    .findIndex((line) => line.includes('button "Frame action"'));
  assert.ok(frameLineIndex >= 0 && frameButtonIndex > frameLineIndex, "frame button stays under frame context");
  assert.match(interactive.text.split("\n")[frameButtonIndex] ?? "", /^ {2}- button/);

  const fullRefs = new Set(refsIn(full.text));
  const interactiveRefs = refsIn(interactive.text);
  assert.equal(interactiveRefs.length, 8);
  assert.equal(new Set(interactiveRefs).size, interactiveRefs.length);
  for (const ref of interactiveRefs) {
    assert.equal(fullRefs.has(ref), false, "interactive snapshot reused a visible ref");
  }
  await expectCode(
    manager.resolveRef({
      tabId: TAB_A,
      generation: 0,
      ref: refForLine(full.text, 'button "Duplicate"'),
      source: page,
    }),
    "stale_ref",
  );
  const interactiveTarget = await manager.resolveRef({
    tabId: TAB_A,
    generation: 0,
    ref: refForLine(interactive.text, 'button "Duplicate"'),
    source: page,
  });
  assert.equal(interactiveTarget.locator.rawRef, "e1");
});

test("invalidates on navigation, mutation, tab switch, disconnect and handback", async () => {
  const scoped: Array<{ reason: "navigation" | "mutation"; passTab: boolean }> = [
    { reason: "navigation", passTab: true },
    { reason: "navigation", passTab: false },
    { reason: "mutation", passTab: true },
    { reason: "mutation", passTab: false },
  ];
  const sessionWide: Array<"tab_switch" | "disconnect" | "handback"> = [
    "tab_switch",
    "disconnect",
    "handback",
  ];
  for (const scenario of scoped) {
    const page = new FakePage(longListTree(12));
    const manager = makeManager();
    const first = await manager.capture({
      tabId: TAB_A,
      generation: 7,
      source: page,
      maxBytes: 256,
    });
    const cursor = first.nextCursor;
    assert.ok(cursor);
    const ref = refForLine(first.text, "Item 000");
    const oldFull = await followContinuations(manager, first, TAB_A, 7);
    const oldRefs = new Set(refsIn(oldFull.text));
    const oldTarget = await manager.resolveRef({
      tabId: TAB_A,
      generation: 7,
      ref,
      source: page,
    });
    assert.equal(oldTarget.locator.rawRef, "e100");
    manager.invalidate(scenario.reason, scenario.passTab ? TAB_A : undefined);
    await expectCode(
      manager.resolveRef({ tabId: TAB_A, generation: 7, ref, source: page }),
      "stale_ref",
    );
    await expectCode(
      manager.continue({ tabId: TAB_A, generation: 7, cursor }),
      "stale_ref",
    );
    const recaptured = await manager.capture({
      tabId: TAB_A,
      generation: 7,
      source: page,
      maxBytes: 16_384,
    });
    const newRefs = refsIn(recaptured.text);
    assert.ok(newRefs.length > 0);
    for (const newRef of newRefs) {
      assert.equal(oldRefs.has(newRef), false, `${scenario.reason} reused visible ref`);
    }
  }
  for (const reason of sessionWide) {
    const pageA = new FakePage(longListTree(12));
    const pageB = new FakePage(subtreeTree());
    const manager = makeManager();
    const snapA = await manager.capture({
      tabId: TAB_A,
      generation: 1,
      source: pageA,
      maxBytes: 256,
    });
    const snapB = await manager.capture({
      tabId: TAB_B,
      generation: 1,
      source: pageB,
      maxBytes: 16_384,
    });
    const cursorA = snapA.nextCursor;
    const refA = refForLine(snapA.text, "Item 000");
    const refB = refForLine(snapB.text, 'button "Save"');
    assert.ok(cursorA);
    manager.invalidate(reason, reason === "tab_switch" ? TAB_A : undefined);
    await expectCode(
      manager.resolveRef({ tabId: TAB_A, generation: 1, ref: refA, source: pageA }),
      "stale_ref",
    );
    await expectCode(manager.continue({ tabId: TAB_A, generation: 1, cursor: cursorA }), "stale_ref");
    await expectCode(
      manager.resolveRef({ tabId: TAB_B, generation: 1, ref: refB, source: pageB }),
      "stale_ref",
    );
    const fresh = await manager.capture({
      tabId: TAB_B,
      generation: 1,
      source: pageB,
      maxBytes: 16_384,
    });
    assert.ok(refsIn(fresh.text).length > 0);
  }

  // Generation binding rejects a mismatched generation even before an explicit hook.
  const page = new FakePage(subtreeTree());
  const manager = makeManager();
  const snapshot = await manager.capture({
    tabId: TAB_A,
    generation: 1,
    source: page,
    maxBytes: 16_384,
  });
  const ref = refForLine(snapshot.text, 'button "Save"');
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 2, ref, source: page }),
    "stale_ref",
  );
  const stillValid = await manager.resolveRef({
    tabId: TAB_A,
    generation: 1,
    ref,
    source: page,
  });
  assert.equal(stillValid.locator.rawRef, "e22");
});

test("rejects replaced, expired, wrong-binding and cross-session references as stale_ref", async () => {
  let now = 1_000;
  const page = new FakePage(longListTree(12));
  const manager = makeManager({ ttlMs: 500, now: () => now });
  const first = await manager.capture({
    tabId: TAB_A,
    generation: 3,
    source: page,
    maxBytes: 256,
  });
  const firstCursor = first.nextCursor;
  const firstRef = refForLine(first.text, "Item 000");
  assert.ok(firstCursor);
  assert.match(firstCursor, /^cur_/);

  // Wrong tab, generation, source and session bindings fail without destroying the snapshot.
  await expectCode(
    manager.resolveRef({ tabId: TAB_B, generation: 3, ref: firstRef, source: page }),
    "stale_ref",
  );
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 4, ref: firstRef, source: page }),
    "stale_ref",
  );
  await expectCode(
    manager.continue({ tabId: TAB_A, generation: 4, cursor: firstCursor }),
    "stale_ref",
  );
  const otherPage = new FakePage(subtreeTree());
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 3, ref: firstRef, source: otherPage }),
    "stale_ref",
  );
  assert.equal(otherPage.getByRefCalls, 0, "mismatched source is never queried");
  const otherManager = makeManager();
  await expectCode(
    otherManager.resolveRef({ tabId: TAB_A, generation: 3, ref: firstRef, source: page }),
    "stale_ref",
  );
  const stillGood = await manager.resolveRef({
    tabId: TAB_A,
    generation: 3,
    ref: firstRef,
    source: page,
  });
  assert.equal(stillGood.locator.rawRef, "e100");
  const continued = await manager.continue({
    tabId: TAB_A,
    generation: 3,
    cursor: firstCursor,
  });
  assert.equal(continued.snapshotId, first.snapshotId);

  // Expiry invalidates refs and cursors and requires a fresh snapshot.
  now += 500;
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 3, ref: firstRef, source: page }),
    "stale_ref",
  );
  await expectCode(
    manager.continue({ tabId: TAB_A, generation: 3, cursor: firstCursor }),
    "stale_ref",
  );
  const afterExpiry = await manager.capture({
    tabId: TAB_A,
    generation: 3,
    source: page,
    maxBytes: 256,
  });
  assert.ok(refsIn(afterExpiry.text).length > 0);
  const refreshedRef = refForLine(afterExpiry.text, "Item 000");
  assert.notEqual(refreshedRef, firstRef);

  // Replacement of the active tab snapshot invalidates old refs/cursors.
  const afterReplacement = await manager.capture({
    tabId: TAB_A,
    generation: 3,
    source: page,
    maxBytes: 16_384,
  });
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 3, ref: refreshedRef, source: page }),
    "stale_ref",
  );
  await expectCode(
    manager.continue({
      tabId: TAB_A,
      generation: 3,
      cursor: afterExpiry.nextCursor ?? "",
    }),
    "stale_ref",
  );
  assert.ok(refsIn(afterReplacement.text).length > 0);
});

test("rejects ambiguous, missing, throwing, closed and invalid targets as stale_ref without leaking errors", async () => {
  const page = new FakePage(duplicateFrameTree());
  const manager = makeManager();
  const snapshot = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: page,
    maxBytes: 16_384,
  });
  const ref1 = refForExactLine(snapshot.text, 'button "Duplicate"', 0);
  const ref2 = refForExactLine(snapshot.text, 'button "Duplicate"', 1);
  const ref3 = refForLine(snapshot.text, 'textbox "Email"');
  const ref4 = refForLine(snapshot.text, 'checkbox "Remember"');
  const frameRef = refForLine(snapshot.text, 'button "Frame action"');

  page.locatorCounts.set("e1", 2);
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: ref1, source: page }),
    "stale_ref",
  );
  page.locatorCounts.set("e2", 0);
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: ref2, source: page }),
    "stale_ref",
  );
  page.getByRefThrows.add("e3");
  const lookupError = await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: ref3, source: page }),
    "stale_ref",
  );
  assert.equal(lookupError.message.includes("SECRET"), false);
  page.getByRefReturnsInvalid.add("e4");
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: ref4, source: page }),
    "stale_ref",
  );
  page.countThrows.add("f1e3");
  const countError = await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: frameRef, source: page }),
    "stale_ref",
  );
  assert.equal(countError.message.includes("SECRET"), false);

  for (const badRef of ["", "r999999", "not-a-ref", "r".repeat(70)]) {
    const error = await expectCode(
      manager.resolveRef({ tabId: TAB_A, generation: 0, ref: badRef, source: page }),
      "stale_ref",
    );
    assert.equal(error.message.includes("SECRET"), false);
  }
  await expectCode(
    manager.continue({ tabId: TAB_A, generation: 0, cursor: "cur_missing", signal: undefined }),
    "stale_ref",
  );

  // Page closure without an explicit hook still rejects unverified targets.
  const lookupCallsBeforeClose = page.getByRefCalls;
  page.closed = true;
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: ref3, source: page }),
    "stale_ref",
  );
  assert.equal(page.getByRefCalls, lookupCallsBeforeClose, "closed page is never queried");
});

test("enforces snapshot capability, bounded budgets and input validation", async () => {
  const noSnapshotPage = new FakePage(subtreeTree());
  const noSnapshot = makeManager({ policy: policy(["navigate", "click"]) });
  await expectCode(
    noSnapshot.capture({ tabId: TAB_A, generation: 0, source: noSnapshotPage }),
    "policy_denied",
  );
  assert.equal(noSnapshotPage.snapshotCalls, 0);
  await expectCode(
    noSnapshot.continue({ tabId: TAB_A, generation: 0, cursor: "cur_missing" }),
    "policy_denied",
  );

  const smallPolicy = policy(["snapshot"], 256);
  const page = new FakePage(longListTree(12));
  const manager = makeManager({ policy: smallPolicy });
  const defaultBounded = await manager.capture({ tabId: TAB_A, generation: 0, source: page });
  assert.equal(defaultBounded.bytes <= 256, true);
  assert.equal(defaultBounded.truncated, true);
  const continuation = await followContinuations(manager, defaultBounded, TAB_A, 0);
  for (const result of continuation.results) {
    assert.equal(result.bytes <= 256, true);
  }

  const abortedPage = new FakePage(subtreeTree());
  const abortedManager = makeManager();
  await expectCode(
    abortedManager.capture({
      tabId: TAB_A,
      generation: 0,
      source: abortedPage,
      signal: AbortSignal.abort(),
    }),
    "cancelled",
  );
  assert.equal(abortedPage.snapshotCalls, 0);

  for (const maxBytes of [
    SNAPSHOT_LIMITS.minBytes - 1,
    257,
    1.5,
    Number.NaN,
    "512" as unknown as number,
  ]) {
    await expectCode(
      manager.capture({ tabId: TAB_A, generation: 0, source: page, maxBytes }),
      "invalid_configuration",
    );
  }
  await expectCode(
    manager.capture({
      tabId: TAB_A,
      generation: 0,
      source: page,
      interactive: "yes" as unknown as boolean,
    }),
    "invalid_configuration",
  );
  await expectCode(
    manager.capture({ tabId: "bad id!", generation: 0, source: page }),
    "invalid_configuration",
  );
  await expectCode(
    manager.capture({ tabId: TAB_A, generation: -1, source: page }),
    "invalid_configuration",
  );
  await expectCode(
    manager.capture({ tabId: TAB_A, generation: 1.5, source: page }),
    "invalid_configuration",
  );
  await expectCode(
    manager.capture({
      tabId: TAB_A,
      generation: 0,
      source: {} as unknown as SnapshotPage,
    }),
    "invalid_configuration",
  );
  await expectCode(
    manager.capture({
      tabId: TAB_A,
      generation: 0,
      source: page,
      timeoutMs: 0,
    }),
    "invalid_configuration",
  );

  for (const bad of [
    undefined,
    null,
    { sessionId: "bad id", policy: policy() },
    { sessionId: SESSION_ID, policy: { capabilities: ["evaluate"], allowedOrigins: ["https://*.fixture.invalid"] } },
    { sessionId: SESSION_ID, policy: policy(), ttlMs: 0 },
    { sessionId: SESSION_ID, policy: policy(), ttlMs: SNAPSHOT_LIMITS.maxTtlMs + 1 },
    { sessionId: SESSION_ID, policy: policy(), timeoutMs: 0 },
    { sessionId: SESSION_ID, policy: policy(), now: "now" },
  ]) {
    let caught: unknown;
    try {
      new SnapshotManager(bad as unknown as ConstructorParameters<typeof SnapshotManager>[0]);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof NativeSessionError, `expected constructor error for ${String(bad)}`);
    assert.equal(
      caught.code === "invalid_configuration" || caught.code === "unsupported_capability",
      true,
    );
  }

  const invalidateManager = makeManager();
  expectSyncCode(
    () => invalidateManager.invalidate("bogus" as unknown as "navigation", TAB_A),
    "invalid_configuration",
  );
  invalidateManager.close();
  invalidateManager.close();
});

test("fails closed on capture failure and invalidates the replaced snapshot", async () => {
  const page = new FakePage(subtreeTree());
  const manager = makeManager();
  const working = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: page,
    maxBytes: 16_384,
  });
  const ref = refForLine(working.text, 'button "Save"');
  page.failSnapshot = "SECRET_PAGE_CONTENT_RAW";
  const error = await expectCode(
    manager.capture({ tabId: TAB_A, generation: 0, source: page, maxBytes: 16_384 }),
    "unexpected_error",
  );
  assert.equal(error.message.includes("SECRET"), false);
  assert.equal(error.message.includes("fixture"), false);
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref, source: page }),
    "stale_ref",
  );
  page.failSnapshot = null;
  const recovered = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: page,
    maxBytes: 16_384,
  });
  assert.match(recovered.text, /button "Save"/);
});

test("keeps per-tab snapshots isolated until replacement or session-wide invalidation", async () => {
  const pageA = new FakePage(subtreeTree());
  const pageB = new FakePage(duplicateFrameTree());
  const manager = makeManager();
  const snapA = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: pageA,
    maxBytes: 16_384,
  });
  const snapB = await manager.capture({
    tabId: TAB_B,
    generation: 0,
    source: pageB,
    maxBytes: 16_384,
  });
  const refA = refForLine(snapA.text, 'button "Save"');
  const refB = refForLine(snapB.text, 'button "Duplicate"');
  assert.equal(
    (await manager.resolveRef({ tabId: TAB_B, generation: 0, ref: refB, source: pageB })).locator
      .rawRef,
    "e1",
  );

  // Replacing tab A invalidates only tab A.
  const snapA2 = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: pageA,
    maxBytes: 16_384,
  });
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: refA, source: pageA }),
    "stale_ref",
  );
  const stillB = await manager.resolveRef({
    tabId: TAB_B,
    generation: 0,
    ref: refB,
    source: pageB,
  });
  assert.equal(stillB.locator.rawRef, "e1");
  const newRefA = refForLine(snapA2.text, 'button "Save"');
  assert.notEqual(newRefA, refA);

  // A tab switch is session-wide, even if a tab ID is supplied.
  manager.invalidate("tab_switch", TAB_A);
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 0, ref: newRefA, source: pageA }),
    "stale_ref",
  );
  await expectCode(
    manager.resolveRef({ tabId: TAB_B, generation: 0, ref: refB, source: pageB }),
    "stale_ref",
  );
  assert.equal(snapA2.snapshotId.includes(" "), false);
});

test("action/content policies preserve bounded frozen snapshots and stale-ref invalidation", async () => {
  const parsed = normalizeNativePolicy({
    capabilities: ["navigate", "snapshot"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.policy.enforcementMode, "action-content");
  const manager = makeManager({ policy: parsed.policy });
  const page = new FakePage(longListTree(24));
  const first = await manager.capture({
    tabId: TAB_A,
    generation: 0,
    source: page,
    maxBytes: 256,
  });
  assert.equal(first.truncated, true);
  assert.ok(first.nextCursor);
  const frozenCursor = first.nextCursor;
  const oldRefs = new Set(refsIn(first.text));
  const continued = await manager.continue({ tabId: TAB_A, generation: 0, cursor: frozenCursor });
  assert.equal(continued.snapshotId, first.snapshotId);
  assert.equal(continued.bytes <= 256, true);
  assert.equal(page.snapshotCalls, 1);

  manager.invalidate("navigation", TAB_A);
  await expectCode(
    manager.continue({ tabId: TAB_A, generation: 0, cursor: frozenCursor }),
    "stale_ref",
  );
  const rebuilt = await manager.capture({
    tabId: TAB_A,
    generation: 1,
    source: page,
    maxBytes: 512,
  });
  const newRefs = refsIn(rebuilt.text);
  assert.ok(newRefs.length > 0);
  for (const ref of newRefs) assert.equal(oldRefs.has(ref), false, `ref ${ref} was reused`);
  manager.invalidate("mutation", TAB_A);
  await expectCode(
    manager.resolveRef({ tabId: TAB_A, generation: 1, ref: newRefs[0] as string, source: page }),
    "stale_ref",
  );
  await expectCode(
    manager.continue({ tabId: TAB_A, generation: 1, cursor: rebuilt.nextCursor ?? "cur_missing" }),
    "stale_ref",
  );
});
