import { basename, join } from "node:path";
import { defaultAgents, runAgent } from "./agents/index.mjs";
import {
  byteLength,
  childRan,
  clearRoleSession,
  settleSessionPromptBytes,
  throwIfCanceled,
} from "./agents/shared.mjs";
import { readCheckpoint } from "./lib/checkpoint.mjs";
import { directoryHasEntries, writeExcerptFile } from "./lib/limits.mjs";
import { settleInOrder } from "./lib/map-in-batches.mjs";
import { errorLine, firstErrorLine, readableErrorText, readProp } from "./lib/error-message.mjs";
import { readRequiredChecks } from "./lib/checks/ci-gate.mjs";
import { DEFAULT_READ_TIMEOUT_MS } from "./lib/checks/gh-api.mjs";
import { clearGitIdentityReads } from "./lib/git-read.mjs";
import { logError, logInfo, logWarn } from "./lib/log.mjs";
import {
  checkStartupFilesAgainstBaseline,
  StartupFileGuardError,
} from "./lib/startup-file-guard.mjs";
import { createReviewerScratch, removeReviewerScratch } from "./lib/reviewer-scratch.mjs";
import { createReviewedTurn } from "./lib/reviewed-turn.mjs";
import { logTimedOutTurnAsleep, readAsleepMs } from "./lib/sleep-assertion.mjs";
import {
  copiedTaskReportRecordLabels,
  outsideReportRecordMatch,
  parseReportRecord,
} from "./lib/report-record.mjs";
import {
  diffSnapshots,
  isFatalTurnError,
  MutationError,
  reviewedState,
  snapshot,
  withMutationCheck,
} from "./lib/snapshot.mjs";
import { reportLateChangedPaths, runTestCmd } from "./lib/test-cmd.mjs";
import {
  carryTurnEvidence,
  failedTurnEvidence,
  pickTurnEvidence,
} from "./lib/evidence/turn-evidence.mjs";
import { createTurnEvidence } from "./lib/evidence/turn-evidence-window.mjs";
import {
  HOOK_EVIDENCE_READ_BOUND_MS,
  hookOutsideSlotEntries,
  readHookEvidence,
} from "./lib/evidence/hook-outside-slot.mjs";
import { beginEvidenceRead, forceCancelSignal } from "./lib/sigint.mjs";
import { addKeptPids, checkKeptPids } from "./lib/turn-end-kept.mjs";
import { reviewerPrompt, taskNamesTrackingIssue } from "./prompts/reviewer.mjs";
import { bodyEditRulesNeeded, workerPrompt } from "./prompts/worker.mjs";

// Default time bound of the whole post-turn shared Git read, which takes no turn signal.
const SHARED_GIT_READ_BOUND_MS = 10_000;

// Characters that JSON.stringify leaves literal and that could break or forge a log line.
const LOG_KEY_SPECIAL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * The class marks an adapter set on a failed turn, each only when valid.
 * `transient` is a failure the provider is expected to clear, and `refusal` is a prompt failure.
 * `refusedModel` means the CLI refused the model, and `errorKind` names a context limit.
 * `quotaExhausted` means a retry cannot clear a quota stop.
 * `quotaResetAt` is the ISO reset time of a long rate-limit wait.
 */
function errorMarks(err) {
  const transient = readProp(err, "transient");
  const refusal = readProp(err, "refusal");
  const refusedModel = readProp(err, "refusedModel");
  const errorKind = readProp(err, "errorKind");
  const quotaExhausted = readProp(err, "quotaExhausted") === true;
  const quotaResetAt = readProp(err, "quotaResetAt");
  return {
    ...(typeof transient === "string" ? { transient } : {}),
    ...(typeof refusal === "string" ? { refusal } : {}),
    ...(typeof refusedModel === "string" ? { refusedModel } : {}),
    ...(errorKind === "context-limit" ? { errorKind } : {}),
    ...(quotaExhausted ? { quotaExhausted } : {}),
    ...(quotaExhausted && typeof quotaResetAt === "string" && quotaResetAt !== ""
      ? { quotaResetAt }
      : {}),
  };
}

/**
 * Quotes one unknown key for a warning line. JSON.stringify escapes quotes, backslashes, and the
 * ASCII control range; each remaining control, format, line, or paragraph character becomes a
 * visible code-point escape so a name cannot break or forge a log line.
 * @param {string} key
 * @returns {string}
 */
function logQuotedUnknownKey(key) {
  return JSON.stringify(key).replace(LOG_KEY_SPECIAL, (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 0xffff
      ? `\\u${codePoint.toString(16).padStart(4, "0")}`
      : `\\u{${codePoint.toString(16)}}`;
  });
}

// The role fields that a session clear and a first turn change.
const SESSION_FIELDS = [
  "sessionId",
  "sessionUnconfirmed",
  "conversationReplaced",
  "bodyEditRulesPending",
  "taskSentTo",
  "pendingFullRules",
  "compactedInstructionsPending",
  "sessionPromptBytes",
];

// Task of the preamble-only worker turn that follows a replaced conversation.
const PREAMBLE_ONLY_TASK =
  "No task this turn. Reply with the single word OK and change nothing. The rules above apply to every later turn.";

// Prompt of the task-only reviewer turn that follows a replaced conversation. Its reply is dropped.
const TASK_ONLY_REVIEW =
  "No review this turn. Reply with the single word OK, change nothing, and give no verdict. The init task above applies to every later turn.";

/**
 * Every CLI call goes through here. Emits one `invocation` event per call, carrying the
 * usage the adapter exposed on `state.usage`, and clears that field so it never lingers.
 * The prompt bytes join `state.sessionPromptBytes` before the adapter and its `opts.onTurnTmpdir`
 * write, or at `onPromptStart` on a turn that reads first. `onSend(true)` reports the count, and
 * `onAdapterCall(true)` runs directly before the adapter, or at `onPromptStart`. A failed write,
 * `promptNotSent`, or an error that shows a never-started process withdraws a count through
 * `onSend(false)`, and the last two run `onAdapterCall(false)`. A call that sent its prompt into a
 * replaced conversation stores only its own bytes.
 */
