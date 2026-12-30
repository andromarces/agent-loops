// The `batch status` read: one stored batch as a status view with its decisions, next action, and
// the live base advance of each open pull request (adr/0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md).
import { ownerAlive } from "../lib/process-identity.mjs";
import { readAnswer, readDecision, resumeAdviceOf } from "./decisions.mjs";
import { batchPaths, listBatches, readLoop, readManifest } from "./store.mjs";
import { loopEntry, queuedLoop } from "./loop-records.mjs";
import { tailText } from "../lib/tail-text.mjs";
import { baseAdvanceOf, repoLocationOf } from "./overlap.mjs";
import { trialMergeNotRunOf, trialMergeSkippedGroupsOf } from "./trial-merge.mjs";

async function decisionView(runsRoot, batchId, loop, base) {
  if (typeof loop.decision !== "string") return null;
  const read = await readDecision(runsRoot, batchId, loop.decision, loop.issue);
  if (read === null) {
    return { id: loop.decision, state: "malformed", error: "the decision file is missing" };
  }
  if (!read.ok) {
    return { id: loop.decision, state: "malformed", error: read.reason };
  }
  const { decision } = read;
  // Rendered here, so a decision of an earlier version gets the step too.
  const advice = resumeAdviceOf(decision.reason, loop, { base, evidence: decision.evidence });
  const view = {
    id: decision.id,
    state: "pending",
    reason: decision.reason,
    evidence: decision.evidence,
    ...(advice === null ? {} : { step: advice.step }),
    options: decision.options.map((option) => option.key),
    recommended: advice?.abandon ? "abandon" : decision.recommended,
    answer: null,
  };
  const answer = await readAnswer(
    runsRoot,
    batchId,
    loop.decision,
    decision.options.map((option) => option.key),
    loop.issue,
  );
  if (answer !== null && !answer.ok) {
    return { ...view, state: "malformed", error: answer.reason };
  }
  if (answer !== null) {
    return { ...view, state: "answered", answer: { option: answer.answer.option } };
  }
  return view;
}

/**
 * Reads the base advance of each loop that holds an open pull request and adds it to the loop.
 * A shared path marks the loop as needing combined validation. A failed read reports the reason on
 * that loop only, so the other loops and fields still print.
 */
async function addBaseAdvances(loops, { gh, repo }) {
  let location = null;
  const readLocation = async () => {
    if (location !== null) return location;
    const resolved = await repoLocationOf(gh, repo);
    if (resolved === null) {
      throw new Error("the repository name read named no readable owner, name, and host");
    }
    location = resolved;
    return location;
  };
  for (const loop of loops) {
    const pr = Number.isInteger(loop.pr) ? loop.pr : loop.prUndeclared;
    if (!Number.isInteger(pr)) continue;
    try {
      const advance = await baseAdvanceOf({ gh, repo, readLocation, pr });
      if (advance === null) continue;
      loop.baseAdvanced = advance;
      if (advance.overlappingPaths.length > 0) loop.needsCombinedValidation = true;
    } catch (err) {
      loop.baseAdvanceError = err?.message ?? String(err);
    }
  }
}

/** The next action of a loop that needs its owner, or null when no named action exists. */
function nextActionOf(loop) {
  if (loop.status !== "needs-owner" || loop.reason !== "pr-head-unresolved") return null;
  const pr = loop.pr ?? loop.prUndeclared ?? null;
  if (pr == null) {
    return `compare branch ${loop.branch} with the reviewed commit, then merge or resume. The pull request number is not recorded`;
  }
  return `compare pull request ${pr} head with the reviewed commit, then merge or resume`;
}

/**
 * The status view of one item of a batch, without the live GitHub reads, or null when the manifest
 * names no record for the item. A running loop whose owner is gone reads `stale`. With
 * `supervisorGone`, a running loop with no pid reads `stale` too, because the supervisor was its
 * only owner.
 */
