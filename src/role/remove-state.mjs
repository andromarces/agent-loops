// `agent-loop role remove-state`: removes the state directory of a terminal run.
//
// The directory is derived by `statePaths`, so it is keyed by the lexical `--cwd` spelling that
// init hashed, and the work tree need not exist. A removed work tree keeps its key because
// `cwdHash` reads no path. A Windows 8.3 spelling (`RUNNER~1`) and a macOS `/var` path are keys
// distinct from their long and `/private/var` spellings, so the caller passes the init spelling.
// known-limit: a caller that names another spelling of the same work tree finds no state directory.
import { randomBytes } from "node:crypto";
import { lstat, readFile, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "../lib/atomic-write.mjs";
import { canonicalPath, fileIdentity, samePath } from "../lib/canonical-path.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { releaseTurnDirs } from "../lib/kept-turn-dirs.mjs";
import { refuseHeldIds } from "../lib/command-line.mjs";
import { logInfo, logWarn } from "../lib/log.mjs";
import { ProcessReadError } from "../lib/process-ancestry.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import {
  TERMINAL_LIFECYCLES,
  readClaudeSessions,
  readState,
  sessionEntryLockFile,
  statePaths,
  withSessionEntryLock,
} from "../lib/runstate.mjs";
import { pruneLockDirectory, tryStateLock } from "../lib/state-lock.mjs";

const KEPT_EXIT = 1;
// A temporary sibling of a state directory that is being removed. The leading dot and the name
// keep every scanner and every `statePaths` derivation from taking it for a run state directory.
const TOMBSTONE_PREFIX = ".removing-";
// The exact suffix that the rename generates: 8 random bytes as lowercase hex.
const TOMBSTONE_SUFFIX = /^[0-9a-f]{16}$/;
const TOMBSTONE_RANDOM_BYTES = 8;
// The suffix of the claim lock of one tombstone name.
const CLAIM_SUFFIX = ".claim";
// A name that extends a claim name. Group 1 is the suffix of that claim name.
const CLAIM_LEFTOVER = /^([0-9a-f]{16}\.claim)\./;
// An archived state file. The current `state.json` does not match.
const ARCHIVED_STATE_FILE = /^state\..+\.json$/;
// A marker inside a tombstone that records parent sessions whose directory removal can still be
// pending. A retry reads it and the state files.
const PENDING_ENTRY_MARKER = "session-entry-removed.json";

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

// `state` when `file` is a regular file, else null. Only such a file supplies turn directory records,
// because a link can name the state file of another run (ADR 0429).
const recordSource = async (file, state, statPath) =>
  (await statPath(file).then(
    (entry) => entry.isFile(),
    () => false,
  ))
    ? state
    : null;

const tombstoneExtras = (removed) => (removed.length === 0 ? {} : { tombstones: removed });

const tombstoneNameFor = (key) =>
  `${TOMBSTONE_PREFIX}${key}-${randomBytes(TOMBSTONE_RANDOM_BYTES).toString("hex")}`;

// Takes the claim of a tombstone, or returns null while the claim reads as held. The owner rules of
// ADR 0020 and its amendments decide when a claim is stale.
const claimTombstone = (root, name, tryClaim) =>
  tryClaim(join(root, `${name}${CLAIM_SUFFIX}`), {
    label: "State",
    noun: "state",
    createParent: false,
  });

