import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_BATCH_SIZE, mapInBatches } from "./map-in-batches.mjs";
import { readableErrorText, readProp } from "./error-message.mjs";
import {
  CONFIRM_HEAD_ARGS,
  GIT_READ_TIMEOUT_MS,
  gitRead,
  parseConfirmedHead,
  readTopLevel,
  SnapshotError,
} from "./git-read.mjs";
import { sha256 } from "./hash.mjs";
import { redactAndClean } from "./redact.mjs";
import { logDebug, logError } from "./log.mjs";
import { MAX_LIST_ENTRIES } from "./limits.mjs";
import { beginEvidenceRead, forceCancelSignal } from "./sigint.mjs";

export { SnapshotError };

/**
 * The complete mutation paths when their message is cut, else null. Records add the list only when
 * the capped message omits paths, so a short list leaves each record byte-identical.
 */
export function mutationPathsForRecord(err) {
  if (readProp(err, "name") !== "MutationError") return null;
  const paths = readProp(err, "paths");
  return Array.isArray(paths) && paths.length > MAX_LIST_ENTRIES
    ? paths.map((path) => redactAndClean(String(path)))
    : null;
}

export class MutationError extends Error {
  constructor(role, paths) {
    const shown = paths.slice(0, MAX_LIST_ENTRIES);
    const suffix = paths.length > MAX_LIST_ENTRIES ? ` (${paths.length} paths total)` : "";
    super(`Mutation detected during ${role} turn: ${shown.join(", ")}${suffix}`);
    this.name = "MutationError";
    this.role = role;
    this.paths = paths;
  }
}

/**
 * True for an error that ends a turn instead of being handled as a turn failure: a mutation, a
 * snapshot failure, or a cancel. A hostile getter reads as not fatal, as `readProp` does.
 */
export function isFatalTurnError(err) {
  const name = readProp(err, "name");
  return (
    name === "MutationError" || name === "SnapshotError" || Boolean(readProp(err, "isCanceled"))
  );
}

/**
 * Refuses unless `cwd` is inside a Git work tree. `timeoutMs` (default 120 s) bounds the probe
 * and terminates the `git` child on expiry. A caller that owns a total
 * limit keeps that limit even when the probe hangs. A probe cut short by the
 * bound refuses, because a work tree it never confirmed is not a verified one.
 * `signal` ends the probe too, and the refusal then has `isCanceled` set. `env` overrides the
 * child environment of the probe.
 */
export async function assertGitWorkTree(
  cwd,
  { timeoutMs = GIT_READ_TIMEOUT_MS, signal, env } = {},
) {
  const createError = (reason) =>
    new SnapshotError(
      reason === "canceled"
        ? `--cwd validation was canceled: ${cwd}`
        : `--cwd validation did not complete within its bound, so the work tree was not confirmed: ${cwd}`,
      { isCanceled: reason === "canceled" },
    );
  const result = await gitRead(cwd, ["rev-parse", "--is-inside-work-tree"], {
    timeoutMs,
    signal,
    env,
    createError,
  });

  if (result.exitCode !== 0 || result.stdout.trim() !== "true") {
    throw new SnapshotError(`--cwd must be inside a Git work tree: ${cwd}`);
  }
}

// The error that Node's `fs` reads reject with after a cancel, which carries the reason as cause.
function abortError(signal) {
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}

/**
 * Reads one entry's identity. A regular file returns a SHA-256 of its bytes and its Git-visible
 * mode. A symlink returns a tagged hash of its link target text and mode 120000. An absent or
 * non-regular, non-symlink entry returns null fields. A read error other than ENOENT propagates. A
 * file streams through the hash in chunks, so it is never held whole in memory, and only bytes up
 * to the size at open. An aborted `signal` rejects with its reason before the `lstat`. The `lstat`
 * and `readlink` calls take no signal.
 */
