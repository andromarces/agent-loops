import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { errorLine } from "../error-message.mjs";
import { gitRead, stripLf } from "../git-read.mjs";
import { logWarn } from "../log.mjs";
import { reportedEntryNames } from "./entry-report.mjs";

// A reflog records whole seconds, so an entry within this distance of a turn-window edge or a slot
// interval counts as inside it.
const TOLERANCE_MS = 1000;
// The whole read ends at this bound. It takes no turn signal, so a canceled turn is read too.
const READ_BOUND_MS = 10_000;
// A repository with more remote-tracking refs reads no further. A push updates one ref, and the
// bound keeps the read bounded on a mirror.
const MAX_REMOTE_REFS = 100;
const HEAD_COMMIT = /^commit\b/;
const PUSH_SUBJECT = "update by push";

// One reflog entry: the time in milliseconds and the subject Git recorded.
function parseReflog(stdout) {
  const entries = [];
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    const separator = line.indexOf("\u001f");
    if (separator === -1) continue;
    const selector = line.slice(0, separator);
    const match = /@\{(-?\d+)\}$/.exec(selector);
    if (!match) continue;
    entries.push({
      at: Number(match[1]) * 1000,
      ref: selector.slice(0, match.index),
      subject: line.slice(separator + 1),
    });
  }
  return entries;
}

// The bounded text of one successful Git read. A non-zero exit is a failed read.
async function gitText(cwd, args) {
  const result = await gitRead(cwd, args, { timeoutMs: READ_BOUND_MS });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0]} exited ${result.exitCode}`);
  }
  return result.stdout;
}

// True when the work tree resolves an active hook `name`. On Windows the resolved file must
// exist; on POSIX it must also be executable, as Git requires.
async function activeHook(cwd, name) {
  const path = resolve(
    cwd,
    stripLf(await gitText(cwd, ["rev-parse", "--git-path", `hooks/${name}`])),
  );
  let info;
  try {
    info = await stat(path);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  if (!info.isFile()) return false;
  if (process.platform === "win32") return true;
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const inside = (at, startMs, endMs) => at >= startMs - TOLERANCE_MS && at <= endMs + TOLERANCE_MS;

// The reflog entries of the turn window: a HEAD commit, amend included, and a remote-tracking ref
// update by push.
async function windowEntries(cwd, startMs, endMs) {
  const entries = [];
  for (const entry of parseReflog(
    await gitText(cwd, ["reflog", "show", "HEAD", "--date=unix", "--format=%gD%x1f%gs"]),
  )) {
    if (HEAD_COMMIT.test(entry.subject) && inside(entry.at, startMs, endMs)) {
      entries.push({ ...entry, hook: "pre-commit", ref: "HEAD" });
    }
  }
  const names = (await gitText(cwd, ["for-each-ref", "--format=%(refname)", "refs/remotes/"]))
    .split("\n")
    .filter((name) => name.length > 0 && !name.endsWith("/HEAD"))
    .slice(0, MAX_REMOTE_REFS);
  for (const ref of names) {
    for (const entry of parseReflog(
      await gitText(cwd, ["reflog", "show", ref, "--date=unix", "--format=%gD%x1f%gs"]),
    )) {
      if (entry.subject === PUSH_SUBJECT && inside(entry.at, startMs, endMs)) {
        entries.push({ ...entry, hook: "pre-push", ref });
      }
    }
  }
  return entries;
}

/**
 * The hooked commits and pushes of a worker turn that ran outside every interval in which a
 * test-slot wrapper held a slot. Each entry names the hook and the ref only, sorted and capped at
 * 20, such as `pre-commit HEAD` or `pre-push refs/remotes/origin/<branch>`. The read covers a
 * HEAD commit, amend included, that resolves a `pre-commit` hook, and a remote-tracking ref
 * update by push that resolves a `pre-push` hook. It is advisory: it cannot tell whether the
 * hook ran tests, and a rejected push or a failed hook leaves no reflog entry, so it stays unseen.
 * Returns [] when no entry qualifies, and null after a warning when a read fails, so the turn then
 * carries no field and the absent field proves nothing (ADR 0207).
 * @param {{ cwd: string, intervals?: { start: number, end: number }[], startMs: number, endMs: number }} options
 * @returns {Promise<string[] | null>}
 */
export async function readHooksOutsideSlot({ cwd, intervals = [], startMs, endMs }) {
  try {
    const entries = await windowEntries(cwd, startMs, endMs);
    if (entries.length === 0) return [];
    const hooks = new Map();
    const outside = [];
    for (const entry of entries) {
      if (!hooks.has(entry.hook)) {
        hooks.set(entry.hook, await activeHook(cwd, entry.hook));
      }
      if (!hooks.get(entry.hook)) continue;
      if (intervals.some(({ start, end }) => inside(entry.at, start, end))) continue;
      outside.push(`${entry.hook} ${entry.ref}`);
    }
    return reportedEntryNames(new Set(outside));
  } catch (err) {
    logWarn(`worker: the hook reflog read failed: ${errorLine(err)}`);
    return null;
  }
}
