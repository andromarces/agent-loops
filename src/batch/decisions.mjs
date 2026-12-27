// Owner decisions of one batch (adr/0110-release-batch-slots-on-owner-decisions.md decisions 1
// to 4). A decision records the reason, the evidence, the options, and the recommendation. An
// answer is an exclusive file bound to one decision, so two answers cannot both win. Every
// malformed record fails closed.
import { randomUUID } from "node:crypto";
import { isFullSha } from "../lib/git-sha.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { sha256 } from "../lib/hash.mjs";
import { logInfo, logWarn } from "../lib/log.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import { redactAndClean } from "../lib/redact.mjs";
import { NOTIFY_MAX_CHARS } from "./notifier.mjs";
import {
  batchPaths,
  createExclusive,
  readLoop,
  readManifest,
  readStoreText,
  releaseClaim,
  updateLoop,
} from "./store.mjs";

/** The fixed options of a decision that recovery can resume. `resume` is the recommendation. */
export const DECISION_OPTIONS = [
  { key: "resume", label: "Resume the loop after the owner resolves the state" },
  { key: "abandon", label: "Stop the loop as failed and keep its work tree" },
];
/** The options of a loop whose step count cannot be proven, so no resume option relaunches. */
export const UNVERIFIED_STEPS_OPTIONS = [
  { key: "abandon", label: "Stop the loop as failed and keep its work tree", recommended: true },
  { key: "skip", label: "Stop the loop as skipped and keep its work tree" },
];
const RECOMMENDED_OPTION = "resume";
/** The failure reason of a loop that the owner abandons. */
export const ABANDON_REASON = "owner-abandoned";
/** The reason of a loop that a changed main work tree stopped during its last worker turn. */
export const MAIN_WORK_TREE_CHANGED_REASON = "main-work-tree-changed";

/**
 * The failure reason of an abandoned loop. A main work tree change stop keeps the abort reason that
 * the stop recorded, so abandoning it ends the loop as the failure it was.
 */
export function abandonReasonFor(reason) {
  return reason === MAIN_WORK_TREE_CHANGED_REASON ? "aborted" : ABANDON_REASON;
}
/** The skip reason of a loop that the owner stops as skipped. */
export const SKIP_REASON = "owner-skipped";

const OPERATION_KEYS = new Set(["resume", "abandon", "skip"]);

/** The options of a decision for `reason`. An unprovable step count offers no resume option. */
export function optionsForReason(reason) {
  return reason === "unverified-steps" ? UNVERIFIED_STEPS_OPTIONS : DECISION_OPTIONS;
}

/** The recommended key of an option list. */
export function recommendedOf(options) {
  return options.find((option) => option.recommended)?.key ?? options[0]?.key ?? null;
}

// A step after which `resume` cannot pass its stop, so `abandon` is recommended.
const onlyAbandon = (step) => ({ step, abandon: true });

// The commits of HEAD stay on a new branch, then HEAD moves to the head of the pull request.
const resetToPull = ({ path, branch }, number) =>
  `In ${path}, commit any changes and run \`git branch ${branch}-kept\`. Then run \`git fetch origin refs/pull/${number}/head\` and \`git reset --keep FETCH_HEAD\`.`;

const mergeCommit = ({ path }, sha) =>
  `In ${path}, run \`git merge ${sha}\`. Commit changed files first if Git asks. Resolve any conflict and commit.`;

const detach = ({ path, issue, detachedHead }) =>
  `In ${path}, run \`git branch kept-${issue}\` if HEAD holds a commit to keep. Then run \`git checkout --detach ${detachedHead}\`.`;

const noClaim = "No manual step gives this batch the claim again.";

const closedPullRequestStop = onlyAbandon(
  "No manual step passes this stop, because a closed pull request of the branch stops the loop too. Answer `abandon`, which keeps the work tree.",
);

