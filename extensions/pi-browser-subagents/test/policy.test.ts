import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";

import {
  assessNativeAgent,
  boundOutput,
  checkCapability,
  evaluateDocumentOrigin,
  evaluateFrame,
  evaluateNavigation,
  evaluatePageContentOrigins,
  evaluatePopup,
  evaluateRedirect,
  evaluateRequest,
  missingActionContentEnforcement,
  missingEnforcement,
  NATIVE_ACTION_CONTENT_CAPABILITIES,
  NATIVE_ACTION_CONTENT_ENFORCEMENT_DEFAULTS,
  NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS,
  NATIVE_ENFORCEMENT_DEFAULTS,
  NATIVE_ENFORCEMENT_MODES,
  NATIVE_OUTPUT_LIMITS,
  NATIVE_POLICY_DEFAULTS,
  normalizeNativePolicy,
  partitionNativeAgents,
  requiredActionContentEnforcement,
  requiredEnforcement,
  type NativePolicyInput,
  type NormalizedNativePolicy,
} from "../src/native/policy.ts";

function policyOf(input: Partial<NativePolicyInput> & { capabilities: readonly string[] }): NormalizedNativePolicy {
  const parsed = normalizeNativePolicy({
    allowedOrigins: ["https://*.fixture.invalid"],
    ...input,
  });
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.issues.join(","));
  if (!parsed.ok) throw new Error(unreachable());
  return parsed.policy;
}

function unreachable(): string {
  return "unreachable";
}

function assertDenied(decision: { allowed: boolean; message?: string }, forbidden: string[] = []): void {
  assert.equal(decision.allowed, false);
  const message = decision.message ?? "";
  for (const needle of forbidden) assert.equal(message.includes(needle), false);
}

const ALL_ENFORCEMENT = Object.freeze({
  preRequestNavigation: true,
  preRequestRedirects: true,
  preRequestFrames: true,
  preRequestPopupInitial: true,
  historyDestinationCheck: true,
  popupOpenerVerification: true,
});

test("normalizes policy defaults and rejects unsupported capabilities or invalid configuration", () => {
  const parsed = normalizeNativePolicy({
    capabilities: ["navigate", "popups", "navigate"],
    allowedOrigins: ["https://*.fixture.invalid"],
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.policy.capabilities, ["navigate", "popups"]);
  assert.deepEqual(parsed.policy.allowedOrigins, ["https://*.fixture.invalid"]);
  assert.deepEqual(parsed.policy.blockedOrigins, []);
  assert.deepEqual(parsed.policy.allowedSchemes, [...NATIVE_POLICY_DEFAULTS.allowedSchemes]);
  assert.equal(parsed.policy.maxOutputBytes, NATIVE_POLICY_DEFAULTS.maxOutputBytes);

  for (const capability of ["evaluate", "upload", "hover", "dialog", "unknown-capability"]) {
    const rejected = normalizeNativePolicy({
      capabilities: ["navigate", capability],
      allowedOrigins: ["https://*.fixture.invalid"],
    });
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.code, "unsupported_capability");
  }

  for (const allowedSchemes of [["javascript"], ["file"], ["about"], ["data"]]) {
    const rejected = normalizeNativePolicy({
      capabilities: ["navigate"],
      allowedOrigins: ["https://*.fixture.invalid"],
      allowedSchemes,
    });
    assert.equal(rejected.ok, false);
  }

  const publicPolicy = normalizeNativePolicy({
    capabilities: ["navigate"],
    allowedOrigins: ["https://*"],
  });
  assert.equal(publicPolicy.ok, true, publicPolicy.ok ? "" : publicPolicy.issues.join(","));
  if (publicPolicy.ok) {
    assert.deepEqual(publicPolicy.policy.allowedOrigins, ["https://*"]);
    for (const allowed of [
      "https://example.com/",
      "https://www.anthropic.com/engineering",
      "https://a.b.example.co.uk/path",
    ]) {
      assert.equal(evaluateNavigation(publicPolicy.policy, allowed).allowed, true, allowed);
    }
    for (const denied of [
      "http://example.com/",
      "https://localhost/",
      "https://foo.localhost/",
      "https://router.local/",
      "https://service.internal/",
      "https://127.0.0.1/",
      "https://10.0.0.1/",
      "https://[::1]/",
      "https://example.com:8443/",
      "https://singlelabel/",
    ]) {
      assert.equal(evaluateNavigation(publicPolicy.policy, denied).allowed, false, denied);
    }
  }

  for (const allowedOrigins of [
    ["*"],
    ["https://*.fixture.invalid/path"],
    ["https://user@fixture.invalid"],
    ["https://*.127.0.0.1"],
    ["javascript://fixture.invalid"],
    ["https://fixture.invalid?x=1"],
    [" https://fixture.invalid"],
  ]) {
    const rejected = normalizeNativePolicy({ capabilities: ["navigate"], allowedOrigins });
    assert.equal(rejected.ok, false);
  }

  const badOutput = normalizeNativePolicy({
    capabilities: ["navigate"],
    allowedOrigins: ["https://fixture.invalid"],
    maxOutputBytes: NATIVE_OUTPUT_LIMITS.minBytes - 1,
  });
  assert.equal(badOutput.ok, false);
});

