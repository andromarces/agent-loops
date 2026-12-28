// Reports context growth, cache use, and API-equivalent cost from saved transcripts. It reads files
// only and writes aggregates to stdout. docs/reference/transcript-cost.md holds the definitions.
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { transcriptAbortFromData, transcriptExitFromData } from "../src/batch/steps.mjs";
import { modelComparisonKey } from "../src/lib/agent-kinds.mjs";
import { ROLE_KINDS } from "../src/lib/args.mjs";
import { isEntryPoint } from "../src/lib/entrypoint.mjs";
import { sha256 } from "../src/lib/hash.mjs";
import { isJsonObject, tryParseJson } from "../src/lib/json.mjs";
import { redactAndClean } from "../src/lib/redact.mjs";

export const RATES_DATE = "2026-12-28";

const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const DEEPSEEK = "https://api-docs.deepseek.com/quick_start/pricing";

// USD per million tokens. `write` maps a cache lifetime to its rate.
const tier = (input, cacheRead, output, write = {}) => ({ input, cacheRead, output, write });
const rate = (source, tiers, ambiguity = []) => ({ source, tiers, ambiguity });
const claudeRate = (input, cacheRead, w5, w1, output) =>
  rate(ANTHROPIC, [tier(input, cacheRead, output, { "5m": w5, "1h": w1 })]);
const openaiRate = (short, long) =>
  rate(
    OPENAI,
    [short, long].map(([input, cacheRead, w30, w12, output]) =>
      tier(input, cacheRead, output, { "30m": w30, "12h": w12 }),
    ),
    ["long-context", "service-tier"],
  );
const deepseekRate = (offPeak, peak) =>
  rate(
    DEEPSEEK,
    [offPeak, peak].map(([input, cacheRead, output]) => tier(input, cacheRead, output)),
    ["time-of-day"],
  );

const RATES = {
  "claude-fable-5-2": claudeRate(8, 0.2, 10, 16, 40),
  "claude-opus-5-6": claudeRate(4, 0.2, 5, 8, 20),
  "claude-opus-5-5": claudeRate(4, 0.2, 5, 8, 20),
  "claude-sonnet-5-6": claudeRate(2, 0.1, 2.5, 4, 10),
  "claude-sonnet-5-5": claudeRate(2, 0.1, 2.5, 4, 10),
  // Prompts above 100,000 tokens take the second tier.
  "claude-haiku-5-5": rate(
    ANTHROPIC,
    [
      tier(0.1, 0.01, 0.5, { "5m": 0.125, "1h": 0.2 }),
      tier(0.5, 0.05, 2.5, { "5m": 0.625, "1h": 1 }),
    ],
    ["prompt-length"],
  ),
  "gpt-6.2-sol": openaiRate([2, 0.1, 2.5, 5, 10], [4, 0.2, 5, 10, 15]),
  "gpt-6-sol": openaiRate([2, 0.2, 2.5, 5, 10], [4, 0.4, 5, 10, 15]),
  "gpt-6-luna": openaiRate([0.1, 0.01, 0.125, 0.25, 0.5], [0.2, 0.02, 0.25, 0.5, 0.75]),
  "deepseek-flash": deepseekRate([0.15, 0.003, 0.6], [0.3, 0.006, 1.2]),
  "deepseek-v4-pro": deepseekRate([0.66, 0.022, 1.98], [1.32, 0.044, 3.96]),
};

/** The rate of a model id, after the two documented alias steps only. */
function rateOf(model) {
  const id = model.replace(/\[1m\]$/, "").replace(/^(anthropic|openai|deepseek)\//, "");
  return Object.hasOwn(RATES, id) ? RATES[id] : null;
}

const CLIS = ["claude", "codex", "agy", "opencode", "copilot", "muse"];
const COMPACTION_CLIS = new Set(["claude", "codex", "opencode"]);
const TOKEN_FIELDS = [
  "input",
  "cacheRead",
  "cacheWrite5m",
  "cacheWrite1h",
  "cacheWriteUnknown",
  "output",
];
const CAUSES = ["availability", "timeout-promotion", "stall", "unknown"];
const TRIGGERS = ["quota", "worker-timeouts", "no-change-turns", "confirmed-blocker", "unknown"];
const REASONS = [
  "simple-criteria-met",
  "uncertainty",
  "cross-module",
  "concurrency",
  "migration",
  "security",
  "data-loss",
  "other",
];

// The output is an allowlist. A model or effort value that does not look like one prints as "other".
const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._#:[\]-]*(\/[A-Za-z0-9._#:[\]-]+){0,2}$/;
const SECRET_SHAPE = /^(sk|ghp|gho|ghs|ghu|github_pat|xox[a-z])[-_]/i;

function safeModel(value) {
  if (value === null || value === undefined) return "unknown";
  if (
    typeof value !== "string" ||
    value.length > 80 ||
    !MODEL_SHAPE.test(value) ||
    /^[A-Za-z]:\//.test(value) ||
    SECRET_SHAPE.test(value) ||
    redactAndClean(value) !== value
  ) {
    return "other";
  }
  return value;
}

const safeCli = (value) => (CLIS.includes(value) ? value : "unknown");
const safeEffort = (value) =>
  value === null || value === undefined ? "unknown" : /^[a-z]{1,12}$/.test(value) ? value : "other";

const isCount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value) => (isCount(value) ? value : null);
const round = (value, digits = 10) => Math.round(value * 10 ** digits) / 10 ** digits;
const sumOf = (values) => values.reduce((sum, value) => sum + value, 0);
const short = (text) => sha256(text).slice(0, 8);
const timeOf = (event) => {
  const ms = Date.parse(event?.at);
  return Number.isFinite(ms) ? ms : null;
};

/** A JSON text with sorted keys, so one event has one identity in every file that holds it. */
function canonical(value) {
  return JSON.stringify(value, (_key, entry) =>
    isJsonObject(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, entry[key]]),
        )
      : entry,
  );
}

// ---- Experiment log -----------------------------------------------------------------------

const text = (value) => typeof value === "string" && value !== "" && value.length <= 4096;
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const oneOf = (values) => (value) => values.includes(value);
const object = (fields) => (value, fail) => {
  if (!isJsonObject(value)) return false;
  checkFields(value, fields, fail);
  return true;
};