// One entry for each needs-owner reason of reconciliation, work tree verification, the claim
// checks, and the held session stop (ADR 0370).
const RESUME_STEPS = [
  [
    /^the recorded work tree (is missing|identity changed)$/,
    ({ home }) =>
      home === undefined
        ? onlyAbandon("The checkpoint holds no work tree path. Answer `abandon`.")
        : `Move the original work tree back to ${home}. Move any other folder there away first. If the original is deleted, answer \`abandon\`.`,
  ],
  [
    /^the work tree read failed: /,
    ({ path }) =>
      `In ${path}, run \`git rev-parse --abbrev-ref HEAD\`, \`git rev-parse HEAD\`, and \`git status --porcelain\`. Repair the error of the command that fails.`,
  ],
  [
    /^(the recorded head is not checked out|the recorded branch is not checked out|another branch is checked out in the work tree)$/,
    (context) =>
      context.detachedHead === null
        ? `In ${context.path}, finish or abort any rebase. If HEAD is detached, run \`git branch ${context.branch}-kept\`. Run \`git checkout ${context.branch}\`. If you made that branch, run \`git merge ${context.branch}-kept\`.`
        : detach(context),
  ],
  [
    /^the work tree status could not be read$/,
    ({ path }) =>
      `In ${path}, run \`git status --porcelain --untracked-files=all\` and repair its error.`,
  ],
  [
    /^the work tree (is not clean|holds uncommitted changes)$/,
    // A push moves the head of a pull request item, which its frozen head then refuses.
    ({ path, branch, pullItem }) =>
      pullItem
        ? `In ${path}, abort any merge or rebase. Then run \`git stash push --include-untracked\`.`
        : `In ${path}, run \`git add -A\`, \`git commit -m kept-work\`, and \`git push origin ${branch}\`. To leave the changes out, run \`git stash push --include-untracked\` instead.`,
  ],
  [
    /does not descend from the base commit recorded at work-tree creation$/,
    (context) => mergeCommit(context, context.base),
  ],
  [
    /does not descend from the recorded pull request head$/,
    (context) => mergeCommit(context, context.head),
  ],
  [
    /does not descend from the last head ([0-9a-f]+) that the loop recorded$/,
    (context, [, last]) => mergeCommit(context, last),
  ],
  [
    /^the ancestry of the work tree head could not be read$/,
    ({ path, base, head, pullItem }) => {
      const needed = pullItem ? head : base;
      return isFullSha(needed)
        ? `In ${path}, run \`git fetch origin ${needed}\`, then \`git merge-base --is-ancestor ${needed} HEAD\`, and repair any error. If Git cannot get that commit, answer \`abandon\`.`
        : onlyAbandon("The checkpoint holds no full base commit. Answer `abandon`.");
    },
  ],
  [
    /^the local commit count could not be read$/,
    ({ path, branch }) =>
      `In ${path}, run \`git fetch origin\`. Run \`gh pr list --head ${branch} --state merged\`. For each number N there, run \`git fetch origin refs/pull/N/head\`.`,
  ],
  [
    /^pull request (\d+) is merged with another head$/,
    (context, [, number]) => resetToPull(context, number),
  ],
  [
    /^the merged pull request head lacks a local commit$/,
    (context) =>
      context.recorded === null
        ? `${resetToPull(context, "N")} Read N from \`gh pr list --head ${context.branch} --state merged\`.`
        : resetToPull(context, context.recorded),
  ],
  [
    /^the local head differs from the head of pull request (\d+)$/,
    (context, [, number]) => resetToPull(context, number),
  ],
  [
    /^the remote branch could not be read$/,
    ({ path, branch }) =>
      `In ${path}, run \`git fetch origin ${branch}\` and repair its error. If origin lacks the branch, run \`git push origin ${branch}\`.`,
  ],
  [
    /^(the remote branch head differs from the local head|pull request \d+ names another head)$/,
    ({ path, branch, pullItem }) => {
      // FETCH_HEAD holds the remote head also in a clone that tracks only the base branch.
      const merge = `In ${path}, run \`git fetch origin ${branch}\` and \`git merge FETCH_HEAD\`. Resolve any conflict and commit.`;
      return pullItem ? merge : `${merge} Then run \`git push origin ${branch}\`.`;
    },
  ],
  [
    /^the remote branch is absent and/,
    ({ path, branch }) => `In ${path}, run \`git push origin ${branch}\`.`,
  ],
  [
    /^the read of pull request (\d+) /,
    ({ path }, [, number]) =>
      `In ${path}, run \`gh pr view ${number}\` and repair its error. If the pull request no longer exists, answer \`abandon\`.`,
  ],
  [
    /^the pull request list read /,
    ({ path, branch }) =>
      `In ${path}, run \`gh pr list --head ${branch} --state all\` and repair its error.`,
  ],
  [
    /^the issue read /,
    ({ path, issue }) =>
      `In ${path}, run \`gh issue view ${issue}\` and repair its error. If the issue no longer exists, answer \`abandon\`.`,
  ],
  [
    /^the transcript (?:declares|records undeclared) pull request (\d+), and the read does not find it$/,
    ({ path, branch }, [, number]) =>
      `In ${path}, run \`gh pr view ${number} --json headRefName\` and repair its error. If it names another branch than ${branch}, answer \`abandon\`.`,
  ],
  [
    /^pull request (\d+) is closed without a merge$/,
    ({ path, pullItem }, [, number]) => {
      const reopen = `In ${path}, run \`gh pr reopen ${number}\`. If origin lacks its head branch, push it first. If GitHub refuses, answer \`abandon\`.`;
      return pullItem
        ? reopen
        : `${reopen} If the next stop names a fork or a second pull request, answer \`abandon\`.`;
    },
  ],
  [
    /head moved: the frozen head is (\S+), the current head is (\S+)$/,
    ({ path, branch, foreign }, [, frozen, current]) =>
      foreign || !isFullSha(frozen)
        ? onlyAbandon("No manual step on origin restores this pull request head. Answer `abandon`.")
        : `In ${path}, run \`git fetch origin ${branch}\` and \`git push origin ${current}:refs/heads/${branch}-kept\`. Then run \`git push --force-with-lease=${branch}:${current} origin ${frozen}:refs/heads/${branch}\`.`,
  ],
  [
    /^pull request (\d+) targets another base branch$/,
    ({ path, target }, [, number]) => `In ${path}, run \`gh pr edit ${number} --base ${target}\`.`,
  ],
  [/^the pull request comes from a fork$/, () => closedPullRequestStop],
  [/^more than one open pull request names the branch$/, () => closedPullRequestStop],
  [
    /^the issue is closed by pull request (\d+) of another branch$/,
    ({ path, issue }, [, number]) =>
      `In ${path}, remove the link of pull request ${number} to issue ${issue}. Run \`gh issue reopen ${issue}\` if the issue is closed. If \`gh issue view ${issue} --json closedByPullRequestsReferences\` still names it, answer \`abandon\`.`,
  ],
  [
    /^the issue is closed and no pull request of this branch is merged$/,
    ({ path, issue }) => `In ${path}, run \`gh issue reopen ${issue}\`.`,
  ],
  [
    /^the claim is not held by this batch$/,
    () =>
      onlyAbandon(
        `${noClaim} If the evidence names a claim read error, repair it and answer \`resume\`. Otherwise answer \`abandon\`.`,
      ),
  ],
  [
    /^the claim (is held by another batch|could not be read)$/,
    () => onlyAbandon(`${noClaim} Answer \`abandon\`, which keeps the work tree.`),
  ],
  [
    /^the claim could not be read: /,
    () => "Repair the claim file read error that the reason names.",
  ],
  [
    /^process (\d+) holds a role session of this loop$/,
    (_context, [, pid]) => `Wait until process ${pid} ends. Then answer \`resume\`.`,
  ],
  [
    /^the held session check could not run$/,
    () => "Repair the process list read on this host. Then answer `resume`.",
  ],
];

