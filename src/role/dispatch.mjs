// `agent-loop role dispatch`: initializes the run on the first call. It then charges one step and
// runs one child turn under the state lock, recording the result in the state file.
import { appendFile, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { normalizeAgent } from "../agents/index.mjs";
import { throwIfCanceled } from "../agents/shared.mjs";
import { DEFAULT_MAX_STEPS, DEFAULT_TIMEOUT, readTaskFile, roleState } from "../lib/args.mjs";
import { refuseHeldIds, refuseHeldSessions } from "../lib/command-line.mjs";
import { reportedPathNames } from "../lib/evidence/entry-report.mjs";
import { readableErrorMessage, redactedText, readProp } from "../lib/error-message.mjs";
import { sha256 } from "../lib/hash.mjs";
import { keepTurnDir, recheckKeptTurnDirs } from "../lib/kept-turn-dirs.mjs";
import { checkpointReport } from "../lib/checkpoint.mjs";
import {
  resolveContextLimit,
  turnContextLimit,
  warnRoleRunContextLimit,
} from "../lib/context-limit.mjs";
import {
  adoptExistingLocalFiles,
  findLocalFileChanges,
  hashCopiedLocalFiles,
} from "../lib/local-file-changes.mjs";
import { writeFileAtomic } from "../lib/atomic-write.mjs";
import { copyLocalFiles, locateLocalFiles } from "../lib/local-files.mjs";
import { logInfo, logWarn, logWarnFull } from "../lib/log.mjs";
import { recordedStartTime } from "../lib/process-identity.mjs";
import { redactAndClean, redactJsonReplacer } from "../lib/redact.mjs";
import {
  capLocalFileChanges,
  capLocalFiles,
  capSharedGitField,
  excerptWriter,
  limitChildRaw,
  limitChildReport,
  operatorSizeRefusal,
} from "../lib/limits.mjs";

import {
  TERMINAL_LIFECYCLES,
  readClaudeSessions,
  readState,
  statePaths,
  withSessionEntryLock,
  writeSessionEntry,
  writeState,
} from "../lib/runstate.mjs";
import { assertGitWorkTree, mutationPathsForRecord } from "../lib/snapshot.mjs";
import { readTopLevel } from "../lib/git-read.mjs";
import {
  captureStartupBaseline,
  checkStartupFilesAgainstBaseline,
} from "../lib/startup-file-guard.mjs";
import { readSparseCheckout } from "../lib/sparse-checkout.mjs";
import {
  createTaskIssueTracker,
  readTaskIssue,
  TASK_ISSUE_CHANGED_CHILD_LINE,
  taskIssueRefs,
} from "../lib/task-issue.mjs";
import { withStateLock } from "../lib/state-lock.mjs";
import { DEFAULT_TEST_CMD_TIMEOUT_SECONDS, testCmdInput } from "../lib/test-cmd.mjs";
import {
  isTurnTmpdirName,
  removeAbandonedTurnTmpdir,
  recheckKeptTurnTmpdir,
} from "../lib/turn-tmpdir.mjs";
import { readWorkTreePr } from "../lib/work-tree-pr.mjs";
import { DEFAULT_READ_TIMEOUT_MS } from "../lib/checks/gh-api.mjs";
import { findForkRemote, readRunFork } from "../lib/fork-pr.mjs";
import { knownRunPr, runChild } from "../child-turn.mjs";
import {
  carryTurnEvidence,
  failedTurnEvidence,
  turnResultFields,
  TURN_EVIDENCE_FIELDS,
} from "../lib/evidence/turn-evidence.mjs";
import {
  normalizedLocalPaths,
  rejectInitFlagChanges,
  heldIsolateRoles,
  rejectMisplacedFlags,
  storedContextLimit,
  storedReportFormat,
  storedReviewerSandbox,
  validateInitFlags,
} from "./args.mjs";
import { RoleError } from "./envelope.mjs";
import {
  acquireWorkTreeLock,
  readStdin,
  refuseUnreadableGate,
  releaseWorkTreeLock,
  requireState,
} from "./state.mjs";

/**
 * Init detection is keyed on `--task` alone: the first call carries the task.
 * Later calls read the configuration from the state file. A provided flag
 * that matches the state passes through, and a changed one is rejected.
 */
function isInitCall(args) {
  return args.task !== null;
}

function initialState(args) {
  return {
    task: args.task,
    mode: args.mode ?? "work-first",
    cwd: args.cwd,
    parentSession: args.parentSession,
    maxSteps: args.maxSteps ?? DEFAULT_MAX_STEPS,
    timeout: args.timeoutProvided ? args.timeout : DEFAULT_TIMEOUT,
    // The report format of every child turn.
    reportFormat: args.reportFormat ?? "json",
    sessionPromptBytes: args.sessionPromptBytes ?? null,
    // The value and whether the operator named the flag (ADR 0414).
    contextLimit: resolveContextLimit(args.contextLimitTokens),
    stepsUsed: 0,
    lifecycle: "active",
    pr: args.pr,
    // The open PR of the branch that the latest worker turn read, with its repository, for a
    // reviewer prompt when the run declares none. It survives later reviewer turns.
    workerPr: null,
    copyLocalFiles: !args.noCopyLocalFiles,
    // An operator opt-in that denies the shell of every worker turn from the CLI's own
    // enforcement (ADR 0243, OpenCode limit: ADR 0421). A run without the flag carries no field.
    ...(args.workerNoShell ? { workerNoShell: true } : {}),
    // An operator opt-in that denies the browser access of every worker turn from the CLI's own
    // enforcement (ADR 0244, OpenCode limit: ADR 0421). A run without the flag carries no field.
    ...(args.workerNoBrowser ? { workerNoBrowser: true } : {}),
    // The normalized roles that receive the isolation flags of ADR 0392. An unflagged run carries no field.
    ...(args.isolateRoles.length > 0 ? { isolateRoles: args.isolateRoles } : {}),
    // Operator paths that join the copy, kept so the run records what it asked for.
    ...(args.copyLocalPaths.length > 0 ? { copyLocalPaths: normalizedLocalPaths(args) } : {}),
    // The mode of a Codex reviewer, `none` by default. A reviewer that is not Codex has none, so its
    // state keeps the earlier shape (ADR 0038).
    ...(args.reviewer !== null && normalizeAgent(args.reviewer) === "codex"
      ? { reviewerSandbox: args.reviewerSandbox ?? "none" }
      : {}),
    // The state file holds a digest of the command and never the command. The
    // flag on each reviewer dispatch is the only source of what runs. The
    // digest only detects a changed flag (ADR 0017). A run with no command
    // carries neither field.
    ...(args.testCmd === null
      ? {}
      : {
          testCmdSha256: sha256(args.testCmd),
          testCmdTimeout: args.testCmdTimeout ?? DEFAULT_TEST_CMD_TIMEOUT_SECONDS,
        }),
    roles: {
      worker: roleState(args, "worker"),
      reviewer: roleState(args, "reviewer"),
    },
    lastDispatch: null,
    lastResult: null,
    turns: [],
    // Marks a history that this version recorded from the run's first turn. A state written before
    // `turns` existed lacks the mark, so it never refunds a refusal.
    turnsComplete: true,
  };
}

/**
 * Archives a terminal state file as `state.<timestamp>.json` so a new run can
 * take its place. Absence is a no-op. Called only after every init check and
 * the prompt read pass, so a rejected init archives nothing.
 */
async function archiveState(paths, existing) {
  if (!existing) {
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const archived = join(dirname(paths.stateFile), `state.${stamp}.json`);
  await rename(paths.stateFile, archived);
  logInfo(`archived terminal state file to ${archived}`);
}

async function readPrompt(args, stdin) {
  const text = args.promptFile ? await readFile(args.promptFile, "utf8") : await stdin();
  if (text.trim() === "") {
    throw new RoleError(
      args.promptFile
        ? `Prompt file is empty: ${args.promptFile}`
        : "Prompt on stdin is empty. Pipe a prompt or use --prompt-file.",
    );
  }
  return text;
}

function createEventSink(transcriptFile) {
  const events = [];
  const onEvent = (event) => {
    if (transcriptFile) {
      // Stamped at emit time, like the headless transcript.
      events.push({ ...event, at: new Date().toISOString() });
    }
  };
  // Appends once per invocation so a process exit cannot lose the events.
  onEvent.flush = async () => {
    if (!transcriptFile || events.length === 0) {
      return;
    }
    const text = events.map((event) => `${JSON.stringify(event, redactJsonReplacer)}\n`).join("");
    try {
      await appendFile(transcriptFile, text, "utf8");
    } catch (err) {
      // Transcript failures must not change the command outcome.
      logWarnFull(
        redactedText(
          `Failed to append transcript to ${transcriptFile}: ${redactedText(readProp(err, "message"))}`,
        ),
      );
    }
    events.length = 0;
  };
  return onEvent;
}

/**
 * Dispatch operation: initialize on the first call, then charge the step,
 * mark `dispatched`, run exactly one child turn, and record the result.
 */
export async function dispatch(
  args,
  { agents, stdin = readStdin, signal, gh, readProcessCommands, onMainWatch, mainWatchDeadlineMs },
) {
  if (!args.role) {
    throw new RoleError("dispatch requires --role worker or reviewer.");
  }
  // The budget of the state that was last saved under the lock, reported by an error that ends
  // dispatch after that save. A forced exit omits the fields, because a save can be in flight.
  const savedBudget = {};
  rejectMisplacedFlags(args, "dispatch");

  // The task file becomes `--task`, so init detection and the init checks see one source.
  if (args.taskFile !== null) {
    // Stdin holds one input, so a task on stdin leaves the prompt to --prompt-file.
    if (args.taskFile === "-" && !args.promptFile) {
      throw new RoleError(
        "--task-file - reads stdin, which the prompt also uses. Pass --prompt-file.",
      );
    }
    args.task = await readTaskFile(args.taskFile, () => stdin());
  }
  if (args.task !== null) {
    const refusal = operatorSizeRefusal(
      args.taskFile !== null ? "--task-file" : "--task",
      args.task,
    );
    if (refusal !== null) throw new RoleError(refusal);
  }

  await assertGitWorkTree(args.cwd, { signal });
  const paths = statePaths({ cwd: args.cwd, parentSession: args.parentSession || undefined });
  const onEvent = createEventSink(args.transcript);

  try {
    return await withStateLock(paths.lockFile, () =>
      dispatchLocked(args, {
        agents,
        stdin,
        signal,
        paths,
        onEvent,
        gh,
        readProcessCommands,
        onMainWatch,
        mainWatchDeadlineMs,
        savedBudget,
      }),
    );
  } catch (err) {
    attachSavedBudget(err, savedBudget);
    throw err;
  } finally {
    await onEvent.flush();
  }
}

async function dispatchLocked(
  args,
  {
    agents,
    stdin,
    signal,
    paths,
    onEvent,
    gh,
    readProcessCommands,
    onMainWatch,
    mainWatchDeadlineMs,
    savedBudget,
  },
) {
  const existing = await readState(paths.stateFile);
  const init = isInitCall(args);
  let state;
  // Warns for each record that an init dropped at the bound, after the new state is saved.
  let warnDroppedAtInit = () => {};

  if (init) {
    // New-run rule: init over a terminal or absent state file is allowed. Init
    // over a non-terminal lifecycle is rejected, and the parent must abort it
    // first. Nothing is archived or written until every init check and the
    // prompt read pass, so a rejected init leaves the previous state untouched.
    validateInitFlags(args, agents);
    if (existing && !TERMINAL_LIFECYCLES.has(existing.lifecycle)) {
      throw new RoleError(
        `Existing run is ${existing.lifecycle}; abort it before starting a new run.`,
      );
    }
    if (args.pr !== null) {
      await refuseUnreadableGate(`--pr ${args.pr}`, { pr: args.pr, cwd: args.cwd, gh, signal });
    }
    // Init over a terminal run replaces its record, so re-check each turn directory that the ended
    // run kept. A record whose directory stays goes to the new state, up to the bound.
    await recheckKeptTurnTmpdir(existing?.lastDispatch?.turnTmpdir);
    state = initialState(args);
    if (existing) {
      await recheckKeptTurnDirs(existing);
      if (existing.keptTurnTmpdirs) state.keptTurnTmpdirs = existing.keptTurnTmpdirs;
      warnDroppedAtInit = await keepTurnDir(state, existing.lastDispatch?.turnTmpdir);
    }
  } else {
    state = requireState(existing, args.cwd, { needsBudget: true });
    rejectInitFlagChanges(args, state);
  }

  // A stored markdown format, a state with no stored format, and any other invalid value are
  // refused before any turn.
  storedReportFormat(state);
  const contextLimit = storedContextLimit(state);
  const roleName = args.role;
  const excerptDir = join(paths.stateDir, "excerpts");
  const writeExcerpt = excerptWriter({ dir: excerptDir, role: roleName });

  // The flag is the only source of the command, on every dispatch, a resume
  // included. A reviewer dispatch of a run that set one must pass it again.
  // The refusal comes before the step is charged (ADR 0017).
  if (!init && roleName === "reviewer" && state.testCmdSha256 && args.testCmd === null) {
    throw new RoleError(
      "--test-cmd is required on every reviewer dispatch of a run that set it at init. Pass the same value: the state file holds only a digest of it.",
    );
  }

  // Hard guard that survives compaction and restart: review-only never runs the worker.
  if (state.mode === "review-only" && roleName === "worker") {
    throw new RoleError("mode review-only rejects --role worker.");
  }

  await recoverLifecycle(state, args, { paths, signal, readProcessCommands });

  if (state.stepsUsed >= state.maxSteps) {
    throw new RoleError(`Step budget exhausted (${state.stepsUsed}/${state.maxSteps}).`);
  }

  let prompt = await readPrompt(args, stdin);

  // The body of the task issue is compared before this child turn and after a worker turn. The
  // hash moves into the state only with the write that settles the turn, so a dispatcher that dies
  // first leaves the old one and the next dispatch reads the change again.
  const issueRefs = taskIssueRefs(state.task ?? null);
  const issueTracker =
    issueRefs.length > 0 ? createTaskIssueTracker({ baseline: state.taskIssue ?? null }) : null;
  const readIssue = () =>
    readTaskIssue({
      refs: issueRefs,
      stored: issueTracker?.pending ?? issueTracker?.stored ?? null,
      cwd: args.cwd,
      gh,
      signal,
    });
  let taskIssueChanged = null;
  if (issueTracker) {
    const changedBefore = await issueTracker.read(readIssue);
    // A cancel in this read charges no step, starts no child, and leaves the lifecycle as it was.
    if (signal?.aborted) throwIfCanceled(signal, roleName);
    if (changedBefore) prompt = `${prompt}\n\n${TASK_ISSUE_CHANGED_CHILD_LINE}`;
    taskIssueChanged = issueTracker.field();
  }

  const policyActive = state.workerNoShell === true || state.workerNoBrowser === true;
  if (!init && policyActive && !state.startupFileGuard) {
    throw new RoleError(
      "This policy run has no startupFileGuard baseline in its state file. Earlier turns ran without the guard, so start a new run.",
    );
  }
  let startupRoot = args.cwd;
  let startupGuard = null;
  if (policyActive || state.startupFileGuard) {
    const top = await readTopLevel(args.cwd, { signal });
    startupRoot = top.exitCode === 0 && top.stdout ? top.stdout : args.cwd;
  }

  let localFiles = null;
  let localFilesDiffer = [];
  const getCopilotSessionIds = () =>
    Object.values(state.roles ?? {})
      .filter((r) => r?.kind === "copilot" && typeof r.sessionId === "string" && r.sessionId !== "")
      .map((r) => r.sessionId);
  if (init) {
    ({ localFiles, localFilesDiffer } = await applyInitSideEffects(state, existing, args, {
      paths,
      signal,
      onEvent,
      readProcessCommands,
      afterPublish: warnDroppedAtInit,
      afterLocalFilesCopy: policyActive
        ? async () => {
            try {
              state.startupFileGuard = await captureStartupBaseline({
                cwd: args.cwd,
                root: startupRoot,
              });
            } catch (err) {
              throw new RoleError(readableErrorMessage(err));
            }
          }
        : null,
    }));
    if (state.startupFileGuard) {
      startupGuard = {
        baseline: state.startupFileGuard,
        cwd: args.cwd,
        root: startupRoot,
        getCopilotSessionIds,
      };
    }
  } else {
    localFilesDiffer = await differingLocalFiles(state, args.cwd, signal);
    if (state.startupFileGuard) {
      let startupCheck;
      try {
        startupCheck = await checkStartupFilesAgainstBaseline({
          baseline: state.startupFileGuard,
          cwd: args.cwd,
          root: startupRoot,
          roleName,
          copilotSessionIds: getCopilotSessionIds(),
        });
      } catch (err) {
        throw new RoleError(readableErrorMessage(err));
      }
      if (startupCheck.refused) {
        throw new RoleError(startupCheck.error);
      }
      startupGuard = {
        baseline: state.startupFileGuard,
        cwd: args.cwd,
        root: startupRoot,
        getCopilotSessionIds,
      };
    }
  }
  // Read after the init side effects, before the first child turn, and never change the setting.
  const sparseCheckout = init ? await readSparseCheckout(args.cwd) : null;

  // The turn history names a first turn of the role. A refunded first-turn refusal still records
  // its entry, so a later refusal charges a step.
  const firstRoleTurn = isFirstRoleTurn(state, roleName);

  // The orchestrator of a role run is the parent harness, so only the two child roles count.
  warnRoleRunContextLimit(state);

  const declaredPr = state.pr ?? null;
  const recordedPr = declaredPr === null ? recordedWorkerPr(state) : null;
  // The fork state of the declared pull request for the worker push rule, read before the step
  // of the worker turn is charged. Only the completed GitHub read is kept for the run; the
  // remotes are matched again, from the current push URLs, before each worker turn, because a
  // remote that another turn adds can change the match. A failed read keeps the
  // base-repository text, logs one warning, and reads again on the next worker turn. A cancel
  // ends the turn the way other reads before the charge end it. A base-repository pull request
  // renders no extra text, so its prompt stays byte-identical.
  let fork = null;
  if (roleName === "worker" && declaredPr !== null && gh) {
    let head = state.fork?.pr === declaredPr ? state.fork.head : null;
    if (!head) {
      try {
        const read = await readRunFork({
          pr: declaredPr,
          cwd: args.cwd,
          gh,
          signal,
          timeoutMs: DEFAULT_READ_TIMEOUT_MS,
        });
        if (read && read.failed === true) {
          logWarn(`worker: the fork read of PR ${declaredPr} failed; keeping the base push rule`);
          state.fork = null;
        } else if (read) {
          state.fork = { pr: declaredPr, head: read };
          head = read;
        }
      } catch (err) {
        if (readProp(err, "isCanceled") === true || signal?.aborted === true) throw err;
        logWarn(`worker: the fork read of PR ${declaredPr} failed; keeping the base push rule`);
        state.fork = null;
      }
    }
    if (head && head.isFork === true) {
      try {
        const remote = await findForkRemote(args.cwd, head.headIdentity, {
          signal,
          timeoutMs: DEFAULT_READ_TIMEOUT_MS,
        });
        fork = { ...head, remote };
      } catch (err) {
        if (readProp(err, "isCanceled") === true || signal?.aborted === true) throw err;
        logWarn(`worker: the fork read of PR ${declaredPr} failed; keeping the base push rule`);
        fork = null;
      }
    }
  }

  // Charge the step before execution, matching the headless runtime.
  state.stepsUsed += 1;
  state.lifecycle = "dispatched";
  // The write that replaces `lastDispatch` also saves the record of a directory that stays.
  const warnDropped = await keepTurnDir(state, state.lastDispatch?.turnTmpdir);
  state.lastDispatch = { role: roleName, prompt, at: new Date().toISOString() };
  await writeState(paths.stateFile, state);
  warnDropped();
  rememberSavedBudget(savedBudget, state);

  const role = { ...state.roles[roleName] };
  // One run-level Codex rollout warning, stored on the run state across dispatch processes.
  const runWarningLatch = {
    get warned() {
      return state.codexRolloutWarning === true;
    },
    set warned(value) {
      if (value) state.codexRolloutWarning = true;
    },
  };
  const bytesBeforeTurn = role.sessionPromptBytes;
  let result;
  try {
    result = await runChild({
      agents,
      role,
      roleName,
      prompt,
      task: state.task ?? null,
      cwd: args.cwd,
      timeout: state.timeout,
      signal,
      stepsUsed: state.stepsUsed,
      // The declared PR is the run's PR input, so a reviewer turn supplies the
      // required-check status the runtime read. A run that declares no PR
      // reads nothing, and the reviewer keeps its own read.
      pr: declaredPr,
      // A declared PR or a recorded worker-opened PR opens the worker body-edit gate.
      knownPr: knownRunPr({ pr: declaredPr, workerPr: recordedPr }),
      // The dispatcher reads the open PR of the run branch, and the worker envelope carries it as
      // `workTree.pr`. That PR reaches a reviewer turn, with its repository, as prompt PR work. It
      // outlives the reviewer turns that replace `lastResult`. It declares nothing: `state.pr` and
      // the finish gates stay unchanged (ADR 0185).
      reviewerPr: roleName === "reviewer" ? recordedPr : null,
      reviewerSandbox: storedReviewerSandbox(state),
      fork,
      // Worker turns of a `--worker-no-shell` run deny their shell tool, and `--worker-no-browser`
      // turns deny their browser tools (OpenCode limits: ADR 0421). The state file is the only
      // source, and only `init` writes it.
      workerNoShell: state.workerNoShell === true,
      workerNoBrowser: state.workerNoBrowser === true,
      isolateRoles: heldIsolateRoles(state),
      startupGuard,
      runWarningLatch,
      // The copied local paths that the turn window hashes. An absent list reads no source.
      localFilesCopied: state.localFilesCopied ?? [],
      excerptDir,
      lastReport: role.lastReport ?? null,
      maxSteps: state.maxSteps,
      sessionPromptBytes: state.sessionPromptBytes ?? null,
      contextLimit: turnContextLimit(contextLimit),
      // A pre-assigned session id is written before the CLI starts. A crash during the turn
      // still leaves the id for the resume after `--resume-interrupted`. The
      // result write below replaces it, with null when the turn kept no id.
      onSessionAssigned: async (id) => {
        recordRoleSession(state.roles[roleName], {
          sessionId: id,
          // The bytes of the prompt that the CLI is about to receive under this id.
          sessionPromptBytes: role.sessionPromptBytes,
          ...pickUnconfirmed(role, id),
          pendingFullRules: role.pendingFullRules === true,
          bodyEditRulesPending: role.bodyEditRulesPending === true,
          taskSentTo: state.roles[roleName].taskSentTo,
        });
        await writeState(paths.stateFile, state);
      },
      // The record of the private turn directory is written before the CLI starts. A dispatch
      // that dies mid-turn leaves it for the call that marks the run `interrupted`. The same write
      // holds the prompt bytes of a resumed turn that does not read first. A turn that reads first
      // adds them at `onPromptStart` (ADR 0425 decision 8). A turn of another conversation leaves
      // the sum of the stored id unchanged.
      //
      // Each write is a precondition of the spawn: a failure starts no further child and removes the
      // turn directory. `runChild` then handles it as any failed turn, so the run returns to
      // `active` with the step charged and an error result.
      onTurnTmpdir: async (record) => {
        // A rerun has its own directory, so the first record moves to the list (ADR 0429).
        const earlier = state.lastDispatch.turnTmpdir;
        const warnDropped =
          earlier && earlier.dir !== record.dir ? await keepTurnDir(state, earlier) : () => {};
        state.lastDispatch.turnTmpdir = record;
        const stored = state.roles[roleName];
        const earlierBytes = stored.sessionPromptBytes;
        if (role.sessionId && role.sessionId === stored.sessionId) {
          stored.sessionPromptBytes = role.sessionPromptBytes;
        }
        try {
          await writeState(paths.stateFile, state);
        } catch (err) {
          // The turn directory is removed on this failure, so no later write can save its record.
          delete state.lastDispatch.turnTmpdir;
          setSessionPromptBytes(stored, earlierBytes);
          throw err;
        }
        warnDropped();
      },
      // The write above counted the prompt for the stored id, which did not receive it. No write
      // here: the next one holds the corrected sum.
      onResumeMissed: () => setSessionPromptBytes(state.roles[roleName], bytesBeforeTurn),
      // The child pid and start time go in after the spawn. The recovery can then tell a dead turn
      // from a dispatcher killed while its child still runs. A failed write leaves the record
      // without a child, and the recovery then keeps the directory.
      onTurnChild: async (pid) => {
        const turnTmpdir = state.lastDispatch.turnTmpdir;
        if (!turnTmpdir) return;
        // The removal of the recorded directory ended, so this child is of a rerun with no private
        // directory. The record keeps its own child, which decides the removal (ADR 0429).
        if (!isTurnTmpdirName(basename(turnTmpdir.dir))) {
          const warnDropped = await keepTurnDir(state, turnTmpdir);
          delete state.lastDispatch.turnTmpdir;
          await writeState(paths.stateFile, state);
          warnDropped();
          return;
        }
        turnTmpdir.child = { pid, startTime: (await recordedStartTime(pid)) ?? undefined };
        await writeState(paths.stateFile, state);
      },
      ...(onMainWatch ? { onMainWatch } : {}),
      ...(mainWatchDeadlineMs === undefined ? {} : { mainWatchDeadlineMs }),
      // The command is the flag value, which init stored a digest of or the digest
      // check above matched. Nothing the state file holds is run.
      testCmd: testCmdInput(
        args.testCmd,
        Number.isSafeInteger(state.testCmdTimeout) ? Math.max(1, state.testCmdTimeout) : undefined,
      ),
      gh,
      onEvent,
    });
    // The worker envelope carries the open PR of the run branch beside the work tree state, and the
    // task issue body is read again after a worker turn. Only a caller that injects `gh` reads the
    // PR, and a failed read or no match adds no field. A failed turn reads both too, because the
    // turn can commit or push before it fails (ADR 0231). The two reads run together, and the
    // issue read also runs when the turn carries no work tree evidence. A cancel reaches the catch
    // below, which records the interrupted lifecycle and exit 130.
    if (readsWorkTreePr(result, { roleName, gh }) || (roleName === "worker" && issueTracker)) {
      result = await readAfterTurn(result, {
        skip: false,
        roleName,
        issueTracker,
        readIssue,
        cwd: args.cwd,
        gh,
        signal,
      });
      if (roleName === "worker" && issueTracker) taskIssueChanged = issueTracker.field();
      // A cancel during a read follows the cancel path at the end of the child turn. The error
      // carries the evidence that the turn already read, so the catch below reports it too.
      try {
        throwIfCanceled(signal, roleName);
      } catch (err) {
        carryTurnEvidence(err, result);
        throw err;
      }
    }
  } catch (err) {
    let canceled = Boolean(readProp(err, "isCanceled"));
    const refusedModel = readProp(err, "refusedModel");
    const quotaExhausted = readProp(err, "quotaExhausted") === true;
    const quotaResetAt = readProp(err, "quotaResetAt");
    let evidence = {
      status: "error",
      error: readableErrorMessage(err),
      ...(typeof refusedModel === "string" ? { refusedModel } : {}),
      ...(readProp(err, "errorKind") === "context-limit" ? { errorKind: "context-limit" } : {}),
      ...(quotaExhausted ? { quotaExhausted: true } : {}),
      ...(quotaExhausted && typeof quotaResetAt === "string" && quotaResetAt !== ""
        ? { quotaResetAt }
        : {}),
      ...failedTurnEvidence(err),
    };
    // A canceled turn starts no read, so it never carries `workTree.pr` (ADR 0231). The issue
    // read starts together with the PR read, and also runs when there is no work tree evidence.
    if (
      !canceled &&
      !signal?.aborted &&
      (readsWorkTreePr(evidence, { roleName, gh }) || (roleName === "worker" && issueTracker))
    ) {
      evidence = await readAfterTurn(evidence, {
        skip: false,
        roleName,
        issueTracker,
        readIssue,
        cwd: args.cwd,
        gh,
        signal,
      });
    }
    taskIssueChanged = issueTracker?.field() ?? taskIssueChanged;
    // A cancel that lands during the read keeps the interrupted lifecycle and exit 130 for a
    // worker turn (ADR 0122). A reviewer turn keeps the outcome of the error that ended it, so a
    // detected reviewer mutation with a cancel still halts the run.
    if (roleName === "worker") canceled = canceled || Boolean(signal?.aborted);
    const mutationPaths = mutationPathsForRecord(err);
    const recordedPayload = withTaskIssue(
      await dispatchPayload(roleName, evidence, { capLists: false }),
      taskIssueChanged,
    );
    const fullPayload =
      mutationPaths === null ? recordedPayload : { ...recordedPayload, errorPaths: mutationPaths };
    const payload = withTaskIssue(
      await dispatchPayload(roleName, evidence, { writeExcerpt }),
      taskIssueChanged,
    );
    if (firstRoleTurn && typeof refusedModel === "string") {
      refundModelRefusalStep(state, roleName);
    }
    // A cancel or a fatal guard error can end the turn after the CLI reported its session.
    // Keep the id for the resume that follows. A null id records a session the fallback cleared.
    settleTaskIssue(issueTracker, state, taskIssueChanged);
    await recordResult(state, roleName, role, fullPayload, {
      lifecycle: canceled ? "interrupted" : "halted",
      stateFile: paths.stateFile,
      onEvent,
      savedBudget,
      taskIssueChanged,
    });
    // Only a terminal lifecycle drops the work tree lock. An interrupted run keeps it. The unlock
    // takes no turn signal, because a cancel can arrive before the halt.
    if (!canceled) {
      await releaseWorkTreeLock(args.cwd);
    }
    return {
      exitCode: canceled ? 130 : 1,
      payload: withBudget(
        withSparseCheckout(withLocalFiles(payload, localFiles, localFilesDiffer), sparseCheckout),
        state,
      ),
    };
  }

  if (firstRoleTurn && result.status === "error" && typeof result.refusedModel === "string") {
    refundModelRefusalStep(state, roleName);
  }

  // A worker turn reads the open PR of the branch into its envelope. Keep that number for a later
  // reviewer turn, and drop the earlier value when the turn reads another PR or none.
  if (roleName === "worker" && result.status === "ok") {
    state.workerPr = workerPrOf(result);
  }

  settleTaskIssue(issueTracker, state, taskIssueChanged);
  await recordResult(state, roleName, role, result, {
    lifecycle: "active",
    stateFile: paths.stateFile,
    onEvent,
    savedBudget,
    taskIssueChanged,
  });

  // The dispatch itself succeeded, but a child error result is still a
  // non-zero command outcome for the calling parent.
  return {
    exitCode: result.status === "ok" ? 0 : 1,
    payload: withBudget(
      withSparseCheckout(
        withLocalFiles(
          withTaskIssue(
            await dispatchPayload(roleName, result, { writeExcerpt }),
            taskIssueChanged,
          ),
          localFiles,
          localFilesDiffer,
        ),
        sparseCheckout,
      ),
      state,
    ),
  };
}

/**
 * True when the run marks its turn history complete from its first turn, and the history holds no
 * earlier turn of the role. A state written before `turns` existed has no mark, so it never
 * refunds a refusal, now or after a later write recreates part of the history.
 */
function isFirstRoleTurn(state, roleName) {
  return (
    state.turnsComplete === true &&
    Array.isArray(state.turns) &&
    !state.turns.some((turn) => turn.role === roleName)
  );
}

/**
 * The open PR of the run branch that the last `ok` worker turn read, or null. A recorded value
 * stays unchanged through reviewer turns and worker turns that do not end `ok`. A later `ok` worker
 * turn replaces it, or clears it when that turn reads none. For a run that declares no PR, the next
 * dispatch recovers a missing `workerPr` from `lastResult` when that is an `ok` worker result, and
 * records null otherwise. It opens the worker body-edit gate, and it is prompt
 * PR work for a reviewer when the run declares none (ADR 0185).
 */
function recordedWorkerPr(state) {
  if (state.workerPr !== undefined) {
    return workerPrOf({ workTree: { pr: state.workerPr } });
  }
  const recovered =
    state.lastResult?.role === "worker" && state.lastResult.status === "ok"
      ? workerPrOf(state.lastResult)
      : null;
  state.workerPr = recovered;
  return recovered;
}

// The open PR of the branch that a worker envelope reports, or null. A legacy number has no
// repository.
function workerPrOf(result) {
  const stored = result?.workTree?.pr;
  const number = typeof stored === "number" ? stored : stored?.number;
  if (!Number.isSafeInteger(number) || number <= 0) {
    return null;
  }
  const repo = typeof stored?.repo === "string" && stored.repo !== "" ? stored.repo : null;
  return { number, repo };
}

/**
 * Refunds the step charged for a first turn that a recognized model refusal ended, so the parent
 * can repair the model with `role set-model` and dispatch again inside the same budget. The turn
 * still records its entry, so a later refusal charges a step.
 */
function refundModelRefusalStep(state, roleName) {
  state.stepsUsed = Math.max(0, state.stepsUsed - 1);
  logInfo(
    `${roleName}: the first turn failed on a model refusal, so it charged no step (${state.stepsUsed} steps used)`,
  );
}

/**
 * Records the result of one dispatched turn: the lifecycle, `lastResult`, the turn history, and the
 * role session. It then writes the state and emits the `result` event.
 */
async function recordResult(
  state,
  roleName,
  role,
  result,
  { lifecycle, stateFile, onEvent, savedBudget, taskIssueChanged = null },
) {
  state.lifecycle = lifecycle;
  const at = new Date().toISOString();
  // A timeout mark stays out of the stored role state, whose bytes keep their earlier shape. The
  // task issue field is the same value that the printed envelope carries.
  const storedResult = { ...result, at };
  delete storedResult.timedOut;
  if (!Object.hasOwn(result, "errorPaths")) delete storedResult.errorPaths;
  if (taskIssueChanged) storedResult.taskIssueChanged = taskIssueChanged;
  state.lastResult = storedResult;
  recordTurn(state, roleName, result, at);
  recordRoleSession(state.roles[roleName], role);
  if (result.status === "ok" && result.report) {
    state.roles[roleName].lastReport = checkpointReport(result.report);
  }
  // The kept pid set of the turn-end cleanup rides the existing save (ADR 0240).
  if (Array.isArray(role.keptTurnEndPids) && role.keptTurnEndPids.length > 0) {
    state.roles[roleName].keptTurnEndPids = role.keptTurnEndPids;
  } else {
    delete state.roles[roleName].keptTurnEndPids;
  }
  await writeState(stateFile, state);
  rememberSavedBudget(savedBudget, state);
  const eventResult = { ...result };
  if (!Object.hasOwn(result, "errorPaths")) delete eventResult.errorPaths;
  onEvent({ type: "result", role: roleName, result: eventResult, stepsUsed: state.stepsUsed });
}

/**
 * Applies the lifecycle rules of a dispatch to the run state. It refuses a terminal run and an
 * interrupted run without `--resume-interrupted`. It records the resume decision and marks a run
 * that ended uncertainly `interrupted`, writing the state before it throws.
 */
async function recoverLifecycle(state, args, { paths, signal, readProcessCommands }) {
  const roleName = args.role;
  if (TERMINAL_LIFECYCLES.has(state.lifecycle)) {
    throw new RoleError(`Run is ${state.lifecycle}; no further dispatch is possible.`);
  }

  // The init branch already re-checked the kept list of the replaced run.
  if (!isInitCall(args) && (await recheckKeptTurnDirs(state))) {
    await writeState(paths.stateFile, state);
  }

  if (state.lifecycle === "interrupted") {
    // Every later call re-checks the turn directory that the interrupted mark kept. The mark kept
    // it while a process of the dead child group ran. The call removes it once that group has
    // ended.
    await recheckKeptTurnTmpdir(state.lastDispatch?.turnTmpdir);
    if (!args.resumeInterrupted) {
      throw new RoleError(
        "Previous turn is interrupted. Use abort, or dispatch --resume-interrupted to continue.",
      );
    }
    // On macOS, a hard kill of the dispatch leaves its claude child running, and the CLI accepts a
    // resume of that session. The check comes before the step is charged (ADR 0031).
    await refuseHeldSessions(
      { [roleName]: state.roles[roleName] },
      { signal, flag: "--resume-interrupted", readProcessCommands },
    );
    state.resumeDecision = { at: new Date().toISOString() };
  } else if (state.lifecycle === "dispatched") {
    // A live lock owner makes `withStateLock` throw, so the previous
    // turn ended uncertainly. The first call after the crash always marks
    // `interrupted`, exits non-zero, and spawns no child. A maintainer can
    // resume from `interrupted` on a later call.
    state.lifecycle = "interrupted";
    // The previous call charged a step and recorded no result for it, so the
    // history is missing that turn. Record it here, marked `interrupted`: no
    // child ran, so there is no verdict and no reviewed head to record. Role
    // and time come from that turn's `lastDispatch`, because this call's
    // `--role` need not be the role that ended uncertainly.
    await recordUncertainTurn(state, roleName);
    warnRoleRunContextLimit(state);
    await writeState(paths.stateFile, state);
    throw new RoleError(
      "Previous turn ended uncertainly; state marked interrupted. Use abort, or dispatch --resume-interrupted to continue.",
    );
  }
}

/**
 * Captures the session entry that this init is about to replace, so a failed first state save can
 * restore it. A missing entry is the normal case.
 * @returns {Promise<{ present: false } | { present: true, text: string }>}
 */
async function readSessionEntryBeforePublish(entryFile) {
  try {
    return { present: true, text: await readFile(entryFile, "utf8") };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { present: false };
    }
    throw err;
  }
}

/**
 * Undoes the session registration of a failed first state save. A pre-existing entry is restored;
 * a newly published entry is removed and its session directory is pruned when empty. Returns a
 * failure reason, or null when the rollback completed.
 */
async function rollbackInitSessionEntry(paths, prior) {
  if (prior.present) {
    let current = null;
    try {
      current = await readFile(paths.sessionEntryFile, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return `the session entry could not be read (${err?.code ?? "unknown error"})`;
      }
    }
    if (current === prior.text) {
      return null;
    }
    try {
      await writeFileAtomic(paths.sessionEntryFile, prior.text);
    } catch (err) {
      return `the pre-existing session entry was not restored (${err?.code ?? "unknown error"})`;
    }
    return null;
  }
  try {
    await unlink(paths.sessionEntryFile);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return `the new session entry was not removed (${err?.code ?? "unknown error"})`;
    }
  }
  try {
    await rmdir(paths.sessionRunsDir);
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTEMPTY" && err?.code !== "EEXIST") {
      return `the session directory was not removed (${err?.code ?? "unknown error"})`;
    }
  }
  return null;
}

