// The store read of `agent-loop status`: one plain snapshot of every batch and role run in the runs
// root. The state comes from the runs root only. The repository name also reads the Git pointer
// files of the stored work tree. It takes no lock, creates no directory, writes nothing, and reads
// nothing from GitHub (adr/0360-add-a-read-only-status-command-for-batches-and-role-runs.md). Every
// stored value in the snapshot is cleaned, and no path, step count, or prompt is carried.
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { supervisorLive } from "../batch/controls.mjs";
import { isItemKey, readDecision } from "../batch/decisions.mjs";
import { readLoopView } from "../batch/status.mjs";
import { batchPaths, readManifest } from "../batch/store.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { mapInBatches } from "../lib/map-in-batches.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import { redactAndClean, redactEnvSecrets, redactTokenUrls } from "../lib/redact.mjs";
import { readState } from "../lib/runstate.mjs";
import { readLockHolder } from "../lib/state-lock.mjs";

// Entries read at once. Each can start one process-identity query.
const READ_BATCH_SIZE = 8;
const ROLE_DIR = /^[0-9a-f]{12}$/;
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const ANSWER_OPTIONS = new Set(["resume", "abandon", "skip"]);
const TITLE_LENGTH = 200;
// A longer batch id would give a resume command that no 40 by 10 terminal can hold.
const BATCH_ID_LENGTH = 128;

/**
 * One stored string as one display line, or undefined when nothing is left. Terminal escape
 * sequences, control and format characters, and secrets are removed.
 */
