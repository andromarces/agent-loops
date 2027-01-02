import { randomUUID } from "node:crypto";
import { rm, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { defaultAgents } from "./agents/index.mjs";
import { sameModel } from "./lib/agent-kinds.mjs";
import { clearChangedRoleSession } from "./lib/continuation.mjs";
import { WORKER_TIMEOUT_LIMIT } from "./lib/worker-timeout-report.mjs";
import { clearRoleSession, settleSessionPromptBytes, throwIfCanceled } from "./agents/shared.mjs";
import { checkpointReport, readCheckpoint } from "./lib/checkpoint.mjs";
import { checkpointBlock } from "./prompts/rules.mjs";
import { DEFAULT_MAX_STEPS } from "./lib/args.mjs";
import { turnContextLimit, warnUncoveredContextLimit } from "./lib/context-limit.mjs";
import {
  COMPARE_HEAD_INPUT_REFUSAL,
  readableCompareRefusal,
  REVIEW_ONLY_WORKER_REFUSAL,
  unreadableGateRefusal,
} from "./lib/gate-refusal.mjs";
import { errorLine, readProp } from "./lib/error-message.mjs";
import { RULESETS_UNREADABLE_CODE, unreadableGateReason } from "./lib/checks/ci-gate.mjs";
import { DEFAULT_READ_TIMEOUT_MS } from "./lib/checks/gh-api.mjs";
import { evaluateFinish } from "./finish-gate.mjs";
import { sha256 } from "./lib/hash.mjs";
import { createDelivery } from "./lib/orchestrator-delivery.mjs";
import { copyLocalFiles as copyIntoWorkTree } from "./lib/local-files.mjs";
import { logError, logInfo, logWarn, logWarnFull } from "./lib/log.mjs";
import { logTimedOutTurnAsleep, readAsleepMs } from "./lib/sleep-assertion.mjs";
import {
  applyResult,
  freshGate,
  matchingGate,
  refuseDeclaredPrConflict,
  resetGate,
} from "./lib/gate.mjs";
import { limitChildRaw, limitChildReport, writeExcerptFile } from "./lib/limits.mjs";
import { stateRoot } from "./lib/runstate.mjs";
import { isInsideByIdentity } from "./lib/session-record.mjs";
import { withMutationCheck, workTreeRoot } from "./lib/snapshot.mjs";
import { readTopLevel } from "./lib/git-read.mjs";
import {
  captureStartupBaseline,
  checkStartupFilesAgainstBaseline,
} from "./lib/startup-file-guard.mjs";
import { resolveWorkerPr } from "./lib/worker-pr.mjs";
import { parseGhJson, runGh } from "./lib/checks/gh-api.mjs";
import { findForkRemote, forkFromPrInfo, readRunFork } from "./lib/fork-pr.mjs";
import { invoke, knownRunPr, runChild } from "./child-turn.mjs";
import {
  failedTurnEvidence,
  pickTurnEvidence,
  TURN_EVIDENCE_EVENTS,
} from "./lib/evidence/turn-evidence.mjs";
import { decide } from "./orchestrator.mjs";
import { testCmdInput } from "./lib/test-cmd.mjs";
import {
  createTaskIssueTracker,
  readTaskIssue,
  TASK_ISSUE_CHANGED_CHILD_LINE,
  taskIssueRefs,
} from "./lib/task-issue.mjs";
import {
  continuationPrompt,
  initialPrompt,
  followUpNote,
  reportFollowUpRule,
  planModeRetryPrompt,
  resultPrompt,
} from "./prompts/orchestrator.mjs";

/**
 * Process exit code for a recorded finish that carries `unresolvedCompare`. The
 * loop still records the finish and prints its summary; the code is what tells
 * an exit-code-only consumer that the PR-head compare was not verified.
 * It is 4, not 3, because 3 is the harness-refusal code of `harness-check`.
 */
export const UNRESOLVED_COMPARE_EXIT = 4;

// The inputs that the delivered-instructions digest leaves out. The continuation prompt states the
// budget, the task, and the continued-run facts itself (issue #2720).
const DIGEST_INPUTS = {
  task: "",
  maxSteps: 0,
  continued: false,
  gateRestored: false,
};

// The note that the first turn of the new worker session carries after a switch (ADR 0288).
const WORKER_TIMEOUT_NOTE =
  "The work tree can hold uncommitted edits from the timed-out turns. Read `git status` and `git diff` first, and keep and finish them.";

// The plan-mode rule is advisory prompt text, so a first Claude turn can still abort for it
// (ADR 0163, ADR 0164). The runtime reads the reason only to classify that one retryable fault.
const PLAN_MODE_ABORT_REASON = /\bplan[- ]?mode\b/i;

/**
 * True for the one retryable orchestrator fault: a Claude abort that names plan mode on the loop's
 * first orchestrator turn (ADR 0164). Any other kind, turn, or reason ends the loop. A repair turn
 * inside one decision keeps the turn count, and a refused finish starts a new turn.
 * @param {{ action: string, reason?: string }} action
 * @param {{ orchestratorTurns: number, orchestratorKind: string | null }} state
 */
function isRetryablePlanModeAbort(action, { orchestratorTurns, orchestratorKind }) {
  return (
    orchestratorTurns === 1 &&
    orchestratorKind === "claude" &&
    action?.action === "abort" &&
    typeof action.reason === "string" &&
    PLAN_MODE_ABORT_REASON.test(action.reason)
  );
}

/**
 * Runs the orchestrator loop. Returns `{ exitCode: 0, summary, unresolvedCompare, gate }`, plus
 * `headCompare: "verified"` for a passing `compareHead` finish, when the orchestrator returns
 * `finish`. It returns `{ exitCode: 1 | 2, reason, gate }` when an abort, a main work tree stop, or
 * a refusal ends the loop. It returns the same shape when the step limit leaves work unfinished.
 *
 * A first-turn Claude `abort` whose reason names plan mode is retried once instead (ADR 0164).
 * `gate` is the completion gate state, which the headless CLI records in the transcript for a
 * later `--continue-from`. Throws on fatal controller errors: orchestrator failure, detected mutation,
 * or cancel. A finish that records `unresolvedCompare` emits an `unresolved-compare` event and
 * reports `unresolvedCompare: true`, which the headless CLI maps to `UNRESOLVED_COMPARE_EXIT`.
 *
 * Finish gates: `evaluateFinish` in `finish-gate.mjs` owns every condition, the refusal order, the
 * corrective-turn rule, and the events. A worker turn resets the reviewed state to none, and only
 * a reviewer turn establishes it, so after a worker turn the gates need a later reviewer turn.
 * - `requireCi`: the PR head must match the last reviewer turn's reviewed state and every required
 *   check must pass. A pass on a base branch with no required check emits `no-required-checks`.
 * - `compareHead`: the PR head must match the last reviewed state, for a repository whose
 *   required-check sources are unreadable. A pass emits `head-compare` and reports
 *   `headCompare: "verified"`.
 * - `pr`: the run declares its delivery PR, so a finish must pass `requireCi` for the same PR.
 * - `requireAccept`: a finish needs a later reviewer accept with a non-empty checks value after a worker
 *   turn, or at least one reviewer report with no worker turn.
 * - `mode: "review-only"`: a finish needs a completed reviewer turn, whatever it returned.
 *
 * A worker turn whose result carries `mainWorkTreeChanged` ends the run with no further turn, and
 * its `result` event carries `mainWorkTreeStop` (ADR 0405). The exit code is 1, or 130 when a
 * cancel ends the run first. `earlierStoppedTurn` gives such a result to the first orchestrator
 * turn of a continuation.
 *
 * `mode`: the loop policy, with the values of the interactive `--mode`. `review-only`
 * dispatches no worker, so the CLI refuses `pr`, `requireAccept`, and `requireCi`, and the loop
 * refuses a `run_worker` action.
 * `continued`: the run resumes the sessions of an earlier headless run. With neither `pr` nor
 * `requireCi`, it takes `earlierPr`, the PR that the earlier run declared (see
 * `declaredPrFromTranscript`), and emits a `pr-declared` event with `restored: true`. The gate
 * state is restored only when `earlierGate` (see `gateFromTranscript`) is valid and
 * the work tree has the head and digest of its last reviewer turn. Otherwise it
 * resets and counts the work as unreviewed, so a finish under `requireAccept`
 * needs a reviewer accept in this run. A restore takes `lastReviewed` from the
 * current snapshot, never from the record.
 * `copyLocalFiles` (default true): before the first turn and snapshot, copies the
 * untracked, ignored local files of the main work tree into a linked `cwd` and
 * emits one `local-files` event with the copied, existing, and skipped names
 * (ADR 0018, ADR 0277). A headless run has no previous run state, so it adopts
 * nothing and its turn window covers only the copied files.
 * `testCmd`: runs in `cwd` before each reviewer turn. The result is advisory
 * `testRun` evidence in the reviewer prompt and the result event. `testCmdTimeout`
 * bounds one run in seconds (ADR 0017).
 * `workerNoShell`: deny the built-in process-launch tools of every worker turn through the worker
 * CLI's own flag or config (ADR 0243, ADR 0247). Only a worker turn receives the option, so a
 * reviewer turn keeps its own guard. The CLI must enforce the denial, which the parser checks.
 * `workerNoBrowser`: deny the built-in browser tools of every worker turn through the worker CLI's
 * own flag or config (ADR 0244, ADR 0249). Only a worker turn receives the option.
 * `isolateRoles`: the normalized roles that receive the isolation flags of ADR 0392 on each turn.
 * `workerNote`: a statement for the first worker turn of the run, independent of the init task.
 * The batch passes the uncommitted state of a work tree that a task replacement stopped.
 * `fallbackWorkerModel`: the worker model selected after two timed-out worker turns in a row.
 * It keeps the worker CLI and effort and starts a new worker session; null keeps the model.
 * `onModelChange(role, from, to, at)` records a worker model switch and is awaited before the
 * timeout report; the CLI writes the transcript there.
 * `onWorkerTimeouts({ count, fallbackWorkerModel })` reports each timeout count of two or more.
 * `reviewerSandbox`: the mode of a Codex reviewer turn: `none` (default, runs
 * `danger-full-access`), `read-only`, or `workspace-write` with network off. A
 * reviewer that is not Codex has no mode. The reviewer and orchestrator prompts
 * state it, and worker turns get none. The mutation check wraps every reviewer
 * turn (ADR 0019, ADR 0038).
 * `onSessionAssigned(roleName, id)`: awaited for any role whose adapter pre-assigns
 * a session id (the Claude adapter), before its CLI starts, and with `null` when
 * the CLI rejected the id. It does not change the role state. The caller records
 * the id and its unconfirmed mark (ADR 0016).
 * `onWorkerBoundary()`: awaited before each worker CLI starts, after each worker result, and after a
 * pull request declaration of that turn (ADR 0370).
 * `earlierDelivered`: the `delivered` record of the earlier orchestrator role. The loop removes
 * `orchestrator.delivered` at its start and writes it again when it ends (ADR 0415).
 * @param {object} options
 * @returns {Promise<({ exitCode: 0, summary: object, unresolvedCompare: boolean, headCompare?: "verified" } | { exitCode: 1 | 2, reason: string }) & { gate: object }>}
 */
export async function runLoop(options) {
  const excerptState = { privateDir: null };
  const delivery = await createDelivery(options.earlierDelivered, options.roles.orchestrator, {
    cwd: options.cwd,
    persist: Boolean(options.transcript),
  });
  try {
    return await runLoopBody(options, excerptState, delivery);
  } finally {
    await delivery.save();
    if (excerptState.privateDir !== null) {
      await rm(excerptState.privateDir, { recursive: true, force: true }).catch((err) => {
        logWarn(
          `orchestrator: the private excerpt directory could not be removed (${err?.code ?? "error"})`,
        );
      });
      await rmdir(dirname(excerptState.privateDir)).catch(() => {});
    }
  }
}

async function runLoopBody(options, excerptState, delivery) {
  const {
    task,
    cwd,
    maxSteps = DEFAULT_MAX_STEPS,
    timeout,
    signal,
    roles,
    agents = defaultAgents,
    requireAccept = false,
    pr = null,
    requireCi = null,
    compareHead = null,
    testCmd: testCmdText = null,
    testCmdTimeout = null,
    reviewerSandbox = "none",
    // The worker shell policy of the run (ADR 0243, ADR 0247). Every worker turn then denies its
    // shell tool through the adapter (OpenCode limit: ADR 0421), and no reviewer turn receives the option.
    workerNoShell = false,
    // The worker browser policy of the run (ADR 0244, ADR 0249). Every worker turn then denies its
    // browser tools through the adapter (OpenCode limit: ADR 0421), and no reviewer turn receives the option.
    workerNoBrowser = false,
    // The normalized roles that receive the isolation flags of ADR 0392 on each turn.
    isolateRoles = [],
    // Immutable startup-file baseline loaded from `--continue-from` or captured before start (ADR 0317).
    startupFileGuard = null,
    onStartupFileGuardInit = null,
    // The configured session prompt-byte bound (ADR 0255). Null disables it.
    sessionPromptBytes = null,
    // The context limit of the run as `{ tokens, named }` (ADR 0414). Null passes no setting.
    contextLimit = null,
    mode = null,
    continued = false,
    earlierGate = null,
    earlierPr = null,
    earlierChildReport = null,
    // The latest worker report of the earlier run, for a replaced conversation (ADR 0325).
    earlierWorkerReport = null,
    // The stopped worker turn of an earlier run that no orchestrator action followed (ADR 0405).
    earlierStoppedTurn = null,
    copyLocalFiles = true,
    // A statement for the first worker turn of this run. The batch uses it to carry the
    // uncommitted state of a work tree that a task replacement stopped.
    workerNote = null,
    fallbackWorkerModel = null,
    onModelChange = null,
    onWorkerTimeouts = null,
    onSessionAssigned,
    // Awaited before each worker CLI starts, after each worker result, and after a pull request
    // declaration of that turn, so the caller can record the boundary (ADR 0370).
    onWorkerBoundary = null,
    transcript = null,
    gh,
    readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
    // A test replaces the bounded OS read on a timed-out orchestrator turn.
    readAsleep = readAsleepMs,
    onEvent = () => {},
  } = options;

  const { orchestrator, worker, reviewer } = roles;
  // One warning at the start of the run for each role whose CLI takes no limit (ADR 0414).
  warnUncoveredContextLimit(contextLimit, [
    ["orchestrator", orchestrator.kind],
    ["worker", mode === "review-only" ? null : worker?.kind],
    ["reviewer", reviewer?.kind],
  ]);
  // One run-level latch shared by every Codex role, the orchestrator included.
  const runWarningLatch = { warned: false };
  const guardPolicyActive = workerNoShell || workerNoBrowser || startupFileGuard !== null;
  if (continued && guardPolicyActive && !startupFileGuard) {
    throw new Error(
      "This continued policy run has no startupFileGuard baseline. Earlier turns ran without the guard, so start a new run.",
    );
  }
  let startupGuard = null;
  let workerNotePending = typeof workerNote === "string" && workerNote.trim() !== "";
  let workerTimeoutStreak = 0;
  // Only the Codex adapter applies a mode, so any other reviewer has none.
  const sandboxMode = reviewer?.kind === "codex" ? reviewerSandbox : null;

  const earlierDeclaredPr = continued ? earlierPr : null;

  // The task issue body is hashed at the start and compared before each child turn and after each
  // worker turn. A continued run takes a new baseline at its start.
  const issueRefs = taskIssueRefs(task);
  const issueTracker = issueRefs.length > 0 ? createTaskIssueTracker() : null;
  const readIssue = () =>
    readTaskIssue({
      refs: issueRefs,
      stored: issueTracker?.pending ?? issueTracker?.stored ?? null,
      cwd,
      gh,
      signal,
      timeoutMs: readTimeoutMs,
    });
  if (issueTracker) {
    await issueTracker.read(readIssue);
    issueTracker.commit();
  }

  // A continued run keeps the PR that the earlier run declared. The CLI refuses a conflict first,
  // and this check holds for any other caller, before the first child spawn.
  refuseDeclaredPrConflict(earlierDeclaredPr, { pr, requireCi, mode, compareHead });
  // The compare is for a run with no declared PR, because a declared PR ends through its gate. The
  // CLI refuses the flags first, and this check holds for any other caller.
  if (compareHead !== null && (pr !== null || requireCi !== null)) {
    throw new Error(COMPARE_HEAD_INPUT_REFUSAL);
  }

  // Only a `rulesets-unreadable` result of the gate read lets the compare replace the declaration
  // (ADR 0186). Any other result, a failed or timed-out read included, refuses the compare at init.
  // A cancel ends the run.
  const compareDeclared = compareHead !== null && earlierDeclaredPr !== null;
  if (compareDeclared) {
    const unreadable = await unreadableGateReason({
      pr: compareHead,
      cwd,
      gh,
      timeoutMs: readTimeoutMs,
      signal,
    });
    if (unreadable?.code !== RULESETS_UNREADABLE_CODE) {
      throw new Error(readableCompareRefusal(compareHead));
    }
  }
  const continuedPr = compareDeclared ? null : earlierDeclaredPr;

  // A declared PR whose required-check sources the gate cannot read could only end through `abort`,
  // so the start refuses it before any child spawn. A continued run that restored its PR
  // makes no read here: the earlier run read at its own start when it took `--pr`, or before it
  // declared a PR that a worker turn opened.
  const readAtStart = pr !== null && continuedPr === null;
  // The fork head of the run's pull request, kept for the run. The start read's own `pr view`
  // reply feeds it through a pass-through wrapper, so the start makes no second read. A worker
  // turn reads it when the startup reply is absent, failed, or names another pull request. A
  // continued run that restored its PR makes no start read, so its first worker turn reads. A
  // failed startup derivation warns nothing: the required-check read already warned, and the next
  // worker turn reads again. A cancel is never turned into a warning here.
  let runFork = null;
  if (readAtStart) {
    let startPrView = null;
    const startGh = gh ?? runGh;
    const forkSpyGh = (args, spyCwd, options) =>
      startGh(args, spyCwd, options).then((reply) => {
        if (args[0] === "pr" && args[1] === "view" && String(args[2]) === String(pr)) {
          startPrView = reply;
        }
        return reply;
      });
    const unreadable = await unreadableGateReason({
      pr,
      cwd,
      gh: forkSpyGh,
      timeoutMs: readTimeoutMs,
      signal,
    });
    if (unreadable) {
      throw new Error(unreadableGateRefusal(`--pr ${pr}`, unreadable.message));
    }
    try {
      if (startPrView && startPrView.status === 0) {
        const head = await forkFromPrInfo(parseGhJson(`gh pr view ${pr}`, startPrView.stdout), {
          cwd,
          signal,
          timeoutMs: readTimeoutMs,
        });
        if (head && !head.failed) {
          runFork = { pr, head };
        }
      }
    } catch (err) {
      if (readProp(err, "isCanceled") === true || signal?.aborted === true) throw err;
      runFork = null;
    }
  }

  logInfo(`agent loop started (cwd: ${cwd}, maxSteps: ${maxSteps})`);

  // Before the first child spawn and the first snapshot, so the copied files are
  // present for every turn. They are ignored, so no snapshot lists them.
  let copiedLocalFiles = [];
  if (copyLocalFiles) {
    const report = await copyIntoWorkTree(cwd, {}, { signal });
    if (report) {
      copiedLocalFiles = report.copied;
      onEvent({ type: "local-files", ...report });
    }
  }

  // Capture the immutable startup-file baseline after any copy of ignored local files and before the
  // first agent process, outside every mutation check (ADR 0317).
  const getCopilotSessionIds = () =>
    [orchestrator, worker, reviewer]
      .filter((r) => r?.kind === "copilot" && typeof r.sessionId === "string" && r.sessionId !== "")
      .map((r) => r.sessionId);
  if (guardPolicyActive) {
    const top = await readTopLevel(cwd, { signal });
    const root = top.exitCode === 0 && top.stdout ? top.stdout : cwd;
    const baseline = startupFileGuard ?? (await captureStartupBaseline({ cwd, root }));
    if (!startupFileGuard) {
      await onStartupFileGuardInit?.(baseline);
    }
    startupGuard = { baseline, cwd, root, getCopilotSessionIds };
  }

  function stopLoop(exitCode, detail) {
    // A recorded unresolved compare leaves the loop on 0 while the headless
    // process exits UNRESOLVED_COMPARE_EXIT, so the log names it.
    const marker = detail.unresolvedCompare
      ? ", unresolved compare recorded"
      : detail.headCompare
        ? ", head compare verified"
        : "";
    logInfo(`agent loop stopped (exit ${exitCode}${marker})`);
    // The gate state travels with the result, so the CLI can record it in the
    // transcript for a later `--continue-from` to check against a replay.
    return {
      exitCode,
      ...detail,
      gate,
    };
  }

  let stepsUsed = 0;
  // The latest parsed child report, for a fresh orchestrator checkpoint (ADR 0255).
  let latestChildReport =
    earlierChildReport ?? (continued ? (reviewer?.lastReport ?? worker?.lastReport ?? null) : null);
  // Held apart from the role record, which a worker model switch clears (ADR 0325).
  let latestWorkerReport = earlierWorkerReport;
  // A null report leaves its role a record (issue #2720). The role record holds it, so the
  // transcript carries it to a later run. That run drops it for another task. It also drops one
  // with no next result when the child session is new. A continued role with no record and no
  // explicit null is unknown, so this run proves no delivery and its instructions hold the rules.
  const unknownFollowUps =
    continued && [worker, reviewer].some((role) => role.followUp === undefined);
  if (unknownFollowUps) delivery.clear();
  const taskDigest = sha256(task);
  for (const role of [worker, reviewer]) {
    const followUp = role.followUp;
    if (
      followUp &&
      (followUp.task !== taskDigest ||
        (!followUp.answered && followUp.sessionId !== role.sessionId))
    ) {
      role.followUp = null;
    }
  }
  // An accepted action drops each record and ends an unknown state. A dispatch keeps the record of
  // its own role until that role returns a result (`answered`), so the next accepted action drops it.
  const settleFollowUps = (dispatched = null) => {
    for (const role of [worker, reviewer]) {
      if (!role.followUp || role !== dispatched || role.followUp.answered) role.followUp = null;
    }
  };
  // Completion gate state. Without `mode`, a worker turn marks work mode,
  // and work mode needs a later reviewer accept. A run with no worker turn maps
  // to review-only and needs at least one reviewer report. `mode: "review-only"`
  // refuses a worker action. It also refuses a finish before a reviewer turn.
  //
  // A continued run restores the earlier run's gate state only when it is valid
  // and the current work tree is the state that run's last reviewer turn
  // reviewed. The CLI derives `earlierGate` from the result events of the
  // earlier transcript, never from a stored flag.
  // Otherwise it resets conservatively: the tree counts as changed and
  // unreviewed, so a reviewer accept on the current state is what
  // `--require-accept` needs, and `reviewerRan`, `lastReviewed`, and the
  // review-only turn flag start empty, so every gate reads only this run.
  const restoredGate = continued ? await matchingGate(earlierGate, cwd, { signal }) : null;
  // `reviewerTurnDispatched` counts any reviewer turn, whatever it returned, while `reviewerRan`
  // counts only one that ended `ok`, because `--require-accept` reads that one.
  // `lastReviewed` is the runtime-owned identity of the last reviewer turn that the `--require-ci`
  // gate reads. Any later turn resets it, so a change made after that review cannot be gated
  // against the older head.
  let gate = restoredGate ?? (continued ? resetGate() : freshGate());
  let finishRefused = false;
  // The number of orchestrator turns the loop has run. The plan-mode retry applies only to the
  // first one, because a refused finish starts a new turn without charging a step (ADR 0164).
  let orchestratorTurns = 0;
  // The PR input of the run: `--pr` from the start, or the one PR that the runtime resolves after
  // a worker turn when the run has neither `--pr` nor `--require-ci` (ADR 0043). It changes once,
  // from null to a number, and only the runtime sets it. A continued run with neither flag takes
  // the PR that the earlier run declared, so the declared-PR finish rule survives `--continue-from`.
  const restoredPr = pr === null && requireCi === null ? continuedPr : null;
  let declaredPr = pr ?? restoredPr;
  // The PR that a worker turn opened and the runtime refused to declare, because the required-check
  // sources are unreadable. The finish compares its head with the reviewed commit, as
  // `--compare-head` does (ADR 0052). A continuation does not restore it from the transcript, which
  // restores the PR of a `pr-declared` record only. It compares that PR when the caller passes
  // `compareHead`, as a batch resume does (ADR 0328), and otherwise resolves it again after its own
  // worker turn.
  let undeclaredPr = null;
  // The PR number that a reviewer prompt names as PR work when the run declares none. It follows
  // the PR of the latest worker turn, and a turn that reads no PR clears it. It reaches no finish
  // gate, so the compare above stays in force.
  let reviewerPromptPr = null;
  // The PR that the finish gate checks: `--require-ci`, or the PR that the runtime declared. A PR
  // that only `--pr` names has no gate, because that flag is a child-free run input that carries
  // none. A PR that the runtime resolved is not an operator input and no child chose it, so the
  // gate applies to it (ADR 0045).
  let gatedPr = requireCi ?? continuedPr;
  // The prompt inputs stay as the run started, so a rebuilt replacement-session prompt changes no
  // line except the delivered-state rule. Only `declaredPr` changes when the runtime declares a PR.
  const promptPr = declaredPr;
  const promptRequireCi = gatedPr;
  // The event is written for every continuation of a declared run, except one that replaces the
  // declaration with its own compare. A later continuation reads the declaration from the event.
  if (continued && earlierPr !== null && compareHead === null) {
    logInfo(`runtime kept PR ${earlierPr}, which the earlier run declared`);
    onEvent({ type: "pr-declared", pr: earlierPr, stepsUsed: 0, restored: true });
  }

  // The caller persists a pre-assigned id before the CLI starts, so a parent crash during a first
  // turn leaves it. The role state is not touched here: the adapter owns it.
  const assignedHook = onSessionAssigned && ((roleName) => (id) => onSessionAssigned(roleName, id));

  // Rebuilt for a replacement orchestrator conversation, so a declaration that the runtime made
  // after a worker turn reaches the new session. The start inputs are held fixed; `declaredPrRule`
  // is the fact that a PR is declared by any route, and `initialPrompt` reads it only for the rule.
  const buildInstructions = (overrides = {}) =>
    initialPrompt({
      task,
      maxSteps,
      requireAccept,
      pr: promptPr,
      declaredPrRule: declaredPr !== null || continuedPr !== null,
      requireCi: promptRequireCi,
      compareHead,
      reviewerSandbox: sandboxMode,
      mode,
      workerNoShell,
      continued,
      startRead: readAtStart,
      gateRestored: restoredGate !== null,
      timeout,
      cwd,
      orchestratorKind: orchestrator?.kind ?? null,
      reviewerKind: reviewer?.kind ?? null,
      unknownFollowUps,
      ...overrides,
    });
  const instructions = buildInstructions();

  let excerptDir = null;
  if (transcript !== null && transcript !== undefined) {
    const transcriptPath = resolve(transcript);
    let inside = true;
    try {
      const root = await workTreeRoot(cwd, { signal });
      inside = await isInsideByIdentity(root, transcriptPath);
    } catch (err) {
      if (readProp(err, "isCanceled")) throw err;
      inside = true;
    }
    if (!inside) {
      excerptDir = join(dirname(transcriptPath), `${basename(transcriptPath)}.excerpts`);
    }
  }
  if (excerptDir === null) {
    excerptState.privateDir = join(stateRoot(), "excerpts", randomUUID());
    excerptDir = excerptState.privateDir;
  }
  let excerptWritten = false;
  const writeExcerptFor = async (role, kind, text) => {
    const written = await writeExcerptFile({ dir: excerptDir, role, kind, text });
    if (written !== null) excerptWritten = true;
    return written;
  };
  const currentExcerptDir = () => (excerptWritten ? excerptDir : null);

  const readOrchestratorCheckpoint = (report, { omitReport = false } = {}) =>
    readCheckpoint({
      cwd,
      signal,
      report,
      stepsUsed,
      maxSteps,
      roleName: "orchestrator",
      writeExcerpt: (kind, text) => writeExcerptFor("orchestrator", kind, text),
      omitReport,
    });

  const orchAdapter = createOrchestratorAdapter({
    agents,
    cwd,
    buildInstructions,
    delivery,
    task,
    buildContinuation: (taskChanged) =>
      continuationPrompt({
        task: taskChanged ? task : null,
        maxSteps,
        gateRestored: restoredGate !== null,
        mode,
        newSessionRoles: Object.entries(
          mode === "review-only" ? { reviewer } : { worker, reviewer },
        )
          .filter(([, role]) => !role.sessionId)
          .map(([name]) => name),
      }),
    assignedHook,
    startupGuard,
    runWarningLatch,
    isolate: isolateRoles.includes("orchestrator"),
    contextLimit: turnContextLimit(contextLimit),
    onEvent,
    getStepsUsed: () => stepsUsed,
    getCheckpoint: (options = {}) => readOrchestratorCheckpoint(latestChildReport, options),
    hasWorkerReport: () => latestWorkerReport !== null,
    getWorkerCheckpoint: () =>
      latestWorkerReport === null ? null : readOrchestratorCheckpoint(latestWorkerReport),
    getExcerptDir: currentExcerptDir,
    getFollowUps: () => ({ worker: worker.followUp, reviewer: reviewer.followUp }),
  });

  // The result prompt of one child turn, with an over-limit report or response in an excerpt file.
  const buildResultPrompt = async (result, fields) => {
    let preparedResult = result;
    let excerpts = {};
    if (result.status === "ok") {
      const limitedReport =
        "report" in result
          ? await limitChildReport({
              report: result.report,
              writeExcerpt: (kind, text) => writeExcerptFor(result.role, kind, text),
            })
          : { report: result.report, excerpt: null };
      const needsRaw = !result.report || result.reportOutsideBlockException;
      const limitedRaw = needsRaw
        ? await limitChildRaw({
            text: result.response,
            writeExcerpt: (kind, text) => writeExcerptFor(result.role, kind, text),
          })
        : null;
      preparedResult = {
        ...result,
        ...("report" in result ? { report: limitedReport.report } : {}),
        ...(limitedRaw === null ? {} : { response: limitedRaw.text }),
      };
      excerpts = {
        ...(limitedReport.excerpt === null ? {} : { report: limitedReport.excerpt }),
        ...(limitedRaw?.excerpt ? { raw: limitedRaw.excerpt } : {}),
      };
    }
    // Rendered at each send, because only the send knows what its conversation holds.
    const render = (delivered) =>
      resultPrompt({
        result: preparedResult,
        excerpts,
        maxSteps,
        mode,
        orchestratorKind: orchestrator?.kind ?? null,
        timeout,
        cwd,
        ...fields,
        delivery: delivered,
      });
    // This result states the facts of its own null report.
    render.nullReportRole = isNullReport(result) ? result.role : null;
    return render;
  };
  const isNullReport = (result) => result.status === "ok" && "report" in result && !result.report;
  const holdsReport = (result) =>
    result.status === "ok" && result.report !== null && result.report !== undefined;

  let prompt = instructions;
  // True when `prompt` carries the result of a worker turn (ADR 0325).
  let promptHoldsWorkerResult = false;
  // True when `prompt` holds the same report that the context checkpoint omits (ADR 0391).
  let promptHoldsReport = false;
  // True when the first turn takes the instructions before `prompt`.
  let withInstructions = false;
  // `earlierStoppedTurn` is a stopped result that no orchestrator action followed (ADR 0405).
  if (earlierStoppedTurn !== null) {
    const { result, taskIssueChanged } = earlierStoppedTurn;
    prompt = await buildResultPrompt(result, {
      stepsUsed: 0,
      taskIssueChanged,
      followsNullReport: Boolean(worker.followUp),
      // A dropped record means another task or child session, so the report has no follow-up turn.
      reportFollowUp: worker.followUp !== null,
      resumedWorkerModel: worker.model ?? "CLI default",
      // The note of a pull request number that this run does not hold is dropped.
      declaredPr: earlierStoppedTurn.declaredPr === declaredPr ? declaredPr : null,
      undeclaredPr: earlierStoppedTurn.undeclaredPr === compareHead ? compareHead : null,
    });
    promptHoldsWorkerResult = true;
    promptHoldsReport = holdsReport(result);
    withInstructions = true;
  }

  while (true) {
    let action;
    try {
      action = await decide({
        agent: orchAdapter,
        state: orchestrator,
        prompt,
        holdsWorkerResult: promptHoldsWorkerResult,
        holdsPromptReport: promptHoldsReport,
        withInstructions,
        options: { cwd, timeout, signal, mode, getExcerptDir: currentExcerptDir },
      });
    } catch (err) {
      if (readProp(err, "name") !== "MutationError") {
        // A MutationError is already logged at the detection site in withMutationCheck.
        logError(`orchestrator turn failed: ${errorLine(err)}`);
        if (readProp(err, "timedOut")) {
          await logTimedOutTurnAsleep(err, { readAsleep, signal });
        }
      }
      throw err;
    }

    withInstructions = false;
    orchestratorTurns += 1;
    onEvent({ type: "action", action, stepsUsed });

    if (action.action === "finish") {
      const outcome = await evaluateFinish({
        action,
        mode,
        requireAccept,
        pr: declaredPr,
        requireCi: gatedPr,
        compareHead: compareHead ?? undeclaredPr,
        compareFlag: compareHead !== null,
        gate,
        finishRefused,
        stepsUsed,
        maxSteps,
        cwd,
        gh,
        signal,
        onEvent,
        stopLoop,
      });
      if (outcome.stop) {
        // Only an accepted finish exits 0.
        if (outcome.stop.exitCode === 0) settleFollowUps();
        return outcome.stop;
      }
      finishRefused = true;
      prompt = outcome.prompt;
      promptHoldsWorkerResult = false;
      promptHoldsReport = false;
      continue;
    }

    if (action.action === "abort") {
      if (
        isRetryablePlanModeAbort(action, {
          orchestratorTurns,
          orchestratorKind: orchestrator?.kind ?? null,
        })
      ) {
        logWarn(
          `retrying the first orchestrator turn after a plan-mode abort: ${errorLine(action.reason)}`,
        );
        prompt = planModeRetryPrompt(action.reason, mode);
        promptHoldsWorkerResult = false;
        promptHoldsReport = false;
        continue;
      }
      settleFollowUps();
      return stopLoop(1, { reason: action.reason });
    }

    // review-only dispatches no worker, the same hard guard the interactive path
    // applies to `--role worker`. The run ends rather than retrying the action,
    // because a corrective turn would cost a step to reach the state the run
    // started in.
    if (mode === "review-only" && action.action === "run_worker") {
      onEvent({ type: "refusal", reason: REVIEW_ONLY_WORKER_REFUSAL, stepsUsed });
      return stopLoop(1, { reason: REVIEW_ONLY_WORKER_REFUSAL });
    }

    if (stepsUsed >= maxSteps) {
      return stopLoop(2, { reason: "Step limit reached with work remaining." });
    }

    const isWorkerDispatch = action.action === "run_worker";
    const targetRole = isWorkerDispatch ? worker : reviewer;
    const roleName = isWorkerDispatch ? "worker" : "reviewer";
    // The pre-turn read runs before the step is charged. A cancel during it starts no child and
    // uses no step.
    let taskIssueChanged = null;
    let childPrompt = action.prompt;
    if (issueTracker) {
      const changedBefore = await issueTracker.read(readIssue);
      throwIfCanceled(signal, roleName);
      if (changedBefore) childPrompt = `${childPrompt}\n\n${TASK_ISSUE_CHANGED_CHILD_LINE}`;
      taskIssueChanged = issueTracker.field();
    }
    // Compare startup files against the immutable baseline before charging a step or spawning (ADR 0317).
    if (startupGuard) {
      let startupCheck;
      try {
        startupCheck = await checkStartupFilesAgainstBaseline({
          baseline: startupGuard.baseline,
          cwd: startupGuard.cwd,
          root: startupGuard.root,
          roleName,
          copilotSessionIds: startupGuard.getCopilotSessionIds(),
        });
      } catch (err) {
        const reason = errorLine(err);
        onEvent({ type: "refusal", reason, stepsUsed });
        return stopLoop(1, { reason });
      }
      if (startupCheck.refused) {
        onEvent({ type: "refusal", reason: startupCheck.error, stepsUsed });
        return stopLoop(1, { reason: startupCheck.error });
      }
    }
    // The fork state for the worker push rule: the completed GitHub read is kept for the run,
    // and the remotes are matched again, from the current push URLs, before this worker turn. A
    // failed read warns once and reads again on the next worker turn. A cancel ends the turn
    // without charging it.
    let turnFork = null;
    if (isWorkerDispatch && gh) {
      const forkPr = declaredPr ?? requireCi;
      if (forkPr !== null) {
        let head = runFork?.pr === forkPr ? runFork.head : null;
        if (!head) {
          try {
            const read = await readRunFork({
              pr: forkPr,
              cwd,
              gh,
              signal,
              timeoutMs: readTimeoutMs,
            });
            if (read && read.failed === true) {
              logWarn(`worker: the fork read of PR ${forkPr} failed; keeping the base push rule`);
            } else if (read) {
              runFork = { pr: forkPr, head: read };
              head = read;
            }
          } catch (err) {
            if (readProp(err, "isCanceled") === true || signal?.aborted === true) throw err;
            logWarn(`worker: the fork read of PR ${forkPr} failed; keeping the base push rule`);
          }
        }
        if (head && head.isFork === true) {
          try {
            const remote = await findForkRemote(cwd, head.headIdentity, {
              signal,
              timeoutMs: readTimeoutMs,
            });
            turnFork = { ...head, remote };
          } catch (err) {
            if (readProp(err, "isCanceled") === true || signal?.aborted === true) throw err;
            logWarn(`worker: the fork read of PR ${forkPr} failed; keeping the base push rule`);
          }
        }
      }
    }
    stepsUsed += 1;
    settleFollowUps(targetRole);
    const sendWorkerNote =
      isWorkerDispatch && (workerNotePending || worker.timeoutWorkerNotePending === true);
    const pendingWorkerNotes = [];
    if (workerNotePending && typeof workerNote === "string" && workerNote.trim() !== "") {
      pendingWorkerNotes.push(workerNote);
    }
    if (worker.timeoutWorkerNotePending === true) pendingWorkerNotes.push(WORKER_TIMEOUT_NOTE);
    let workerModelSwitched = false;

    if (isWorkerDispatch) await onWorkerBoundary?.();
    let result;
    try {
      result = await runChild({
        agents,
        role: targetRole,
        roleName,
        prompt: childPrompt,
        task,
        workerNote: sendWorkerNote ? pendingWorkerNotes.join("\n\n") : null,
        cwd,
        timeout,
        signal,
        stepsUsed,
        // The declared PR, or the gated PR when none is declared, is known before
        // the turn and supplies the reviewer with the required-check status. A run with neither
        // reads nothing, and the reviewer keeps its own
        // read. The CLI refuses a `--pr` and a `--require-ci` that name different PRs.
        pr: declaredPr ?? requireCi,
        // The fork state read before the step was charged, or null for a base-repository run.
        fork: turnFork,
        // Every PR the run knows reaches the worker body-edit gate through one input.
        knownPr: knownRunPr({ declaredPr, requireCi, compareHead, undeclaredPr }),
        // A known PR that the run does not declare reaches the reviewer prompt as PR work. The
        // title and body check then renders (ADR 0185). A `--compare-head` PR is known at start,
        // and a refused worker PR names another. The status read and the finish gates use their
        // own inputs.
        reviewerPr: reviewerPromptPr ?? compareHead,
        // The command text comes from the `--test-cmd` run input only (ADR 0017).
        testCmd: testCmdInput(testCmdText, testCmdTimeout),
        reviewerSandbox: sandboxMode,
        workerNoShell,
        workerNoBrowser,
        isolateRoles,
        startupGuard,
        runWarningLatch,
        localFilesCopied: copiedLocalFiles,
        excerptDir,
        lastReport: targetRole.lastReport ?? null,
        maxSteps,
        sessionPromptBytes,
        contextLimit: turnContextLimit(contextLimit),
        requiredCheckSourceUnreadable: compareHead !== null || undeclaredPr !== null,
        ...(assignedHook ? { onSessionAssigned: assignedHook(roleName) } : {}),
        gh,
        readTimeoutMs,
        onEvent,
      });
    } catch (err) {
      // A fatal error ends the run with no result event, so the command result and the
      // work tree compare the runtime already read are emitted here, and the transcript
      // keeps them (ADR 0017).
      const evidence = pickTurnEvidence(failedTurnEvidence(err));
      for (const { field, type, key } of TURN_EVIDENCE_EVENTS) {
        if (evidence[field]) {
          onEvent({ type, role: roleName, [key]: evidence[field], fatal: true, stepsUsed });
        }
      }
      throw err;
    }
    if (sendWorkerNote) {
      workerNotePending = false;
      delete worker.timeoutWorkerNotePending;
    }
    if (result.status === "ok" && result.report) {
      targetRole.lastReport = checkpointReport(result.report);
      targetRole.lastReportAt = new Date().toISOString();
      latestChildReport = result.report;
      if (isWorkerDispatch) latestWorkerReport = result.report;
    }
    // The post-turn read runs before the result event, so the event, the result prompt, and the
    // field agree. A cancel during it writes the event with no `taskIssueChanged` and ends the run.
    // A cancel during the later pull request lookup keeps the event as written, but the parent sees
    // no result prompt.
    let canceledAfterRead = false;
    if (issueTracker && isWorkerDispatch) {
      await issueTracker.read(readIssue);
      canceledAfterRead = Boolean(signal?.aborted);
      taskIssueChanged = canceledAfterRead ? null : issueTracker.field();
    }
    const changedMain =
      isWorkerDispatch && result.mainWorkTreeChanged?.length ? result.mainWorkTreeChanged : null;
    // This one record is the evidence of a main work tree stop (ADR 0405).
    // Set before the event, so one transcript write holds the result and the record it sets or
    // answers.
    const pendingFollowUp = targetRole.followUp;
    const followsNullReport = Boolean(pendingFollowUp);
    if (isNullReport(result)) {
      targetRole.followUp = {
        task: taskDigest,
        sessionId: targetRole.sessionId,
        ...(isWorkerDispatch ? {} : { reviewed: result.reviewed ?? null }),
      };
    } else if (pendingFollowUp) {
      targetRole.followUp = {
        ...pendingFollowUp,
        answered: true,
        ...(targetRole.sessionId === pendingFollowUp.sessionId ? {} : { otherSession: true }),
      };
    }
    onEvent({
      type: "result",
      role: roleName,
      result,
      stepsUsed,
      ...(taskIssueChanged ? { taskIssueChanged } : {}),
      ...(changedMain ? { mainWorkTreeStop: true } : {}),
    });
    // Before the pull request lookup, so a kill during the lookup leaves the worker turn ended.
    if (isWorkerDispatch) await onWorkerBoundary?.();
    if (canceledAfterRead) throwIfCanceled(signal, roleName);
    if (isWorkerDispatch) {
      if (result.timedOut === true) {
        workerTimeoutStreak += 1;
        const count = workerTimeoutStreak;
        const mainWorkTreeChanged = Array.isArray(result.mainWorkTreeChanged)
          ? result.mainWorkTreeChanged.length > 0
          : Boolean(result.mainWorkTreeChanged);
        const fallback =
          typeof fallbackWorkerModel === "string" && fallbackWorkerModel !== ""
            ? fallbackWorkerModel
            : null;
        let switched = null;
        if (
          count >= WORKER_TIMEOUT_LIMIT &&
          fallback !== null &&
          !sameModel(worker.kind, worker.model ?? null, fallback) &&
          !mainWorkTreeChanged &&
          stepsUsed < maxSteps
        ) {
          const from = worker.model ?? null;
          const at = new Date().toISOString();
          worker.model = fallback;
          clearChangedRoleSession(worker);
          settleSessionPromptBytes(worker, 0);
          worker.timeoutWorkerNotePending = true;
          await onModelChange?.("worker", from, fallback, at);
          workerModelSwitched = true;
          switched = fallback;
          workerTimeoutStreak = 0;
        }
        if (count >= WORKER_TIMEOUT_LIMIT) {
          onWorkerTimeouts?.({ count, fallbackWorkerModel: switched });
        }
      } else {
        workerTimeoutStreak = 0;
      }
    }

    // Set whatever the turn returned: a reviewer turn that ended in a handled error
    // is still the report a `review-only` finish records. The replay of a
    // continued run applies the same transition.
    gate = applyResult(gate, roleName, result);
    finishRefused = false;

    let newlyDeclared = null;
    let newlyUndeclared = null;
    if (isWorkerDispatch && declaredPr === null && requireCi === null && compareHead === null) {
      const resolved = await declareWorkerPr({ result, cwd, gh, signal, readTimeoutMs });
      newlyDeclared = resolved.pr;
      if (newlyDeclared !== null) {
        declaredPr = newlyDeclared;
        gatedPr = newlyDeclared;
        undeclaredPr = null;
        reviewerPromptPr = null;
        onEvent({ type: "pr-declared", pr: declaredPr, stepsUsed });
      } else if (resolved.undeclaredPr !== null) {
        // A later worker turn can refuse another PR, and the latest one is the PR to compare.
        // An earlier undeclared PR stays the compare target when a later turn names none. The
        // compare reads the PR state, so a PR that is closed or merged refuses the finish.
        undeclaredPr = newlyUndeclared = resolved.undeclaredPr;
        reviewerPromptPr = { number: resolved.undeclaredPr, repo: resolved.repo };
        onEvent({ type: "pr-undeclared", pr: undeclaredPr, stepsUsed });
      } else if (result.status === "ok") {
        // A worker turn that reads no PR, or whose read fails, leaves a run with no prompt PR.
        reviewerPromptPr = null;
      }
    }

    // The disk keeps the pull request number that the lookup added.
    if (newlyDeclared !== null || newlyUndeclared !== null) await onWorkerBoundary?.();
    // After the lookup, so the transcript names the pull request of the stopped turn.
    if (changedMain !== null) {
      return stopLoop(1, {
        reason: `A main work tree change was observed during a worker turn: ${changedMain.join(", ")}. The runtime stopped the run. Check the change, then continue the run with --continue-from.`,
      });
    }
    prompt = await buildResultPrompt(result, {
      followsNullReport,
      stepsUsed,
      workerModelSwitched,
      declaredPr: newlyDeclared,
      undeclaredPr: newlyUndeclared,
      taskIssueChanged,
    });
    promptHoldsWorkerResult = isWorkerDispatch;
    promptHoldsReport = holdsReport(result);
    // The hash moves only after the result prompt carried the field or the unchanged read.
    issueTracker?.commit();
  }
}

/**
 * Builds the adapter that runs each orchestrator turn under the mutation check.
 * `getStepsUsed` is read at each call, because the loop advances the count between turns.
 * `assignedHook` is the `onSessionAssigned` wrapper of the loop, or a falsy value when the caller
 * records no session id.
 *
 * An adapter sets `conversationReplaced` when a resume ran the turn in a new conversation, which
 * a later prompt reaches without `instructions`. The turn is read-only, so a rerun repeats no edit:
 * the rerun of a later prompt carries the instructions before that prompt, and the answer of a rerun
 * replaces the one that the first call gave. Each call has its own mutation check, so an edit of the first call is
 * detected before the rerun can restore it. The earlier turns of the old conversation are lost.
 * One replacement rerun only (ADR 0016). A context-limit failure of any of these calls has its own
 * single retry (ADR 0255).
 *
 * The checkpoint condition: `getWorkerCheckpoint` has a report, and returns null without one, and
 * its read succeeds. Under it, the rerun of a prompt that holds no worker result carries the
 * checkpoint. A prompt of the instructions alone already holds them, so it is rerun only to add the
 * checkpoint. A short continuation prompt holds none, so its rerun sends the full first prompt. A
 * prompt of the instructions alone to a session with no id, or with a carried mark, goes to a
 * conversation known to be new. It holds the checkpoint under the same condition, and the
 * replacement rerun skips it.
 *
 * A failed turn leaves the mark on a state that holds a session id whose conversation has not
 * received its replacement text, and every other exit leaves none. A call delivers its text when
 * the adapter returns. A plain prompt that another conversation answered is not delivered, unless
 * the resumed conversation was known to be new before the call. After a call that lands in another conversation, the
 * prompt-byte sum holds that call's prompt, and each further call there adds its prompt (ADR 0325).
 *
 * `p` is a string, or a function `(delivery) => string` for a result prompt. `delivery` records what
 * the conversation is proven to hold, so a held field rule is named and not repeated (ADR 0415). A
 * call proves its text only when it completes in the same conversation, with a compaction check
 * that completed and found none. Any other outcome clears the record. The first prompt of a run
 * whose conversation holds the same instructions is `buildContinuation(taskChanged)`.
 *
 * `getFollowUps` returns the record of each `report: null` turn. A prompt takes the note of each
 * one, with the rule that its text lacks. A result prompt takes none for the null report that it
 * states, or for a proven rule, unless another child session ran the next turn.
 * @param {object} options
 */
function createOrchestratorAdapter({
  agents,
  cwd,
  buildInstructions,
  delivery,
  task,
  buildContinuation,
  assignedHook,
  startupGuard = null,
  runWarningLatch,
  isolate = false,
  contextLimit = null,
  onEvent,
  getStepsUsed,
  getCheckpoint,
  hasWorkerReport,
  getWorkerCheckpoint,
  getExcerptDir = () => null,
  getFollowUps = () => ({}),
}) {
  // A failed read costs the report and never the run.
  const workerCheckpoint = async () => {
    try {
      return await getWorkerCheckpoint();
    } catch (err) {
      if (readProp(err, "isCanceled")) throw err;
      logWarn(`orchestrator: the worker checkpoint read failed: ${errorLine(err)}`);
      return null;
    }
  };
  return {
    async run(state, p, options) {
      let {
        holdsWorkerResult = false,
        holdsPromptReport = false,
        withInstructions = false,
        held: undelivered = null,
        ...opts
      } = options;
      // Rebuilt each turn, so a runtime declaration made after a worker turn is in the
      // instructions that a replacement conversation receives.
      const instructions = buildInstructions();
      const digestInstructions = buildInstructions(DIGEST_INPUTS);
      // The first prompt of the run. A result prompt is a function, so it never equals the text.
      const first = p === instructions;
      let lastCallCompacted = false;
      let lastCallUnknown = false;
      const call = (text, onReturn) => {
        const resumedUnconfirmed = state.sessionId !== null && state.sessionUnconfirmed === true;
        let compacted = false;
        let unknown = false;
        lastCallCompacted = false;
        lastCallUnknown = false;
        return withMutationCheck(
          cwd,
          "orchestrator",
          async () => {
            try {
              const invokeOpts = assignedHook
                ? { ...opts, onSessionAssigned: assignedHook("orchestrator") }
                : { ...opts };
              invokeOpts.runWarningLatch = runWarningLatch;
              delete invokeOpts.excerptDir;
              const grantDir = getExcerptDir();
              if (grantDir) invokeOpts.excerptDir = grantDir;
              if (isolate) invokeOpts.isolate = true;
              if (contextLimit) invokeOpts.contextLimit = contextLimit;
              if (startupGuard) invokeOpts.startupGuard = startupGuard;
              return await invoke({
                agents,
                state,
                roleName: "orchestrator",
                prompt: text,
                opts: invokeOpts,
                onEvent,
                stepsUsed: getStepsUsed(),
                onReturn,
                onCompacted: (value, unchecked) => {
                  compacted = value;
                  unknown = unchecked;
                },
              });
            } catch (err) {
              // A refused ownership check clears the mark, and the orchestrator does not rerun that
              // turn: its error has no `promptNotSent`. The missing prompt would start a session
              // with no task. The id stays, so it keeps the mark and the next resume checks it
              // again. The restore sits inside the
              // mutation check, because a failed snapshot after the turn replaces this error with
              // one that wraps it.
              if (
                resumedUnconfirmed &&
                readProp(err, "sessionMissing") &&
                state.sessionId !== null
              ) {
                state.sessionUnconfirmed = true;
              }
              throw err;
            }
          },
          { signal: opts.signal },
        ).finally(() => {
          lastCallCompacted = compacted;
          lastCallUnknown = unknown;
          if (compacted) state.compactedInstructionsPending = true;
          settleSessionPromptBytes(state);
        });
      };
      // A mark from an earlier run names a conversation that never received its replacement text.
      // It is read before the call, because an adapter clears it at the start of a turn.
      const carriedReplaced = state.conversationReplaced === true;
      delete state.conversationReplaced;
      // A compaction mark names a conversation that needs the instructions again.
      const carriedCompacted = state.compactedInstructionsPending === true;
      if (carriedReplaced || carriedCompacted) delivery.clear();
      // For a conversation known to be new, the first prompt is the replacement text.
      const knownNew = first && (carriedReplaced || !state.sessionId);
      // The text of one send with the rules it carries in full. Only a plain send to the held
      // conversation names a held rule.
      const render = (plain = false) => {
        const rules = [];
        const rendering = {
          holds: plain ? delivery.holds : () => false,
          carry: (rule) => rules.push(rule),
        };
        if (typeof p !== "function") return { text: p, rules };
        return { text: p(rendering), rules, result: true, nullReportRole: p.nullReportRole };
      };
      // Appends the note of each record to a prompt that does not state it.
      const withFollowUps = ({ text, rules = [], result = false, nullReportRole = null }) => {
        const carried = [...rules];
        const notes = [];
        for (const [role, followUp] of Object.entries(getFollowUps())) {
          if (!followUp) continue;
          const rule = reportFollowUpRule(role);
          const missing = !text.includes(rule);
          const stated = role === nullReportRole || delivery.holds(rule);
          if (result && stated && !followUp.otherSession) continue;
          notes.push(followUpNote(role, followUp, missing ? rule : null));
          if (missing) carried.push(rule);
        }
        return { text: [text, ...notes].join("\n\n"), rules: carried };
      };
      // The text for a conversation that holds no earlier turn. It puts the `held` result, which
      // that conversation never received, before the repair prompt.
      const wrapped = (wrap, before = undelivered) => {
        const { text, rules } = render();
        if (before === null) return { text: wrap(text), rules };
        const earlier = before({ holds: () => false, carry: (rule) => rules.push(rule) });
        return { text: wrap(`${earlier}\n\n${text}`), rules };
      };
      // True while a replaced conversation has not received its replacement text.
      let pending = carriedReplaced || (knownNew && hasWorkerReport());
      // True when the last call landed in another conversation.
      let landed = false;
      const includesInstructions = (text) => text === instructions || text.startsWith(instructions);
      // The one place that reads the outcome of a call for the marks and the delivery record.
      // `invoke()` settles the byte sum. `plain` marks the prompt as it is, with no replacement text.
      const send = async (message, { plain = false, continuation = false } = {}) => {
        const { text, rules } = withFollowUps({ ...message, result: plain && message.result });
        let returned = false;
        let response;
        try {
          response = await call(text, () => {
            returned = true;
          });
        } finally {
          landed = state.conversationReplaced === true;
          delete state.conversationReplaced;
          if (returned) pending = landed && plain && !knownNew;
          else pending ||= landed;
          if (returned && includesInstructions(text) && !lastCallCompacted) {
            delete state.compactedInstructionsPending;
          }
        }
        // Only a completed call reaches this point. A thrown turn clears the record below.
        if (lastCallUnknown || (landed && !knownNew)) {
          delivery.clear();
        } else {
          const carriesInstructions = includesInstructions(text);
          delivery.confirm({
            instructions: carriesInstructions ? digestInstructions : null,
            task: carriesInstructions || continuation ? task : null,
            rules,
          });
        }
        return response;
      };
      const firstPrompt = (checkpoint, trigger) =>
        checkpoint === null
          ? instructions
          : `${instructions}\n\n${checkpointBlock(checkpoint, trigger).trim()}`;
      let contextLimitRetryUsed = false;
      const retryAtContextLimit = async (err) => {
        if (readProp(err, "errorKind") !== "context-limit" || contextLimitRetryUsed) {
          return null;
        }
        contextLimitRetryUsed = true;
        logWarn("orchestrator: context limit reached. Starting a fresh conversation.");
        clearRoleSession(state);
        pending = true;
        const checkpoint = await getCheckpoint?.({ omitReport: holdsPromptReport });
        return send(
          first
            ? { text: firstPrompt(checkpoint, "context-limit") }
            : wrapped((text) =>
                replacedConversationPrompt(instructions, text, checkpoint, "context-limit"),
              ),
        );
      };
      // The prompt of a turn that restarts in a conversation that holds no earlier turn.
      const replacedMessage = (checkpoint) =>
        first
          ? { text: firstPrompt(checkpoint, "conversation-replaced") }
          : wrapped((text) =>
              replacedConversationPrompt(instructions, text, checkpoint, "conversation-replaced"),
            );
      // An adapter that finds the session missing before it sends the prompt (ADR 0430) gets one
      // new conversation. Any other missing session ends the run.
      const sendOrRestart = async (message, options) => {
        try {
          return await send(message, options);
        } catch (err) {
          if (!readProp(err, "sessionMissing") || !readProp(err, "promptNotSent")) throw err;
          logWarn(
            `orchestrator: session ${state.sessionId} is missing; rerunning the turn with its instructions`,
          );
          clearRoleSession(state);
          pending = true;
          return send(replacedMessage(holdsWorkerResult ? null : await workerCheckpoint()));
        }
      };
      const sendWithRecovery = async (message, options) => {
        try {
          return await sendOrRestart(message, options);
        } catch (err) {
          const recovered = await retryAtContextLimit(err);
          if (recovered === null) throw err;
          return recovered;
        }
      };
      try {
        // A run whose conversation holds these instructions sends the state that changed instead.
        const held = first || withInstructions ? delivery.held() : null;
        const continuation = held?.instructions === sha256(digestInstructions);
        let initial;
        let options = {};
        if (knownNew) {
          const direct = await workerCheckpoint();
          initial = { text: firstPrompt(direct, "conversation-replaced") };
        } else if (carriedReplaced && carriedCompacted) {
          initial = wrapped((text) => replacedConversationPrompt(instructions, text));
        } else if (carriedCompacted) {
          initial = first
            ? { text: compactedConversationPrompt(instructions, p) }
            : wrapped((text) => compactedConversationPrompt(instructions, text), null);
        } else if (continuation) {
          const changed = buildContinuation(held.task !== sha256(task));
          const message = first ? { text: "" } : render(true);
          initial = first
            ? { text: changed }
            : { ...message, text: `${changed}\n\n${ANSWER_BELOW}\n\n${message.text}` };
          options = { plain: true, continuation: true };
        } else if (withInstructions) {
          initial = wrapped((text) => `${instructions}\n\n${ANSWER_BELOW}\n\n${text}`);
        } else {
          initial = render(true);
          options = { plain: true };
        }
        let response = await sendWithRecovery(initial, options);
        // A cancel can land in the post-turn snapshot, after the adapter returned.
        throwIfCanceled(opts.signal, "orchestrator");
        if (landed && !contextLimitRetryUsed && !knownNew) {
          const checkpoint = holdsWorkerResult ? null : await workerCheckpoint();
          // A first prompt already holds the instructions, so only a checkpoint earns its rerun. A
          // continuation prompt holds none.
          if (!first || continuation || checkpoint !== null) {
            logWarn(
              "orchestrator: conversation was replaced; rerunning the turn with its instructions",
            );
            response = await sendWithRecovery(replacedMessage(checkpoint));
          }
          throwIfCanceled(opts.signal, "orchestrator");
        }
        return response;
      } catch (err) {
        // A thrown turn proves no delivery.
        delivery.clear();
        // A failed or canceled turn keeps the id the CLI reported (ADR 0027, decision 5).
        if (pending && state.sessionId) state.conversationReplaced = true;
        throw err;
      }
    },
  };
}

const ANSWER_BELOW = "Ignore the request above to choose a first action. Answer the prompt below.";

/** Builds the prompt of a fresh orchestrator conversation, with an optional checkpoint. */
function replacedConversationPrompt(instructions, p, checkpoint = null, trigger = null) {
  const suffix = checkpoint === null ? "" : `\n\n${checkpointBlock(checkpoint, trigger).trim()}`;
  return `${instructions}\n\nThe conversation restarted and earlier turns are lost. ${ANSWER_BELOW}${suffix}\n\n${p}`;
}

/** Builds the prompt of an orchestrator conversation that a CLI compacted. */
function compactedConversationPrompt(instructions, p) {
  if (p === instructions) return `${instructions}\n\nThe conversation was compacted.`;
  return `${instructions}\n\nThe conversation was compacted. ${ANSWER_BELOW}\n\n${p}`;
}

/**
 * Resolves the PR that a worker turn opened, for a run with no PR input (ADR 0043). The head
 * compared is the work tree head that the runtime read after the turn, never a child report.
 * Returns `pr`, the PR number or null when the run stays undeclared, and `undeclaredPr`, the PR
 * refused for an unreadable source, or null. That PR gets the head compare at finish, and `repo`
 * is the `host/owner/repo` the resolver read. A refusal to name one PR is logged as a warning. The
 * exception is no PR at all, which is the usual state of a task with no PR.
 * @returns {Promise<{ pr: number | null, undeclaredPr: number | null, repo: string | null }>}
 */
async function declareWorkerPr({ result, cwd, gh, signal, readTimeoutMs }) {
  if (result.status !== "ok") return { pr: null, undeclaredPr: null, repo: null };
  const resolved = await resolveWorkerPr({
    cwd,
    head: result.workTree?.head ?? null,
    gh,
    signal,
    timeoutMs: readTimeoutMs,
    // The same read as the start of a `--pr` run: a declared PR whose gate cannot read the
    // required-check sources could only end through `abort`, so the run stays undeclared.
    // The resolver runs it before its final identity check, so a head, branch, or remote that
    // moves during it leaves the run undeclared too (ADR 0043).
    confirm: async (pr) => {
      const unreadable = await unreadableGateReason({
        pr,
        cwd,
        gh,
        timeoutMs: readTimeoutMs,
        when: "before declaring it",
        signal,
        // A transient failure of this one read can leave a declared run that no finish can pass, so
        // the read retries inside its bound before the run stays undeclared (ADR 0233).
        retryTransient: true,
      });
      return unreadable
        ? `PR ${pr} is not declared, because the repository rulesets cannot be read. The gate cannot tell which required checks the base branch requires, so the --require-ci gate refuses every finish of a declared run. The runtime compares the PR head with the reviewed commit at finish instead (head compare), reads no required-check source, and claims no check result.`
        : null;
    },
  });
  if (resolved.pr === null) {
    if (resolved.quiet) return { pr: null, undeclaredPr: null, repo: null };
    // A trusted reason names no untrusted text, so the recovery stays whole.
    (resolved.trusted ? logWarnFull : logWarn)(
      `no PR declared after the worker turn: ${resolved.reason}`,
    );
    return {
      pr: null,
      undeclaredPr: resolved.undeclaredPr ?? null,
      repo: resolved.repo ?? null,
    };
  }
  logInfo(`runtime declared PR ${resolved.pr} after the worker turn`);
  return { pr: resolved.pr, undeclaredPr: null, repo: resolved.repo ?? null };
}
