// One bounded `git` read, its error, the reason of a failed work tree read, the unborn `HEAD`
// confirmation, the shared line-feed strip, and the work tree list parser, for every module.
import { AsyncLocalStorage } from "node:async_hooks";
import { oneLine } from "./error-message.mjs";
import { execBounded } from "./exec.mjs";
import { isFullSha } from "./git-sha.mjs";
import { redactAndClean } from "./redact.mjs";

// Milliseconds that one snapshot `git` read waits before it ends the child.
export const GIT_READ_TIMEOUT_MS = 120_000;

// Milliseconds that one work tree `git` read waits before it ends the child.
export const WORK_TREE_READ_TIMEOUT_MS = 60_000;

// Characters of Git stderr that the reason of a failed work tree read keeps.
const REASON_STDERR_LIMIT = 200;

// A redaction marker with a URL rest: text directly after it, other than `:;,.)` characters before
// white space, a quote, or the end. The match holds the marker, and its group holds that text.
const MARKER_WITH_REST = /(?:\[redacted:[^\]]*\]|\[\*\])(?![:;,.)]*(?:[\s'"]|$))([^\s'"]*)/g;
const MARKER = /(?:\[redacted:[^\]]*\]|\[\*\])/g;

/**
 * The reason of a failed, timed-out, or canceled work tree read. It names the command, how it
 * ended, and its stderr. The stderr is one redacted line of at most 200 characters. `mask` rewrites
 * each stderr line before the cut. A marker can hide a URL start from `mask`. So the stderr is left
 * out when a marker has a URL rest that is absent from the text of a mask before the redaction, or
 * when the text after a marker up to the next marker or line end is absent from that masked-first text.
 */
export function workTreeReadFailure(
  args,
  { exitCode, timedOut, isCanceled, stderr },
  { mask = (line) => line } = {},
) {
  let end = `exit ${exitCode}`;
  if (timedOut) end = "timed out";
  else if (isCanceled) end = "was canceled";
  else if (!Number.isInteger(exitCode)) end = "ended with no exit code";
  const raw = String(stderr ?? "");
  const masked = (source) => source.split("\n").map(mask).join("\n");
  let shown = masked(redactAndClean(raw));
  const maskedFirst = redactAndClean(masked(raw));
  // A secret that ends in a line break puts the next line directly after its marker.
  const unsafe = ([rest, tail]) =>
    !maskedFirst.includes(rest) && !maskedFirst.includes(`\n${tail}`);
  const directRestMatches = [...shown.matchAll(MARKER_WITH_REST)];
  const directRestUnsafe = directRestMatches.some(unsafe);
  const directRestIndexes = new Set(directRestMatches.map((m) => m.index));
  const markers = [...shown.matchAll(MARKER)];
  const tailUnsafe = markers.some((m, i) => {
    if (directRestIndexes.has(m.index)) return false;
    const tailStart = m.index + m[0].length;
    const nextMarker = markers[i + 1]?.index ?? shown.length;
    const lineEnd = shown.indexOf("\n", tailStart);
    const tailEnd = Math.min(nextMarker, lineEnd === -1 ? shown.length : lineEnd);
    const tail = shown.slice(tailStart, tailEnd);
    return !maskedFirst.includes(tail);
  });
  if (directRestUnsafe || tailUnsafe) shown = "";
  // The line join can form a secret value, so a second redaction runs before the cut.
  const text = redactAndClean(oneLine(shown)).slice(0, REASON_STDERR_LIMIT);
  return `the work tree read failed: git ${args.join(" ")} ${end}${text && `: ${text}`}`;
}

/** The read that tells an unborn branch from a failed `HEAD` read. */
export const CONFIRM_HEAD_ARGS = ["status", "--porcelain=v2", "--branch", "--untracked-files=no"];

/** `unborn`, the commit id, or null when the `CONFIRM_HEAD_ARGS` output gives neither. */
export function parseConfirmedHead(stdout) {
  const prefix = "# branch.oid ";
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith(prefix));
  const oid = line?.slice(prefix.length).trim();
  if (oid === "(initial)") return "unborn";
  return isFullSha(oid) ? oid : null;
}

