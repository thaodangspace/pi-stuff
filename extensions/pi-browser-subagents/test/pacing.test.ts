import assert from "node:assert/strict";
import test from "node:test";

import {
  initialPacerState,
  NATIVE_PACING_LIMITS,
  nextNativePacingDelay,
  normalizeNativePacingConfig,
  PACED_NATIVE_OPERATIONS,
  type NativePacingConfig,
} from "../src/native/pacing.ts";

const VALID: NativePacingConfig = {
  minIntervalMs: 8_000,
  maxIntervalMs: 15_000,
  cooldownEvery: 12,
  cooldownMs: 60_000,
};

test("normalizes explicit pacing config and rejects malformed values", () => {
  const parsed = normalizeNativePacingConfig(VALID);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.config, VALID);
    assert.equal(Object.isFrozen(parsed.config), true);
  }

  for (const invalid of [
    null,
    [],
    "pacing",
    {},
    { ...VALID, unknown: 1 },
    { ...VALID, minIntervalMs: -1 },
    { ...VALID, minIntervalMs: 1.5 },
    { ...VALID, maxIntervalMs: VALID.minIntervalMs - 1 },
    { ...VALID, maxIntervalMs: NATIVE_PACING_LIMITS.maxIntervalMs + 1 },
    { ...VALID, cooldownEvery: -1 },
    { ...VALID, cooldownMs: NATIVE_PACING_LIMITS.cooldownMs + 1 },
    { minIntervalMs: 10, maxIntervalMs: 20, cooldownEvery: 1 },
  ]) {
    const result = normalizeNativePacingConfig(invalid);
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(invalid)}`);
    if (!result.ok) assert.match(result.issue, /browser\.native\.pacing/);
  }
});

test("computes first-action, bounded jitter and elapsed-time-aware delays", () => {
  const first = nextNativePacingDelay(VALID, initialPacerState(), 1_000, () => 0);
  assert.deepEqual(first, { delayMs: 0, cooldown: false });

  const state = { lastActionAt: 1_000, actions: 1 };
  assert.equal(nextNativePacingDelay(VALID, state, 3_000, () => 0).delayMs, 6_000);
  assert.equal(nextNativePacingDelay(VALID, state, 3_000, () => 0.999999).delayMs, 13_000);
  assert.equal(nextNativePacingDelay(VALID, state, 3_000, () => 1).delayMs, 13_000);
  assert.equal(nextNativePacingDelay(VALID, state, 30_000, () => 0).delayMs, 0);
});

test("cooldown replaces the regular interval after every configured number of actions", () => {
  const cooldownState = { lastActionAt: 1_000, actions: 12 };
  assert.deepEqual(nextNativePacingDelay(VALID, cooldownState, 2_000, () => 0), {
    delayMs: 59_000,
    cooldown: true,
  });
  assert.deepEqual(nextNativePacingDelay(VALID, cooldownState, 70_000, () => 0), {
    delayMs: 0,
    cooldown: true,
  });
  assert.equal(
    nextNativePacingDelay({ ...VALID, cooldownEvery: 0 }, cooldownState, 2_000, () => 0).cooldown,
    false,
  );
});

test("paced operations cover page-affecting actions but not read-only snapshots or waits", () => {
  for (const operation of ["navigate", "click", "type", "select", "press", "scroll"]) {
    assert.equal(PACED_NATIVE_OPERATIONS.has(operation), true, operation);
  }
  for (const operation of ["snapshot", "screenshot", "wait", "read_main_document", "close"]) {
    assert.equal(PACED_NATIVE_OPERATIONS.has(operation), false, operation);
  }
});
