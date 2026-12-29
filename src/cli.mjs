#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { resolveContextLimit } from "./lib/context-limit.mjs";
import { resolve } from "node:path";
import { defaultAgents, supportedAgents } from "./agents/index.mjs";
import {
  DEFAULT_MAX_STEPS,
  DEFAULT_TIMEOUT,
  ROLE_KINDS as ROLES,
  fallbackWorkerModelError,
  initRefusal,
  parseFlags,
  readStdinText,
  roleState,
  readTaskFile,
  roleFlags,
  STOP_FLAG_WALK,
  TASK_SOURCE_CONFLICT,
} from "./lib/args.mjs";
import { checkpointReport } from "./lib/checkpoint.mjs";
import { mutationPathsForRecord } from "./lib/snapshot.mjs";
import { assertOperatorSize } from "./lib/limits.mjs";
import { COMPARE_HEAD_INPUT_REFUSAL, reviewOnlyFlagRefusal } from "./lib/gate-refusal.mjs";
import { isEntryPoint } from "./lib/entrypoint.mjs";
import { readProp, redactedText } from "./lib/error-message.mjs";
import { logWarnFull, setVerbose } from "./lib/log.mjs";
import { protectProgramLookup } from "./lib/program-lookup.mjs";
import { holdSleepAssertion } from "./lib/sleep-assertion.mjs";
import { workerNoBrowserRefusal } from "./lib/worker-no-browser.mjs";
import { workerNoShellRefusal } from "./lib/worker-no-shell.mjs";
import { isolateRolesRefusal, parseIsolateRoles } from "./lib/isolate-roles.mjs";
import { recordModelChange } from "./lib/change-records.mjs";
import { sendWorkerTimeoutReport } from "./lib/worker-timeout-report.mjs";
import { printHelp } from "./help.mjs";

const ROLE_FLAGS = roleFlags(ROLES);
const noForceExitWrite = () => {};
// Only a real CLI process holds the sleep assertion. An imported `main` in a test spawns nothing.
const runsAsEntryPoint = isEntryPoint(import.meta.filename);