/**
 * The manual step that `resume` needs first for `reason`, and whether only `abandon` can work.
 * Null for a reason of another source. Each view calls it when it renders, so a decision stores no
 * step. `loop` is the loop checkpoint, and `base` is the base branch of the batch (ADR 0370).
 * @returns {{ step: string, abandon: boolean } | null}
 */
export function resumeAdviceOf(reason, loop = null, { base = "<base-branch>" } = {}) {
  for (const [pattern, render] of RESUME_STEPS) {
    const match = String(reason).match(pattern);
    if (match === null) continue;
    const workTree = loop?.workTree ?? {};
    const advice = render(
      {
        path: workTree.path ?? "the work tree",
        home: workTree.canonicalPath ?? workTree.path,
        branch: workTree.branch ?? loop?.branch ?? "<branch>",
        base: workTree.base,
        head: loop?.head,
        detachedHead: workTree.detached === true ? workTree.head : null,
        recorded: loop?.pr ?? loop?.prUndeclared ?? null,
        issue: loop?.issue,
        pullItem: loop?.kind === "pr",
        foreign: loop?.foreign === true,
        target: base,
      },
      match,
    );
    const { step, abandon = false } = typeof advice === "string" ? { step: advice } : advice;
    return { step: redactAndClean(step), abandon };
  }
  return null;
}

