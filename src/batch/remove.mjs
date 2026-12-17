// Removal of a finished batch store (adr/0205-remove-a-finished-batch-store.md). One foreground
// command deletes <runs root>/batches/<batch id>/ only, and only when the batch is completed or
// failed with every loop terminal. It never deletes or releases a claim, and a kept store is left
// untouched.
import { lstat, readdir, realpath, rename, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { samePath } from "../lib/canonical-path.mjs";
import { logError, logWarn } from "../lib/log.mjs";
import { lockHeld, releaseOwnedLock, tryStateLock } from "../lib/state-lock.mjs";
import { refuseRootInGitWorkTree, usage } from "./args.mjs";
import { supervisorLive } from "./controls.mjs";
import { readAnswer, readDecision } from "./decisions.mjs";
import { identityEqual, pathIdentity, removeDirectoryTree } from "./git.mjs";
import { progress } from "./loop-records.mjs";
import { batchPaths, readClaim, readLoop, readManifest } from "./store.mjs";

/** The loop statuses that never change again. `interrupted` and `needs-owner` are not terminal. */
const TERMINAL = new Set(["succeeded", "skipped", "failed", "stopped"]);

// One path segment, so a batch id can never name a parent directory or another path.
const BATCH_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// A direct child of `batches` that `listBatches` skips, and that no valid batch id can equal.
const TOMBSTONE_PREFIX = ".remove-";

/** Whether `value` is one batch id that is safe as a store directory name. */
export function isBatchId(value) {
  return typeof value === "string" && BATCH_ID.test(value);
}

// The state of one path that must be a real directory: missing, a link, another entry, or a
// directory.
async function directoryState(path) {
  let info;
  try {
    info = await lstat(path);
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false };
    return { exists: true, ok: false, reason: `could not be read: ${err?.message ?? err}` };
  }
  if (info.isSymbolicLink()) return { exists: true, ok: false, reason: "is a link or junction" };
  if (!info.isDirectory()) return { exists: true, ok: false, reason: "is not a real directory" };
  return { exists: true, ok: true };
}

