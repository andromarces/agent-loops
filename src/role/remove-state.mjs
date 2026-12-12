// `agent-loop role remove-state`: removes the state directory of a terminal run.
//
// The directory is derived by `statePaths`, so it is keyed by the lexical `--cwd` spelling that
// init hashed, and the work tree need not exist. A removed work tree keeps its key because
// `cwdHash` reads no path. A Windows 8.3 spelling (`RUNNER~1`) and a macOS `/var` path are keys
// distinct from their long and `/private/var` spellings, so the caller passes the init spelling.
// known-limit: a caller that names another spelling of the same work tree finds no state directory.
import { randomBytes } from "node:crypto";
import { lstat, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canonicalPath, fileIdentity, samePath } from "../lib/canonical-path.mjs";
import { refuseHeldIds } from "../lib/command-line.mjs";
import { logInfo, logWarn } from "../lib/log.mjs";
import { ProcessReadError } from "../lib/process-ancestry.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import {
  TERMINAL_LIFECYCLES,
  readClaudeSessions,
  readState,
  statePaths,
  writeSessionEntry,
} from "../lib/runstate.mjs";
import { tryStateLock } from "../lib/state-lock.mjs";

const KEPT_EXIT = 1;
// A temporary sibling of a state directory that is being removed. The leading dot and the name
// keep every scanner and every `statePaths` derivation from taking it for a run state directory.
const TOMBSTONE_PREFIX = ".removing-";
// The exact suffix that the rename generates: 8 random bytes as lowercase hex.
const TOMBSTONE_SUFFIX = /^[0-9a-f]{16}$/;
const TOMBSTONE_RANDOM_BYTES = 8;
// The suffix of the claim lock that guards one tombstone of this key.
const CLAIM_SUFFIX = ".claim";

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

const tombstoneNameFor = (key) =>
  `${TOMBSTONE_PREFIX}${key}-${randomBytes(TOMBSTONE_RANDOM_BYTES).toString("hex")}`;

/**
 * Removes the state directory of the run at `args.cwd` when its lifecycle is terminal.
 * `deps.paths` injects the state paths, and `deps.lstat`, `deps.readdir`, `deps.rename`,
 * `deps.remove`, `deps.unlink`, and `deps.rmdir` inject filesystem failures for a test.
 * `deps.readProcessCommands` injects the process table of the Claude session holder check.
 * @returns {Promise<{ exitCode: number, payload: object }>}
 */
export async function removeState(args, deps = {}) {
  const {
    paths = statePaths({ cwd: args.cwd }),
    lstat: statPath = lstat,
    readdir: listDir = readdir,
    rename: renamePath = rename,
    remove: removePath = rm,
    unlink: unlinkFile = unlink,
    rmdir: removeDir = rmdir,
    readProcessCommands,
    signal,
  } = deps;

  // Every check that can refuse runs before the lock, because the lock creates its file in the
  // state directory and would follow a link at that path.
  const inspected = await inspectStateDir(paths, statPath);
  if (inspected.kind === "missing") {
    return removeAtAbsentKey(paths, { listDir, removePath, statPath });
  }
  if (inspected.kind === "kept") {
    logWarn(`state directory kept: ${inspected.reason}: ${paths.stateDir}`);
    return keep(inspected.reason);
  }

  let release;
  try {
    // The lock must never create the directory: another remover can have removed it after this
    // call inspected it, and a recreated empty directory would be left behind.
    release = await tryStateLock(paths.lockFile, {
      label: "State",
      noun: "state",
      createParent: false,
    });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return removeAtAbsentKey(paths, { listDir, removePath, statPath });
    }
    throw err;
  }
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
      statPath,
      renamePath,
      removePath,
      unlinkFile,
      removeDir,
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
  {
    listDir,
    statPath,
    renamePath,
    removePath,
    unlinkFile,
    removeDir,
    readProcessCommands,
    signal,
    onLockConsumed,
  },
) {
  const leftovers = await removeLeftovers(paths, { listDir, removePath, statPath });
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
  // Claude sessions that an earlier hard kill can leave running. Unlike init, a removal must fail
  // closed when the process table cannot be read.
  try {
    await refuseHeldIds(await readClaudeSessions(paths.stateDir), {
      readProcessCommands,
      signal,
      label: "remove-state",
      failOnReadFailure: true,
    });
  } catch (err) {
    if (err?.isCanceled) {
      throw err;
    }
    const reason =
      err instanceof ProcessReadError
        ? `the session holder check: the process table could not be read (${err.reason ?? "read failed"})`
        : `the session holder check refused: ${err?.message ?? err}`;
    logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
    return keep(reason, lifecycle, tombstoneExtras(leftovers.removed));
  }

  // Move the directory aside under the lock. A fresh init can then create its own directory and
  // lock at the original path, and this call deletes only its tombstone.
  const tombstoneName = tombstoneNameFor(basename(paths.stateDir));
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
    // The lock moved into the tombstone with the directory. Drop it so a retry can claim the
    // tombstone, including a retry in this process.
    await removePath(join(tombstone, "state.lock"), { force: true }).catch(() => {});
    const reason = `the state directory was moved aside and left at ${tombstoneName} (${err?.code ?? "unknown error"}); a retry removes it`;
    logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
    return keep(reason, lifecycle, {
      ...tombstoneExtras(leftovers.removed),
      tombstone: tombstoneName,
    });
  }
  await removeSessionEntry(paths, state, { statPath, unlinkFile, removeDir });
  logInfo(`state directory removed (run ${lifecycle}): ${paths.stateDir}`);
  return {
    exitCode: 0,
    payload: { status: "ok", removed: true, lifecycle, ...tombstoneExtras(leftovers.removed) },
  };
}