const cut = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

// The notifier cuts a long text at its end. The reason and the step are shortened instead, so the
// answer command stays whole.
function noticeText({ head, reason, tail, step }) {
  const lead = step === null ? "" : "\nBefore resume: ";
  const budget = NOTIFY_MAX_CHARS - head.length - tail.length - lead.length;
  const stepLength = step?.length ?? 0;
  const shownReason = cut(
    redactAndClean(reason),
    Math.max(Math.floor(budget / 2), budget - stepLength),
  );
  const shownStep = step === null ? "" : cut(step, budget - shownReason.length);
  return `${head}${shownReason}${tail}${lead}${shownStep}`;
}

const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
const ITEM_KEY = /^(?:pr|task)-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const isItemKey = (value) => (Number.isInteger(value) && value >= 1) || ITEM_KEY.test(value);

/**
 * The id of one decision state. The batch, issue, attempt, and a short reason hash keep it unique
 * across batches and stable across a resume of the same state.
 */
export function newDecisionId(batchId, issue, attempt, reason) {
  const prefix = typeof issue === "number" ? "issue" : "item";
  return `${batchId}-${prefix}-${issue}-${attempt}-${sha256(String(reason)).slice(0, 8)}`;
}

function decisionProblem(value, id, batchId) {
  if (!isJsonObject(value)) return "the decision is not a JSON object";
  if (value.id !== id) return "the decision id does not match its file";
  if (value.batchId !== batchId) return "the decision names another batch";
  if (!isItemKey(value.issue)) return "the decision has no issue";
  if (!Number.isInteger(value.attempt) || value.attempt < 0) {
    return "the decision has no attempt";
  }
  if (!nonEmpty(value.reason)) return "the decision has no reason";
  if (value.evidence !== null && typeof value.evidence !== "string") {
    return "the decision has unreadable evidence";
  }
  if (!Array.isArray(value.options) || value.options.length < 2) {
    return "the decision lists fewer than two options";
  }
  const keys = new Set();
  for (const option of value.options) {
    if (!isJsonObject(option) || !nonEmpty(option.key) || !nonEmpty(option.label)) {
      return "the decision holds a malformed option";
    }
    if (keys.has(option.key)) return "the decision repeats an option key";
    keys.add(option.key);
  }
  if (!keys.has(value.recommended)) return "the decision names no listed recommendation";
  return null;
}

function answerProblem(value, decisionId, batchId, options = null, issue = null) {
  if (!isJsonObject(value)) return "the answer is not a JSON object";
  if (value.decisionId !== decisionId) return "the answer names another decision";
  if (value.batchId !== batchId) return "the answer names another batch";
  if (!isItemKey(value.issue)) return "the answer has no issue";
  if (issue !== null && value.issue !== issue) return "the answer names another issue";
  if (!nonEmpty(value.option)) return "the answer names no option";
  if (options !== null && !options.includes(value.option)) {
    return `the answer names an unlisted option: ${value.option}`;
  }
  return null;
}

/** Reads one decision. Returns null when it is missing and a refusal object when it is malformed. */
export async function readDecision(runsRoot, batchId, decisionId) {
  const file = batchPaths(runsRoot).decision(batchId, decisionId);
  const text = await readStoreText(file);
  if (text === null) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: `the decision is not valid JSON: ${file}` };
  }
  const problem = decisionProblem(value, decisionId, batchId);
  return problem === null ? { ok: true, decision: value } : { ok: false, reason: problem };
}

/**
 * Reads one answer. Returns null when it is missing and a refusal object when it is malformed.
 * `options` and `issue` bind the answer to the decision that lists it.
 */