async function fileState(path, { signal } = {}) {
  signal?.throwIfAborted();
  let s;
  try {
    s = await lstat(path);
  } catch (err) {
    if (err.code === "ENOENT") {
      return { hash: null, mode: null };
    }
    throw err;
  }
  if (s.isSymbolicLink()) {
    return { hash: sha256(`symlink\0${await readlink(path)}`), mode: "120000" };
  }
  if (!s.isFile()) {
    return { hash: null, mode: null };
  }
  try {
    if (signal?.aborted) {
      // A cancel after the `lstat` rejects with Node's AbortError (code ABORT_ERR), the reason as cause.
      throw abortError(signal);
    }
    const hash = createHash("sha256");
    const handle = await open(path, "r");
    let stream;
    try {
      // Bound the read to the size of the opened file. A file that grows during the read then keeps
      // the digest of its bytes at open. An empty file has no bound, as an unbounded stream reads to
      // EOF. The stream owns the handle and closes it on end, error, or abort.
      const { size } = await handle.stat();
      const range = size > 0 ? { start: 0, end: size - 1 } : {};
      // An abort during the read destroys the stream, which closes the file handle and rejects the read.
      // An `fs` request already in flight is not interrupted, so the destroy waits for it to return.
      stream = createReadStream(path, { fd: handle, signal, ...range });
    } catch (err) {
      await handle.close();
      throw err;
    }
    for await (const chunk of stream) {
      hash.update(chunk);
    }
    return { hash: hash.digest("hex"), mode: s.mode & 0o100 ? "100755" : "100644" };
  } catch (err) {
    // A cancel wins over a read error that follows it.
    if (signal?.aborted && err.code !== "ABORT_ERR") {
      throw abortError(signal);
    }
    if (err.code === "ENOENT") {
      // Raced with deletion between lstat and read; treat as absent.
      return { hash: null, mode: null };
    }
    if (err.syscall && err.path === undefined) {
      // A stream read error omits the path that the whole-file read error named.
      err.path = path;
      err.message += ` '${path}'`;
    }
    throw err;
  }
}

/**
 * Returns the content hash of one file, or null for an absent or non-regular, non-symlink entry.
 * A symlink hashes its tagged link target text, not the file it points to, so no regular file of
 * those bytes collides. A read error other than ENOENT propagates. The bounds are those of
 * `fileState`.
 */
export async function sha256File(path, options) {
  return (await fileState(path, options)).hash;
}

const gitIn = (cwd, args, bound) => gitRead(cwd, args, { ...bound, allowExit: [0] });

async function confirmHead(root, bound) {
  const result = await gitIn(root, CONFIRM_HEAD_ARGS, bound);
  const head = parseConfirmedHead(result.stdout);
  if (head !== null) {
    return head;
  }
  throw new SnapshotError("git status failed to confirm HEAD: missing or invalid branch.oid");
}

/**
 * The Git work tree root that `snapshot` covers for `cwd`. `bound` takes `signal` and `timeoutMs`.
 * `fresh` reads the root again, so a root that changed during a turn is seen.
 */
export async function workTreeRoot(cwd, { fresh = false, ...bound } = {}) {
  const rootResult = await readTopLevel(cwd, { ...bound, fresh });
  if (rootResult.exitCode !== 0) {
    throw new SnapshotError(`--cwd must be inside a Git work tree: ${cwd}`);
  }
  return rootResult.stdout;
}

/**
 * Parses the `status --porcelain=v1 -z` output into entries without a hash. A rename or copy also
 * emits its source path, which the entry keeps as `from`.
 */
function statusEntries(stdout) {
  const tokens = stdout.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    // If rename/copy (status 'R' or 'C'), -z outputs <new-path>\0<old-path>\0.
    // The path is already <new-path>; consume <old-path> so it is not processed as a file.
    if (status.includes("R") || status.includes("C")) {
      const from = tokens[++i];
      entries.push({ path: token.slice(3), status, ...(from ? { from } : {}) });
      continue;
    }
    entries.push({ path: token.slice(3), status });
  }
  return entries;
}

/**
 * Parses the `ls-files --stage -z` output into a map of path to its index records. An unmerged
 * path holds one record per stage, in Git's order. A path that the index does not track is absent.
 * @returns {Map<string, string[]>}
 */
