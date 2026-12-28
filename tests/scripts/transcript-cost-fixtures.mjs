// Synthetic transcript builders that the transcript-cost test files share.
import { buildReport, parseLog } from "../../scripts/transcript-cost.mjs";
import { applyResult, freshGate, resetGate } from "../../src/lib/gate.mjs";
import { sha256 } from "../../src/lib/hash.mjs";

export const at = (seconds) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000).toISOString();

export const counters = ({ input = 0, read = 0, w5 = 0, w1 = 0, output = 0 }) => ({
  inputTokens: input,
  cacheReadInputTokens: read,
  cacheCreationInputTokens: w5 + w1,
  cacheCreationEphemeral5mInputTokens: w5,
  cacheCreationEphemeral1hInputTokens: w1,
  outputTokens: output,
});

/** A Claude usage object: the per-turn main loop, and the running per-model totals of the session. */
export const claude = (turn, total = turn, model = "claude-sonnet-5-6") => ({
  mainLoop: {
    input_tokens: turn.input ?? 0,
    cache_read_input_tokens: turn.read ?? 0,
    cache_creation_input_tokens: (turn.w5 ?? 0) + (turn.w1 ?? 0),
    cache_creation: {
      ephemeral_5m_input_tokens: turn.w5 ?? 0,
      ephemeral_1h_input_tokens: turn.w1 ?? 0,
    },
    output_tokens: turn.output ?? 0,
    speed: "standard",
    inference_geo: "global",
  },
  models: { [model]: counters(total) },
});

/** A Codex usage object: running totals of the thread. */
export const codex = (input, cached, output, written = 0) => ({
  mainLoop: {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: written,
    output_tokens: output,
    reasoning_output_tokens: 1,
  },
});

export const invocation = (role, step, seconds, usage, extra = {}) => ({
  type: "invocation",
  role,
  status: "ok",
  stepsUsed: step,
  promptBytes: 100,
  contextTokens: null,
  ...(usage ? { usage } : {}),
  at: at(seconds),
  ...extra,
});

export const action = (name, step, seconds) => ({
  type: "action",
  action: { action: name },
  stepsUsed: step,
  at: at(seconds),
});

export const result = (role, step, seconds, fields = {}) => ({
  type: "result",
  role,
  stepsUsed: step,
  result: {
    role,
    status: "ok",
    response: "r",
    report: { conclusion: "c", checks: "ran" },
    // The writers set `verdict`, also to null, on each reviewer turn that ended ok.
    ...(role === "reviewer" && (fields.status ?? "ok") === "ok" ? { verdict: null } : {}),
    ...fields,
  },
  at: at(seconds),
});

/** A gate event. `headless` fills its state from the earlier results, as the runtime records it. */
export const gate = (seconds, fields = {}) => ({ type: "gate", at: at(seconds), ...fields });

/** The state that the runtime holds after `events`, through its own gate transition. */
function recordedGate(events) {
  const start = events.findLastIndex((event) => event.type === "continued");
  return events
    .slice(start + 1)
    .filter((event) => event.type === "result")
    .reduce(
      (state, event) => applyResult(state, event.role, event.result),
      start < 0 ? freshGate() : resetGate(),
    );
}

const withGates = (events) =>
  events.map((event, index) =>
    event.type !== "gate" || "acceptedSinceWorker" in event
      ? event
      : { ...recordedGate(events.slice(0, index)), ...event },
  );

export const ROLES = {
  orchestrator: { kind: "claude", model: "claude-opus-5-6", effort: "high", sessionId: null },
  worker: { kind: "claude", model: "claude-sonnet-5-6", effort: "high", sessionId: null },
  reviewer: { kind: "codex", model: "gpt-6.2-sol", effort: "high", sessionId: null },
};

export const headless = (events, extra = {}) => ({
  task: "t",
  cwd: "/c",
  options: {},
  roles: structuredClone(ROLES),
  events: withGates(events),
  exitCode: 0,
  error: null,
  ...extra,
});

/** A source as `readInputs` returns it, for an in-memory transcript. */
export const source = (data, meta = null, ordinal = 1) => ({
  ordinal,
  kind: Array.isArray(data) ? "jsonl" : "headless",
  data,
  meta,
});

export const meta = (issue, attempts = 1, key = String(issue)) => ({
  batch: "b1",
  key,
  issue,
  repo: "repo-one",
  attempts,
});

export const report = (sources, log = []) => buildReport({ sources, log });

export const logLines = (...records) =>
  parseLog(records.map((record) => JSON.stringify(record)).join("\n"));

/** The label of a model id that is not on the public list. */
export const opaque = (id) => `model-${sha256(id).slice(0, 8)}`;

/** The loop totals of one model. */
export const model = (built, name) => built.consumption.loops.byModel[name];
