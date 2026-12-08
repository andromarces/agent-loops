// `agent-loop role remove-state`: removes the state directory of a terminal run.
//
// The directory is derived by `statePaths`, so it is keyed by the lexical `--cwd` spelling that
// init hashed, and the work tree need not exist. A removed work tree keeps its key because
// `cwdHash` reads no path. A Windows 8.3 spelling (`RUNNER~1`) and a macOS `/var` path are keys
// distinct from their long and `/private/var` spellings, so the caller passes the init spelling.
// known-limit: a caller that names another spelling of the same work tree finds no state directory.
import { randomBytes } from "node:crypto";
import { lstat, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canonicalPath, fileIdentity, samePath } from "../lib/canonical-path.mjs";
import { refuseHeldIds } from "../lib/command-line.mjs";
import { logInfo, logWarn } from "../lib/log.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import {
  TERMINAL_LIFECYCLES,
  readClaudeSessions,
  readState,
  statePaths,
} from "../lib/runstate.mjs";
import { tryStateLock } from "../lib/state-lock.mjs";

const KEPT_EXIT = 1;
// A temporary sibling of a state directory that is being removed. The leading dot and the name
// keep every scanner and every `statePaths` derivation from taking it for a run state directory.
const TOMBSTONE_PREFIX = ".removing-";

const keep = (reason, lifecycle, extra = {}) => ({
  exitCode: KEPT_EXIT,
  payload: {
    status: "kept",
    removed: false,
    reason,
    ...(lifecycle === undefined ? {} : { lifecycle }),
    ...extra,
  },
});

const tombstoneExtras = (removed) => (removed.length === 0 ? {} : { tombstones: removed });

/**
 * Removes the state directory of the run at `args.cwd` when its lifecycle is terminal.
 * `deps.paths` injects the state paths, and `deps.lstat`, `deps.readdir`, `deps.rename`, and
 * `deps.remove` inject filesystem failures for a test. `deps.readProcessCommands` injects the
 * process table of the Claude session holder check.
 * @returns {Promise<{ exitCode: number, payload: object }>}
 */
export async function removeState(args, deps = {}) {
  const {
    paths = statePaths({ cwd: args.cwd }),
    lstat: statPath = lstat,
    readdir: listDir = readdir,
    rename: renamePath = rename,
    remove: removePath = rm,
    readProcessCommands,
    signal,
  } = deps;

  // Every check that can refuse runs before the lock, because the lock creates its file in the
  // state directory and would follow a link at that path.
  const inspected = await inspectStateDir(paths, statPath);
  if (inspected.kind === "missing") {
    return removeAtAbsentKey(paths, { listDir, removePath });
  }
  if (inspected.kind === "kept") {
    logWarn(`state directory kept: ${inspected.reason}: ${paths.stateDir}`);
    return keep(inspected.reason);
  }

  const release = await tryStateLock(paths.lockFile, { label: "State", noun: "state" });
  if (release === null) {
    logWarn(`state directory kept: the state lock is held by another process: ${paths.stateDir}`);
    return keep("the state lock is held by another process");
  }
  let lockConsumed = false;
  try {
    const locked = await inspectStateDir(paths, statPath);
    if (locked.kind !== "directory") {
      const reason =
        locked.kind === "kept"
          ? locked.reason
          : "the state directory disappeared while the lock was acquired";
      logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
      return keep(reason);
    }
    if (locked.identity !== inspected.identity) {
      logWarn(
        `state directory kept: the directory changed while the lock was acquired: ${paths.stateDir}`,
      );
      return keep("the state directory changed while the lock was acquired");
    }
    return await removeLocked(paths, {
      listDir,
      renamePath,
      removePath,
      readProcessCommands,
      signal,
      onLockConsumed: () => {
        lockConsumed = true;
      },
    });
  } finally {
    // The lock moved with the directory into the tombstone, so a release at the original path
    // would unlink a fresh lock that a new init created there.
    if (!lockConsumed) {
      await release().catch(() => {});
    }
  }
}

