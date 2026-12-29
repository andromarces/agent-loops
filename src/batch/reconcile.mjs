// Reconciliation of an uncertain GitHub write before any repeat (ADR 0106 decision 11). The batch
// never force-pushes, resets, merges, or deletes a branch to make a state fit; an ambiguous state
// stops the loop as needs-owner.
import { validateAction } from "../contracts/orchestrator-action.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { isFullSha } from "../lib/git-sha.mjs";
import { canonicalPath } from "../lib/canonical-path.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import { redactEnvSecrets } from "../lib/redact.mjs";
import { readGhJson } from "./gh-read.mjs";
import { isSetupRetry } from "./loop-records.mjs";
import { stepsUsedFromData, transcriptExitFromData } from "./steps.mjs";
import { readFile } from "node:fs/promises";
import {
  commitsAhead,
  fetchBranchArgs,
  git as gitRead,
  gitFailureDetail,
  identityEqual,
  isAncestor,
  isFailedRead,
  pathIdentity,
  readWorkTreeGitState,
} from "./git.mjs";

const asGit = (deps) => deps.git ?? gitRead;

async function ghJson(gh, args, cwd, label) {
  try {
    return await readGhJson(gh, args, cwd);
  } catch (err) {
    if (err?.kind === "json") throw new Error(`${label} returned unreadable JSON`);
    if (err?.kind === "empty") throw new Error(`${label} failed: no reply`);
    if (err?.kind === "status" && (err.reply?.stderr ?? "").trim() === "") {
      throw new Error(`${label} failed: no reply`);
    }
    throw new Error(`${label} failed: ${err?.message ?? err}`);
  }
}

const owner = (reason) => ({ status: "needs-owner", reason, pr: null });
const UNCOMMITTED = "the work tree holds uncommitted changes";
const STATUS_UNREAD = "the work tree status could not be read";
const UNREAD_ANCESTRY = "the ancestry of the work tree head could not be read";

/**
 * The reason that the work tree head does not prove the recorded base, or null when it does.
 * An unreadable base or ancestry read is separate from a proven non-descendant.
 */
async function baseAncestryReason(
  workTree,
  head,
  git,
  notDescendant = "the work tree head does not descend from the base commit recorded at work-tree creation",
) {
  const baseCommit = workTree.base;
  if (!isFullSha(baseCommit)) return UNREAD_ANCESTRY;
  if (head === baseCommit) return null;
  const ancestry = await git(["merge-base", "--is-ancestor", baseCommit, head], workTree.path);
  if (ancestry.timedOut === true || (ancestry.exitCode !== 1 && isFailedRead(ancestry))) {
    return UNREAD_ANCESTRY;
  }
  if (ancestry.exitCode !== 0) return notDescendant;
  return null;
}

// The success of a merged pull request, or null when no merged head matches the local branch.
async function mergedOutcome(merged, workTree, git) {
  for (const pull of merged) {
    const ahead = await commitsAhead(pull.headRefOid, workTree.branch, workTree.path, {
      runner: git,
    });
    if (ahead === null) return owner("the local commit count could not be read");
    if (ahead === 0) {
      return { status: "succeeded", reason: null, pr: pull.number };
    }
  }
  return null;
}

/**
 * The work-tree heads that this loop's own transcript recorded for a worker or reviewer turn.
 * `data` is the already-parsed transcript, or undefined to read the recorded file.
 */
async function readRecordedHeads(loop, data) {
  if (data === undefined) {
    if (typeof loop.transcript !== "string") return [];
    try {
      data = JSON.parse(await readFile(loop.transcript, "utf8"));
    } catch {
      return [];
    }
  }
  if (!isJsonObject(data) || !Array.isArray(data.events)) return [];
  const heads = [];
  for (const event of data.events) {
    if (event?.type !== "result") continue;
    for (const head of [event.result?.workTree?.head, event.result?.reviewed?.head]) {
      if (typeof head === "string") heads.push(head);
    }
  }
  return heads;
}

