// Exclusive state lock and the owner liveness checks behind it (ADR 0020). One lock file
// guards one read-modify-write of a state file or a manifest.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { linkExclusive, removeTemp } from "./atomic-write.mjs";
import { sha256 } from "./hash.mjs";
import { tryParseJson } from "./json.mjs";
import { logWarn } from "./log.mjs";
import { ownRecordedStartTime, ownerAlive, pidAlive } from "./process-identity.mjs";

// An unparseable lock or claim with no live marker (see `hasLiveWriter`) is
// stale only once it is older than this. A writer of an older version that runs
// the exclusive-create fallback leaves no marker, and its file cannot be told from
// a dead one by anything but age. A file with a live marker never expires.
const STALE_LOCK_GRACE_MS = 60_000;

/**
 * Exclusive access around one state-file operation. Creates `state.lock` (an
 * atomic hard link where supported, otherwise an exclusive create), treats an
 * existing lock with a live owner (`ownerAlive`) as busy and a dead one as stale
 * (removed with a warning, then retried once). The removal runs under a claim
 * file `<lock>.reap.<digest>` keyed by the stale content (a fixed-length name at
 * every depth), so at most one contender removes it. It deletes the lock only if the lock still holds the content read
 * as stale. Each acquisition writes a unique nonce, so a lock that a new owner
 * created in between never matches and survives, and the retry reports it as
 * busy. This guarantee holds only when every contender runs this version or
 * later: a contender on an older version removes a stale lock with a bare rm and
 * keeps the original race with any other contender. A lock written without a
 * nonce by an older version is matched by content alone, so an older-version
 * owner with the same pid and start time in the same millisecond is taken for
 * it. A contender that finds a live claim exits as busy. A claim
 * left by a crashed process is removed the same way, under a claim keyed by its
 * own content, and each successful acquisition also removes the orphaned claims
 * beside the lock (see `ownerless`). Returns the result of `fn`. `label`
 * names the guarded resource in a refusal, so an installer refusal can say what
 * is locked instead of the generic default; `noun` is the same resource as a
 * lowercase phrase for the stale-removal warning.
 */
export async function withStateLock(
  lockFile,
  fn,
  { label = "State", noun = "state", createParent = true } = {},
) {
  if (createParent) {
    await mkdir(dirname(lockFile), { recursive: true });
  } else {
    await requireLockParent(lockFile);
  }
  await acquireLock(lockFile, { label, noun });
  try {
    return await fn();
  } finally {
    await rm(lockFile, { force: true });
  }
}

// An opt-in caller needs a missing parent to fail the acquisition without creating it, so a racing
// removal cannot be undone by the lock helper.
async function requireLockParent(lockFile) {
  let parent;
  try {
    parent = await stat(dirname(lockFile));
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw Object.assign(new Error("The lock parent directory is missing."), {
        code: "ENOENT",
        lockParentMissing: true,
      });
    }
    throw err;
  }
  if (!parent.isDirectory()) {
    throw Object.assign(new Error("The lock parent is not a directory."), {
      code: "ENOTDIR",
      lockParentMissing: true,
    });
  }
}

/**
 * Takes the lock at `lockFile` like `withStateLock`, but returns null instead of
 * throwing when a live or unidentified owner holds it. Returns the function that
 * removes the lock, with the nonce that this acquisition wrote in the lock as its `nonce`
 * property. Any other failure, for example an unwritable directory, throws.
 * With `createParent: false` it never creates the parent directory; a missing one throws ENOENT
 * (with `lockParentMissing: true`), so the caller can tell that the locked resource is gone. Every
 * other caller keeps the default. `onStaleRemoving` receives the stale owner's
 * `{ pid, startTime, nonce }`, with nulls for an owner that cannot be parsed, before the removal
 * attempt; a throw from it is ignored so the acquisition stands. A `command` is written into the
 * owner record of this lock (ADR 0347), and never into a stale-removal claim.
 */
export async function tryStateLock(
  lockFile,
  { label = "State", noun = "state", createParent = true, onStaleRemoving, command } = {},
) {
  if (createParent) {
    await mkdir(dirname(lockFile), { recursive: true });
  } else {
    await requireLockParent(lockFile);
  }
  let nonce;
  try {
    nonce = await acquireLock(lockFile, { label, noun, onStaleRemoving, command });
  } catch (err) {
    if (err?.lockBusy) {
      return null;
    }
    throw err;
  }
  return Object.assign(() => rm(lockFile, { force: true }), { nonce });
}

