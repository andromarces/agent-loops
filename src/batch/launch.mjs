// The loop launch of one batch (adr/0106-foreground-batch-scheduling.md decisions 4 to 7). It
// checks eligibility, takes the claim, creates or verifies the work tree, and starts the child.
// Every shared collection and every dependency is a parameter, so a launch holds no supervisor
// closure. It reads no manifest and writes one loop checkpoint per step, as before.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { logError, logWarn } from "../lib/log.mjs";
import { supervisorStartTime } from "../lib/process-identity.mjs";
import { redactEnvSecrets } from "../lib/redact.mjs";
import { MAX_OPERATOR_BYTES, utf8Bytes } from "../lib/limits.mjs";
import { readControlRequest } from "./controls.mjs";
import { checkItemEligibility, readOpenPrClosures } from "./eligibility.mjs";
import { workTreeFailureText } from "./git.mjs";
import { loopSegment } from "./items.mjs";
import {
  isSetupRetry,
  loopHoldsNoClaim,
  progress,
  rateLimitResumeModel,
  rateLimitStopLine,
  workerModelLabel,
} from "./loop-records.mjs";
import { parseWorkerTimeoutReport, WORKER_TIMEOUT_LIMIT } from "../lib/worker-timeout-report.mjs";
import { loopReportFromRead, setupFailureReport } from "./report.mjs";
import { readTranscript, transcriptAbortFromData, transcriptExitFromData } from "./steps.mjs";
import { isBatchId } from "./remove.mjs";
import {
  acquireClaim,
  batchPaths,
  readClaim,
  readLoop,
  releaseOwnClaim,
  writeBatchTaskFile,
} from "./store.mjs";
import {
  TASK_ARGUMENT_FILE_BYTES,
  childArguments,
  childPr,
  compareHeadFallback,
  replacementWorkerModel,
  runSetup,
  selectionFromTranscriptData,
  setupFailureLine,
  setupFailureText,
  spawnHeadless,
  taskIdentityDigest,
  taskTextFor,
  taskWasReplaced,
  uncommittedWorkerNote,
} from "./worker.mjs";

/** The branch refusals that skip a pull request item instead of failing the batch. */
export const PR_BRANCH_REFUSALS = new Set([
  "pr-head-moved",
  "pr-branch-diverged",
  "pr-branch-checked-out",
]);

/**
 * Returns the stale-claim rule of one batch and item: this batch's own dead claim, a dead claim
 * whose owner loop checkpoint is `failed`, or a dead claim whose owner batch directory is absent
 * by lstat ENOENT. A claim of another item or repository, an invalid owner batch id, and any
 * other owner-store result is kept. `repo` is the repository of the acquired item, or null when
 * unknown.
 */
export function staleClaimRule({ runsRoot, batchId, issue, repo = null }) {
  return async (record) => {
    if (record.issue !== issue) return false;
    if (
      repo !== null &&
      record.repo !== null &&
      record.repo !== undefined &&
      record.repo !== repo
    ) {
      return false;
    }
    if (record.batchId === batchId) return true;
    if (!isBatchId(record.batchId)) return false;
    const owner = await readLoop(runsRoot, record.batchId, issue).catch(() => null);
    if (owner?.status === "failed") return true;
    try {
      await lstat(batchPaths(runsRoot).batchDir(record.batchId));
    } catch (err) {
      // Only a missing owner directory proves the store gone. A link, a file, a permission
      // error, or any other read error keeps the claim.
      return err?.code === "ENOENT";
    }
    return false;
  };
}

/** One line of the failure text, without the child argument list, for a loop reason. */
function spawnFailureText(error) {
  const cause = error?.cause?.message ?? error?.originalMessage ?? error?.message;
  const text = String(cause ?? "the child did not start").split("\n")[0];
  const code = typeof error?.code === "string" ? error.code : null;
  return code === null || text.includes(code) ? text : `${code}: ${text}`;
}

/** Clears a stored undeclared PR when a declared one replaces it. An absent declaration keeps it. */
function clearUndeclared(pr) {
  return pr === null || pr === undefined ? {} : { prUndeclared: null };
}

// The identity of the task fields that `batch set-task` writes. `task` is not one, because a
// launch writes it.
const ownerTask = ({ taskText, taskSource }) => taskIdentityDigest({ taskText, taskSource });

/**
 * The loop launch of one batch. `loops`, `slots`, `waiting`, `children`, and `active` belong to the
 * running batch. `isStopped` reads its interruption state and `setPausedReason` records a batch-wide
 * pause. `finishSuccess`, `continueLoop`, `markNeedsOwner`, and `settleChild` hand a decided loop
 * back to the run.
 */
