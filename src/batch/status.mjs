// The `batch status` read: one stored batch as a status view with its decisions, next action, and
// the live base advance of each open pull request (adr/0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md).
import { ownerAlive } from "../lib/process-identity.mjs";
import { readAnswer, readDecision, resumeAdviceOf } from "./decisions.mjs";
import { batchPaths, readLoop, readManifest } from "./store.mjs";
import { loopEntry, queuedLoop } from "./loop-records.mjs";
import { baseAdvanceOf, repoLocationOf } from "./overlap.mjs";
import { trialMergeNotRunOf, trialMergeSkippedGroupsOf } from "./trial-merge.mjs";

async function decisionView(runsRoot, batchId, loop, base) {
  if (typeof loop.decision !== "string") return null;
  const read = await readDecision(runsRoot, batchId, loop.decision);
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