/**
 * True when `lockFile` would refuse an acquisition: it cannot be read, its parsed owner is
 * alive, or it is unparseable and a writer can still own it (see `ownerless`). False only for
 * a missing file and for a stale one (a dead owner, or an unparseable file that `ownerless`
 * finds stale). Reads only; it never removes a stale lock. `cache` reuses a start-time probe
 * across the passes of one wait.
 */
export async function lockHeld(lockFile, cache) {
  return (await readLockHolder(lockFile, cache)).held;
}

/**
 * `lockHeld` with the owner record of the same read: `{ held, owner }`, where `owner` is null for
 * a record that cannot be read or parsed.
 */
export async function readLockHolder(lockFile, cache, alive = ownerAlive) {
  let text;
  try {
    text = await readFile(lockFile, "utf8");
  } catch (err) {
    return { held: err?.code !== "ENOENT", owner: null };
  }
  const owner = parseLockOwner(text);
  const held = owner ? await alive(owner, cache) : !(await ownerless(lockFile));
  return { held, owner };
}

/** The parsed owner record of `lockFile`, or null when it is missing or unparseable. */
export async function readLockOwner(lockFile) {
  return parseLockOwner(await readLockText(lockFile));
}

// A refusal because another owner holds the lock, as opposed to a filesystem failure.
function busyError(message) {
  return Object.assign(new Error(message), { lockBusy: true });
}

// Suffix for lock temp files (the writer marker of `hasLiveWriter`). The token is
// unique to this process and the counter to this call, so no two writers share a
// marker path: same-process contenders differ by counter, and a later process
// that reuses a pid differs by token, so a cleanup never removes a marker that it
// did not create.
const LOCK_TEMP_TOKEN = randomUUID().replaceAll("-", "");
let lockTempCounter = 0;

// Nesting bound for dead stale-removal claims; a deeper chain fails closed.
const MAX_CLAIM_DEPTH = 3;

// Matches the `<pid>.<token>.<counter>.tmp` suffix of a lock temp file name, with
// the `reap.<digest>.` part of a claim's name before it. Group 1 is the pid and
// group 2 the token. The token is absent from the `<pid>.<counter>.tmp` name that
// an older version writes; that name counts as a marker for liveness only.
const LOCK_TEMP_SUFFIX = /^(?:reap\.[0-9a-f]{64}\.)?(\d+)\.(?:([0-9a-f]{32})\.)?\d+\.tmp$/;

// Resolves the nonce written in the lock that this call took.
async function acquireLock(
  lockFile,
  {
    retry = true,
    label = "State",
    noun = "state",
    depth = 0,
    rootLockFile = lockFile,
    onStaleRemoving,
    command,
  } = {},
) {
  const nonce = await createLock(lockFile, command);
  if (nonce !== null) {
    await pruneLockDirectory(lockFile, label, depth);
    return nonce;
  }

  const lockText = await readLockText(lockFile);
  const owner = parseLockOwner(lockText);
  if (owner && (await ownerAlive(owner))) {
    throw busyError(
      `${label} is locked by a live process (pid ${owner.pid}, started ${owner.startedAt ?? "unknown"}).`,
    );
  }

  if (!owner && (lockText === null || !(await ownerless(lockFile)))) {
    // Fail closed when the owner cannot be identified: the file is missing
    // (a removal race) or cannot be read, or the exclusive-create fallback has
    // created it and its writer has not written the content yet (a live marker,
    // or a file younger than the grace window for a writer without a marker).
    throw busyError(`${label} is locked (the lock file is not readable yet; retry shortly).`);
  }

  if (!retry) {
    throw busyError(`${label} lock could not be acquired after stale removal.`);
  }

  if (depth >= MAX_CLAIM_DEPTH) {
    throw busyError(
      `${label} is locked (stale-removal claims from crashed processes are nested too deep).`,
    );
  }

  const staleOwner = owner
    ? { pid: owner.pid, startTime: owner.startTime ?? null, nonce: owner.nonce ?? null }
    : { pid: null, startTime: null, nonce: null };
  // The waiter that wins the removal claim writes the warn line and the event. Both follow the
  // content confirm and precede the unlink, so a loser writes neither. No acquired line precedes
  // the event, and the line states a removal attempt because the unlink can still fail.
  // `finally` keeps the event after a failed log write, and `removeStaleFile` swallows the throw.
  // A stalled stderr write holds the removal claim, delays this acquisition, and makes other
  // contenders exit busy until the write ends. A failed write never fails the acquisition.
  await removeStaleFile(lockFile, lockText, {
    label,
    depth,
    rootLockFile,
    beforeUnlink: async () => {
      try {
        logWarn(`removing stale ${noun} lock (dead pid ${owner?.pid ?? "unknown"})`);
      } finally {
        await onStaleRemoving?.(staleOwner);
      }
    },
  });
  return acquireLock(lockFile, {
    retry: false,
    label,
    noun,
    depth,
    rootLockFile,
    onStaleRemoving,
    command,
  });
}