// Removes the session entry that init wrote for this run, after its state directory is gone, then
// the entry directory when no other run keeps an entry there. A missing entry or directory is
// already clean. A failure leaves the rest of the session intact and never fails the removal.
async function removeSessionEntry(paths, state, { statPath, unlinkFile, removeDir }) {
  const parentSession = state?.parentSession;
  if (typeof parentSession !== "string") {
    return;
  }
  try {
    statePaths({ parentSession });
  } catch {
    // Init refuses an invalid session id before it writes an entry, so no entry names this run.
    return;
  }
  const sessionDir = join(paths.root, "session-runs", parentSession);
  const entryFile = join(sessionDir, basename(paths.stateDir));
  let entry;
  try {
    entry = await statPath(entryFile, { bigint: true });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      logWarn(
        `session entry kept: it cannot be read (${err?.code ?? "unknown error"}): ${entryFile}`,
      );
    }
    return;
  }
  if (entry.isSymbolicLink() || !entry.isFile()) {
    logWarn(`session entry kept: it is not a regular file: ${entryFile}`);
    return;
  }
  try {
    await unlinkFile(entryFile);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      logWarn(
        `session entry kept: it was not removed (${err?.code ?? "unknown error"}): ${entryFile}`,
      );
      return;
    }
  }
  // A new init in the same work tree can start once the state directory is gone. It recreates the
  // state directory before it writes its entry, so an existing directory means that a newer run
  // owns this entry name now. Restore the entry so the newer run stays guarded.
  if (await stateDirPresent(paths.stateDir, statPath)) {
    try {
      await writeSessionEntry(entryFile, paths.stateFile);
    } catch (err) {
      logWarn(
        `session entry not restored for a newer run (${err?.code ?? "unknown error"}): ${entryFile}`,
      );
    }
    return;
  }
  try {
    await removeDir(sessionDir);
  } catch (err) {
    // A concurrent init can add an entry before this call removes the directory.
    if (err?.code !== "ENOENT" && err?.code !== "ENOTEMPTY" && err?.code !== "EEXIST") {
      logWarn(
        `session directory kept: it was not removed (${err?.code ?? "unknown error"}): ${sessionDir}`,
      );
    }
  }
}

// True when the path exists or cannot be read. Only a proven absence lets the entry cleanup remove
// the session directory: an unreadable path may hide a newer run.
async function stateDirPresent(stateDir, statPath) {
  try {
    await statPath(stateDir, { bigint: true });
    return true;
  } catch (err) {
    return err?.code !== "ENOENT";
  }
}

