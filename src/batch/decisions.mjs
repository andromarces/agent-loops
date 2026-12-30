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
import { itemKind, itemLabel } from "./items.mjs";
import { NOTIFY_MAX_CHARS } from "./notifier.mjs";
import {
  batchPaths,
  createExclusive,
  readLoop,
  readManifest,
  readStoreText,
  releaseOwnClaim,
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

// A step names the state that `resume` needs. A backticked command in a step reads state, or
// fetches into FETCH_HEAD, so it loses no work from any state that gives the reason (ADR 0370).
const mustContain = ({ path, branch }, sha) =>
  `Branch ${branch} in ${path} must contain commit ${sha}. Finish any merge or rebase there, and keep every uncommitted file. Then merge ${sha} into that branch.`;

const keepLocal = ({ path }) =>
  `Keep every local commit and uncommitted file of ${path} on another branch.`;

const setToPullHead = (context, number) =>
  `${keepLocal(context)} Then set ${context.branch} to the head of pull request ${number}, which \`git fetch origin refs/pull/${number}/head\` brings.`;

// A missing or foreign claim stops the loop. No manual step gives the claim back (ADR 0299, ADR 0371).
const claimStep = onlyAbandon(
  "This batch does not hold the claim, and no manual step gives it back. Push nothing. Answer `abandon`, which keeps the work tree.",
);

const forkStop = onlyAbandon(
  "No step merges a fork pull request, and a closed one stops the loop too. Answer `abandon`, which keeps the work tree.",
);

// The evidence that reconciliation gives for an absent branch with pull requests.
const PULL_STATES =
  /^pull request \d+ is [A-Z]+(?: from a fork)?(?:; pull request \d+ is [A-Z]+(?: from a fork)?)*$/;

// A merged pull request stops no resume. One other can stay, open and of this repository.
function absentBranchStep({ path, branch, evidence }) {
  if (!PULL_STATES.test(evidence)) {
    return `Check each pull request that \`gh pr list --head ${branch} --state all\` names. If an unmerged one comes from a fork, answer \`abandon\`. Otherwise push ${branch} from ${path} to origin, and reopen one closed pull request. Each other one must be merged, so answer \`abandon\` if its change does not belong in its base, or GitHub refuses.`;
  }
  const unmerged = evidence.split("; ").filter((state) => !state.includes(" is MERGED"));
  if (unmerged.some((state) => state.endsWith(" from a fork"))) {
    return onlyAbandon(
      `A fork pull request of ${branch} stops the loop after a push too. Answer \`abandon\`, which keeps the work tree.`,
    );
  }
  const push = `Push ${branch} from ${path} to origin`;
  if (unmerged.length === 0) {
    return `Each pull request of ${branch} is merged. ${push}, so origin holds it again.`;
  }
  if (unmerged.length > 1) {
    return `${push}, and leave one unmerged pull request of it open. Merge each extra one, after a reopen if it is closed, only if its change belongs in its base. If GitHub refuses, or a change does not belong there, answer \`abandon\`.`;
  }
  const [, number, state] = unmerged[0].match(/^pull request (\d+) is ([A-Z]+)/);
  return state === "CLOSED"
    ? `${push} again, then reopen pull request ${number} on GitHub. If GitHub refuses the reopen, answer \`abandon\`.`
    : `${push}, so origin holds the head of pull request ${number} again.`;
}

// One entry for each needs-owner reason of reconciliation, work tree verification, the claim
// checks, and the held session stop. An entry recommends `abandon` only when no state that gives its
// reason can pass after a manual step (ADR 0370).
const RESUME_STEPS = [
  [
    /^the recorded work tree (is missing|identity changed)$/,
    ({ home }) =>
      home === undefined
        ? onlyAbandon("The checkpoint holds no work tree path. Answer `abandon`.")
        : `Move the original work tree back to ${home}. Move any other folder there elsewhere, and delete nothing. If the original is deleted, answer \`abandon\`.`,
  ],
  [
    /^the work tree read failed: /,
    ({ path }) =>
      `Git must read the branch, head, and status of ${path}. Repair the Git error that the reason holds.`,
  ],
  [
    /^(the recorded head is not checked out|the recorded branch is not checked out|another branch is checked out in the work tree)$/,
    ({ path, branch, detachedHead }) =>
      detachedHead === null
        ? `${path} must have branch ${branch} checked out, with no rebase in progress. Keep every uncommitted file, and keep each commit of the present HEAD on a branch. Then check out ${branch}, and merge into it each commit that the loop work needs.`
        : `${path} must have commit ${detachedHead} checked out with a detached HEAD. Keep every uncommitted file, and keep each commit of the present HEAD on a branch. Then check out that commit.`,
  ],
  [
    /^the work tree status could not be read$/,
    ({ path }) =>
      `\`git status --porcelain --untracked-files=all\` must answer in ${path}. Repair its error.`,
  ],
  [
    /^the work tree (is not clean|holds uncommitted changes)$/,
    // A push moves the head of a pull request item, which its frozen head then refuses.
    ({ path, branch, pullItem }) =>
      pullItem
        ? `First save every change of ${path} outside that work tree, with each conflict resolution included. \`git status --porcelain --untracked-files=all\` lists them. Then leave it clean at its present head. Push nothing.`
        : `Commit every change of ${path} on branch ${branch}, with any merge or conflict finished first. \`git status --porcelain --untracked-files=all\` lists them. Then push ${branch} to origin, with no force.`,
  ],
  [
    /does not descend from the base commit recorded at work-tree creation$/,
    (context) => mustContain(context, context.created),
  ],
  [
    /does not descend from the recorded pull request head$/,
    (context) => mustContain(context, context.head),
  ],
  [
    /does not descend from the last head ([0-9a-f]+) that the loop recorded$/,
    (context, [, last]) => mustContain(context, last),
  ],
  [
    /^the ancestry of the work tree head could not be read$/,
    ({ path, branch, created, head, pullItem, evidence }) => {
      const needed = pullItem ? head : created;
      if (!isFullSha(needed)) {
        // Only the proof of uncommitted edits needs the commit here, so a clean tree passes.
        const clean = pullItem
          ? `Save every change of ${path} outside that work tree, push nothing, and leave it clean at its present head.`
          : `Commit every change of ${path} on branch ${branch}, and push ${branch} to origin with no force.`;
        return `The checkpoint holds no full base commit, so uncommitted edits stay unproven. ${clean} If \`resume\` stops here again, answer \`abandon\`.`;
      }
      const last = evidence.match(/^the last recorded head is ([0-9a-f]+)$/)?.[1];
      const commits =
        last === undefined || last === needed
          ? `commit ${needed}`
          : `commit ${needed} and commit ${last}`;
      return `The repository of ${path} must hold ${commits}. Get each missing commit back and repair any Git error there, or answer \`abandon\`.`;
    },
  ],
  [
    /^the local commit count could not be read$/,
    ({ path, branch }) =>
      `The repository of ${path} must hold the head of origin/${branch} and of each merged pull request of ${branch}. \`gh pr list --head ${branch} --state merged\` names them, and \`git fetch origin refs/pull/N/head\` brings one.`,
  ],
  [
    /^pull request (\d+) is merged with another head$/,
    (context, [, number]) => setToPullHead(context, number),
  ],
  [
    /^the merged pull request head lacks a local commit$/,
    (context) => {
      const { branch, recorded } = context;
      const step = `${keepLocal(context)} Then set ${branch} to the head of a merged pull request of ${branch}. \`gh pr list --head ${branch} --state merged\` names each one. \`git fetch origin refs/pull/N/head\` brings that head, where N is its number.`;
      return recorded === null ? step : `${step} If pull request ${recorded} is merged, use it.`;
    },
  ],
  [
    /^the local head differs from the head of pull request (\d+)$/,
    (context, [, number]) => setToPullHead(context, number),
  ],
  [
    /^the remote branch could not be read$/,
    ({ path, branch, head, pullItem }) => {
      const fetch = `A fetch of branch ${branch} from origin must succeed in ${path}.`;
      return pullItem
        ? `${fetch} Repair the access to origin. If origin lacks ${branch}, restore it there at commit ${head}, the frozen pull request head. Answer \`abandon\` if the branch cannot be restored.`
        : `${fetch} If origin lacks ${branch}, check the pull requests that \`gh pr list --head ${branch} --state all\` names. Push ${branch}, then reopen a closed one. Answer \`abandon\` if an unmerged one comes from a fork, or GitHub refuses.`;
    },
  ],
  [
    /^(the remote branch head differs from the local head|pull request \d+ names another head)$/,
    ({ path, branch, pullItem }) =>
      pullItem
        ? `Branch ${branch} in ${path} must contain the head of origin/${branch}. Finish any merge or rebase there, then merge that head into ${branch}. Push nothing, because a push moves the frozen pull request head.`
        : `Branch ${branch} in ${path} must contain the head of origin/${branch}, and origin must then hold the local head. Finish any merge or rebase there. Then merge the origin head into ${branch}, and push ${branch} with no force.`,
  ],
  [/^the remote branch is absent and/, absentBranchStep],
  [
    /^the read of pull request (\d+) /,
    ({ path }, [, number]) =>
      `\`gh pr view ${number}\` must answer in ${path}. Repair GitHub access. If the pull request no longer exists, answer \`abandon\`.`,
  ],
  [
    /^the pull request list read /,
    ({ path, branch }) =>
      `\`gh pr list --head ${branch} --state all\` must answer in ${path}. Repair GitHub access.`,
  ],
  [
    /^the issue read /,
    ({ path, issue }) =>
      `\`gh issue view ${issue}\` must answer in ${path}. Repair GitHub access. If the issue no longer exists, answer \`abandon\`.`,
  ],
  [
    /^the transcript (?:declares|records undeclared) pull request (\d+), and the read does not find it$/,
    ({ path, branch }, [, number]) =>
      `The pull request list of branch ${branch} must hold pull request ${number}. \`gh pr view ${number} --json headRefName\` in ${path} names its branch. Repair GitHub access if a read fails. Answer \`abandon\` if it names another branch.`,
  ],
  [
    /^pull request (\d+) is closed without a merge$/,
    ({ pullItem }, [, number]) => {
      const reopen = `Pull request ${number} must be open again. Restore its head branch on GitHub if GitHub offers that, then reopen it there. If GitHub refuses, answer \`abandon\`.`;
      return pullItem ? reopen : `${reopen} If the next stop names a fork, answer \`abandon\`.`;
    },
  ],
  [
    /^pull request (\d+) head moved: the frozen head is (\S+), the current head is (\S+)$/,
    (context, [, number, frozen, current]) => {
      const { path, branch } = context;
      const restart = `remove that work tree, rename branch ${branch}, and start a new batch for pull request ${number} at its current head.`;
      if (!isFullSha(frozen)) {
        return onlyAbandon(
          `The checkpoint holds no full frozen head, so this loop cannot resume. Answer \`abandon\`. Save the work of ${path}, ${restart}`,
        );
      }
      // A review-only item pushes nothing, so its own push condition is never true.
      return `\`resume\` passes once the head of pull request ${number} is commit ${frozen} again. Its author can restore it, and so can a push with no force if the branch owner agrees. \`resume\` also passes if commit ${current} is this loop's own push. Then keep every local commit and uncommitted file of ${path} on another branch, and set ${branch} to commit ${current}. If another writer moved the head and it stays there, or \`resume\` stops here again, answer \`abandon\`. Then save the work, ${restart}`;
    },
  ],
  [
    /^pull request (\d+) targets another base branch$/,
    ({ target }, [, number]) =>
      `Pull request ${number} must target branch ${target}. Change its base branch on GitHub.`,
  ],
  [/^the pull request comes from a fork$/, () => forkStop],
  [
    /^more than one open pull request names the branch$/,
    ({ branch }) =>
      `\`resume\` needs one open pull request of ${branch}, and none closed without a merge. Merge each extra one only if it comes from this repository and its change belongs in its base. Otherwise answer \`abandon\`, because a close stops the loop too.`,
  ],
  [
    /^the issue is closed by pull request (\d+) of another branch$/,
    ({ issue }, [, number]) =>
      `Issue ${issue} must be open with no closing link to pull request ${number}. Remove that link, and reopen the issue if it is closed. If the issue still lists pull request ${number}, answer \`abandon\`.`,
  ],
  [
    /^the issue is closed and no pull request of this branch is merged$/,
    ({ issue }) => `Issue ${issue} must be open. Reopen it on GitHub.`,
  ],
  [
    /^the claim is not held by this batch$/,
    // The late claim check gives this reason for a read error too, and its evidence names it.
    (context) =>
      context.evidence.startsWith("the claim could not be read: ")
        ? "Repair the claim file read error that the evidence names, then answer `resume`."
        : claimStep,
  ],
  [/^the claim (is held by another batch|could not be read)$/, () => claimStep],
  [
    /^the claim could not be read: /,
    () => "Repair the claim file read error that the reason names, then answer `resume`.",
  ],
  [
    /^process (\d+) holds a role session of this loop$/,
    (_context, [, pid]) => `Wait until process ${pid} ends. Then answer \`resume\`.`,
  ],
  [
    /^the held session check could not run$/,
    ({ transcript, evidence }) =>
      evidence === "the transcript could not be read"
        ? `Repair the transcript read of ${transcript ?? "this loop"}. Then answer \`resume\`.`
        : "Repair the process list read on this host. Then answer `resume`.",
  ],
];

/**
 * The state that `resume` needs first for `reason`, and whether only `abandon` can work. Null for a
 * reason of another source. Each view calls it when it renders, so a decision stores no step.
 * `loop` is the loop checkpoint, `base` is the base branch of the batch, and `evidence` is the
 * evidence of the decision (ADR 0370).
 * @returns {{ step: string, abandon: boolean } | null}
 */
export function resumeAdviceOf(reason, loop = null, { base = "<base-branch>", evidence } = {}) {
  for (const [pattern, render] of RESUME_STEPS) {
    const match = String(reason).match(pattern);
    if (match === null) continue;
    const workTree = loop?.workTree ?? {};
    const advice = render(
      {
        path: workTree.path ?? "the work tree",
        home: workTree.canonicalPath ?? workTree.path,
        branch: workTree.branch ?? loop?.branch ?? "<branch>",
        created: workTree.base,
        head: loop?.head,
        detachedHead: workTree.detached === true ? workTree.head : null,
        recorded: loop?.pr ?? loop?.prUndeclared ?? null,
        issue: loop?.issue,
        pullItem: loop?.kind === "pr",
        target: base,
        transcript: loop?.transcript ?? null,
        evidence: String(evidence ?? ""),
      },
      match,
    );
    const { step, abandon = false } = typeof advice === "string" ? { step: advice } : advice;
    // Each step says when to answer `abandon`, also where its entry names only the state to reach.
    const full = step.includes("`abandon`")
      ? step
      : `${step} Answer \`abandon\` if you cannot reach that state.`;
    return { step: redactAndClean(full), abandon };
  }
  return null;
}

const cut = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

// The room that the reason and the step keep before the head and the option list are cut too.
const MIN_DETAIL_CHARS = 80;

/**
 * The notification of one decision. The notifier cuts a long text at its end, so every part but the
 * answer command is shortened to fit. The head and the option list stay whole while the reason and
 * the step keep MIN_DETAIL_CHARS.
 */
export function decisionNoticeText({
  batchId,
  issue,
  decisionId,
  reason,
  options,
  recommended,
  step,
}) {
  const command = `Answer: agent-loop batch answer --batch ${batchId} --decision ${decisionId} --option <key>`;
  const parts = {
    head: `Batch ${batchId} ${itemLabel(issue)} needs a decision: `,
    reason: redactAndClean(reason),
    tail: `. Options: ${options}. Recommended: ${recommended}. `,
    step: step === null ? "" : `\nBefore resume: ${step}`,
  };
  let room = NOTIFY_MAX_CHARS - command.length;
  const detailRoom = room - parts.head.length - parts.tail.length;
  let keys = Object.keys(parts);
  if (detailRoom >= MIN_DETAIL_CHARS) {
    keys = ["reason", "step"];
    room = detailRoom;
  }
  // The shortest part takes its share first, so its unused room goes to the longer parts.
  keys
    .sort((a, b) => parts[a].length - parts[b].length)
    .forEach((key, index) => {
      parts[key] = cut(parts[key], Math.floor(room / (keys.length - index)));
      room -= parts[key].length;
    });
  return `${parts.head}${parts.reason}${parts.tail}${command}${parts.step}`;
}

const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
const ITEM_KEY = /^(?:pr|task)-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const isItemKey = (value) => (Number.isInteger(value) && value >= 1) || ITEM_KEY.test(value);

/**
 * The id of one decision state. The batch, issue, attempt, and a short reason hash keep it unique
 * across batches and stable across a resume of the same state.
 */
export function newDecisionId(batchId, issue, attempt, reason) {
  return `${decisionIdHead(batchId, issue)}${attempt}-${sha256(String(reason)).slice(0, 8)}`;
}

/** The start of a decision id, up to the attempt. It names one item of one batch. */
function decisionIdHead(batchId, item) {
  return `${batchId}-${typeof item === "number" ? "issue" : "item"}-${item}-`;
}

function decisionProblem(value, id, batchId, item = null) {
  if (!isJsonObject(value)) return "the decision is not a JSON object";
  if (value.id !== id) return "the decision id does not match its file";
  if (value.batchId !== batchId) return "the decision names another batch";
  if (!isItemKey(value.issue)) return `the decision has no ${itemKind(item)}`;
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
  if (!isItemKey(value.issue)) return `the answer has no ${itemKind(issue)}`;
  if (issue !== null && value.issue !== issue) {
    return `the answer names another ${itemKind(issue)}`;
  }
  if (!nonEmpty(value.option)) return "the answer names no option";
  if (options !== null && !options.includes(value.option)) {
    return `the answer names an unlisted option: ${value.option}`;
  }
  return null;
}

/**
 * Reads one decision. Returns null when it is missing and a refusal object when it is malformed.
 * `item` is the item that the caller expects, and it only names the kind in a refusal.
 */
export async function readDecision(runsRoot, batchId, decisionId, item = null) {
  const file = batchPaths(runsRoot).decision(batchId, decisionId);
  const text = await readStoreText(file);
  if (text === null) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: `the decision is not valid JSON: ${file}` };
  }
  const problem = decisionProblem(value, decisionId, batchId, item);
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
  taskDigest = null,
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
    ...(taskDigest === null ? {} : { taskDigest }),
    createdAt: new Date().toISOString(),
  };
  const problem = decisionProblem(record, id, batchId);
  if (problem !== null) throw new Error(problem);
  const existing = await readDecision(runsRoot, batchId, id, issue);
  if (existing !== null && existing.ok) return { created: false, decision: existing.decision };
  if (existing !== null && !existing.ok) {
    return { created: false, decision: null, error: existing.reason };
  }
  const file = batchPaths(runsRoot).decision(batchId, id);
  const created = await createExclusive(file, `${JSON.stringify(record, null, 2)}\n`);
  if (created) return { created: true, decision: record };
  const raced = await readDecision(runsRoot, batchId, id, issue);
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
  // The item only names the kind in a refusal of a record that holds no item key.
  const item = manifest.issues?.find((key) => decisionId.startsWith(decisionIdHead(batchId, key)));
  const read = await readDecision(runsRoot, batchId, decisionId, item);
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
    const changed = await updateLoop(runsRoot, batchId, read.decision.issue, (current) => {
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
    if (changed && (option === "abandon" || option === "skip")) {
      // The guarded release keeps a claim of a live supervisor, and that supervisor can release it
      // at its next poll or at its end. If the answer lands after that, the next `batch resume`
      // can release it. This call can release a dead process claim at once.
      await releaseOwnClaim(runsRoot, manifest.repoKey, read.decision.issue, batchId);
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
  base,
  pending,
  changeLoop,
  notify,
  loopOf,
  releaseOwnClaim = async () => false,
}) {
  /**
   * Moves one loop to `needs-owner` with its pending decision and releases its slot. A later stop
   * with the same reason and attempt reuses an unanswered decision; an applied answer creates a new
   * id. A malformed decision file keeps the loop pending with the refusal as its reason. Returns
   * whether this call created the decision.
   */
  const markNeedsOwner = async (
    issue,
    reason,
    {
      evidence = null,
      extra = {},
      preserveStopped = false,
      beforeWrite = null,
      taskDigest = null,
    } = {},
  ) => {
    const current = await readLoop(runsRoot, batchId, issue);
    // A stored stop needs no decision. The locked write below still decides a later stop.
    if (preserveStopped && current?.status === "stopped") {
      await changeLoop(issue, {}, { preserveStopped });
      return false;
    }
    const attempt = Number.isInteger(current?.attempts) ? current.attempts : 0;
    let decisionId = null;
    let created = false;
    const options = optionsForReason(reason);
    const advice = resumeAdviceOf(reason, { ...current, ...extra }, { base, evidence });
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
      const existingAtId = await readDecision(runsRoot, batchId, idForState, issue);
      if (existingAtId !== null && !existingAtId.ok) {
        const refusal = `the decision file is unreadable: ${existingAtId.reason}`;
        logWarn(`${itemLabel(issue)}: ${refusal}`);
        await changeLoop(
          issue,
          {
            status: "needs-owner",
            reason: refusal,
            skipReason: null,
            decision: idForState,
            ...extra,
          },
          { preserveStopped, beforeWrite },
        );
        if (preserveStopped && loopOf(issue)?.status === "stopped") return false;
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
          ...(taskDigest === null ? {} : { taskDigest }),
        });
        if (result.decision === null) {
          const refusal = `the decision file is unreadable: ${result.error ?? idForState}`;
          logWarn(`${itemLabel(issue)}: ${refusal}`);
          await changeLoop(
            issue,
            {
              status: "needs-owner",
              reason: refusal,
              skipReason: null,
              decision: idForState,
              ...extra,
            },
            { preserveStopped, beforeWrite },
          );
          if (preserveStopped && loopOf(issue)?.status === "stopped") return false;
          pending.add(issue);
          return false;
        }
        decisionId = result.decision.id;
        created = result.created;
      }
    }
    // A recorded live process keeps its pid and stamp, so a later resume re-checks it first.
    await changeLoop(
      issue,
      {
        status: "needs-owner",
        reason,
        skipReason: null,
        decision: decisionId,
        ...(created ? { decisionAnswer: null } : {}),
        ...extra,
      },
      { preserveStopped, beforeWrite },
    );
    if (preserveStopped && loopOf(issue)?.status === "stopped") return false;
    pending.add(issue);
    if (created) {
      logInfo(`${itemLabel(issue)}: decision ${decisionId} created (${reason})`);
      const read = await readDecision(runsRoot, batchId, decisionId);
      const decision = read?.ok ? read.decision : null;
      await notify({
        kind: "decision",
        title: "Batch decision needed",
        text: decisionNoticeText({
          batchId,
          issue,
          decisionId,
          reason,
          options: optionKeysOf(decision),
          recommended: decision?.recommended ?? recommended,
          step: advice?.step ?? null,
        }),
      });
    }
    return created;
  };

  /**
   * Applies the recorded answer of one pending decision. `resume` queues the loop, and `abandon` or
   * `skip` ends it as terminal and requests its claim release, which `releaseOwnClaim` decides. A
   * live loop, a missing or malformed record, and an unknown option leave the loop pending. A
   * stored stop wins, and the answer makes no release request.
   */
  const applyDecisionAnswer = async (issue, current) => {
    const stopped = () => loopOf(issue)?.status === "stopped";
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
        preserveStopped: true,
      });
      return { kind: stopped() ? "terminal" : "pending" };
    }
    const decision = await readDecision(runsRoot, batchId, current.decision);
    if (decision === null || !decision.ok) {
      logWarn(
        `${itemLabel(issue)}: decision ${current.decision} is unreadable. The loop stays pending`,
      );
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
      logWarn(
        `${itemLabel(issue)}: answer ${current.decision} is unreadable. The loop stays pending`,
      );
      return { kind: "malformed" };
    }
    if (answer === null) return { kind: "pending" };
    const option = answer.answer.option;
    if (option === "resume") {
      await changeLoop(
        issue,
        {
          status: "queued",
          reason: null,
          skipReason: null,
          decisionAnswer: option,
        },
        { preserveStopped: true },
      );
      if (stopped()) return { kind: "terminal" };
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
      await changeLoop(issue, { ...patch, decisionAnswer: option }, { preserveStopped: true });
      if (stopped()) return { kind: "terminal" };
      await releaseOwnClaim(issue);
      return { kind: "terminal" };
    }
    logWarn(`${itemLabel(issue)}: decision ${current.decision} names an unknown option`);
    return { kind: "malformed" };
  };

  return { markNeedsOwner, applyDecisionAnswer };
}
