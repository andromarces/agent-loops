// The context limit of a run: the compaction limit that each role CLI receives (ADR 0414).
import { normalizeAgent } from "./agent-kinds.mjs";
import { isJsonObject } from "./json.mjs";
import { logWarn } from "./log.mjs";
import { recordRunWarning } from "./run-warnings.mjs";

export const CONTEXT_LIMIT_FLAG = "--context-limit-tokens";
export const DEFAULT_CONTEXT_LIMIT_TOKENS = 200_000;
export const MIN_CONTEXT_LIMIT_TOKENS = 100_000;

// The CLI kinds that have a compaction limit setting.
const COVERED_KINDS = new Set(["claude", "codex", "opencode"]);

const isTokens = (value) => Number.isSafeInteger(value) && value >= MIN_CONTEXT_LIMIT_TOKENS;

/**
 * Reads a `--context-limit-tokens` value: a plain decimal integer of the minimum or more, or `off`.
 * @param {string} value
 * @param {(message: string) => Error} [error] builds the refusal
 * @returns {number | "off"}
 */
export function readContextLimit(value, error = (message) => new Error(message)) {
  if (value === "off") return value;
  const tokens = /^[1-9][0-9]*$/.test(value) ? Number(value) : 0;
  if (!isTokens(tokens)) {
    throw error(
      `${CONTEXT_LIMIT_FLAG} must be an integer of ${MIN_CONTEXT_LIMIT_TOKENS} or more, or off, got: ${JSON.stringify(value)}`,
    );
  }
  return tokens;
}

/** True for a stored `{ tokens, named }` record. */
export function isContextLimit(value) {
  return (
    isJsonObject(value) &&
    typeof value.named === "boolean" &&
    (value.tokens === "off" || isTokens(value.tokens))
  );
}

/**
 * The limit of a run. A named flag wins, then the stored record of an earlier call, then the
 * default. `named` is true when the operator named the flag, now or on the earlier call.
 * @param {number | "off" | null} [requested] the flag value of this call
 * @param {{ tokens: number | "off", named: boolean } | null} [stored]
 * @returns {{ tokens: number | "off", named: boolean }}
 */
export function resolveContextLimit(requested = null, stored = null) {
  if (requested !== null) return { tokens: requested, named: true };
  return stored ?? { tokens: DEFAULT_CONTEXT_LIMIT_TOKENS, named: false };
}

/** The limit that one turn passes to its adapter, or null when the runtime passes no setting. */
export function turnContextLimit(limit) {
  return limit === null || limit === undefined || limit.tokens === "off" ? null : limit;
}

/**
 * Warns that the limit does not apply to the named roles, and records the warning for the run. A
 * run with no limit, or with no uncovered role, warns nothing.
 * @param {{ tokens: number | "off" } | null} limit
 * @param {[string, string | null | undefined][]} roles role name and CLI kind pairs
 * @returns {boolean} true when it warned
 */
export function warnUncoveredContextLimit(limit, roles) {
  if (turnContextLimit(limit) === null) return false;
  const uncovered = roles
    .filter(([, kind]) => kind && !COVERED_KINDS.has(normalizeAgent(kind)))
    .map(([name, kind]) => `${name} (${normalizeAgent(kind)})`);
  if (uncovered.length === 0) return false;
  const message = `The context limit of ${limit.tokens} tokens does not apply to: ${uncovered.join(", ")}. No compaction limit setting is known for that CLI.`;
  logWarn(message);
  recordRunWarning(message);
  return true;
}

/**
 * The warning of a `role` run: one time, at the first call that reaches a state with a role on an
 * uncovered CLI. It sets `state.contextLimitWarned`.
 * @returns {boolean} true when it warned, and then the caller writes the state
 */
export function warnRoleRunContextLimit(state) {
  if (state.contextLimitWarned) return false;
  const warned = warnUncoveredContextLimit(resolveContextLimit(null, state.contextLimit), [
    ["worker", state.mode === "review-only" ? null : state.roles?.worker?.kind],
    ["reviewer", state.roles?.reviewer?.kind],
  ]);
  if (warned) state.contextLimitWarned = true;
  return warned;
}
