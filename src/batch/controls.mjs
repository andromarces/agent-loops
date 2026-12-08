// Atomic owner controls of one running batch: stop one loop, or replace its task text, without
// interrupting the other loops (adr/0204-stop-one-batch-loop-or-replace-its-task.md). One
// exclusive request file per item is created by a control command and consumed by the supervisor.
// Every malformed record fails closed.
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isJsonObject } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { loopSegment } from "./items.mjs";
import {
  createExclusive,
  readStoreText,
  releaseClaim,
  updateLoop,
  updateManifest,
} from "./store.mjs";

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

/** Removes one control request. A missing file is not an error. */
export async function removeControlRequest({ paths, batchId, item }) {
  await rm(controlPath(paths, batchId, item), { force: true });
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
}) {
  const batchId = manifest.id;
  const next = {
    status: "stopped",
    reason: request.reason ?? STOP_REASON,
    skipReason: null,
    pid: null,
    startTime: null,
    claim: request.keepClaim ? "kept" : "released",
    decision: null,
    decisionAnswer: null,
    blockingIssues: [],
    ...patch,
  };
  const changed =
    changeLoop === null
      ? await updateLoop(runsRoot, batchId, item, (loop) => ({ ...loop, ...next }), { initial })
      : await changeLoop(item, next);
  if (!request.keepClaim) {
    await release(runsRoot, manifest.repoKey, item, { batchId });
  }
  return changed;
}

/** The manifest item of one identity, or null. */
function itemOfManifest(manifest, item) {
  return (manifest.items ?? []).find((entry) => entry.key === item) ?? null;
}

/**
 * Replaces the task text of one loop in its checkpoint and in the frozen item list. A relaunch
 * queues the loop again with the new text. Returns true when a checkpoint changed.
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
}) {
  const batchId = manifest.id;
  const next = {
    task: request.task,
    taskText: request.task,
    taskSource: request.source,
    ...(relaunch
      ? {
          status: "queued",
          reason: null,
          skipReason: null,
          pid: null,
          startTime: null,
          ...patch,
        }
      : {}),
  };
  const changed =
    changeLoop === null
      ? await updateLoop(runsRoot, batchId, item, (loop) => ({ ...loop, ...next }), { initial })
      : await changeLoop(item, next);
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