const ROLE_FIELDS = { cli: oneOf(CLIS), model: text, effort: text };
const SWITCH_FIELDS = {
  atStep: integer,
  cause: oneOf(CAUSES),
  trigger: oneOf(TRIGGERS),
  toCli: oneOf(CLIS),
  toModel: text,
  toEffort: text,
};
const TOKEN_LOG_FIELDS = {
  inputTokens: integer,
  cacheReadTokens: integer,
  cacheWrite5mTokens: integer,
  cacheWrite1hTokens: integer,
  cacheWriteTokens: integer,
  outputTokens: integer,
};
const LOG_FIELDS = {
  run: {
    run: text,
    batch: text,
    issue: integer,
    repo: text,
    complexity: oneOf(["simple", "complex", "unknown"]),
    complexityReason: oneOf(REASONS),
    roles: object(Object.fromEntries(ROLE_KINDS.map((role) => [role, object(ROLE_FIELDS)]))),
    outcome: oneOf(["finished", "unresolved-compare", "aborted", "failed"]),
    parentSession: text,
    switches: (value, fail) =>
      Array.isArray(value) && value.every((entry) => object(SWITCH_FIELDS)(entry, fail)),
  },
  parent: { parentSession: text, model: text, ...TOKEN_LOG_FIELDS },
  prep: { batch: text, model: text, ...TOKEN_LOG_FIELDS },
  allowance: {
    cli: oneOf(CLIS),
    window: oneOf(["5-hour", "weekly", "monthly"]),
    unit: oneOf(["percent", "requests"]),
    before: isCount,
    after: isCount,
  },
};
const LOG_REQUIRED = {
  run: (record) =>
    record.run !== undefined || (record.batch !== undefined && record.issue !== undefined),
  parent: (record) => record.parentSession !== undefined && record.model !== undefined,
  prep: (record) => record.model !== undefined,
  allowance: (record) =>
    record.cli !== undefined && record.before !== undefined && record.after !== undefined,
};
const DOCUMENTED = new Set([
  "type",
  ...Object.values(LOG_FIELDS).flatMap(Object.keys),
  ...Object.keys(SWITCH_FIELDS),
  ...Object.keys(ROLE_FIELDS),
  ...ROLE_KINDS,
]);

/** Checks an object against a closed field set. A refusal names a key only when it is documented. */
function checkFields(value, fields, fail) {
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(fields, key)) {
      fail(DOCUMENTED.has(key) ? `unknown field ${key}` : "unknown field");
    }
    if (!fields[key](entry, fail)) fail(`wrong value of ${key}`);
  }
}

class InputError extends Error {}

/** Parses the experiment log. A bad line refuses the whole log and names its number only. */
export function parseLog(content) {
  const records = [];
  content
    .replace(/^\uFEFF/, "")
    .split("\n")
    .forEach((line, index) => {
      if (line.trim() === "") return;
      const fail = (reason) => {
        throw new InputError(`log line ${index + 1}: ${reason}`);
      };
      const record = tryParseJson(line);
      if (!isJsonObject(record)) fail("invalid JSON");
      const { type, ...rest } = record;
      if (!Object.hasOwn(LOG_FIELDS, type)) fail("wrong value of type");
      checkFields(rest, LOG_FIELDS[type], fail);
      if (!LOG_REQUIRED[type](record)) fail("a required field is missing");
      records.push(record);
    });
  return records;
}

// ---- Input reading ------------------------------------------------------------------------

/** The line of a JSON parse failure, or null. The message itself can quote the input. */
function errorLine(content, err) {
  const position = /position (\d+)/.exec(err.message)?.[1];
  return position === undefined ? null : content.slice(0, Number(position)).split("\n").length;
}

/** Reads one transcript file: a headless JSON document, or JSONL events read line by line. */
async function readTranscriptFile(file, ordinal, meta, badLines) {
  const input = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const events = [];
  let number = 0;
  let format = null;
  for await (const raw of lines) {
    number += 1;
    const line = number === 1 ? raw.replace(/^\uFEFF/, "") : raw;
    if (line.trim() === "") continue;
    const parsed = tryParseJson(line);
    if (format === null) {
      format = line.trim() === "{" || Array.isArray(parsed?.events) ? "headless" : "jsonl";
      if (format === "headless") break;
    }
    if (isJsonObject(parsed) && typeof parsed.type === "string") events.push(parsed);
    else badLines.push({ input: ordinal, line: number });
  }
  lines.close();
  input.destroy();
  if (format !== "headless") return { ordinal, kind: "jsonl", data: events, meta };
  const content = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
  try {
    const data = JSON.parse(content);
    if (isJsonObject(data) && Array.isArray(data.events)) {
      return { ordinal, kind: "headless", data, meta };
    }
    badLines.push({ input: ordinal, line: 1 });
  } catch (err) {
    badLines.push({ input: ordinal, line: errorLine(content, err) });
  }
  return null;
}