// The lifecycle read and the delete run under the state lock that this call holds.
async function removeLocked(
  paths,
  { listDir, renamePath, removePath, readProcessCommands, signal, onLockConsumed },
) {
  const leftovers = await removeLeftovers(paths, { listDir, removePath });
  if (!leftovers.ok) {
    logWarn(`state directory kept: ${leftovers.reason}: ${paths.stateDir}`);
    return keep(leftovers.reason, undefined, tombstoneExtras(leftovers.removed));
  }

  let state;
  try {
    state = await readState(paths.stateFile);
  } catch {
    logWarn(`state directory kept: state.json is unreadable: ${paths.stateDir}`);
    return keep("state.json is unreadable", undefined, tombstoneExtras(leftovers.removed));
  }
  if (state === null) {
    logWarn(`state directory kept: state.json is missing: ${paths.stateDir}`);
    return keep("state.json is missing", undefined, tombstoneExtras(leftovers.removed));
  }
  const lifecycle = typeof state.lifecycle === "string" ? state.lifecycle : "unknown";
  if (!TERMINAL_LIFECYCLES.has(lifecycle)) {
    logWarn(`state directory kept: the run lifecycle is ${lifecycle}: ${paths.stateDir}`);
    return keep(
      `the run lifecycle is ${lifecycle}, not terminal`,
      lifecycle,
      tombstoneExtras(leftovers.removed),
    );
  }
  const childPid = state.lastDispatch?.turnTmpdir?.child?.pid;
  if (
    Number.isInteger(childPid) &&
    childPid > 0 &&
    (await ownerAlive({
      pid: childPid,
      startTime: state.lastDispatch.turnTmpdir.child.startTime,
    }))
  ) {
    logWarn(
      `state directory kept: a live child process is recorded (pid ${childPid}): ${paths.stateDir}`,
    );
    return keep(
      `the run records a live child process (pid ${childPid})`,
      lifecycle,
      tombstoneExtras(leftovers.removed),
    );
  }
  // The holder guard is the init guard of ADR 0032: the current and archived state files name the
  // Claude sessions that an earlier hard kill can leave running.
  try {
    await refuseHeldIds(await readClaudeSessions(paths.stateDir), {
      readProcessCommands,
      signal,
      label: "remove-state",
    });
  } catch (err) {
    if (err?.isCanceled) {
      throw err;
    }
    const reason = `the session holder check refused: ${err?.message ?? err}`;
    logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
    return keep(reason, lifecycle, tombstoneExtras(leftovers.removed));
  }

  // Move the directory aside under the lock. A fresh init can then create its own directory and
  // lock at the original path, and this call deletes only its tombstone.
  const tombstoneName = `${TOMBSTONE_PREFIX}${basename(paths.stateDir)}-${randomBytes(8).toString("hex")}`;
  const tombstone = join(paths.root, tombstoneName);
  try {
    await renamePath(paths.stateDir, tombstone);
  } catch (err) {
    const reason = `the state directory could not be moved aside (${err?.code ?? "unknown error"}); a retry removes it`;
    logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
    return keep(reason, lifecycle, tombstoneExtras(leftovers.removed));
  }
  onLockConsumed();
  // `fs.rm` unlinks a symbolic link or a junction inside the directory as an entry and never
  // follows it.
  try {
    await removePath(tombstone, { recursive: true, force: true });
  } catch (err) {
    const reason = `the state directory was moved aside and left at ${tombstoneName} (${err?.code ?? "unknown error"}); a retry removes it`;
    logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
    return keep(reason, lifecycle, {
      ...tombstoneExtras(leftovers.removed),
      tombstone: tombstoneName,
    });
  }
  logInfo(`state directory removed (run ${lifecycle}): ${paths.stateDir}`);
  return {
    exitCode: 0,
    payload: { status: "ok", removed: true, lifecycle, ...tombstoneExtras(leftovers.removed) },
  };
}

// A --cwd whose state directory is gone can still leave a tombstone when an earlier delete failed.
// The next call on the same key removes it.
async function removeAtAbsentKey(paths, { listDir, removePath }) {
  const leftovers = await removeLeftovers(paths, { listDir, removePath });
  if (!leftovers.ok) {
    logWarn(`leftover state directories kept: ${leftovers.reason}: ${paths.root}`);
    return keep(leftovers.reason, undefined, tombstoneExtras(leftovers.removed));
  }
  if (leftovers.removed.length > 0) {
    logInfo(`leftover state directories removed: ${leftovers.removed.join(", ")}`);
    return {
      exitCode: 0,
      payload: { status: "ok", removed: true, tombstones: leftovers.removed },
    };
  }
  return {
    exitCode: 0,
    payload: {
      status: "ok",
      removed: false,
      reason: "no state directory for --cwd: nothing to remove",
    },
  };
}

// Deletes the tombstones of this key directly below the runs root. The name carries the key, so
// no other run state directory is touched. A failure names the leftover for the retry.
async function removeLeftovers(paths, { listDir, removePath }) {
  const prefix = `${TOMBSTONE_PREFIX}${basename(paths.stateDir)}-`;
  let names;
  try {
    names = await listDir(paths.root);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { ok: true, removed: [] };
    }
    return {
      ok: false,
      reason: `the runs root cannot be read (${err?.code ?? "unknown error"})`,
      removed: [],
    };
  }
  const removed = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) {
      continue;
    }
    try {
      await removePath(join(paths.root, name), { recursive: true, force: true });
      removed.push(name);
    } catch (err) {
      return {
        ok: false,
        reason: `the leftover ${name} was not removed (${err?.code ?? "unknown error"}); a retry removes it`,
        removed,
      };
    }
  }
  return { ok: true, removed };
}

// Classifies the derived state directory without writing. A non-directory, a link, a junction, a
// nested path, or an unreadable path is kept; a real directory directly below the runs root
// returns its identity for the re-check under the lock.
async function inspectStateDir(paths, statPath) {
  let entry;
  try {
    entry = await statPath(paths.stateDir, { bigint: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { kind: "missing" };
    }
    return {
      kind: "kept",
      reason: `the state directory cannot be read (${err?.code ?? "unknown error"})`,
    };
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    return {
      kind: "kept",
      reason: "the state directory is a symbolic link, a junction, or not a directory",
    };
  }
  const root = await canonicalPath(paths.root);
  const directory = await canonicalPath(paths.stateDir);
  if (!samePath(dirname(directory), root) || basename(directory) !== basename(paths.stateDir)) {
    return { kind: "kept", reason: "the state directory is not a direct child of the runs root" };
  }
  return { kind: "directory", identity: fileIdentity(entry) };
}