async function realDirectory(path) {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

async function batchesDirectory(paths) {
  const state = await directoryState(paths.root);
  if (!state.exists) return { missing: true };
  if (!state.ok) return { reason: `the batches directory ${state.reason}` };
  const real = await realDirectory(paths.root);
  if (real === null) return { reason: "the batches directory real path could not be read" };
  return { real };
}

// A child of `batches` is a real directory whose real path sits directly inside the real path of
// `batches`. The real paths keep CI path forms such as a Windows 8.3 name or macOS /private/var.
async function childDirectory(batches, path, noun) {
  const state = await directoryState(path);
  if (!state.exists) return { missing: true };
  if (!state.ok) return { reason: `the ${noun} ${state.reason}` };
  const real = await realDirectory(path);
  if (real === null) return { reason: `the ${noun} real path could not be read` };
  if (!samePath(dirname(real), batches)) {
    return { reason: `the ${noun} is not directly inside the batches directory` };
  }
  return { exists: true, real };
}

function keepSummary({ id, status = null, reason, store, level = "warn" }) {
  const line = `batch ${id}: kept: ${reason}`;
  if (level === "error") logError(line);
  else logWarn(line);
  return {
    exitCode: 1,
    summary: { batchId: id, status, removed: false, reason, store },
  };
}

function keep(manifest, reason, store, level = "warn") {
  return keepSummary({
    id: manifest.id,
    status: manifest.status ?? null,
    reason,
    store,
    level,
  });
}

function removedSummary({ id, store }) {
  return {
    exitCode: 0,
    summary: { batchId: id, status: "removed", removed: true, reason: null, store },
  };
}

// A terminal loop whose decision is still unanswered is a pending decision. The loop record is the
// same source that `batch status` reads, so a decision file left behind by a cleared stop is
// history and does not keep the store.
async function loopBlocker(runsRoot, manifest) {
  if (!Array.isArray(manifest.issues)) return "the batch has no item list";
  for (const key of manifest.issues) {
    const loop = await readLoop(runsRoot, manifest.id, key);
    if (loop === null) return `the loop of item ${key} has no checkpoint`;
    if (!TERMINAL.has(loop.status)) return `item ${key} is ${loop.status ?? "not finished"}`;
    if (typeof loop.decision !== "string") continue;
    const read = await readDecision(runsRoot, manifest.id, loop.decision);
    if (read === null) return `the decision of item ${key} is missing`;
    if (!read.ok) return `the decision of item ${key} is unreadable`;
    const options = read.decision.options.map((option) => option.key);
    const answer = await readAnswer(runsRoot, manifest.id, loop.decision, options, loop.issue);
    if (answer === null) return `the decision of item ${key} is pending`;
    if (!answer.ok) return `the decision of item ${key} has an unreadable answer`;
  }
  return null;
}

async function claimBlocker(runsRoot, manifest) {
  if (typeof manifest.repoKey !== "string") return "the recorded repository key is missing";
  if (!Array.isArray(manifest.issues)) return "the batch has no item list";
  const stale = [];
  for (const key of manifest.issues) {
    const claim = await readClaim(runsRoot, manifest.repoKey, key);
    if (!claim.exists) continue;
    if (!claim.parsed) return `the claim of item ${key} is unreadable`;
    if (claim.record.batchId !== manifest.id) continue;
    if (claim.live) return `item ${key} holds a live claim`;
    stale.push(key);
  }
  for (const key of stale) {
    // Claim acquisition reclaims a dead claim only from the failed checkpoint of the batch that
    // names it. Deleting that checkpoint first would leave a claim the next batch cannot prove
    // stale, so a stale claim keeps the store for a failed loop checkpoint. A stopped loop's dead
    // claim is released only by the explicit stop release command, because removal deletes no
    // claim (ADR 0285).
    const loop = await readLoop(runsRoot, manifest.id, key);
    if (loop?.status === "failed") return `the stale claim of item ${key} names this batch`;
    if (loop?.status === "stopped") {
      return `item ${key} keeps a dead claim for a stopped loop; release it with: agent-loop batch stop --batch ${manifest.id} --item ${key} --release-claim`;
    }
  }
  return null;
}

async function workTreeRootBlocker(manifest) {
  const root = manifest.workTreeRoot;
  if (typeof root !== "string" || root === "") return "the recorded work-tree root is missing";
  try {
    await lstat(root);
    return "the batch work-tree root still exists";
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    return `the work-tree root could not be read: ${err?.message ?? err}`;
  }
}

async function removalBlocker({ runsRoot, manifest, paths }) {
  if (manifest.status !== "completed" && manifest.status !== "failed") {
    return `the batch is ${manifest.status ?? "not finished"}`;
  }
  return (
    (await loopBlocker(runsRoot, manifest)) ??
    (await claimBlocker(runsRoot, manifest)) ??
    ((await supervisorLive({ paths, batchId: manifest.id }))
      ? "a live supervisor holds the batch"
      : null) ??
    (await workTreeRootBlocker(manifest))
  );
}

async function releaseOwnedLocks(releases) {
  for (const entry of [...releases].reverse()) {
    try {
      await releaseOwnedLock(entry.file, entry.nonce, { label: entry.label });
    } catch (err) {
      logWarn(`batch removal: the ${entry.label} lock release failed: ${err?.message ?? err}`);
    }
  }
}

// The control gate is taken first, because a supervisor registers its lease under it, then the
// batch lock that guards each manifest and checkpoint update after the store exists, through
// updateManifest and updateLoop. New-store creation writes the initial manifest and the queued
// checkpoints in createBatchStore without it. The owner-checked release owns only the locks this
// command took. The root must already exist: this function never creates the store or tombstone
// directory.
async function acquireRemovalLocks(root, deps = {}) {
  const rootState = await directoryState(root);
  if (!rootState.exists) return { missing: true };
  if (!rootState.ok) return { kept: `the lock directory ${rootState.reason}` };
  const controlLock = join(root, "controls.lock");
  const batchLock = join(root, "batch.lock");
  const probe = deps.lockHeld ?? lockHeld;
  if (await probe(controlLock)) return { kept: "another command owns the batch" };
  if (await probe(batchLock)) return { kept: "another command owns the batch" };
  const acquire = deps.tryStateLock ?? tryStateLock;
  const movedRoot = deps.movedRoot ?? null;
  const releases = [];
  let ok = false;
  const take = async (file, label, noun) => {
    const release = await acquire(file, { label, noun, createParent: false });
    if (release === null) return false;
    releases.push({ file, nonce: release.nonce, label });
    return true;
  };
  try {
    if (!(await take(controlLock, "Batch control", "batch control"))) {
      return { kept: "another command owns the batch" };
    }
    if (!(await take(batchLock, "Batch", "batch"))) {
      return { kept: "another command owns the batch" };
    }
    ok = true;
    return {
      release: () => releaseOwnedLocks(releases),
      retarget: (nextRoot) => {
        for (const entry of releases) entry.file = join(nextRoot, basename(entry.file));
      },
    };
  } catch (err) {
    // A store renamed during either acquisition moves the already-taken lock into the tombstone.
    if (movedRoot !== null && (err?.code === "ENOENT" || err?.lockParentMissing)) {
      for (const entry of releases) entry.file = join(movedRoot, basename(entry.file));
    }
    throw err;
  } finally {
    if (!ok) await releaseOwnedLocks(releases);
  }
}

async function deleteTombstone({ id, tombstone, store, deps = {}, status = null }) {
  const removeTree = deps.removeDirectoryTree ?? removeDirectoryTree;
  let info;
  try {
    info = await lstat(tombstone);
  } catch (err) {
    if (err?.code === "ENOENT") return removedSummary({ id, store });
    return keepSummary({
      id,
      status,
      reason: `the removal tombstone could not be read: ${err?.message ?? err}`,
      store,
    });
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return keepSummary({
      id,
      status,
      reason: "the removal tombstone is a link or not a real directory",
      store,
    });
  }
  try {
    const identity = await pathIdentity(tombstone);
    if (identity === null) return removedSummary({ id, store });
    const removal = await removeTree(tombstone, identity);
    if (!removal.removed) {
      return keepSummary({
        id,
        status,
        reason: removal.reason ?? "the removal tombstone delete failed",
        store,
      });
    }
  } catch (err) {
    return keepSummary({
      id,
      status,
      reason: `the removal tombstone delete failed: ${err?.message ?? err}`,
      store,
      level: "error",
    });
  }
  progress(`batch ${id}: removed the store`);
  return removedSummary({ id, store });
}

async function finishTombstone({ paths, id, tombstone, deps }) {
  const store = paths.batchDir(id);
  progress(`batch ${id}: finishing a removal tombstone`);
  const firstIdentity = await pathIdentity(tombstone);
  if (firstIdentity === null) return removedSummary({ id, store });
  let locked;
  try {
    locked = await acquireRemovalLocks(tombstone, deps);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.lockParentMissing) return removedSummary({ id, store });
    return keepSummary({
      id,
      reason: `the batch lock could not be taken: ${err?.message ?? err}`,
      store,
      level: "error",
    });
  }
  if (locked.missing) return removedSummary({ id, store });
  if (locked.kept !== undefined) return keepSummary({ id, reason: locked.kept, store });
  try {
    const batches = await batchesDirectory(paths);
    if (batches.missing) return removedSummary({ id, store });
    if (batches.reason !== undefined) return keepSummary({ id, reason: batches.reason, store });
    const current = await childDirectory(batches.real, tombstone, "removal tombstone");
    if (!current.exists) return removedSummary({ id, store });
    if (current.reason !== undefined) return keepSummary({ id, reason: current.reason, store });
    const currentIdentity = await pathIdentity(tombstone);
    if (currentIdentity === null) return removedSummary({ id, store });
    if (!identityEqual(currentIdentity, firstIdentity)) {
      return keepSummary({ id, reason: "the removal tombstone identity changed", store });
    }
    // known-limit: a replacement can happen between this check and the delete syscall.
    return await deleteTombstone({ id, tombstone, store, deps });
  } finally {
    await locked.release();
  }
}