/**
 * Parses the headless `agent-loop` argv into an options object and throws on an
 * invalid flag. Side effect: `--help` or `-h` prints the help text and calls
 * `process.exit(0)` inside the parser, so it never returns for that flag.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = {
    cwd: process.cwd(),
    task: null,
    taskFile: null,
    maxSteps: DEFAULT_MAX_STEPS,
    timeout: DEFAULT_TIMEOUT,
    transcript: null,
    verbose: false,
    requireAccept: false,
    pr: null,
    requireCi: null,
    compareHead: null,
    testCmd: null,
    testCmdTimeout: null,
    reviewerSandbox: null,
    reportFormat: null,
    mode: null,
    continueFrom: null,
    copyLocalFiles: true,
    workerNote: null,
    fallbackWorkerModel: null,
    workerNoShell: false,
    workerNoBrowser: false,
    isolateRoles: [],
    sessionPromptBytes: null,
    contextLimitTokens: null,
  };
  for (const role of ROLES) {
    options[role] = null;
    options[`${role}Model`] = null;
    options[`${role}Effort`] = null;
  }

  let helpRequested = false;
  parseFlags(argv, options, {
    roleFlagMap: ROLE_FLAGS,
    onFlag: (arg, readInline) => {
      switch (arg) {
        case "--no-copy-local-files":
          options.copyLocalFiles = false;
          return true;

        case "--continue-from":
          options.continueFrom = resolve(readInline(arg));
          return true;

        case "--worker-note":
          options.workerNote = readInline(arg);
          return true;

        case "--fallback-worker-model":
          options.fallbackWorkerModel = readInline(arg);
          return true;

        case "--worker-no-shell":
          options.workerNoShell = true;
          return true;

        case "--worker-no-browser":
          options.workerNoBrowser = true;
          return true;

        case "--isolate-roles":
          options.isolateRoles = parseIsolateRoles(readInline(arg, false, true));
          return true;

        case "--help":
        case "-h":
          helpRequested = true;
          return STOP_FLAG_WALK;

        default:
          return false;
      }
    },
  });

  if (helpRequested) {
    printHelp();
    process.exit(0);
  }

  // A task file is read in `main`, which then applies the same check.
  const refusal = initRefusal(options, {
    roles: ROLES,
    requiredRoles: ROLES,
    isSupportedAgent: (kind) => supportedAgents.has(kind),
    blankTaskText: options.taskFile === null ? MISSING_TASK_TEXT : null,
    rolesFirst: true,
    pathRefusal: () =>
      options.task !== null && options.taskFile !== null ? TASK_SOURCE_CONFLICT : null,
  });
  if (refusal) {
    throw new Error(refusal);
  }
  if (options.fallbackWorkerModel !== null) {
    const fallbackRefusal = fallbackWorkerModelError({
      kind: options.worker,
      workerModel: options.workerModel,
      workerEffort: options.workerEffort,
      fallbackWorkerModel: options.fallbackWorkerModel,
    });
    if (fallbackRefusal) throw new Error(fallbackRefusal);
  }
  if (options.workerNoShell) {
    const noShellRefusal = workerNoShellRefusal(options.worker);
    if (noShellRefusal) throw new Error(noShellRefusal);
  }
  if (options.workerNoBrowser) {
    const noBrowserRefusal = workerNoBrowserRefusal(options.worker);
    if (noBrowserRefusal) throw new Error(noBrowserRefusal);
  }
  if (options.isolateRoles.length > 0) {
    const isolateRefusal = isolateRolesRefusal(options.isolateRoles, {
      orchestrator: options.orchestrator,
      worker: options.worker,
      reviewer: options.reviewer,
    });
    if (isolateRefusal) throw new Error(isolateRefusal);
  }

  // The batch passes this statement only on a resumed run, and a review-only run dispatches no
  // worker. A blank value would reach the worker as an empty statement.
  if (options.workerNote !== null && options.workerNote.trim() === "") {
    throw new Error("--worker-note must not be blank.");
  }
  // A review-only run dispatches no worker, so it takes no PR declaration, gate, compare, or
  // worker note. One shared check states those refusals for a mode named by a flag here;
  // on a continuation the same check runs in `loadContinuation` after the mode is resolved,
  // so a differing flag is refused naming both modes first. `initRefusal` also refuses the
  // declaration on every non-continuation path, which keeps the role path unchanged.
  const reviewOnlyRefusal = options.continueFrom === null ? reviewOnlyFlagRefusal(options) : null;
  if (reviewOnlyRefusal) {
    throw new Error(reviewOnlyRefusal);
  }
  if (options.workerNote !== null && options.continueFrom === null) {
    throw new Error("--worker-note requires --continue-from.");
  }

  // The compare is the operator's choice for a repository whose required-check sources are
  // unreadable, so a run that declares or gates a PR never takes it beside either flag.
  if (options.compareHead !== null && (options.pr !== null || options.requireCi !== null)) {
    throw new Error(COMPARE_HEAD_INPUT_REFUSAL);
  }

  // The headless path takes both flags on one command line, so a gate for another
  // pull request is knowable before the run starts. The runtime refuses a finish
  // for that mismatch as a defensive check, and the interactive `role` path keeps
  // the refusal because its `--require-ci` arrives only at `finish`.
  if (options.pr !== null && options.requireCi !== null && options.pr !== options.requireCi) {
    throw new Error(
      `--pr ${options.pr} and --require-ci ${options.requireCi} must name the same pull request.`,
    );
  }

  return options;
}

const MISSING_TASK_TEXT =
  'Missing required --task. Provide the task, for example --task "Implement the change."';

function assertTask(task) {
  if (task === null || String(task).trim() === "") {
    throw new Error(MISSING_TASK_TEXT);
  }
}

// Compares the write targets, so a file symlink and its target count as one file.
async function sameFile(a, b) {
  const [{ resolveWriteTarget }, { samePath }] = await Promise.all([
    import("./lib/atomic-write.mjs"),
    import("./lib/canonical-path.mjs"),
  ]);
  const [left, right] = await Promise.all([resolveWriteTarget(a), resolveWriteTarget(b)]);
  return samePath(left, right);
}

function formatSummary(summary) {
  return [
    `Changed: ${summary.changed}`,
    `Verified: ${summary.verified}`,
    `Deferred: ${summary.deferred}`,
    `Not done: ${summary.notDone}`,
    `Open: ${summary.open}`,
    `Notes: ${summary.notes ?? "none"}`,
  ].join("\n");
}

/**
 * Reads the earlier transcript, resolves its recorded mode onto `options`, and runs the
 * declared-PR guard and the review-only flag check in that order. The early settle in
 * `main` and `loadContinuation` share it, so the messages and the order cannot drift.
 * @returns {Promise<{ earlier: object, earlierPr: number | null }>}
 */
