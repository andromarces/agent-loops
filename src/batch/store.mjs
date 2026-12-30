// Local batch stores (ADR 0106 decisions 7 and 8): one atomic claim file per repository and
// item, and one checkpoint per batch and loop. Nothing here writes to GitHub, and every write
// is skipped when the stored value does not change.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  linkExclusive,
  removeTemp,
  RETRY_CODES,
  RETRY_DELAYS_MS,
  writeFileAtomic,
} from "../lib/atomic-write.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import { withStateLock } from "../lib/state-lock.mjs";
import { itemKind, itemLabel, loopSegment } from "./items.mjs";
import { transitionLoopReport } from "./loop-records.mjs";

// One in-process chain per lock path, so concurrent writes of one batch process never meet the
// live-owner refusal of the cross-process state lock.
const chains = new Map();
function serialized(key, fn) {
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  // The chain entry always settles, so a failed call is returned to its caller but never becomes
  // an unhandled rejection or poisons the next call.
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  const tail = settled.finally(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  chains.set(key, tail);
  return run;
}

/** The paths of the batch store under one runs root. */
export function batchPaths(runsRoot) {
  const root = join(runsRoot, "batches");
  const batchDir = (id) => join(root, id);
  return {
    root,
    claims: join(root, "claims"),
    batchDir,
    manifest: (id) => join(batchDir(id), "batch.json"),
    loop: (id, key) => join(batchDir(id), "loops", `${loopSegment(key)}.json`),
    transcript: (id, key) => join(batchDir(id), "transcripts", `${loopSegment(key)}.json`),
    taskFile: (id, key) => join(batchDir(id), "tasks", `${loopSegment(key)}.txt`),
    log: (id, key, attempt) => join(batchDir(id), "logs", `${loopSegment(key)}.${attempt}.log`),
    cancel: (id, key, attempt) =>
      join(batchDir(id), "cancels", `${loopSegment(key)}.${attempt}.cancel`),
    lock: (id) => join(batchDir(id), "batch.lock"),
    decisions: (id) => join(batchDir(id), "decisions"),
    answers: (id) => join(batchDir(id), "answers"),
    controls: (id) => join(batchDir(id), "controls"),
    control: (id, key) => join(batchDir(id), "controls", `${loopSegment(key)}.json`),
    controlsGate: (id) => join(batchDir(id), "controls.lock"),
    supervisors: (id) => join(batchDir(id), "supervisors"),
    decision: (id, decisionId) => join(batchDir(id), "decisions", `${decisionId}.json`),
    answer: (id, decisionId) => join(batchDir(id), "answers", `${decisionId}.json`),
    claim: (repoKey, key) => join(root, "claims", repoKey, `${key}.json`),
    claimDir: (repoKey) => join(root, "claims", repoKey),
  };
}

/**
 * Writes a batch task file atomically with private permissions. Equal content writes nothing.
 * @returns {Promise<boolean>} true when this call wrote the file.
 */
export async function writeBatchTaskFile(file, text, write = writeFileAtomic) {
  const current = await readStoreText(file);
  if (current === text) return false;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await write(file, text, { mode: 0o600 });
  return true;
}

/**
 * Reads a store file as text, or null when it is missing. A transient sharing failure is
 * retried on the rename schedule; one that lasts past it is rethrown.
 */
export async function readStoreText(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      if (!RETRY_CODES.has(err?.code) || attempt >= RETRY_DELAYS_MS.length) throw err;
      await delay(RETRY_DELAYS_MS[attempt]);
    }
  }
}

