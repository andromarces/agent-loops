// Reports context growth, cache use, and API-equivalent cost from saved transcripts. It reads files
// only and writes aggregates to stdout. docs/reference/transcript-cost.md holds the definitions.
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { transcriptAbortFromData } from "../src/batch/steps.mjs";
import { modelComparisonKey } from "../src/lib/agent-kinds.mjs";
import { ROLE_KINDS } from "../src/lib/args.mjs";
import { isEntryPoint } from "../src/lib/entrypoint.mjs";
import { sha256 } from "../src/lib/hash.mjs";
import { isJsonObject, tryParseJson } from "../src/lib/json.mjs";
import {
  latestWorkerNoRouteFromData,
  latestWorkerRateLimitedFromData,
  latestWorkerRefusedModelFromData,
  reviewerRefusalFromData,
} from "../src/lib/refusal.mjs";
import { acceptanceFailure } from "../src/lib/report-record.mjs";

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

/** A model id after the two documented alias steps only. */
const baseModel = (model) =>
  model.replace(/\[1m\]$/, "").replace(/^(anthropic|openai|deepseek)\//, "");

function rateOf(model) {
  const id = baseModel(model);
  return Object.hasOwn(RATES, id) ? RATES[id] : null;
}

const CLIS = ["claude", "codex", "agy", "opencode", "copilot", "muse"];
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const COMPACTION_CLIS = new Set(["claude", "codex", "opencode"]);
const TOKEN_FIELDS = [
  "input",
  "cacheRead",
  "cacheWrite5m",
  "cacheWrite1h",
  "cacheWriteUnknown",
  "output",
];
const CHILD_ROLES = ["worker", "reviewer"];
const CAUSES = ["availability", "timeout-promotion", "stall", "unknown"];
const TRIGGERS = [
  "quota",
  "worker-timeouts",
  "no-change-turns",
  "confirmed-blocker",
  "provider-safety",
  "refused-model",
  "no-route",
  "unknown",
];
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

// The only model ids that print as written: the rate table, the public aliases, and the public ids
// that the repository docs name. Every other id prints as an opaque label.
const PUBLIC_MODELS = new Set([
  ...Object.keys(RATES),
  "auto",
  "fable",
  "opus",
  "sonnet",
  "haiku",
  "gemini-3.8-flash-low",
  "opencode-go/claude-haiku-5-5",
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/glm-5.3-flash",
  "opencode-go/gpt-5.6-luna",
  "opencode-go/subq-savant-1.4-free",
]);

function modelLabel(value) {
  if (value === null || value === undefined) return "unknown";
  const id = String(value);
  return PUBLIC_MODELS.has(baseModel(id)) ? id : `model-${short(id)}`;
}

const cliLabel = (value) =>
  value === null || value === undefined ? "unknown" : CLIS.includes(value) ? value : "other";
const effortLabel = (value) =>
  value === null || value === undefined ? "unknown" : EFFORTS.includes(value) ? value : "other";

const isCount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value) => (isCount(value) ? value : null);
const round = (value, digits = 10) => Math.round(value * 10 ** digits) / 10 ** digits;
const sumOf = (values) => values.reduce((sum, value) => sum + value, 0);
const short = (text) => sha256(text).slice(0, 8);
/** A fixed text order that reads each run of digits as a number. */
const order = (a, b) => a.localeCompare(b, "en", { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
const compareRank = (a, b) =>
  a.map((value, index) => value - b[index]).find((difference) => difference !== 0) ?? 0;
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
  role: oneOf(CHILD_ROLES),
  attempt: (value) => integer(value) && value > 0,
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
    reading: oneOf(["used", "remaining"]),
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
    ["cli", "reading", "before", "after"].every((field) => record[field] !== undefined),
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
      if (typeof type !== "string" || !Object.hasOwn(LOG_FIELDS, type)) {
        fail("wrong value of type");
      }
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
  const path = resolve(file);
  let bad = 0;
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
    else {
      bad += 1;
      badLines.push({ input: ordinal, line: number });
    }
  }
  lines.close();
  input.destroy();
  if (format !== "headless") return { ordinal, kind: "jsonl", data: events, meta, path, bad };
  const content = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
  try {
    const data = JSON.parse(content);
    if (isJsonObject(data) && Array.isArray(data.events)) {
      return { ordinal, kind: "headless", data, meta, path, bad: 0 };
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
      status: loop.status,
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

// ---- Scope and join -----------------------------------------------------------------------

/**
 * The events of one source, and the stopped worker result that its writer copied from another file
 * (ADR 0405), or null. No run starts with a result, so the copy ends at the first boundary. The
 * file of the stopped run holds the same event.
 */
function eventsOf(source) {
  const events = (source.kind === "jsonl" ? source.data : (source.data?.events ?? [])).filter(
    isJsonObject,
  );
  const boundary = events.findIndex((event) => event.type === "continued");
  const copied =
    events[0]?.type === "result" && events[0].mainWorkTreeStop === true && boundary !== -1;
  return copied
    ? { events: events.slice(boundary + 1), copiedStop: `${sha256(canonical(events[0]))}#0` }
    : { events, copiedStop: null };
}

/** The facts of one source that decide which sources belong to one loop. */
function sourceFacts(source) {
  const { kind, data, meta } = source;
  const { events, copiedStop } = eventsOf(source);
  const key = sha256(canonical([kind, data, meta]));
  const seen = new Map();
  // An identity is the event and its position among equal events of one source.
  const ids = events.map((event) => {
    const hash = sha256(canonical(event));
    const nth = seen.get(hash) ?? 0;
    seen.set(hash, nth + 1);
    return `${hash}#${nth}`;
  });
  const times = events.map(timeOf).filter((ms) => ms !== null);
  return {
    source,
    kind,
    data,
    meta,
    key,
    events,
    ids,
    bad: source.bad ?? 0,
    paths: new Set(source.path ? [source.path] : []),
    firstMs: times[0] ?? null,
    lastMs: times.at(-1) ?? null,
    cwd: data?.cwd ?? null,
    issue: integer(meta?.issue) ? `${meta.repo}\n${meta.issue}` : null,
    loop: meta ? `${meta.batch}/${meta.key}` : null,
    sessions: new Set(
      ROLE_KINDS.map((role) => data?.roles?.[role]?.sessionId).filter(
        (id) => typeof id === "string" && id !== "",
      ),
    ),
    carried: events.some((event) => event.type === "continued"),
    continueFrom: data?.options?.continueFrom ?? null,
    predecessor: false,
    copiedStop,
  };
}

/** Whether `from` names the file of `source`: the same path, or its name with a shared session. */
function namesFile(from, source, sessions) {
  if (source.paths.has(from)) return true;
  const shares = [...source.sessions].some((id) => sessions.has(id));
  return shares && [...source.paths].some((path) => basename(path) === basename(from));
}

/** Marks a successor whose recorded predecessor is among the inputs, and returns the pairs. */
function predecessorLinks(sources) {
  const pairs = [];
  for (const later of sources) {
    if (!later.continueFrom) continue;
    for (const earlier of sources) {
      if (earlier === later || earlier.cwd !== later.cwd) continue;
      // A predecessor ends before its successor starts, so an overwritten file does not link.
      if ((earlier.lastMs ?? 0) > (later.firstMs ?? Infinity)) continue;
      if (!namesFile(later.continueFrom, earlier, later.sessions)) continue;
      later.predecessor = true;
      pairs.push([earlier, later]);
    }
  }
  return pairs;
}

const isPrefix = (a, b) =>
  a.ids.length > 0 && a.ids.length <= b.ids.length && a.ids.every((id, i) => id === b.ids[i]);

/** A carried or copied file: the events of one start the events of the other. */
const sameLineage = (a, b) =>
  a.kind === b.kind && a.cwd === b.cwd && (isPrefix(a, b) || isPrefix(b, a));

const sharesSession = (a, b) => a.cwd === b.cwd && [...a.sessions].some((id) => b.sessions.has(id));

/**
 * Joins sources of one loop: a batch loop record, a carried or copied event list, a recorded
 * predecessor, or a role session id. Sources of two issues never join.
 */
function joinSources(sources) {
  // Equal inputs are one source. The order of the inputs never reaches the result.
  const unique = new Map();
  for (const source of sources.map(sourceFacts)) {
    const held = unique.get(source.key);
    if (!held) unique.set(source.key, source);
    else {
      source.paths.forEach((path) => held.paths.add(path));
      held.bad = Math.max(held.bad, source.bad);
    }
  }
  const all = [...unique.values()]
    .filter((item) => item.loop !== null || item.events.length > 0 || item.data?.events)
    .sort((a, b) => order(a.key, b.key));
  const group = new Map(all.map((item) => [item, { files: [item], issues: new Set() }]));
  for (const item of all) if (item.issue !== null) group.get(item).issues.add(item.issue);
  const union = (a, b) => {
    const left = group.get(a);
    const right = group.get(b);
    if (left === right) return;
    const issues = new Set([...left.issues, ...right.issues]);
    if (issues.size > 1) return;
    left.issues = issues;
    for (const file of right.files) {
      left.files.push(file);
      group.set(file, left);
    }
  };
  const links = predecessorLinks(all);
  const pairs = (relation) => {
    for (let i = 0; i < all.length; i += 1) {
      for (let j = i + 1; j < all.length; j += 1)
        if (relation(all[i], all[j])) union(all[i], all[j]);
    }
  };
  pairs((a, b) => a.loop !== null && a.loop === b.loop);
  pairs(sameLineage);
  links.forEach(([a, b]) => union(a, b));
  pairs(
    (a, b) => a.cwd === b.cwd && (a.ids.includes(b.copiedStop) || b.ids.includes(a.copiedStop)),
  );
  pairs(sharesSession);
  const chains = [...new Set(group.values())].map((chain) => chain.files);
  const dropped = [...unique.values()].filter((item) => !all.includes(item));
  return { chains, dropped };
}

// ---- One joined timeline ------------------------------------------------------------------

/** The value of a role field at `ms`, from the recorded changes and the final value. */
function valueAt(changes, role, ms, final) {
  const own = (Array.isArray(changes) ? changes : []).filter((change) => change?.role === role);
  if (own.length === 0) return final ?? null;
  const next = own.find((change) => ms !== null && timeOf(change) > ms);
  return (next ? next.from : own.at(-1).to) ?? null;
}

function splitAttempts(events) {
  const segments = [[]];
  for (const event of events) {
    if (event.type === "continued" && segments.at(-1).length > 0) segments.push([]);
    segments.at(-1).push(event);
  }
  return segments;
}

/** Whether a continuation after segment `index` could have changed the role (ADR 0183, 0274). */
function mayHaveChanged(role, segments, index) {
  if (role === "orchestrator") return false;
  const boundary = segments[index + 1][0].earlier;
  const earlier = {
    events: segments.slice(0, index + 1).flat(),
    exitCode: boundary?.exitCode,
    error: boundary?.error,
    options: { maxSteps: boundary?.maxSteps },
  };
  if (role === "reviewer") return reviewerRefusalFromData(earlier) === "provider-safety";
  return (
    latestWorkerRefusedModelFromData(earlier) !== null ||
    latestWorkerNoRouteFromData(earlier) ||
    latestWorkerRateLimitedFromData(earlier)
  );
}

/**
 * The time of the last point of a segment where a worker timeout promotion was possible, or null.
 * A rewrite of the transcript drops the change record of that segment.
 */
function promotionPoint(segment) {
  let streak = 0;
  let point = null;
  for (const event of segment) {
    if (event.type !== "result" || event.role !== "worker") continue;
    streak = event.result?.timedOut === true ? streak + 1 : 0;
    const changed = event.result?.mainWorkTreeChanged;
    const kept = Array.isArray(changed) ? changed.length > 0 : Boolean(changed);
    if (streak >= 2 && !kept) point = timeOf(event);
  }
  return point;
}

/**
 * The CLI, model, and effort of each role for each segment of a headless transcript. The last
 * segment is the run that the file records. An earlier segment is a carried copy, and a value
 * that the file cannot recover is null with `lost` set.
 */
function segmentRoles(data, segments) {
  const last = segments.length - 1;
  const lastMs = (index) => timeOf(segments[index].findLast((event) => timeOf(event) !== null));
  const views = [];
  // The times after which a role can have changed with no record.
  const doubts = [];
  views[last] = (role, ms) => {
    const record = data.roles?.[role];
    return {
      cli: valueAt(data.cliChanges, role, ms, record?.kind),
      model: valueAt(data.modelChanges, role, ms, record?.model ?? record?.resolvedModel),
      effort: record?.effort ?? null,
      lost: false,
    };
  };
  for (let index = last - 1; index >= 0; index -= 1) {
    const ends = {};
    for (const role of ROLE_KINDS) {
      const record = data.roles?.[role];
      const after = segments[index + 1];
      if (index === last - 1) {
        // The file holds the change records of its own continuation.
        const end = lastMs(index);
        const changed = [data.modelChanges, data.cliChanges].some(
          (changes) =>
            Array.isArray(changes) &&
            changes.some(
              (change) =>
                change?.role === role &&
                timeOf(change) > end &&
                timeOf(change) <= (timeOf(after.find((event) => event.role === role)) ?? Infinity),
            ),
        );
        ends[role] = {
          cli: valueAt(data.cliChanges, role, end, record?.kind),
          model: valueAt(data.modelChanges, role, end, record?.model),
          // No record holds an earlier effort.
          effort: changed && role === "reviewer" ? null : (record?.effort ?? null),
          lost: false,
        };
        continue;
      }
      const start = views[index + 1](role, timeOf(after[0]));
      const changeable = mayHaveChanged(role, segments, index);
      if (changeable) doubts.push({ role, ms: lastMs(index) });
      ends[role] = changeable
        ? {
            // A continuation never changes the worker CLI or effort.
            cli: role === "reviewer" ? null : start.cli,
            model: null,
            effort: role === "reviewer" ? null : start.effort,
            lost: true,
          }
        : start;
    }
    const point = promotionPoint(segments[index]);
    if (point !== null) doubts.push({ role: "worker", ms: point });
    views[index] = (role, ms) =>
      role === "worker" && point !== null && ms < point
        ? { ...ends[role], model: null, lost: true }
        : ends[role];
  }
  return { views, doubts };
}

function attemptOutcome(segment, { exit, recorded }) {
  const finish = segment.findLastIndex(
    (event) => event.type === "action" && event.action?.action === "finish",
  );
  const refused = segment.slice(finish + 1).some((event) => event.type === "refusal");
  const finishIndex = finish >= 0 && !refused ? finish : null;
  let outcome = "incomplete";
  if (!recorded) return { outcome, finishIndex };
  if (finishIndex !== null && exit === 0) outcome = "finished";
  else if (exit === 4) outcome = "unresolved-compare";
  else if (transcriptAbortFromData({ events: segment }, exit) !== null) outcome = "aborted";
  else if (exit === 130) outcome = "interrupted";
  else if (exit !== 0) outcome = "failed";
  return { outcome, finishIndex };
}

/** The batch loop statuses that end a loop, as `CONTROL_TERMINAL` of `src/batch/controls.mjs`. */
const ENDED_LOOPS = new Set(["succeeded", "failed", "skipped", "stopped"]);

/**
 * Whether a run segment holds the end that its writer recorded. Each write before the end holds exit
 * 1 and no error, so that pair records nothing.
 */
const recordedEnd = (exit, error) =>
  Number.isInteger(exit) && (exit !== 1 || (typeof error === "string" && error !== ""));

/** True when a headless segment dispatched a child that left no invocation and no refusal. */
function unanswered(segment, maxSteps) {
  return segment.some((event, index) => {
    const dispatched = { run_worker: "worker", run_reviewer: "reviewer" }[event.action?.action];
    if (event.type !== "action" || !dispatched || event.stepsUsed >= maxSteps) return false;
    const rest = segment.slice(index + 1);
    const next = rest.findIndex((item) => item.type === "action");
    return !rest
      .slice(0, next < 0 ? rest.length : next)
      .some(
        (item) =>
          item.type === "refusal" || (item.type === "invocation" && item.role === dispatched),
      );
  });
}

/** The accept that the gate of a run recorded, or null when the run recorded none. */
function recordedAccept(segment) {
  const last = segment.at(-1);
  return last?.type === "gate" && typeof last.acceptedSinceWorker === "boolean"
    ? last.acceptedSinceWorker
    : null;
}

/**
 * The copy of one attempt that holds the events of each other copy. Copies that do not contain each
 * other are a conflict, and their outcome stays unknown.
 */
function oneAttempt(copies) {
  const rank = (copy) => [
    copy.ids.length,
    Number(!copy.open),
    Number(copy.outcome !== "incomplete"),
    Number(copy.owned),
  ];
  const sorted = copies.toSorted(
    (a, b) => compareRank(rank(b), rank(a)) || order(a.outcome, b.outcome),
  );
  const [best] = sorted;
  const held = new Set(best.ids);
  const conflict = sorted.some((copy) => !copy.ids.every((id) => held.has(id)));
  return { ...best, conflict, ...(conflict ? { outcome: "unknown" } : {}) };
}

/** False when a child step of a JSONL file is absent: the number of absent steps. */
function missingSteps(events) {
  const steps = new Set(
    events
      .filter((event) => event.type === "invocation" && CHILD_ROLES.includes(event.role))
      .map((event) => event.stepsUsed)
      .filter(integer),
  );
  const highest = [...steps].reduce((a, b) => Math.max(a, b), 0);
  return highest - [...steps].filter((step) => step > 0).length;
}

/** A continuation writes these events, so a first segment that holds one is not the loop start. */
const provesEarlierRun = (segment) =>
  segment.some(
    (event) =>
      event.type === "worker-report" || (event.type === "pr-declared" && event.restored === true),
  );

/**
 * Merges the raw events of the sources of one loop. An event of several sources counts once, and it
 * takes its attempt and role values from the source whose own run wrote it.
 */
function timelineOf(files) {
  const merged = new Map();
  const attempts = new Map();
  const changes = new Map();
  const holes = new Set();
  const starts = new Set();
  const doubts = [];
  // Each file keeps its own event order. Files follow their first event, and the longer of two
  // that share it goes first, so a carried copy states the whole order.
  const ordered = [...files].sort(
    (a, b) =>
      (a.firstMs ?? 0) - (b.firstMs ?? 0) || b.ids.length - a.ids.length || order(a.key, b.key),
  );
  // A file with no event is a copy of the loop. It is an attempt only when nothing else is.
  const written = files.some((file) => file.events.length > 0);
  for (const file of ordered) {
    const { kind, data, events, ids } = file;
    for (const [field, key] of [
      ["modelChanges", "toModel"],
      ["cliChanges", "toCli"],
    ]) {
      for (const change of data?.[field] ?? []) {
        if (!CHILD_ROLES.includes(change?.role)) continue;
        const id = `${change.role}\n${change.at}`;
        const held = changes.get(id) ?? {
          role: change.role,
          ms: timeOf(change),
          toModel: null,
          toCli: null,
        };
        held[key] = change.to ?? null;
        changes.set(id, held);
      }
    }
    if (data === null || (events.length === 0 && (written || kind === "jsonl"))) continue;
    const segments = events.length > 0 ? splitAttempts(events) : [[]];
    const { views, doubts: found } = kind === "headless" ? segmentRoles(data, segments) : {};
    doubts.push(...(found ?? []));
    const separate = kind === "headless" && file.continueFrom && !file.carried;
    // A missing predecessor leaves the start of this file without a baseline.
    const missing =
      file.copiedStop === null
        ? separate && !file.predecessor
        : !files.some((other) => other.ids.includes(file.copiedStop));
    if (missing && ids.length > 0) holes.add(ids[0]);
    if (kind === "headless" && !file.continueFrom && !provesEarlierRun(segments[0])) {
      if (ids.length > 0) starts.add(ids[0]);
    }
    let offset = 0;
    segments.forEach((segment, number) => {
      const attemptId = ids[offset] ?? "empty";
      const owned = number === segments.length - 1;
      const next = segments[number + 1]?.[0].earlier;
      const exit = owned ? data?.exitCode : next?.exitCode;
      const error = owned ? data?.error : next?.error;
      const maxSteps = owned ? data?.options?.maxSteps : next?.maxSteps;
      // An interactive file records no end, so it has no open run.
      const headless = kind === "headless";
      const recorded = headless && recordedEnd(exit, error);
      const ended = recorded || ENDED_LOOPS.has(file.meta?.status);
      const { outcome, finishIndex } = headless
        ? attemptOutcome(segment, { exit, recorded })
        : { outcome: "unknown", finishIndex: null };
      const attempt = {
        id: attemptId,
        owned,
        outcome,
        ids: ids.slice(offset, offset + segment.length),
        startMs: timeOf(segment[0]),
        finishMs: finishIndex === null ? null : timeOf(segment[finishIndex]),
        accept: recordedAccept(segment),
        open: headless && !ended,
        // An ended run can still lose usage: a dispatch with no record, or no end of its own.
        lost: headless && ended && (!recorded || unanswered(segment, maxSteps ?? Infinity)),
      };
      attempts.set(attemptId, [...(attempts.get(attemptId) ?? []), attempt]);
      segment.forEach((event, index) => {
        const id = ids[offset + index];
        const roleView =
          views && ROLE_KINDS.includes(event.role)
            ? views[number](event.role, timeOf(event))
            : null;
        // A file records one session id for each role. It names the last call of the last run, or
        // a turn that has not confirmed it.
        const record = data.roles?.[event.role];
        const named =
          owned &&
          !record?.sessionUnconfirmed &&
          index ===
            segment.findLastIndex(
              (other) => other.type === "invocation" && other.role === event.role,
            );
        const identity = named ? (record?.sessionId ?? null) : null;
        const found = merged.get(id);
        if (!found) {
          merged.set(id, { id, event, attempt: attemptId, view: roleView, owned, identity });
        } else if (owned && !found.owned) {
          Object.assign(found, { view: roleView, owned, identity });
        } else if (owned === found.owned && roleView && found.view) {
          // A copy can hold a change record that a later rewrite dropped.
          found.view = {
            cli: found.view.cli ?? roleView.cli,
            model: found.view.model ?? roleView.model,
            effort: found.view.effort ?? roleView.effort,
            lost: found.view.lost && roleView.lost,
          };
        }
      });
      offset += segment.length;
    });
  }
  let previous = 0;
  const events = [...merged.values()].map((item) => {
    previous = timeOf(item.event) ?? previous;
    return { ...item, ms: previous };
  });
  const jsonl = files.every((file) => file.kind === "jsonl");
  const absent = jsonl ? missingSteps(events.map((item) => item.event)) : 0;
  const first = events[0];
  // A batch continues each transcript in place from its first run.
  const batch = files.some((file) => file.meta !== null);
  const started = jsonl
    ? absent === 0
    : Boolean(first) &&
      (starts.has(first.id) ||
        (batch &&
          !holes.has(first.id) &&
          !provesEarlierRun(
            events.filter((item) => item.attempt === first.attempt).map((i) => i.event),
          )));
  const earlierMissing =
    !jsonl &&
    Boolean(first) &&
    !started &&
    provesEarlierRun(events.filter((item) => item.attempt === first.attempt).map((i) => i.event));
  return {
    events,
    attempts: [...attempts.values()]
      .map(oneAttempt)
      .sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0) || order(a.id, b.id)),
    changes: [...changes.values()].sort((a, b) => a.ms - b.ms || order(a.role, b.role)),
    holes,
    doubts,
    started,
    jsonl,
    absentSteps: absent,
    missingHistory: holes.size + (earlierMissing && holes.size === 0 ? 1 : 0),
  };
}

/** The results, and each invocation with its turn number, joined to the result that ended it. */
function turnsOf(timeline) {
  const results = [];
  const invocations = [];
  const open = new Map();
  for (const item of timeline.events) {
    const { event } = item;
    const role = event.role;
    if (event.type === "result" && ROLE_KINDS.includes(role)) {
      const result = isJsonObject(event.result) ? event.result : {};
      const record = {
        id: item.id,
        role,
        ms: item.ms,
        attempt: item.attempt,
        verdict: isJsonObject(result.report) ? result.verdict : undefined,
        // A writer of `verdict` sets it, also to null, on each reviewer turn that ended ok.
        unread: result.status === "ok" && !("verdict" in result),
        timedOut: result.timedOut === true,
        quotaExhausted: result.quotaExhausted === true,
        refusedModel: typeof result.refusedModel === "string" ? result.refusedModel : null,
        noRoute: result.transient === "no-route",
        safetyRefusal: result.refusal === "provider-safety",
        contextLimit: result.errorKind === "context-limit",
      };
      results.push(record);
      const ended = open.get(role);
      if (ended) {
        ended.result = record;
        // A refused first turn refunds its step, and the result then records one step less.
        ended.refunded = record.refusedModel !== null && event.stepsUsed < ended.step;
        open.delete(role);
      }
    }
    if (event.type !== "invocation" || !ROLE_KINDS.includes(role)) continue;
    const invocation = {
      ...item,
      role,
      step: event.stepsUsed,
      key: `${item.attempt}:${event.stepsUsed}`,
      result: null,
      refunded: false,
    };
    invocations.push(invocation);
    open.set(role, invocation);
  }
  const charged = new Map();
  for (const invocation of invocations) {
    const { role, key, refunded } = invocation;
    const counts = role !== "orchestrator" && !refunded;
    if (counts && !charged.has(key)) charged.set(key, charged.size + 1);
    invocation.turn = counts ? charged.get(key) : charged.size;
  }
  return { results, invocations, childTurns: charged.size };
}

// ---- Log facts ----------------------------------------------------------------------------

/** The CLI that wrote a usage object, for an event file that names no CLI. Null when unsure. */
function inferCli(usage) {
  if (!isJsonObject(usage)) return null;
  const main = isJsonObject(usage.mainLoop) ? usage.mainLoop : {};
  const models = isJsonObject(usage.models) ? Object.values(usage.models) : [];
  const found = [
    [
      "claude",
      main.cache_read_input_tokens !== undefined ||
        main.cache_creation_input_tokens !== undefined ||
        models.some((entry) => entry?.inputTokens !== undefined),
    ],
    ["codex", main.cached_input_tokens !== undefined],
    ["opencode", isJsonObject(main.cache)],
    ["muse", Array.isArray(main.models) || main.kind === "run_usage"],
    ["agy", main.thinking_tokens !== undefined && main.total_tokens !== undefined],
    ["copilot", main.premiumRequests !== undefined],
  ].find(([, matches]) => matches);
  return found?.[0] ?? null;
}

/** Fills the CLI, model, and effort that no event records from the log. A recorded value wins. */
function applyLog(loop, conflicts) {
  const roles = loop.log?.roles ?? {};
  const switches = [...(loop.log?.switches ?? [])].sort(
    (a, b) => (a.atStep ?? 0) - (b.atStep ?? 0),
  );
  const conflict = (field) => conflicts.push({ run: loop.run, field });
  for (const invocation of loop.invocations) {
    const { role, event, view, result } = invocation;
    // The step count of a JSONL run spans the run, and a refunded turn charged none.
    const turn = loop.jsonl ? invocation.step - (invocation.refunded ? 1 : 0) : invocation.turn;
    const attempt = loop.attempts.findIndex((item) => item.id === invocation.attempt) + 1;
    const switched = CHILD_ROLES.includes(role)
      ? switches.findLast(
          (item) =>
            (item.role ?? "worker") === role &&
            turn > item.atStep &&
            attempt >= (item.attempt ?? 1),
        )
      : undefined;
    const note = roles[role] ?? {};
    const said = {
      cli: switched?.toCli ?? note.cli,
      model: switched?.toModel ?? note.model,
      effort: switched?.toEffort ?? note.effort,
    };
    // A headless file records its own changes, so a logged switch fills no value there.
    const filled = loop.jsonl ? said : note;
    const seen = view?.cli ?? inferCli(event.usage);
    if (seen && said.cli && seen !== said.cli) conflict("cli");
    const cli = seen ?? filled.cli ?? null;
    // A refused turn records the model that it ran.
    const recorded = result?.refusedModel || (view?.model ?? null);
    const used = isJsonObject(event.usage?.models) ? Object.keys(event.usage.models) : [];
    const known = recorded ? [recorded] : cli === "claude" ? used : [];
    const key = (model) => modelComparisonKey(cli, model);
    if (said.model && known.length > 0 && !known.map(key).includes(key(said.model))) {
      conflict("model");
    }
    const model = recorded ?? filled.model ?? null;
    Object.assign(invocation, {
      cli,
      model: typeof model === "string" ? key(model) : null,
      effort: view?.effort ?? filled.effort ?? null,
      lost: view?.lost === true,
      turn,
      switched: (loop.jsonl && switched) || null,
    });
  }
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
const unknownEntry = (model) => ({ entries: [entry(model, unknownTokens(), false)] });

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
 * The growth of the per-model running totals since `previous`. It is null when a bucket decreased,
 * or when the growth does not cover the main loop of the turn.
 */
function claudeGrowth(current, previous, turn) {
  const keeps = [...previous].every(
    ([name, totals]) =>
      current.has(name) &&
      Object.entries(totals).every(([field, value]) => {
        const now = current.get(name)[field];
        return value === null || (now !== null && now >= value);
      }),
  );
  if (!keeps) return null;
  const growth = new Map(
    [...current].map(([name, totals]) => [
      name,
      Object.fromEntries(
        Object.entries(totals).map(([field, value]) => [
          field,
          minus(value, previous.has(name) ? previous.get(name)[field] : 0),
        ]),
      ),
    ]),
  );
  const covers = Object.entries(turn).every(([field, value]) => {
    if (value === null) return true;
    const grown = [...growth.values()].map((item) => item[field]);
    // A lifetime split that the totals do not record cannot be compared.
    if (grown.includes(null)) return field === "w5" || field === "w1";
    return sumOf(grown) >= value;
  });
  return covers ? growth : null;
}

/**
 * The per-model map of Claude holds running totals of the session, and `mainLoop` holds one turn.
 * The turn takes the growth of the map, else the main loop as a partial lower bound.
 */
function claudeEntries(usage, state, model) {
  const main = isJsonObject(usage.mainLoop) ? usage.mainLoop : null;
  const ambiguity =
    (main?.speed && main.speed !== "standard") ||
    (main?.inference_geo && !["global", "not_available"].includes(main.inference_geo))
      ? ["speed-or-region"]
      : [];
  const turn = claudeMain(main);
  const current = isJsonObject(usage.models)
    ? new Map(Object.entries(usage.models).map(([name, value]) => [name, claudeModel(value)]))
    : null;
  if (!current && !main) return null;
  const names = current ? [...current.keys()] : [];
  const name = names.includes(model) || names.length !== 1 ? model : names[0];
  const lower = () => ({
    entries: [entry(name, main ? claudeTokens(turn) : unknownTokens(), false, ambiguity)],
    turn,
    lower: true,
  });
  if (!current) {
    // A later growth would hold this turn again, so the next turn has no baseline.
    Object.assign(state, { totals: null, fresh: false });
    return lower();
  }
  const previous = state.totals ?? (state.fresh ? new Map() : null);
  Object.assign(state, { totals: current, fresh: false });
  if (previous === null) return { ...lower(), missingBaseline: true };
  const growth = claudeGrowth(current, previous, turn);
  if (growth === null) return { ...lower(), broke: true };
  const entries = [...growth]
    .filter(([, delta]) => Object.values(delta).some((value) => value !== 0))
    .map(([id, delta]) => entry(id, claudeTokens(delta), true, ambiguity));
  if (entries.length === 0) entries.push(entry(name, claudeTokens(turn), true, ambiguity));
  return { entries, turn };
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
  if (Object.values(current).every((value) => value === null)) return null;
  const zero = { input: 0, cached: 0, write: 0, output: 0 };
  const previous = state.counters ?? (state.fresh ? zero : null);
  Object.assign(state, { counters: current, fresh: false });
  if (previous === null) return { ...unknownEntry(model), missingBaseline: true };
  const reset = Object.keys(current).some(
    (key) => previous[key] !== null && current[key] !== null && current[key] < previous[key],
  );
  const delta = reset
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
  if (!isJsonObject(main)) return null;
  const output = count(main.output);
  const reasoning = count(main.reasoning);
  const tokens = {
    input: count(main.input),
    cacheRead: count(main.cache?.read),
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteUnknown: count(main.cache?.write),
    output: output === null ? null : output + (reasoning ?? 0),
  };
  return {
    entries: [entry(model, tokens, false)],
    turn: { cacheRead: tokens.cacheRead, write: tokens.cacheWriteUnknown },
  };
}

function normalize(cli, usage, state, model) {
  let found = null;
  if (isJsonObject(usage)) {
    if (cli === "claude") found = claudeEntries(usage, state, model);
    else if (cli === "codex") found = codexEntries(usage, state, model);
    else if (cli === "opencode") found = opencodeEntries(usage, model);
  }
  // The next reading of a running total also holds a turn that left none.
  if (found === null) {
    state.unread += 1;
    return unknownEntry(model);
  }
  const covers = found.lower || found.broke || found.missingBaseline ? 1 : state.unread + 1;
  state.unread = 0;
  return { ...found, covers: cli === "opencode" ? 1 : covers };
}

const newSession = (fresh) => ({ totals: null, counters: null, fresh, unread: 0 });
/** The running totals of Claude and the counters of Codex that nothing proves. */
const NO_BASELINE = { totals: null, counters: null, fresh: false };

/**
 * Whether `role set-model` keeps the session. It does so before the first successful turn, with the
 * same CLI. Some failure classes clear it, and a headless run always does.
 */
function keepsSession(loop, role, state, cli) {
  if (!loop.jsonl || state.ok || (state.cli && cli && state.cli !== cli)) return false;
  return role === "reviewer"
    ? !state.failed?.safetyRefusal
    : !state.failed?.quotaExhausted && !state.failed?.noRoute;
}

/** Reads each invocation once, in the order of the joined timeline. */
function normalizeLoop(loop, timeline) {
  const roles = {};
  const holeRoles = new Set();
  const switchedRoles = new Set();
  let index = 0;
  for (const item of timeline.events) {
    if (timeline.holes.has(item.id)) ROLE_KINDS.forEach((role) => holeRoles.add(role));
    const invocation = loop.invocations[index];
    if (!invocation || invocation.id !== item.id) continue;
    index += 1;
    const { role, cli, ms, event } = invocation;
    roles[role] ??= { ...newSession(timeline.started), session: null, ok: false };
    const state = roles[role];
    const changed =
      timeline.changes.some(
        (change) => change.role === role && change.ms > (state.ms ?? -Infinity) && change.ms <= ms,
      ) ||
      (state.cli && cli && state.cli !== cli) ||
      (invocation.switched && !switchedRoles.has(invocation.switched));
    if (invocation.switched) switchedRoles.add(invocation.switched);
    const doubted = timeline.doubts.some(
      (doubt) => doubt.role === role && doubt.ms >= state.ms && doubt.ms < ms,
    );
    const known = Boolean(state.identity && invocation.identity);
    let replaced = null;
    // True when nothing proves whether this call replaced the session.
    let unproven = false;
    if (holeRoles.delete(role)) {
      // A recorded change starts a new session. Else the absent predecessor holds the baseline.
      Object.assign(state, newSession(Boolean(changed)));
    } else if (state.session !== null && changed && !keepsSession(loop, role, state, cli)) {
      replaced = "modelOrCliChange";
      Object.assign(state, newSession(true));
    } else if (doubted && !changed && !(known && state.identity === invocation.identity)) {
      // A new session id proves the change. Without one, nothing proves the baseline.
      if (known) replaced = "modelOrCliChange";
      unproven = !known;
      Object.assign(state, known ? newSession(true) : NO_BASELINE);
    } else if (state.contextLimit) {
      replaced = "contextLimit";
      // The failed turn may have replaced the conversation, so its totals prove no baseline.
      Object.assign(state, NO_BASELINE);
    } else if (loop.jsonl && state.step > invocation.step) {
      replaced = "newRun";
      Object.assign(state, newSession(false));
    }
    const normalized = normalize(cli, event.usage, state, invocation.model);
    if (normalized.broke) replaced ??= "counterBreak";
    if (state.session === null || replaced !== null) state.session = invocation.id;
    state.ms = ms;
    state.identity = invocation.identity;
    state.cli = cli ?? state.cli;
    state.step = invocation.step;
    state.ok ||= event.status === "ok";
    state.failed = invocation.result;
    state.contextLimit = invocation.result?.contextLimit === true;
    // An interactive invocation with no recorded or logged model takes the one model of its usage.
    const used = [...new Set(normalized.entries.map((item) => item.model))];
    invocation.model ??= used.length === 1 ? used[0] : null;
    Object.assign(invocation, {
      session: state.session,
      replaced,
      unproven,
      missingBaseline: normalized.missingBaseline === true,
      reset: normalized.reset === true,
      covers: normalized.covers ?? 1,
      reading: normalized.turn ?? null,
      entries: normalized.entries,
      contextTokens: count(event.contextTokens),
      compacted: event.conversationCompacted === true,
      compactionUnknown: event.compactionUnknown === true,
      // A writer of `contextTokens` also records a context-limit failure.
      limitSignal: "contextTokens" in event,
      promptBytes: count(event.promptBytes),
    });
  }
  // A compaction is recorded only when true. A recorded one counts for its call, whatever the CLI.
  // It also proves that its run records the signal, so a call of that run with none states none,
  // unless its own check could not complete.
  const proven = new Set(loop.invocations.filter((item) => item.compacted).map((i) => i.attempt));
  for (const invocation of loop.invocations) {
    invocation.observable =
      invocation.compacted ||
      (COMPACTION_CLIS.has(invocation.cli) &&
        proven.has(invocation.attempt) &&
        !invocation.compactionUnknown);
  }
}

/**
 * The start of a headless turn is a proxy: the dispatch action of a child turn, and the event
 * before an orchestrator turn. A JSONL file records none.
 */
function setStarts(loop, events) {
  const position = new Map(events.map((item, index) => [item.id, index]));
  for (const invocation of loop.invocations) {
    invocation.startMs = null;
    if (loop.jsonl) continue;
    for (let back = position.get(invocation.id) - 1; back >= 0; back -= 1) {
      const earlier = events[back];
      if (earlier.event.type === "invocation" || earlier.attempt !== invocation.attempt) break;
      if (invocation.role !== "orchestrator" && earlier.event.type !== "action") continue;
      invocation.startMs = timeOf(earlier.event);
      break;
    }
  }
}

// ---- Acceptance and switches --------------------------------------------------------------

/**
 * The accept that the gate holds after one child result. It mirrors `applyResult` of
 * `src/lib/gate.mjs`, which this script cannot import without an installed dependency.
 */
export function acceptedAfter(accepted, role, result) {
  if (role === "worker") return false;
  return result.status === "ok" && acceptanceFailure(result.report, result.verdict) === null;
}

/**
 * The accept after the events of an interactive file. An invocation clears it until its result. A
 * reviewer turn that ended ok with no `verdict` field, from an older writer, leaves it unknown.
 */
function replayedAccept(events) {
  return events.reduce((accepted, { event }) => {
    if (!CHILD_ROLES.includes(event.role)) return accepted;
    if (event.type === "invocation") return false;
    const { type, role, result } = event;
    if (type !== "result" || !isJsonObject(result)) return accepted;
    // A writer of `verdict` sets it, also to null, on each reviewer turn that ended ok.
    return role === "reviewer" && result.status === "ok" && !("verdict" in result)
      ? "unknown"
      : acceptedAfter(accepted, role, result);
  }, false);
}

/** The cause and trigger that the results before a recorded change state. */
function evidenceOf(change, loop) {
  const before = loop.results.filter(
    (result) => result.role === change.role && result.ms <= change.ms,
  );
  const last = before.at(-1);
  if (change.role === "reviewer") {
    return last?.safetyRefusal ? ["availability", "provider-safety"] : ["unknown", "unknown"];
  }
  if (last?.quotaExhausted) return ["availability", "quota"];
  if (last?.refusedModel) return ["availability", "refused-model"];
  if (last?.noRoute) return ["availability", "no-route"];
  // The runtime promotes inside the run whose last two worker turns timed out.
  const promoted =
    before.length > 1 &&
    before.slice(-2).every((result) => result.timedOut && result.attempt === last.attempt);
  return promoted ? ["timeout-promotion", "worker-timeouts"] : ["unknown", "unknown"];
}

const TARGET_FIELDS = ["attempt", "toCli", "toModel", "toEffort"];

/** The distinct switches of a log record, the most exact first. */
function loggedSwitches(loop, conflict) {
  const identity = (note) =>
    canonical([note.role ?? "worker", note.atStep, ...TARGET_FIELDS.map((field) => note[field])]);
  const exactness = (note) => TARGET_FIELDS.filter((field) => note[field] !== undefined).length;
  const sorted = [...(loop.log?.switches ?? [])].sort((a, b) => order(canonical(a), canonical(b)));
  const distinct = new Map();
  for (const note of sorted) {
    const held = distinct.get(identity(note));
    if (!held) distinct.set(identity(note), note);
    else if (canonical(held) !== canonical(note)) conflict("switch");
  }
  return [...distinct.values()].sort((a, b) => exactness(b) - exactness(a));
}

/** Whether a row names an attempt or a step that its `role dispatch` file, one attempt, lacks. */
function pastRecord(loop, note) {
  const steps = loop.invocations.map((item) => item.turn);
  return note.attempt > loop.attempts.length || note.atStep > Math.max(0, ...steps);
}

/**
 * The recorded and logged switches of each child role. A log entry joins a recorded change that
 * agrees on the role, the step count, and each target field and attempt that it names. A row that
 * no record can hold is `unsettled`: it shows a possible switch, with a claimed cause.
 */
function switchesOf(loop, conflicts) {
  const conflict = (field) => conflicts.push({ run: loop.run, field });
  const steps = (before) =>
    loop.omitted > 0 || before === undefined
      ? { stepsBefore: "unavailable", stepsAfter: "unavailable" }
      : { stepsBefore: before, stepsAfter: Math.max(0, loop.childTurns - before) };
  const turnsBefore = (ms) =>
    new Set(
      loop.invocations
        .filter((item) => item.role !== "orchestrator" && item.ms <= ms)
        .map((item) => item.key),
    ).size;
  const notes = loggedSwitches(loop, conflict);
  const same = (cli, said, held) =>
    said === undefined ||
    (held !== null && modelComparisonKey(cli, said) === modelComparisonKey(cli, held));
  const recorded = loop.changes.map((change) => {
    const after = loop.invocations.find((item) => item.role === change.role && item.ms > change.ms);
    const toCli = change.toCli ?? after?.cli ?? null;
    const toModel = change.toModel ?? after?.model ?? null;
    const attempt = loop.attempts.findIndex((item) => item.id === after?.attempt) + 1;
    const before = turnsBefore(change.ms);
    const found = notes.findIndex(
      (note) =>
        (note.role ?? "worker") === change.role &&
        note.atStep === before &&
        (note.attempt === undefined || note.attempt === attempt) &&
        (note.toCli === undefined || note.toCli === toCli) &&
        same(toCli, note.toModel, toModel),
    );
    const note = found < 0 ? {} : notes.splice(found, 1)[0];
    const [cause, trigger] = evidenceOf(change, loop);
    for (const [field, held, said] of [
      ["cause", cause, note.cause],
      ["trigger", trigger, note.trigger],
    ]) {
      if (said && said !== "unknown" && held !== "unknown" && held !== said) conflict(field);
    }
    return {
      role: change.role,
      cause: cause === "unknown" ? (note.cause ?? "unknown") : cause,
      trigger: trigger === "unknown" ? (note.trigger ?? "unknown") : trigger,
      toCli,
      toModel,
      before,
    };
  });
  // A JSONL file records no change, so there the log is the normal source of its switches.
  const logged = notes.map((note) => {
    const unsettled = !loop.jsonl || pastRecord(loop, note);
    if (unsettled) conflict("switch");
    return {
      role: note.role ?? "worker",
      cause: note.cause ?? "unknown",
      trigger: note.trigger ?? "unknown",
      toCli: note.toCli ?? null,
      toModel: note.toModel ?? null,
      before: note.atStep,
      ...(unsettled && { unsettled }),
    };
  });
  const switches = [...recorded, ...logged]
    .sort((a, b) => (a.before ?? Infinity) - (b.before ?? Infinity) || order(a.role, b.role))
    .map(({ before, toCli, toModel, ...item }) => ({
      ...item,
      toCli: cliLabel(toCli),
      toModel: modelLabel(toModel),
      ...steps(before),
    }));
  return { switches, unmatched: logged.filter((item) => item.unsettled).length };
}

/**
 * A headless loop takes the accept that its finishing run recorded. An interactive file records no
 * gate, so its results are replayed, and omitted usage can hide a later worker turn.
 */
function acceptanceOf(loop, events, finishing) {
  if (loop.outcome !== "finished") return false;
  if (finishing?.conflict || (loop.jsonl && loop.omitted > 0)) return "unknown";
  return loop.jsonl ? replayedAccept(events) : (finishing?.accept ?? "unknown");
}

// ---- One loop -----------------------------------------------------------------------------

function buildLoop(files, records, conflicts) {
  const timeline = timelineOf(files);
  const { results, invocations, childTurns } = turnsOf(timeline);
  // Batch records of one loop can differ in their attempt count, so the highest one holds.
  const metas = files
    .map((file) => file.meta)
    .filter(Boolean)
    .sort((a, b) => order(canonical(a), canonical(b)));
  const meta = metas[0]
    ? {
        ...(metas.find((item) => item.issue !== null) ?? metas[0]),
        attempts: Math.max(...metas.map((item) => item.attempts)),
      }
    : null;
  const { attempts } = timeline;
  const conflicting = attempts.some((attempt) => attempt.conflict);
  const loop = {
    meta,
    attempts,
    changes: timeline.changes,
    results,
    invocations,
    childTurns,
    jsonl: timeline.jsonl,
    conflicting,
    openRuns: attempts.filter((attempt) => attempt.open).length,
    runsWithLostRecords: attempts.filter((attempt) => attempt.lost).length,
    missing: Math.max(0, (meta?.attempts ?? 0) - attempts.length),
    bad: sumOf(files.map((file) => file.bad)),
  };
  loop.missingHistory = timeline.missingHistory;
  // Recorded usage that the inputs do not hold. Each makes the figures of the loop partial.
  loop.omitted =
    loop.missing +
    loop.bad +
    timeline.absentSteps +
    timeline.missingHistory +
    loop.openRuns +
    loop.runsWithLostRecords;
  // Only the batch record counts the attempts of conflicting copies.
  const unsettled = conflicting && !(meta?.attempts > 0);
  loop.attemptCount = unsettled ? "unknown" : attempts.length + loop.missing;
  loop.incomplete = timeline.missingHistory > 0 || timeline.absentSteps > 0;
  const cwd = files.map((file) => file.cwd).find((value) => value !== null) ?? null;
  const origin = timeline.events[0]?.id ?? files.map((file) => file.key).sort(order)[0];
  loop.run = `run-${short(canonical([meta?.repo ?? null, meta ? `${meta.batch}/${meta.key}` : null, cwd, origin]))}`;
  const matches = records
    .filter(
      (record) =>
        record.run === loop.run ||
        (meta !== null && record.batch === meta.batch && record.issue === meta.issue),
    )
    .sort((a, b) => order(canonical(a), canonical(b)));
  if (matches.length > 1) conflicts.push({ run: loop.run, field: "run" });
  matches.forEach((record) => records.used.add(record));
  loop.log = matches[0] ?? null;
  if (loop.log?.issue !== undefined && meta !== null && meta.issue !== null) {
    if (loop.log.issue !== meta.issue) conflicts.push({ run: loop.run, field: "issue" });
  }
  loop.issue = meta?.issue ?? loop.log?.issue ?? null;
  loop.repo = meta?.repo ?? loop.log?.repo ?? null;
  applyLog(loop, conflicts);
  normalizeLoop(loop, timeline);
  setStarts(loop, timeline.events);

  const ended = attempts.findLast((attempt) =>
    ["finished", "unresolved-compare"].includes(attempt.outcome),
  );
  const said = loop.log?.outcome;
  const recorded = ended?.outcome ?? attempts.at(-1)?.outcome ?? "unknown";
  if (said && !["unknown", "incomplete"].includes(recorded) && recorded !== said) {
    conflicts.push({ run: loop.run, field: "outcome" });
  }
  // Conflicting copies record no outcome, so the log or another attempt states one.
  loop.outcome = ["unknown", "incomplete"].includes(recorded) ? (said ?? recorded) : recorded;
  const finishing = ended ?? (loop.outcome === "finished" ? attempts.at(-1) : undefined);
  loop.finish = ["finished", "unresolved-compare"].includes(loop.outcome)
    ? { ok: loop.outcome === "finished", ms: finishing?.finishMs ?? finishing?.startMs ?? 0 }
    : null;
  loop.accepted = acceptanceOf(loop, timeline.events, finishing);
  const { switches, unmatched } = switchesOf(loop, conflicts);
  Object.assign(loop, { switches, unmatchedSwitches: unmatched });
  loop.entries = loop.invocations.flatMap((invocation) => invocation.entries);
  return loop;
}

// ---- Sums ---------------------------------------------------------------------------------

/** The counts of a partial figure. `omitted` counts usage that the inputs do not hold. */
const partialOf = (known, total, omitted) => ({
  partial: true,
  known,
  total,
  ...(omitted > 0 ? { omitted } : {}),
});

/** A sum with unknown parts is a partial known sum. It is never read as zero. */
function sumField(parts, omitted = 0) {
  const values = parts.filter((part) => part.value !== null);
  if (values.length === 0) return "unavailable";
  const known = values.filter((part) => part.complete).length;
  const sum = round(sumOf(values.map((part) => part.value)));
  return known === parts.length && omitted === 0
    ? sum
    : { sum, ...partialOf(known, parts.length, omitted) };
}

/** As `sumField`, for a value with a lower and an upper bound. */
function sumRange(parts, omitted = 0, digits = 10) {
  const values = parts.filter((part) => part !== null);
  if (parts.length === 0 && omitted === 0) return 0;
  if (values.length === 0) return "unavailable";
  const low = round(sumOf(values.map((part) => part.low)), digits);
  const high = round(sumOf(values.map((part) => part.high)), digits);
  const known = values.filter((part) => part.complete).length;
  const ambiguous = [...new Set(values.flatMap((part) => part.reasons))].sort();
  const whole = known === parts.length && omitted === 0;
  if (whole && low === high && ambiguous.length === 0) return low;
  return {
    low,
    high,
    ...(whole ? {} : partialOf(known, parts.length, omitted)),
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

/** The sum of one value of each item, where null is a value that no writer recorded. */
const tally = (values) =>
  values.length === 0 ? 0 : sumField(values.map((value) => ({ value, complete: true })));

/** The reviewer results with one verdict. An older writer recorded none. */
const verdictCount = (results, verdict) =>
  tally(
    results
      .filter((result) => result.role === "reviewer")
      .map((result) => (result.unread ? null : Number(result.verdict === verdict))),
  );

/** Marks a figure when its numerator or its denominator has a coverage gap. */
function mark(figure, above = 0, below = 0) {
  if (above + below === 0 || figure === "unavailable") return figure;
  return isJsonObject(figure) ? { ...figure, partial: true } : { value: figure, partial: true };
}

/** `above` and `below` count the gaps of the numerator and of the denominator. */
function ratio(numerator, denominator, above = 0, below = 0) {
  if (!denominator) return "unavailable";
  return mark(round(numerator / denominator, 4), above, below);
}

/** Cache reads or writes over normalized input, from summed tokens and never averaged ratios. */
function cacheRatio(items, fields, omitted) {
  const inputFields = TOKEN_FIELDS.filter((field) => field !== "output");
  const usable = items.filter((item) => inputFields.every((field) => item.tokens[field] !== null));
  const total = (names) =>
    sumOf(usable.map((item) => sumOf(names.map((name) => item.tokens[name]))));
  const value = ratio(total(fields), total(inputFields));
  const known = usable.filter((item) => item.complete).length;
  return value === "unavailable" || (known === items.length && omitted === 0)
    ? value
    : { value, ...partialOf(known, items.length, omitted) };
}

/** The totals of entries of one model. */
function modelTotals(items, omitted = 0) {
  const priced = items.map(price);
  return {
    tokens: {
      ...Object.fromEntries(
        TOKEN_FIELDS.map((field) => [
          field,
          sumField(
            items.map((item) => ({ value: item.tokens[field], complete: item.complete })),
            omitted,
          ),
        ]),
      ),
      weightedInput: sumRange(
        priced.map((item) => item.weightedInput),
        omitted,
        4,
      ),
      weightedOutput: sumRange(
        priced.map((item) => item.weightedOutput),
        omitted,
        4,
      ),
    },
    cacheReadRatio: cacheRatio(items, ["cacheRead"], omitted),
    cacheWriteRatio: cacheRatio(
      items,
      ["cacheWrite5m", "cacheWrite1h", "cacheWriteUnknown"],
      omitted,
    ),
    costUsd: sumRange(
      priced.map((item) => item.cost),
      omitted,
    ),
  };
}

const costOf = (items, omitted) =>
  sumRange(
    items.map((item) => price(item).cost),
    omitted,
  );

/**
 * Tokens of different models never add, so every token total sits under its model. Usage of an
 * unknown model can belong to any model, so it makes each model total partial.
 */
function consumption(items, omitted = 0) {
  const byModel = new Map();
  for (const item of items) {
    const name = modelLabel(item.model);
    if (!byModel.has(name)) byModel.set(name, []);
    byModel.get(name).push(item);
  }
  const unattributed = byModel.get("unknown")?.length ?? 0;
  return {
    byModel: Object.fromEntries(
      [...byModel.keys()]
        .sort()
        .map((name) => [
          name,
          modelTotals(byModel.get(name), omitted + (name === "unknown" ? 0 : unattributed)),
        ]),
    ),
    unattributedInvocations: unattributed,
    omitted,
    costUsd: costOf(items, omitted),
  };
}

/** A figure for each completed issue. `below` counts the gaps of the completed issues. */
function divide(value, divisor, below) {
  if (typeof value === "number") return mark(round(value / divisor), 0, below);
  if (!isJsonObject(value)) return value;
  const scaled = { ...value };
  for (const key of ["sum", "low", "high"]) {
    if (key in scaled) scaled[key] = round(scaled[key] / divisor);
  }
  return mark(scaled, 0, below);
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

/** Marks a block of counts that omitted usage can lower. */
const marked = (gaps) => (gaps > 0 ? { partial: true } : {});

function contextByRole(invocations, omitted) {
  return Object.fromEntries(
    ROLE_KINDS.map((role) => {
      const own = invocations.filter((invocation) => invocation.role === role);
      const sizes = own.map((item) => item.contextTokens).filter((value) => value !== null);
      return [
        role,
        {
          invocations: own.length,
          contextKnown: sizes.length,
          contextTokensPeak: mark(maximum(sizes), own.length - sizes.length),
          contextTokensMedian: mark(median(sizes), own.length - sizes.length),
          compactions: tally(own.map((item) => (item.observable ? Number(item.compacted) : null))),
          compactionObservable: own.filter((item) => item.observable).length,
          promptBytes: tally(own.map((item) => item.promptBytes)),
          ...marked(omitted),
        },
      ];
    }),
  );
}

/** Idle time, resumed turns, and zero cache reads for each role, over recorded sessions. */
function idleByRole(loops, omitted) {
  const roles = Object.fromEntries(
    ROLE_KINDS.map((role) => [
      role,
      { firstTurns: 0, resumedTurns: 0, gaps: [], unavailable: 0, zero: [], suspected: [] },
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
      if (startMs === null || startMs <= previous.ms) role.unavailable += 1;
      else role.gaps.push((startMs - previous.ms) / 1000);
      // A reading that covers several invocations states nothing about one of them.
      const reading = invocation.covers > 1 ? null : invocation.reading;
      const read = reading?.cacheRead ?? null;
      const write = reading?.write ?? null;
      role.zero.push(read === null ? null : Number(read === 0));
      if (invocation.compacted || (read !== null && (read !== 0 || write === 0)))
        role.suspected.push(0);
      else role.suspected.push(read === 0 && write > 0 && invocation.observable ? 1 : null);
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
        zeroReadResumed: tally(role.zero),
        suspectedExpiry: {
          count: tally(role.suspected),
          evidence: "zero cache read and a cache rewrite on a resumed turn with no compaction",
        },
        ...marked(omitted),
      },
    ]),
  );
}

const knownAttempts = (loop) => (loop.attemptCount === "unknown" ? 0 : loop.attemptCount);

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
    issue.accepted = issue.completed ? last.accepted : false;
    const classes = new Set(
      issue.loops
        .map((loop) => loop.log?.complexity)
        .filter((value) => value && value !== "unknown"),
    );
    issue.complexity = classes.size === 1 ? [...classes][0] : "unknown";
    // Only a worker switch states a change of the capability that did the work.
    const switched = issue.loops.flatMap((loop) =>
      loop.switches.filter((item) => item.role === "worker"),
    );
    issue.causes = switched.filter((item) => !item.unsettled).map((item) => item.cause);
    issue.unsettled = switched.some((item) => item.unsettled);
    // An interactive file records no switch, and a rewrite or an absent history can drop one.
    issue.unrecorded = issue.loops.some(
      (loop) =>
        (loop.jsonl && !loop.log?.switches) ||
        loop.omitted > 0 ||
        loop.invocations.some((item) => item.role === "worker" && item.lost),
    );
  }
  return [...issues.values()];
}

function routing(loops, issues, gaps) {
  const completed = issues.filter((issue) => issue.completed);
  const simple = issues.filter((issue) => issue.complexity === "simple");
  const capability = (issue) =>
    issue.causes.some((cause) => cause === "stall" || cause === "timeout-promotion");
  const open = (issue) => issue.unrecorded || issue.causes.includes("unknown");
  const unknown = (issue) => !capability(issue) && open(issue);
  const simpleAttempts = sumOf(
    simple.flatMap((issue) => issue.loops.map((loop) => knownAttempts(loop))),
  );
  // A switch of unknown cause can be a stall, so its issue stays out of the numerator.
  const stalled = (issue) => issue.causes.includes("stall");
  // A count of issues, where null marks an issue that an unsettled row can move in or out.
  const issueCount = (list, undecided, test) =>
    tally(list.map((issue) => (issue.unsettled && undecided(issue) ? null : Number(test(issue)))));
  const unstalled = (issue) => issue.completed && !stalled(issue);
  const simpleCount = (test) =>
    issueCount(simple, unstalled, (issue) => unstalled(issue) && test(issue));
  const completions = (test) => issueCount(completed, (issue) => !capability(issue), test);
  const clean = simpleCount((issue) => !open(issue));
  const unsure = simple.filter(
    (issue) => unstalled(issue) && (open(issue) || issue.unsettled),
  ).length;
  const switches = loops.flatMap((loop) => loop.switches);
  const byCause = (role) =>
    Object.fromEntries(
      CAUSES.map((cause) => [
        cause,
        tally(
          switches
            .filter((item) => item.role === role)
            .map((item) => (item.unsettled ? null : Number(item.cause === cause))),
        ),
      ]),
    );
  const reasons = {};
  for (const loop of loops) {
    const reason = loop.log?.complexityReason ?? "unknown";
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  return {
    switchesByCause: Object.fromEntries(CHILD_ROLES.map((role) => [role, byCause(role)])),
    simpleCompletedWithoutStallSwitch: clean,
    simpleCompletedWithUnknownSwitch: simpleCount(open),
    simpleAttempts,
    simpleRate:
      clean === "unavailable"
        ? clean
        : ratio(clean.sum ?? clean, simpleAttempts, unsure + gaps.completion, gaps.attempts),
    unclassifiedIssues: issues.filter((issue) => issue.complexity === "unknown").length,
    complexityReasons: Object.fromEntries(Object.entries(reasons).sort()),
    completionsWithNoCapabilityChange: completions(
      (issue) => !capability(issue) && !unknown(issue),
    ),
    completionsWithAvailabilityChangeOnly: completions(
      (issue) => issue.causes.length > 0 && !capability(issue) && !unknown(issue),
    ),
    completionsWithCapabilityChange: completions(capability),
    completionsWithUnknownChange: completions(unknown),
    ...marked(gaps.completion + gaps.attempts),
  };
}

/** A parent record measures a session when it holds input, cache reads, writes, and output. */
const measured = (tokens) =>
  [tokens.input, tokens.cacheRead, tokens.output].every((value) => value !== null) &&
  [tokens.cacheWrite5m, tokens.cacheWrite1h, tokens.cacheWriteUnknown].some(
    (value) => value !== null,
  );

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
    const sorted = records
      .filter((item) => item.type === type)
      .sort((a, b) => order(canonical(a), canonical(b)));
    for (const record of sorted) {
      const key = keyOf(record);
      const held = kept.get(key);
      if (held === undefined) kept.set(key, record);
      else if (canonical(held) !== canonical(record)) conflicts.push({ run: null, field: type });
    }
    return [...kept.values()];
  };
  const parents = once("parent", (record) => `${record.parentSession}\n${record.model}`);
  const sessionsOf = (keep) =>
    new Set(
      parents
        .filter((record) => keep(measured(toEntry(record).tokens)))
        .map((record) => record.parentSession),
    );
  return {
    sessions: sessionsOf((whole) => whole),
    partialSessions: sessionsOf((whole) => !whole),
    parent: parents.map(toEntry),
    prep: once("prep", (record) => `${record.batch}\n${record.model}`).map(toEntry),
    allowance: once("allowance", canonical).map(
      ({ cli, window, unit, reading, before, after }) => ({
        cli,
        window: window ?? "unknown",
        unit: unit ?? "unknown",
        reading,
        before,
        after,
        change: round(after - before),
      }),
    ),
  };
}

const repoLabel = (repo) => (repo === null ? "unknown" : `repo-${short(repo)}`);

function loopRow(loop) {
  const own = (role) => loop.invocations.filter((invocation) => invocation.role === role);
  const turns = (role) =>
    new Set(
      own(role)
        .filter((invocation) => !invocation.refunded)
        .map((invocation) => invocation.key),
    ).size;
  const label = (cli, model) => `${cliLabel(cli)}:${modelLabel(model)}`;
  const route = own("worker")
    .map((item) => label(item.cli, item.model))
    .filter((value, index, all) => value !== all[index - 1]);
  // The configured initial route, apart from the route that the invocations record.
  const note = loop.log?.roles?.worker;
  return {
    run: loop.run,
    repo: repoLabel(loop.repo),
    issue: loop.issue ?? "unknown",
    source: loop.meta ? "batch" : loop.jsonl ? "interactive" : "headless",
    attempts: loop.attemptCount,
    outcome: loop.outcome,
    accepted: loop.accepted,
    complexity: loop.log?.complexity ?? "unknown",
    complexityReason: loop.log?.complexityReason ?? "unknown",
    configuredWorker: note ? label(note.cli, note.model) : "unknown",
    initialWorker: route[0] ?? "unknown",
    route,
    switches: loop.switches,
    workerTurns: turns("worker"),
    reviewerTurns: turns("reviewer"),
    validRejects: verdictCount(loop.results, "reject"),
    orchestratorTurns: own("orchestrator").length,
    refundedCalls: loop.invocations.filter((invocation) => invocation.refunded).length,
    costUsd: costOf(loop.entries, loop.omitted),
    ...marked(loop.omitted + Number(loop.conflicting)),
  };
}

function groupRows(loops) {
  const groups = new Map();
  for (const loop of loops) {
    const unattributed = loop.entries.filter((item) => item.model === null).length;
    for (const invocation of loop.invocations) {
      for (const item of invocation.entries) {
        const row = {
          run: loop.run,
          issue: loop.issue ?? "unknown",
          role: invocation.role,
          cli: cliLabel(invocation.cli),
          model: modelLabel(item.model),
          effort: effortLabel(invocation.effort),
          session: `session-${short(canonical([loop.run, invocation.role, invocation.session]))}`,
        };
        const key = canonical(row);
        const omitted = loop.omitted + (item.model === null ? 0 : unattributed);
        if (!groups.has(key)) groups.set(key, { row, items: [], omitted, several: 0 });
        const group = groups.get(key);
        group.items.push(item);
        if (invocation.covers > 1) group.several += 1;
      }
    }
  }
  return [...groups.keys()].sort(order).map((key) => {
    const { row, items, omitted, several } = groups.get(key);
    return {
      ...row,
      invocations: items.length,
      ...(several > 0 ? { coveringSeveralInvocations: several } : {}),
      ...modelTotals(items, omitted),
    };
  });
}

/** Builds the aggregate report. The output holds numbers, fixed words, and opaque labels. */
export function buildReport({ sources, log, badLines = [] }) {
  const records = log.map((record) => ({ ...record }));
  const runRecords = records.filter((record) => record.type === "run");
  runRecords.used = new Set();
  const conflicts = [];
  const { chains, dropped } = joinSources(sources);
  const loops = chains
    .map((files) => buildLoop(files, runRecords, conflicts))
    .sort((a, b) => order(a.run, b.run));
  const invocations = loops.flatMap((loop) => loop.invocations);
  const issues = issuesOf(loops);
  const logged = loggedConsumption(records, conflicts);
  const loopItems = loops.flatMap((loop) => loop.entries);
  // A bad input that reaches no loop omits usage too: a file with no source, or with no event.
  const orphaned =
    badLines.length -
    sumOf(sources.map((source) => source.bad ?? 0)) +
    sumOf(dropped.map((source) => source.bad));
  const omitted = sumOf(loops.map((loop) => loop.omitted)) + Math.max(0, orphaned);
  const interactive = loops.filter((loop) => loop.jsonl);
  const unmeasured = interactive.filter((loop) => !logged.sessions.has(loop.log?.parentSession));
  const parentGaps = unmeasured.length + logged.partialSessions.size;
  const allItems = [...loopItems, ...logged.parent, ...logged.prep];

  const completed = issues.filter((issue) => issue.completed).length;
  const accepted = issues.filter((issue) => issue.accepted === true).length;
  const attempts = sumOf(loops.map(knownAttempts));
  const unknownIssueLoops = loops.filter((loop) => loop.issue === null).length;
  const rows = loops.map(loopRow);
  const results = loops.flatMap((loop) => loop.results).filter((item) => item.role === "reviewer");
  const verdicts = (value) => results.filter((result) => result.verdict === value).length;
  const unread = results.filter((result) => result.unread).length;
  const reviewerTurns = sumOf(rows.map((row) => row.reviewerTurns));
  const loopsWhere = (test) => loops.filter(test).length;
  // Usage gaps can hide a finish. Issue gaps make the completed issues uncertain.
  const completionGaps =
    omitted +
    unknownIssueLoops +
    loopsWhere((loop) => loop.conflicting && loop.outcome === "unknown");
  const gaps = {
    completion: completionGaps,
    accepted: completionGaps + loopsWhere((loop) => loop.accepted === "unknown"),
    attempts: omitted + loopsWhere((loop) => loop.attemptCount === "unknown"),
  };
  // Parent usage that no record holds is a gap of the parent and of the total.
  const total = consumption(allItems, omitted + parentGaps);
  const status = (invocation) => {
    const values = invocation.entries.flatMap((item) => Object.values(item.tokens));
    if (values.every((value) => value === null)) return "unknown";
    const whole = invocation.entries.every((item) => item.complete);
    return whole && !values.includes(null) ? "known" : "partial";
  };
  const statuses = invocations.map(status);
  const replaced = (reason) => invocations.filter((item) => item.replaced === reason).length;
  const sorted = (items) =>
    [...new Map(items.map((item) => [canonical(item), item])).entries()]
      .sort(([a], [b]) => order(a, b))
      .map(([, item]) => item);

  return {
    ratesDate: RATES_DATE,
    coverage: {
      inputs: new Set([...sources.map((s) => s.ordinal), ...badLines.map((line) => line.input)])
        .size,
      badLines: [...badLines].sort((a, b) => a.input - b.input || a.line - b.line),
      omitted,
      openRuns: sumOf(loops.map((loop) => loop.openRuns)),
      runsWithLostRecords: sumOf(loops.map((loop) => loop.runsWithLostRecords)),
      conflictingLoops: loops.filter((loop) => loop.conflicting).length,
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
      coveringSeveralInvocations: invocations.filter((item) => item.covers > 1).length,
      parentTotals:
        parentGaps > 0 ? "partial" : interactive.length === 0 ? "not-applicable" : "complete",
      prepTotals: logged.prep.length > 0 ? "recorded" : "unavailable",
      logConflicts: sorted(conflicts),
      unmatchedRunRecords: runRecords.filter((record) => !runRecords.used.has(record)).length,
      unmatchedSwitchRecords: sumOf(loops.map((loop) => loop.unmatchedSwitches)),
    },
    totals: {
      loops: loops.length,
      attempts,
      issuesAttempted: issues.length,
      issuesCompleted: completed,
      issuesAccepted: tally(
        issues.map((issue) => (issue.accepted === "unknown" ? null : Number(issue.accepted))),
      ),
      completionPerAttempt: ratio(completed, attempts, gaps.completion, gaps.attempts),
      completionPerIssue: ratio(completed, issues.length, gaps.completion, gaps.completion),
      workerTurns: sumOf(rows.map((row) => row.workerTurns)),
      reviewerTurns,
      orchestratorTurns: sumOf(rows.map((row) => row.orchestratorTurns)),
      reviewerAccepts: verdictCount(results, "accept"),
      validRejects: verdictCount(results, "reject"),
      reviewerTurnsWithoutVerdict: mark(
        reviewerTurns - verdicts("accept") - verdicts("reject") - unread,
        unread,
      ),
      reviewerTurnsPerAcceptedIssue: ratio(reviewerTurns, accepted, omitted, gaps.accepted),
      refundedCalls: sumOf(rows.map((row) => row.refundedCalls)),
      ...marked(gaps.accepted + gaps.attempts),
    },
    consumption: {
      loops: consumption(loopItems, omitted),
      parent:
        logged.parent.length > 0
          ? consumption(logged.parent, parentGaps)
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
                      divide(sum, completed, gaps.completion),
                    ]),
                  ),
                  costUsd: divide(value.costUsd, completed, gaps.completion),
                },
              ]),
            ),
            costUsd: divide(total.costUsd, completed, gaps.completion),
            ...marked(omitted + parentGaps + gaps.completion),
          },
    unpricedModels: [...new Set(allItems.map((item) => item.model))]
      .filter((model) => model !== null && !rateOf(model))
      .map(modelLabel)
      .sort(),
    rateSources: [...new Set(Object.values(RATES).map((item) => item.source))],
    routing: routing(loops, issues, gaps),
    context: {
      roles: contextByRole(invocations, omitted),
      replacements: {
        counterBreak: replaced("counterBreak"),
        modelOrCliChange: tally(
          invocations.map((item) =>
            item.unproven ? null : Number(item.replaced === "modelOrCliChange"),
          ),
        ),
        contextLimit: tally(
          invocations.map((item) =>
            item.limitSignal ? Number(item.replaced === "contextLimit") : null,
          ),
        ),
        ...marked(omitted),
      },
    },
    idle: idleByRole(loops, omitted),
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