/**
 * Removes the state directory of the run at `args.cwd` when its lifecycle is terminal.
 * `deps.paths` injects the state paths, and `deps.lstat`, `deps.readdir`, `deps.rename`,
 * `deps.remove`, `deps.readFile`, `deps.unlink`, `deps.rmdir`, `deps.tryLock`, and
 * `deps.sessionEntryWaitMs` inject filesystem or lock failures for a test.
 * `deps.tryClaim` injects a failure of the tombstone claim.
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
    readFile: readText = readFile,
    unlink: unlinkFile = unlink,
    rmdir: removeDir = rmdir,
    tryLock: acquireLock = tryStateLock,
    tryClaim = tryStateLock,
    sessionEntryWaitMs,
    readProcessCommands,
    signal,
  } = deps;

  // The path checks run before the lock, because the lock creates its file in the state directory
  // and would follow a link at that path.
  const inspected = await inspectStateDir(paths, statPath);
  if (inspected.kind === "missing") {
    return removeAtAbsentKey(paths, {
      listDir,
      removePath,
      statPath,
      readText,
      unlinkFile,
      removeDir,
      acquireLock,
      tryClaim,
      sessionEntryWaitMs,
    });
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
      return removeAtAbsentKey(paths, {
        listDir,
        removePath,
        statPath,
        readText,
        unlinkFile,
        removeDir,
        acquireLock,
        tryClaim,
        sessionEntryWaitMs,
      });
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
      readText,
      unlinkFile,
      removeDir,
      acquireLock,
      tryClaim,
      sessionEntryWaitMs,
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

// The caller holds the state lock.
async function removeLocked(
  paths,
  {
    listDir,
    statPath,
    renamePath,
    removePath,
    readText,
    unlinkFile,
    removeDir,
    acquireLock,
    tryClaim,
    sessionEntryWaitMs,
    readProcessCommands,
    signal,
    onLockConsumed,
  },
) {
  const leftovers = await removeLeftovers(paths, {
    listDir,
    removePath,
    statPath,
    readText,
    unlinkFile,
    removeDir,
    acquireLock,
    tryClaim,
    sessionEntryWaitMs,
  });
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
  // Claude sessions that an earlier hard kill can leave running on macOS. Unlike init, a removal
  // must fail closed when the process table cannot be read.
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
  // lock at the original path, and the delete below targets the tombstone.
  const tombstoneName = tombstoneNameFor(basename(paths.stateDir));
  const tombstone = join(paths.root, tombstoneName);
  let releaseClaim = null;
  try {
    // Claim before the rename, so a retry during this call finds the claim held.
    releaseClaim = await claimTombstone(paths.root, tombstoneName, tryClaim);
    if (releaseClaim === null) {
      throw Object.assign(new Error("The tombstone claim is held."), { code: "EEXIST" });
    }
    await renamePath(paths.stateDir, tombstone);
  } catch (err) {
    await releaseClaim?.().catch(() => {});
    const reason = `the state directory could not be moved aside (${err?.code ?? "unknown error"}); a retry removes it`;
    logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
    return keep(reason, lifecycle, tombstoneExtras(leftovers.removed));
  }
  onLockConsumed();
  try {
    // The entry cleanup runs after the state directory left its path and before the tombstone goes.
    // A failure leaves the tombstone for the retry path.
    const entry = await removeSessionEntries(paths, tombstone, state.parentSession, [], {
      listDir,
      statPath,
      readText,
      unlinkFile,
      removeDir,
      acquireLock,
      sessionEntryWaitMs,
    });
    if (!entry.ok) {
      const reason = `the state directory was moved aside and left at ${tombstoneName}: ${entry.reason}; a retry removes it`;
      logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
      return keep(reason, lifecycle, {
        ...tombstoneExtras(leftovers.removed),
        tombstone: tombstoneName,
      });
    }
    // The turn directory records leave with the state files.
    const current = await recordSource(join(tombstone, "state.json"), state, statPath);
    await releaseTurnDirs([current, ...entry.archived]);
    // `fs.rm` unlinks a symbolic link or a junction inside the directory as an entry and never
    // follows it.
    try {
      await removePath(tombstone, { recursive: true, force: true });
    } catch (err) {
      // The state lock moved into the tombstone with the directory, so this call tries to remove it
      // there.
      await removePath(join(tombstone, "state.lock"), { force: true }).catch(() => {});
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
  } finally {
    await releaseClaim().catch(() => {});
  }
}

// Runs the entry removal for each parent session that the moved directory records: the current run,
// the pending marker, and the readable archived state files. A failed session does not stop the
// others. The first failure is returned.
async function removeSessionEntries(paths, directory, currentParent, pending, deps) {
  let names;
  try {
    names = await deps.listDir(directory);
  } catch (err) {
    return {
      ok: false,
      reason: `the archived state files cannot be listed (${err?.code ?? "unknown error"})`,
    };
  }
  const parents = new Set([currentParent, ...pending]);
  const archived = [];
  for (const name of names.filter((name) => ARCHIVED_STATE_FILE.test(name))) {
    const file = join(directory, name);
    // A listed file that is gone or dangling reads as null, like one that cannot be parsed.
    const state = await readState(file).catch(() => null);
    if (state === null) {
      // The warning names the path only and never file content.
      logWarn(`archived state file skipped for entry cleanup: it is unreadable: ${file}`);
    }
    parents.add(state?.parentSession);
    archived.push(await recordSource(file, state, deps.statPath));
  }
  const options = {
    ...deps,
    pendingFile: join(directory, PENDING_ENTRY_MARKER),
    pendingSessions: new Set(pending),
  };
  let failure;
  for (const parentSession of parents) {
    const result = await removeSessionEntry(paths, parentSession, options);
    if (!result.ok) {
      failure ??= result;
    }
  }
  return failure ?? { ok: true, archived };
}

// Tries to remove the matching entry of one parent session, then the entry directory when it is
// empty. The session entry lock covers the deciding check, the unlink, and the directory removal.
// Init takes the same lock for its state write and entry publication (ADR 0241). A failure returns
// its reason.
// @returns {Promise<{ ok: true, removed: boolean } | { ok: false, reason: string }>}
async function removeSessionEntry(paths, parentSession, deps) {
  const { statPath, readText, pendingSessions } = deps;
  if (typeof parentSession !== "string" || parentSession === "") {
    return { ok: true, removed: false };
  }
  let lockFile;
  try {
    lockFile = sessionEntryLockFile(paths.root, parentSession);
  } catch {
    // Init refuses an invalid session id before it writes an entry, so this session has no entry.
    return { ok: true, removed: false };
  }
  const sessionDir = join(paths.root, "session-runs", parentSession);
  const entryFile = join(sessionDir, basename(paths.stateDir));

  // A missing entry is clean unless a previous call recorded a pending directory removal.
  const initial = await inspectSessionEntry(entryFile, {
    statPath,
    readText,
    stateFile: paths.stateFile,
  });
  if (initial.kind === "error") {
    return { ok: false, reason: initial.reason };
  }
  if (
    initial.kind !== "entry" &&
    !(pendingSessions.has(parentSession) && initial.kind === "missing")
  ) {
    return { ok: true, removed: false };
  }

  try {
    return await withSessionEntryLock(
      lockFile,
      () => removeSessionEntryLocked(paths, { parentSession, sessionDir, entryFile }, deps),
      { waitMs: deps.sessionEntryWaitMs, tryLock: deps.acquireLock },
    );
  } catch (err) {
    if (err?.sessionEntryLockBusy) {
      return { ok: false, reason: "the session entry lock is held by another process" };
    }
    return {
      ok: false,
      reason: `the session entry cleanup failed (${err?.code ?? err?.message ?? "unknown error"})`,
    };
  }
}

// Runs under the session entry lock.
async function removeSessionEntryLocked(
  paths,
  { parentSession, sessionDir, entryFile },
  { statPath, readText, unlinkFile, removeDir, pendingSessions, pendingFile },
) {
  const pending = pendingSessions.has(parentSession);
  const current = await inspectSessionEntry(entryFile, {
    statPath,
    readText,
    stateFile: paths.stateFile,
  });
  if (current.kind === "error") {
    return { ok: false, reason: current.reason };
  }
  if (current.kind === "missing") {
    // A recorded pending removal finishes the directory cleanup after the entry is gone.
    return pending ? removeSessionDir(sessionDir, removeDir) : { ok: true, removed: false };
  }
  if (current.kind === "foreign") {
    return { ok: true, removed: false };
  }

  // A newer run of the same parent publishes the same entry name. Init holds this lock across its
  // entry write and first state save (ADR 0241).
  let state;
  try {
    state = await readState(paths.stateFile);
  } catch (err) {
    if (err?.code) {
      return {
        ok: false,
        reason: `the newer run state cannot be read (${err.code})`,
      };
    }
    logWarn(`session entry kept: the state at its path is not valid JSON: ${paths.stateFile}`);
    return { ok: true, removed: false };
  }
  if (
    state !== null &&
    (await resolvesToEntry(paths, state.parentSession, current.identity, statPath))
  ) {
    return { ok: true, removed: false };
  }

  // Record the session before the unlink. A failed record keeps the entry.
  if (!pending) {
    pendingSessions.add(parentSession);
    try {
      await writeFileAtomic(
        pendingFile,
        `${JSON.stringify({ parentSessions: [...pendingSessions] })}\n`,
      );
    } catch (err) {
      return {
        ok: false,
        reason: `the pending removal marker was not recorded (${err?.code ?? "unknown error"})`,
      };
    }
  }

  try {
    await unlinkFile(entryFile);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return {
        ok: false,
        reason: `the session entry was not removed (${err?.code ?? "unknown error"})`,
      };
    }
  }
  return removeSessionDir(sessionDir, removeDir);
}

// True when the entry path of `parentSession` resolves to the file of `identity`. Two spellings of a
// session name can be one entry on a case-insensitive or Unicode-normalizing file system. A read
// failure other than absence throws, so the caller keeps the entry.
async function resolvesToEntry(paths, parentSession, identity, statPath) {
  try {
    sessionEntryLockFile(paths.root, parentSession);
  } catch {
    // No parent session, or an invalid one, owns no entry.
    return false;
  }
  const entryFile = join(paths.root, "session-runs", parentSession, basename(paths.stateDir));
  try {
    return fileIdentity(await statPath(entryFile, { bigint: true })) === identity;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

// Removes the entry directory only when it is empty. A leftover entry of another run keeps it.
async function removeSessionDir(sessionDir, removeDir) {
  try {
    await removeDir(sessionDir);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTEMPTY" && err?.code !== "EEXIST") {
      return {
        ok: false,
        reason: `the session directory was not removed (${err?.code ?? "unknown error"})`,
      };
    }
  }
  return { ok: true, removed: true };
}

// Reads one entry without following a link. Only a regular file that names this run's state file
// is this run's entry; a missing file is clean, and another target is left in place.
async function inspectSessionEntry(entryFile, { statPath, readText, stateFile }) {
  let entry;
  try {
    entry = await statPath(entryFile, { bigint: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { kind: "missing" };
    }
    return {
      kind: "error",
      reason: `the session entry cannot be read (${err?.code ?? "unknown error"})`,
    };
  }
  if (entry.isSymbolicLink() || !entry.isFile()) {
    logWarn(`session entry kept: it is not a regular file: ${entryFile}`);
    return { kind: "foreign" };
  }
  let content;
  try {
    content = await readText(entryFile, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { kind: "missing" };
    }
    return {
      kind: "error",
      reason: `the session entry cannot be read (${err?.code ?? "unknown error"})`,
    };
  }
  if (!(await sameStatePath(content.trim(), stateFile))) {
    logWarn(`session entry kept: it names another state file: ${entryFile}`);
    return { kind: "foreign" };
  }
  return { kind: "entry", identity: fileIdentity(entry) };
}

// True when the entry names this run's state file. A runs root reached through another spelling
// (/var and /private/var on macOS) canonicalizes to one directory, so the text need not match.
async function sameStatePath(left, right) {
  if (samePath(left, right)) {
    return true;
  }
  if (basename(left) !== "state.json" || basename(right) !== "state.json") {
    return false;
  }
  if (basename(dirname(left)) !== basename(dirname(right))) {
    return false;
  }
  const leftRoot = await canonicalPath(dirname(dirname(left)));
  const rightRoot = await canonicalPath(dirname(dirname(right)));
  return samePath(leftRoot, rightRoot);
}

// Reads the tombstone marker. A missing marker is clean, and a malformed or unreadable one is an
// error for the retry.
async function readPendingMarker(file, readText) {
  let text;
  try {
    text = await readText(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { present: false };
    }
    return { present: true, error: `cannot be read (${err?.code ?? "unknown error"})` };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { present: true, error: "is not valid JSON" };
  }
  const sessions = value?.parentSessions;
  if (Array.isArray(sessions) && sessions.every((session) => typeof session === "string")) {
    return { present: true, parentSessions: sessions };
  }
  // A marker of an earlier version names one session, which was the session of the current state.
  if (isJsonObject(value) && typeof value.parentSession === "string") {
    return { present: true, parentSessions: [value.parentSession], single: value.parentSession };
  }
  return { present: true, error: "does not name a parent session" };
}

// With no state directory, a call still sweeps the leftovers of this key.
async function removeAtAbsentKey(paths, deps) {
  const leftovers = await removeLeftovers(paths, deps);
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

// Tries to delete the tombstones of this key directly below the runs root, after their entry
// cleanup. Only a real directory with the exact generated name format is a tombstone. The sweep
// skips a tombstone whose claim <name>.claim reads as held, and does not list one that is already
// gone. It also tries to remove claim files, under the owner rules of ADR 0020 and its amendments.
async function removeLeftovers(paths, deps) {
  const { listDir, removePath, statPath } = deps;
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
    const leftover = CLAIM_LEFTOVER.exec(suffix);
    if (leftover) {
      // A claim name serves one tombstone, so no later acquisition is sure to visit it.
      await pruneLockDirectory(join(paths.root, `${prefix}${leftover[1]}`));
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
      claim = await claimTombstone(paths.root, name, deps.tryClaim);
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
      // The retry reads the pending marker and the state files. A failure keeps this tombstone.
      const marker = await readPendingMarker(join(source, PENDING_ENTRY_MARKER), deps.readText);
      if (marker.error) {
        return {
          ok: false,
          reason: `the leftover ${name} holds a pending marker that ${marker.error}; a retry removes it`,
          removed,
        };
      }
      let tombstoneState;
      try {
        tombstoneState = await readState(join(source, "state.json"));
      } catch (err) {
        return {
          ok: false,
          reason: `the leftover ${name} holds a state.json that cannot be read (${err?.code ?? "unknown error"}); a retry removes it`,
          removed,
        };
      }
      const stateParent =
        typeof tombstoneState?.parentSession === "string"
          ? tombstoneState.parentSession
          : undefined;
      if (
        marker.single !== undefined &&
        stateParent !== undefined &&
        marker.single !== stateParent
      ) {
        return {
          ok: false,
          reason: `the leftover ${name} names two parent sessions; a retry removes it`,
          removed,
        };
      }
      const pending = marker.parentSessions ?? [];
      // An invalid session in the current state or the marker keeps the tombstone. An archived one
      // names no entry and is passed over.
      for (const parentSession of [stateParent, ...pending]) {
        if (parentSession === undefined) {
          continue;
        }
        try {
          sessionEntryLockFile(paths.root, parentSession);
        } catch {
          return {
            ok: false,
            reason: `the leftover ${name} names an invalid parent session; a retry removes it`,
            removed,
          };
        }
      }
      const cleanup = await removeSessionEntries(paths, source, stateParent, pending, deps);
      if (!cleanup.ok) {
        return {
          ok: false,
          reason: `the leftover ${name} was not removed: ${cleanup.reason}; a retry removes it`,
          removed,
        };
      }
      // The turn directory records leave with the state files.
      const own = await recordSource(join(source, "state.json"), tombstoneState, statPath);
      await releaseTurnDirs([own, ...cleanup.archived]);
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

// Tries to remove a stale claim whose tombstone is gone. Only a regular file counts as a claim. The
// owner rules of ADR 0020 and its amendments decide when it is stale. The attempt does not start
// while the tombstone path exists or cannot be read. A failure does not fail the sweep.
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
  if (release === null) {
    return;
  }
  // At most one warning, decided after the release.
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

// Reads the tombstone path without following a link. `exists` is true in any form, and `error`
// names a non-ENOENT failure code. The tombstone is proven gone when both are unset.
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

// True when the tombstone path exists in any form or cannot be read. The orphan claim sweep then
// does not take the claim. A non-ENOENT lookup error also warns.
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