// Snapshot failure: a turn's mutation state is unknown, so no verdict exists.
// SnapshotError wins when a canceled turn's post-turn snapshot also fails. The caller then exits 1,
// not 130.
export class SnapshotError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "SnapshotError";
    // True when a cancel ended the read, so a caller keeps exit 130.
    this.isCanceled = options?.isCanceled === true;
  }
}

/**
 * Removes the one line feed that Git prints after a single value. A path can end in a carriage
 * return, a space, or a line feed of its own.
 */
export const stripLf = (text) => (text.endsWith("\n") ? text.slice(0, -1) : text);

/**
 * The short name of the checked-out branch of `cwd`, or `detached` for a detached head. `strip`
 * removes the text that Git prints after the name. `options` reaches the reader, so each caller
 * keeps its bound, lock setting, and error class.
 */
export async function readBranch(
  git,
  cwd,
  { detached = "", strip = (text) => text.trim(), ...options } = {},
) {
  const result = await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], options);
  return result.exitCode === 0 ? strip(result.stdout) : detached;
}

/**
 * The short name of the checked-out branch of `cwd`, or "" for a detached head. `git` is a
 * `gitRead`-shaped reader.
 */
export function readHeadBranch(git, cwd, { signal } = {}) {
  return readBranch(git, cwd, { signal });
}

// The settled identity reads of one command, keyed by read kind and the exact `cwd` string.
const identityReads = new AsyncLocalStorage();

/**
 * Runs `fn` with one identity-read memo. A settled successful read is reused until the next clear,
 * and a failed read is never kept.
 */
export function withGitIdentityReads(fn) {
  return identityReads.run(new Map(), fn);
}

/** Clears the identity reads of the current command, so the reads after a turn start fresh. */
export function clearGitIdentityReads() {
  identityReads.getStore()?.clear();
}

async function identityRead(kind, cwd, read, args, options, { fresh = false } = {}) {
  const store = identityReads.getStore();
  const key = `${kind}\0${cwd}`;
  if (store !== undefined && !fresh) {
    const stored = store.get(key);
    if (stored !== undefined) return stored;
  }
  const result = await read(cwd, args, options);
  const settled = { ...result, stdout: stripLf(result.stdout) };
  // Only a settled success is reused. Each caller keeps its own signal, timeout, and error class.
  if (store !== undefined) {
    if (settled.exitCode === 0) {
      store.set(key, settled);
    } else {
      store.delete(key);
    }
  }
  return settled;
}

/**
 * Reads the work tree top level of `cwd` and removes the one line feed that Git prints. A path that
 * ends in a carriage return or a space stays whole. Returns the read result. `read` is the
 * `gitRead`-shaped function to call. `fresh` reads again, so a root that changed during a turn is seen.
 */
export async function readTopLevel(cwd, { read = gitRead, fresh = false, ...options } = {}) {
  return identityRead(
    "top",
    cwd,
    read,
    ["rev-parse", "--show-toplevel"],
    { ...options, stripFinalNewline: false },
    { fresh },
  );
}

/**
 * Reads the common Git directory of `cwd` and removes the one line feed that Git prints. Returns the
 * read result. `read` is the `gitRead`-shaped function to call.
 */
export async function readCommonDir(cwd, { read = gitRead, ...options } = {}) {
  return identityRead("common", cwd, read, ["rev-parse", "--git-common-dir"], {
    ...options,
    stripFinalNewline: false,
  });
}

/** The installed version when `git version` output names one below 2.36.0, or null. */
function versionBelowWorkTreeListZ(stdout) {
  const found = /^git version ((\d+)\.(\d+)\.\d+.*)/.exec(stdout.trim());
  if (found === null) return null;
  const [, version, major, minor] = found;
  return Number(major) < 2 || (Number(major) === 2 && Number(minor) < 36) ? version : null;
}