export async function invoke({
  agents,
  state,
  roleName,
  prompt,
  opts,
  onEvent,
  stepsUsed,
  onReturn,
  onSend,
  onAdapterCall,
  onCompacted,
}) {
  delete state.usage;
  delete state.assistantMessages;
  delete state.shellDenied;
  delete state.contextTokens;
  delete state.conversationCompacted;
  delete state.compactionUnknown;
  const promptBytes = byteLength(prompt);
  const emit = (status, err) => {
    const contextTokens =
      typeof state.contextTokens === "number" && Number.isFinite(state.contextTokens)
        ? state.contextTokens
        : null;
    delete state.contextTokens;
    const conversationCompacted = state.conversationCompacted === true;
    delete state.conversationCompacted;
    const compactionUnknown = state.compactionUnknown === true;
    delete state.compactionUnknown;
    // Only the orchestrator has no result event to carry its quota marks.
    const orchestratorError = roleName === "orchestrator" && status === "error";
    const quotaExhausted = orchestratorError && readProp(err, "quotaExhausted") === true;
    const quotaResetAt = orchestratorError ? readProp(err, "quotaResetAt") : null;
    const event = {
      type: "invocation",
      role: roleName,
      status,
      stepsUsed,
      promptBytes,
      contextTokens,
      ...(conversationCompacted ? { conversationCompacted: true } : {}),
      ...(compactionUnknown ? { compactionUnknown: true } : {}),
      ...(quotaExhausted ? { quotaExhausted: true } : {}),
      ...(quotaExhausted && typeof quotaResetAt === "string" && quotaResetAt !== ""
        ? { quotaResetAt }
        : {}),
    };
    if (state.usage) {
      event.usage = state.usage;
      delete state.usage;
    }
    logInfo(
      `${roleName}: invocation ${status} stepsUsed=${stepsUsed} promptBytes=${promptBytes} contextTokens=${contextTokens ?? "null"}`,
    );
    onCompacted?.(conversationCompacted, compactionUnknown);
    onEvent(event);
  };
  const { startupGuard, ...agentOpts } = opts ?? {};
  if (startupGuard?.baseline) {
    const getCopilotSessionIds = () => [
      ...(typeof startupGuard.getCopilotSessionIds === "function"
        ? startupGuard.getCopilotSessionIds()
        : []),
      ...(state?.kind === "copilot" && typeof state.sessionId === "string" && state.sessionId !== ""
        ? [state.sessionId]
        : []),
    ];
    // Compare the current startup files against the immutable run baseline directly before
    // every agent CLI spawn (ADR 0317).
    const check = await checkStartupFilesAgainstBaseline({
      baseline: startupGuard.baseline,
      cwd: startupGuard.cwd,
      root: startupGuard.root,
      env: startupGuard.env,
      roleName,
      copilotSessionIds: getCopilotSessionIds(),
      deps: startupGuard.deps,
    });
    if (check.refused) {
      throw new StartupFileGuardError(check.error);
    }
    // A guarded turn gives the adapter this compare for a later process. The default name is the
    // session export.
    agentOpts.checkStartupFiles = (processName = "opencode-export") =>
      checkStartupFilesAgainstBaseline({
        baseline: startupGuard.baseline,
        cwd: startupGuard.cwd,
        root: startupGuard.root,
        env: startupGuard.env,
        roleName: processName,
        copilotSessionIds: getCopilotSessionIds(),
        deps: startupGuard.deps,
      });
  }
  // The state before the count, or null while the call has sent nothing.
  let unsent = null;
  const send = () => {
    if (unsent !== null) return;
    unsent = { bytes: state.sessionPromptBytes, replaced: state.conversationReplaced };
    // The mark then names only a replacement by this call.
    delete state.conversationReplaced;
    const prior = Number.isSafeInteger(unsent.bytes) ? unsent.bytes : 0;
    state.sessionPromptBytes = prior + promptBytes;
    onSend?.(true);
  };
  const withdraw = () => {
    if (unsent === null) return;
    state.sessionPromptBytes = unsent.bytes;
    if (unsent.bytes === undefined) delete state.sessionPromptBytes;
    if (unsent.replaced !== undefined) state.conversationReplaced = unsent.replaced;
    unsent = null;
    onSend?.(false);
  };
  const reach = () => {
    send();
    onAdapterCall?.(true);
  };
  const { onTurnTmpdir } = agentOpts;
  let turnRecord;
  // The callee gets a copy, so a later write names no process that ended before it.
  const saveRecord = async () => {
    try {
      await onTurnTmpdir?.({ ...turnRecord });
    } catch (err) {
      withdraw();
      throw err;
    }
  };
  // The Codex adapter calls this inside its own run, so a failed record write withdraws the count.
  // A turn that reads first counts at `onPromptStart`, so no stored state holds the prompt
  // during its read.
  agentOpts.onTurnTmpdir = async (record, readsFirst) => {
    turnRecord = record;
    if (!readsFirst) send();
    await saveRecord();
  };
  agentOpts.onPromptStart = async () => {
    send();
    if (turnRecord) await saveRecord();
    onAdapterCall?.(true);
  };
  let response;
  try {
    response = await runAgent(
      state,
      prompt,
      { ...agentOpts, role: roleName },
      agents,
      onReturn,
      reach,
    );
  } catch (err) {
    if (readProp(err, "promptNotSent") === true || !childRan(err)) {
      withdraw();
      onAdapterCall?.(false);
    }
    emit("error", err);
    throw err;
  } finally {
    // The child turn ended, so the identity reads that follow start fresh.
    clearGitIdentityReads();
    // An unsent call can hold the mark of an earlier call, so it settles no replacement.
    const replaced = unsent !== null && state.conversationReplaced === true;
    settleSessionPromptBytes(state, replaced ? promptBytes : null);
    // An orchestrator turn has no result to carry the flag (ADR 0035), so it keeps none. A child
    // turn leaves it for `runChild`, which reads it and clears it.
    if (roleName === "orchestrator") delete state.shellDenied;
  }
  emit("ok");
  return response;
}

/**
 * Runs one read-only probe turn in a new session and reads `state.resolvedModel` and
 * `state.initModel` from it. The probe is a child turn, so it runs under the same mutation
 * check as a reviewer turn. A probe that changes the work tree throws `MutationError`, a failed
 * snapshot throws `SnapshotError`, and `signal` cancels the CLI call. Every error is thrown, never
 * returned as a result, because the caller refuses the continuation on any failure.
 * A probe of the worker role is a worker turn, so it carries the run's shell and browser
 * policies; a probe of any other role carries none (ADR 0247, ADR 0249). A probe of a named
 * isolated role carries the isolation flags (ADR 0392).
 * @param {{ agents?: object, state: object, roleName: string, cwd: string, timeout?: number | null, signal?: AbortSignal, workerNoShell?: boolean, workerNoBrowser?: boolean, isolateRoles?: string[] }} options
 */
