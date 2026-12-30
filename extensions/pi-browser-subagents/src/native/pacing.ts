/**
 * Human-paced browsing guardrail for native browser actions.
 *
 * Optional per-agent config that spaces page-affecting operations apart and
 * inserts periodic cooldowns. Pacing only delays actions inside the session's
 * serialized queue; it never changes policy, origins, capabilities or what a
 * tool is allowed to read, and it never retries or bypasses a rate-limit page.
 * Pure delay calculation lives here so it is deterministic and testable; the
 * session owns the signal-aware wait and state.
 */

export interface NativePacingConfig {
  readonly minIntervalMs: number;
  readonly maxIntervalMs: number;
  readonly cooldownEvery: number;
  readonly cooldownMs: number;
}

export interface NativePacerState {
  /** Wall-clock time (ms) of the most recent paced action, or null before the first. */
  readonly lastActionAt: number | null;
  /** Number of paced actions started so far in this session. */
  readonly actions: number;
}

export const NATIVE_PACING_LIMITS = Object.freeze({
  minIntervalMs: 300_000,
  maxIntervalMs: 600_000,
  cooldownEvery: 1_000,
  cooldownMs: 3_600_000,
});

/** Operations that can trigger network/UI activity and therefore get paced. */
export const PACED_NATIVE_OPERATIONS = Object.freeze(
  new Set(["navigate", "click", "type", "select", "press", "scroll"]),
);

export function initialPacerState(): NativePacerState {
  return Object.freeze({ lastActionAt: null, actions: 0 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedInteger(
  value: unknown,
  field: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; issue: string } {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return {
      ok: false,
      issue: `browser.native.pacing.${field} must be an integer between ${min} and ${max}`,
    };
  }
  return { ok: true, value };
}

const PACING_KEYS = new Set(["minIntervalMs", "maxIntervalMs", "cooldownEvery", "cooldownMs"]);

export function normalizeNativePacingConfig(
  raw: unknown,
): { ok: true; config: NativePacingConfig } | { ok: false; issue: string } {
  if (!isRecord(raw)) {
    return { ok: false, issue: "browser.native.pacing must be an object" };
  }
  if (Object.keys(raw).some((key) => !PACING_KEYS.has(key))) {
    return { ok: false, issue: "browser.native.pacing accepts only explicit pacing fields" };
  }
  const minIntervalMs = boundedInteger(raw.minIntervalMs, "minIntervalMs", 0, NATIVE_PACING_LIMITS.minIntervalMs);
  if (!minIntervalMs.ok) return minIntervalMs;
  const maxIntervalMs = boundedInteger(raw.maxIntervalMs, "maxIntervalMs", 0, NATIVE_PACING_LIMITS.maxIntervalMs);
  if (!maxIntervalMs.ok) return maxIntervalMs;
  if (maxIntervalMs.value < minIntervalMs.value) {
    return { ok: false, issue: "browser.native.pacing.maxIntervalMs must be >= minIntervalMs" };
  }
  const cooldownEvery = boundedInteger(raw.cooldownEvery, "cooldownEvery", 0, NATIVE_PACING_LIMITS.cooldownEvery);
  if (!cooldownEvery.ok) return cooldownEvery;
  const cooldownMs = boundedInteger(raw.cooldownMs, "cooldownMs", 0, NATIVE_PACING_LIMITS.cooldownMs);
  if (!cooldownMs.ok) return cooldownMs;
  return {
    ok: true,
    config: Object.freeze({
      minIntervalMs: minIntervalMs.value,
      maxIntervalMs: maxIntervalMs.value,
      cooldownEvery: cooldownEvery.value,
      cooldownMs: cooldownMs.value,
    }),
  };
}

export interface NativePacingDelay {
  readonly delayMs: number;
  readonly cooldown: boolean;
}

/**
 * Compute how long the next paced action must wait. The first action never
 * waits. Every `cooldownEvery` completed actions replaces the normal interval
 * with the cooldown wait; natural elapsed time counts toward both.
 */
export function nextNativePacingDelay(
  config: NativePacingConfig,
  state: NativePacerState,
  now: number,
  random: () => number = Math.random,
): NativePacingDelay {
  if (state.lastActionAt === null) return Object.freeze({ delayMs: 0, cooldown: false });
  const elapsed = Math.max(0, now - state.lastActionAt);
  const cooldownDue =
    config.cooldownEvery > 0 && state.actions > 0 && state.actions % config.cooldownEvery === 0;
  if (cooldownDue) {
    return Object.freeze({
      delayMs: Math.max(0, config.cooldownMs - elapsed),
      cooldown: true,
    });
  }
  const span = config.maxIntervalMs - config.minIntervalMs;
  const sample = Math.min(1, Math.max(0, random()));
  const offset = Math.min(span, Math.floor(sample * (span + 1)));
  const target = config.minIntervalMs + offset;
  return Object.freeze({
    delayMs: Math.max(0, target - elapsed),
    cooldown: false,
  });
}