function cleanText(value) {
  if (typeof value !== "string") return undefined;
  // Redacted first, because removing an escape sequence changes a secret that holds one.
  const redacted = redactTokenUrls(redactEnvSecrets(value));
  const line = redactAndClean(stripVTControlCharacters(redacted))
    .replace(/[\u2028\u2029]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
  return redactTokenUrls(redactEnvSecrets(line)) || undefined;
}

// An id that a copied command can hold as it is.
const safeId = (id) => typeof id === "string" && SAFE_ID.test(id) && cleanText(id) === id;

/** The resume command of one batch, or undefined when its id cannot be copied safely. */
export function batchResumeCommand(id) {
  return safeId(id) && id.length <= BATCH_ID_LENGTH
    ? `agent-loop batch resume --batch ${id}`
    : undefined;
}

const prNumber = (...values) => values.find((value) => Number.isSafeInteger(value) && value > 0);
const list = (value) => (Array.isArray(value) ? value : []);

// The names of the directories directly below `dir`. A missing directory has none.
async function directoryNames(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

/**
 * The folder name of the main work tree that holds `dir`, from plain reads of the `.git` entry. A
 * directory that is gone or has no readable work tree gives its own base name.
 */
async function mainWorkTreeName(dir) {
  if (typeof dir !== "string" || dir === "") return undefined;
  try {
    await stat(dir);
    for (let current = resolve(dir); ; current = dirname(current)) {
      const dotGit = join(current, ".git");
      const found = await stat(dotGit).catch((err) => {
        if (err?.code === "ENOENT") return null;
        throw err;
      });
      if (found === null) {
        if (dirname(current) === current) break;
        continue;
      }
      if (found.isDirectory()) return cleanText(basename(current));
      const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"))?.[1];
      if (gitDir === undefined) return cleanText(basename(current));
      const linked = resolve(current, gitDir);
      // A linked work tree names the common Git directory. A submodule has no such file.
      const common = await readFile(join(linked, "commondir"), "utf8").catch(() => null);
      if (common === null) return cleanText(basename(current));
      const commonDir = resolve(linked, common.trim());
      return cleanText(
        basename(commonDir) === ".git"
          ? basename(dirname(commonDir))
          : basename(commonDir).replace(/\.git$/, ""),
      );
    }
  } catch {
    // The stored path names the folder when the work tree cannot be read.
  }
  return cleanText(basename(dir));
}

async function decisionEntry({ runsRoot, batchId, batchState, view, issue }) {
  const { decision } = view;
  if (!isJsonObject(decision)) return undefined;
  const id = cleanText(decision.id);
  if (decision.state !== "pending" && decision.state !== "answered") {
    return { id, state: "malformed" };
  }
  const read = await readDecision(runsRoot, batchId, decision.id);
  // A decision of another item offers nothing to this one.
  if (!read?.ok || read.decision.issue !== issue) return { id, state: "malformed" };
  if (decision.state === "answered") {
    return { id, state: "answered", answer: cleanText(decision.answer?.option) };
  }
  const { options } = read.decision;
  const { recommended } = decision;
  const answerable =
    view.status === "needs-owner" &&
    ANSWER_OPTIONS.has(recommended) &&
    safeId(batchId) &&
    safeId(decision.id);
  return {
    id,
    state: "pending",
    reason: cleanText(read.decision.reason),
    step: cleanText(decision.step),
    options: options.map((option) => ({
      key: cleanText(option.key),
      label: cleanText(option.label),
    })),
    recommended: cleanText(recommended),
    command: answerable
      ? `agent-loop batch answer --batch ${batchId} --decision ${decision.id} --option ${recommended}`
      : undefined,
    // A running batch applies an answer itself.
    followUp:
      answerable && recommended === "resume" && batchState !== "running"
        ? batchResumeCommand(batchId)
        : undefined,
  };
}

function waitsFor(view) {
  const numbers = list(view.requiredMerges)
    .map((blocker) => prNumber(blocker, blocker?.number))
    .filter((number) => number !== undefined);
  return numbers.length === 0
    ? undefined
    : `waits for ${numbers.map((number) => `#${number}`).join(", ")}`;
}

async function loopSnapshot(context, issue) {
  const key = cleanText(String(issue));
  try {
    const read = () =>
      readLoopView({
        ...context,
        id: context.batchId,
        issue,
        supervisorGone: context.batchState === "stale",
      });
    let view = await read();
    // A loop can end between its liveness probe and the next read.
    if (view?.status === "stale") view = await read();
    // The manifest names the item, so it stays visible with no record.
    if (view === null) return { key, state: "unreadable" };
    const state = view.partial === true ? "partial" : (cleanText(view.status) ?? "unknown");
    let next;
    if (state === "stale") next = batchResumeCommand(context.batchId);
    else if (view.nextAction !== "batch resume") next = cleanText(view.nextAction);
    return {
      key,
      state,
      pr: prNumber(view.pr, view.prUndeclared),
      reason:
        waitsFor(view) ??
        cleanText(view.reason) ??
        cleanText(view.skipReason) ??
        cleanText(list(view.partialReasons).join(", ")),
      next,
      decision: await decisionEntry({ ...context, view, issue }),
    };
  } catch {
    return { key, state: "unreadable" };
  }
}

// The item key that one manifest value names, or undefined. A string of digits names its number.
function itemKeyOf(value) {
  const key = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return (typeof key === "string" || Number.isInteger(key)) && isItemKey(key) ? key : undefined;
}

// The item keys that any of the three manifest lists still names, in list order and once each, with
// the items, the keys that can run, and the stored records of the other keys, all by item key.
function manifestKeys(manifest) {
  const keyed = (values) =>
    list(values)
      .filter(isJsonObject)
      .map((entry) => ({ ...entry, key: itemKeyOf(entry.key) }))
      .filter((entry) => entry.key !== undefined);
  const items = keyed(manifest.items);
  const issues = list(manifest.issues)
    .map(itemKeyOf)
    .filter((key) => key !== undefined);
  const skipped = keyed(manifest.skipped);
  const keys = [
    ...new Set([...items.map((item) => item.key), ...issues, ...skipped.map((loop) => loop.key)]),
  ];
  const inIssues = new Set(issues);
  const records = new Map(skipped.map((loop) => [loop.key, loop]));
  const isSkipped = (key) => records.has(key) && !inIssues.has(key);
  return {
    items,
    keys,
    runnable: new Set(keys.filter((key) => !isSkipped(key))),
    skipped: new Map(keys.filter(isSkipped).map((key) => [key, records.get(key)])),
  };
}

async function batchSnapshot(runsRoot, name, alive, repoName) {
  const id = cleanText(name) ?? "unnamed";
  try {
    let manifest = await readManifest(runsRoot, name);
    if (manifest === null) return null;
    let stale = false;
    const supervised = () => supervisorLive({ paths: batchPaths(runsRoot), batchId: name, alive });
    if (manifest.status === "running" && !(await supervised())) {
      // The supervisor can store its final status and drop its lease between the two reads, and a
      // new supervisor can start.
      manifest = (await readManifest(runsRoot, name)) ?? manifest;
      stale = manifest.status === "running" && !(await supervised());
    }
    const state = stale ? "stale" : (cleanText(manifest.status) ?? "unknown");
    const { items, keys, runnable, skipped } = manifestKeys(manifest);
    const context = {
      runsRoot,
      batchId: name,
      batchState: state,
      manifest: { items, settings: manifest.settings },
      runnable,
      skipped,
      alive,
    };
    return {
      id,
      repo: await repoName(manifest.repo),
      state,
      createdAt: cleanText(manifest.createdAt),
      pauseReason: cleanText(manifest.pauseReason),
      overlapGroups: list(manifest.overlapGroups).length || undefined,
      loops: await mapInBatches(keys, READ_BATCH_SIZE, (key) => loopSnapshot(context, key)),
    };
  } catch {
    return { id, state: "unreadable", loops: [] };
  }
}

// The next step of a stopped turn, with each flag that src/role requires and no stored value. A run
// directory below the work tree root needs --cwd.
async function roleNext(state, lifecycle) {
  if (lifecycle !== "interrupted" && lifecycle !== "stale") return undefined;
  const atRoot =
    typeof state.cwd === "string" &&
    (await stat(join(state.cwd, ".git")).then(
      () => true,
      () => false,
    ));
  const cwd = atRoot ? "" : " --cwd <run directory>";
  const last = state.lastDispatch?.role;
  const role = last === "worker" || last === "reviewer" ? last : "<worker|reviewer>";
  // A reviewer dispatch of a run that set a test command must pass it again.
  const testCmd =
    !state.testCmdSha256 || role === "worker"
      ? ""
      : role === "reviewer"
        ? ' --test-cmd "<command>"'
        : ' (a reviewer also needs --test-cmd "<command>")';
  const dispatch = `agent-loop role dispatch --role ${role} --prompt-file <file> --resume-interrupted${cwd}${testCmd}`;
  const twice =
    lifecycle === "stale" ? " twice (the first call only marks the run interrupted)" : "";
  return `in its work tree, run ${dispatch}${twice} or end the run with agent-loop role abort --reason "<reason>"${cwd}`;
}

// The stored reason of a run that ended or stopped early.
function roleReason(state, lifecycle) {
  if (lifecycle === "aborted") return cleanText(state.reason);
  if (lifecycle !== "halted" && lifecycle !== "interrupted") return undefined;
  const result = state.lastResult;
  if (result?.status !== "error") return undefined;
  // A result older than the last dispatch belongs to an earlier turn.
  if (String(result.at ?? "") < String(state.lastDispatch?.at ?? "")) return undefined;
  return cleanText(result.error);
}

async function roleSnapshot(runsRoot, id, alive, repoName) {
  const dir = join(runsRoot, id);
  const stateFile = join(dir, "state.json");
  try {
    let state = await readState(stateFile);
    if (state === null) return null;
    let stale = false;
    // The dispatch process holds the lock for the whole turn.
    const held = async () => (await readLockHolder(join(dir, "state.lock"), undefined, alive)).held;
    if (state.lifecycle === "dispatched" && !(await held())) {
      // The turn can end between the two reads, and a new turn can start.
      state = (await readState(stateFile)) ?? state;
      stale = state.lifecycle === "dispatched" && !(await held());
    }
    const lifecycle = stale ? "stale" : (cleanText(state.lifecycle) ?? "unknown");
    // Redacted before the split, so a secret of several lines leaves no first line behind.
    const task = typeof state.task === "string" ? redactEnvSecrets(state.task) : "";
    const title = cleanText(task.split(/\r?\n/).find((line) => line.trim() !== ""));
    const workerPr = state.workerPr === undefined ? state.lastResult?.workTree?.pr : state.workerPr;
    return {
      id,
      repo: await repoName(state.cwd),
      state: lifecycle,
      pr: prNumber(state.pr, workerPr, workerPr?.number),
      title: title?.slice(0, TITLE_LENGTH).toWellFormed(),
      reason: roleReason(state, lifecycle),
      next: await roleNext(state, lifecycle),
      // The state stores no start time.
      lastDispatchAt: cleanText(state.lastDispatch?.at),
    };
  } catch {
    return { id, state: "unreadable" };
  }
}

/**
 * Reads every batch and role run of one runs root. An unreadable record becomes an `unreadable`
 * entry or loop and hides no other one. `alive` is the process liveness probe.
 * @returns {Promise<{ batches: object[], roleRuns: object[] }>}
 */
export async function readSnapshot({ runsRoot, alive = ownerAlive }) {
  const names = new Map();
  // One resolution per directory, because many entries share a repository.
  const repoName = (dir) => {
    if (!names.has(dir)) names.set(dir, mainWorkTreeName(dir));
    return names.get(dir);
  };
  const batchNames = (await directoryNames(batchPaths(runsRoot).root)).filter(
    (name) => name !== "claims" && name !== "audits" && !name.startsWith("."),
  );
  const roleIds = (await directoryNames(runsRoot)).filter((name) => ROLE_DIR.test(name));
  const batches = await mapInBatches(batchNames, READ_BATCH_SIZE, (name) =>
    batchSnapshot(runsRoot, name, alive, repoName),
  );
  const roleRuns = await mapInBatches(roleIds, READ_BATCH_SIZE, (id) =>
    roleSnapshot(runsRoot, id, alive, repoName),
  );
  return {
    batches: batches.filter((entry) => entry !== null),
    roleRuns: roleRuns.filter((entry) => entry !== null),
  };
}