// True when the last attempt segment ends inside a worker turn: no worker result and no other
// action follows its `run_worker` action.
function workerTurnInProgress(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "continued") return false;
    if (event?.type === "result" && event.role === "worker") return false;
    if (event?.type === "action") return event.action?.action === "run_worker";
  }
  return false;
}

// A value that the runtime does not write makes the transcript unfit as proof. An absent error or
// head is valid.
function holdsMalformedProof({ error, events }) {
  if (error !== undefined && error !== null && typeof error !== "string") return true;
  return events.some((event) => {
    if (event?.type === "action") {
      return event.action?.action === "run_worker" && !validateAction(event.action).ok;
    }
    if (event?.type !== "result" || !["worker", "reviewer"].includes(event.role)) return false;
    return [event.result?.workTree?.head, event.result?.reviewed?.head].some(
      (head) => head !== undefined && !isFullSha(head),
    );
  });
}

/**
 * The ownership proof for the leftover work of a killed attempt (ADR 0370). Null means that the
 * rule does not apply. No transcript is supplied, the attempt recorded its end, or another
 * kept-edits record holds. Otherwise `proven` says whether an interrupted worker turn of this loop
 * explains the work. A `review-only` or foreign item is never proven. `reason` names a head that
 * left the recorded history.
 */
async function interruptedTurn({ loop, head, data, git, canonical, headsOf }) {
  if (
    !isJsonObject(data) ||
    loop.taskReplacementStopped === true ||
    loop.workerRefusalEditsKept === true
  ) {
    return null;
  }
  const exit = transcriptExitFromData(data);
  if (exit.ok && exit.proven) return null;
  const unproven = { proven: false, reason: null };
  // An unreadable recorded end proves nothing. Neither does an item with no worker turn of its own.
  if (!exit.ok || loop.mode === "review-only" || loop.foreign === true) return unproven;
  const { path, base, canonicalPath: recordedPath } = loop.workTree;
  const interrupted =
    Number.isInteger(loop.pid) &&
    !(await ownerAlive({ pid: loop.pid, startTime: loop.startTime })) &&
    stepsUsedFromData(data).segments === loop.attempts &&
    typeof data.cwd === "string" &&
    (await canonical(data.cwd)) === recordedPath &&
    workerTurnInProgress(data.events) &&
    !holdsMalformedProof(data);
  if (!interrupted) return unproven;
  let reason =
    loop.kind === "pr"
      ? await baseAncestryReason(
          { path, base: loop.head },
          head,
          git,
          "the work tree head does not descend from the recorded pull request head",
        )
      : await baseAncestryReason({ path, base }, head, git);
  const last = (await headsOf(loop)).at(-1);
  if (reason === null && last !== undefined) {
    reason = await baseAncestryReason(
      { path, base: last },
      head,
      git,
      `the work tree head does not descend from the last head ${last} that the loop recorded`,
    );
  }
  return { proven: reason === null, reason, lastHead: last };
}

/**
 * Reconciles one pull request item against its frozen head. A review-only loop reads no push
 * state. A work loop passes the head check while its local branch matches, or is ahead of, the
 * frozen head.
 */