// Path of the claim that guards the removal of the file that holds `staleText`.
// The name is `<root lock name>.reap.<digest>` beside the lock, so it has the same
// length at every nesting depth, which keeps a recovery chain within the Windows
// path limit. The digest is the full SHA-256 of the guarded file's name and its
// JSON-encoded content: distinct inputs get distinct names up to SHA-256
// collision resistance, not by a strict injective mapping, and a claim for a
// claim differs from a first-level claim because the guarded name differs. The
// JSON encoding keeps an empty text and the literal text "null" apart.
function claimFileFor(rootLockFile, file, staleText) {
  const id = sha256(JSON.stringify([basename(file), staleText]));
  return `${rootLockFile}.reap.${id}`;
}

// A claim guards the removal of one stale file, and a dead claim is itself
// removed under a claim keyed by its own content. Each level's claim is created
// with the exclusive link, so exactly one contender wins it, and it is removed
// only by its winner. While a winner holds it, the stale file cannot change. Its
// owner is dead, nobody else removes it, and nobody creates a file at a path
// that exists. Every acquisition writes unique content (a nonce). A file that
// reads as the stale content under the claim is the file that was read as stale.
// Removing it cannot delete a new owner's file. Nothing is renamed, and no
// path is bare-removed unclaimed. A loser finds a live claim and exits as busy.
// A file that reads differently or cannot be read is kept, and the caller's retry
// reports it as busy. A dead claim is removed through this same claimed removal,
// by a contender that meets its stale file or by `pruneOrphanClaims`.
// Owner liveness: `ownerAlive`. Older-version contenders: `withStateLock`.
// known-limit: a writer of an older version that runs the exclusive-create
// fallback leaves no marker, so its unwritten file is kept only while it is
// younger than STALE_LOCK_GRACE_MS. A marker-less writer that stalls past the
// window loses the file; upgrading every agent-loop process removes the case.
async function removeStaleFile(
  file,
  staleText,
  { label, depth, rootLockFile, beforeUnlink, onRemoved },
) {
  const claimFile = claimFileFor(rootLockFile, file, staleText);
  await acquireLock(claimFile, {
    label,
    noun: "stale-removal claim",
    depth: depth + 1,
    rootLockFile,
  });
  let removed = false;
  try {
    if (await stillStale(file, staleText)) {
      try {
        await beforeUnlink?.();
      } catch {
        // A throw from the callback never fails the removal, but a stalled callback delays it.
      }
      await rm(file, { force: true });
      removed = true;
      try {
        onRemoved?.();
      } catch {
        // The outcome callback never changes the removal or its cleanup.
      }
    }
  } finally {
    await rm(claimFile, { force: true });
  }
  return removed;
}

/**
 * Releases a lock only when it still holds `nonce`. Uses the guarded stale-file removal so a new
 * owner that acquired the path in between is never removed. `beforeRemove` runs after the nonce
 * check confirms this acquisition's owner record and before the removal attempt, so a caller
 * writes an ordered trace line there. Returns false when the path no longer holds this
 * acquisition's owner record, and true otherwise, including when the guarded re-read does not
 * confirm the removal; that is the base-commit result on that path. The optional `onOutcome`
 * callback receives one `{ status }` result without changing any return value or error:
 * `removed` after the lock file was removed, before claim cleanup; `remove-error` when the
 * removal threw; `owner-unreadable` when the owner record could not be read; `refused` when it
 * holds another nonce; and `kept` when the guarded re-read did not confirm the removal.
 */