test("enforces schemes, wildcard and exact origins, ports, credentials and blocked origins", () => {
  const policy = policyOf({
    capabilities: ["navigate"],
    allowedOrigins: ["https://*.fixture.invalid", "https://exact.invalid:8443"],
    blockedOrigins: ["https://blocked.fixture.invalid"],
    allowedSchemes: ["https"],
  });

  assert.equal(evaluateNavigation(policy, "https://www.fixture.invalid/path?q=1#frag").allowed, true);
  assert.equal(evaluateNavigation(policy, "https://a.b.fixture.invalid/").allowed, true);
  assert.equal(evaluateNavigation(policy, "https://exact.invalid:8443/x").allowed, true);
  assert.equal(evaluateNavigation(policy, "https://fixture.invalid/").allowed, false, "wildcard does not match apex");
  assert.equal(evaluateNavigation(policy, "https://evilfixture.invalid/").allowed, false);
  assert.equal(evaluateNavigation(policy, "https://fixture.invalid.evil/").allowed, false);
  assert.equal(evaluateNavigation(policy, "https://blocked.fixture.invalid/").allowed, false);
  assert.equal(evaluateNavigation(policy, "https://www.fixture.invalid:444/").allowed, false);
  assert.equal(evaluateNavigation(policy, "http://www.fixture.invalid/").allowed, false, "http not enabled");
  assert.equal(evaluateNavigation(policy, "https://user:pass@www.fixture.invalid/").allowed, false);
  assert.equal(evaluateNavigation(policy, "javascript:alert(1)").allowed, false);
  assert.equal(evaluateNavigation(policy, "data:text/html,ok").allowed, false);
  assert.equal(evaluateNavigation(policy, "file:///etc/passwd").allowed, false);
  assert.equal(evaluateNavigation(policy, "about:blank").allowed, false);
  assert.equal(evaluateNavigation(policy, "blob:https://www.fixture.invalid/id").allowed, false);
  assert.equal(evaluateNavigation(policy, "not a url").allowed, false);

  const httpPolicy = policyOf({
    capabilities: ["navigate"],
    allowedOrigins: ["http://*.fixture.invalid"],
    allowedSchemes: ["http"],
  });
  assert.equal(evaluateNavigation(httpPolicy, "http://app.fixture.invalid/").allowed, true);
  assert.equal(evaluateNavigation(httpPolicy, "https://app.fixture.invalid/").allowed, false);
});

test("policy denials never echo sensitive URLs or query strings", () => {
  const policy = policyOf({ capabilities: ["navigate"], allowedOrigins: ["https://allowed.invalid"] });
  const secret = "SECRET_TOKEN_123";
  const decision = evaluateNavigation(policy, `https://denied.invalid/callback?token=${secret}#${secret}`);
  assertDenied(decision, [secret, "denied.invalid", "token="]);
  assert.equal(decision.allowed ? "" : decision.code, "policy_denied");

  const invalid = evaluateNavigation(policy, `javascript:alert('${secret}')`);
  assertDenied(invalid, [secret, "javascript:"]);
});