/**
 * "active" when a committed first state is readable at the path, "none" when it is absent, and
 * "unknown" when it cannot be read. A failed atomic save leaves either the new state or none.
 */
async function committedFirstState(stateFile, parentSession) {
  let state;
  try {
    state = await readState(stateFile);
  } catch {
    return "unknown";
  }
  return state !== null && state.lifecycle === "active" && state.parentSession === parentSession
    ? "active"
    : "none";
}

/**
 * Runs the side effects of an init dispatch after every check and the prompt read passed. The steps
 * are the session holder check, the local file copy, the archive of the old state, and the first
 * state write. Returns `{ localFiles, localFilesDiffer }`: the copy result, or null when none ran,
 * and the entries of an existing copy that the init adopted or could not adopt (ADR 0277).
 */
async function applyInitSideEffects(
  state,
  existing,
  args,
  { paths, signal, onEvent, readProcessCommands, afterPublish, afterLocalFilesCopy = null },
) {
  let localFiles = null;
  let localFilesDiffer = [];
  // On macOS, a hard kill of an earlier run can leave its `claude` child alive and writing to this
  // work tree. A live holder of a session that the earlier states recorded refuses the init
  // (ADR 0032).
  await refuseHeldIds(await readClaudeSessions(paths.stateDir), {
    readProcessCommands,
    signal,
    label: "init",
  });
  // Every check and the prompt read passed. The copy comes first, before the
  // state file exists. A copy that throws leaves no run to abort. The copy also
  // comes before the first child turn and snapshot, so every turn sees the files.
  if (state.copyLocalFiles) {
    const located = await locateLocalFiles(args.cwd, { signal });
    localFiles = await copyLocalFiles(
      args.cwd,
      {},
      { signal, extraPaths: state.copyLocalPaths ?? [], located },
    );
    if (localFiles) {
      // Names only, so a later dispatch can compare each copy with its source. The stored hash of
      // each copy stays in the state file and never reaches an envelope or a log line.
      let copiedHashes = {};
      try {
        copiedHashes = await hashCopiedLocalFiles(args.cwd, localFiles.copied, {
          signal,
          located,
        });
      } catch (err) {
        if (readProp(err, "isCanceled")) {
          throw err;
        }
        // A present but empty map fails closed for every later compare.
        logWarn(`local files: the stored hash could not be recorded (${err.code ?? "error"})`);
      }
      // An existing copy is adopted from one guarded read per path, with no second code path for
      // the later compare, the turn window, or refresh-local (ADR 0277). A failed read gives
      // `unknown` for that path only and keeps the hashes of the copied files.
      const adopted = await adoptExistingLocalFiles(
        args.cwd,
        localFiles.existing,
        existing?.localFilesCopiedSha256,
        { signal, located },
      );
      localFilesDiffer = adopted.differ;
      state.localFilesCopied = [
        ...new Set([...localFiles.copied, ...Object.keys(adopted.hashes)]),
      ].sort();
      state.localFilesCopiedSha256 = { ...copiedHashes, ...adopted.hashes };
      onEvent({ type: "local-files", ...localFiles });
    }
  }
  // Capture the startup-file baseline after any copy of ignored local files and before archiving the
  // prior state or publishing the session entry (ADR 0317).
  if (afterLocalFilesCopy) {
    await afterLocalFilesCopy();
  }
  // Now archive the old terminal state file, if any, then publish the entry before the active
  // state. The guard reads without the session lock, so this order keeps an active state from
  // being visible before its entry. The lock covers the archive and both writes, so cleanup in
  // another work tree never removes the entry directory while this init publishes into it.
  if (args.parentSession) {
    await withSessionEntryLock(paths.sessionEntryLockFile, async () => {
      await archiveState(paths, existing);
      const prior = await readSessionEntryBeforePublish(paths.sessionEntryFile);
      await writeSessionEntry(paths.sessionEntryFile, paths.stateFile);
      try {
        await writeState(paths.stateFile, state);
      } catch (err) {
        // Entry-first visibility leaves the new registration behind when the first save fails. A
        // committed active state needs it; otherwise only this init's registration is rolled back.
        const committed = await committedFirstState(paths.stateFile, state.parentSession);
        if (committed === "unknown") {
          logWarn(
            `init rollback skipped: the state file could not be read after the failed save: ${paths.stateFile}`,
          );
          throw err;
        }
        if (committed === "active") {
          throw err;
        }
        const rollback = await rollbackInitSessionEntry(paths, prior);
        if (rollback !== null) {
          logWarn(
            `init rollback failed: ${rollback}; the session entry may remain: ${paths.sessionEntryFile}`,
          );
        }
        throw err;
      }
    });
  } else {
    await archiveState(paths, existing);
    await writeState(paths.stateFile, state);
  }
  afterPublish();
  // The state file now names an active run, so the work tree holds its lock from here on.
  await acquireWorkTreeLock(args.cwd, { signal });
  logInfo(`initialized run state (mode: ${state.mode}, maxSteps: ${state.maxSteps})`);
  return { localFiles, localFilesDiffer };
}