export async function readAnswer(runsRoot, batchId, decisionId, options = null, issue = null) {
  const file = batchPaths(runsRoot).answer(batchId, decisionId);
  const text = await readStoreText(file);
  if (text === null) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: `the answer is not valid JSON: ${file}` };
  }
  const problem = answerProblem(value, decisionId, batchId, options, issue);
  return problem === null ? { ok: true, answer: value } : { ok: false, reason: problem };
}

/**
 * Creates one pending decision with an exclusive create and no overwrite. A repeated create of the
 * same id returns the existing record and writes nothing, not even a temporary file. Returns
 * `{ created, decision }`, or `{ created: false, decision: null, error }` for an unreadable file.
 */
export async function createDecision({
  runsRoot,
  batchId,
  id,
  issue,
  attempt,
  reason,
  evidence = null,
  options = DECISION_OPTIONS,
  recommended = RECOMMENDED_OPTION,
}) {
  const record = {
    id,
    batchId,
    issue,
    attempt,
    reason,
    evidence,
    options,
    recommended,
    createdAt: new Date().toISOString(),
  };
  const problem = decisionProblem(record, id, batchId);
  if (problem !== null) throw new Error(problem);
  const existing = await readDecision(runsRoot, batchId, id);
  if (existing !== null && existing.ok) return { created: false, decision: existing.decision };
  if (existing !== null && !existing.ok) {
    return { created: false, decision: null, error: existing.reason };
  }
  const file = batchPaths(runsRoot).decision(batchId, id);
  const created = await createExclusive(file, `${JSON.stringify(record, null, 2)}\n`);
  if (created) return { created: true, decision: record };
  const raced = await readDecision(runsRoot, batchId, id);
  if (raced !== null && raced.ok) return { created: false, decision: raced.decision };
  return {
    created: false,
    decision: null,
    error: raced?.reason ?? `the decision record is missing: ${file}`,
  };
}

/**
 * Answers one decision with one listed option. The answer file is created exclusively, so exactly
 * one contender wins. A refusal writes nothing. The loop checkpoint update is best effort, and a
 * resume applies a recorded answer that the checkpoint does not show.
 * @returns {Promise<{ ok: true, answer: object } | { ok: false, usage?: boolean, reason: string }>}
 */
export async function answerDecision({ runsRoot, batchId, decisionId, option }) {
  const manifest = await readManifest(runsRoot, batchId);
  if (manifest === null) {
    return { ok: false, usage: true, reason: `No batch ${batchId}.` };
  }
  const read = await readDecision(runsRoot, batchId, decisionId);
  if (read === null) {
    return { ok: false, usage: true, reason: `No decision ${decisionId} in batch ${batchId}.` };
  }
  if (!read.ok) return { ok: false, reason: read.reason };
  const keys = read.decision.options.map((entry) => entry.key);
  if (!keys.includes(option) || !OPERATION_KEYS.has(option)) {
    return {
      ok: false,
      usage: true,
      reason: `Option ${option} is not one of: ${keys.join(", ")}.`,
    };
  }
  const existing = await readAnswer(runsRoot, batchId, decisionId, keys, read.decision.issue);
  if (existing !== null && !existing.ok) return { ok: false, reason: existing.reason };
  if (existing !== null) {
    return { ok: false, usage: true, reason: `Decision ${decisionId} is already answered.` };
  }
  const loop = await readLoop(runsRoot, batchId, read.decision.issue);
  if (loop === null) {
    return { ok: false, reason: `The loop of decision ${decisionId} has no checkpoint.` };
  }
  if (loop.decision !== decisionId || loop.status !== "needs-owner") {
    return { ok: false, usage: true, reason: `Decision ${decisionId} is already answered.` };
  }

  const answer = {
    decisionId,
    batchId,
    issue: read.decision.issue,
    option,
    createdAt: new Date().toISOString(),
  };
  const created = await createExclusive(
    batchPaths(runsRoot).answer(batchId, decisionId),
    `${JSON.stringify(answer, null, 2)}\n`,
  );
  if (!created) {
    return { ok: false, usage: true, reason: `Decision ${decisionId} is already answered.` };
  }

  const live =
    typeof loop.pid === "number" &&
    (await ownerAlive({ pid: loop.pid, startTime: loop.startTime }));
  if (live) {
    logInfo(`decision ${decisionId}: answered with ${option}, applied after the process ends`);
    return { ok: true, answer };
  }

  try {
    await updateLoop(runsRoot, batchId, read.decision.issue, (current) => {
      if (current.decision !== decisionId || current.status !== "needs-owner") return undefined;
      if (option === "abandon") {
        return {
          ...current,
          status: "failed",
          reason: abandonReasonFor(read.decision.reason),
          decisionAnswer: option,
        };
      }
      if (option === "skip") {
        return {
          ...current,
          status: "skipped",
          skipReason: SKIP_REASON,
          reason: "the owner stopped the loop",
          decisionAnswer: option,
        };
      }
      return {
        ...current,
        status: "queued",
        reason: null,
        skipReason: null,
        decisionAnswer: option,
      };
    });
    if (option === "abandon" || option === "skip") {
      await releaseClaim(runsRoot, manifest.repoKey, read.decision.issue, { batchId });
    }
  } catch (err) {
    logWarn(
      `decision ${decisionId}: the answer is recorded. The loop update follows on resume: ${err?.message ?? err}`,
    );
  }
  logInfo(`decision ${decisionId}: answered with ${option}`);
  return { ok: true, answer };
}