async function reconcilePullRequest({
  loop,
  repo,
  gh,
  git,
  state,
  headsOf,
  readExplicitStatus,
  proven,
  turnReason,
}) {
  let view;
  try {
    view = await ghJson(
      gh,
      ["pr", "view", String(loop.pr), "--json", "state,headRefOid,headRefName,isCrossRepository"],
      repo,
      `the read of pull request ${loop.pr}`,
    );
    if (!isJsonObject(view) || typeof view.state !== "string") {
      throw new Error(`the read of pull request ${loop.pr} named no state`);
    }
  } catch (err) {
    return owner(err.message);
  }
  if (view.state === "MERGED") {
    if (state.head === view.headRefOid) {
      return { status: "succeeded", reason: null, pr: loop.pr };
    }
    return owner(`pull request ${loop.pr} is merged with another head`);
  }
  if (view.state !== "OPEN") {
    return owner(`pull request ${loop.pr} is closed without a merge`);
  }
  const moved = typeof loop.head === "string" && view.headRefOid !== loop.head;
  if (moved) {
    const recorded = loop.mode === "review-only" ? [] : await headsOf(loop);
    const recordedPush =
      loop.mode !== "review-only" &&
      state.head === view.headRefOid &&
      typeof loop.head === "string" &&
      recorded.includes(view.headRefOid);
    const ancestry = recordedPush
      ? await git(["merge-base", "--is-ancestor", loop.head, state.head], repo)
      : null;
    if (ancestry?.timedOut === true) {
      return owner(UNREAD_ANCESTRY);
    }
    // The interrupted worker turn can have pushed a head between the frozen and the local head.
    const turnHoldsHead = async () =>
      (await isAncestor(loop.head, view.headRefOid, repo, { runner: git })) &&
      (await isAncestor(view.headRefOid, state.head, repo, { runner: git }));
    if (ancestry === null || isFailedRead(ancestry)) {
      if (!(proven || turnReason) || !(await turnHoldsHead())) {
        return owner(
          `pull request ${loop.pr} head moved: the frozen head is ${loop.head}, the current head is ${view.headRefOid}`,
        );
      }
      // This turn misses only an ancestry of the local head, so the stop names it (ADR 0370).
      if (turnReason) return owner(turnReason);
    }
  }
  let keptEditsMark = {};
  if (loop.workerRefusalEditsKept === true) {
    // The explicit read decides dirtiness, so a hidden untracked file still runs the proof.
    const status = await readExplicitStatus(loop.workTree?.path ?? repo);
    if (isFailedRead(status)) {
      return owner(STATUS_UNREAD);
    }
    if (!state.clean || status.stdout !== "") {
      // A moved pull request head refuses an unclean tree, even for the worker's own recorded push.
      if (isFullSha(loop.head) && loop.head !== view.headRefOid) {
        return owner("the work tree is not clean");
      }
      if (state.head !== view.headRefOid) {
        if (!isFullSha(loop.head)) {
          return owner(UNREAD_ANCESTRY);
        }
        const ancestry = await git(["merge-base", "--is-ancestor", loop.head, state.head], repo);
        if (ancestry.timedOut === true || (ancestry.exitCode !== 1 && isFailedRead(ancestry))) {
          return owner(UNREAD_ANCESTRY);
        }
        if (ancestry.exitCode !== 0) {
          return owner("the work tree head does not descend from the recorded pull request head");
        }
      }
      if (loop.taskReplacementStopped !== true) {
        keptEditsMark = { uncommitted: true, uncommittedSource: "worker-refusal" };
      }
    }
  } else if (!state.clean && !proven) {
    return owner("the work tree is not clean");
  }
  if (loop.mode === "review-only") {
    if (state.head !== view.headRefOid) {
      return owner(`the local head differs from the head of pull request ${loop.pr}`);
    }
    return { status: "resume", reason: null, pr: null, ...keptEditsMark };
  }
  const branch = view.headRefName ?? loop.branch;
  const fetched = await git(fetchBranchArgs(branch), repo);
  if (isFailedRead(fetched)) return owner("the remote branch could not be read");
  const remote = await git(
    ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
    repo,
  );
  if (isFailedRead(remote) || remote.stdout === "") {
    return owner("the remote branch could not be read");
  }
  if (state.head !== remote.stdout) {
    const ancestor = await git(["merge-base", "--is-ancestor", remote.stdout, state.head], repo);
    if (ancestor.timedOut === true) {
      return owner(UNREAD_ANCESTRY);
    }
    if (isFailedRead(ancestor)) return owner("the remote branch head differs from the local head");
  }
  return { status: "resume", reason: null, pr: loop.pr, ...keptEditsMark };
}

