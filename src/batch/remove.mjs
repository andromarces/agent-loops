// Removal of a finished batch store (adr/0205-remove-a-finished-batch-store.md). One foreground
// command deletes <runs root>/batches/<batch id>/ only, and only when the batch is completed with
// every loop terminal. It never deletes or releases a claim, and a kept store is left untouched.
import { lstat, readdir } from "node:fs/promises";
import { logError, logWarn } from "../lib/log.mjs";
import { tryStateLock } from "../lib/state-lock.mjs";
import { usage } from "./args.mjs";
import { supervisorLive } from "./controls.mjs";
import { readAnswer, readDecision } from "./decisions.mjs";
import { pathIdentity, removeDirectoryTree } from "./git.mjs";
import { progress } from "./loop-records.mjs";
import { batchPaths, readClaim, readLoop, readManifest } from "./store.mjs";

/** The loop statuses that never change again. `interrupted` and `needs-owner` are not terminal. */
const TERMINAL = new Set(["succeeded", "skipped", "failed", "stopped"]);

// One path segment, so a batch id can never name a parent directory or another path.
const BATCH_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Whether `value` is one batch id that is safe as a store directory name. */
export function isBatchId(value) {
  return typeof value === "string" && BATCH_ID.test(value);
}

async function loopBlocker(runsRoot, manifest) {
  if (!Array.isArray(manifest.issues)) return "the batch has no item list";
  for (const key of manifest.issues) {
    const loop = await readLoop(runsRoot, manifest.id, key);
    if (loop === null) return `the loop of item ${key} has no checkpoint`;
    if (!TERMINAL.has(loop.status)) return `item ${key} is ${loop.status ?? "not finished"}`;
  }
  return null;
}

async function decisionBlocker(runsRoot, manifest, paths) {
  let entries;
  try {
    entries = await readdir(paths.decisions(manifest.id));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    return `the decision directory could not be read: ${err?.message ?? err}`;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const decisionId = name.slice(0, -".json".length);
    const read = await readDecision(runsRoot, manifest.id, decisionId);
    if (read === null) continue;
    if (!read.ok) return `decision ${decisionId} is unreadable`;
    const options = read.decision.options.map((option) => option.key);
    const answer = await readAnswer(
      runsRoot,
      manifest.id,
      decisionId,
      options,
      read.decision.issue,
    );
    if (answer === null) return `decision ${decisionId} is pending`;
    if (!answer.ok) return `decision ${decisionId} has an unreadable answer`;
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
    (await decisionBlocker(runsRoot, manifest, paths)) ??
    (await claimBlocker(runsRoot, manifest)) ??
    ((await supervisorLive({ paths, batchId: manifest.id }))
      ? "a live supervisor holds the batch"
      : null) ??
    (await workTreeRootBlocker(manifest))
  );
}

/**
 * Removes one finished batch store. Only a `completed` batch whose loops are all terminal, with no
 * pending decision, live claim, live supervisor, or remaining work-tree root, is removable; any
 * other state keeps the store. The store directory is the only path removed, and no link is
 * followed.
 * @returns {Promise<{ exitCode: number, summary: object }>}
 */
export async function removeBatch({ runsRoot, id }) {
  if (!isBatchId(id)) throw usage(`Invalid batch id: ${id}`);
  const paths = batchPaths(runsRoot);
  const manifest = await readManifest(runsRoot, id);
  if (manifest === null) throw usage(`No batch ${id}.`);
  // The validated id names the store; a record that names another id must never move the delete.
  manifest.id = id;
  progress(`batch ${manifest.id}: removing the store`);

  const keep = (reason, level = "warn") => {
    const line = `batch ${manifest.id}: kept: ${reason}`;
    if (level === "error") logError(line);
    else logWarn(line);
    return {
      exitCode: 1,
      summary: {
        batchId: manifest.id,
        status: manifest.status ?? null,
        removed: false,
        reason,
        store: paths.batchDir(manifest.id),
      },
    };
  };

  const blocker = await removalBlocker({ runsRoot, manifest, paths });
  if (blocker !== null) return keep(blocker);

  const release = await tryStateLock(paths.lock(manifest.id), { label: "Batch", noun: "batch" });
  if (release === null) return keep("another command owns the batch");
  try {
    const raced =
      ((await supervisorLive({ paths, batchId: manifest.id }))
        ? "a live supervisor holds the batch"
        : null) ?? (await claimBlocker(runsRoot, manifest));
    if (raced !== null) return keep(raced);

    const store = paths.batchDir(manifest.id);
    let found;
    try {
      found = await lstat(store);
    } catch (err) {
      if (err?.code === "ENOENT") return keep("the batch store is missing");
      return keep(`the store could not be read: ${err?.message ?? err}`, "error");
    }
    if (found.isSymbolicLink() || !found.isDirectory()) {
      return keep("the batch store is not a real directory");
    }
    const identity = await pathIdentity(store);
    if (identity === null) return keep("the batch store is missing");
    const removal = await removeDirectoryTree(store, identity);
    if (!removal.removed) {
      return keep(removal.reason ?? "the store removal failed", "error");
    }
    progress(`batch ${manifest.id}: removed the store`);
    return {
      exitCode: 0,
      summary: {
        batchId: manifest.id,
        status: "removed",
        removed: true,
        reason: null,
        store,
      },
    };
  } finally {
    await release();
  }
}
