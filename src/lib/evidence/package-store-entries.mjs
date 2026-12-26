import { open, opendir, readlink, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { isInside, samePath } from "../canonical-path.mjs";
import { errorLine } from "../error-message.mjs";
import { reportedEntryNames } from "./entry-report.mjs";
import { tryParseJson } from "../json.mjs";
import { logDebug, logWarn } from "../log.mjs";
import { workTreeRoot } from "../snapshot.mjs";
import { withTimeBound } from "../time-bound.mjs";

// A directory with more entries than this is not read, so the read stays bounded in size. The
// limit covers every directory read, the store root included.
const SCAN_LIMIT = 10_000;
// Time bound of the whole read. The store scan stops when the timer aborts its signal. The link
// reads after a turn share the bound and check the elapsed time too.
const READ_BOUND_MS = 5_000;
// The recorded-store file is read up to this many bytes. A longer file counts as oversized.
const MAX_CONFIG_BYTES = 1 << 20;
// Directories of a store version directory whose entry names are compared. `files` is left out:
// it holds the package content, one directory per hash prefix, and an install shows in the others.
const WATCHED_DIRS = ["links", "projects"];
const VERSION_DIR = /^v\d+$/;
const PROJECT_ENTRY = /^v\d+\/projects\//;

/**
 * Reads a file as text up to `MAX_CONFIG_BYTES`, or returns null when it is longer. A growing file
 * is never read past the cap, whatever its size was before.
 */
async function readCapped(file, signal) {
  signal.throwIfAborted();
  const handle = await open(file, "r");
  try {
    const chunks = [];
    let total = 0;
    while (total <= MAX_CONFIG_BYTES) {
      signal.throwIfAborted();
      const buffer = Buffer.alloc(Math.min(65_536, MAX_CONFIG_BYTES + 1 - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    return total > MAX_CONFIG_BYTES ? null : Buffer.concat(chunks).toString("utf8");
  } finally {
    // The close of an opened handle is the one call that can follow the bound: a leaked
    // descriptor would be worse.
    await handle.close();
  }
}

/**
 * The `storeDir` that pnpm recorded in the `.modules.yaml` text, or null when the text is not
 * valid JSON or names none. pnpm 12.11.2 writes this file as JSON, so it is parsed strictly.
 */
function recordedStoreDir(text) {
  const parsed = tryParseJson(text);
  return typeof parsed?.storeDir === "string" ? parsed.storeDir : null;
}

/**
 * Reads the recorded-store file below `cwd`, or, only when that file does not exist, the one below
 * the Git work tree root of `cwd`. No directory between them is read. Returns null when the file is
 * over the byte cap, or when `cwd` is the root and has none. Throws on any other failure. No read
 * starts after the signal aborts.
 */
async function readRecord(cwd, signal) {
  const fileIn = (dir) => join(dir, "node_modules", ".modules.yaml");
  try {
    return await readCapped(fileIn(cwd), signal);
  } catch (err) {
    // A `node_modules` that is a file gives ENOTDIR on POSIX and ENOENT on Windows.
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
  }
  signal.throwIfAborted();
  const tree = await workTreeRoot(cwd, { signal });
  signal.throwIfAborted();
  const root = await realpath(tree);
  signal.throwIfAborted();
  if (samePath(root, await realpath(cwd))) return null;
  return readCapped(fileIn(root), signal);
}

/**
 * Resolves the root of the pnpm store that `node_modules/.modules.yaml` records, or null when no
 * store is recorded. The file is the one in `cwd`, which always wins when it exists, also when it
 * is unusable. Without it, the file is the one in the Git work tree root of `cwd` (see
 * `readRecord`). The root of the store is the parent of the recorded `storeDir`, which pnpm writes
 * as the version directory (`<root>/v11`). A file missing from both places, an unreadable,
 * oversized, malformed, or store-less file, a path that is not absolute, or a needed work tree root
 * that is unknown gives null. A failure after the signal aborts is thrown. The runtime does not
 * predict which store a later install uses. The result only names the recorded store, whatever
 * selected it (config, the environment, or a flag).
 */
// known-limit: an install into a store other than the recorded one gives no field, whatever
// selected that store, and a work tree that never ran an install records none
async function packageStoreRoot(cwd, signal) {
  let dir = null;
  try {
    const text = await readRecord(cwd, signal);
    dir = text === null ? null : recordedStoreDir(text);
  } catch (err) {
    if (signal.aborted) throw err;
    return null;
  }
  return dir && isAbsolute(dir) ? dirname(dir) : null;
}

async function readNames(dir, scanLimit, signal) {
  const names = [];
  signal.throwIfAborted();
  let handle;
  try {
    handle = await opendir(dir);
  } catch (err) {
    if (err?.code === "ENOENT") return names;
    throw err;
  }
  try {
    // Each read of the directory is a file system call, so the bound is checked before each one.
    for (;;) {
      signal.throwIfAborted();
      const entry = await handle.read();
      if (entry === null) return names;
      if (names.length >= scanLimit) throw new Error(`more than ${scanLimit} entries in ${dir}`);
      names.push(entry.name);
    }
  } finally {
    // The close of an opened handle is the one call that can follow the bound.
    await handle.close();
  }
}

async function readStore(root, scanLimit, signal) {
  const signatures = new Map();
  const versions = (await readNames(root, scanLimit, signal)).filter((name) =>
    VERSION_DIR.test(name),
  );
  for (const version of versions) {
    // Size and modification time only: the index file is a database that any install rewrites.
    try {
      signal.throwIfAborted();
      const { size, mtimeMs } = await stat(join(root, version, "index.db"));
      signatures.set(`${version}/index.db`, `${size}:${mtimeMs}`);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    for (const dir of WATCHED_DIRS) {
      for (const name of await readNames(join(root, version, dir), scanLimit, signal)) {
        signatures.set(`${version}/${dir}/${name}`, "");
      }
    }
  }
  return { root, entries: signatures };
}

/**
 * Reads the names of the pnpm store entries that an install changes, with a signature each, or
 * null, after a warning, when the store cannot be read in time and size. Null without a warning
 * when the root is unknown (see `packageStoreRoot`). The snapshot keeps its `root`, so two
 * snapshots of different stores are never compared. A missing store reads as empty. Reads names,
 * sizes, and times only, never store file content. The read has its own time bound and takes no
 * turn signal, so a canceled turn is read too and the read never changes the cancel outcome.
 * `boundMs` ends the read itself: the store scan stops when the timer aborts its signal.
 * @param {{ cwd?: string, scanLimit?: number, boundMs?: number }} [options]
 * @returns {Promise<{ root: string, entries: Map<string, string> } | null>}
 */
export async function snapshotPackageStore({
  cwd = process.cwd(),
  scanLimit = SCAN_LIMIT,
  boundMs = READ_BOUND_MS,
} = {}) {
  try {
    return await withTimeBound(boundMs, `read took over ${boundMs} ms`, ({ signal, stopped }) => {
      const read = (async () => {
        const root = await packageStoreRoot(cwd, signal);
        if (root === null) {
          logDebug("package store root not known");
          return null;
        }
        return readStore(root, scanLimit, signal);
      })();
      read.catch(() => {});
      // A call in flight cannot be canceled, so the wait ends at the bound too.
      return Promise.race([read, stopped]);
    });
  } catch (err) {
    logWarn(`package store not read: ${errorLine(err)}`);
    return null;
  }
}

/**
 * Deletes from `names` each entry of `added` whose link target is proven to lie outside the work
 * tree of `cwd` and every directory of `turnDirs`. Both sides are compared as real paths. An entry
 * that is not proven stays: not a link, a failed read, an unknown work tree root, or the bound.
 * Each call and each removal here follows a check of the elapsed time and the abort signal.
 * `deadlineMs` is a `performance.now()` time.
 */
async function leaveOutOtherProjects(names, added, { root, cwd, turnDirs, deadlineMs }) {
  const late = "read took over the package store bound";
  try {
    await withTimeBound(deadlineMs - performance.now(), late, ({ signal, stopped }) => {
      // A busy process runs the timer late, so the monotonic clock is read too.
      const check = () => {
        signal.throwIfAborted();
        if (performance.now() >= deadlineMs) throw new Error(late);
      };
      const read = (async () => {
        check();
        const tree = await workTreeRoot(cwd, { signal });
        check();
        const own = [await realpath(tree), ...turnDirs];
        for (const name of added) {
          const entry = join(root, name);
          let target;
          try {
            check();
            await readlink(entry);
            check();
            // The real path of the entry, not of the link text: a relative link resolves against
            // the real parent of the entry.
            target = await realpath(entry);
          } catch {
            check();
            continue;
          }
          if (own.every((dir) => !isInside(dir, target))) {
            check();
            names.delete(name);
          }
        }
      })();
      read.catch(() => {});
      return Promise.race([read, stopped]);
    });
  } catch (err) {
    logWarn(`package store project links not read: ${errorLine(err)}`);
  }
}

/**
 * Names the package store entries that appeared, changed, or vanished since `before`, sorted, at
 * most 20, each redacted like the test command output (ADR 0017), because a name is chosen by the
 * turn. The names are advisory only: the store is shared with every other process on the host,
 * so the runtime cannot attribute a change to the turn and never reverts one. A new `projects/`
 * entry that links to another project is left out (see `leaveOutOtherProjects`), before the cap.
 * Returns [] when either read failed, or when the two reads saw different store roots.
 * @param {{ root: string, entries: Map<string, string> } | null} before
 * @param {{ cwd?: string, scanLimit?: number, boundMs?: number, turnDirs?: string[] | null }} [options]
 *   as for `snapshotPackageStore`; `boundMs` covers the store read and the link reads together.
 *   `turnDirs` holds the real paths of the private temporary directories of the turn, and null,
 *   when one is unknown, leaves no entry out.
 * @returns {Promise<string[]>}
 */
export async function changedInPackageStore(
  before,
  { cwd = process.cwd(), scanLimit, boundMs = READ_BOUND_MS, turnDirs = null } = {},
) {
  if (before === null) return [];
  const deadlineMs = performance.now() + boundMs;
  const after = await snapshotPackageStore({ cwd, scanLimit, boundMs });
  if (after === null || after.root !== before.root) return [];
  const names = new Set();
  for (const [name, signature] of after.entries) {
    if (before.entries.get(name) !== signature) names.add(name);
  }
  // Sorted, so the entries that a short bound proves do not depend on the directory order.
  const added = [...names]
    .filter((name) => PROJECT_ENTRY.test(name) && !before.entries.has(name))
    .sort();
  for (const name of before.entries.keys()) if (!after.entries.has(name)) names.add(name);
  if (turnDirs !== null && added.length > 0) {
    await leaveOutOtherProjects(names, added, { root: after.root, cwd, turnDirs, deadlineMs });
  }
  return reportedEntryNames(names);
}
