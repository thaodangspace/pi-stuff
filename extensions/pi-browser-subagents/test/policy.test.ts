import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";

import {
  assessNativeAgent,
  boundOutput,
  checkCapability,
  evaluateFrame,
  evaluateNavigation,
  evaluatePopup,
  evaluateRedirect,
  evaluateRequest,
  missingEnforcement,
  NATIVE_ENFORCEMENT_DEFAULTS,
  NATIVE_OUTPUT_LIMITS,
  NATIVE_POLICY_DEFAULTS,
  normalizeNativePolicy,
  partitionNativeAgents,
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

  for (const allowedOrigins of [
    ["*"],
    ["https://*"],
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