// The removal locks never create the store path, because they pass `createParent: false`. Another
// batch command's default lock call, or an older build that took its removal locks before the
// opt-in, can still leave an empty store or stale lock files beside the tombstone. Only such a path
// is removed here without touching real content.
async function recoverStranded({ paths, id, store, tombstone, deps }) {
  let entries;
  try {
    entries = await readdir(store);
  } catch (err) {
    if (err?.code === "ENOENT") return finishTombstone({ paths, id, tombstone, deps });
    return keepSummary({
      id,
      reason: `the stranded store could not be read: ${err?.message ?? err}`,
      store,
    });
  }
  const lockNames = new Set(["batch.lock", "controls.lock"]);
  if (!entries.every((name) => lockNames.has(name))) {
    return keepSummary({ id, reason: "a removal tombstone already exists", store });
  }
  const probe = deps.lockHeld ?? lockHeld;
  for (const name of entries) {
    if (await probe(join(store, name))) {
      return keepSummary({ id, reason: "another command owns the batch", store });
    }
  }
  const acquire = deps.tryStateLock ?? tryStateLock;
  for (const name of entries) {
    const file = join(store, name);
    let release;
    try {
      release = await acquire(file, { label: "Batch", noun: "batch", createParent: false });
    } catch (err) {
      if (err?.code === "ENOENT" || err?.lockParentMissing) {
        return finishTombstone({ paths, id, tombstone, deps });
      }
      throw err;
    }
    if (release === null) {
      return keepSummary({ id, reason: "another command owns the batch", store });
    }
    await releaseOwnedLock(file, release.nonce, { label: "Batch" });
  }
  try {
    await rmdir(store);
  } catch (err) {
    if (err?.code === "ENOENT") return finishTombstone({ paths, id, tombstone, deps });
    if (err?.code === "ENOTEMPTY" || err?.code === "EEXIST") {
      return keepSummary({ id, reason: "the stranded store is not empty", store });
    }
    return keepSummary({
      id,
      reason: `the stranded store could not be removed: ${err?.message ?? err}`,
      store,
      level: "error",
    });
  }
  progress(`batch ${id}: removed the stranded empty store`);
  return finishTombstone({ paths, id, tombstone, deps });
}