/**
 * Returns the result of `list`, a `git worktree list --porcelain -z` read. Git 2.36.0 added `-z`,
 * and an older Git refuses it with the usage exit code 129. So an error of `list` with that
 * `exitCode` calls `readVersion`, which returns the `git version` output. For an older version, the
 * error that names it replaces the list error and sets `isOldGit`. The list error stays when the
 * version read fails or gives no older version. A canceled version read throws its own error. A
 * list error with `timedOut: true` is no answer: it is thrown unchanged, with no version read.
 */
export async function readWorkTreeList(list, readVersion) {
  try {
    return await list();
  } catch (err) {
    if (err.timedOut === true || err.exitCode !== 129) throw err;
    let version;
    try {
      version = versionBelowWorkTreeListZ(await readVersion());
    } catch (versionError) {
      if (versionError.isCanceled) throw versionError;
      throw err;
    }
    if (version === null) throw err;
    throw Object.assign(
      new Error(
        `git worktree list -z needs Git 2.36.0 or later, and the installed version is ${version}`,
      ),
      { exitCode: err.exitCode, isOldGit: true },
    );
  }
}

/**
 * Parses `git worktree list --porcelain -z` into `{ path, bare, locked, reason }` entries, in Git's
 * order. Git ends every field with NUL, so a path that holds a newline arrives whole. A record is a
 * run of `<label> <value>` fields closed by an empty field. `locked` alone is a lock with no
 * reason, and `locked <reason>` names it.
 */
export function parseWorkTreeList(stdout) {
  const entries = [];
  let current = null;
  for (const field of stdout.split("\0")) {
    if (field === "") {
      current = null;
    } else if (field.startsWith("worktree ")) {
      current = { path: field.slice(9), bare: false, locked: false, reason: null };
      entries.push(current);
    } else if (current === null) {
      continue;
    } else if (field === "bare") {
      current.bare = true;
    } else if (field === "locked") {
      current.locked = true;
    } else if (field.startsWith("locked ")) {
      current.locked = true;
      current.reason = field.slice(7);
    } else if (field.startsWith("branch ")) {
      current.branch = field.slice(7);
    }
  }
  return entries;
}

/**
 * Builds the error for one failed `git` read. The options keep each caller's message, error class,
 * and fields unchanged. `detail` and `exit` build the exit-code text and value, and the default
 * matches `snapshot`.
 */
export function gitReadError(
  reason,
  { args, timeoutMs, result },
  {
    errorClass = SnapshotError,
    prefix = "",
    detail = (value) => `: ${value.stderr.trim()}`,
    exit = (value) => value.exitCode,
  } = {},
) {
  if (reason === "canceled") {
    return Object.assign(new errorClass(`${prefix}git ${args[0]} was canceled`), {
      isCanceled: true,
    });
  }
  if (reason === "timeout") {
    return new errorClass(`${prefix}git ${args[0]} timed out after ${timeoutMs} ms`);
  }
  return new errorClass(`${prefix}git ${args[0]} failed (exit ${exit(result)})${detail(result)}`);
}

/**
 * Runs one bounded `git` read. A timeout or a cancel throws, because the read has no answer to
 * return. Any other exit code is data for the caller, unless `allowExit` lists the accepted exit
 * codes: then any other code throws too. `createError(reason, { args, timeoutMs, result })` builds
 * the error for `reason` `"canceled"` (it must set `isCanceled`), `"timeout"`, or `"exit"`. The
 * default builds a `SnapshotError`. Other options go to `execBounded`.
 */
export async function gitRead(
  cwd,
  args,
  {
    signal,
    timeoutMs = GIT_READ_TIMEOUT_MS,
    allowExit,
    createError = gitReadError,
    ...execOptions
  } = {},
) {
  const result = await execBounded("git", args, { cwd, timeoutMs, signal, ...execOptions });
  const context = { args, timeoutMs, result };
  if (result.isCanceled) {
    throw createError("canceled", context);
  }
  if (result.timedOut) {
    throw createError("timeout", context);
  }
  if (allowExit !== undefined && !allowExit.includes(result.exitCode)) {
    throw createError("exit", context);
  }
  return result;
}