export async function runProbeTurn({
  agents = defaultAgents,
  state,
  roleName,
  cwd,
  timeout,
  signal,
  workerNoShell = false,
  workerNoBrowser = false,
  isolateRoles = [],
  startupGuard = null,
}) {
  await withMutationCheck(
    cwd,
    roleName,
    () =>
      invoke({
        agents,
        state,
        roleName,
        prompt: "Reply with the single word OK.",
        opts: {
          cwd,
          readOnly: true,
          ...(roleName === "worker" && workerNoShell === true ? { noShell: true } : {}),
          ...(roleName === "worker" && workerNoBrowser === true ? { noBrowser: true } : {}),
          ...(isolateRoles.includes(roleName) ? { isolate: true } : {}),
          ...(startupGuard ? { startupGuard } : {}),
          timeout,
          signal,
          onInitModel: (model) => {
            if (model) state.initModel = model;
          },
        },
        onEvent: () => {},
        stepsUsed: 0,
      }),
    { signal },
  );
  // A cancel can land in the post-turn snapshot, after the adapter returned.
  throwIfCanceled(signal, roleName);
}

/** @typedef {import("./lib/evidence/turn-evidence.mjs").TurnEvidence} TurnEvidence */

/**
 * Returns the PR the worker body-edit gate uses. A declared PR, `--pr`, `--require-ci`,
 * `--compare-head`, or a recorded worker-opened PR opens the gate.
 */