async function finishOrMissing({ paths, id, store, tombstone, deps }) {
  const batches = await batchesDirectory(paths);
  if (batches.missing) return keepSummary({ id, reason: "the batch store is missing", store });
  if (batches.reason !== undefined) return keepSummary({ id, reason: batches.reason, store });
  const current = await childDirectory(batches.real, tombstone, "removal tombstone");
  if (current.reason !== undefined) return keepSummary({ id, reason: current.reason, store });
  if (current.exists) return finishTombstone({ paths, id, tombstone, deps });
  return keepSummary({ id, reason: "the batch store is missing", store });
}

/**
 * Removes one finished batch store. Only a `completed` or `failed` batch whose loops are all
 * terminal, with no pending decision, live claim, reclaimable stale claim of a failed loop, kept
 * dead claim of a stopped loop, live supervisor, or remaining work-tree root, is removable; any
 * other state keeps the store. The store is renamed to a tombstone first, so a failed delete
 * leaves a retryable path. The store directory is the only path removed, and no link is followed.
 * `deps` injects the guard, lock helpers, rename, and link-safe delete for an in-process test.
 * @param {{ runsRoot: string, id: string, deps?: object }} options
 * @returns {Promise<{ exitCode: number, summary: object }>}
 */
async function removeBatchChecked({ runsRoot, id, deps = {} }) {
  const paths = batchPaths(runsRoot);
  const store = paths.batchDir(id);
  const tombstone = join(paths.root, `${TOMBSTONE_PREFIX}${id}`);

  const batches = await batchesDirectory(paths);
  if (batches.missing) throw usage(`No batch ${id}.`);
  if (batches.reason !== undefined) {
    return keepSummary({ id, reason: batches.reason, store });
  }
  const storeState = await childDirectory(batches.real, store, "batch store");
  const tombstoneState = await childDirectory(batches.real, tombstone, "removal tombstone");
  if (storeState.reason !== undefined) return keepSummary({ id, reason: storeState.reason, store });
  if (tombstoneState.reason !== undefined) {
    return keepSummary({ id, reason: tombstoneState.reason, store });
  }
  if (!storeState.exists && !tombstoneState.exists) throw usage(`No batch ${id}.`);
  const guard = deps.refuseRoot ?? refuseRootInGitWorkTree;
  await guard(runsRoot, "runs root");

  if (!storeState.exists) return finishTombstone({ paths, id, tombstone, deps });
  if (tombstoneState.exists) return recoverStranded({ paths, id, store, tombstone, deps });

  const firstIdentity = await pathIdentity(store);
  if (firstIdentity === null)
    return keepSummary({ id, reason: "the batch store is missing", store });
  await deps.afterFirstContainment?.();

  const manifest = await readManifest(runsRoot, id);
  if (manifest === null) return keepSummary({ id, reason: "the batch store is missing", store });
  // The validated id names the store; a record that names another id must never move the delete.
  manifest.id = id;
  progress(`batch ${id}: removing the store`);

  const blocker = await removalBlocker({ runsRoot, manifest, paths });
  if (blocker !== null) return keep(manifest, blocker, store);

  let locked;
  try {
    locked = await acquireRemovalLocks(store, { ...deps, movedRoot: tombstone });
  } catch (err) {
    if (err?.code !== "ENOENT" && !err?.lockParentMissing) {
      return keep(
        manifest,
        `the batch lock could not be taken: ${err?.message ?? err}`,
        store,
        "error",
      );
    }
    locked = { missing: true };
  }
  if (locked.missing) return finishOrMissing({ paths, id, store, tombstone, deps });
  if (locked.kept !== undefined) return keep(manifest, locked.kept, store);
  try {
    const fresh = await readManifest(runsRoot, id);
    if (fresh === null) return keep(manifest, "the batch store is missing", store);
    fresh.id = id;
    const again = await removalBlocker({ runsRoot, manifest: fresh, paths });
    if (again !== null) return keep(fresh, again, store);

    const currentBatches = await batchesDirectory(paths);
    if (currentBatches.missing) return keep(fresh, "the batches directory is missing", store);
    if (currentBatches.reason !== undefined) return keep(fresh, currentBatches.reason, store);
    const currentStore = await childDirectory(currentBatches.real, store, "batch store");
    if (!currentStore.exists) return keep(fresh, "the batch store is missing", store);
    if (currentStore.reason !== undefined) return keep(fresh, currentStore.reason, store);
    const currentTombstone = await childDirectory(
      currentBatches.real,
      tombstone,
      "removal tombstone",
    );
    if (currentTombstone.reason !== undefined) return keep(fresh, currentTombstone.reason, store);
    if (currentTombstone.exists) return keep(fresh, "a removal tombstone already exists", store);
    const currentIdentity = await pathIdentity(store);
    if (currentIdentity === null || !identityEqual(currentIdentity, firstIdentity)) {
      return keep(fresh, "the batch store identity changed before removal", store);
    }
    // known-limit: a replacement can happen between this check and the rename syscall.
    const move = deps.rename ?? rename;
    try {
      await move(store, tombstone);
    } catch (err) {
      return keep(
        fresh,
        `the store could not be renamed for removal: ${err?.message ?? err}`,
        store,
      );
    }
    locked.retarget(tombstone);
    progress(`batch ${id}: store moved to a removal tombstone`);
    const movedState = await directoryState(tombstone);
    if (!movedState.exists || !movedState.ok) {
      return keep(fresh, "the removal tombstone is not a real directory", store);
    }
    const movedIdentity = await pathIdentity(tombstone);
    if (movedIdentity === null || !identityEqual(movedIdentity, firstIdentity)) {
      return keep(fresh, "the removal tombstone identity changed", store);
    }
    return await deleteTombstone({ id, tombstone, store, deps, status: fresh.status ?? null });
  } finally {
    await locked.release();
  }
}

/** Removes one finished batch store and returns the JSON summary for every failure. */
export async function removeBatch({ runsRoot, id, deps = {} }) {
  if (!isBatchId(id)) throw usage(`Invalid batch id: ${id}`);
  try {
    return await removeBatchChecked({ runsRoot, id, deps });
  } catch (err) {
    if (err?.usage) throw err;
    return keepSummary({
      id,
      reason: `the removal failed: ${err?.message ?? err}`,
      store: batchPaths(runsRoot).batchDir(id),
      level: "error",
    });
  }
}