async function resolveContinuationMode(options) {
  const [
    { earlierMode, readContinuation, resolveMode },
    { declaredPrFromTranscript, refuseDeclaredPrConflict },
  ] = await Promise.all([import("./lib/continuation.mjs"), import("./lib/gate.mjs")]);
  const earlier = await readContinuation(options.continueFrom);
  // The recorded mode governs the continuation. Resolving it before the declared-PR guard
  // lets that guard read the restored mode, and before any held-session read, probe turn,
  // or transcript write, so a refusal runs no child.
  options.mode = resolveMode(earlierMode(earlier, options.continueFrom), options.mode);
  const earlierPr = declaredPrFromTranscript(earlier);
  refuseDeclaredPrConflict(earlierPr, options);
  // A restored review-only mode meets the same flag refusals as a review-only flag.
  const reviewOnlyRefusal = reviewOnlyFlagRefusal(options);
  if (reviewOnlyRefusal) {
    throw new Error(reviewOnlyRefusal);
  }
  return { earlier, earlierPr };
}
/**
 * Restores the sessions of a `--continue-from` run onto `roles` and verifies them.
 * A refused continuation writes no transcript: --transcript may name the --continue-from file,
 * and a refusal must not overwrite the sessions it holds.
 * @returns {Promise<{ earlierGate: object | null, earlierPr: number | null, reviewerSandbox: string | null } | null>}
 *   `null` after printing the refusal and setting `process.exitCode`.
 */