/** Sets the prompt byte sum of a role record. An undefined sum leaves the field absent. */
function setSessionPromptBytes(record, bytes) {
  if (bytes === undefined) delete record.sessionPromptBytes;
  else record.sessionPromptBytes = bytes;
}

/** The unconfirmed mark that goes with `id`: only a non-null id the adapter marked carries it. */
function pickUnconfirmed(role, id) {
  return id && role.sessionUnconfirmed ? { sessionUnconfirmed: true } : {};
}

/**
 * Copies the session id of a role copy to the role state. `sessionUnconfirmed` marks an id that
 * no CLI output has confirmed, so recovery verifies it before a resume (ADR 0016).
 * `conversationReplaced` is the adapter signal for a replaced conversation. `pendingFullRules`
 * keeps the full rule set pending until a full turn succeeds without another detected compaction. `bodyEditRulesPending` marks a
 * session whose last full turn rendered no body-edit rules and that no `ok` resumed turn has sent
 * them to since. `taskSentTo` is the session id of the conversation that last carried the init
 * task, so no path needs its own mark for it.
 */
function recordRoleSession(target, source) {
  target.sessionId = source.sessionId;
  if (source.sessionUnconfirmed) {
    target.sessionUnconfirmed = true;
  } else {
    delete target.sessionUnconfirmed;
  }
  if (source.conversationReplaced) {
    target.conversationReplaced = true;
  } else {
    delete target.conversationReplaced;
  }
  if (source.pendingFullRules === true) {
    target.pendingFullRules = true;
  } else {
    delete target.pendingFullRules;
  }
  // The hook passes the mark as a boolean and a cleared mark leaves the role copy unset, so
  // anything but true removes it from the state.
  if (source.bodyEditRulesPending === true) {
    target.bodyEditRulesPending = true;
  } else {
    delete target.bodyEditRulesPending;
  }
  // A detected compaction clears the task mark, so a non-string source value clears the stored mark.
  if (typeof source.taskSentTo === "string") {
    target.taskSentTo = source.taskSentTo;
  } else {
    delete target.taskSentTo;
  }
  // The mark that binds the reviewed record to the last reviewer turn (ADR 0416).
  if (source.reviewedMark) target.reviewedMark = source.reviewedMark;
  else delete target.reviewedMark;
  // Saved Muse model-list confirmations belong to the role's run and carry across dispatch processes.
  if (
    Array.isArray(source.museListedModels) &&
    source.museListedModels.every((value) => typeof value === "string" && value !== "")
  ) {
    target.museListedModels = [...source.museListedModels];
  }
  // The summed prompt bytes belong to the session that the next dispatch resumes (ADR 0255).
  if (
    source.sessionId &&
    Number.isSafeInteger(source.sessionPromptBytes) &&
    source.sessionPromptBytes >= 0
  ) {
    target.sessionPromptBytes = source.sessionPromptBytes;
  } else {
    target.sessionPromptBytes = 0;
  }
}

