// The store read of `agent-loop status`: one plain snapshot of every batch and role run in the runs
// root. It takes no lock, creates no directory, writes nothing, and reads nothing from GitHub
// (adr/0360-add-a-read-only-status-command-for-batches-and-role-runs.md). Every stored value in the
// snapshot is cleaned, and no path, step count, or prompt is carried.
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { supervisorLive } from "../batch/controls.mjs";
import { readDecision } from "../batch/decisions.mjs";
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

/**
 * One stored string as one display line, or undefined when nothing is left. Terminal escape
 * sequences, control and format characters, and secrets are removed.
 */
export function cleanText(value) {
  if (typeof value !== "string") return undefined;
  const line = redactAndClean(stripVTControlCharacters(value))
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
  return safeId(id) ? `agent-loop batch resume --batch ${id}` : undefined;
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

async function decisionEntry({ runsRoot, batchId, batchState, view }) {
  const { decision } = view;
  if (!isJsonObject(decision)) return undefined;
  const id = cleanText(decision.id);
  if (decision.state === "answered") {
    return { id, state: "answered", answer: cleanText(decision.answer?.option) };
  }
  if (decision.state !== "pending") return { id, state: "malformed" };
  const read = await readDecision(runsRoot, batchId, decision.id);
  if (!read?.ok) return { id, state: "malformed" };
  const { options, recommended } = read.decision;
  const answerable =
    view.status === "needs-owner" &&
    ANSWER_OPTIONS.has(recommended) &&
    safeId(batchId) &&
    safeId(decision.id);
  return {
    id,
    state: "pending",
    reason: cleanText(read.decision.reason),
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
    const view = await readLoopView({ ...context, id: context.batchId, issue });
    if (view === null) return null;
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
      decision: await decisionEntry({ ...context, view }),
    };
  } catch {
    return { key, state: "unreadable" };
  }
}

async function batchSnapshot(runsRoot, name, alive, repoName) {
  const id = cleanText(name) ?? "unnamed";
  try {
    let manifest = await readManifest(runsRoot, name);
    if (manifest === null) return null;
    let stale = false;
    if (
      manifest.status === "running" &&
      !(await supervisorLive({ paths: batchPaths(runsRoot), batchId: name, alive }))
    ) {
      // The supervisor can store its final status and drop its lease between the two reads.
      manifest = (await readManifest(runsRoot, name)) ?? manifest;
      stale = manifest.status === "running";
    }
    const state = stale ? "stale" : (cleanText(manifest.status) ?? "unknown");
    const items = list(manifest.items).filter(isJsonObject);
    const issues = list(manifest.issues);
    const keys = (Array.isArray(manifest.items) ? items.map((item) => item.key) : issues).filter(
      (key) => typeof key === "string" || Number.isInteger(key),
    );
    const context = {
      runsRoot,
      batchId: name,
      batchState: state,
      manifest: { items, settings: manifest.settings },
      runnable: new Set(Array.isArray(manifest.issues) ? issues : keys),
      skipped: new Map(
        list(manifest.skipped)
          .filter(isJsonObject)
          .map((loop) => [loop.key, loop]),
      ),
      alive,
    };
    const loops = await mapInBatches(keys, READ_BATCH_SIZE, (key) => loopSnapshot(context, key));
    return {
      id,
      repo: await repoName(manifest.repo),
      state,
      createdAt: cleanText(manifest.createdAt),
      pauseReason: cleanText(manifest.pauseReason),
      overlapGroups: list(manifest.overlapGroups).length || undefined,
      loops: loops.filter((loop) => loop !== null),
    };
  } catch {
    return { id, state: "unreadable", loops: [] };
  }
}

const RESUME_OR_ABORT = {
  interrupted:
    "in its work tree, add --resume-interrupted to the next agent-loop role dispatch, or end the run with agent-loop role abort --reason",
  stale:
    "in its work tree, run agent-loop role dispatch with --resume-interrupted twice (the first call only marks the run interrupted), or end the run with agent-loop role abort --reason",
};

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
    if (state.lifecycle === "dispatched") {
      // The dispatch process holds the lock for the whole turn.
      const { held } = await readLockHolder(join(dir, "state.lock"), undefined, alive);
      if (!held) {
        // The turn can end between the two reads.
        state = (await readState(stateFile)) ?? state;
        stale = state.lifecycle === "dispatched";
      }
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
      next: Object.hasOwn(RESUME_OR_ABORT, lifecycle) ? RESUME_OR_ABORT[lifecycle] : undefined,
      startedAt: cleanText(list(state.turns)[0]?.at ?? state.lastDispatch?.at),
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
