import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { errorLine } from "../error-message.mjs";
import { logWarn } from "../log.mjs";
import { withTimeBound } from "../time-bound.mjs";

// The subdirectory of the turn temporary directory that Git writes its trace2 files into. The
// runtime sets GIT_TRACE2_EVENT to it for a worker turn only, so the files hold that turn's events.
export const TRACE2_DIR_NAME = "trace2";
// Each post-turn evidence read ends at this bound, which starts when that read starts.
export const HOOK_EVIDENCE_READ_BOUND_MS = 10_000;
// A turn that starts more Git processes than this omits the field rather than read without a bound.
const MAX_TRACE2_FILES = 2000;
// A trace2 file is small. A larger one is not read, and the turn carries no field.
const MAX_TRACE2_FILE_BYTES = 8 << 20;
// All trace2 files of the turn share this bound, so many files cannot exhaust memory either.
const MAX_TRACE2_TOTAL_BYTES = 64 << 20;
// A wrapper appends about one line per run. A larger slot log is malformed for this read.
const MAX_SLOT_LOG_BYTES = 64 * 1024;
const HOOKS = new Set(["pre-commit", "pre-push"]);
const TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

// Runs one file system request, and stops waiting for it when `signal` aborts. The request itself
// cannot be stopped, so a slow step never holds the read past its bound.
function raceAbort(signal, request) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("the read was aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("the read was aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    request().then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// The event time as whole microseconds since the epoch. Git writes UTC with up to six fractional
// digits, and no other form is accepted.
function parseTime(value) {
  const match = typeof value === "string" ? TIME.exec(value) : null;
  if (!match) throw new Error("a hook event carries no trace2 time");
  const [, year, month, day, hour, minute, second, fraction = ""] = match;
  const ms = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second);
  return ms * 1000 + Number(fraction.padEnd(6, "0"));
}

// The hook runs of one trace2 file. Git writes the events of one process to one file, so a
// child_start and its child_exit pair by the session id and the child id in that file.
function parseTrace2(text) {
  const runs = [];
  const starts = new Map();
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error("a trace2 line is not JSON");
    }
    if (
      event?.event === "child_start" &&
      event.child_class === "hook" &&
      HOOKS.has(event.hook_name)
    ) {
      starts.set(`${event.sid}\0${event.child_id}`, {
        hook: event.hook_name,
        startUs: parseTime(event.time),
      });
    } else if (event?.event === "child_exit") {
      const key = `${event.sid}\0${event.child_id}`;
      const start = starts.get(key);
      if (!start) continue;
      runs.push({ hook: start.hook, startUs: start.startUs, endUs: parseTime(event.time) });
      starts.delete(key);
    }
  }
  if (starts.size > 0) throw new Error("a hook child_start has no child_exit");
  return runs;
}

// The intervals of the slot log that the wrapper of this turn wrote. A missing file is no interval,
// because no wrapper ran. Any other read failure and any malformed line is an error: the caller then
// omits the field rather than read the log as zero intervals.
async function readSlotIntervals(file, signal) {
  if (!file) throw new Error("the slot log path is not known");
  let size;
  try {
    ({ size } = await raceAbort(signal, () => stat(file)));
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  if (size > MAX_SLOT_LOG_BYTES) throw new Error("the slot log is larger than the read bound");
  const text = await raceAbort(signal, () => readFile(file, { encoding: "utf8", signal }));
  const intervals = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.length === 0) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`slot log line ${index + 1} is not JSON`);
    }
    if (!Number.isFinite(value?.start) || !Number.isFinite(value?.end) || value.end < value.start) {
      throw new Error(`slot log line ${index + 1} is not an interval`);
    }
    intervals.push({ start: value.start, end: value.end });
  }
  return intervals;
}

// The hook runs of every trace2 file in the turn directory. A missing directory, a file that is
// larger than the read bound, a malformed line, and an unfinished pair are all errors, so the caller
// omits the field. No Git process starts: the files are read only.
async function readTrace2Runs(dir, signal) {
  if (!dir) throw new Error("the trace2 directory is not known");
  const names = (await raceAbort(signal, () => readdir(dir))).sort();
  if (names.length > MAX_TRACE2_FILES) throw new Error("the trace2 directory holds too many files");
  const runs = [];
  let total = 0;
  for (const name of names) {
    const path = join(dir, name);
    const { size } = await raceAbort(signal, () => stat(path));
    if (!Number.isFinite(size) || size > MAX_TRACE2_FILE_BYTES) {
      throw new Error("a trace2 file is larger than the read bound");
    }
    total += size;
    if (total > MAX_TRACE2_TOTAL_BYTES) {
      throw new Error("the trace2 files are larger than the read bound");
    }
    runs.push(
      ...parseTrace2(await raceAbort(signal, () => readFile(path, { encoding: "utf8", signal }))),
    );
  }
  return runs;
}

/**
 * Reads the hook evidence of one worker turn: the interval records in `slotLogPath` and the Git
 * trace2 files in `trace2Dir`. Both are turn-scoped: only processes of the turn inherit the trace2
 * target, so another work tree and an earlier turn cannot enter. The whole read is bounded by
 * `deadlineMs` and ends on `signal`; every file system step is raced against both, so a slow step
 * never holds the read past them. Returns `{ intervals, runs }`, or null after a warning when a read
 * or a parse fails or the bound or the abort ends the read: the turn then carries no field, and the
 * absent field proves nothing (ADR 0207).
 * @param {{ trace2Dir: string | null, slotLogPath: string | null, deadlineMs: number,
 *   signal?: AbortSignal }} options
 * @returns {Promise<{ intervals: { start: number, end: number }[],
 *   runs: { hook: string, startUs: number, endUs: number }[] } | null>}
 */
export async function readHookEvidence({ trace2Dir, slotLogPath, deadlineMs, signal }) {
  try {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) throw new Error("the hook evidence deadline has passed");
    return await withTimeBound(
      remaining,
      `the hook evidence read took over ${remaining} ms`,
      async ({ signal: deadline }) => {
        const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const intervals = await readSlotIntervals(slotLogPath, stop);
        const runs = await readTrace2Runs(trace2Dir, stop);
        // An abort that lands after the last read still omits the evidence.
        stop.throwIfAborted();
        return { intervals, runs };
      },
    );
  } catch (err) {
    logWarn(`worker: the hook evidence read failed: ${errorLine(err)}`);
    return null;
  }
}

/**
 * The hooked runs that no recorded slot interval contains, as field entries. Each entry names the
 * hook only, such as `pre-commit`, and repeated runs add a count, such as `pre-push x2`. A run is
 * covered only when its start-to-exit span lies fully inside one interval; no tolerance is added,
 * because the
 * timestamps are microseconds and both records belong to the same turn. It cannot tell whether the
 * hook ran tests, and a concurrent interval of the turn can cover an unwrapped hook (ADR 0207).
 * @param {{ runs: { hook: string, startUs: number, endUs: number }[],
 *   intervals: { start: number, end: number }[] }} evidence
 * @returns {string[]}
 */
export function hookOutsideSlotEntries({ runs, intervals }) {
  const counts = new Map();
  for (const run of runs) {
    const covered = intervals.some(
      ({ start, end }) => run.startUs >= start * 1000 && run.endUs <= end * 1000,
    );
    if (!covered) counts.set(run.hook, (counts.get(run.hook) ?? 0) + 1);
  }
  return [...counts]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(0, 20)
    .map(([hook, count]) => (count === 1 ? hook : `${hook} x${count}`));
}