async function readRecord(file) {
  return tryParseJson((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
}

/** The sources of one batch directory, with the issue identity that its loop records hold. */
async function readBatch(directory, ordinal, badLines) {
  const manifest = await readRecord(join(directory, "batch.json"));
  if (!isJsonObject(manifest)) throw new InputError(`input ${ordinal}: not a batch directory`);
  const sources = [];
  for (const name of (await readdir(join(directory, "loops"))).sort()) {
    if (!name.endsWith(".json")) continue;
    const loop = await readRecord(join(directory, "loops", name));
    if (!isJsonObject(loop) || typeof loop.transcript !== "string") {
      badLines.push({ input: ordinal, line: null });
      continue;
    }
    const issueNumber = loop.number ?? loop.issue;
    const meta = {
      batch: manifest.id,
      key: String(loop.key ?? loop.issue),
      issue:
        (loop.kind === undefined || loop.kind === "issue") && integer(issueNumber)
          ? issueNumber
          : null,
      repo: manifest.repo ?? manifest.repoKey ?? null,
      attempts: integer(loop.attempts) ? loop.attempts : 0,
    };
    // The recorded path names the file. The directory given here can be a copy of the batch.
    const file = join(directory, "transcripts", loop.transcript.split(/[\\/]/).at(-1));
    const found = await stat(file).catch(() => null);
    if (found) {
      const source = await readTranscriptFile(file, ordinal, meta, badLines);
      sources.push(source ?? { ordinal, kind: "headless", data: null, meta });
    } else if (meta.attempts > 0) {
      sources.push({ ordinal, kind: "headless", data: null, meta });
    }
  }
  return sources;
}

/** Reads each input: a transcript file, a batch directory, or a directory of batch directories. */
export async function readInputs(paths) {
  const sources = [];
  const badLines = [];
  for (const [index, path] of paths.entries()) {
    const ordinal = index + 1;
    try {
      if (!(await stat(path)).isDirectory()) {
        const source = await readTranscriptFile(path, ordinal, null, badLines);
        if (source) sources.push(source);
        continue;
      }
      const isBatch = async (dir) => Boolean(await stat(join(dir, "batch.json")).catch(() => null));
      const batches = [];
      if (await isBatch(path)) batches.push(path);
      else {
        for (const name of (await readdir(path)).sort()) {
          if (await isBatch(join(path, name))) batches.push(join(path, name));
        }
      }
      if (batches.length === 0) throw new InputError(`input ${ordinal}: not a batch directory`);
      for (const batch of batches) sources.push(...(await readBatch(batch, ordinal, badLines)));
    } catch (err) {
      if (err instanceof InputError) throw err;
      throw new InputError(`input ${ordinal}: cannot be read`);
    }
  }
  return { sources, badLines };
}

// ---- Usage normalization ------------------------------------------------------------------

const unknownTokens = () => Object.fromEntries(TOKEN_FIELDS.map((field) => [field, null]));
const minus = (a, b) => (a === null || b === null ? null : a - b);
const entry = (model, tokens, complete = true, ambiguity = []) => ({
  model,
  tokens,
  complete,
  ambiguity,
});

/** Tokens of one Claude count set. A write with no recorded lifetime stays in its own bucket. */
function claudeTokens({ input, cacheRead, write, w5, w1, output }) {
  const split = w5 !== null || w1 !== null;
  return {
    input,
    cacheRead,
    cacheWrite5m: split ? (w5 ?? 0) : write === null ? null : 0,
    cacheWrite1h: split ? (w1 ?? 0) : write === null ? null : 0,
    cacheWriteUnknown:
      write === null ? null : split ? Math.max(0, write - (w5 ?? 0) - (w1 ?? 0)) : write,
    output,
  };
}

const claudeMain = (main) => ({
  input: count(main?.input_tokens),
  cacheRead: count(main?.cache_read_input_tokens),
  write: count(main?.cache_creation_input_tokens),
  w5: count(main?.cache_creation?.ephemeral_5m_input_tokens),
  w1: count(main?.cache_creation?.ephemeral_1h_input_tokens),
  output: count(main?.output_tokens),
});

const claudeModel = (usage) => ({
  input: count(usage?.inputTokens),
  cacheRead: count(usage?.cacheReadInputTokens),
  write: count(usage?.cacheCreationInputTokens),
  w5: count(usage?.cacheCreationEphemeral5mInputTokens),
  w1: count(usage?.cacheCreationEphemeral1hInputTokens),
  output: count(usage?.outputTokens),
});

/**
 * The per-model map of Claude holds running totals of the session, and `mainLoop` holds one turn.
 * A turn continues the session when no total falls and the total growth covers the turn.
 */
function claudeEntries(usage, state, model) {
  const main = isJsonObject(usage.mainLoop) ? usage.mainLoop : null;
  const ambiguity =
    (main?.speed && main.speed !== "standard") ||
    (main?.inference_geo && !["global", "not_available"].includes(main.inference_geo))
      ? ["speed-or-region"]
      : [];
  const turn = claudeMain(main);
  const fromMain = (name) => ({
    entries: [entry(name, main ? claudeTokens(turn) : unknownTokens(), false, ambiguity)],
  });
  if (!isJsonObject(usage.models)) {
    state.totals = null;
    state.fresh = false;
    return { ...fromMain(model), turn };
  }
  const current = new Map(
    Object.entries(usage.models).map(([name, value]) => [name, claudeModel(value)]),
  );
  const previous = state.totals;
  const growth = (name, field) =>
    minus(current.get(name)[field], previous?.get(name)?.[field] ?? 0);
  const continues =
    previous !== null &&
    [...previous].every(
      ([name, totals]) =>
        current.has(name) &&
        Object.entries(totals).every(
          ([field, value]) => value === null || current.get(name)[field] >= value,
        ),
    ) &&
    ["input", "cacheRead", "write", "output"].every(
      (field) =>
        turn[field] === null ||
        sumOf([...current.keys()].map((name) => growth(name, field) ?? 0)) >= turn[field],
    );
  state.totals = current;
  if (previous === null && !state.fresh) {
    const name = current.has(model) ? model : ([...current.keys()][0] ?? model);
    return { ...fromMain(name), turn, missingBaseline: true };
  }
  const entries = [];
  for (const [name, totals] of current) {
    const delta = continues
      ? Object.fromEntries(Object.keys(totals).map((field) => [field, growth(name, field)]))
      : totals;
    if (continues && Object.values(delta).every((value) => !value)) continue;
    entries.push(entry(name, claudeTokens(delta), true, ambiguity));
  }
  if (entries.length === 0) entries.push(entry(model, claudeTokens(turn), true, ambiguity));
  return { entries, turn, broke: previous !== null && !continues };
}

/** Codex counters are running totals of the thread, and input holds the cached and written input. */
function codexEntries(usage, state, model) {
  const main = usage.mainLoop;
  const current = {
    input: count(main?.input_tokens),
    cached: count(main?.cached_input_tokens),
    write: count(main?.cache_write_input_tokens),
    output: count(main?.output_tokens),
  };
  const previous = state.counters;
  state.counters = current;
  if (previous === null && !state.fresh) {
    return { entries: [entry(model, unknownTokens(), false)], missingBaseline: true };
  }
  const reset =
    previous !== null &&
    Object.keys(current).some(
      (key) => previous[key] !== null && current[key] !== null && current[key] < previous[key],
    );
  const delta =
    previous === null || reset
      ? current
      : Object.fromEntries(
          Object.keys(current).map((key) => [key, minus(current[key], previous[key])]),
        );
  const ordinary = minus(minus(delta.input, delta.cached), delta.write ?? 0);
  const tokens = {
    input: ordinary !== null && ordinary >= 0 ? ordinary : null,
    cacheRead: delta.cached,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteUnknown: delta.write,
    output: delta.output,
  };
  return {
    entries: [entry(model, tokens)],
    turn: { cacheRead: delta.cached, write: delta.write },
    broke: reset,
    reset,
  };
}

/** OpenCode sums its completed steps, and a closing step can report no usage, so it is partial. */
function opencodeEntries(usage, model) {
  const main = usage.mainLoop;
  const output = count(main?.output);
  const reasoning = count(main?.reasoning);
  const tokens = {
    input: count(main?.input),
    cacheRead: count(main?.cache?.read),
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteUnknown: count(main?.cache?.write),
    output: output === null ? null : output + (reasoning ?? 0),
  };
  return {
    entries: [entry(model, tokens, false)],
    turn: { cacheRead: tokens.cacheRead, write: tokens.cacheWriteUnknown },
  };
}

/** The CLI that wrote a usage object, for an event file that names no CLI. */
function inferCli(usage) {
  const main = usage?.mainLoop;
  if (main?.cached_input_tokens !== undefined) return "codex";
  if (main?.cache_read_input_tokens !== undefined || isJsonObject(usage?.models)) {
    return main?.cached_tokens === undefined ? "claude" : null;
  }
  return isJsonObject(main?.cache) ? "opencode" : null;
}

function normalize(cli, usage, state, model) {
  if (isJsonObject(usage)) {
    if (cli === "claude") return claudeEntries(usage, state, model);
    if (cli === "codex") return codexEntries(usage, state, model);
    if (cli === "opencode" && isJsonObject(usage.mainLoop)) return opencodeEntries(usage, model);
  }
  return { entries: [entry(model, unknownTokens(), false)] };
}

// ---- One transcript file ------------------------------------------------------------------

/** The value of a role field at `ms`, from the recorded changes and the final value. */
function valueAt(changes, role, ms, final) {
  const own = (Array.isArray(changes) ? changes : []).filter((change) => change?.role === role);
  if (own.length === 0) return final ?? null;
  const next = own.find((change) => ms !== null && timeOf(change) > ms);
  return (next ? next.from : own.at(-1).to) ?? null;
}

/** False when a JSONL file does not start at the first step of its run. */
function hasEveryStep(events) {
  const steps = events
    .filter((event) => event.type === "invocation" && event.role !== "orchestrator")
    .map((event) => event.stepsUsed);
  return steps.every(
    (step, index) => step === (index === 0 ? 1 : steps[index - 1]) || step === steps[index - 1] + 1,
  );
}

function splitAttempts(events) {
  const segments = [[]];
  for (const event of events) {
    if (event.type === "continued" && segments.at(-1).length > 0) segments.push([]);
    segments.at(-1).push(event);
  }
  return segments;
}

/** Whether the latest verdict before `end`, with no later worker turn, is accept. */
function acceptedAt(events, end) {
  for (let index = end - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.role === "worker" && ["invocation", "result"].includes(event.type)) return false;
    if (event.type !== "result" || event.role !== "reviewer") continue;
    if (isJsonObject(event.result?.report) && event.result.verdict) {
      return event.result.verdict === "accept";
    }
  }
  return false;
}

function attemptOutcome(segment, { kind, data, next }) {
  if (kind === "jsonl") return { outcome: "unknown", finishIndex: null };
  const exit = next ? next.earlier?.exitCode : data.exitCode;
  const finish = segment.findLastIndex(
    (event) => event.type === "action" && event.action?.action === "finish",
  );
  const refused = segment.slice(finish + 1).some((event) => event.type === "refusal");
  const finishIndex = finish >= 0 && !refused ? finish : null;
  let outcome = "incomplete";
  if (finishIndex !== null && exit === 0) outcome = "finished";
  else if (exit === 4) outcome = "unresolved-compare";
  else if (transcriptAbortFromData({ events: segment }, exit) !== null) outcome = "aborted";
  else if (exit === 130) outcome = "interrupted";
  else if (Number.isInteger(exit) && exit !== 0) {
    // A run that ended no turn yet records exit 1 and no error.
    if (next || transcriptExitFromData(data).proven) outcome = "failed";
  }
  return { outcome, finishIndex };
}

/** Turns one source into attempts, invocations, results, and changes with stable identities. */
function analyzeSource(source) {
  const { kind, data, meta } = source;
  const events = (kind === "jsonl" ? data : (data?.events ?? [])).filter(isJsonObject);
  const found = { source, meta, attempts: [], invocations: [], results: [], keys: [] };
  if (meta) found.keys.push(`loop:${meta.batch}/${meta.key}`);
  if (data === null || (kind === "jsonl" && events.length === 0)) return found;

  const complete =
    kind === "jsonl"
      ? hasEveryStep(events)
      : !data.options?.continueFrom || events.some((event) => event.type === "continued");
  found.incomplete = !complete;
  if (kind === "headless") {
    for (const role of ROLE_KINDS) {
      const id = data.roles?.[role]?.sessionId;
      if (typeof id === "string" && id !== "") found.keys.push(`session:${id}`);
    }
  }
  // A run with no event is told apart by its whole record.
  const digest = sha256(canonical(events.length > 0 ? events : [data, meta]));
  const identity = (event, index) =>
    sha256(event.at === undefined ? `${digest}:${index}` : canonical(event));
  const ids = events.map(identity);

  const roles = {};
  const changedBetween = (role, from, to) =>
    [data.modelChanges, data.cliChanges].some(
      (changes) =>
        Array.isArray(changes) &&
        changes.some(
          (change) => change?.role === role && timeOf(change) > from && timeOf(change) <= to,
        ),
    );
  const segments = splitAttempts(events);
  let offset = 0;
  segments.forEach((segment, number) => {
    const attemptId = segment.length > 0 ? ids[offset] : digest;
    const { outcome, finishIndex } = attemptOutcome(segment, {
      kind,
      data,
      next: segments[number + 1]?.[0],
    });
    const end = finishIndex === null ? events.length : offset + finishIndex;
    found.attempts.push({
      id: attemptId,
      outcome,
      size: segment.length,
      startMs: timeOf(segment[0]),
      finishMs: finishIndex === null ? null : timeOf(segment[finishIndex]),
      accepted: acceptedAt(events, end),
    });
    segment.forEach((event, index) => {
      const absolute = offset + index;
      const role = event.role;
      if (event.type === "result" && ROLE_KINDS.includes(role)) {
        const result = isJsonObject(event.result) ? event.result : {};
        if (result.errorKind === "context-limit" && roles[role]) roles[role].cleared = true;
        found.results.push({
          id: ids[absolute],
          role,
          ms: timeOf(event),
          verdict: isJsonObject(result.report) ? result.verdict : undefined,
          timedOut: result.timedOut === true,
          quotaExhausted: result.quotaExhausted === true,
        });
      }
      if (event.type !== "invocation" || !ROLE_KINDS.includes(role)) return;
      const ms = timeOf(event);
      const record = data.roles?.[role];
      const cli =
        kind === "headless"
          ? valueAt(data.cliChanges, role, ms, record?.kind)
          : inferCli(event.usage);
      const roleModel =
        kind === "headless"
          ? valueAt(data.modelChanges, role, ms, record?.model ?? record?.resolvedModel)
          : null;
      roles[role] ??= { session: null, totals: null, counters: null, fresh: complete, ms: null };
      const state = roles[role];
      let replaced = null;
      if (state.session !== null) {
        if (changedBetween(role, state.ms, ms)) replaced = "modelOrCliChange";
        else if (state.cleared) replaced = "contextLimit";
        else if (kind === "jsonl" && event.stepsUsed < state.step) replaced = "newRun";
      }
      if (replaced !== null) Object.assign(state, { totals: null, counters: null, fresh: true });
      state.cleared = false;
      const model = typeof roleModel === "string" ? modelComparisonKey(cli, roleModel) : null;
      const normalized = normalize(cli, event.usage, state, model);
      if (normalized.broke) replaced ??= "counterBreak";
      if (state.session === null || replaced !== null) state.session = ids[absolute];
      state.ms = ms;
      state.step = event.stepsUsed;
      // A child turn starts at its dispatch action, and an orchestrator turn at the event before it.
      let startMs = null;
      if (kind === "headless") {
        for (let back = absolute - 1; back >= 0; back -= 1) {
          const earlier = events[back];
          if (earlier.type === "invocation") break;
          if (role !== "orchestrator" && earlier.type !== "action") continue;
          startMs = timeOf(earlier);
          break;
        }
      }
      found.invocations.push({
        id: ids[absolute],
        role,
        cli,
        model,
        effort: record?.effort ?? null,
        step: event.stepsUsed,
        attempt: attemptId,
        session: state.session,
        ms,
        startMs,
        replaced,
        missingBaseline: normalized.missingBaseline === true,
        reset: normalized.reset === true,
        turn: normalized.turn ?? null,
        entries: normalized.entries,
        contextTokens: count(event.contextTokens),
        compacted: event.conversationCompacted === true,
        promptBytes: count(event.promptBytes) ?? 0,
      });
    });
    offset += segment.length;
  });
  found.keys.push(...found.invocations.map((invocation) => `invocation:${invocation.id}`));
  if (found.keys.length === 0) found.keys.push(`file:${digest}`);
  return found;
}

// ---- Loop chains --------------------------------------------------------------------------

/** Joins files that share a recorded identity: an event, a session id, or a batch loop record. */
function joinSources(analyzed) {
  const chains = [];
  for (const found of analyzed) {
    if (found.keys.length === 0) continue;
    const linked = chains.filter((chain) => found.keys.some((key) => chain.keys.has(key)));
    const chain = { keys: new Set(found.keys), files: [found] };
    for (const other of linked) {
      other.keys.forEach((key) => chain.keys.add(key));
      chain.files.unshift(...other.files);
      chains.splice(chains.indexOf(other), 1);
    }
    chains.push(chain);
  }
  return chains;
}

/** One record for each identity. `better` keeps the record that states more. */
function unique(records, better = () => false) {
  const kept = new Map();
  for (const record of records) {
    const held = kept.get(record.id);
    if (held === undefined || better(record, held)) kept.set(record.id, record);
  }
  return [...kept.values()].sort((a, b) => (a.ms ?? a.startMs ?? 0) - (b.ms ?? b.startMs ?? 0));
}

const unknownCount = (invocation) =>
  sumOf(
    invocation.entries.map((item) =>
      item.complete ? Object.values(item.tokens).filter((value) => value === null).length : 10,
    ),
  );

function recordedChanges(files) {
  const changes = new Map();
  for (const { source } of files) {
    for (const [field, key] of [
      ["modelChanges", "toModel"],
      ["cliChanges", "toCli"],
    ]) {
      for (const change of source.data?.[field] ?? []) {
        if (change?.role !== "worker") continue;
        const ms = timeOf(change);
        const held = changes.get(ms) ?? { ms, toModel: null, toCli: null };
        held[key] = change.to ?? null;
        changes.set(ms, held);
      }
    }
  }
  return [...changes.values()].sort((a, b) => a.ms - b.ms);
}

/** Merges the recorded worker changes with the log switches. A recorded fact wins. */
function switchesOf(loop, conflicts) {
  const logged = loop.log?.switches ?? [];
  const worker = loop.invocations.filter((invocation) => invocation.role === "worker");
  const turns = turnKeys(
    loop.invocations.filter((invocation) => invocation.role !== "orchestrator"),
  );
  const recorded = recordedChanges(loop.files).map((change, index) => {
    const results = loop.results.filter(
      (result) => result.role === "worker" && result.ms <= change.ms,
    );
    const derived = results.at(-1)?.quotaExhausted
      ? "quota"
      : results.length > 1 && results.slice(-2).every((result) => result.timedOut)
        ? "worker-timeouts"
        : "unknown";
    const note = logged[index] ?? {};
    const after = worker.find((invocation) => invocation.ms > change.ms);
    const toCli = change.toCli ?? after?.cli ?? worker.at(-1)?.cli;
    const toModel = change.toModel ?? after?.model;
    for (const [field, held, said] of [
      ["toCli", toCli, note.toCli],
      ["toModel", toModel, note.toModel],
      ["trigger", derived === "unknown" ? undefined : derived, note.trigger],
    ]) {
      if (held && said && held !== said) conflicts.push({ run: loop.run, field });
    }
    const before = turnKeys(
      loop.invocations.filter(
        (invocation) => invocation.role !== "orchestrator" && invocation.ms <= change.ms,
      ),
    ).size;
    return {
      cause: note.cause ?? "unknown",
      trigger: derived === "unknown" ? (note.trigger ?? "unknown") : derived,
      toCli: safeCli(toCli),
      toModel: safeModel(toModel),
      stepsBefore: before,
      stepsAfter: turns.size - before,
    };
  });
  const extra = logged.slice(recorded.length).map((note) => ({
    cause: note.cause ?? "unknown",
    trigger: note.trigger ?? "unknown",
    toCli: safeCli(note.toCli),
    toModel: safeModel(note.toModel),
    stepsBefore: note.atStep ?? "unavailable",
    stepsAfter: note.atStep === undefined ? "unavailable" : Math.max(0, turns.size - note.atStep),
  }));
  return [...recorded, ...extra];
}

const turnKeys = (invocations) =>
  new Set(invocations.map((invocation) => `${invocation.attempt}:${invocation.step}`));

/** Fills the CLI and model that no event records, from the log. A recorded value wins. */
function applyLog(loop, conflicts) {
  const roles = loop.log?.roles ?? {};
  for (const invocation of loop.invocations) {
    const note = roles[invocation.role] ?? {};
    const switched =
      invocation.role === "worker"
        ? (loop.log?.switches ?? []).findLast((item) => invocation.step > item.atStep)
        : undefined;
    const said = {
      cli: switched?.toCli ?? note.cli,
      model: switched?.toModel ?? note.model,
      effort: switched?.toEffort ?? note.effort,
    };
    const recorded = invocation.model ?? invocation.entries[0]?.model;
    if (recorded && said.model && recorded !== said.model) {
      conflicts.push({ run: loop.run, field: "model" });
    }
    if (invocation.cli && said.cli && invocation.cli !== said.cli) {
      conflicts.push({ run: loop.run, field: "cli" });
    }
    invocation.cli ??= said.cli ?? null;
    invocation.effort ??= said.effort ?? null;
    invocation.model ??= invocation.entries[0]?.model ?? said.model ?? null;
    invocation.entries = invocation.entries.map((item) => ({
      ...item,
      model: item.model ?? said.model ?? null,
    }));
  }
}

function buildLoop(chain, records, conflicts) {
  const files = chain.files;
  const attempts = unique(
    files.flatMap((file) => file.attempts),
    (a, b) => a.size > b.size || (a.size === b.size && b.outcome === "incomplete"),
  );
  const meta = files.find((file) => file.meta)?.meta ?? null;
  const loop = {
    files,
    meta,
    attempts,
    invocations: unique(
      files.flatMap((file) => file.invocations),
      (a, b) => unknownCount(a) < unknownCount(b),
    ),
    results: unique(files.flatMap((file) => file.results)),
    incomplete: files.every((file) => file.incomplete),
    interactive: files.every((file) => file.source.kind === "jsonl"),
    missing: Math.max(0, (meta?.attempts ?? 0) - attempts.length),
  };
  loop.run = `run-${short(attempts[0]?.id ?? [...chain.keys].sort()[0])}`;
  const matches = records.filter(
    (record) =>
      record.run === loop.run ||
      (meta !== null && record.batch === meta.batch && record.issue === meta.issue),
  );
  if (matches.length > 1) conflicts.push({ run: loop.run, field: "run" });
  matches.forEach((record) => (record.used = true));
  loop.log = matches[0] ?? null;
  if (loop.log?.issue !== undefined && meta?.issue !== null && meta !== null) {
    if (loop.log.issue !== meta.issue) conflicts.push({ run: loop.run, field: "issue" });
  }
  loop.issue = meta?.issue ?? loop.log?.issue ?? null;
  loop.repo = meta?.repo ?? loop.log?.repo ?? null;
  applyLog(loop, conflicts);

  const ended = attempts.findLast((attempt) =>
    ["finished", "unresolved-compare"].includes(attempt.outcome),
  );
  const said = loop.log?.outcome;
  const recorded = ended?.outcome ?? attempts.at(-1)?.outcome ?? "unknown";
  if (said && !["unknown", "incomplete"].includes(recorded) && recorded !== said) {
    conflicts.push({ run: loop.run, field: "outcome" });
  }
  loop.outcome = ["unknown", "incomplete"].includes(recorded) ? (said ?? recorded) : recorded;
  const finishing = ended ?? (loop.outcome === "finished" ? attempts.at(-1) : undefined);
  loop.finish = ["finished", "unresolved-compare"].includes(loop.outcome)
    ? { ok: loop.outcome === "finished", ms: finishing?.finishMs ?? finishing?.startMs ?? 0 }
    : null;
  loop.accepted = loop.outcome === "finished" && finishing?.accepted === true;
  loop.switches = switchesOf(loop, conflicts);
  return loop;
}

// ---- Sums ---------------------------------------------------------------------------------

/** A sum with unknown parts is a partial known sum. It is never read as zero. */
function sumField(parts) {
  const values = parts.filter((part) => part.value !== null);
  if (parts.length === 0) return 0;
  if (values.length === 0) return "unavailable";
  const known = values.filter((part) => part.complete).length;
  const sum = round(sumOf(values.map((part) => part.value)));
  return known === parts.length ? sum : { sum, partial: true, known, total: parts.length };
}

/** As `sumField`, for a value with a lower and an upper bound. */
function sumRange(parts, digits = 10) {
  const values = parts.filter((part) => part !== null);
  if (parts.length === 0) return 0;
  if (values.length === 0) return "unavailable";
  const low = round(sumOf(values.map((part) => part.low)), digits);
  const high = round(sumOf(values.map((part) => part.high)), digits);
  const known = values.filter((part) => part.complete).length;
  const ambiguous = [...new Set(values.flatMap((part) => part.reasons))].sort();
  if (known === parts.length && low === high && ambiguous.length === 0) return low;
  return {
    low,
    high,
    ...(known === parts.length ? {} : { partial: true, known, total: parts.length }),
    ...(ambiguous.length > 0 ? { ambiguous } : {}),
  };
}

/** Cost and weighted tokens of one entry, or nulls when the model has no rate or no usage. */
function price(item) {
  const found = item.model === null ? null : rateOf(item.model);
  const tokens = item.tokens;
  if (!found || Object.values(tokens).every((value) => value === null)) {
    return { cost: null, weightedInput: null, weightedOutput: null };
  }
  let missing = Object.values(tokens).some((value) => value === null);
  let lifetimeRange = false;
  const costs = [];
  const inputs = [];
  const outputs = [];
  for (const option of found.tiers) {
    const lifetimes = Object.values(option.write);
    let writes = 0;
    for (const [field, lifetime] of [
      ["cacheWrite5m", "5m"],
      ["cacheWrite1h", "1h"],
    ]) {
      if (!tokens[field]) continue;
      if (option.write[lifetime] === undefined) missing = true;
      else writes += tokens[field] * option.write[lifetime];
    }
    let spread = [0, 0];
    if (tokens.cacheWriteUnknown) {
      if (lifetimes.length === 0) missing = true;
      else {
        spread = [Math.min(...lifetimes), Math.max(...lifetimes)].map(
          (value) => tokens.cacheWriteUnknown * value,
        );
        if (spread[0] !== spread[1]) lifetimeRange = true;
      }
    }
    for (const unknownWrites of spread) {
      const inputCost =
        (tokens.input ?? 0) * option.input +
        (tokens.cacheRead ?? 0) * option.cacheRead +
        writes +
        unknownWrites;
      const outputCost = (tokens.output ?? 0) * option.output;
      costs.push((inputCost + outputCost) / 1e6);
      inputs.push(inputCost / option.input);
      outputs.push(outputCost / option.input);
    }
  }
  const range = (values, reasons) => ({
    low: Math.min(...values),
    high: Math.max(...values),
    complete: item.complete && !missing,
    reasons,
  });
  const lifetime = lifetimeRange ? ["cache-write-lifetime"] : [];
  return {
    cost: range(costs, [...found.ambiguity, ...item.ambiguity, ...lifetime]),
    weightedInput: range(inputs, []),
    weightedOutput: range(outputs, []),
  };
}

function ratio(numerator, denominator, partial = false) {
  if (!denominator) return "unavailable";
  const value = round(numerator / denominator, 4);
  return partial ? { value, partial: true } : value;
}

/** Cache reads or writes over normalized input, from summed tokens and never averaged ratios. */
function cacheRatio(items, fields) {
  const inputFields = TOKEN_FIELDS.filter((field) => field !== "output");
  const usable = items.filter((item) => inputFields.every((field) => item.tokens[field] !== null));
  const total = (names) =>
    sumOf(usable.map((item) => sumOf(names.map((name) => item.tokens[name]))));
  const value = ratio(total(fields), total(inputFields));
  const known = usable.filter((item) => item.complete).length;
  return value === "unavailable" || known === items.length
    ? value
    : { value, partial: true, known, total: items.length };
}

/** The totals of entries of one model. */
function modelTotals(items) {
  const priced = items.map(price);
  return {
    tokens: {
      ...Object.fromEntries(
        TOKEN_FIELDS.map((field) => [
          field,
          sumField(items.map((item) => ({ value: item.tokens[field], complete: item.complete }))),
        ]),
      ),
      weightedInput: sumRange(
        priced.map((item) => item.weightedInput),
        4,
      ),
      weightedOutput: sumRange(
        priced.map((item) => item.weightedOutput),
        4,
      ),
    },
    cacheReadRatio: cacheRatio(items, ["cacheRead"]),
    cacheWriteRatio: cacheRatio(items, ["cacheWrite5m", "cacheWrite1h", "cacheWriteUnknown"]),
    costUsd: sumRange(priced.map((item) => item.cost)),
  };
}

const costOf = (items) => sumRange(items.map((item) => price(item).cost));

/** Tokens of different models never add, so every token total sits under its model. */
function consumption(items) {
  const byModel = new Map();
  for (const item of items) {
    const name = safeModel(item.model);
    if (!byModel.has(name)) byModel.set(name, []);
    byModel.get(name).push(item);
  }
  return {
    byModel: Object.fromEntries(
      [...byModel.keys()].sort().map((name) => [name, modelTotals(byModel.get(name))]),
    ),
    costUsd: costOf(items),
  };
}

function divide(value, divisor) {
  if (typeof value === "number") return round(value / divisor);
  if (!isJsonObject(value)) return value;
  const scaled = { ...value };
  for (const key of ["sum", "low", "high"]) {
    if (key in scaled) scaled[key] = round(scaled[key] / divisor);
  }
  return scaled;
}

function median(values) {
  if (values.length === 0) return "unavailable";
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
const maximum = (values) =>
  values.length === 0 ? "unavailable" : values.reduce((a, b) => Math.max(a, b));

// ---- Report -------------------------------------------------------------------------------

function contextByRole(invocations) {
  return Object.fromEntries(
    ROLE_KINDS.map((role) => {
      const own = invocations.filter((invocation) => invocation.role === role);
      const sizes = own.map((item) => item.contextTokens).filter((value) => value !== null);
      return [
        role,
        {
          invocations: own.length,
          contextKnown: sizes.length,
          contextTokensPeak: maximum(sizes),
          contextTokensMedian: median(sizes),
          compactions: own.filter((item) => item.compacted).length,
          compactionObservable: own.filter((item) => COMPACTION_CLIS.has(item.cli)).length,
          promptBytes: sumOf(own.map((item) => item.promptBytes)),
        },
      ];
    }),
  );
}

/** Idle time, resumed turns, and zero cache reads for each role, over recorded sessions. */
function idleByRole(loops) {
  const roles = Object.fromEntries(
    ROLE_KINDS.map((role) => [
      role,
      { firstTurns: 0, resumedTurns: 0, gaps: [], unavailable: 0, zero: 0, suspected: 0 },
    ]),
  );
  for (const loop of loops) {
    const last = new Map();
    for (const invocation of loop.invocations) {
      const role = roles[invocation.role];
      const previous = last.get(invocation.session);
      last.set(invocation.session, invocation);
      if (previous === undefined) {
        role.firstTurns += 1;
        continue;
      }
      role.resumedTurns += 1;
      const { startMs } = invocation;
      if (startMs === null || previous.ms === null || startMs < previous.ms) role.unavailable += 1;
      else role.gaps.push((startMs - previous.ms) / 1000);
      if (invocation.turn?.cacheRead !== 0) continue;
      role.zero += 1;
      if (invocation.turn.write > 0 && !invocation.compacted) role.suspected += 1;
    }
  }
  return Object.fromEntries(
    Object.entries(roles).map(([name, role]) => [
      name,
      {
        firstTurns: role.firstTurns,
        resumedTurns: role.resumedTurns,
        idleSeconds: {
          count: role.gaps.length,
          median: median(role.gaps),
          max: maximum(role.gaps),
        },
        idleUnavailable: role.unavailable,
        zeroReadResumed: role.zero,
        suspectedExpiry: {
          count: role.suspected,
          evidence: "zero cache read and a cache rewrite on a resumed turn with no compaction",
        },
      },
    ]),
  );
}

function issuesOf(loops) {
  const issues = new Map();
  for (const loop of loops) {
    if (loop.issue === null) continue;
    const key = `${loop.repo}\n${loop.issue}`;
    const issue = issues.get(key) ?? { loops: [] };
    issue.loops.push(loop);
    issues.set(key, issue);
  }
  for (const issue of issues.values()) {
    const last = issue.loops
      .filter((loop) => loop.finish)
      .sort((a, b) => a.finish.ms - b.finish.ms)
      .at(-1);
    issue.completed = last?.finish.ok === true;
    issue.accepted = issue.completed && last.accepted;
    const classes = new Set(
      issue.loops
        .map((loop) => loop.log?.complexity)
        .filter((value) => value && value !== "unknown"),
    );
    issue.complexity = classes.size === 1 ? [...classes][0] : "unknown";
    issue.causes = issue.loops.flatMap((loop) => loop.switches.map((item) => item.cause));
    // An interactive file records no switch, so only the log can state that none happened.
    issue.unrecorded = issue.loops.some((loop) => loop.interactive && !loop.log?.switches);
  }
  return [...issues.values()];
}

function routing(loops, issues) {
  const completed = issues.filter((issue) => issue.completed);
  const simple = issues.filter((issue) => issue.complexity === "simple");
  const capability = (issue) =>
    issue.causes.some((cause) => cause === "stall" || cause === "timeout-promotion");
  const open = (issue) => issue.unrecorded || issue.causes.includes("unknown");
  const unknown = (issue) => !capability(issue) && open(issue);
  const simpleAttempts = sumOf(
    simple.flatMap((issue) => issue.loops.map((loop) => loop.attempts.length + loop.missing)),
  );
  // A switch of unknown cause can be a stall, so its issue stays out of the numerator.
  const stalled = (issue) => issue.causes.includes("stall");
  const clean = simple.filter((issue) => issue.completed && !stalled(issue) && !open(issue)).length;
  const unsure = simple.filter((issue) => issue.completed && !stalled(issue) && open(issue)).length;
  const switches = loops.flatMap((loop) => loop.switches);
  const reasons = {};
  for (const loop of loops) {
    const reason = loop.log?.complexityReason ?? "unknown";
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  return {
    switchesByCause: Object.fromEntries(
      CAUSES.map((cause) => [cause, switches.filter((item) => item.cause === cause).length]),
    ),
    simpleCompletedWithoutStallSwitch: clean,
    simpleCompletedWithUnknownSwitch: unsure,
    simpleAttempts,
    simpleRate: ratio(clean, simpleAttempts, unsure > 0),
    unclassifiedIssues: issues.filter((issue) => issue.complexity === "unknown").length,
    complexityReasons: reasons,
    completionsWithNoCapabilityChange: completed.filter(
      (issue) => !capability(issue) && !unknown(issue),
    ).length,
    completionsWithAvailabilityChangeOnly: completed.filter(
      (issue) => issue.causes.length > 0 && !capability(issue) && !unknown(issue),
    ).length,
    completionsWithCapabilityChange: completed.filter(capability).length,
    completionsWithUnknownChange: completed.filter(unknown).length,
  };
}

/** The consumption that only the log holds: parent sessions, once each, and batch preparation. */
function loggedConsumption(records, conflicts) {
  const toEntry = (record) => {
    const tokens = {
      input: record.inputTokens ?? null,
      cacheRead: record.cacheReadTokens ?? null,
      cacheWrite5m: record.cacheWrite5mTokens ?? null,
      cacheWrite1h: record.cacheWrite1hTokens ?? null,
      cacheWriteUnknown: record.cacheWriteTokens ?? null,
      output: record.outputTokens ?? null,
    };
    return entry(record.model, tokens);
  };
  const once = (type, keyOf) => {
    const kept = new Map();
    for (const record of records.filter((item) => item.type === type)) {
      const key = keyOf(record);
      const held = kept.get(key);
      if (held === undefined) kept.set(key, record);
      else if (canonical(held) !== canonical(record)) conflicts.push({ run: null, field: type });
    }
    return [...kept.values()];
  };
  const parents = once("parent", (record) => `${record.parentSession}\n${record.model}`);
  return {
    sessions: new Set(parents.map((record) => record.parentSession)),
    parent: parents.map(toEntry),
    prep: once("prep", (record) => `${record.batch}\n${record.model}`).map(toEntry),
    allowance: once("allowance", canonical).map(({ cli, window, unit, before, after }) => ({
      cli,
      window: window ?? "unknown",
      unit: unit ?? "unknown",
      before,
      after,
      used: after >= before ? round(after - before) : "unavailable",
    })),
  };
}

const repoLabel = (repo) => (repo === null ? "unknown" : `repo-${short(repo)}`);

function loopRow(loop) {
  const own = (role) => loop.invocations.filter((invocation) => invocation.role === role);
  const route = own("worker")
    .map((item) => `${safeCli(item.cli)}:${safeModel(item.model)}`)
    .filter((value, index, all) => value !== all[index - 1]);
  const note = loop.log?.roles?.worker;
  return {
    run: loop.run,
    repo: repoLabel(loop.repo),
    issue: loop.issue ?? "unknown",
    source: loop.meta ? "batch" : loop.interactive ? "interactive" : "headless",
    attempts: loop.attempts.length + loop.missing,
    outcome: loop.outcome,
    accepted: loop.accepted,
    complexity: loop.log?.complexity ?? "unknown",
    complexityReason: loop.log?.complexityReason ?? "unknown",
    initialWorker: route[0] ?? (note ? `${safeCli(note.cli)}:${safeModel(note.model)}` : "unknown"),
    route,
    switches: loop.switches,
    workerTurns: turnKeys(own("worker")).size,
    reviewerTurns: turnKeys(own("reviewer")).size,
    validRejects: loop.results.filter(
      (result) => result.role === "reviewer" && result.verdict === "reject",
    ).length,
    orchestratorTurns: own("orchestrator").length,
    costUsd: costOf(loop.entries),
  };
}

function groupRows(loops) {
  const groups = new Map();
  for (const loop of loops) {
    for (const invocation of loop.invocations) {
      for (const item of invocation.entries) {
        const row = {
          run: loop.run,
          issue: loop.issue ?? "unknown",
          role: invocation.role,
          cli: safeCli(invocation.cli),
          model: safeModel(item.model),
          effort: safeEffort(invocation.effort),
          session: `session-${short(invocation.session)}`,
        };
        const key = canonical(row);
        if (!groups.has(key)) groups.set(key, { row, items: [] });
        groups.get(key).items.push(item);
      }
    }
  }
  return [...groups.values()].map(({ row, items }) => ({
    ...row,
    invocations: items.length,
    ...modelTotals(items),
  }));
}

/** Builds the aggregate report. The output holds numbers, fixed words, names, and opaque labels. */
export function buildReport({ sources, log, badLines = [] }) {
  const records = log.map((record) => ({ ...record }));
  const conflicts = [];
  const loops = joinSources(sources.map(analyzeSource)).map((chain) =>
    buildLoop(
      chain,
      records.filter((record) => record.type === "run"),
      conflicts,
    ),
  );
  const invocations = loops.flatMap((loop) => loop.invocations);
  for (const loop of loops) {
    loop.entries = loop.invocations.flatMap((invocation) => invocation.entries);
    // A counted attempt with no transcript has unknown consumption.
    for (let index = 0; index < loop.missing; index += 1) {
      loop.entries.push(entry(null, unknownTokens(), false));
    }
  }
  const issues = issuesOf(loops);
  const logged = loggedConsumption(records, conflicts);
  const loopItems = loops.flatMap((loop) => loop.entries);
  const interactive = loops.filter((loop) => loop.interactive);
  const unmeasured = interactive.filter((loop) => !logged.sessions.has(loop.log?.parentSession));
  // An interactive loop with no parent total holds unknown parent consumption.
  const allItems = [
    ...loopItems,
    ...logged.parent,
    ...logged.prep,
    ...unmeasured.map(() => entry(null, unknownTokens(), false)),
  ];

  const completed = issues.filter((issue) => issue.completed).length;
  const accepted = issues.filter((issue) => issue.accepted).length;
  const attempts = sumOf(loops.map((loop) => loop.attempts.length + loop.missing));
  const unknownIssueLoops = loops.filter((loop) => loop.issue === null).length;
  const rows = loops.map(loopRow);
  const results = loops.flatMap((loop) => loop.results).filter((item) => item.role === "reviewer");
  const verdicts = (value) => results.filter((result) => result.verdict === value).length;
  const reviewerTurns = sumOf(rows.map((row) => row.reviewerTurns));
  const total = consumption(allItems);
  const partialIssues = unknownIssueLoops > 0;

  const status = (invocation) => {
    if (invocation.entries.every((item) => Object.values(item.tokens).every((v) => v === null))) {
      return "unknown";
    }
    return unknownCount(invocation) === 0 ? "known" : "partial";
  };
  const statuses = invocations.map(status);
  const replaced = (reason) => invocations.filter((item) => item.replaced === reason).length;

  return {
    ratesDate: RATES_DATE,
    coverage: {
      inputs: new Set([...sources.map((s) => s.ordinal), ...badLines.map((line) => line.input)])
        .size,
      badLines,
      incompleteHistory: loops.filter((loop) => loop.incomplete).length,
      unknownIssueLoops,
      attemptsWithoutTranscript: sumOf(loops.map((loop) => loop.missing)),
      missingBaselines: invocations.filter((item) => item.missingBaseline).length,
      counterResets: invocations.filter((item) => item.reset).length,
      invocations: {
        total: invocations.length,
        known: statuses.filter((value) => value === "known").length,
        partial: statuses.filter((value) => value === "partial").length,
        unknown: statuses.filter((value) => value === "unknown").length,
      },
      parentTotals:
        interactive.length === 0 ? "not-applicable" : unmeasured.length ? "partial" : "complete",
      prepTotals: logged.prep.length > 0 ? "recorded" : "unavailable",
      logConflicts: [...new Map(conflicts.map((item) => [canonical(item), item])).values()],
      unmatchedRunRecords: records.filter((item) => item.type === "run" && !item.used).length,
    },
    totals: {
      loops: loops.length,
      attempts,
      issuesAttempted: issues.length,
      issuesCompleted: completed,
      issuesAccepted: accepted,
      completionPerAttempt: ratio(completed, attempts, partialIssues),
      completionPerIssue: ratio(completed, issues.length, partialIssues),
      workerTurns: sumOf(rows.map((row) => row.workerTurns)),
      reviewerTurns,
      orchestratorTurns: sumOf(rows.map((row) => row.orchestratorTurns)),
      reviewerAccepts: verdicts("accept"),
      validRejects: verdicts("reject"),
      reviewerTurnsWithoutVerdict: reviewerTurns - verdicts("accept") - verdicts("reject"),
      reviewerTurnsPerAcceptedIssue: ratio(reviewerTurns, accepted, partialIssues),
    },
    consumption: {
      loops: consumption(loopItems),
      parent:
        logged.parent.length > 0
          ? consumption(logged.parent)
          : interactive.length > 0
            ? "unavailable"
            : "not-applicable",
      prep: logged.prep.length > 0 ? consumption(logged.prep) : "unavailable",
      total,
    },
    perCompletedIssue:
      completed === 0
        ? "unavailable"
        : {
            byModel: Object.fromEntries(
              Object.entries(total.byModel).map(([name, value]) => [
                name,
                {
                  ...Object.fromEntries(
                    Object.entries(value.tokens).map(([field, sum]) => [
                      field,
                      divide(sum, completed),
                    ]),
                  ),
                  costUsd: divide(value.costUsd, completed),
                },
              ]),
            ),
            costUsd: divide(total.costUsd, completed),
          },
    unpricedModels: [...new Set(allItems.map((item) => safeModel(item.model)))]
      .filter((name) => name !== "unknown" && !rateOf(name))
      .sort(),
    rateSources: [...new Set(Object.values(RATES).map((item) => item.source))],
    routing: routing(loops, issues),
    context: {
      roles: contextByRole(invocations),
      replacements: {
        counterBreak: replaced("counterBreak"),
        modelOrCliChange: replaced("modelOrCliChange"),
        contextLimit: replaced("contextLimit"),
      },
    },
    idle: idleByRole(loops),
    allowance: logged.allowance,
    loops: rows,
    groups: groupRows(loops),
  };
}

// ---- Command ------------------------------------------------------------------------------

const USAGE = `Usage: node scripts/transcript-cost.mjs [--log <file>] <input>...
An input is a transcript file, a batch directory, or a directory of batch directories.`;

/** Runs the command and returns the exit code. No message holds an argument or a file content. */
export async function run(argv, io) {
  const inputs = [];
  let logFile = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help") {
      io.stdout(`${USAGE}\n`);
      return 0;
    }
    if (argument === "--log" && index + 1 < argv.length) logFile = argv[(index += 1)];
    else if (argument.startsWith("-")) {
      io.stderr(`unknown option\n${USAGE}\n`);
      return 2;
    } else inputs.push(argument);
  }
  if (inputs.length === 0) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  try {
    let log = [];
    if (logFile !== null) {
      const content = await readFile(logFile, "utf8").catch(() => {
        throw new InputError("log: cannot be read");
      });
      log = parseLog(content);
    }
    const { sources, badLines } = await readInputs(inputs);
    io.stdout(`${JSON.stringify(buildReport({ sources, log, badLines }), null, 2)}\n`);
    return 0;
  } catch (err) {
    // An unexpected message can quote a path or a line, so only the refusals above print.
    io.stderr(`${err instanceof InputError ? err.message : "internal error"}\n`);
    return err instanceof InputError ? 2 : 1;
  }
}

if (isEntryPoint(fileURLToPath(import.meta.url))) {
  process.exitCode = await run(process.argv.slice(2), {
    stdout: (value) => process.stdout.write(value),
    stderr: (value) => process.stderr.write(value),
  });
}