export function knownRunPr({
  declaredPr = null,
  pr = null,
  requireCi = null,
  compareHead = null,
  undeclaredPr = null,
  workerPr = null,
} = {}) {
  for (const value of [declaredPr, pr, requireCi, compareHead, undeclaredPr, workerPr]) {
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

/**
 * Run one worker or reviewer turn with the same guards as the headless loop.
 * Returns `{ role, status, response }` on success and `{ role, status: "error", error }` on a
 * handled failure. Throws on fatal errors: detected mutation, snapshot failure, or cancel.
 * Only an `ok` reviewer result carries `reviewed`, the work tree identity the runtime saw, and
 * `prChecks` when `pr` is set. An `error` result carries neither. A worker result carries
 * `workTree` on every outcome, because a turn that fails or is canceled can still commit (ADR 0231).
 * `reviewerPr` names the PR that the prompt treats as PR work when the run declares none, and a
 * null value falls back to `pr`.
 * @param {object} options
 * @returns {Promise<
 *   { role: string, status: "ok", response: string, report: object | null,
 *     verdict?: "accept" | "reject" | null, reportMissingLabels?: string[],
 *     reportUnknownKeys?: string[],
 *     reportRepairOutcome?: "not-run" | "failed" | "null" | "mismatched",
 *     reportOutsideBlockLabels?: string[], reportCopiedTaskLabels?: string[],
 *     shellDenied?: true, multiPartUnidentified?: true, reviewed?: object, workTree?: object, prChecks?: object } &
 *   TurnEvidence |
 *   { role: string, status: "error", error: string, timedOut?: true, transient?: string,
 *     refusal?: string, refusedModel?: string, errorKind?: "context-limit", quotaExhausted?: true,
 *     quotaResetAt?: string,
 *     workTree?: { head: string, clean: boolean } } & TurnEvidence
 * >}
 */
export async function runChild(options) {
  const {
    agents = defaultAgents,
    role,
    roleName,
    prompt,
    // The init task of the run. A first turn of the role, or a rerun as a first turn, shows it
    // under its own label. A later turn also shows it after a detected compaction.
    task = null,
    // A statement for the first worker turn of this run, independent of the init task. The batch
    // passes the uncommitted state of a work tree that a task replacement stopped.
    workerNote = null,
    cwd,
    timeout,
    signal,
    stepsUsed = 0,
    // The declared PR or `--require-ci`. The runtime reads its required-check status.
    pr = null,
    // The PR the run knows for the worker body-edit gate. A null value falls back to `pr`.
    knownPr = null,
    // The PR number the reviewer prompt names as PR work when the run declares none. A null value
    // falls back to `pr`.
    reviewerPr = null,
    testCmd = null,
    // The reviewer-only sandbox mode ("none", "read-only", or "workspace-write"). No other role
    // receives it, and null passes none (ADR 0019, ADR 0038).
    reviewerSandbox = null,
    // The worker shell policy of the run (ADR 0243). A worker turn then denies its shell tool
    // through the adapter (OpenCode limit: ADR 0421), and no reviewer turn receives the option.
    workerNoShell = false,
    // The worker browser policy of the run (ADR 0244). A worker turn then denies its browser tools
    // through the adapter (OpenCode limit: ADR 0421), and no reviewer turn receives the option.
    workerNoBrowser = false,
    // The normalized roles that receive the isolation flags of ADR 0392.
    isolateRoles = [],
    // Context object passed to `invoke()` so every agent CLI spawn compares startup files against
    // the immutable run baseline directly before launch (ADR 0317).
    startupGuard = null,
    requiredCheckSourceUnreadable = false,
    // The copied local paths whose sources the turn window hashes before and after the child call.
    // An absent or empty list reads no source.
    localFilesCopied = [],
    excerptDir = null,
    // The role's last parsed report, for a fresh-session checkpoint.
    lastReport = null,
    // The run's step budget, for the same checkpoint.
    maxSteps = null,
    // The configured session prompt-byte bound (ADR 0255). Null disables it.
    sessionPromptBytes = null,
    // The context limit `{ tokens, named }` that each adapter call receives (ADR 0414).
    contextLimit = null,
    // Awaited by the Claude adapter, which pre-assigns a session id, before its CLI starts, and
    // with `null` when the CLI rejected that id. Other adapters never call it. A dispatcher uses it
    // to persist the id ahead of a crash.
    onSessionAssigned,
    // Awaited after the private temporary directory of the turn exists and before its CLI starts,
    // for an adapter of any kind (ADR 0068). A dispatcher persists the record, and a later call
    // removes the directory of a dispatch that died mid-turn. A failed call fails the turn.
    onTurnTmpdir,
    // Called when the stored session of this call did not receive its prompt: another conversation
    // ran it, or the CLI has no such session. A dispatcher corrects its copy before the next write.
    onResumeMissed,
    // Called once the CLI has started, so the dispatcher can record which process the directory
    // belongs to. A rejection warns and never changes the turn.
    onTurnChild,
    // One run-level latch shared by every Codex role, so a rollout read warns once per run.
    runWarningLatch = null,
    // A test uses onMainWatch, mainWatchDeadlineMs, and mainReadDeadlineMs to bound the watch and
    // the main work tree read, tmpdirReadBoundMs to bound the worker inherited temporary directory
    // read, and tmpdirLiteralRoots to keep the host's `/tmp` out of the report.
    onMainWatch,
    mainWatchDeadlineMs,
    mainReadDeadlineMs,
    tmpdirReadBoundMs,
    tmpdirLiteralRoots,
    gh,
    readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
    sharedGitReadBoundMs = SHARED_GIT_READ_BOUND_MS,
    // A test replaces the bounded OS read of the timeout path.
    readAsleep = readAsleepMs,
    onEvent = () => {},
  } = options;

  // A turn-end cleanup of an earlier turn can leave a pid alive. POSIX only: Windows records
  // nothing and reads nothing (ADR 0240).
  const keepsTurnEndPids = process.platform !== "win32";
  if (keepsTurnEndPids) checkKeptPids(role, { roleName });

  // The guards are role prompt wrapping, a read-only reviewer, timeout, and cancel propagation.
  const isWorker = roleName === "worker";
  const isReviewer = roleName === "reviewer";
  const readOnly = !isWorker;
  const bodyEditPr = knownPr ?? pr;
  // Created before any prompt, so it reads the prompt byte sum of the last turn (ADR 0416).
  const reviewedTurn = isReviewer ? createReviewedTurn(role, cwd) : null;
  // Whether a call of this turn compacted the role conversation.
  let sessionCompacted = false;
  // Whether a compaction check of this turn could not complete.
  let compactionUnproven = false;
  // The body-edit gate for every turn of this call: the known PR and the init task never change
  // inside one call. A full worker turn sets or removes the pending mark from this gate.
  const bodyEditGateOpen = bodyEditRulesNeeded({ pr: bodyEditPr, task });
  // A resumed reviewer delta gets no task text, so the tracking gate uses the init task.
  const trackingGate = taskNamesTrackingIssue(task);
  // The runtime owns the pending full-rules state. Adapter writes to `conversationReplaced` only
  // set it. A successful full main turn or worker preamble turn without another detected compaction clears it without a new replacement.
  // A saved-prompt signal on a failed or canceled turn also clears it, and a later cancel does not
  // restore it. Any other cancel keeps pending full rules.
  const carriedReplaced = role.conversationReplaced === true;
  delete role.conversationReplaced;
  role.pendingFullRules = carriedReplaced || role.pendingFullRules === true;
  let replacementSeen = 0;
  const markPendingFullRules = () => {
    role.pendingFullRules = true;
    replacementSeen += 1;
  };
  const firstTurn = role.sessionId === null || role.pendingFullRules;
  let fullRulesCarried = firstTurn;
  // True once a resumed delta turn of this call really sent the body-edit rules. Only an
  // ok settlement clears the mark for that turn, so a failed or canceled turn keeps it.
  let bodyEditRulesCarried = false;
  let savedPromptDelivered = false;
  let failedTurn = null;
  // Whether a call since the last reset reached its adapter.
  let promptSent = false;
  // Whether the prompt of the latest `invokeWithTask` call reached the adapter call.
  let taskPromptReachedAdapter = false;
  // Whether the latest adapter call compacted the role conversation.
  let lastCallCompacted = false;
  // `taskNeeded` compares the session id that last carried the task with the current session id.
  const taskNeeded = () =>
    task !== null && (role.sessionId === null || role.taskSentTo !== role.sessionId);
  // The worker task rides in the first-turn preamble. The reviewer prompt carries it on any turn.
  const taskFor = (first) => (taskNeeded() && (!isWorker || first) ? task : null);
  // Sets `taskSentTo` to the session that carried the task, when that session is known.
  const recordTaskSent = (sessionId = role.sessionId) => {
    if (sessionId !== null && sessionId !== undefined) role.taskSentTo = sessionId;
  };
  // A failed turn settles against the session its turn ran in. A saved-prompt signal counts a
  // carried task sent. In the same current session it also clears pending full rules, clears the
  // replacement mark, and marks the prompt delivered. Otherwise a cancel counts a carried task
  // sent only when the prompt reached the adapter call, and a plain failure changes neither pending
  // full rules nor task delivery.
  const settleFailedTurn = (canceled) => {
    if (failedTurn === null) return;
    const { turnTask, savedPrompt, sessionId, reachedAdapter, compacted } = failedTurn;
    delete role.failedTurnSavedPrompt;
    // A detected compaction wins over the saved-prompt clear and over task delivery.
    if (compacted) {
      role.pendingFullRules = true;
      delete role.taskSentTo;
      return;
    }
    const sameSession = role.sessionId === sessionId;
    if (savedPrompt) {
      if (turnTask !== null) recordTaskSent(sessionId);
      if (sameSession) {
        role.pendingFullRules = false;
        delete role.conversationReplaced;
        savedPromptDelivered = true;
      }
    } else if (canceled && reachedAdapter && turnTask !== null) {
      recordTaskSent(sessionId);
    }
  };
  // The mode reaches the reviewer turn only. `readOnly` stays true there, so the mutation check
  // below still wraps the turn, and the orchestrator path never sets this input (ADR 0019, 0038).
  const sandbox = isReviewer ? reviewerSandbox : null;

  // The real path of the private temporary directory of each reviewer child call, for the package
  // store read. One call with no usable record makes the set unknown.
  const turnDirs = [];
  let turnDirUnknown = false;
  let grantExcerptDir = null;

  const invokeRole = async (finalPrompt) => {
    let recorded = false;
    let compacted = false;
    lastCallCompacted = false;
    if (grantExcerptDir === null && excerptDir !== null) {
      grantExcerptDir = (await directoryHasEntries(excerptDir)) ? excerptDir : "";
    }
    const tmpdirCallback = isReviewer
      ? async (record) => {
          // The directory is gone by the time of the read, so its path comes from the record.
          if (typeof record?.dir === "string" && typeof record.parentReal === "string") {
            recorded = true;
            turnDirs.push(join(record.parentReal, basename(record.dir)));
          }
          await onTurnTmpdir?.(record);
        }
      : onTurnTmpdir;
    try {
      return await invoke({
        agents,
        state: role,
        roleName,
        prompt: finalPrompt,
        opts: {
          cwd,
          readOnly,
          ...(grantExcerptDir ? { excerptDir: grantExcerptDir } : {}),
          ...(isWorker && workerNoShell === true ? { noShell: true } : {}),
          ...(isWorker && workerNoBrowser === true ? { noBrowser: true } : {}),
          ...(isolateRoles.includes(roleName) ? { isolate: true } : {}),
          ...(startupGuard ? { startupGuard } : {}),
          ...(sandbox ? { sandbox } : {}),
          ...(onSessionAssigned
            ? {
                // A withdrawn id ends the session the mark belongs to, so the mark goes before
                // the caller checkpoint writes the null id.
                onSessionAssigned: async (id) => {
                  if (!id) delete role.bodyEditRulesPending;
                  await onSessionAssigned(id);
                },
              }
            : {}),
          ...(tmpdirCallback ? { onTurnTmpdir: tmpdirCallback } : {}),
          ...(onTurnChild ? { onTurnChild } : {}),
          ...(onTurnEvidence ? { onTurnEvidence } : {}),
          ...(runWarningLatch ? { runWarningLatch } : {}),
          ...(contextLimit ? { contextLimit } : {}),
          ...(keepsTurnEndPids
            ? { onTurnEndSurvivors: (survivors) => addKeptPids(role, survivors, { roleName }) }
            : {}),
          timeout,
          signal,
        },
        onEvent,
        stepsUsed,
        onSend: (sent) => {
          promptSent = sent;
        },
        onAdapterCall: (reached) => {
          taskPromptReachedAdapter = reached;
        },
        onCompacted: (value, unknown) => {
          compacted = value;
          if (unknown) compactionUnproven = true;
        },
      });
    } finally {
      if (!recorded) turnDirUnknown = true;
      lastCallCompacted = compacted;
      // A detected compaction keeps the full rules and init task pending for the same conversation.
      if (compacted) {
        sessionCompacted = true;
        role.pendingFullRules = true;
        delete role.taskSentTo;
      }
      if (role.conversationReplaced === true) {
        markPendingFullRules();
        onResumeMissed?.();
      }
    }
  };

  // A resume that fails because the CLI has no such session leaves the stored id useless, and
  // every later turn would fail the same way. Clear the id and rerun the turn once as a first
  // turn, so a worker gets its preamble again and either role gets the init task again. The rerun belongs to the step already charged for
  // this turn: the failed resume ran no model turn, and the single rerun bounds the extra cost
  // (ADR 0016).

  const invokeWithTask = async (
    first,
    buildPrompt,
    { checkpoint = null, checkpointTrigger = null } = {},
  ) => {
    if (first) role.pendingFullRules = true;
    // A full worker turn decides the mark before the adapter call, so a session assignment
    // checkpoint persists the value for the session the turn runs in. The reviewer never carries it.
    if (first && isWorker) {
      if (bodyEditGateOpen) {
        delete role.bodyEditRulesPending;
      } else {
        role.bodyEditRulesPending = true;
      }
    }
    savedPromptDelivered = false;
    failedTurn = null;
    taskPromptReachedAdapter = false;
    lastCallCompacted = false;
    delete role.failedTurnSavedPrompt;
    const turnTask = taskFor(first);
    try {
      const finalPrompt = buildPrompt(first, turnTask, checkpoint, checkpointTrigger);
      if (isWorker && !first && bodyEditGateOpen && role.bodyEditRulesPending === true) {
        bodyEditRulesCarried = true;
      }
      const response = await invokeRole(finalPrompt);
      failedTurn = null;
      delete role.failedTurnSavedPrompt;
      if (turnTask !== null && !lastCallCompacted) recordTaskSent();
      return response;
    } catch (err) {
      failedTurn = {
        turnTask,
        savedPrompt: role.failedTurnSavedPrompt === true,
        sessionId: role.sessionId ?? null,
        reachedAdapter: taskPromptReachedAdapter,
        compacted: lastCallCompacted,
      };
      throw err;
    }
  };

  const freshCheckpoint = async () => {
    const checkpoint = await readCheckpoint({
      cwd,
      signal,
      report: lastReport,
      stepsUsed,
      maxSteps,
      roleName,
      writeExcerpt:
        excerptDir === null
          ? null
          : (kind, text) => writeExcerptFile({ dir: excerptDir, role: roleName, kind, text }),
    });
    if (checkpoint.lastReportExcerpt?.path) grantExcerptDir = excerptDir;
    return checkpoint;
  };

  const assertReviewerUnchanged = async (before) => {
    if (!isReviewer || before === null) {
      return;
    }
    const after = await snapshot(cwd, { signal });
    const changed = diffSnapshots(before, after);
    if (changed.length > 0) {
      throw new MutationError(roleName, changed);
    }
  };

  // Set when the runtime drops the session of this turn for a fresh start.
  let sessionDropped = false;
  const dropSession = () => {
    lastCallCompacted = false;
    // A compaction of the dropped session says nothing about the fresh one.
    sessionCompacted = false;
    compactionUnproven = false;
    sessionDropped = true;
    clearRoleSession(role);
  };
  const runTurn = async (buildPrompt, before = null) => {
    let boundCheckpoint = null;
    // The session fields from before the byte bound cleared them. An absent field stays absent.
    let boundCleared = null;
    // A fresh session that received no prompt leaves the earlier one in use.
    const restoreUnsent = () => {
      if (boundCleared === null || promptSent) return;
      for (const field of SESSION_FIELDS) delete role[field];
      Object.assign(role, boundCleared);
      failedTurn = null;
      lastCallCompacted = false;
      sessionDropped = false;
    };
    if (sessionPromptBytes !== null && role.sessionId !== null) {
      const candidate = buildPrompt(firstTurn, taskFor(firstTurn), null);
      const sum = Number.isSafeInteger(role.sessionPromptBytes) ? role.sessionPromptBytes : 0;
      const bytes = byteLength(candidate);
      if (sum + bytes > sessionPromptBytes) {
        logWarn(
          `${roleName}: session prompt bytes exceed the bound. Starting a fresh session (${sum + bytes} > ${sessionPromptBytes}).`,
        );
        boundCleared = Object.fromEntries(
          SESSION_FIELDS.filter((field) => field in role).map((field) => [field, role[field]]),
        );
        promptSent = false;
        dropSession();
        boundCheckpoint = await freshCheckpoint().catch((err) => {
          restoreUnsent();
          throw err;
        });
      }
    }
    const resumedId = role.sessionId;
    let rerunUsed = false;
    // A fresh session carries the full rules, so a successful attempt without another detected compaction clears pending full rules.
    const invokeAttempt = async (first, checkpoint, checkpointTrigger, fresh) => {
      if (fresh) {
        fullRulesCarried = true;
        await reviewedTurn?.restart();
      }
      return invokeWithTask(first, buildPrompt, { checkpoint, checkpointTrigger });
    };
    try {
      return await invokeAttempt(
        boundCheckpoint !== null ? true : firstTurn,
        boundCheckpoint,
        boundCheckpoint === null ? null : "session-prompt-bytes",
        boundCheckpoint !== null,
      );
    } catch (err) {
      restoreUnsent();
      if (readProp(err, "errorKind") === "context-limit" && !rerunUsed) {
        await assertReviewerUnchanged(before);
        rerunUsed = true;
        logWarn(`${roleName}: context limit reached. Rerunning the turn once in a fresh session.`);
        dropSession();
        const checkpoint = await freshCheckpoint();
        return invokeAttempt(true, checkpoint, "context-limit", true);
      }
      if (rerunUsed || !resumedId || !readProp(err, "sessionMissing")) {
        throw err;
      }
      rerunUsed = true;
      logWarn(`${roleName}: session ${resumedId} is missing; rerunning the turn as a first turn`);
      onResumeMissed?.();
      dropSession();
      return invokeAttempt(true, null, null, true);
    }
  };

  // An adapter sets `conversationReplaced` when a resume ran the turn in a new conversation. The
  // turn already ran, so a rerun repeats its edits. A worker preamble turn gives the new
  // conversation the full rules. A failed preamble turn keeps the pending full-rules state.
  const runFn = async (buildPrompt, before = null) => {
    const response = await runTurn(buildPrompt, before);
    if (role.conversationReplaced && isWorker) {
      const beforePreamble = replacementSeen;
      try {
        await invokeWithTask(true, (first, turnTask) =>
          workerPrompt(PREAMBLE_ONLY_TASK, first, turnTask, {}, null, {
            pr: bodyEditPr,
            task,
            bodyEditRulesPending: role.bodyEditRulesPending === true,
            timeout,
            workerNoBrowser,
            workerNoShell,
          }),
        );
        if (replacementSeen === beforePreamble && !lastCallCompacted) {
          role.pendingFullRules = false;
          delete role.conversationReplaced;
        }
      } catch (err) {
        const canceled = Boolean(readProp(err, "isCanceled"));
        settleFailedTurn(canceled);
        if (canceled) {
          throw err;
        }
        if (!savedPromptDelivered) role.pendingFullRules = true;
        logWarn(`worker: the preamble turn in the new conversation failed: ${errorLine(err)}`);
      }
    }
    return response;
  };

  // The error of a failed task-only turn. Its message names the failed turn, so a timeout keeps it.
  let taskTurnFailure = null;
  // A reviewer has no preamble, so a replacement conversation would get the init task only on the
  // next dispatch, and a run can finish first. A task-only turn delivers it before the
  // verdict counts. It runs under its own mutation check, so a write in either turn is seen alone.
  // A failed turn throws, so the verdict of an undelivered conversation never becomes an ok result.
  // A cancel counts the task delivered only when its prompt reached the adapter call. A turn that runs
  // in a third conversation delivers the task there, and the verdict of the conversation that gave it
  // never counts, because that conversation did not get the task.
  const sendTaskToReplacement = async () => {
    if (!taskNeeded()) return;
    const verdictSession = role.sessionId;
    try {
      await withMutationCheck(
        cwd,
        roleName,
        () =>
          invokeWithTask(true, (first, turnTask) =>
            reviewerPrompt({
              prompt: TASK_ONLY_REVIEW,
              pr: reviewerPr ?? pr,
              sandboxMode: sandbox,
              task: turnTask,
              taskNamesIssue: trackingGate,
              requiredCheckSourceUnreadable,
            }),
          ),
        { signal },
      );
    } catch (err) {
      if (isFatalTurnError(err)) {
        throw err;
      }
      const failure = new Error(`the task turn in the new conversation failed: ${errorLine(err)}`, {
        cause: err,
      });
      taskTurnFailure = Object.assign(
        failure,
        errorMarks(err),
        readProp(err, "timedOut") === true ? { timedOut: true } : {},
      );
      throw taskTurnFailure;
    }
    if (role.sessionId !== verdictSession) {
      throw new Error(
        "the task turn ran in another conversation than the review turn, so the review does not count",
      );
    }
  };

  // The worker prompt needs no runtime read, so its builder is fixed here. The
  // reviewer prompt is built inside the mutation check, where the pre-turn
  // snapshot gives the local head the status read compares against.
  const buildWorkerPrompt = (first, turnTask, checkpoint = null, checkpointTrigger = null) =>
    workerPrompt(
      prompt,
      first,
      turnTask,
      {},
      workerNote,
      {
        pr: bodyEditPr,
        task,
        bodyEditRulesPending: role.bodyEditRulesPending === true,
        timeout,
        workerNoBrowser,
        workerNoShell,
      },
      checkpoint,
      checkpointTrigger,
    );

  /**
   * Reads the required-check status a PR-bearing run supplies to the reviewer,
   * for the declared `--pr` or, when none is declared, the `--require-ci` PR,
   * using the pre-turn snapshot head as the local head, and its `clean` flag so a
   * pass is withheld for a tree the finish gate refuses. A failed read, a
   * mismatched head, and a stalled read are all an unresolved status rather than
   * a turn failure, and the reviewer keeps its own read as the fallback. The
   * status covers the PR head on GitHub, so it is evidence for the reviewer, not
   * a gate.
   */
  const readStatus = async ({ head, clean }) => {
    if (!isReviewer || pr === null) {
      return null;
    }
    const status = await readRequiredChecks({
      pr,
      cwd,
      head,
      clean,
      gh,
      timeoutMs: readTimeoutMs,
      signal,
    });
    logInfo(`runtime read the required checks for PR ${pr}: ${status.summary}`);
    return status;
  };

  // Declared outside the try so a turn that fails after the command ran still reports what the
  // runtime saw (ADR 0017).

  // Declared outside the try so a turn that fails after the command ran still
  // reports what the runtime read and the work tree change it saw (ADR 0017), and so a failed
  // worker turn still compares the shared Git state it may have changed.
  let testRun = null;
  // The signal that a second SIGINT aborts. The failed-turn work tree snapshot ends on it, so the
  // forced exit waits for the cancel result (ADR 0036).
  const forceSignal = forceCancelSignal(signal);
  // The pre-turn baselines and post-turn evidence reads of this turn.
  const evidence = createTurnEvidence({
    cwd,
    signal,
    forceSignal,
    isWorker,
    localFilesCopied,
    sharedGitReadBoundMs,
    tmpdirReadBoundMs,
    mainWatchDeadlineMs,
    mainReadDeadlineMs,
    tmpdirLiteralRoots,
    turnDirs: () => (turnDirUnknown ? null : turnDirs),
  });

  // The hook evidence of this turn: the Git trace2 hook events of each child call, and the
  // test-slot intervals that its wrapper recorded. The files live in the turn temporary directory,
  // so each child call hands its evidence back before the removal (ADR 0207).
  const inheritedTrace2 = isWorker && Boolean(process.env.GIT_TRACE2_EVENT);
  if (inheritedTrace2) {
    logWarn(
      "worker: GIT_TRACE2_EVENT is set in the runtime environment; the hook evidence is omitted",
    );
  }
  const hookRuns = [];
  const slotIntervals = [];
  let hookEvidenceFailed = false;
  const onTurnEvidence =
    isWorker && !inheritedTrace2
      ? async ({ trace2Dir, slotLogPath }) => {
          // Each read gets its own bound, so a slow earlier child call cannot discard this one.
          const deadlineMs = Date.now() + HOOK_EVIDENCE_READ_BOUND_MS;
          const end = beginEvidenceRead(forceSignal);
          try {
            const read = await readHookEvidence({
              trace2Dir,
              slotLogPath,
              deadlineMs,
              signal: forceSignal,
            });
            if (read === null) {
              hookEvidenceFailed = true;
              return;
            }
            hookRuns.push(...read.runs);
            slotIntervals.push(...read.intervals);
          } finally {
            end();
          }
        }
      : null;
  // The field entries of this turn, or null when it carries none. A failed read omits the field,
  // because an unreadable log is never zero intervals.
  const hookEntries = () => {
    if (!isWorker || inheritedTrace2 || hookEvidenceFailed) return null;
    const entries = hookOutsideSlotEntries({ runs: hookRuns, intervals: slotIntervals });
    return entries.length > 0 ? entries : null;
  };

  try {
    let reviewed = null;
    let prChecks = null;
    // The command runs before the mutation check takes its baseline, so the
    // writes it makes are reported by the runner and are not a reviewer mutation.
    // The reviewed state below therefore describes the tree after the command
    // (ADR 0017). The command never fails the turn: a failed, timed-out, or
    // unstartable command is a result the reviewer receives.
    if (isReviewer && testCmd) {
      testRun = await runTestCmd({ ...testCmd, cwd, signal });
    }
    // The scratch folder is created before the baseline snapshot and removed after the post-turn
    // snapshot, whatever the turn returned. It is ignored, so neither snapshot lists it, and the
    // removal can neither read as a mutation nor hide one. A reviewer turn gets one folder, named
    // in its prompt, and a failed removal only warns.
    const scratchDir = isReviewer ? await createReviewerScratch(cwd, { signal }) : null;
    let response;
    try {
      // The baseline read runs inside this `try`, so a cancel it raises still removes the folder.
      await evidence.beforeTurn();
      if (evidence.mainWatch && onMainWatch) onMainWatch(evidence.mainWatch);
      response = readOnly
        ? await withMutationCheck(
            cwd,
            roleName,
            async (before) => {
              // The reviewed state comes from the runtime snapshot, never from the
              // child response, so the child cannot misreport it.
              reviewed = reviewedState(before);
              if (testRun) reportLateChangedPaths(testRun, before);
              prChecks = await readStatus(reviewed);
              const changedFiles = await reviewedTurn?.compare({ snap: before, signal });
              // Only a turn with a stored session id carries the re-read text (ADR 0193, ADR 0416).
              return runFn(
                (first, turnTask, checkpoint = null, checkpointTrigger = null) =>
                  reviewerPrompt({
                    prompt,
                    pr: reviewerPr ?? pr,
                    prChecks,
                    testRun,
                    resumed: role.sessionId !== null,
                    changedFiles,
                    full: first,
                    sandboxMode: sandbox,
                    task: turnTask,
                    taskNamesIssue: trackingGate,
                    scratchDir,
                    reviewerKind: role.kind,
                    requiredCheckSourceUnreadable,
                    checkpoint,
                    checkpointTrigger,
                  }),
                before,
              );
            },
            { signal },
          )
        : await runFn(buildWorkerPrompt);
    } finally {
      if (scratchDir !== null) await removeReviewerScratch(scratchDir);
    }
    // A worker may write, so the state after its turn is what the parent needs before a reviewer
    // runs: a PR-work tree with `clean: false` goes back to the worker.
    // The four reads are independent, so they run together. All settle before a failure throws, so
    // a cancel in the work tree read keeps the other values for the catch path.
    const [workTree, sharedGitChanged, lockfileChanged, mainChange] = await settleInOrder([
      isWorker ? evidence.workTree : () => null,
      evidence.sharedGitChanged,
      evidence.lockfileChanged,
      evidence.mainWorkTreeChanged,
    ]);
    if (isReviewer && role.conversationReplaced && !signal?.aborted) {
      await sendTaskToReplacement();
    }
    // Read after the last child call, the task-only turn included.
    const [localSourceChangedInTurn, advisory] = await settleInOrder([
      evidence.localSourceChangedInTurn,
      evidence.advisory,
    ]);
    const { inheritedTmpdirEntries, packageStoreEntries } = advisory;
    const parsed =
      typeof response === "string" ? parseReportRecord(response, { reviewer: isReviewer }) : null;
    // The record step runs before the cancel check below, so a cancel during it ends the turn. A
    // turn that is already canceled records nothing (ADR 0416).
    if (parsed && !signal?.aborted) {
      await reviewedTurn?.complete({
        report: parsed.report,
        compacted: sessionCompacted || compactionUnproven,
        replaced: replacementSeen > 0,
      });
    }
    // A cancel can also land after the adapter returned, in the post-turn snapshot. Every result of
    // this function passes here, so no caller records a canceled turn as ok.
    throwIfCanceled(signal, roleName);
    // An adapter sets `shellDenied` when the turn reported a refused shell call or the denial text
    // (ADR 0035, ADR 0303).
    const shellDenied = role.shellDenied === true;
    // OpenCode sets `multiPartUnidentified` when the text arrived in several unidentified parts.
    const multiPartUnidentified = role.multiPartUnidentified === true;
    // An adapter returns the turn response as a string. A missing or non-string response breaks
    // that contract, so the turn fails instead of ending ok with a null report.
    if (typeof response !== "string") {
      throw new Error(
        `the ${roleName} adapter returned no string response (got ${
          response === null ? "null" : typeof response
        })`,
      );
    }
    let report;
    // The reviewer verdict is stored beside the report, so a reader takes the validated value.
    report = parsed.report;
    const verdict = isReviewer ? parsed.verdict : null;
    const reportMissingLabels = parsed.missingLabels;
    const reportUnknownKeys = parsed.unknownKeys;
    // An unreadable record takes no repair turn: the parent reads `raw` and dispatches another
    // turn of the same role.
    if (reportMissingLabels.length > 0) {
      logWarn(
        `${roleName}: the report record lacks ${reportMissingLabels.length === 1 ? "the required label" : "the required labels"} ${reportMissingLabels.join(", ")}`,
      );
    }
    // One warning line per unknown key keeps the general 300-character log bound from dropping
    // names when a record carries several unknown keys.
    for (const key of reportUnknownKeys) {
      logWarn(`${roleName}: the report record has an unknown key ${logQuotedUnknownKey(key)}`);
    }
    // A parsed report names each label that points outside the block. The parent can then ask for
    // that result. The worker keeps its exception, and the reviewer names
    // the pointer. A response with no text outside the block names no label.
    const outsideBlock =
      report === null
        ? { labels: [], exception: false }
        : outsideReportRecordMatch(response, report, { exception: isWorker });
    const outsideBlockLabels = outsideBlock.labels;
    if (outsideBlockLabels.length > 0) {
      logWarn(
        `${roleName}: the report record points outside itself at ${outsideBlockLabels.length === 1 ? "the label" : "the labels"} ${outsideBlockLabels.join(", ")}`,
      );
    }
    // A parsed report names each label whose value equals the value of the same label in the init
    // task. The task reaches every turn as its own input, so a later turn of the conversation keeps
    // the comparison.
    const copiedTaskLabels = copiedTaskReportRecordLabels(report, task);
    if (copiedTaskLabels.length > 0) {
      logWarn(
        `${roleName}: the report record copies the init task value of ${copiedTaskLabels.length === 1 ? "the label" : "the labels"} ${copiedTaskLabels.join(", ")}`,
      );
    }
    // Only a resumed turn that carried the rules clears the mark here. A full or preamble turn
    // with the gate closed just set the mark in invokeWithTask, and it must survive this ok.
    if (isWorker && bodyEditRulesCarried) {
      delete role.bodyEditRulesPending;
    }
    if (role.pendingFullRules !== true) {
      delete role.conversationReplaced;
    } else if (lastCallCompacted && replacementSeen === 0) {
      // A detected compaction keeps the full rules pending without marking a replacement.
      delete role.conversationReplaced;
    } else if (fullRulesCarried && replacementSeen === 0) {
      role.pendingFullRules = false;
      delete role.conversationReplaced;
    } else {
      role.conversationReplaced = true;
    }
    return {
      role: roleName,
      status: "ok",
      response,
      report,
      ...(isReviewer ? { verdict } : {}),
      ...(reportMissingLabels.length > 0 ? { reportMissingLabels } : {}),
      // The field holds unknown key names only, never response text.
      ...(reportUnknownKeys.length > 0 ? { reportUnknownKeys } : {}),
      // A null report takes no repair turn. The field holds one outcome word, never response text.
      ...(report === null ? { reportRepairOutcome: "not-run" } : {}),
      // The field holds label names only, never response text.
      ...(outsideBlockLabels.length > 0 ? { reportOutsideBlockLabels: outsideBlockLabels } : {}),
      // The worker outside-block exception sends the response as `raw`, or an excerpt when still over the limit.
      ...(outsideBlock.exception ? { reportOutsideBlockException: true } : {}),
      // The field holds label names only, never task or response text.
      ...(copiedTaskLabels.length > 0 ? { reportCopiedTaskLabels: copiedTaskLabels } : {}),
      ...(shellDenied ? { shellDenied } : {}),
      ...(multiPartUnidentified ? { multiPartUnidentified } : {}),
      ...(reviewed ? { reviewed } : {}),
      ...(workTree ? { workTree } : {}),
      ...(prChecks ? { prChecks } : {}),
      // The evidence fields listed in `lib/evidence/turn-evidence.mjs` join a result. A fatal error
      // carries them through `carryTurnEvidence` and `failedTurnEvidence`.
      ...pickTurnEvidence({
        sharedGitChanged,
        lockfileChanged,
        ...mainChange,
        localSourceChangedInTurn,
        inheritedTmpdirEntries,
        packageStoreEntries,
        hookOutsideSlot: hookEntries(),
        testRun,
      }),
    };
  } catch (err) {
    await reviewedTurn?.discard();
    const isCanceled = readProp(err, "isCanceled");
    const fatal = isFatalTurnError(err);
    const replacementEvidence = () =>
      (replacementSeen > 0 && (fatal || lastCallCompacted)) ||
      (fatal && sessionDropped && !lastCallCompacted) ||
      (!(sessionDropped && lastCallCompacted) && carriedReplaced);
    if (fatal) {
      settleFailedTurn(Boolean(isCanceled));
      if (isCanceled) {
        logError(`${roleName} canceled by signal`);
        // The canceled turn keeps the id the CLI reported, so a replaced conversation, or one whose
        // preamble turn did not finish, keeps its mark for the next turn (ADR 0027, decision 5).
      }
      if (role.pendingFullRules === true && replacementEvidence()) {
        role.conversationReplaced = true;
      } else {
        delete role.conversationReplaced;
      }
      // A fatal error ends the turn, and the caller records it, so the result rides on it.
      // A cancel of the command itself already carries its own result.
      testRun ??= failedTurnEvidence(err).testRun ?? null;
      // A fatal error carries the entries too, because the dispatcher builds its envelope, its
      // state record, and its event from the error.
      if (err && typeof err === "object") {
        carryTurnEvidence(err, {
          testRun,
          hookOutsideSlot: hookEntries(),
          ...(await evidence.failed()),
        });
      }
      throw err;
    }
    // The result carries text, so a non-string message is its JSON form.
    let errorMessage = readableErrorText(err);
    const timedOut = readProp(err, "timedOut");
    const replaceMessage = timedOut && err !== taskTurnFailure;
    if (replaceMessage) {
      errorMessage = `${roleName} timed out after ${timeout} seconds`;
    }
    logWarn(replaceMessage ? errorMessage : `${roleName}: ${firstErrorLine(errorMessage)}`);
    if (timedOut) {
      // The adapter stamps the window at child launch, within milliseconds of the timer start,
      // so an earlier step stays outside it. A timeout that carries no stamps gives no figure.
      try {
        await logTimedOutTurnAsleep(err, { readAsleep, signal });
      } catch (asleepError) {
        // A cancel ends the turn below, after the failed-turn evidence is read. Any other read
        // error keeps its current handling.
        if (!readProp(asleepError, "isCanceled")) throw asleepError;
      }
    }
    // The failed turn can change the work tree and the shared state before it fails. These reads
    // take no turn signal, so a cancel never loses what they read.
    const failedEvidence = {
      ...(await evidence.failed()),
      hookOutsideSlot: hookEntries(),
    };
    // A cancel that landed during these reads ends the turn as a cancel, not as a failed turn. This
    // throw leaves the catch block, so it carries the evidence just read, as the fatal path does.
    try {
      throwIfCanceled(signal, roleName);
    } catch (canceled) {
      settleFailedTurn(true);
      carryTurnEvidence(canceled, { testRun, ...failedEvidence });
      throw canceled;
    }
    settleFailedTurn(false);
    if (role.pendingFullRules === true && replacementEvidence()) role.conversationReplaced = true;
    else delete role.conversationReplaced;
    return {
      role: roleName,
      status: "error",
      error: errorMessage,
      ...(timedOut ? { timedOut: true } : {}),
      ...errorMarks(err),
      ...pickTurnEvidence({ ...failedEvidence, testRun }),
    };
  } finally {
    // The stop closes the watcher and settles every read before this turn returns.
    await evidence.stop();
    // The next dispatch resumes only a stored session, so a missing id carries no sum.
    settleSessionPromptBytes(role);
    // A role with no session id has no mark: a first turn that failed keeping no id, or a
    // withdrawn id, leaves none for the final write.
    if (!role.sessionId) {
      delete role.bodyEditRulesPending;
      delete role.pendingFullRules;
      delete role.taskSentTo;
      delete role.conversationReplaced;
    }
    delete role.shellDenied;
    delete role.multiPartUnidentified;
  }
}