export async function readLoopView({
  runsRoot,
  id,
  manifest,
  issue,
  runnable,
  skipped,
  alive = ownerAlive,
  supervisorGone = false,
}) {
  if (!runnable.has(issue)) {
    const skippedLoop = skipped.get(issue);
    if (skippedLoop === undefined) return null;
    return {
      ...loopEntry(skippedLoop),
      decision: null,
      blockingIssues: [],
      requiredMerges: [],
      nextAction: null,
    };
  }
  const loop = await readLoop(runsRoot, id, issue);
  if (loop === null) {
    const item = (manifest.items ?? []).find((entry) => entry.key === issue);
    if (item === undefined) return null;
    return {
      ...loopEntry(queuedLoop(batchPaths(runsRoot), id, item, manifest.settings?.maxSteps ?? 0)),
      decision: null,
      blockingIssues: [],
      requiredMerges: [],
      nextAction: "batch resume",
    };
  }
  const waitDetails = {
    decision: await decisionView(runsRoot, id, loop, manifest.base),
    blockingIssues: Array.isArray(loop.blockingIssues) ? loop.blockingIssues : [],
    requiredMerges: loop.status === "waiting" ? (loop.blockingIssues ?? []) : [],
  };
  if (loop.status === "running" && (loop.pid != null || supervisorGone)) {
    const live = loop.pid != null && (await alive({ pid: loop.pid, startTime: loop.startTime }));
    return {
      ...loopEntry(loop),
      ...waitDetails,
      status: live ? "running" : "stale",
      nextAction: live ? null : "batch resume",
    };
  }
  return { ...loopEntry(loop), ...waitDetails, nextAction: nextActionOf(loop) };
}

/** Reads one batch for `batch status`. A live-owner checkpoint that is gone reads `stale`. */
export async function readBatchStatus({ runsRoot, id, gh = null }) {
  const manifest = await readManifest(runsRoot, id);
  if (manifest === null) throw Object.assign(new Error(`No batch ${id}.`), { usage: true });
  const loops = [];
  const skipped = new Map((manifest.skipped ?? []).map((loop) => [loop.key, loop]));
  const keys = Array.isArray(manifest.items)
    ? manifest.items.map((item) => item.key)
    : manifest.issues;
  const runnable = new Set(manifest.issues);
  for (const issue of keys) {
    const view = await readLoopView({ runsRoot, id, manifest, issue, runnable, skipped });
    if (view !== null) loops.push(view);
  }
  if (gh !== null) await addBaseAdvances(loops, { gh, repo: manifest.repo });
  const trialMergeNotRun = trialMergeNotRunOf({
    settings: manifest.settings,
    status: manifest.status,
    trialMergeGroups: manifest.trialMergeGroups,
    overlapGroups: manifest.overlapGroups ?? [],
    loops,
  });
  const trialMergeSkippedGroups = trialMergeSkippedGroupsOf({
    settings: manifest.settings,
    status: manifest.status,
    overlapGroups: manifest.overlapGroups ?? [],
    loops,
  });
  const view = { ...manifest };
  delete view.trialMergeNotRun;
  delete view.trialMergeSkippedGroups;
  return {
    ...view,
    ...(trialMergeNotRun === null ? {} : { trialMergeNotRun }),
    ...(trialMergeSkippedGroups.length === 0 ? {} : { trialMergeSkippedGroups }),
    overlapGroups: manifest.overlapGroups ?? [],
    overlapIncomplete: manifest.overlapIncomplete ?? [],
    completion: {
      status: manifest.status,
      // A partial loop means the batch reached an end state without delivering every item, so it
      // never reads as complete (adr/0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md).
      complete:
        ["completed", "failed"].includes(manifest.status) &&
        !loops.some((loop) => loop.partial === true),
    },
    loops,
  };
}

const PATH_LIMIT = 20;
const TAIL_LIMIT = 2000;
const TAIL_TOTAL_LIMIT = 8000;

function copyWithoutTaskText(record) {
  if (record === null || typeof record !== "object") return record;
  const next = { ...record };
  delete next.task;
  delete next.taskText;
  delete next.taskOverride;
  delete next.text;
  return next;
}