// A --cwd whose state directory is gone can still leave a tombstone when an earlier delete failed.
// The next call on the same key removes it.
async function removeAtAbsentKey(paths, { listDir, removePath, statPath }) {
  const leftovers = await removeLeftovers(paths, { listDir, removePath, statPath });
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

// Deletes the tombstones of this key directly below the runs root. Only a real directory with the
// exact generated name format is a tombstone. A sibling claim lock named <name>.claim makes one
// contender delete each leftover, and a tombstone that is already gone is not reported. A failure
// names the remaining leftover. A stale sibling claim whose tombstone is gone is removed
// best-effort and is not reported.
async function removeLeftovers(paths, { listDir, removePath, statPath }) {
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
    const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : null;
    if (suffix === null) {
      continue;
    }
    if (suffix.endsWith(CLAIM_SUFFIX)) {
      const tombstoneSuffix = suffix.slice(0, -CLAIM_SUFFIX.length);
      if (TOMBSTONE_SUFFIX.test(tombstoneSuffix)) {
        await removeOrphanClaim(paths, name.slice(0, -CLAIM_SUFFIX.length), {
          statPath,
          removePath,
        });
      }
      continue;
    }
    if (!TOMBSTONE_SUFFIX.test(suffix)) {
      continue;
    }
    const source = join(paths.root, name);
    let entry;
    try {
      entry = await statPath(source, { bigint: true });
    } catch (err) {
      if (err?.code === "ENOENT") {
        continue;
      }
      return {
        ok: false,
        reason: `the leftover ${name} could not be read (${err?.code ?? "unknown error"}); a retry removes it`,
        removed,
      };
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    let claim;
    try {
      claim = await tryStateLock(join(paths.root, `${name}.claim`), {
        label: "State",
        noun: "state",
        createParent: false,
      });
    } catch (err) {
      if (err?.code === "ENOENT") {
        continue;
      }
      return {
        ok: false,
        reason: `the leftover ${name} was not claimed (${err?.code ?? "unknown error"}); a retry removes it`,
        removed,
      };
    }
    // A live claim belongs to another retry that is deleting this tombstone.
    if (claim === null) {
      continue;
    }
    try {
      // The previous claim holder can have deleted the tombstone between the first read and this
      // claim. Only a tombstone that is still here counts as deleted by this call.
      let current;
      try {
        current = await statPath(source, { bigint: true });
      } catch (err) {
        if (err?.code === "ENOENT") {
          continue;
        }
        return {
          ok: false,
          reason: `the leftover ${name} could not be read (${err?.code ?? "unknown error"}); a retry removes it`,
          removed,
        };
      }
      if (current.isSymbolicLink() || !current.isDirectory()) {
        continue;
      }
      await removePath(source, { recursive: true, force: true });
      removed.push(name);
    } catch (err) {
      return {
        ok: false,
        reason: `the leftover ${name} was not removed (${err?.code ?? "unknown error"}); a retry removes it`,
        removed,
      };
    } finally {
      await claim().catch(() => {});
    }
  }
  return { ok: true, removed };
}

// Removes a stale claim whose tombstone is gone, so a crash between the tombstone delete and the
// claim release leaves nothing behind. Only a regular file of the exact claim name is a claim: a
// live owner keeps it, and a tombstone that exists in any form is left to the tombstone pass.
// Best-effort: a failure before a claim is acquired keeps it for a later call, a failure after
// acquisition releases this call's claim, and neither fails the sweep.
async function removeOrphanClaim(paths, tombstoneName, { statPath, removePath }) {
  const source = join(paths.root, `${tombstoneName}${CLAIM_SUFFIX}`);
  const claimName = basename(source);
  const tombstone = join(paths.root, tombstoneName);
  let entry;
  try {
    entry = await statPath(source, { bigint: true });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      logWarn(
        `the orphan claim ${claimName} could not be read (${err?.code ?? "unknown error"}); a retry removes it`,
      );
    }
    return;
  }
  if (!entry.isFile()) {
    return;
  }
  if (await tombstoneExists(tombstone, statPath, claimName)) {
    return;
  }
  let release;
  try {
    release = await tryStateLock(source, {
      label: "State",
      noun: "state",
      createParent: false,
    });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      logWarn(
        `the orphan claim ${claimName} was not claimed (${err?.code ?? "unknown error"}); a retry removes it`,
      );
    }
    return;
  }
  // A live claim belongs to another retry that owns this key.
  if (release === null) {
    return;
  }
  // One warning per call, decided after the release: a failed release leaves the claim, and a
  // successful release removes the claim that this acquisition created in place of the orphan.
  let tombstonePresent = false;
  let lookupError;
  let releaseError;
  try {
    // The previous claim holder can have created the tombstone after the first read.
    const lookup = await tombstoneLookup(tombstone, statPath);
    tombstonePresent = lookup.exists;
    lookupError = lookup.error;
  } finally {
    // The injected remove is the same unlink that the returned release performs.
    try {
      await removePath(source, { force: true });
    } catch (err) {
      releaseError = err?.code ?? "unknown error";
    }
  }
  if (releaseError !== undefined) {
    logWarn(
      `the orphan claim ${claimName} stays for a later call (the release failed: ${releaseError}${lookupError === undefined ? "" : `; the tombstone could not be checked: ${lookupError}`})`,
    );
  } else if (!tombstonePresent && lookupError !== undefined) {
    logWarn(
      `the orphan claim ${claimName} was released: the tombstone could not be checked (${lookupError})`,
    );
  }
}

// Reads the tombstone path without following a link. `exists` is true in any form and `error`
// names a non-ENOENT failure code, so only an absent `error` proves the tombstone gone.
async function tombstoneLookup(path, statPath) {
  try {
    await statPath(path, { bigint: true });
    return { exists: true };
  } catch (err) {
    return err?.code === "ENOENT"
      ? { exists: false }
      : { exists: false, error: err?.code ?? "unknown error" };
  }
}

// True when the tombstone path exists in any form, and when it cannot be read: only a proven
// absence lets the orphan claim sweep act. A non-ENOENT lookup error keeps the claim and warns.
async function tombstoneExists(path, statPath, claimName) {
  const lookup = await tombstoneLookup(path, statPath);
  if (lookup.exists) {
    return true;
  }
  if (lookup.error !== undefined) {
    logWarn(
      `the orphan claim ${claimName} stays for a later call (the tombstone could not be read: ${lookup.error})`,
    );
    return true;
  }
  return false;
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
  // Resolve the parent, not the state directory: the directory can be gone by now, and its own
  // fallback would keep the lexical spelling of the runs root (the 8.3 short name on Windows, or
  // /var on macOS) while the root resolves to the long or /private/var spelling.
  const root = await canonicalPath(paths.root);
  const parent = await canonicalPath(dirname(paths.stateDir));
  if (!samePath(parent, root)) {
    return { kind: "kept", reason: "the state directory is not a direct child of the runs root" };
  }
  return { kind: "directory", identity: fileIdentity(entry) };
}