function indexEntries(stdout) {
  const entries = new Map();
  for (const token of stdout.split("\0")) {
    if (!token) continue;
    const tab = token.indexOf("\t");
    if (tab < 0) continue;
    const path = token.slice(tab + 1);
    const record = token.slice(0, tab);
    const records = entries.get(path);
    if (records) records.push(record);
    else entries.set(path, [record]);
  }
  return entries;
}

/**
 * Hashes the files of `entries` in batches of `DEFAULT_BATCH_SIZE`. Entries keep their order, and the
 * first failure in that order throws. `signal` stops a hash at the
 * caller's deadline.
 */
const hashEntries = (root, entries, signal) =>
  mapInBatches(entries, DEFAULT_BATCH_SIZE, async (entry) => {
    try {
      return { ...entry, ...(await fileState(join(root, entry.path), { signal })) };
    } catch (err) {
      // An abort keeps the cancel identity, so the caller ends the turn as canceled.
      throw new SnapshotError(`failed to hash ${entry.path}: ${readableErrorText(err)}`, {
        cause: err,
        isCanceled: signal?.aborted === true,
      });
    }
  });

/**
 * Reads the Git-visible state of the work tree. The result holds the work tree entries, the index
 * records by path, the index hash, and the HEAD. Every `git` read has a time bound, `timeoutMs`
 * (default 120 s), and ends on `signal`. A timeout or a cancel throws a `SnapshotError`, and a cancel
 * sets its `isCanceled`. The status, index, and HEAD reads run together with the file hashes. The
 * first failure in the order status, hashes, index, HEAD throws, and the other reads end first.
 */
export async function snapshot(cwd, bound) {
  // git status/ls-files emit repository-root-relative paths, so run them at the root.
  const root = await workTreeRoot(cwd, { ...bound, fresh: true });

  const group = new AbortController();
  const signal = bound?.signal ? AbortSignal.any([bound.signal, group.signal]) : group.signal;
  const scoped = { ...bound, signal };
  const status = gitIn(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], scoped);
  // Index records (whole repository, not just cwd), by path.
  const indexRead = gitIn(root, ["ls-files", "--stage", "-z"], scoped);
  // HEAD; exit 1 means a repository without commits or a transient failure, confirmed below.
  const headRead = gitRead(root, ["rev-parse", "--verify", "-q", "HEAD"], {
    ...scoped,
    allowExit: [0, 1],
  });
  const hashes = status.then((result) => hashEntries(root, statusEntries(result.stdout), signal));
  const reads = [status, hashes, indexRead, headRead];
  for (const read of reads) {
    read.catch(() => {});
  }
  try {
    await status;
    const entries = await hashes;
    entries.sort((a, b) => a.path.localeCompare(b.path));
    const indexText = (await indexRead).stdout;
    const headResult = await headRead;
    const head =
      headResult.exitCode === 0 ? headResult.stdout.trim() : await confirmHead(root, scoped);
    return {
      workTree: entries,
      index: indexEntries(indexText),
      indexHash: sha256(indexText),
      head,
    };
  } catch (err) {
    group.abort();
    await Promise.allSettled(reads);
    throw err;
  }
}

/**
 * Derives the runtime-owned identity of the state a snapshot represents.
 * `digest` covers the work-tree entries (path, status, hash) and the index hash,
 * so two different uncommitted states at the same `head` differ. It identifies
 * the full Git-visible uncommitted state only when `exact` is true. A work-tree
 * entry with no content hash that is not a deletion (for example a submodule)
 * has no content identity. Ignored files are out of scope, because the snapshot
 * never lists them.
 * @param {Awaited<ReturnType<typeof snapshot>>} snap
 * @returns {{ head: string, clean: boolean, exact: boolean, digest: string }}
 */
