// Atomic owner controls of one running batch: stop one loop, or replace its task text, without
// interrupting the other loops (adr/0204-stop-one-batch-loop-or-replace-its-task.md). One
// exclusive request file per item is created by a control command and consumed by the supervisor.
// Every malformed record fails closed.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isJsonObject } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { declaredPrFromTranscript, undeclaredPrFromTranscript } from "../lib/gate.mjs";
import { ownerAlive, recordedStartTime, supervisorStartTime } from "../lib/process-identity.mjs";
import { tryStateLock } from "../lib/state-lock.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomic } from "../lib/atomic-write.mjs";
import { loopSegment } from "./items.mjs";
import { loopReportFromRead } from "./report.mjs";
import { readTranscript } from "./steps.mjs";
import {
  createExclusive,
  readClaim,
  readStoreText,
  releaseClaim,
  updateLoop,
  updateManifest,
} from "./store.mjs";

/**
 * The declared pull request of one loop after an attempt, else its undeclared one. A transcript
 * declaration or a stored declared pull request wins, and a `pr` item and a `review-only` loop hold
 * no undeclared number. The stored undeclared number stays unless the last attempt records another
 * one. An unreadable declaration throws.
 */
export function pullRequestOf(loop, transcript) {
  const data = transcript.ok ? transcript.data : null;
  const declaredPr = declaredPrFromTranscript(data) ?? loop.pr;
  const prUndeclared =
    declaredPr !== null || loop.kind === "pr" || loop.mode === "review-only"
      ? null
      : (undeclaredPrFromTranscript(data) ?? loop.prUndeclared ?? null);
  return { declaredPr, prUndeclared };
}

/** The checkpoint fields of `pullRequestOf`. An unreadable declaration keeps the stored ones. */
export function endedPullRequest(loop, transcript) {
  try {
    const { declaredPr, prUndeclared } = pullRequestOf(loop, transcript);
    return { pr: declaredPr, prUndeclared };
  } catch {
    return { pr: loop.pr, prUndeclared: loop.prUndeclared ?? null };
  }
}

/** The end reason of a stopped loop when the owner gives none. */
export const STOP_REASON = "stopped by owner";
/** The control kinds that a request file holds. */
export const CONTROL_KINDS = new Set(["stop", "set-task"]);
/** The loop statuses that a control request never changes. */
export const CONTROL_TERMINAL = new Set(["succeeded", "failed", "skipped", "stopped"]);

const ITEM_KEY = /^(?:pr|task)-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SOURCE_KINDS = new Set(["inline", "file"]);

/** Whether \`value\` is one loop item identity: a positive number, or a pr- or task- key. */
export function isItemId(value) {
  return (Number.isInteger(value) && value >= 1) || ITEM_KEY.test(value);
}

// The control gate is held for a few writes only. A contender waits until this bound, measured
// from a monotonic clock at entry, for one holder whose store reads retry. The longest normal
// hold counts its reads, renames, and process identity reads.
// known-limit: a hold longer than this bound makes the waiter fail busy, and a repeat is the
// recovery. Retried store reads and process identity queries add to a hold. Batch remove
// rechecks each checkpoint and claim, with an owner liveness query per claim, and scans the
// leases; a lease scan reads every lease and can query each owner. Their number has no fixed
// limit.
const CONTROL_GATE_WAIT_MS = 20;
const CONTROL_GATE_BOUND_MS = 30_000;

// The gate wait passes the run signal to the timer, which removes its listener when it settles.
const gateWait = (ms, signal) =>
  delay(ms, undefined, signal === undefined ? undefined : { signal });

/**
 * Runs `fn` under the batch control gate shared by a supervisor start and an offline edit.
 * A caller that must not recreate a removed store passes `createParent: false`.
 * `monotonic` and `wait` are internal seams for a test; no command option sets them.
 * An aborted `signal` ends the poll wait between attempts. An attempt already in flight
 * finishes first, and a taken gate still runs `fn`.
 */