test("enforces capabilities for navigation, redirects, frames, history and popups", () => {
  const policy = policyOf({ capabilities: ["navigate"] });
  assert.equal(checkCapability(policy, "navigate").allowed, true);
  assert.equal(checkCapability(policy, "evaluate").allowed, false);
  assert.equal(checkCapability(policy, "unknown").allowed, false);

  assert.equal(evaluateRedirect(policy, "https://www.fixture.invalid/next").allowed, true);
  assertDenied(evaluateFrame(policy, "https://www.fixture.invalid/frame"));
  assertDenied(evaluatePopup(policy, "https://www.fixture.invalid/popup", true));
  assertDenied(evaluateRequest(policy, { kind: "subframe", url: "https://www.fixture.invalid/frame" }));

  const frames = policyOf({ capabilities: ["navigate", "frames"] });
  assert.equal(evaluateFrame(frames, "https://www.fixture.invalid/frame").allowed, true);
  assertDenied(evaluateFrame(frames, "https://denied.invalid/frame"));
  assert.equal(evaluateFrame(frames, "about:blank").allowed, true);
  assert.equal(evaluateFrame(frames, "about:srcdoc").allowed, true);
  assertDenied(evaluateFrame(policy, "about:blank"));
  assertDenied(evaluateFrame(frames, "about:blank?x=1"));
  assertDenied(evaluateFrame(frames, "javascript:alert(1)"));

  const popups = policyOf({ capabilities: ["navigate", "popups"] });
  assert.equal(evaluatePopup(popups, "https://www.fixture.invalid/popup", true).allowed, true);
  assertDenied(evaluatePopup(popups, "https://www.fixture.invalid/popup", false));
  assertDenied(evaluatePopup(popups, "javascript:alert(1)", true));
  assertDenied(evaluatePopup(popups, "https://denied.invalid/popup", true));

  const noNavigate = policyOf({ capabilities: [] });
  assertDenied(evaluateNavigation(noNavigate, "https://www.fixture.invalid/"));
  assertDenied(evaluateRedirect(noNavigate, "https://www.fixture.invalid/next"));

  const historyOnly = policyOf({ capabilities: ["history", "navigate"] });
  assert.equal(checkCapability(historyOnly, "history").allowed, true);
});

test("required enforcement fails closed, especially initial popup requests and history", () => {
  const base = policyOf({ capabilities: ["navigate"] });
  const required = requiredEnforcement(base);
  assert.deepEqual(required, {
    preRequestNavigation: true,
    preRequestRedirects: true,
    preRequestFrames: true,
    preRequestPopupInitial: true,
    historyDestinationCheck: false,
    popupOpenerVerification: true,
  });
  assert.deepEqual(missingEnforcement(required, ALL_ENFORCEMENT), []);
  assert.equal(NATIVE_ENFORCEMENT_DEFAULTS.preRequestPopupInitial, false);

  const withoutPopup = { ...ALL_ENFORCEMENT, preRequestPopupInitial: false };
  assert.deepEqual(missingEnforcement(required, withoutPopup), ["preRequestPopupInitial"]);
  const withoutRedirect = { ...ALL_ENFORCEMENT, preRequestRedirects: false };
  assert.deepEqual(missingEnforcement(required, withoutRedirect), ["preRequestRedirects"]);
  const withoutFrames = { ...ALL_ENFORCEMENT, preRequestFrames: false };
  assert.deepEqual(missingEnforcement(required, withoutFrames), ["preRequestFrames"]);

  const historyPolicy = policyOf({ capabilities: ["navigate", "history"] });
  const historyRequired = requiredEnforcement(historyPolicy);
  assert.equal(historyRequired.historyDestinationCheck, true);
  assert.deepEqual(
    missingEnforcement(historyRequired, { ...ALL_ENFORCEMENT, historyDestinationCheck: false }),
    ["historyDestinationCheck"],
  );
});