/** The comma-joined option keys of a decision, or of the default options when it is unreadable. */
function optionKeysOf(decision) {
  return (decision?.options ?? DECISION_OPTIONS).map((option) => option.key).join(", ");
}

const decisionOptions = (decision) => decision.options.map((option) => option.key);

/**
 * The owner-decision lifecycle of one batch: a stop creates or reuses the pending decision, and an
 * answer applies to its loop. Every dependency is explicit, so the lifecycle holds no supervisor
 * closure. `changeLoop` writes one loop checkpoint, `notify` sends one event, and `loopOf` reads the
 * in-memory loop that `changeLoop` stored.
 */
export function createOwnerDecisions({
  runsRoot,
  batchId,
  repoKey,
  base,
  pending,
  changeLoop,
  notify,
  loopOf,
}) {
  /**
   * Moves one loop to `needs-owner` with its pending decision and releases its slot. A later stop
   * with the same reason and attempt reuses an unanswered decision; an applied answer creates a new
   * id. A malformed decision file keeps the loop pending with the refusal as its reason. Returns
   * whether this call created the decision.
   */
  const markNeedsOwner = async (issue, reason, { evidence = null, extra = {} } = {}) => {
    const current = await readLoop(runsRoot, batchId, issue);
    const attempt = Number.isInteger(current?.attempts) ? current.attempts : 0;
    let decisionId = null;
    let created = false;
    const options = optionsForReason(reason);
    const advice = resumeAdviceOf(reason, { ...current, ...extra }, { base });
    const recommended = advice?.abandon ? "abandon" : recommendedOf(options);

    if (typeof current?.decision === "string") {
      const existing = await readDecision(runsRoot, batchId, current.decision);
      if (
        existing !== null &&
        existing.ok &&
        existing.decision.reason === reason &&
        existing.decision.attempt === attempt
      ) {
        const answer = await readAnswer(
          runsRoot,
          batchId,
          current.decision,
          decisionOptions(existing.decision),
          issue,
        );
        const applied = current.decisionAnswer != null;
        if (answer === null || !applied) decisionId = current.decision;
      }
    }
    if (decisionId === null) {
      let idForState = newDecisionId(batchId, issue, attempt, reason);
      const existingAtId = await readDecision(runsRoot, batchId, idForState);
      if (existingAtId !== null && !existingAtId.ok) {
        const refusal = `the decision file is unreadable: ${existingAtId.reason}`;
        logWarn(`issue ${issue}: ${refusal}`);
        await changeLoop(issue, {
          status: "needs-owner",
          reason: refusal,
          skipReason: null,
          decision: idForState,
          ...extra,
        });
        pending.add(issue);
        return false;
      }
      if (existingAtId !== null && existingAtId.ok) {
        const sameState =
          existingAtId.decision.reason === reason && existingAtId.decision.attempt === attempt;
        const answer = await readAnswer(
          runsRoot,
          batchId,
          idForState,
          decisionOptions(existingAtId.decision),
          issue,
        );
        if (sameState && answer === null) {
          decisionId = idForState;
        } else {
          idForState = `${idForState}-${randomUUID().slice(0, 8)}`;
        }
      }
      if (decisionId === null) {
        const result = await createDecision({
          runsRoot,
          batchId,
          id: idForState,
          issue,
          attempt,
          reason,
          evidence,
          options,
          recommended,
        });
        if (result.decision === null) {
          const refusal = `the decision file is unreadable: ${result.error ?? idForState}`;
          logWarn(`issue ${issue}: ${refusal}`);
          await changeLoop(issue, {
            status: "needs-owner",
            reason: refusal,
            skipReason: null,
            decision: idForState,
            ...extra,
          });
          pending.add(issue);
          return false;
        }
        decisionId = result.decision.id;
        created = result.created;
      }
    }
    // A recorded live process keeps its pid and stamp, so a later resume re-checks it first.
    await changeLoop(issue, {
      status: "needs-owner",
      reason,
      skipReason: null,
      decision: decisionId,
      ...(created ? { decisionAnswer: null } : {}),
      ...extra,
    });
    pending.add(issue);
    if (created) {
      logInfo(`issue ${issue}: decision ${decisionId} created (${reason})`);
      const read = await readDecision(runsRoot, batchId, decisionId);
      const decision = read?.ok ? read.decision : null;
      await notify({
        kind: "decision",
        title: "Batch decision needed",
        text: noticeText({
          head: `Batch ${batchId} issue ${issue} needs a decision: `,
          reason,
          tail: `. Options: ${optionKeysOf(decision)}. Recommended: ${decision?.recommended ?? recommended}. Answer: agent-loop batch answer --batch ${batchId} --decision ${decisionId} --option <key>`,
          step: advice?.step ?? null,
        }),
      });
    }
    return created;
  };

  /**
   * Applies the recorded answer of one pending decision. `resume` queues the loop and `abandon` or
   * `skip` ends it as terminal and releases its claim. A live loop, a missing or malformed record,
   * and an unknown option leave the loop pending.
   */
  const applyDecisionAnswer = async (issue, current) => {
    if (
      current.pid != null &&
      (await ownerAlive({ pid: current.pid, startTime: current.startTime }))
    ) {
      return { kind: "pending" };
    }
    if (typeof current.decision !== "string") {
      await markNeedsOwner(issue, current.reason ?? "needs-owner", {
        evidence: current.reason ?? null,
        extra: { prUndeclared: current.prUndeclared ?? null },
      });
      return { kind: "pending" };
    }
    const decision = await readDecision(runsRoot, batchId, current.decision);
    if (decision === null || !decision.ok) {
      logWarn(`issue ${issue}: decision ${current.decision} is unreadable. The loop stays pending`);
      return { kind: "malformed" };
    }
    const answer = await readAnswer(
      runsRoot,
      batchId,
      current.decision,
      decisionOptions(decision.decision),
      current.issue,
    );
    if (answer !== null && !answer.ok) {
      logWarn(`issue ${issue}: answer ${current.decision} is unreadable. The loop stays pending`);
      return { kind: "malformed" };
    }
    if (answer === null) return { kind: "pending" };
    const option = answer.answer.option;
    if (option === "resume") {
      await changeLoop(issue, {
        status: "queued",
        reason: null,
        skipReason: null,
        decisionAnswer: option,
      });
      return { kind: "resume", loop: loopOf(issue) };
    }
    if (option === "abandon" || option === "skip") {
      const patch =
        option === "abandon"
          ? {
              status: "failed",
              reason: abandonReasonFor(decision.decision.reason),
              skipReason: null,
            }
          : { status: "skipped", skipReason: SKIP_REASON, reason: "the owner stopped the loop" };
      await changeLoop(issue, { ...patch, decisionAnswer: option });
      await releaseClaim(runsRoot, repoKey, issue, { batchId });
      return { kind: "terminal" };
    }
    logWarn(`issue ${issue}: decision ${current.decision} names an unknown option`);
    return { kind: "malformed" };
  };

  return { markNeedsOwner, applyDecisionAnswer };
}