export async function releaseOwnedLock(
  lockFile,
  nonce,
  { label = "State", beforeRemove, onOutcome } = {},
) {
  const report = (outcome) => {
    try {
      onOutcome?.(outcome);
    } catch {
      // A trace callback never changes the result or the error.
    }
  };
  const text = await readLockText(lockFile);
  const owner = parseLockOwner(text);
  if (owner === null) {
    report({ status: "owner-unreadable" });
    return false;
  }
  if (owner.nonce !== nonce) {
    report({ status: "refused" });
    return false;
  }
  try {
    await beforeRemove?.();
  } catch {
    // A trace callback never changes the result or the error.
  }
  let reportedRemoved = false;
  try {
    const removed = await removeStaleFile(lockFile, text, {
      label,
      depth: 0,
      rootLockFile: lockFile,
      onRemoved: () => {
        reportedRemoved = true;
        report({ status: "removed" });
      },
    });
    if (!removed) report({ status: "kept" });
  } catch (err) {
    if (!reportedRemoved) report({ status: "remove-error" });
    throw err;
  }
  return true;
}
// True when the file still holds the content read as stale. A parsed owner's
// content is unique (nonce), so equal content is the same file. An unparseable
// file has no unique content, so it is stale only while the same file (same
// identity before and after the reads) has no owner.
async function stillStale(file, staleText) {
  if (parseLockOwner(staleText) !== null) {
    return (await readLockText(file)) === staleText;
  }
  const before = await fileStamp(file);
  if (before === null || !(await ownerless(file, before))) {
    return false;
  }
  return (
    (await readLockText(file)) === staleText &&
    (await fileStamp(file))?.identity === before.identity
  );
}