export function createLoopLauncher({
  runsRoot,
  batchId,
  paths,
  prepared,
  deps,
  gh,
  loops,
  slots,
  waiting,
  children,
  active,
  launchEnds = new Map(),
  signal,
  isStopped,
  // Ends a resume that an interrupt stopped before it owned the batch.
  halt = () => {},
  changeLoop,
  notify,
  planTree,
  createWorkTree,
  createPullRequestWorkTree,
  verifyWorkTree,
  reconcile,
  markNeedsOwner,
  finishSuccess,
  finishFailure,
  continueLoop,
  mainWorkTreeStopGate,
  settledReads,
  settleChild,
  flushControl,
  setPausedReason,
  onRetryClaim,
  freshWorkerModel = () => prepared.roles?.worker?.model ?? null,
  refreshRefusedWorkerModels = async () => {},
  isWorkerModelRefused = () => false,
  usableWorkerFallback = () => null,
  isFallbackWorkerModel = () => false,
  recordWorkerFallback = async () => false,
  cleanupSkippedWorkTree = null,
  heldSessionStop,
}) {
  // The repository of the last open pull request read saves one `repo view` per launch.
  let openPrRepository = null;
  // Each settle chain owns its issue's slot and lock until a fallback relaunch replaces it.
  const currentSettle = new Map();
  const refreshOpenPr = async () => {
    try {
      const closures = await readOpenPrClosures({
        gh,
        repo: prepared.repo,
        repository: openPrRepository,
      });
      openPrRepository = closures.repository;
      return closures;
    } catch (err) {
      throw Object.assign(new Error(`the open pull request read failed: ${err.message}`), {
        batchWide: true,
      });
    }
  };

  // A skipped launch writes one checkpoint, then reports one line. The end rule releases the claim.
  const skipLoop = async (issue, { skipReason, reason, detail = null, extra = {} }) => {
    await changeLoop(
      issue,
      { status: "skipped", skipReason, reason, ...extra },
      { preserveStopped: true },
    );
    if (loops.get(issue)?.status === "stopped") return;
    progress(`issue ${issue}: skipped (${detail ?? `${skipReason}: ${reason}`})`);
  };

  // Ends a fresh launch whose selected worker model was refused before its child started. It
  // records the skip first, then removes the new work tree through the normal cleanup checks.
  // It keeps the tree reference when cleanup keeps the tree, and gives no skip or cleanup to a
  // loop another process stopped.
  const skipLateWorkerRefusal = async (issue, loop, model, former) => {
    const reason = `worker model ${workerModelLabel(model)} was refused by the provider`;
    await changeLoop(
      issue,
      {
        ...former,
        status: "skipped",
        skipReason: "worker-model-unavailable",
        reason,
      },
      { skipReport: true, preserveStopped: true },
    );
    slots.delete(issue);
    if (loops.get(issue)?.status === "stopped") return false;
    let cleanup = { removed: false, reason: "the recorded work tree is missing" };
    if (loop.workTree != null && cleanupSkippedWorkTree !== null) {
      try {
        cleanup = await cleanupSkippedWorkTree({ ...loop, status: "succeeded" });
        if (!cleanup.removed) {
          logWarn(
            `issue ${issue}: skipped work tree not removed: ${cleanup.reason ?? "not removed"}`,
          );
        }
      } catch (err) {
        cleanup = { removed: false, reason: err?.message ?? String(err) };
        logWarn(`issue ${issue}: skipped work tree cleanup failed: ${cleanup.reason}`);
      }
    }
    // A guard reason or a thrown error can hold a secret, and the checkpoint stores it.
    if (typeof cleanup.reason === "string") {
      cleanup = { ...cleanup, reason: redactEnvSecrets(cleanup.reason) };
    }
    await changeLoop(
      issue,
      { workTree: cleanup.removed ? null : (loop.workTree ?? null), cleanup },
      { preserveStopped: true },
    );
    progress(`issue ${issue}: skipped (worker-model-unavailable: ${workerModelLabel(model)})`);
  };

  // The eligibility step reads the open pull requests and the item state, and it ends the launch
  // when the item waits or is skipped. It returns the claim read and the issue title.
  const launchEligibility = async (issue, { item, loop, retrySetup }) => {
    // Only the original failed loop keeps the no-write rule. A queued retry was already recorded
    // by an interrupted launch, so it follows the fresh-launch eligibility result
    // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    const preserveFailed = retrySetup && loop.status === "failed";
    let closures = null;
    if (item.kind === "issue") {
      try {
        closures = await refreshOpenPr();
      } catch (err) {
        if (preserveFailed) return null;
        // An interrupt during a queued setup retry keeps its stored setup-failed reason.
        if (isSetupRetry(loop) && isStopped()) return null;
        await changeLoop(
          issue,
          {
            status: "queued",
            reason: "eligibility-unverified",
            skipReason: "eligibility-unverified",
          },
          { preserveStopped: true },
        );
        if (loops.get(issue)?.status === "stopped") return null;
        setPausedReason(err.message);
        throw err;
      }
      if (closures.incompletePr !== null) {
        if (preserveFailed) return null;
        const reason = `pull request ${closures.incompletePr} returned a 250-commit page`;
        await changeLoop(
          issue,
          {
            status: "queued",
            skipReason: "eligibility-unverified",
            reason,
          },
          { preserveStopped: true },
        );
        if (loops.get(issue)?.status === "stopped") return null;
        setPausedReason(reason);
        throw Object.assign(new Error(reason), { batchWide: true });
      }
    }
    halt();
    const claim = await readClaim(runsRoot, prepared.repoKey, issue);
    // A loop that already has its own work tree and a counted attempt may have pushed the pull
    // request head past the frozen start head. Reconciliation recognizes that own push.
    const ownRunningWorkTree = loop.workTree != null && loop.attempts > 0;
    const eligibility = await checkItemEligibility({
      item,
      gh,
      repo: prepared.repo,
      batchId,
      claim,
      openPrClosures: closures,
      ownPr: loop.pr ?? loop.prUndeclared ?? null,
      ownBranch: loop.branch,
      requireSpecification: prepared.requireSpecification === true,
      allowMovedHead: ownRunningWorkTree,
    });
    if (!eligibility.ok) {
      // A setup retry that cannot proceed leaves the failed loop untouched, with no checkpoint or
      // manifest write. A live foreign claim, a closed issue, and a blocked
      // issue all keep that result (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
      if (preserveFailed) return null;
      // An interrupt during a queued setup retry keeps its stored setup-failed reason.
      if (isSetupRetry(loop) && isStopped() && eligibility.reason === "eligibility-unverified") {
        return null;
      }
      if (eligibility.reason === "blocked") {
        waiting.add(issue);
        const changed = await changeLoop(
          issue,
          {
            status: "waiting",
            skipReason: "blocked",
            reason: eligibility.evidence,
            blockingIssues: eligibility.blocking ?? [],
            remainingSteps: loop.remainingSteps,
            pid: null,
            startTime: null,
          },
          { preserveStopped: true },
        );
        if (loops.get(issue)?.status === "stopped") {
          waiting.delete(issue);
          return null;
        }
        progress(`issue ${issue}: waiting (${eligibility.evidence})`);
        if (changed) {
          await notify({
            kind: "merge-required",
            title: "Batch merge required",
            text: `Batch ${batchId} issue ${issue} waits for the merge of blocking issue(s) ${(eligibility.blocking ?? []).join(", ")}.`,
          });
        }
        return null;
      }
      await skipLoop(issue, {
        skipReason: eligibility.reason,
        reason: eligibility.evidence,
        extra: { remainingSteps: loop.remainingSteps },
      });
      return null;
    }
    const itemTitle = eligibility.title ?? null;
    if (item.kind === "pr" && !ownRunningWorkTree) {
      try {
        await planTree({
          repo: prepared.repo,
          branch: loop.branch,
          head: loop.head,
          number: item.number,
          ownWorkTree: loop.workTree?.canonicalPath ?? null,
        });
      } catch (err) {
        if (preserveFailed && PR_BRANCH_REFUSALS.has(err?.code)) return null;
        if (!PR_BRANCH_REFUSALS.has(err?.code)) {
          throw err;
        }
        await skipLoop(issue, {
          skipReason: err.code,
          reason: err.message,
          extra: { remainingSteps: loop.remainingSteps },
        });
        return null;
      }
    }
    return { claim, itemTitle };
  };

  // The claim step acquires the item claim unless a fresh launch by this batch already holds it.
  // A setup retry always goes through acquisition, because the failed process can have left a
  // stale own claim after it recorded the failure and before it released it
  // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
  const launchClaim = async (issue, { claim, retrySetup }) => {
    const ownClaim = !retrySetup && claim.exists && claim.record?.batchId === batchId;
    let claimResult = { acquired: true };
    if (!ownClaim) {
      halt();
      const startTime = await supervisorStartTime();
      halt();
      claimResult = await acquireClaim(
        runsRoot,
        prepared.repoKey,
        issue,
        {
          batchId,
          repo: prepared.repo,
          workTree: prepared.workTreeRoot,
          pid: process.pid,
          startTime,
        },
        { onStale: staleClaimRule({ runsRoot, batchId, issue, repo: prepared.repo }) },
      );
    }
    if (!claimResult.acquired) {
      // A setup retry that loses the claim stays failed with reason setup-failed. It writes no
      // skip and releases no claim that another run holds
      // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
      if (retrySetup) return false;
      await skipLoop(issue, {
        skipReason: "claimed",
        reason: `claimed by batch ${claimResult.owner ?? "unknown"}`,
        detail: `claimed by batch ${claimResult.owner ?? "unknown"}`,
      });
      return false;
    }
    return true;
  };

  // The work tree step builds the task, creates or verifies the work tree, and marks the loop
  // queued. It returns the updated loop and the continuation facts.
  const launchWorkTree = async (issue, { item, loop, itemTitle, retrySetup, launchRead }) => {
    halt();
    let title = item.kind === "issue" ? `issue ${item.number}` : `pull request ${item.number}`;
    if (item.kind === "pr" && typeof loop.prTitle === "string" && loop.prTitle.trim() !== "") {
      title = loop.prTitle;
    }
    if (item.kind === "issue" && typeof itemTitle === "string" && itemTitle.trim() !== "") {
      title = itemTitle;
    }
    const task = taskTextFor({
      item,
      loop,
      prepared,
      title,
      branch: loop.branch,
    });
    const workTreePath = join(prepared.workTreeRoot, loopSegment(issue));
    const recordedWorkTree = loop.workTree;
    let workTree = recordedWorkTree;
    try {
      if (workTree === null || workTree === undefined) {
        workTree =
          item.kind === "pr"
            ? await createPullRequestWorkTree({
                repo: prepared.repo,
                base: prepared.base,
                workTree: workTreePath,
                branch: loop.branch,
                head: loop.head,
                foreign: loop.foreign === true,
                number: item.number,
              })
            : await createWorkTree({
                repo: prepared.repo,
                base: prepared.base,
                workTree: workTreePath,
                branch: loop.branch,
              });
      }
    } catch (err) {
      if (PR_BRANCH_REFUSALS.has(err?.code)) {
        await skipLoop(issue, {
          skipReason: err.code,
          reason: err.message,
          extra: { workTree: null, remainingSteps: loop.remainingSteps },
        });
        return null;
      }
      const reason = `work-tree-failed: ${workTreeFailureText(err)}`;
      await changeLoop(
        issue,
        { status: "failed", reason, workTree: null },
        { preserveStopped: true },
      );
      if (loops.get(issue)?.status === "stopped") return null;
      logError(`issue ${issue}: failed (${reason})`);
      return null;
    }
    loop = { ...loop, task, workTree };
    let continuation = loop.decisionAnswer != null;
    // The read that this launch already made serves as the first read of the route.
    let spare = launchRead;
    const nextRead = async () => {
      const read = spare ?? (await readTranscript(loop.transcript, deps.readTranscript));
      spare = null;
      return read;
    };
    let freshRecovery = { continueFrom: null, pr: null };
    if (recordedWorkTree !== null && recordedWorkTree !== undefined) {
      const refused = await verifyWorkTree(loop);
      if (refused !== null) {
        // A failed retry that cannot use its kept work tree leaves the loop untouched.
        // The end of the launch releases the claim it just took.
        // A queued retry follows the fresh-launch refusal
        // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
        if (retrySetup && loop.status === "failed") {
          return null;
        }
        await markNeedsOwner(issue, refused, {
          evidence: refused,
          extra: { prUndeclared: loop.prUndeclared ?? null },
          preserveStopped: true,
        });
        return null;
      }
      if (!continuation && loop.attempts > 0 && taskWasReplaced(loop)) {
        const read = await nextRead();
        if (read.ok && read.data !== null) {
          const exit = transcriptExitFromData(read.data);
          if (
            exit.ok &&
            exit.proven &&
            exit.exitCode === 1 &&
            transcriptAbortFromData(read.data, 1) !== null
          ) {
            continuation = true;
          }
        }
      }
      if (!continuation) {
        const decision = await reconcile({
          loop,
          repo: prepared.repo,
          base: prepared.base,
          gh,
          deps,
        });
        if (decision.status === "succeeded") {
          await finishSuccess(issue, loop, {
            stepsUsed: loop.stepsUsed,
            remainingSteps: loop.remainingSteps,
            mergedPr: decision.pr,
            preserveStopped: true,
          });
          return null;
        }
        if (decision.status === "needs-owner") {
          if (retrySetup && loop.status === "failed") {
            return null;
          }
          await markNeedsOwner(issue, decision.reason, {
            evidence: decision.reason,
            extra: { prUndeclared: loop.prUndeclared ?? null },
            preserveStopped: true,
          });
          return null;
        }
        const continueFrom = loop.attempts > 0 ? loop.transcript : null;
        let transcriptSelection = {};
        let transcriptRoles;
        if (continueFrom !== null) {
          const read = await nextRead();
          if (read.ok && read.data !== null) {
            transcriptSelection = selectionFromTranscriptData(read.data, prepared);
            transcriptRoles = read.data.roles ?? {};
          } else {
            transcriptRoles = null;
          }
        }
        const workerNote = uncommittedWorkerNote(decision);
        freshRecovery = {
          continueFrom,
          pr: decision.pr ?? loop.pr,
          ...(continueFrom !== null ? { transcriptRoles } : {}),
          ...transcriptSelection,
          ...(workerNote === null ? {} : { workerNote }),
        };
      }
    }
    await changeLoop(
      issue,
      {
        workTree,
        task,
        status: "queued",
        setupDone: loop.setupDone === true,
        pr: freshRecovery.pr ?? loop.pr,
        ...clearUndeclared(freshRecovery.pr ?? loop.pr),
      },
      { preserveStopped: true },
    );
    if (loops.get(issue)?.status === "stopped") return null;
    // A loop with a decision answer passes the launch read to the continuation as `checked`.
    const checked = loop.decisionAnswer != null ? launchRead : null;
    return { loop, continuation, checked, freshRecovery };
  };

  // The start step continues a transcript, runs the setup, or spawns the child.
  const launchStart = async (
    issue,
    { loop, continuation, checked, freshRecovery, recovery, retrySetup = false },
  ) => {
    if (await flushControl(issue)) return;
    const currentLoop = loops.get(issue) ?? loop;
    const taskBytes = typeof currentLoop.task === "string" ? utf8Bytes(currentLoop.task) : 0;
    if (taskBytes > MAX_OPERATOR_BYTES) {
      // known-limit: a stop or set-task control file arriving after the last processControlRequests is not honored.
      if (isStopped()) return;
      const reason = `The rendered batch task is ${taskBytes} UTF-8 bytes, over the ${MAX_OPERATOR_BYTES}-byte limit.`;
      await changeLoop(
        issue,
        {
          status: "failed",
          reason: "task-too-large",
          report: setupFailureReport(reason),
          ...(currentLoop.remainingSteps === undefined
            ? {}
            : { remainingSteps: currentLoop.remainingSteps }),
        },
        { preserveStopped: true },
      );
      if (loops.get(issue)?.status === "stopped") return;
      logError(`issue ${issue}: failed (task-too-large: ${reason})`);
      return;
    }
    if (recovery !== null) {
      if (isStopped()) return;
      return startChild(issue, loop, { resume: recovery });
    }
    if (continuation) {
      await continueLoop(issue, loop, { checked });
      return;
    }
    if (isStopped()) return;
    // Mark the batch running only when the retry actually starts work. A lost claim, an
    // ineligible item, or a work-tree refusal then leaves the failed batch untouched
    // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
    if (retrySetup) await onRetryClaim(issue);
    if (await flushControl(issue)) return;
    if (prepared.setupCmd && loop.setupDone !== true) {
      const setup = await runSetup({
        command: prepared.setupCmd,
        workTree: loop.workTree.path,
        timeoutSeconds: prepared.setupTimeout,
        signal,
        deps,
      });
      if (!setup.ok && isStopped()) {
        // A canceled retry must stay retry-eligible. Otherwise a canceled setup stays queued, and
        // the retry is lost, so write the setup failure back. `launchIssue` releases the claim
        // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md).
        if (retrySetup) {
          await changeLoop(
            issue,
            {
              status: "failed",
              reason: "setup-failed",
              skipReason: null,
              setupDone: false,
              attempts: 0,
              pid: null,
              startTime: null,
            },
            { preserveStopped: true },
          );
        }
        return;
      }
      if (!setup.ok) {
        const cause = setupFailureText(setup, prepared.setupTimeout);
        await changeLoop(
          issue,
          {
            status: "failed",
            reason: "setup-failed",
            report: setupFailureReport(cause),
          },
          { preserveStopped: true },
        );
        if (loops.get(issue)?.status === "stopped") return;
        logError(`issue ${issue}: failed (setup-failed: ${setupFailureLine(setup)})`);
        return;
      }
      await changeLoop(issue, { setupDone: true }, { preserveStopped: true });
      if (await flushControl(issue)) return;
    }
    if (isStopped()) return;
    if (await flushControl(issue)) return;
    return startChild(issue, loop, { resume: freshRecovery });
  };

  // Releases the own claim at the end of a launch that still owes the release decision. A
  // stopped loop releases it only with claimState "released". A skipped or failed loop always
  // releases it. A succeeded loop releases it with a recorded cleanup. A queued setup retry
  // releases it only with a readable request state, no pending request, and an unchanged owner
  // task (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md decision 4). Every other status
  // and an unreadable record keep it (adr/0106-foreground-batch-scheduling.md decisions 7 and 9).
  const releaseClaimAtLaunchEnd = async (issue, startTask) => {
    // The request is read first: a control pass writes the record before it removes the request.
    let pending = true;
    try {
      pending = (await readControlRequest({ paths, batchId, item: issue })) !== null;
    } catch (err) {
      logWarn(`issue ${issue}: the control request could not be read: ${err?.message ?? err}`);
    }
    let record = null;
    try {
      record = await readLoop(runsRoot, batchId, issue);
    } catch (err) {
      logWarn(`issue ${issue}: the loop record could not be read: ${err?.message ?? err}`);
      return;
    }
    if (record === null) return;
    loops.set(issue, record);
    const ended = loopHoldsNoClaim(record);
    const released = record.status === "stopped" && record.claimState === "released";
    const retry = isSetupRetry(record) && !pending && ownerTask(record) === startTask;
    if (ended || released || retry) {
      await releaseOwnClaim(runsRoot, prepared.repoKey, issue, batchId);
    }
  };

  const runLaunch = async (issue, { recovery = null, retrySetup = false } = {}) => {
    let loop = loops.get(issue);
    // The main work tree stop gate runs before the eligibility read, the reconciliation, and any
    // attempt (ADR 0405). A recovery passed it in `continueLoop`. A task replacement hands over the
    // read of its settlement. A read made here stands in for the first later read of the route.
    let launchRead = null;
    if (recovery === null && loop.attempts > 0) {
      const settled = settledReads.get(issue) ?? null;
      settledReads.delete(issue);
      if (settled === null) launchRead = await readTranscript(loop.transcript, deps.readTranscript);
      const transcript = settled ?? launchRead;
      if (await mainWorkTreeStopGate(issue, loop, { transcript })) return;
    }
    const item = {
      kind: loop.kind ?? "issue",
      key: loop.issue,
      number: loop.number ?? (typeof loop.issue === "number" ? loop.issue : null),
      text: loop.text ?? null,
      mode: loop.mode ?? "work-first",
      task: loop.taskOverride ?? null,
      adrNumber: loop.adrNumber ?? null,
      head: loop.head ?? null,
      headRefName: loop.headRefName ?? null,
      foreign: loop.foreign === true,
    };
    if (
      loop.attempts === 0 &&
      (recovery === null || loop.status === "queued") &&
      item.mode !== "review-only"
    ) {
      const selected = freshWorkerModel();
      if (isWorkerModelRefused(selected)) {
        // A failed setup retry that cannot start writes nothing
        // (adr/0200-resume-a-setup-failed-loop-with-no-attempt.md decision 3).
        if (retrySetup && loop.status === "failed") return;
        await skipLoop(issue, {
          skipReason: "worker-model-unavailable",
          reason: `worker model ${workerModelLabel(selected)} was refused by the provider`,
          detail: `worker-model-unavailable: ${workerModelLabel(selected)}`,
          extra: { remainingSteps: loop.remainingSteps },
        });
        return;
      }
    }
    if (recovery === null) {
      const eligibility = await launchEligibility(issue, { item, loop, retrySetup });
      if (eligibility === null) return;
      if (!(await launchClaim(issue, { claim: eligibility.claim, retrySetup }))) return;
      const launched = await launchWorkTree(issue, {
        item,
        loop,
        itemTitle: eligibility.itemTitle,
        retrySetup,
        launchRead,
      });
      if (launched === null) return;
      loop = launched.loop;
      await launchStart(issue, {
        loop,
        continuation: launched.continuation,
        checked: launched.checked,
        freshRecovery: launched.freshRecovery,
        recovery: null,
        retrySetup,
      });
      return;
    }
    return launchStart(issue, { loop, continuation: false, freshRecovery: null, recovery });
  };

  const launchIssue = async (issue, options = {}) => {
    if (launchEnds.has(issue)) {
      return runLaunch(issue, options);
    }
    const startTask = ownerTask(loops.get(issue));
    const token = Symbol("launch");
    launchEnds.set(issue, token);
    try {
      await runLaunch(issue, options);
    } catch (err) {
      // The launch error stays the result, so a failed release is only logged.
      if (launchEnds.get(issue) === token) {
        launchEnds.delete(issue);
        await releaseClaimAtLaunchEnd(issue, startTask).catch((releaseErr) => {
          logWarn(
            `issue ${issue}: the claim could not be released: ${releaseErr?.message ?? releaseErr}`,
          );
        });
      }
      throw err;
    }
    if (launchEnds.get(issue) === token) {
      launchEnds.delete(issue);
      await releaseClaimAtLaunchEnd(issue, startTask);
    }
  };

  const startChild = async (issue, loop, { resume }) => {
    // A child that declares a PR whose rulesets cannot be read compares that head instead. A child
    // that declares none compares the recorded undeclared PR, which needs no gate read.
    const pr = childPr({ loop, resume });
    const compareHead =
      pr === null
        ? (loop.prUndeclared ?? null)
        : await compareHeadFallback({
            pr,
            mode: loop.mode ?? "work-first",
            cwd: loop.workTree.path,
            gh,
          });
    // A resumed attempt checks for a live holder of a Claude session before the attempt (ADR 0370,
    // ADR 0371). A stop or cancel during the check keeps its own outcome.
    const held = resume.continueFrom ? await heldSessionStop(resume.transcriptRoles) : null;
    const previousAttempts = loop.attempts;
    const attempt = previousAttempts + 1;
    const former = {
      status: loop.status,
      skipReason: loop.skipReason,
      reason: loop.reason,
      log: loop.log,
      pid: loop.pid,
      startTime: loop.startTime,
      decisionAnswer: loop.decisionAnswer,
      report: loop.report,
      taskReplacementStopped: loop.taskReplacementStopped,
      workerRefusalEditsKept: loop.workerRefusalEditsKept,
      workerRefusalTaskDigest: loop.workerRefusalTaskDigest,
      attempts: loop.attempts,
      attemptReviewer: loop.attemptReviewer,
      fallbackUsed: loop.fallbackUsed,
      fallbackReviewer: loop.fallbackReviewer,
      fallbackWorkerUsed: loop.fallbackWorkerUsed,
      fallbackWorkerModel: loop.fallbackWorkerModel,
      stoppedContinuation: loop.stoppedContinuation ?? null,
    };
    const writeFormer = (patch = {}) =>
      changeLoop(
        issue,
        { ...former, ...patch },
        { skipReport: true, preserveStopped: patch.status !== "stopped" },
      );
    // Write a long task before the last cancel and control checks and held-session handling.
    // A failed write waits for them before it records the outcome.
    let taskFile = null;
    let taskFileError = null;
    if (typeof loop.task === "string" && utf8Bytes(loop.task) > TASK_ARGUMENT_FILE_BYTES) {
      taskFile = paths.taskFile(batchId, issue);
      try {
        await (deps.writeTaskFile ?? writeBatchTaskFile)(taskFile, loop.task);
      } catch (err) {
        taskFileError = err?.message ?? String(err);
      }
    }
    // A cancel here records no attempt, so a resume starts the loop again.
    if (isStopped()) return false;
    if (await flushControl(issue)) return false;
    if (held !== null) {
      await markNeedsOwner(issue, held.reason, {
        evidence: held.evidence,
        extra: { prUndeclared: loop.prUndeclared ?? null },
        preserveStopped: true,
      });
      return false;
    }
    if (taskFileError !== null) {
      if (isStopped()) return false;
      await writeFormer({ status: "failed", reason: `task-file-failed: ${taskFileError}` });
      if (loops.get(issue)?.status === "stopped") return false;
      logError(`issue ${issue}: failed (task-file-failed: ${taskFileError})`);
      return false;
    }
    await changeLoop(issue, { attempts: attempt }, { preserveStopped: true });
    if (loops.get(issue)?.status === "stopped") return false;
    // A stop here restores the whole former checkpoint before any child starts.
    if (isStopped()) {
      await writeFormer();
      return false;
    }
    const logPath = paths.log(batchId, issue, attempt);
    const cancelFile = paths.cancel(batchId, issue, attempt);
    const reviewOnly = (loop.mode ?? "work-first") === "review-only";
    const rateLimitAttempt = resume.rateLimitContinuation !== undefined;
    const selectedReviewer =
      resume.reviewer ??
      (loop.fallbackUsed === true ? loop.fallbackReviewer : null) ??
      prepared.roles.reviewer;
    // The selection checkpoint records the running state and selected reviewer, not the worker
    // model: the transcript is the only source of the worker model. A stop, refusal, or spawn error
    // after this write restores the former checkpoint.
    await changeLoop(
      issue,
      {
        status: "running",
        skipReason: null,
        reason: null,
        log: logPath,
        pid: null,
        startTime: null,
        decisionAnswer: null,
        taskReplacementStopped: false,
        workerRefusalEditsKept: false,
        ...(rateLimitAttempt ? {} : { stoppedContinuation: null }),
        // The digest of the task this attempt runs, so a later refusal is bound to it.
        workerRefusalTaskDigest: taskIdentityDigest(loop),
        attemptReviewer: selectedReviewer,
      },
      { preserveStopped: true },
    );
    if (loops.get(issue)?.status === "stopped") return false;
    if (isStopped()) {
      await writeFormer();
      return false;
    }
    // The last store reads before admission: refused worker models stored by another supervisor,
    // then pending stop and control requests. The decision and spawn have no await between them.
    // Accepted limit: a refusal or stop request that another supervisor writes after these reads
    // is not seen before this child starts.
    await refreshRefusedWorkerModels();
    if (isStopped()) {
      await writeFormer();
      return false;
    }
    // A control that already settled the checkpoint keeps its outcome status and report field,
    // while the launch-only fields return to their former values. A cancel restores the whole
    // former checkpoint in one write.
    const flushed = await flushControl(issue);
    // The checkpoint of a stop that another process stored stays as it is.
    if (flushed === "peer-stop") return false;
    if (flushed) {
      const current = loops.get(issue);
      if (current?.status !== "running") {
        await writeFormer({
          status: current.status,
          skipReason: current.skipReason,
          reason: current.reason,
          pid: current.pid,
          startTime: current.startTime,
          decision: current.decision,
          decisionAnswer: current.decisionAnswer,
          claimState: current.claimState,
          blockingIssues: current.blockingIssues,
          report: current.report,
          task: current.task,
          taskText: current.taskText,
          taskSource: current.taskSource,
          taskReplacementStopped: current.taskReplacementStopped,
          workerRefusalEditsKept: current.workerRefusalEditsKept,
          workerRefusalTaskDigest: current.workerRefusalTaskDigest,
          stepsUsed: current.stepsUsed,
          remainingSteps: current.remainingSteps,
        });
      } else await writeFormer();
      return false;
    }
    if (isStopped()) {
      await writeFormer();
      return false;
    }
    // The kept-edits launch re-checks its claim at the last admission point. A stop that released
    // the claim, or another batch that acquired it after the earlier read, starts no child
    // (ADR 0299 decision 6).
    if (resume.keptEditsClaim === true) {
      await deps.beforeKeptEditsAdmission?.(issue);
      const readAdmissionClaim = deps.readClaim ?? readClaim;
      let claim = null;
      let claimError = null;
      try {
        claim = await readAdmissionClaim(runsRoot, prepared.repoKey, issue);
      } catch (err) {
        claimError = err;
      }
      // A cancel during the claim read keeps its own outcome and starts no child.
      if (isStopped()) {
        await writeFormer();
        return false;
      }
      const owned =
        claimError === null && claim.exists && claim.parsed && claim.record?.batchId === batchId;
      if (!owned) {
        await writeFormer();
        if (loops.get(issue)?.status === "stopped") return false;
        await markNeedsOwner(issue, "the claim is not held by this batch", {
          evidence:
            claimError !== null
              ? `the claim could not be read: ${claimError.message}`
              : claim.exists
                ? claim.parsed
                  ? "the claim is held by another batch"
                  : "the claim could not be read"
                : "the claim is not held by this batch",
          preserveStopped: true,
        });
        return false;
      }
    }
    const primaryWorkerModel = prepared.roles?.worker?.model ?? null;
    const rateLimitAnswered = resume.rateLimitAnswered === true;
    const usableFallback = usableWorkerFallback();
    const rateLimitChoice = rateLimitAnswered
      ? rateLimitResumeModel({
          fallbackModel: usableFallback,
          transcriptModel:
            resume.rateLimitTranscriptModel === undefined
              ? primaryWorkerModel
              : resume.rateLimitTranscriptModel,
          isRefused: isWorkerModelRefused,
        })
      : null;
    let workerModel;
    if (rateLimitChoice !== null) {
      workerModel = rateLimitChoice.model;
    } else if (resume.workerModel !== undefined) {
      workerModel = resume.workerModel;
    } else if (previousAttempts === 0) {
      workerModel = freshWorkerModel();
    } else {
      // A loop with an earlier attempt keeps the model of its own transcript and is not changed
      // by another loop's refusal. continueLoop supplies that transcript model in resume.
      workerModel = primaryWorkerModel;
    }
    if (!reviewOnly && rateLimitChoice?.blocked) {
      await writeFormer();
      if (loops.get(issue)?.status === "stopped") return false;
      const reason = `worker-model-refused: ${workerModelLabel(rateLimitChoice.model)}`;
      const current = loops.get(issue) ?? loop;
      await finishFailure(issue, current, reason, {
        stepsUsed: current.stepsUsed,
        remainingSteps: current.remainingSteps,
        detail: reason,
        preserveStopped: true,
      });
      return false;
    }
    if (!reviewOnly && previousAttempts === 0 && isWorkerModelRefused(workerModel)) {
      await skipLateWorkerRefusal(issue, loops.get(issue) ?? loop, workerModel, former);
      return false;
    }
    const replacement = resume.workerReplacement;
    let replacementAdmitted = null;
    if (replacement) {
      const fallbackModel =
        replacement.cause === "another" ? null : usableWorkerFallback(replacement.transcriptModel);
      const choice = replacementWorkerModel({
        cause: replacement.cause,
        fallback: fallbackModel === null ? "unusable" : "usable",
        fallbackModel,
        transcriptModel: replacement.transcriptModel,
        transcriptModelRefused: isWorkerModelRefused(replacement.transcriptModel),
        reviewOnly,
      });
      if (choice.failure === null) {
        workerModel = choice.model;
        replacementAdmitted = choice;
      } else {
        await writeFormer();
        if (loops.get(issue)?.status === "stopped") return false;
        await finishFailure(issue, loops.get(issue) ?? loop, replacement.failureReason, {
          stepsUsed: replacement.stepsUsed,
          remainingSteps: replacement.remainingSteps,
          transcript: replacement.transcript,
          detail: replacement.failureDetail,
          preserveStopped: true,
        });
        return false;
      }
    }
    // Final admission rechecks the fallback for a rate-limit stop and for a worker fallback that
    // continueLoop selected. With no usable fallback it keeps the failed or owner outcome and
    // starts nothing. A pending stop or control keeps its outcome, because it was handled before
    // this check.
    const fallbackSelection = resume.workerFallbackSelection;
    const rateLimitSelection =
      !rateLimitAnswered && fallbackSelection?.workerRateLimited ? fallbackSelection : null;
    if (rateLimitSelection && usableFallback !== null) workerModel = usableFallback;
    const fallbackBlocked =
      !rateLimitAnswered &&
      fallbackSelection &&
      (rateLimitSelection ? usableFallback === null : usableFallback !== fallbackSelection.model);
    if (fallbackBlocked) {
      await writeFormer();
      if (loops.get(issue)?.status === "stopped") return false;
      if (fallbackSelection.workerRateLimited) {
        const current = loops.get(issue) ?? loop;
        const info = fallbackSelection.workerRateLimited;
        const stoppedContinuation = current.stoppedContinuation ?? loop.stoppedContinuation ?? null;
        const created = await markNeedsOwner(issue, "worker-rate-limited", {
          evidence: `worker model ${workerModelLabel(info.model)} is rate limited until ${info.resetAt}`,
          taskDigest: taskIdentityDigest(current),
          extra: {
            stepsUsed: fallbackSelection.stepsUsed,
            remainingSteps: fallbackSelection.remainingSteps,
            pid: null,
            startTime: null,
            prUndeclared: current.prUndeclared ?? null,
            report: loopReportFromRead(fallbackSelection.transcript, {
              attempts: current.attempts,
              reviewOnly: current.mode === "review-only",
            }),
            ...(stoppedContinuation === null ? {} : { stoppedContinuation }),
          },
          preserveStopped: true,
        });
        if (created && loops.get(issue)?.status !== "stopped") {
          progress(
            rateLimitStopLine(
              issue,
              info.model,
              info.resetAt,
              "stopping as needs-owner (worker-rate-limited)",
            ),
          );
        }
        return false;
      }
      await finishFailure(issue, loops.get(issue) ?? loop, fallbackSelection.reason, {
        stepsUsed: fallbackSelection.stepsUsed,
        remainingSteps: fallbackSelection.remainingSteps,
        transcript: fallbackSelection.transcript,
        detail: fallbackSelection.detail,
        preserveStopped: true,
      });
      return false;
    }
    const fallbackReviewerUsed = resume.reviewer !== undefined || loop.fallbackUsed === true;
    const fallbackWorker = loop.fallbackWorkerUsed === true || isFallbackWorkerModel(workerModel);
    const fallbackUsable = usableWorkerFallback() !== null;
    const args = childArguments({
      prepared,
      loop,
      workTree: loop.workTree.path,
      transcript: loop.transcript,
      maxSteps: loop.remainingSteps,
      resume,
      compareHead,
      workerModel,
      reviewerSelection: selectedReviewer,
      fallbackWorkerModelUsable: fallbackUsable,
      taskFile,
    });
    let reportOpen = true;
    const onChildMessage = (message) => {
      if (!reportOpen) return;
      const report = parseWorkerTimeoutReport(message);
      if (report === null) return;
      const detail =
        report.fallbackWorkerModel === null
          ? "the worker model is unchanged"
          : `continuing with the fallback worker model ${report.fallbackWorkerModel}`;
      progress(`issue ${issue}: ${report.count} worker timeouts in a row; ${detail}`);
      if (report.fallbackWorkerModel !== null) {
        Promise.resolve(recordWorkerFallback(issue, attempt, report.fallbackWorkerModel)).catch(
          (err) => {
            logError(
              `issue ${issue}: the worker timeout fallback was not recorded: ${err?.message ?? err}`,
            );
          },
        );
      }
      if (report.count === WORKER_TIMEOUT_LIMIT) {
        Promise.resolve(
          notify({
            kind: "worker-timeout",
            title: "Batch worker timeouts",
            text: `Batch ${batchId} issue ${issue} has ${report.count} worker timeouts in a row; ${detail}.`,
          }),
        ).catch(() => {});
      }
    };
    let child;
    try {
      child = await spawnHeadless({
        args,
        cwd: loop.workTree.path,
        logPath,
        cancelFile,
        onMessage: onChildMessage,
        deps,
      });
    } catch (err) {
      const text = spawnFailureText(err);
      await writeFormer({ status: "failed", reason: `child-error: ${text}` });
      if (loops.get(issue)?.status === "stopped") return false;
      logError(`issue ${issue}: failed (child-error: ${text})`);
      return false;
    }
    if (resume.rateLimitContinuation !== undefined) {
      const info = resume.rateLimitContinuation;
      const next = isFallbackWorkerModel(workerModel)
        ? `continuing with the fallback worker model ${workerModel}`
        : `continuing with the worker model ${workerModelLabel(workerModel)}`;
      progress(rateLimitStopLine(issue, info.model, info.resetAt, next));
    }
    child.done.then(
      () => {
        reportOpen = false;
      },
      () => {
        reportOpen = false;
      },
    );
    // Register a spawned child before any control is applied. A control that arrived during the
    // spawn window therefore takes the normal intent -> cancel -> settle path, so the attempt is
    // charged, the transcript is read, and the claim is released only after the child exits.
    children.set(issue, child);
    launchEnds.delete(issue);
    slots.add(issue);
    await flushControl(issue, { controlsOnly: true });
    if (isStopped()) child.kill?.("SIGINT");
    await changeLoop(issue, {
      pid: child.pid ?? null,
      startTime: child.startTime ?? null,
      ...(rateLimitAttempt ? { stoppedContinuation: null } : {}),
      ...(fallbackReviewerUsed ? { fallbackUsed: true, fallbackReviewer: selectedReviewer } : {}),
      ...(fallbackWorker ? { fallbackWorkerUsed: true, fallbackWorkerModel: workerModel } : {}),
    });
    if (replacementAdmitted !== null && !reviewOnly) {
      const modelKind = replacementAdmitted.fallback ? "fallback worker model" : "worker model";
      const label = workerModelLabel(workerModel);
      progress(`issue ${issue}: replacement task; continuing with the ${modelKind} ${label}`);
    }
    progress(`issue ${issue}: attempt ${attempt} started (pid ${child.pid ?? "unknown"})`);
    const settleToken = Symbol("settle");
    currentSettle.set(issue, settleToken);
    const promise = (async () => {
      await settleChild(
        issue,
        child,
        () => isStopped(),
        () => currentSettle.get(issue) === settleToken,
      );
    })();
    active.set(issue, promise);
    // Both handlers keep the settle chain handled, and a failed checkpoint write is logged. A
    // fallback relaunch starts a new settle chain for the same issue, so this one clears only its
    // own entry.
    const clear = () => {
      if (active.get(issue) === promise) active.delete(issue);
    };
    promise.then(clear, (err) => {
      clear();
      logError(`the child settle failed: ${err?.message ?? err}`);
    });
    return true;
  };

  return { launchIssue };
}