/**
 * Reads the loop's local and remote state and applies the reconciliation rules.
 * `loop` holds `workTree` (`path`, `canonicalPath`, `dev`, `ino`, `branch`) and `pr` (declared).
 * `transcript` is the already-parsed transcript, or undefined to read the recorded file.
 * @returns {Promise<{ status: "resume" | "succeeded" | "needs-owner", reason: string | null, pr: number | null }>}
 */
async function reconcileLoopCore({
  loop,
  repo,
  base,
  gh,
  deps = {},
  transcript,
  readExplicitStatus,
  readTurn,
  disownTurn,
  onEvidence,
}) {
  const git = asGit(deps);
  const canonical = deps.canonicalPath ?? canonicalPath;
  const headsOf = deps.recordedHeads ?? ((target) => readRecordedHeads(target, transcript));
  const identityOf = deps.pathIdentity ?? pathIdentity;
  const workTree = loop.workTree;
  if (!workTree?.path || typeof workTree.path !== "string") {
    return owner("the recorded work tree is missing");
  }
  const identity = await identityOf(workTree.path);
  if (identity === null) return owner("the recorded work tree is missing");
  if (
    !identityEqual(identity, workTree) ||
    (await canonical(workTree.path)) !== workTree.canonicalPath
  ) {
    return owner("the recorded work tree identity changed");
  }
  let state;
  try {
    const reads = await readWorkTreeGitState(workTree.path, { runner: git });
    const { branch, head, status } = reads;
    if ([branch, head, status].some(isFailedRead)) {
      const canceled = [branch, head, status].find((read) => read.isCanceled && !read.timedOut);
      throw new Error(
        canceled
          ? gitFailureDetail(canceled)
          : branch.stderr || head.stderr || status.stderr || "a Git read failed",
      );
    }
    state = { branch: branch.stdout, head: head.stdout, clean: status.stdout === "" };
  } catch (err) {
    // The message can hold trimmed Git stderr, and the reason reaches the batch report.
    return owner(redactEnvSecrets(`the work tree read failed: ${err.message}`));
  }
  const detached = loop.workTree?.detached === true;
  if (detached ? state.branch !== "HEAD" : state.branch !== workTree.branch) {
    return owner("another branch is checked out in the work tree");
  }
  const turn = await readTurn({ head: state.head, git, canonical, headsOf, data: transcript });
  let proven = turn?.proven === true;
  if (loop.kind === "pr") {
    const options = { loop, repo, gh, git, state, headsOf, readExplicitStatus, proven };
    return reconcilePullRequest({ ...options, turnReason: turn?.reason });
  }

  // A setup failure happens before the first attempt, so this loop's branch was never pushed. Its
  // retry accepts an absent branch only when a successful remote read confirms the ref does not
  // exist. A failed fetch or remote read keeps the normal error handling
  // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
  const retrySetup = isSetupRetry(loop);
  // A loop that reached an attempt with no pull request can also hold no remote branch, because a
  // replacement or another stop ended it before its first push. Its observed base commit and the
  // remote read below decide whether the branch may resume (adr/0228-resume-a-batch-loop-whose-task-was-replaced-before-its-first-push.md).
  const absentAfterAttempt =
    Number.isInteger(loop.attempts) &&
    loop.attempts > 0 &&
    loop.pr == null &&
    loop.prUndeclared == null;
  const fetched = await git(fetchBranchArgs(workTree.branch), repo);
  let remoteReadFailed = isFailedRead(fetched);
  let retryAbsent = false;
  let remoteHead = null;
  let absenceConfirmed = false;
  const readRemoteRef = () =>
    git(["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${workTree.branch}`], repo);
  if (retrySetup) {
    // A failed or timed-out fetch is accepted only when a completed ls-remote confirms absence.
    if (remoteReadFailed) {
      const remote = await readRemoteRef();
      if (remote.timedOut !== true && remote.exitCode === 2 && remote.stdout === "") {
        remoteReadFailed = false;
        retryAbsent = true;
      }
    }
  } else if (absentAfterAttempt) {
    // The new case never reads Git text. A nonzero fetch exit is accepted when the ls-remote
    // confirms absence by its exit code and empty stdout. A timed-out fetch or ls-remote fails
    // the clause.
    if (remoteReadFailed && fetched.timedOut !== true) {
      const remote = await readRemoteRef();
      absenceConfirmed = remote.timedOut !== true && remote.exitCode === 2 && remote.stdout === "";
    }
  }
  if (!remoteReadFailed && !retryAbsent) {
    const head = await git(
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${workTree.branch}`],
      repo,
    );
    // A fetch that succeeded proves the ref should resolve, so a failed read is not an absent
    // branch.
    if (isFailedRead(head)) remoteReadFailed = true;
    else remoteHead = head.stdout === "" ? null : head.stdout;
  }

  let pulls;
  let issue;
  try {
    pulls = await ghJson(
      gh,
      [
        "pr",
        "list",
        "--head",
        workTree.branch,
        "--state",
        "all",
        "--json",
        "number,state,headRefOid,isCrossRepository,baseRefName,mergeCommit",
      ],
      repo,
      "the pull request list read",
    );
    if (!Array.isArray(pulls)) throw new Error("the pull request list read returned no list");
    for (const pull of pulls) {
      if (!isJsonObject(pull) || !Number.isInteger(pull.number) || typeof pull.state !== "string") {
        throw new Error("the pull request list read returned a malformed entry");
      }
    }
    if (loop.kind === "task") {
      issue = { state: "OPEN", closedByPullRequestsReferences: [] };
    } else {
      issue = await ghJson(
        gh,
        ["issue", "view", String(loop.issue), "--json", "state,closedByPullRequestsReferences"],
        repo,
        "the issue read",
      );
      if (!isJsonObject(issue) || typeof issue.state !== "string") {
        throw new Error("the issue read named no state");
      }
    }
  } catch (err) {
    return owner(err.message);
  }

  const details = pulls;
  const recordedPr = loop.pr ?? loop.prUndeclared ?? null;

  if (recordedPr !== null) {
    if (!details.some((pull) => pull.number === recordedPr)) {
      return owner(
        loop.pr !== null
          ? `the transcript declares pull request ${recordedPr}, and the read does not find it`
          : `the transcript records undeclared pull request ${recordedPr}, and the read does not find it`,
      );
    }
  }

  const closed = String(issue.state).toUpperCase() === "CLOSED";
  const references = Array.isArray(issue.closedByPullRequestsReferences)
    ? issue.closedByPullRequestsReferences
    : Array.isArray(issue.closedByPullRequestsReferences?.nodes)
      ? issue.closedByPullRequestsReferences.nodes
      : [];
  const ownNumbers = new Set(details.map((pull) => pull.number));
  if (Number.isInteger(recordedPr)) ownNumbers.add(recordedPr);
  for (const reference of references) {
    if (Number.isInteger(reference?.number) && !ownNumbers.has(reference.number)) {
      return owner(`the issue is closed by pull request ${reference.number} of another branch`);
    }
  }
  const merged = details.filter((pull) => pull.state === "MERGED");
  const open = details.filter((pull) => pull.state === "OPEN");
  const closedUnmerged = details.filter((pull) => pull.state === "CLOSED");
  // An open pull request that the loop did not record makes the killed turn unproven for the whole
  // reconciliation (ADR 0370).
  if (recordedPr !== null && open.some((pull) => pull.number !== recordedPr)) {
    disownTurn();
    proven = false;
  }

  if (loop.kind === "task") {
    if (merged.length > 0) {
      const succeeded = await mergedOutcome(merged, workTree, git);
      if (succeeded !== null) return succeeded;
      return owner("the merged pull request head lacks a local commit");
    }
  }

  if (closed) {
    if (merged.length === 0) {
      return owner("the issue is closed and no pull request of this branch is merged");
    }
    const succeeded = await mergedOutcome(merged, workTree, git);
    if (succeeded !== null) return succeeded;
    return owner("the merged pull request head lacks a local commit");
  }

  // The new case adds a resume only when every clause holds. A loop that a task replacement or a
  // worker model refusal stopped can keep the uncommitted edits of that turn. A loop with a proven
  // killed worker turn keeps them too. Another loop must be clean
  // (adr/0228-resume-a-batch-loop-whose-task-was-replaced-before-its-first-push.md,
  // adr/0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md,
  // adr/0299-keep-the-edits-of-a-refused-worker-turn.md, and
  // adr/0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md).
  if (absenceConfirmed) {
    const keptEdits = loop.taskReplacementStopped === true || loop.workerRefusalEditsKept === true;
    let keptEditsMark = {};
    let resume = pulls.length === 0;
    let reason = null;
    if (pulls.length > 0) {
      const numbers = pulls.map((pull) => pull.number).join(", ");
      reason = `the remote branch is absent and the pull request read finds pull request${pulls.length === 1 ? "" : "s"} ${numbers}`;
      const states = pulls.map(
        (pull) =>
          `pull request ${pull.number} is ${pull.state}${pull.isCrossRepository ? " from a fork" : ""}`,
      );
      onEvidence?.(states.join("; "));
    }
    if (resume) {
      const status = await readExplicitStatus(workTree.path);
      if (isFailedRead(status)) {
        reason = STATUS_UNREAD;
      } else if (!state.clean || status.stdout !== "") {
        if (!keptEdits) reason = proven ? null : (turn?.reason ?? UNCOMMITTED);
        else if (loop.workerRefusalEditsKept === true && loop.taskReplacementStopped !== true) {
          keptEditsMark = { uncommitted: true, uncommittedSource: "worker-refusal" };
        }
      }
    }
    if (resume && reason === null) {
      const ancestryReason = await baseAncestryReason(workTree, state.head, git);
      if (ancestryReason !== null) reason = ancestryReason;
    }
    if (resume && reason === null) {
      return { status: "resume", reason: null, pr: null, ...keptEditsMark };
    }
    return owner(reason ?? "the remote branch could not be read");
  }

  if (remoteReadFailed) {
    return owner("the remote branch could not be read");
  }
  if (closedUnmerged.length > 0) {
    return owner(`pull request ${closedUnmerged[0].number} is closed without a merge`);
  }
  if (open.length > 1) return owner("more than one open pull request names the branch");
  if (open.length === 1) {
    const pull = open[0];
    if (pull.isCrossRepository === true) return owner("the pull request comes from a fork");
    if (pull.baseRefName !== undefined && pull.baseRefName !== base) {
      return owner(`pull request ${pull.number} targets another base branch`);
    }
    // With the interrupted turn proof, the pull request and remote heads can trail local commits.
    const holds = async (sha) =>
      sha === state.head ||
      (proven && (await isAncestor(sha, state.head, workTree.path, { runner: git })));
    if (!(await holds(pull.headRefOid))) {
      return owner(`pull request ${pull.number} names another head`);
    }
    if (!(await holds(remoteHead))) {
      return owner("the remote branch head differs from the local head");
    }
    // A worker model refusal can keep the edits of the refused turn, but only with the same
    // recorded-base ancestry proof as the absent-branch case. The explicit read decides
    // dirtiness (adr/0299-keep-the-edits-of-a-refused-worker-turn.md). Another loop must be clean,
    // unless its killed worker turn is proven
    // (adr/0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md).
    let keptEditsMark = {};
    if (loop.workerRefusalEditsKept === true) {
      const status = await readExplicitStatus(workTree.path);
      if (isFailedRead(status)) {
        return owner(STATUS_UNREAD);
      }
      if (!state.clean || status.stdout !== "") {
        const ancestryReason = await baseAncestryReason(workTree, state.head, git);
        if (ancestryReason !== null) return owner(ancestryReason);
        if (loop.taskReplacementStopped !== true) {
          keptEditsMark = { uncommitted: true, uncommittedSource: "worker-refusal" };
        }
      }
    } else if (!state.clean && !proven) {
      return owner("the work tree is not clean");
    }
    // A loop whose only recorded pull request is undeclared keeps the head compare. A
    // required-check gate for that pull request refuses every finish on an unreadable source.
    if (loop.pr == null && loop.prUndeclared != null) {
      return { status: "resume", reason: null, pr: null, ...keptEditsMark };
    }
    return { status: "resume", reason: null, pr: pull.number, ...keptEditsMark };
  }

  if (remoteHead !== null && remoteHead !== state.head) {
    const ahead = await commitsAhead(remoteHead, state.head, workTree.path, { runner: git });
    const remoteIsAncestor = await isAncestor(remoteHead, state.head, workTree.path, {
      runner: git,
    });
    if (ahead === null) return owner("the local commit count could not be read");
    if (ahead > 0 && remoteIsAncestor) {
      return { status: "resume", reason: null, pr: null };
    }
    return owner("the remote branch head differs from the local head");
  }
  return { status: "resume", reason: null, pr: null };
}

// Reconciles one loop and marks its kept work. `onTurn` gets the interrupted turn proof.
async function markedReconciliation(options, onTurn) {
  let explicitStatus = null;
  const readExplicitStatus = async (path) => {
    explicitStatus ??= await asGit(options.deps ?? {})(
      ["status", "--porcelain", "--untracked-files=all"],
      path,
    );
    return explicitStatus;
  };
  let turn = null;
  const readTurn = async (reads) => {
    turn = await interruptedTurn({ loop: options.loop, ...reads });
    onTurn(turn);
    return turn;
  };
  const disownTurn = () => {
    if (turn !== null) turn = { proven: false, reason: null };
  };
  const result = await reconcileLoopCore({ ...options, readExplicitStatus, readTurn, disownTurn });
  if (result.status !== "resume") return result;
  if (turn !== null) {
    const status = await readExplicitStatus(options.loop.workTree.path);
    if (isFailedRead(status)) return owner(STATUS_UNREAD);
    if (turn.proven) {
      return { ...result, uncommitted: true, uncommittedSource: "interrupted-turn" };
    }
    return status.stdout === "" ? result : owner(turn.reason ?? UNCOMMITTED);
  }
  if (options.loop?.taskReplacementStopped !== true) return result;
  const workTree = options.loop.workTree;
  if (!workTree?.path || typeof workTree.path !== "string") return result;
  const status = await readExplicitStatus(workTree.path);
  if (isFailedRead(status)) return result;
  return status.stdout === "" ? result : { ...result, uncommitted: true };
}

/**
 * Reconciles one loop and marks the kept work of a task-replacement stop or of an interrupted
 * worker turn. A killed attempt with no such proof never resumes over uncommitted changes. The
 * explicit untracked read is independent of `status.showUntrackedFiles`, is read once, and also
 * decides the dirtiness proof of a worker-refusal exception. That exception changes nothing for a
 * pushed branch with no open pull request. `options.onEvidence` gets the facts that a decision step
 * needs beside the reason.
 * @returns {Promise<{ status: "resume" | "succeeded" | "needs-owner", reason: string | null, pr: number | null, uncommitted?: true, uncommittedSource?: "task-replacement" | "worker-refusal" | "interrupted-turn" }>}
 */
export async function reconcileLoop(options) {
  let lastHead;
  const result = await markedReconciliation(options, (turn) => {
    lastHead = turn?.lastHead;
  });
  // Every result passes here, so no path omits the last recorded head that a step names. The
  // result keeps its fields.
  if (result.reason === UNREAD_ANCESTRY && lastHead !== undefined) {
    options.onEvidence?.(`the last recorded head is ${lastHead}`);
  }
  return result;
}
