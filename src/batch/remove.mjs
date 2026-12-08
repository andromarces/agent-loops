// Removal of a finished batch store (adr/0205-remove-a-finished-batch-store.md). One foreground
// command deletes <runs root>/batches/<batch id>/ only, and only when the batch is completed with
// every loop terminal. It never deletes or releases a claim, and a kept store is left untouched.
import { lstat, realpath, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { samePath } from "../lib/canonical-path.mjs";
import { logError, logWarn } from "../lib/log.mjs";
import { lockHeld, releaseOwnedLock, tryStateLock } from "../lib/state-lock.mjs";
import { refuseRootInGitWorkTree, usage } from "./args.mjs";
import { supervisorLive } from "./controls.mjs";
import { readAnswer, readDecision } from "./decisions.mjs";
import { pathIdentity, removeDirectoryTree } from "./git.mjs";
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
  for (const key of manifest.issues) {
    const claim = await readClaim(runsRoot, manifest.repoKey, key);
    if (!claim.exists) continue;
    if (!claim.parsed) return `the claim of item ${key} is unreadable`;
    if (claim.record.batchId !== manifest.id) continue;
    if (claim.live) return `item ${key} holds a live claim`;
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
  if (manifest.status !== "completed") {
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
// batch lock that guards every checkpoint write. The owner-checked release owns only the locks
// this command took.
async function acquireRemovalLocks(root) {
  const controlLock = join(root, "controls.lock");
  const batchLock = join(root, "batch.lock");
  if (await lockHeld(controlLock)) return { kept: "another command owns the batch" };
  if (await lockHeld(batchLock)) return { kept: "another command owns the batch" };
  // known-limit: a lock can appear between this read-only probe and tryStateLock. The acquisition
  // then keeps the store and deletes no other owner's lock; only the later owner removes it.
  const releases = [];
  const take = async (file, label, noun) => {
    const release = await tryStateLock(file, { label, noun });
    if (release === null) return false;
    releases.push({ file, nonce: release.nonce, label });
    return true;
  };
  if (!(await take(controlLock, "Batch control", "batch control"))) {
    return { kept: "another command owns the batch" };
  }
  if (!(await take(batchLock, "Batch", "batch"))) {
    await releaseOwnedLocks(releases);
    return { kept: "another command owns the batch" };
  }
  return { release: () => releaseOwnedLocks(releases) };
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
  let locked;
  try {
    locked = await acquireRemovalLocks(tombstone);
  } catch (err) {
    return keepSummary({
      id,
      reason: `the batch lock could not be taken: ${err?.message ?? err}`,
      store,
      level: "error",
    });
  }
  if (locked.kept !== undefined) return keepSummary({ id, reason: locked.kept, store });
  try {
    return await deleteTombstone({ id, tombstone, store, deps });
  } finally {
    await locked.release();
  }
}

/**
 * Removes one finished batch store. Only a `completed` batch whose loops are all terminal, with no
 * pending decision, live claim, live supervisor, or remaining work-tree root, is removable; any
 * other state keeps the store. The store is renamed to a tombstone first, so a failed delete leaves
 * a retryable path. The store directory is the only path removed, and no link is followed.
 * @param {{ runsRoot: string, id: string, deps?: object }} options
 * @returns {Promise<{ exitCode: number, summary: object }>}
 */
export async function removeBatch({ runsRoot, id, deps = {} }) {
  if (!isBatchId(id)) throw usage(`Invalid batch id: ${id}`);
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
  await refuseRootInGitWorkTree(runsRoot, "runs root");

  if (!storeState.exists) return finishTombstone({ paths, id, tombstone, deps });
  if (tombstoneState.exists) {
    return keepSummary({ id, reason: "a removal tombstone already exists", store });
  }

  const manifest = await readManifest(runsRoot, id);
  if (manifest === null) return keepSummary({ id, reason: "the batch store is missing", store });
  // The validated id names the store; a record that names another id must never move the delete.
  manifest.id = id;
  progress(`batch ${id}: removing the store`);

  const blocker = await removalBlocker({ runsRoot, manifest, paths });
  if (blocker !== null) return keep(manifest, blocker, store);

  let locked;
  try {
    locked = await acquireRemovalLocks(store);
  } catch (err) {
    return keep(
      manifest,
      `the batch lock could not be taken: ${err?.message ?? err}`,
      store,
      "error",
    );
  }
  if (locked.kept !== undefined) return keep(manifest, locked.kept, store);
  try {
    const fresh = await readManifest(runsRoot, id);
    if (fresh === null) return keep(manifest, "the batch store is missing", store);
    fresh.id = id;
    const again = await removalBlocker({ runsRoot, manifest: fresh, paths });
    if (again !== null) return keep(fresh, again, store);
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
    progress(`batch ${id}: store moved to a removal tombstone`);
    return await deleteTombstone({ id, tombstone, store, deps, status: fresh.status ?? null });
  } finally {
    await locked.release();
  }
}