/**
 * Names the copied local files whose source or copy differs from the stored hash. Read-only: nothing
 * is replaced. A failed comparison is a warning, not a failed dispatch, and fails closed: every
 * copied name is reported as `unknown`. A cancel propagates.
 */
async function differingLocalFiles(state, cwd, signal) {
  if (!state.copyLocalFiles || !state.localFilesCopied?.length) {
    return [];
  }
  try {
    return await findLocalFileChanges(cwd, state.localFilesCopied, state.localFilesCopiedSha256, {
      signal,
    });
  } catch (err) {
    if (readProp(err, "isCanceled")) {
      throw err;
    }
    logWarn(`local files: the comparison with the main work tree failed (${err.code ?? "error"})`);
    return state.localFilesCopied.map((path) => ({ path: String(path), changed: "unknown" }));
  }
}

/**
 * Redacts and sorts the side-aware entries, then caps them with `unknown` entries first.
 */
function reportedLocalFileChanges(changes) {
  const reported = changes
    .map((entry) => ({ path: redactAndClean(String(entry.path)), changed: entry.changed }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return capLocalFileChanges(reported);
}

/**
 * Adds the copied, existing, and skipped path names of the init copy to the envelope. On a later
 * dispatch it adds the names and sides of copies that differ from the stored hash.
 */
function withLocalFiles(payload, localFiles, localFilesDiffer) {
  const differ = reportedLocalFileChanges(localFilesDiffer);
  return {
    ...payload,
    ...(localFiles ? { localFiles: capLocalFiles(localFiles) } : {}),
    ...(differ.values.length > 0 ? { localFilesDiffer: differ.values } : {}),
    ...(differ.count === null ? {} : { localFilesDifferCount: differ.count }),
  };
}

/**
 * Moves the newest read into the state, in the same write that settles the turn. A change with
 * no delivered field keeps the old hash. With no stored hash, a first successful read is saved
 * even on a canceled turn, because it loses no change.
 */
function settleTaskIssue(tracker, state, field) {
  if (!tracker) return;
  if (field === null && tracker.field() !== null) return;
  tracker.commit();
  if (tracker.stored) state.taskIssue = tracker.stored;
}

/**
 * Reads the open PR of the run branch and the task issue after one turn together. A skipped or
 * canceled turn starts no read. Returns the result with the PR field, if any.
 */
async function readAfterTurn(result, { skip, roleName, issueTracker, readIssue, cwd, gh, signal }) {
  const reads = [];
  if (!skip && readsWorkTreePr(result, { roleName, gh })) {
    reads.push(
      addWorkTreePr(result, { cwd, gh, signal }).then((read) => {
        result = read;
      }),
    );
  }
  if (!skip && roleName === "worker" && issueTracker && !signal?.aborted) {
    reads.push(issueTracker.read(readIssue));
  }
  await Promise.all(reads);
  return result;
}

/** Adds the task issue change, when a compare point read one, to a dispatch payload. */
function withTaskIssue(payload, field) {
  return field ? { ...payload, taskIssueChanged: field } : payload;
}

/**
 * Adds the step budget from the state that was just saved under the lock. A refunded first-turn
 * model refusal has already been saved, so its envelope reports the refunded count. A dispatch
 * refused before it charges a step returns through `errorResult`, which adds no budget field.
 */
function withBudget(payload, state) {
  return { ...payload, stepsUsed: state.stepsUsed, maxSteps: state.maxSteps };
}

/** Records the budget of a state that was just saved, for an error that ends dispatch after it. */
function rememberSavedBudget(savedBudget, state) {
  savedBudget.stepsUsed = state.stepsUsed;
  savedBudget.maxSteps = state.maxSteps;
}

/**
 * Attaches the last saved budget to an error that ends dispatch after that save, so the error
 * envelope reports the persisted charge. An error before the charge carries none.
 */
function attachSavedBudget(err, savedBudget) {
  if (
    err &&
    (typeof err === "object" || typeof err === "function") &&
    Number.isSafeInteger(savedBudget.stepsUsed) &&
    Number.isSafeInteger(savedBudget.maxSteps)
  ) {
    err.savedBudget = { stepsUsed: savedBudget.stepsUsed, maxSteps: savedBudget.maxSteps };
  }
}

/**
 * Adds the sparse checkout that a linked `--cwd` inherits to the init envelope. The paths are
 * redacted and capped like the other path fields. A null read adds no field, and the absent field
 * then proves nothing, because a failed read adds none either.
 */
function withSparseCheckout(payload, sparseCheckout) {
  if (sparseCheckout === null) return payload;
  return {
    ...payload,
    sparseCheckout: {
      enabled: sparseCheckout.enabled,
      skipWorktree: reportedPathNames(sparseCheckout.skipWorktree),
    },
  };
}

/**
 * Records the charged turn that a dead dispatch left unrecorded and removes the turn directory that
 * it kept. `fallbackRole` names the role when the record holds none. The lock owner is dead, so no
 * child of that turn writes into its turn directory. The removal keeps the directory while
 * a process of the dead child may still run, and warns instead of throwing (ADR 0058, ADR 0063).
 * The caller writes the state.
 */
export async function recordUncertainTurn(state, fallbackRole = "worker") {
  await removeAbandonedTurnTmpdir(state.lastDispatch?.turnTmpdir);
  recordTurn(
    state,
    state.lastDispatch?.role ?? fallbackRole,
    { status: "interrupted" },
    state.lastDispatch?.at ?? new Date().toISOString(),
  );
}

/**
 * Appends one turn entry to `turns`, which survives every later overwrite of
 * `lastDispatch` and `lastResult`. The entry records the turn's identity, not
 * its text: `role`, `status`, `verdict`, the reviewed `head`, `at`, a
 * provider `refusal` class when the turn failed with one, the `no-route`
 * transient class, and the `quotaExhausted` mark. Report and response text stay
 * out of it, so the state file cannot grow with the text a child returns.
 *
 * Exactly one entry exists per dispatched turn. A first turn that a recognized model refusal ends
 * charges no step but still records one, so a later refusal charges a step. An entry
 * is written when a dispatch records its result, when a child fails, or when recovery records a
 * crash's uncertain turn. A dispatch past `maxSteps` is refused before it runs, so the array holds
 * at most `maxSteps` entries plus one refunded first-turn refusal for each role.
 */
function recordTurn(state, roleName, result, at) {
  // A state file written before this field exists starts with an empty history.
  if (!Array.isArray(state.turns)) {
    state.turns = [];
  }
  const ok = result.status === "ok";
  state.turns.push({
    role: roleName,
    // `status` is `ok`, `error`, or `interrupted`.
    // `interrupted` marks a charged turn whose outcome is unknown, so it carries no verdict and no reviewed head.
    status: result.status,
    // A failed turn keeps the provider refusal class, so a later call can tell a provider-safety
    // refusal from another failure without reading response or error text.
    ...(typeof result.refusal === "string" ? { refusal: result.refusal } : {}),
    // A refused model keeps its class for a later call, so a model change needs no error text.
    ...(typeof result.refusedModel === "string" ? { refusedModel: result.refusedModel } : {}),
    // A no-route failure keeps its class for a later call, so a model change after it needs no
    // error text. Other transient classes stay out of the entry.
    ...(result.transient === "no-route" ? { transient: "no-route" } : {}),
    // A context-limit failure keeps its error kind for a later call (ADR 0255).
    ...(result.errorKind === "context-limit" ? { errorKind: "context-limit" } : {}),
    // An exhausted quota keeps its mark for a later `set-model` call.
    ...(result.quotaExhausted === true ? { quotaExhausted: true } : {}),
    // A long rate-limit stop keeps the ISO reset time for the batch fallback.
    ...(result.quotaExhausted === true &&
    typeof result.quotaResetAt === "string" &&
    result.quotaResetAt !== ""
      ? { quotaResetAt: result.quotaResetAt }
      : {}),
    // Only a reviewer turn carries a verdict; the word never comes from a
    // worker response.
    verdict: ok && roleName === "reviewer" ? resultVerdict(result) : null,

    head: ok ? (result.reviewed?.head ?? null) : null,
    at,
  });
}

/**
 * The reviewer verdict of a run: the validated value beside the report.
 * @param {{ verdict?: string | null }} result
 * @returns {"accept" | "reject" | "unknown" | null}
 */
function resultVerdict(result) {
  return result.verdict ?? null;
}

/**

 * True when a worker envelope with a work tree state gets the open PR of the run branch, which
 * needs `gh`. A failed worker turn carries the field too, because the turn can commit or push
 * before it fails (ADR 0231). A reviewer envelope carries no PR.
 */
function readsWorkTreePr(result, { roleName, gh }) {
  return roleName === "worker" && Boolean(result.workTree) && typeof gh === "function";
}

/**
 * Adds the open PR of the run branch to the work tree state of a worker result. A failed read, no
 * match, and a canceled turn add no field. The same bounded read serves the success and the failed
 * path.
 */
async function addWorkTreePr(result, { cwd, gh, signal }) {
  const pr = await readWorkTreePr({ cwd, gh, signal });
  return pr ? { ...result, workTree: { ...result.workTree, pr } } : result;
}

// Builds the envelope for one dispatched turn. When the closing block does not
// parse, `raw` carries the response. When redaction still leaves it over the limit, `raw` carries
// an excerpt and `rawExcerpt` holds the file path and size. A bounded tail can drop the head of a
// long block, and with it the text the report was meant to preserve.
async function dispatchPayload(roleName, result, { writeExcerpt = null, capLists = true } = {}) {
  if (result.status !== "ok") {
    const errorPayload = {
      role: roleName,
      status: "error",
      error: result.error,
      ...turnResultFields(result, [
        "transient",
        "refusal",
        "refusedModel",
        "errorKind",
        "quotaExhausted",
        "quotaResetAt",
        ...TURN_EVIDENCE_FIELDS,
      ]),
    };
    return capLists ? capSharedGitField(errorPayload) : errorPayload;
  }
  const limitedReport = await limitChildReport({
    report: result.report ?? null,
    writeExcerpt,
    kind: "report",
  });
  const report = limitedReport.report;
  const limitedRaw =
    !result.report || result.reportOutsideBlockException
      ? await limitChildRaw({ text: result.response, writeExcerpt, kind: "raw" })
      : null;
  // The fields the dispatch envelope shares with the result prompt. `workTree` is the worker state
  // the runtime read after the turn, not the reviewer `reviewed` field. A reviewer
  // `prChecks` is the status the runtime read for a declared PR. The state file keeps it
  // beside the response in `lastResult`. The turn history entry keeps its fixed shape (ADR 0008),
  // so the status is not recorded there.
  const payload = {
    role: roleName,
    status: "ok",
    report,
    ...(limitedReport.excerpt === null ? {} : { reportExcerpt: limitedReport.excerpt }),
    // The required labels that a null report lacks. It names the labels only, never the response
    // text, which stays in `raw` as text or excerpt.
    ...(result.reportMissingLabels?.length > 0
      ? { reportMissingLabels: result.reportMissingLabels }
      : {}),
    // The unknown keys that refused a null report, by key name only; the response stays in `raw` as text or excerpt.
    ...(result.reportUnknownKeys?.length > 0
      ? { reportUnknownKeys: result.reportUnknownKeys }
      : {}),
    // A null report names why its one repair turn did not recover it. The field holds one outcome
    // word, never response text.
    ...(typeof result.reportRepairOutcome === "string"
      ? { reportRepairOutcome: result.reportRepairOutcome }
      : {}),
    // A parsed report of either role names each label that points outside the block.
    ...(result.reportOutsideBlockLabels?.length > 0
      ? { reportOutsideBlockLabels: result.reportOutsideBlockLabels }
      : {}),
    // A parsed report of either role names each label whose value equals the value of the same
    // label in the init task.
    ...(result.reportCopiedTaskLabels?.length > 0
      ? { reportCopiedTaskLabels: result.reportCopiedTaskLabels }
      : {}),
    ...turnResultFields(result, ["shellDenied", "workTree", ...TURN_EVIDENCE_FIELDS]),
  };
  if (roleName === "reviewer") {
    payload.verdict = result.verdict ?? null;

    Object.assign(payload, turnResultFields(result, ["reviewed", "prChecks"]));
  }
  if (limitedRaw !== null) {
    payload.raw = limitedRaw.text;
    if (limitedRaw.excerpt !== null) payload.rawExcerpt = limitedRaw.excerpt;
  }
  return capLists ? capSharedGitField(payload) : payload;
}