// Identity and age of a file, or null when it is missing. The identity tells a
// file apart from a later file at the same path, which the equal text of an
// unparseable file cannot.
async function fileStamp(file) {
  try {
    const stats = await stat(file, { bigint: true });
    return {
      identity: `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
      ageMs: Date.now() - Number(stats.mtimeMs),
    };
  } catch {
    return null;
  }
}

// True when no writer can still own the unparseable `file`: no live marker, and
// the file is older than the grace window (the writer of an older version leaves
// no marker). `stamp` is a stamp already taken for the same read.
async function ownerless(file, stamp) {
  const current = stamp ?? (await fileStamp(file));
  return current !== null && current.ageMs >= STALE_LOCK_GRACE_MS && !(await hasLiveWriter(file));
}

// True when a running process may still be writing `file`. Before the content of
// a lock or claim exists (the exclusive-create fallback), the creator's temp
// file `<file>.<pid>.<token>.<n>.tmp` is the only trace of its owner: createLock
// writes it before it creates `file` and removes it after the content is written.
// A temp with a live pid therefore marks a file that must not be taken over, at
// any age. Pid reuse can only report a live writer, never a dead one for a live
// process, and the token keeps a reused pid's marker on its own path.
async function hasLiveWriter(file) {
  const prefix = `${basename(file)}.`;
  let entries;
  try {
    entries = await readdir(dirname(file));
  } catch {
    return true;
  }
  return entries.some((entry) => {
    const match = entry.startsWith(prefix) && LOCK_TEMP_SUFFIX.exec(entry.slice(prefix.length));
    return match && pidAlive(Number(match[1]));
  });
}

/**
 * Removes the temp files that a dead writer left beside `lockFile`, and at depth 0 the orphaned
 * stale-removal claims. An acquisition calls it for the lock that it took. `remove-state` calls it
 * for a claim name that no later acquisition is sure to visit. The caller need not hold the lock.
 * It never removes the file of a live writer, so it cannot break a racing acquisition. A failed
 * directory listing leaves every file.
 */
export async function pruneLockDirectory(lockFile, label = "State", depth = 0) {
  let entries;
  try {
    entries = await readdir(dirname(lockFile));
  } catch {
    return;
  }
  await pruneStaleLockTemps(lockFile, entries);
  if (depth === 0) {
    await pruneOrphanClaims(lockFile, label, entries);
  }
}

// Matches the name of a claim file beside the lock.
const CLAIM_SUFFIX = /^\.reap\.[0-9a-f]{64}$/;

// Removes the orphaned claims beside `lockFile`. A claim is orphaned when its parsed pid is dead,
// or when it is unparseable and no running writer can own it. Each removal is the claimed removal of
// a takeover, so one process acts on each claim, with or without the lock. A claim that is live,
// busy, or unreadable is kept. A failure leaves the claim for a later scan and never fails the
// caller.
async function pruneOrphanClaims(lockFile, label, entries) {
  try {
    const dir = dirname(lockFile);
    const prefix = basename(lockFile);
    for (const entry of entries) {
      if (!entry.startsWith(prefix) || !CLAIM_SUFFIX.test(entry.slice(prefix.length))) {
        continue;
      }
      const claimFile = join(dir, entry);
      try {
        const text = await readLockText(claimFile);
        const owner = parseLockOwner(text);
        const orphaned = owner
          ? !(await ownerAlive(owner))
          : text !== null && (await ownerless(claimFile));
        if (orphaned) {
          await removeStaleFile(claimFile, text, {
            label,
            depth: 0,
            rootLockFile: lockFile,
            beforeUnlink: () => {
              logWarn(
                `removing orphaned stale-removal claim (dead pid ${owner?.pid ?? "unknown"})`,
              );
            },
          });
        }
      } catch {
        // A busy guard or a failed removal leaves this claim for a later scan.
      }
    }
  } catch {
    // Cleanup is best-effort and never fails the caller. A failed scan leaves only claim files.
  }
}

// Create the lock and its owner content. The owner JSON goes to a private temp
// file that is hard linked to the lock path; the link is atomic, so EEXIST
// means a contender won and the owner is readable the instant the lock exists. On a filesystem with no hard links, an exclusive create
// and write keeps the lock usable at the cost of that window. Returns the nonce of
// the content written, or null only when another owner already holds the lock.
async function createLock(lockFile, command) {
  // The nonce makes every acquisition's content unique, so a re-read that matches
  // the stale content can only be the same file, never a later owner. A
  // lock written without one by an older version parses the same way.
  const nonce = randomUUID();
  const owner = JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
    startTime: await ownRecordedStartTime(),
    nonce,
    command,
  });
  const tempFile = `${lockFile}.${process.pid}.${LOCK_TEMP_TOKEN}.${lockTempCounter++}.tmp`;
  // The write is inside the guard because it creates the temp file: a write cut
  // short leaves a partial temp behind, and the prune never removes a temp owned
  // by the running process, so nothing else would clean it.
  try {
    await writeFile(tempFile, owner, "utf8");
    const created = await linkExclusive(tempFile, lockFile, owner);
    await removeTemp(tempFile);
    return created ? nonce : null;
  } catch (err) {
    // The body already failed, so a temp that will not delete is the lesser
    // problem: swallow the cleanup error and surface the one the caller must
    // act on.
    await removeTemp(tempFile);
    throw err;
  }
}

// Removes lock temp files whose creating pid is gone. Only a marker with a token
// is removed: its path belongs to one process, so once that process is dead no
// other process can write it. A marker without a token (the `<pid>.<n>.tmp` name
// of an older version) is shared by every process that reuses the pid, so a pid
// query cannot prove it orphaned and it is never removed here. A live contender's
// temp is never touched. Failures are ignored because cleanup is best-effort and
// must not fail the caller.
async function pruneStaleLockTemps(lockFile, entries) {
  try {
    const dir = dirname(lockFile);
    const prefix = `${basename(lockFile)}.`;
    for (const entry of entries) {
      if (!entry.startsWith(prefix)) {
        continue;
      }
      const match = LOCK_TEMP_SUFFIX.exec(entry.slice(prefix.length));
      if (match === null || match[2] === undefined) {
        continue;
      }
      const pid = Number(match[1]);
      if (pid === process.pid || pidAlive(pid)) {
        continue;
      }
      await rm(join(dir, entry), { force: true });
    }
  } catch {
    // Cleanup is best-effort and never fails the caller. A failure here leaves only temp files.
  }
}

// Raw lock content, or null when the lock cannot be read.
async function readLockText(lockFile) {
  try {
    return await readFile(lockFile, "utf8");
  } catch {
    return null;
  }
}

function parseLockOwner(text) {
  const value = tryParseJson(text);
  if (value === null || typeof value !== "object" || !Number.isInteger(value.pid)) {
    return null;
  }
  return value;
}