function boundList(record, field, totalField) {
  if (record === null || typeof record !== "object") return record;
  if (!Array.isArray(record[field])) return { ...record };
  return {
    ...record,
    [field]: record[field].slice(0, PATH_LIMIT),
    [totalField]: record[field].length,
  };
}

function compactStatusLoop(loop) {
  const next = copyWithoutTaskText(loop);
  if (next === null || typeof next !== "object" || next.baseAdvanced === null) return next;
  if (typeof next.baseAdvanced !== "object") return next;
  return {
    ...next,
    baseAdvanced: boundList(next.baseAdvanced, "overlappingPaths", "overlappingPathsTotal"),
  };
}

function compactTrialGroup(group, tailLimit) {
  if (group === null || typeof group !== "object") return group;
  const next = boundList(group, "paths", "pathsTotal");
  if (next.trialMerge === null || typeof next.trialMerge !== "object") return next;
  const trialMerge = { ...next.trialMerge };
  if (Array.isArray(trialMerge.merges)) {
    trialMerge.merges = trialMerge.merges.map((merge) =>
      boundList(merge, "conflicts", "conflictsTotal"),
    );
  }
  const tail = trialMerge.notPassed?.tail;
  if (typeof tail === "string") {
    // The end of command output holds its failure summary.
    trialMerge.notPassed = {
      ...trialMerge.notPassed,
      tail: tailText(tail, tailLimit),
      tailTotal: tail.length,
    };
  }
  return { ...next, trialMerge };
}

/**
 * The compact `batch status --batch <id>` view omits `items`, task text, and
 * `settings.taskTemplate`. It bounds each path list to 20 entries, and adds the total sibling. Each
 * `trialMerge.notPassed.tail` keeps its last 2000 characters, or an equal share of 8000 if that is
 * smaller, and adds `tailTotal`.
 */
export function compactBatchStatus(view) {
  if (view === null || typeof view !== "object") return view;
  const next = { ...view };
  delete next.items;
  if (next.settings !== null && typeof next.settings === "object") {
    const settings = { ...next.settings };
    delete settings.taskTemplate;
    next.settings = settings;
  }
  if (Array.isArray(next.loops)) next.loops = next.loops.map(compactStatusLoop);
  if (Array.isArray(next.skipped)) next.skipped = next.skipped.map(copyWithoutTaskText);
  if (Array.isArray(next.overlapGroups)) {
    next.overlapGroups = next.overlapGroups.map((group) => boundList(group, "paths", "pathsTotal"));
  }
  if (Array.isArray(next.trialMergeGroups)) {
    const tails = next.trialMergeGroups.filter(
      (group) => typeof group?.trialMerge?.notPassed?.tail === "string",
    ).length;
    const tailLimit = Math.min(TAIL_LIMIT, Math.floor(TAIL_TOTAL_LIMIT / tails));
    next.trialMergeGroups = next.trialMergeGroups.map((group) =>
      compactTrialGroup(group, tailLimit),
    );
  }
  return next;
}

/** The compact loop entry of a printed batch start or resume summary, without task text. */
export function compactSummary(summary) {
  if (summary === null || typeof summary !== "object") return summary;
  if (!Array.isArray(summary.loops)) return summary;
  return { ...summary, loops: summary.loops.map(copyWithoutTaskText) };
}

function loopCounts(loops) {
  const counts = {};
  for (const loop of loops) {
    const status = loop?.status;
    if (typeof status !== "string") continue;
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

/**
 * The compact no-id `batch status` list: one entry per stored batch, newest first, with loop
 * status counts from `readBatchStatus` and no GitHub read. An unreadable checkpoint keeps its
 * entry with the read error in `error`.
 */
export async function listBatchStatuses(runsRoot) {
  const manifests = await listBatches(runsRoot);
  const entries = [];
  for (const manifest of manifests) {
    const base = { id: manifest.id, status: manifest.status, createdAt: manifest.createdAt };
    try {
      const view = await readBatchStatus({ runsRoot, id: manifest.id });
      entries.push({ ...base, loops: loopCounts(view.loops) });
    } catch (err) {
      entries.push({ ...base, loops: {}, error: err?.message ?? String(err) });
    }
  }
  return entries;
}