test("unsupported agents are excluded fail-closed", () => {
  const ok = assessNativeAgent({ agentId: "reader", capabilities: ["navigate", "snapshot", "click"] }, ALL_ENFORCEMENT);
  assert.equal(ok.eligible, true);
  assert.equal(ok.excluded, false);
  assert.deepEqual(ok.reasons, []);

  for (const capability of ["evaluate", "upload", "hover", "dialog", "run_code", "mystery"]) {
    const excluded = assessNativeAgent({ agentId: "rich", capabilities: ["navigate", capability] }, ALL_ENFORCEMENT);
    assert.equal(excluded.eligible, false);
    assert.equal(excluded.excluded, true);
    assert.ok(excluded.reasons.includes("unsupported_capability"));
    assert.ok(excluded.unsupportedCapabilities.length > 0);
  }

  const empty = assessNativeAgent({ agentId: "none", capabilities: [] }, ALL_ENFORCEMENT);
  assert.equal(empty.excluded, true);
  assert.ok(empty.reasons.includes("no_supported_capabilities"));

  const missingPopup = assessNativeAgent(
    { agentId: "pop", capabilities: ["navigate", "popups"] },
    { ...ALL_ENFORCEMENT, preRequestPopupInitial: false },
  );
  assert.equal(missingPopup.excluded, true);
  assert.ok(missingPopup.reasons.includes("unsupported_enforcement:preRequestPopupInitial"));

  const missingHistory = assessNativeAgent(
    { agentId: "hist", capabilities: ["navigate", "history"] },
    { ...ALL_ENFORCEMENT, historyDestinationCheck: false },
  );
  assert.equal(missingHistory.excluded, true);
  assert.ok(missingHistory.reasons.includes("unsupported_enforcement:historyDestinationCheck"));

  const partition = partitionNativeAgents(
    [
      { agentId: "reader", capabilities: ["navigate"] },
      { agentId: "evaluator", capabilities: ["navigate", "evaluate"] },
      { agentId: "bad-enforcement", capabilities: ["navigate"] },
    ],
    { ...ALL_ENFORCEMENT, preRequestRedirects: false },
  );
  assert.deepEqual(partition.eligible.map((item) => item.agentId), []);
  assert.equal(partition.excluded.length, 3);
  const onlyReader = partitionNativeAgents(
    [
      { agentId: "reader", capabilities: ["navigate"] },
      { agentId: "evaluator", capabilities: ["navigate", "evaluate"] },
    ],
    ALL_ENFORCEMENT,
  );
  assert.deepEqual(onlyReader.eligible.map((item) => item.agentId), ["reader"]);
  assert.deepEqual(onlyReader.excluded.map((item) => item.agentId), ["evaluator"]);
});

test("output is bounded before it reaches the caller without splitting UTF-8", () => {
  const policy = policyOf({ capabilities: ["navigate"], maxOutputBytes: 128 });
  const small = boundOutput(policy, "short output");
  assert.equal(small.truncated, false);
  assert.equal(small.text, "short output");
  assert.equal(small.bytes, Buffer.byteLength("short output", "utf8"));
  assert.equal(small.originalBytes, small.bytes);
  assert.equal(small.limitBytes, 128);

  const big = "é".repeat(200);
  const bounded = boundOutput(policy, big);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.bytes <= 128, true);
  assert.equal(Buffer.byteLength(bounded.text, "utf8"), bounded.bytes);
  assert.equal(bounded.text.includes("\uFFFD"), false);
  assert.equal(bounded.originalBytes, Buffer.byteLength(big, "utf8"));
  assert.equal(bounded.text.length, 64);

  assert.throws(() => boundOutput(policy, 42), TypeError);
});