async function loadContinuation({
  options,
  roles,
  events,
  agents,
  signal,
  reviewerSandbox,
  startHoldSleep,
}) {
  const [
    {
      carryEarlierEvents,
      earlierReportFormat,
      earlierIsolateRoles,
      earlierSessionPromptBytes,
      earlierContextLimit,
      earlierWorkerNoBrowser,
      earlierStartupFileGuard,
      latestChildReportFromTranscript,
      latestWorkerReportFromTranscript,
      stoppedTurnEvents,
      stoppedTurnFromTranscript,
      earlierWorkerNoShell,
      resolveIsolateRoles,
      resolveReportFormat,
      resolveReviewerSandbox,
      resolveSessionPromptBytes,
      resolveWorkerNoBrowser,
      resolveWorkerNoShell,
      restoreSessions,
      verifyResolvedModels,
    },
    { gateFromTranscript },
    { refuseHeldSessions },
    { runProbeTurn },
    { checkStartupFilesAgainstBaseline },
    { readTopLevel },
  ] = await Promise.all([
    import("./lib/continuation.mjs"),
    import("./lib/gate.mjs"),
    import("./lib/command-line.mjs"),
    import("./child-turn.mjs"),
    import("./lib/startup-file-guard.mjs"),
    import("./lib/git-read.mjs"),
  ]);
  try {
    const { earlier, earlierPr } = await resolveContinuationMode(options);
    // Read for every reviewer kind, so a damaged record is refused, never skipped. A changed
    // reviewer applies ADR 0183's sandbox rule on this path too.
    reviewerSandbox = resolveReviewerSandbox({
      earlier,
      nextKind: roles.reviewer.kind,
      requested: options.reviewerSandbox,
      path: options.continueFrom,
    });
    const heldFormat = earlierReportFormat(earlier, options.continueFrom);
    options.reportFormat = resolveReportFormat(heldFormat, options.reportFormat);
    const changes = restoreSessions(roles, earlier, options.cwd);
    // The stored worker shell policy governs the continuation, and the worker CLI must still
    // enforce it (ADR 0247). This check runs before the held-session read and any probe turn.
    options.workerNoShell = resolveWorkerNoShell(
      earlierWorkerNoShell(earlier, options.continueFrom),
      options.workerNoShell,
    );
    if (options.workerNoShell) {
      const noShellRefusal = workerNoShellRefusal(roles.worker.kind);
      if (noShellRefusal) {
        throw Object.assign(new Error(noShellRefusal), { usage: true });
      }
    }
    // The stored worker browser policy governs the continuation too, and the worker CLI must still
    // enforce it (ADR 0249). This check runs before the held-session read and any probe turn.
    options.workerNoBrowser = resolveWorkerNoBrowser(
      earlierWorkerNoBrowser(earlier, options.continueFrom),
      options.workerNoBrowser,
    );
    if (options.workerNoBrowser) {
      const noBrowserRefusal = workerNoBrowserRefusal(roles.worker.kind);
      if (noBrowserRefusal) {
        throw Object.assign(new Error(noBrowserRefusal), { usage: true });
      }
    }
    // The stored isolation list governs the continuation too, and every named role CLI must still
    // have a verified isolation form (ADR 0392). This check runs before any probe turn.
    options.isolateRoles = resolveIsolateRoles(
      earlierIsolateRoles(earlier, options.continueFrom),
      options.isolateRoles,
    );
    if (options.isolateRoles.length > 0) {
      const isolateRefusal = isolateRolesRefusal(options.isolateRoles, {
        orchestrator: roles.orchestrator.kind,
        worker: roles.worker.kind,
        reviewer: roles.reviewer.kind,
      });
      if (isolateRefusal) {
        throw Object.assign(new Error(isolateRefusal), { usage: true });
      }
    }
    options.sessionPromptBytes = resolveSessionPromptBytes(
      earlierSessionPromptBytes(earlier, options.continueFrom),
      options.sessionPromptBytes,
    );
    options.contextLimit = resolveContextLimit(
      options.contextLimitTokens,
      earlierContextLimit(earlier, options.continueFrom),
    );
    const policyActive = options.workerNoShell || options.workerNoBrowser;
    const loadedStartupFileGuard = earlierStartupFileGuard(earlier, options.continueFrom);
    if (policyActive && !loadedStartupFileGuard) {
      throw new Error(
        `--continue-from ${options.continueFrom} has no startupFileGuard baseline for this policy run. Earlier turns ran without the guard, so start a new run.`,
      );
    }
    let repoRoot = options.cwd;
    const getCopilotSessionIds = () =>
      Object.values(roles ?? {})
        .filter(
          (r) => r?.kind === "copilot" && typeof r.sessionId === "string" && r.sessionId !== "",
        )
        .map((r) => r.sessionId);
    if (loadedStartupFileGuard) {
      const top = await readTopLevel(options.cwd, { signal });
      repoRoot = top.exitCode === 0 && top.stdout ? top.stdout : options.cwd;
      const startupCheck = await checkStartupFilesAgainstBaseline({
        baseline: loadedStartupFileGuard,
        cwd: options.cwd,
        root: repoRoot,
        roleName: "probe",
        copilotSessionIds: getCopilotSessionIds(),
      });
      if (startupCheck.refused) {
        throw new Error(startupCheck.error);
      }
    }
    await refuseHeldSessions(roles, { signal });
    // Every continuation refusal has passed, so the run may start a process. The sleep helper
    // starts here, before the first child turn, the model probes included (ADR 0247).
    startHoldSleep();
    await verifyResolvedModels(roles, {
      probe: (state, role) =>
        runProbeTurn({
          agents,
          state,
          roleName: role,
          cwd: options.cwd,
          timeout: options.timeout,
          signal,
          workerNoShell: options.workerNoShell,
          workerNoBrowser: options.workerNoBrowser,
          isolateRoles: options.isolateRoles,
          startupGuard: loadedStartupFileGuard
            ? {
                baseline: loadedStartupFileGuard,
                cwd: options.cwd,
                root: repoRoot,
                getCopilotSessionIds,
              }
            : null,
        }),
    });
    const earlierGate = gateFromTranscript(earlier);
    const earlierChildReport = latestChildReportFromTranscript(earlier);
    const earlierWorkerReport = latestWorkerReportFromTranscript(earlier);
    // The continuation is the answer of the user to a main work tree stop (ADR 0405).
    const earlierStoppedTurn = stoppedTurnFromTranscript(earlier);
    if (earlierStoppedTurn !== null) {
      logWarnFull(
        `the earlier run stopped for a main work tree change observed during a worker turn: ${earlierStoppedTurn.result.mainWorkTreeChanged.join(", ")}. This run continues.`,
      );
    }
    // --transcript rewrites its file at exit, so a run that names the file it
    // continues carries the earlier events into the rewrite, then a boundary
    // event that keeps the earlier outcome the rewrite replaces.
    if (options.transcript && (await sameFile(options.transcript, options.continueFrom))) {
      carryEarlierEvents(events, earlier);
    } else if (options.transcript) {
      events.push(...stoppedTurnEvents(earlier));
    }
    // Keep the latest worker report available after a model change or a failed continuation (ADR 0325).
    if (options.transcript && earlierWorkerReport) {
      events.push({
        type: "worker-report",
        report: checkpointReport(earlierWorkerReport),
        at: new Date().toISOString(),
      });
    }
    return {
      earlierGate,
      earlierPr,
      reviewerSandbox,
      changes,
      earlierChildReport,
      earlierWorkerReport,
      earlierStoppedTurn,
      earlierDelivered: earlier.roles?.orchestrator?.delivered ?? null,
      earlierStartupFileGuard: loadedStartupFileGuard,
    };
  } catch (err) {
    console.error(`
${redactedErrorMessage(err)}`);
    process.exitCode = readProp(err, "isCanceled") ? 130 : readProp(err, "usage") ? 2 : 1;
    return null;
  }
}