export async function withControlGate(
  { paths, batchId },
  fn,
  {
    createParent = true,
    monotonic = () => performance.now(),
    wait = gateWait,
    signal = undefined,
  } = {},
) {
  const lockFile = paths.controlsGate(batchId);
  const deadline = monotonic() + CONTROL_GATE_BOUND_MS;
  for (let attempt = 0; ; attempt += 1) {
    if (monotonic() >= deadline) break;
    if (attempt > 0 && signal?.aborted) break;
    const release = await tryStateLock(lockFile, {
      label: "Batch control",
      noun: "batch control",
      createParent,
    });
    if (release !== null) {
      try {
        return await fn();
      } finally {
        await release();
      }
    }
    const remaining = deadline - monotonic();
    if (remaining <= 0 || signal?.aborted) break;
    try {
      await wait(Math.min(CONTROL_GATE_WAIT_MS, remaining), signal);
    } catch (err) {
      if (signal?.aborted && err?.name === "AbortError") break;
      throw err;
    }
  }
  throw Object.assign(new Error("Batch control is locked by another live process."), {
    lockBusy: true,
  });
}

/**
 * Creates one supervisor lease for a live run. A start-time stamp makes a reused pid read as
 * dead. Returns the lease path.
 */
export async function createSupervisorLease({ paths, batchId, pid = process.pid }) {
  const startTime =
    pid === process.pid ? await supervisorStartTime() : await recordedStartTime(pid);
  const file = join(paths.supervisors(batchId), `${pid}.${randomUUID()}.json`);
  await mkdir(paths.supervisors(batchId), { recursive: true });
  await writeFileAtomic(
    file,
    `${JSON.stringify({ batchId, pid, startTime, createdAt: new Date().toISOString() }, null, 2)}\n`,
  );
  return file;
}

/** Removes one supervisor lease. A missing file is not an error. */
export async function removeSupervisorLease(file) {
  await rm(file, { force: true });
}

/** Each readable lease of the batch: its file and its recorded owner. */
async function* readableLeases({ paths, batchId }) {
  let entries;
  try {
    entries = await readdir(paths.supervisors(batchId));
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const file = join(paths.supervisors(batchId), name);
    const text = await readStoreText(file);
    if (text === null) continue;
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      continue;
    }
    if (!isJsonObject(record) || !Number.isInteger(record.pid)) continue;
    yield { file, owner: { pid: record.pid, startTime: record.startTime ?? null } };
  }
}

/**
 * Whether a live supervisor holds a lease for the batch. A crash leaves a lease whose owner is
 * dead, so only a readable record with a live owner counts.
 */
export async function supervisorLive({ paths, batchId, alive = ownerAlive }) {
  for await (const { owner } of readableLeases({ paths, batchId })) {
    if (await alive(owner)) return true;
  }
  return false;
}

/**
 * Removes each lease of a dead owner. An unreadable lease stays. A failure is logged and never
 * thrown, because a lease that stays reads as not live.
 */
export async function removeDeadSupervisorLeases({ paths, batchId }) {
  try {
    for await (const { file, owner } of readableLeases({ paths, batchId })) {
      if (!(await ownerAlive(owner))) await removeSupervisorLease(file);
    }
  } catch (err) {
    logWarn(`batch ${batchId}: a dead supervisor lease was not removed: ${err?.message ?? err}`);
  }
}

/** The control request file of one item. */
export function controlPath(paths, id, item) {
  return join(paths.batchDir(id), "controls", loopSegment(item) + ".json");
}

function controlProblem(value, batchId, item = null) {
  if (!isJsonObject(value)) return "the control request is not a JSON object";
  if (value.batchId !== batchId) return "the control request names another batch";
  if (!isItemId(value.item)) return "the control request has no item";
  if (item !== null && value.item !== item) return "the control request names another item";
  if (typeof value.createdAt !== "string") return "the control request has no creation time";
  if (value.kind === "stop") {
    if (value.reason !== null && typeof value.reason !== "string") {
      return "the stop request has an unreadable reason";
    }
    if (typeof value.keepClaim !== "boolean") {
      return "the stop request names no claim decision";
    }
    return null;
  }
  if (value.kind === "set-task") {
    if (typeof value.task !== "string" || value.task.trim() === "") {
      return "the task request has no task text";
    }
    if (!isJsonObject(value.source)) return "the task request has no source";
    if (!SOURCE_KINDS.has(value.source.kind)) {
      return "the task request names an unknown source kind";
    }
    if (value.source.name !== null && typeof value.source.name !== "string") {
      return "the task request has an unreadable source name";
    }
    if (typeof value.source.at !== "string") {
      return "the task request has no source time";
    }
    return null;
  }
  return "the control request names an unknown kind";
}