test("action/content enforcement mode is explicit, distinct from strict defaults and excludes unsupported capabilities", () => {
  assert.deepEqual([...NATIVE_ENFORCEMENT_MODES], ["pre-request", "action-content"]);
  assert.equal(Object.isFrozen(NATIVE_ENFORCEMENT_MODES), true);
  assert.equal(NATIVE_POLICY_DEFAULTS.enforcementMode, "pre-request");
  assert.deepEqual([...NATIVE_ACTION_CONTENT_CAPABILITIES], [
    "navigate",
    "frames",
    "snapshot",
    "click",
    "type",
    "select",
    "press",
    "wait",
    "scroll",
    "screenshot",
  ]);
  assert.equal(Object.isFrozen(NATIVE_ACTION_CONTENT_CAPABILITIES), true);

  const strictDefault = normalizeNativePolicy({
    capabilities: ["navigate", "history", "popups"],
    allowedOrigins: ["https://*.fixture.invalid"],
  });
  assert.equal(strictDefault.ok, true);
  if (strictDefault.ok) {
    assert.equal(strictDefault.policy.enforcementMode, "pre-request");
    const required = requiredEnforcement(strictDefault.policy);
    assert.equal(required.preRequestNavigation, true);
    assert.equal(required.preRequestRedirects, true);
    assert.equal(required.preRequestFrames, true);
    assert.equal(required.preRequestPopupInitial, true);
    assert.equal(required.historyDestinationCheck, true);
    assert.equal(required.popupOpenerVerification, true);
  }
  const explicitStrict = normalizeNativePolicy({
    capabilities: ["navigate"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "pre-request",
  });
  assert.equal(explicitStrict.ok, true);
  if (explicitStrict.ok) {
    assert.equal(explicitStrict.policy.enforcementMode, "pre-request");
    assert.equal(requiredEnforcement(explicitStrict.policy).preRequestNavigation, true);
  }

  for (const badMode of [null, "", "none", "action_content", "pre_request", "PREREQUEST", true, 1]) {
    const rejected = normalizeNativePolicy({
      capabilities: ["navigate"],
      allowedOrigins: ["https://*.fixture.invalid"],
      enforcementMode: badMode,
    });
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.code, "invalid_configuration");
  }

  const actionContent = normalizeNativePolicy({
    capabilities: ["navigate", "frames", "snapshot"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
  });
  assert.equal(actionContent.ok, true);
  if (!actionContent.ok) return;
  assert.equal(actionContent.policy.enforcementMode, "action-content");
  assert.deepEqual(actionContent.policy.capabilities, ["navigate", "frames", "snapshot"]);

  const boundedActions = normalizeNativePolicy({
    capabilities: ["navigate", "frames", "snapshot", "wait", "scroll"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
  });
  assert.equal(boundedActions.ok, true);
  if (boundedActions.ok) {
    assert.deepEqual(boundedActions.policy.capabilities, [
      "navigate",
      "frames",
      "snapshot",
      "wait",
      "scroll",
    ]);
  }
  const pressAction = normalizeNativePolicy({
    capabilities: ["navigate", "press"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
  });
  assert.equal(pressAction.ok, true);
  if (pressAction.ok) {
    assert.deepEqual(pressAction.policy.capabilities, ["navigate", "press"]);
  }

  const noPreRequest = requiredEnforcement(actionContent.policy);
  assert.deepEqual(noPreRequest, {
    preRequestNavigation: false,
    preRequestRedirects: false,
    preRequestFrames: false,
    preRequestPopupInitial: false,
    historyDestinationCheck: false,
    popupOpenerVerification: false,
  });
  const actionRequired = requiredActionContentEnforcement(actionContent.policy);
  for (const key of NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS) {
    assert.equal(actionRequired[key], true);
    assert.equal(NATIVE_ACTION_CONTENT_ENFORCEMENT_DEFAULTS[key], false);
  }
  assert.equal(actionRequired.refActionPreDispatch, true);
  assert.equal(actionRequired.refActionPostDispatch, true);
  assert.equal(NATIVE_ACTION_CONTENT_ENFORCEMENT_DEFAULTS.refActionPreDispatch, false);
  assert.equal(NATIVE_ACTION_CONTENT_ENFORCEMENT_DEFAULTS.refActionPostDispatch, false);
  assert.deepEqual(
    missingActionContentEnforcement(actionRequired, NATIVE_ACTION_CONTENT_ENFORCEMENT_DEFAULTS),
    [...NATIVE_ACTION_CONTENT_ENFORCEMENT_KEYS],
  );
  assert.deepEqual(missingActionContentEnforcement(actionRequired, actionRequired), []);
  const oneMissing = { ...actionRequired, rejectsPopupAdoption: false };
  assert.deepEqual(missingActionContentEnforcement(actionRequired, oneMissing), [
    "rejectsPopupAdoption",
  ]);

  for (const capability of [
    "navigate",
    "frames",
    "snapshot",
    "click",
    "type",
    "select",
    "press",
    "wait",
    "scroll",
    "screenshot",
  ]) {
    const individuallyGranted = normalizeNativePolicy({
      capabilities: [capability],
      allowedOrigins: ["https://*.fixture.invalid"],
      enforcementMode: "action-content",
    });
    assert.equal(individuallyGranted.ok, true, `${capability} must be individually grantable in action/content mode`);
    if (individuallyGranted.ok) {
      assert.deepEqual(individuallyGranted.policy.capabilities, [capability]);
      assert.equal(individuallyGranted.policy.enforcementMode, "action-content");
    }
  }

  for (const capability of [
    "history",
    "popups",
    "tabs",
    "close",
    "evaluate",
    "upload",
    "run_code",
    "unknown-capability",
  ]) {
    const rejected = normalizeNativePolicy({
      capabilities: ["navigate", "snapshot", capability],
      allowedOrigins: ["https://*.fixture.invalid"],
      enforcementMode: "action-content",
    });
    assert.equal(rejected.ok, false, `${capability} must be excluded from action/content mode`);
    if (!rejected.ok) assert.equal(rejected.code, "unsupported_capability");
  }
});

test("action/content origin helpers validate actual pages and frames without leaking secrets", () => {
  const snapshotOnly = policyOf({
    capabilities: ["snapshot"],
    allowedOrigins: ["https://allowed.invalid"],
  });
  assert.equal(
    evaluateDocumentOrigin(snapshotOnly, "https://allowed.invalid/path?token=SECRET").allowed,
    true,
  );
  for (const badUrl of [
    "https://denied.invalid/path?token=SECRET",
    "javascript:alert('SECRET')",
    "data:text/html,SECRET",
    "file:///etc/passwd",
    "about:blank",
    "https://user:pass@allowed.invalid/",
  ]) {
    const denied = evaluateDocumentOrigin(snapshotOnly, badUrl);
    assertDenied(denied, ["SECRET", "denied.invalid", "javascript:", "file:", "about:", "user:pass"]);
  }

  const actionPolicy = policyOf({
    capabilities: ["navigate", "frames", "snapshot"],
    allowedOrigins: ["https://*.fixture.invalid"],
    blockedOrigins: ["https://blocked.fixture.invalid"],
    enforcementMode: "action-content",
  });
  const allowed = evaluatePageContentOrigins(actionPolicy, {
    url: "https://www.fixture.invalid/page?token=SECRET",
    frameUrls: ["https://www.fixture.invalid/frame", "https://sub.fixture.invalid/child"],
  });
  assert.equal(allowed.allowed, true);

  const deniedTop = evaluatePageContentOrigins(actionPolicy, {
    url: "https://denied.invalid/page?secret=SECRET",
    frameUrls: [],
  });
  assertDenied(deniedTop, ["SECRET", "denied.invalid", "token="]);
  const deniedFrame = evaluatePageContentOrigins(actionPolicy, {
    url: "https://www.fixture.invalid/page",
    frameUrls: ["https://denied.invalid/frame?secret=SECRET"],
  });
  assertDenied(deniedFrame, ["SECRET", "denied.invalid", "frame?"]);
  const deniedBlockedFrame = evaluatePageContentOrigins(actionPolicy, {
    url: "https://www.fixture.invalid/page",
    frameUrls: ["https://blocked.fixture.invalid/frame"],
  });
  assertDenied(deniedBlockedFrame, ["blocked.fixture.invalid"]);
  const inheritedOriginFrames = evaluatePageContentOrigins(actionPolicy, {
    url: "https://www.fixture.invalid/page",
    frameUrls: ["about:blank", "about:srcdoc"],
  });
  assert.equal(inheritedOriginFrames.allowed, true);
  const deniedSchemeFrame = evaluatePageContentOrigins(actionPolicy, {
    url: "https://www.fixture.invalid/page",
    frameUrls: ["data:text/html,frame"],
  });
  assertDenied(deniedSchemeFrame, ["data:"]);
  const deniedAboutVariant = evaluatePageContentOrigins(actionPolicy, {
    url: "https://www.fixture.invalid/page",
    frameUrls: ["about:blank?not=blank"],
  });
  assertDenied(deniedAboutVariant, ["about:"]);
  const malformed = evaluatePageContentOrigins(actionPolicy, {
    url: "https://www.fixture.invalid/page",
    frameUrls: "not-an-array",
  });
  assertDenied(malformed, ["fixture.invalid"]);

  const noFrameCapability = policyOf({
    capabilities: ["navigate", "snapshot"],
    allowedOrigins: ["https://*.fixture.invalid"],
    enforcementMode: "action-content",
  });
  assert.equal(
    evaluatePageContentOrigins(noFrameCapability, {
      url: "https://www.fixture.invalid/page",
      frameUrls: [],
    }).allowed,
    true,
  );
  assertDenied(
    evaluatePageContentOrigins(noFrameCapability, {
      url: "https://www.fixture.invalid/page",
      frameUrls: ["https://www.fixture.invalid/frame"],
    }),
    ["fixture.invalid"],
  );
});