function redactedErrorMessage(err) {
  return redactedText(readProp(err, "message") ?? err);
}

/**
 * Builds the `onEvent` callback of the loop: prints the action and result events, and, when
 * `recordEvents` is set, pushes each event with a timestamp onto `events` for the transcript.
 */
function createEventHandler({ recordEvents, events, onInvocation, onTestRun }) {
  return (event) => {
    if (event.type === "invocation") {
      onInvocation();
    }
    if (event.type === "test-run") {
      onTestRun(event.testRun);
    }
    if (recordEvents) {
      events.push({
        ...event,
        at: new Date().toISOString(),
      });
    }

    if (event.type === "action") {
      console.log("\n===== ORCHESTRATOR =====\n");
      console.log(JSON.stringify(event.action, null, 2));
    } else if (event.type === "result") {
      const banner =
        event.role === "worker" ? `WORKER ${event.stepsUsed}` : `REVIEWER ${event.stepsUsed}`;
      console.log(`\n===== ${banner} =====\n`);
      if (event.result.status === "ok") {
        console.log(event.result.response);
      } else {
        console.log(`Error: ${event.result.error}`);
      }
    }
  };
}

/**
 * Runs the `agent-loop` CLI. It sets `process.exitCode` instead of returning one, and `--help`
 * prints the help text and exits 0. Injected `agents`, `stdin`, `gh`, and
 * `sendWorkerTimeoutReport` replace the runtime defaults.
 */