/**
 * Reads one control request. Returns null when it is missing, a request when it is valid, and a
 * refusal object when it is malformed.
 */
export async function readControlRequest({ paths, batchId, item }) {
  const text = await readStoreText(controlPath(paths, batchId, item));
  if (text === null) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      ok: false,
      reason: "the control request is not valid JSON: " + controlPath(paths, batchId, item),
    };
  }
  const problem = controlProblem(value, batchId, item);
  return problem === null ? { ok: true, request: value } : { ok: false, reason: problem };
}

/** Lists the valid control requests of one batch. A malformed file is reported and left in place. */
export async function listControlRequests({ paths, batchId, readDir = readdir }) {
  let entries;
  try {
    entries = await readDir(join(paths.batchDir(batchId), "controls"));
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const requests = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const text = await readStoreText(join(paths.batchDir(batchId), "controls", name));
    if (text === null) continue;
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      logWarn("the control request is not valid JSON: " + name);
      continue;
    }
    const problem = controlProblem(value, batchId);
    if (problem !== null) {
      logWarn("the control request " + name + " is unreadable: " + problem);
      continue;
    }
    requests.push(value);
  }
  return requests;
}

/**
 * Creates the control request of one item with no overwrite. Returns \`{ created: true, request }\`,
 * or \`{ created: false, reason }\` when a request is already pending.
 */
export async function createControlRequest({ paths, batchId, record }) {
  const item = record.item;
  const problem = controlProblem(record, batchId, item);
  if (problem !== null) return { created: false, reason: problem };
  const file = controlPath(paths, batchId, item);
  const created = await createExclusive(file, JSON.stringify(record, null, 2) + "\n");
  if (!created) {
    return {
      created: false,
      reason: "A control request is already pending for item " + item + ".",
    };
  }
  return { created: true, request: record };
}

const REMOVE_RETRY_CODES = new Set(["EPERM", "EBUSY"]);
const REMOVE_RETRY_ATTEMPTS = 20;
const REMOVE_RETRY_DELAY_MS = 25;

/** Whether a remove failed in a way that a short retry can clear, such as a Windows share. */
export function isTransientRemoveError(err) {
  return REMOVE_RETRY_CODES.has(err?.code);
}

/** Runs one remove, retrying only transient sharing failures. A persistent failure is rethrown. */
export async function removeWithRetry(remove) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await remove();
    } catch (err) {
      if (!isTransientRemoveError(err) || attempt >= REMOVE_RETRY_ATTEMPTS) throw err;
      await delay(REMOVE_RETRY_DELAY_MS);
    }
  }
}

/** Removes one control request. A missing file is not an error. */
export async function removeControlRequest({ paths, batchId, item }) {
  await removeWithRetry(() => rm(controlPath(paths, batchId, item), { force: true }));
}

/**
 * Records the stopped end state of one loop and, when asked, releases its claim. The work tree,
 * branch, and pull request stay. Returns true when a loop checkpoint changed.
 */