export function reviewedState(snap) {
  const clean = snap.workTree.length === 0;
  const exact = snap.workTree.every((e) => e.hash !== null || e.status.includes("D"));
  const entries = snap.workTree.map((e) => [e.path, e.status, e.hash]);
  return {
    head: snap.head,
    clean,
    exact,
    digest: sha256(JSON.stringify({ entries, indexHash: snap.indexHash })),
  };
}

/**
 * Diff two snapshots. Returns the sorted changed work-tree paths, plus the
 * sentinel entries `<index>` and `<HEAD>` when the index or HEAD changed.
 * @param {Awaited<ReturnType<typeof snapshot>>} before
 * @param {Awaited<ReturnType<typeof snapshot>>} after
 * @returns {string[]}
 */
export function diffSnapshots(before, after) {
  const changed = new Set();

  const beforeMap = new Map(before.workTree.map((e) => [e.path, e]));
  const afterMap = new Map(after.workTree.map((e) => [e.path, e]));

  for (const [path, b] of beforeMap.entries()) {
    const a = afterMap.get(path);
    if (!a) {
      // The path was dirty before and is clean now, for example after a revert or a commit.
      changed.add(path);
    } else if (b.status !== a.status || b.hash !== a.hash) {
      changed.add(path);
    }
  }

  for (const [path] of afterMap.entries()) {
    if (!beforeMap.has(path)) {
      changed.add(path);
    }
  }

  const result = Array.from(changed).sort();

  if (before.indexHash !== after.indexHash) {
    result.push("<index>");
  }

  if (before.head !== after.head) {
    result.push("<HEAD>");
  }

  return result;
}

/**
 * Run `fn()` and compare Git snapshots taken before and after.
 * `fn` receives the before snapshot, so a caller can derive the reviewed state
 * without taking a second snapshot. Throws `MutationError` when the diff is non-empty, even when
 * `fn()` already failed, and that error wins over the wrapped error, which is discarded.
 * `signal` cancels the before snapshot only, so a canceled turn still reports the paths it changed.
 * The after snapshot ends on `forceSignal` instead (default: the second-SIGINT signal of `signal`).
 * It then throws a canceled `SnapshotError` that says the evidence was not captured, and never
 * reports the tree as unchanged.
 * @template T
 * @param {string} cwd
 * @param {string} role
 * @param {(before: Awaited<ReturnType<typeof snapshot>>) => Promise<T>} fn
 * @param {{ signal?: AbortSignal, forceSignal?: AbortSignal }} [options]
 * @returns {Promise<T>}
 */
export async function withMutationCheck(
  cwd,
  role,
  fn,
  { signal, forceSignal = forceCancelSignal(signal), env } = {},
) {
  const before = await snapshot(cwd, { signal, env });
  logDebug(`snapshot before ${role} turn taken (${before.workTree.length} work tree entries)`);
  let threw = false;
  let actionError;
  let result;

  try {
    result = await fn(before);
  } catch (err) {
    threw = true;
    actionError = err;
  }

  let after;
  const endEvidenceRead = beginEvidenceRead(forceSignal);
  try {
    after = await snapshot(cwd, { signal: forceSignal, env });
  } catch (snapErr) {
    if (snapErr?.isCanceled) {
      throw new SnapshotError(
        `${role} turn changed-path evidence not captured: the snapshot was canceled`,
        { cause: threw ? actionError : snapErr, isCanceled: true },
      );
    }
    // A failed post-turn snapshot wins over the agent error; the agent error rides as cause.
    if (threw) {
      throw new SnapshotError(`post-turn snapshot failed during ${role} turn: ${snapErr.message}`, {
        cause: actionError,
      });
    }
    throw snapErr;
  } finally {
    endEvidenceRead();
  }
  logDebug(`snapshot after ${role} turn taken (${after.workTree.length} work tree entries)`);

  const diff = diffSnapshots(before, after);
  if (diff.length > 0) {
    const mutationError = new MutationError(role, diff);
    logError(mutationError.message);
    throw mutationError;
  }

  if (threw) {
    // Any thrown value is rethrown unchanged, a falsy one (`null`, `undefined`) included.
    throw actionError;
  }

  return result;
}