export async function main(
  argv = process.argv.slice(2),
  agents = defaultAgents,
  {
    stdin = readStdinText,
    gh,
    holdSleep = runsAsEntryPoint,
    sendWorkerTimeoutReport: reportWorkerTimeouts = sendWorkerTimeoutReport,
  } = {},
) {
  if (argv[0] === "--version" || argv[0] === "-V") {
    // Read on demand: install fixtures copy src without package.json.
    const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
    console.log(version);
    return;
  }

  // Starts the idle-sleep helper once per process when holdSleep is true. The helper holds until
  // this process ends; on Windows it exits shortly after while it removes its startup files.
  let sleepHeld = false;
  const startHoldSleep = () => {
    if (sleepHeld || !holdSleep) return;
    sleepHeld = true;
    holdSleepAssertion();
  };

  if (argv[0] === "role") {
    const [{ main: runRoleMain, roleOperationHoldsSleep }, { runGh }] = await Promise.all([
      import("./role/index.mjs"),
      import("./lib/checks/gh-api.mjs"),
    ]);
    if (roleOperationHoldsSleep(argv.slice(1))) startHoldSleep();
    await runRoleMain(argv.slice(1), { agents, gh: gh ?? runGh });
    return;
  }

  if (argv[0] === "status") {
    const { runStatusCommand } = await import("./status/command.mjs");
    process.exitCode = await runStatusCommand(argv.slice(1));
    return;
  }

  if (argv[0] === "install") {
    const { runInstallCommand } = await import("./install/commands.mjs");
    await runInstallCommand(argv.slice(1));
    return;
  }

  if (argv[0] === "uninstall") {
    const { runUninstallCommand } = await import("./install/commands.mjs");
    await runUninstallCommand(argv.slice(1));
    return;
  }

  if (argv[0] === "test-slot") {
    const { runTestSlot } = await import("./lib/test-slot-cli.mjs");
    process.exitCode = await runTestSlot(argv.slice(1));
    return;
  }

  if (argv[0] === "body-lock") {
    const { runBodyLock } = await import("./lib/body-lock-cli.mjs");
    process.exitCode = await runBodyLock(argv.slice(1));
    return;
  }

  if (argv[0] === "body-diff") {
    const { runBodyDiff } = await import("./lib/body-diff-cli.mjs");
    process.exitCode = await runBodyDiff(argv.slice(1));
    return;
  }

  if (argv[0] === "batch") {
    const { runBatchMain } = await import("./batch/cli.mjs");
    process.exitCode = await runBatchMain(argv.slice(1), { holdSleep });
    return;
  }

  if (argv[0] === "harness-check") {
    const [{ runHarnessCheckCommand }, { cancelOnSigInt }] = await Promise.all([
      import("./harness-check.mjs"),
      import("./lib/sigint.mjs"),
    ]);
    const controller = new AbortController();
    const removeSigIntListener = cancelOnSigInt(controller);
    try {
      await runHarnessCheckCommand(argv.slice(1), { signal: controller.signal });
    } finally {
      removeSigIntListener();
    }
    return;
  }

  let options;
  try {
    options = parseArgs(argv);
    if (options.task !== null) assertOperatorSize("--task", options.task);
    if (options.workerNote !== null) assertOperatorSize("--worker-note", options.workerNote);
    // A continuation whose explicit review-only mode already refuses a flag settles that
    // refusal before the task read, so a stdin producer cannot mask it. Every other
    // continuation reads the task first, then the transcript once in `loadContinuation`.
    if (options.continueFrom && reviewOnlyFlagRefusal(options) !== null) {
      await resolveContinuationMode(options);
    }
    if (options.taskFile !== null) {
      options.task = await readTaskFile(options.taskFile, stdin);
      assertOperatorSize("--task-file", options.task);
      assertTask(options.task);
    }
  } catch (err) {
    console.error(`\n${redactedErrorMessage(err)}`);
    process.exitCode = 1;
    return;
  }

  if (!options.continueFrom) startHoldSleep();

  setVerbose(options.verbose);

  const [
    { assertGitWorkTree },
    { createTranscriptWriter },
    { withRunWarnings },
    { runLoop, UNRESOLVED_COMPARE_EXIT },
    { cancelOnSigInt, SIGINT_MESSAGE },
  ] = await Promise.all([
    import("./lib/snapshot.mjs"),
    import("./lib/transcript.mjs"),
    import("./lib/run-warnings.mjs"),
    import("./runtime.mjs"),
    import("./lib/sigint.mjs"),
  ]);
  const ghCall = gh ?? (await import("./lib/checks/gh-api.mjs")).runGh;

  const events = [];
  const roles = {};
  for (const role of ROLES) {
    roles[role] = roleState(options, role);
  }
  // A fresh run states that no null report is pending. A continuation takes the recorded state.
  if (!options.continueFrom) roles.worker.followUp = roles.reviewer.followUp = null;
  // The mode of a Codex reviewer: `none` for a new run without the flag, and the earlier run's mode
  // for a continued run. A reviewer that is not Codex has none (ADR 0038).
  let reviewerSandbox =
    roles.reviewer.kind === "codex" ? (options.reviewerSandbox ?? "none") : null;
  // Created before the continuation check, so a SIGINT during a probe turn cancels it.
  const controller = new AbortController();
  // Set once the transcript data exists. A refused continuation writes none, so it stays a no-op.
  let writeTranscriptOnForceExit = noForceExitWrite;
  const removeSigIntListener = cancelOnSigInt(controller, {
    consoleEvents: true,
    onForceExit: () => writeTranscriptOnForceExit(),
  });
  try {
    let earlierGate = null;
    let earlierPr = null;
    let earlierChildReport = null;
    let earlierWorkerReport = null;
    let earlierStoppedTurn = null;
    let earlierDelivered = null;
    let earlierStartupFileGuard = null;
    let continuationChanges = null;
    if (options.continueFrom) {
      const continuation = await loadContinuation({
        options,
        roles,
        events,
        agents,
        signal: controller.signal,
        reviewerSandbox,
        startHoldSleep,
      });
      if (continuation === null) return;
      ({ earlierGate, earlierPr, reviewerSandbox, earlierStartupFileGuard } = continuation);
      ({ earlierChildReport, earlierWorkerReport, earlierStoppedTurn } = continuation);
      ({ earlierDelivered } = continuation);
      continuationChanges = continuation.changes ?? null;
    }
    // A fresh run with no flag uses json. A continuation kept the earlier value.
    options.reportFormat ??= "json";
    options.contextLimit ??= resolveContextLimit(options.contextLimitTokens);
    const transcript = createTranscriptWriter({
      options,
      roles,
      events,
      reviewerSandbox,
      signal: controller.signal,
    });
    const transcriptData = transcript.data;
    // An allowed reviewer change on a continuation is recorded in the same shape as set-model
    // (ADR 0183, ADR 0219).
    if (continuationChanges !== null) Object.assign(transcriptData, continuationChanges);
    const { writeTranscript, chooseSaveMode, onSessionAssigned, setStartupFileGuard } = transcript;
    const { writeAtWorkerBoundary } = transcript;
    if (earlierStartupFileGuard) setStartupFileGuard(earlierStartupFileGuard);
    writeTranscriptOnForceExit = transcript.writeOnForceExit;

    // The command result and work tree compare of a turn that ended in a fatal error. The
    // run has no result event for that turn, so the error report carries them, and a parent
    // that gave no --transcript still receives the evidence the runtime read (ADR 0017).
    let fatalTestRun = null;

    // `failed` is explicit, because a thrown value can be falsy (null, 0, "") and must still record.
    // An empty error text gets a fallback so a failed run never records or prints a blank error.
    const finish = async ({ exitCode, error, failed }) => {
      const errorText = failed
        ? redactedErrorMessage(error) || redactedText("Run failed with an empty error message.")
        : null;
      transcriptData.exitCode = exitCode;
      transcriptData.error = errorText;
      const mutationPaths = failed ? mutationPathsForRecord(error) : null;
      if (mutationPaths !== null) transcriptData.errorPaths = mutationPaths;
      else delete transcriptData.errorPaths;
      await writeTranscript();
      if (failed) {
        console.error(`\n${errorText}`);
        if (fatalTestRun) {
          console.error(
            `\nTest command result before the failed turn (advisory):\n${JSON.stringify(fatalTestRun, null, 2)}`,
          );
        }
      }
      process.exitCode = exitCode;
    };

    try {
      await assertGitWorkTree(options.cwd, { signal: controller.signal });
    } catch (err) {
      await finish({ exitCode: readProp(err, "isCanceled") ? 130 : 1, error: err, failed: true });
      return;
    }

    const onEvent = createEventHandler({
      recordEvents: Boolean(options.transcript),
      events,
      onInvocation: transcript.clearPendingSession,
      onTestRun: (testRun) => {
        fatalTestRun = testRun;
      },
    });

    try {
      if (options.transcript) {
        // The record binds to a transcript file that exists, so the file is written once before the
        // first turn, outside every mutation check.
        if ((await chooseSaveMode()) === "record") await writeTranscript();
      }
      const result = await withRunWarnings(transcriptData.warnings, () =>
        runLoop({
          task: options.task,
          workerNote: options.workerNote,
          fallbackWorkerModel: options.fallbackWorkerModel,
          onModelChange: async (role, from, to, at) => {
            recordModelChange(transcriptData, role, from, to, at);
            await writeTranscript();
          },
          onWorkerTimeouts: reportWorkerTimeouts,
          cwd: options.cwd,
          maxSteps: options.maxSteps,
          timeout: options.timeout,
          requireAccept: options.requireAccept,
          pr: options.pr,
          requireCi: options.requireCi,
          compareHead: options.compareHead,
          testCmd: options.testCmd,
          testCmdTimeout: options.testCmdTimeout,
          reviewerSandbox,
          reportFormat: options.reportFormat,
          workerNoShell: options.workerNoShell,
          workerNoBrowser: options.workerNoBrowser,
          isolateRoles: options.isolateRoles,
          startupFileGuard: earlierStartupFileGuard,
          onStartupFileGuardInit: async (baseline) => {
            setStartupFileGuard(baseline);
            if (options.transcript) await writeTranscript({ strict: true });
          },
          sessionPromptBytes: options.sessionPromptBytes,
          contextLimit: options.contextLimit,
          mode: options.mode,
          continued: Boolean(options.continueFrom),
          earlierGate,
          earlierPr,
          earlierChildReport,
          earlierWorkerReport,
          earlierStoppedTurn,
          earlierDelivered,
          gh: ghCall,
          copyLocalFiles: options.copyLocalFiles,
          // A rewrite of the transcript before the CLI starts keeps the pre-assigned id across a
          // parent crash. known-limit: a failed write only warns, as at exit, and runs that share
          // one transcript path have no write coordination.
          ...(options.transcript
            ? { onSessionAssigned, onWorkerBoundary: writeAtWorkerBoundary }
            : {}),
          signal: controller.signal,
          transcript: options.transcript ?? null,
          roles: transcriptData.roles,
          agents,
          onEvent,
        }),
      );
      // The last event of a run that returned an exit code: its gate state, which a
      // later --continue-from checks against a replay of the events. A
      // thrown error leaves none.
      if (options.transcript) {
        events.push({ type: "gate", ...result.gate, at: new Date().toISOString() });
      }

      if (result.exitCode === 0) {
        // A recorded unresolved PR-head compare keeps the summary and gains its
        // own exit code, so a consumer that reads only the exit code can tell it
        // from a verified finish.
        const exitCode = result.unresolvedCompare ? UNRESOLVED_COMPARE_EXIT : 0;
        console.log("\n===== SUMMARY =====\n");
        console.log(formatSummary(result.summary));
        await finish({ exitCode, failed: false });
      } else {
        await finish({ exitCode: result.exitCode, error: new Error(result.reason), failed: true });
      }
    } catch (err) {
      if (readProp(err, "isCanceled")) {
        // A canceled snapshot says what it could not read, such as the changed-path evidence, so the
        // reason stays in the transcript and the error report.
        // `redactedText` converts any message safely, so a hostile one cannot lose exit 130.
        const message = readProp(err, "name") === "SnapshotError" ? readProp(err, "message") : null;
        const reason = message == null ? "" : redactedText(message);
        await finish({
          exitCode: 130,
          error: new Error(reason ? `${SIGINT_MESSAGE}: ${reason}` : SIGINT_MESSAGE),
          failed: true,
        });
      } else {
        await finish({ exitCode: 1, error: err, failed: true });
      }
    }
  } finally {
    removeSigIntListener();
  }
}

if (isEntryPoint(import.meta.filename)) {
  protectProgramLookup();
  main()
    .then(() => {
      if (
        process.argv[2] === "body-lock" &&
        (process.exitCode === 130 || process.exitCode === 143) &&
        process.stdout.writableLength > 0
      ) {
        process.exit(process.exitCode);
      }
    })
    .catch((error) => {
      console.error(
        `\n${redactedText(readProp(error, "stack") ?? readProp(error, "message") ?? error)}`,
      );
      process.exitCode = 1;
    });
}