export async function applyStopControl({
  runsRoot,
  manifest,
  item,
  request,
  changeLoop = null,
  initial = null,
  release = releaseClaim,
  patch = {},
  transcript = undefined,
  readTranscriptFile = readTranscript,
}) {
  const batchId = manifest.id;
  // The claim goes first. A checkpoint never claims a release that an interruption left undone,
  // and a claim that another owner still holds stops the write.
  if (!request.keepClaim) {
    await release(runsRoot, manifest.repoKey, item, { batchId });
    const claim = await readClaim(runsRoot, manifest.repoKey, item);
    if (claim.exists) {
      throw new Error(`The claim of item ${item} was not released.`);
    }
  }
  const offline = changeLoop === null && initial !== null;
  // An offline stop reads the transcript once only for a running attempt that recorded a child.
  // A running checkpoint without a recorded child, a queued loop, and a requeued loop end no
  // attempt, so they read nothing for a report and store none.
  const runningAttempt = offline && initial.status === "running" && initial.pid != null;
  const read = runningAttempt ? await readTranscriptFile(initial.transcript) : null;
  const report =
    runningAttempt && patch.report === undefined
      ? loopReportFromRead(read, {
          attempts: initial.attempts ?? 0,
          reviewOnly: initial.mode === "review-only",
        })
      : undefined;
  if (report?.state === "unread") {
    logWarn(`item ${item}: the stop report could not be read: ${report.transcriptRead.reason}`);
  }
  // A read failure never replaces a report that the checkpoint already holds. A stop with no
  // stored report keeps the unread state, so the failure stays visible.
  const storedReport =
    report !== undefined && report.state === "unread" && initial.report != null
      ? { ...initial.report }
      : report;
  const next = {
    status: "stopped",
    reason: request.reason ?? STOP_REASON,
    skipReason: null,
    pid: null,
    startTime: null,
    claimState: request.keepClaim ? "kept" : "released",
    decision: null,
    decisionAnswer: null,
    blockingIssues: [],
    ...(runningAttempt ? endedPullRequest(initial, read) : {}),
    ...(report === undefined ? {} : { report: storedReport }),
    ...patch,
  };
  return changeLoop === null
    ? await updateLoop(runsRoot, batchId, item, (loop) => ({ ...loop, ...next }), { initial })
    : await changeLoop(item, next, { transcript });
}

/** The manifest item of one identity, or null. */
function itemOfManifest(manifest, item) {
  return (manifest.items ?? []).find((entry) => entry.key === item) ?? null;
}

/**
 * Replaces the task text of one loop in its checkpoint and in the frozen item list. A relaunch
 * queues the loop again with the new text. Returns true when a checkpoint changed. A caller before
 * a child spawn passes `stopKept`, which reports a stored stop that the write left unchanged.
 */
export async function applyTaskControl({
  runsRoot,
  manifest,
  item,
  request,
  changeLoop = null,
  initial = null,
  relaunch = false,
  patch = {},
  stopKept = null,
  readTranscriptFile = readTranscript,
}) {
  const batchId = manifest.id;
  // A new task never inherits the kept-edits exception of a refused turn, and an absent flag
  // writes nothing (adr/0299-keep-the-edits-of-a-refused-worker-turn.md).
  const clearKeptEdits =
    initial?.workerRefusalEditsKept === true ? { workerRefusalEditsKept: false } : {};
  // Offline, no settlement follows, so an unsettled attempt records its pull request here.
  const unsettled = changeLoop === null && initial?.status === "running" && initial.pid != null;
  // A replacement never inherits an answered decision of the former task (ADR 0381).
  const clearDecision =
    relaunch || initial?.decisionAnswer != null ? { decision: null, decisionAnswer: null } : {};
  const next = {
    task: request.task,
    taskText: request.task,
    taskSource: request.source,
    ...clearKeptEdits,
    ...clearDecision,
    ...(unsettled ? endedPullRequest(initial, await readTranscriptFile(initial.transcript)) : {}),
    ...patch,
    ...(relaunch
      ? {
          status: "queued",
          reason: null,
          skipReason: null,
          pid: null,
          startTime: null,
          taskReplacementStopped: true,
        }
      : {}),
  };
  const changed =
    changeLoop === null
      ? await updateLoop(
          runsRoot,
          batchId,
          item,
          (loop) => ({
            ...loop,
            ...next,
            ...(loop.workerRefusalEditsKept === true ? { workerRefusalEditsKept: false } : {}),
          }),
          { initial },
        )
      : await changeLoop(item, next, { preserveStopped: stopKept !== null });
  if (stopKept?.()) return false;
  const entry = itemOfManifest(manifest, item);
  if (entry !== null) {
    const sameTask = entry.taskText === request.task;
    const sameSource = JSON.stringify(entry.taskSource) === JSON.stringify(request.source);
    if (!sameTask || !sameSource) {
      await updateManifest(runsRoot, batchId, (value) => {
        const items = Array.isArray(value.items) ? value.items : null;
        if (items === null) return undefined;
        let itemChanged = false;
        const nextItems = items.map((current) => {
          if (current.key !== item) return current;
          itemChanged =
            current.taskText !== request.task ||
            JSON.stringify(current.taskSource) !== JSON.stringify(request.source);
          return { ...current, taskText: request.task, taskSource: request.source };
        });
        return itemChanged ? { ...value, items: nextItems } : undefined;
      });
    }
  }
  return changed;
}