/** Reads a JSON object from text, refusing invalid JSON or a non-object with a message that names `noun`. */
export function parseObject(text, file, noun = "Batch") {
  if (text === null) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${noun} record is not valid JSON: ${file}`);
  }
  if (!isJsonObject(value)) {
    throw new Error(`${noun} record is not a JSON object: ${file}`);
  }
  return value;
}

/** Reads and validates one batch manifest, or null when it is missing. */
export async function readManifest(runsRoot, id) {
  const file = batchPaths(runsRoot).manifest(id);
  return parseObject(await readStoreText(file), file);
}

/** Reads and validates one loop checkpoint, or null when it is missing. */
export async function readLoop(runsRoot, id, issue) {
  const file = batchPaths(runsRoot).loop(id, issue);
  return parseObject(await readStoreText(file), file);
}

/** The local batches, newest first. A missing store has none. */
export async function listBatches(runsRoot) {
  const { root } = batchPaths(runsRoot);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const batches = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "claims" || entry.name.startsWith(".")) continue;
    try {
      const manifest = await readManifest(runsRoot, entry.name);
      if (manifest !== null) batches.push(manifest);
    } catch {
      // A directory that holds no readable manifest is not a batch this reader reports.
    }
  }
  return batches.sort((a, b) => {
    const left = String(a.createdAt ?? "");
    const right = String(b.createdAt ?? "");
    return left === right ? String(b.id).localeCompare(String(a.id)) : right.localeCompare(left);
  });
}

/** Writes the manifest and each queued loop of a new batch. */
export async function createBatchStore(runsRoot, manifest, loops) {
  const paths = batchPaths(runsRoot);
  await mkdir(join(paths.batchDir(manifest.id), "loops"), { recursive: true });
  await mkdir(join(paths.batchDir(manifest.id), "transcripts"), { recursive: true });
  await mkdir(join(paths.batchDir(manifest.id), "logs"), { recursive: true });
  await writeFileAtomic(paths.manifest(manifest.id), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const loop of loops) {
    await writeFileAtomic(
      paths.loop(manifest.id, loop.issue),
      `${JSON.stringify(loop, null, 2)}\n`,
    );
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function rewriteRecord(file, { initial = null, missing, beforeRename, written }, updater) {
  const current = parseObject(await readStoreText(file), file) ?? initial;
  if (current === null) throw new Error(missing);
  const next = await updater(current);
  if (next === undefined || next === null || same(next, current)) return false;
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { beforeRename });
  written?.(next, current);
  return true;
}

/**
 * Reads one record, hands it to `updater`, and writes the result only when it differs. Returns true
 * when a write happened. The read-modify-write runs chained and under `lockFile`.
 */
async function updateRecord(file, lockFile, { createParent = true, ...record }, updater) {
  return withLock(
    lockFile,
    "Batch",
    "batch",
    () => rewriteRecord(file, record, updater),
    createParent,
  );
}

/**
 * Reads one loop checkpoint, hands it to `updater`, and writes the result only when it differs.
 * Returns true when a write happened. The read-modify-write runs under the one batch lock, so two
 * batch commands cannot interleave a checkpoint change. `beforeWrite` runs under the same lock,
 * only when `updater` returns a record. It gets a function that updates the batch manifest, so the
 * manifest write comes first and a refused checkpoint write changes no manifest. That function takes
 * the `beforeRename` and `written` options of `updateManifest`. A call of `updateManifest` or
 * `updateLoop` inside `beforeWrite` never ends, because it waits for the lock that its caller holds.
 */
export async function updateLoop(
  runsRoot,
  id,
  issue,
  updater,
  { initial = null, createParent = true, beforeWrite = null } = {},
) {
  const paths = batchPaths(runsRoot);
  return updateRecord(
    paths.loop(id, issue),
    paths.lock(id),
    { initial, missing: `No loop checkpoint for ${itemLabel(issue)}.`, createParent },
    async (current) => {
      const recorded = await updater(current);
      if (recorded === undefined || recorded === null) return recorded;
      await beforeWrite?.((manifestUpdater, options) =>
        rewriteRecord(
          paths.manifest(id),
          { ...options, missing: `No batch manifest for ${id}.` },
          manifestUpdater,
        ),
      );
      return transitionLoopReport(current, recorded);
    },
  );
}

/**
 * As `updateLoop`, for the batch manifest. Returns true when a write happened. `beforeRename` runs
 * under the lock, as in `writeFileAtomic`, and a throw from it writes nothing. `written` gets the
 * new and the former record after the rename, before the lock release.
 */
export async function updateManifest(
  runsRoot,
  id,
  updater,
  { createParent = true, beforeRename, written } = {},
) {
  const paths = batchPaths(runsRoot);
  return updateRecord(
    paths.manifest(id),
    paths.lock(id),
    { missing: `No batch manifest for ${id}.`, createParent, beforeRename, written },
    updater,
  );
}

/**
 * Reads a claim. `held` is true for a live owner and for an unparseable file, because a partial
 * write may still be in progress. A parsed record carries `live`.
 */
export async function readClaim(runsRoot, repoKey, issue) {
  const file = batchPaths(runsRoot).claim(repoKey, issue);
  const text = await readStoreText(file);
  if (text === null) return { exists: false, held: false, parsed: false };
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { exists: true, held: true, parsed: false, text };
  }
  if (
    !isJsonObject(record) ||
    !Number.isInteger(record.pid) ||
    typeof record.batchId !== "string"
  ) {
    return { exists: true, held: true, parsed: false, text };
  }
  const live = await ownerAlive(record);
  return {
    exists: true,
    held: live,
    live,
    parsed: true,
    record,
    text,
  };
}

/**
 * Writes `text` to `file` only when the file does not exist. Returns false when it exists.
 * The temp name does not grow with the target name, so it stays inside the file name limit of the system.
 */
export async function createExclusive(file, text) {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, text, "utf8");
    return await linkExclusive(temp, file, text);
  } finally {
    await removeTemp(temp);
  }
}

/** Removes the claim file of `item` only when it still holds `text`. Returns true when removed. */
export async function removeClaimText(file, text, item) {
  const noun = `${itemKind(item)} claim`;
  const label = `${noun[0].toUpperCase()}${noun.slice(1)}`;
  return withLock(`${file}.lock`, label, noun, async () => {
    if ((await readStoreText(file)) !== text) return false;
    await rm(file, { force: true });
    return true;
  });
}

/** Runs `fn` chained and under the cross-process lock at `lockFile`. */
function withLock(lockFile, label, noun, fn, createParent = true) {
  return serialized(lockFile, () => withStateLock(lockFile, fn, { label, noun, createParent }));
}

/**
 * Acquires the claim of one repository and issue with an exclusive create. A live or
 * unparseable claim is kept. A dead owner's claim is removed only when `onStale(record)` returns
 * true, and then only if the file still holds the same content.
 * @returns {Promise<{ acquired: boolean, record?: object, held?: boolean, stale?: boolean, owner?: string }>}
 */
export async function acquireClaim(runsRoot, repoKey, issue, record, { onStale = null } = {}) {
  const file = batchPaths(runsRoot).claim(repoKey, issue);
  const full = {
    batchId: record.batchId,
    issue,
    repo: record.repo ?? null,
    workTree: record.workTree ?? null,
    pid: record.pid,
    startTime: record.startTime ?? null,
    createdAt: new Date().toISOString(),
  };
  const text = `${JSON.stringify(full, null, 2)}\n`;
  // One uncounted fast path for a claim that is already held: it returns the held result only
  // when a fresh read confirms the same text. A reap, a changed or absent confirm, and every
  // error fall through to the unchanged attempt loop.
  try {
    const first = await readClaim(runsRoot, repoKey, issue);
    if (first.exists) {
      const reaped =
        first.parsed && first.live === false && onStale && (await onStale(first.record));
      if (!reaped) {
        const confirm = await readClaim(runsRoot, repoKey, issue);
        if (confirm.exists && confirm.text === first.text) {
          return {
            acquired: false,
            held: true,
            stale: first.parsed ? first.live === false : false,
            owner: first.record?.batchId ?? null,
          };
        }
      }
    }
  } catch {
    // The loop below repeats the read, the callback, or the error.
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (await createExclusive(file, text)) {
      return { acquired: true, record: full };
    }
    const current = await readClaim(runsRoot, repoKey, issue);
    if (current.parsed && current.live === false && onStale && (await onStale(current.record))) {
      await removeClaimText(file, current.text, issue);
      continue;
    }
    return {
      acquired: false,
      held: true,
      stale: current.parsed ? current.live === false : false,
      owner: current.record?.batchId ?? null,
    };
  }
  return { acquired: false, held: true };
}

/** Releases a claim that this batch owns. A claim that is missing, invalid JSON, foreign, or changed is kept. */
export async function releaseClaim(runsRoot, repoKey, issue, { batchId }) {
  const file = batchPaths(runsRoot).claim(repoKey, issue);
  const text = await readStoreText(file);
  if (text === null) return false;
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isJsonObject(record) || record.batchId !== batchId) return false;
  return removeClaimText(file, text, issue);
}

/** Releases a claim that this batch owns and that no different live process holds. */
export async function releaseOwnClaim(runsRoot, repoKey, issue, batchId) {
  const claim = await readClaim(runsRoot, repoKey, issue);
  if (!claim.exists || !claim.parsed || claim.record.batchId !== batchId) return false;
  if (claim.live && claim.record.pid !== process.pid) return false;
  // The removal compares the text of this read, so a claim that changed since then stays.
  return removeClaimText(batchPaths(runsRoot).claim(repoKey, issue), claim.text, issue);
}
