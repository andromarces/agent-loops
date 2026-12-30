import { readableErrorText } from "./error-message.mjs";
import { execBounded, KILL_GRACE_MS } from "./exec.mjs";
import { logError, logInfo, logWarnFull } from "./log.mjs";
import { recordProcessEnd } from "./process-end-log.mjs";
import { redactAndClean } from "./redact.mjs";
import { beginEvidenceRead, canceledError, forceCancelSignal } from "./sigint.mjs";
import { diffSnapshots, snapshot } from "./snapshot.mjs";
import { tailText } from "./tail-text.mjs";
import { holdTestSlot, testSlotOptions } from "./test-slot.mjs";
import { NO_SYSTEM_SHELL, startUserCommand } from "./user-command.mjs";

// ADR 0017. The command is the operator's `--test-cmd`, run by the runtime in
// the run's work tree before each reviewer turn, outside every CLI sandbox.
export const DEFAULT_TEST_CMD_TIMEOUT_SECONDS = 600;

/** The `runChild` test-command input, or null when the run has no `--test-cmd`. */
export const testCmdInput = (command, timeoutSeconds) =>
  command === null
    ? null
    : { command, timeoutSeconds: timeoutSeconds ?? DEFAULT_TEST_CMD_TIMEOUT_SECONDS };
// Bytes kept while the command runs: twice the tail the reviewer sees, so a
// secret cut at the left edge of the window never reaches the final tail.
const CAPTURE_WINDOW_BYTES = 16 * 1024;
export const TAIL_CHARS = 8 * 1024;

/**
 * Returns a test-run result for reporting. A passing run omits `tail`, and every other run keeps
 * its full tail.
 */
export function testRunForModel(testRun) {
  if (testRun?.status !== "pass") return testRun;
  const { tail: _tail, ...rest } = testRun;
  return rest;
}

// Results with a file mode that is not equal before the command, after it, and at the review. The
// reviewed digest and the changed paths hold no mode of a dirty file.
const modeChanged = new WeakSet();

const sameModes = (before, after) => {
  const modes = new Map(before.workTree.map(({ path, mode }) => [path, mode]));
  return after.workTree.every(({ path, mode }) => !modes.has(path) || modes.get(path) === mode);
};

/**
 * True for a passing run on the state the reviewer turn starts on. The command changed no work
 * tree file or file mode, and `reportLateChangedPaths` found no later change.
 */
export function testRunCoversState(testRun) {
  return (
    testRun?.status === "pass" &&
    !modeChanged.has(testRun) &&
    testRun.workTreeChanged === false &&
    testRun.lateChangedPaths?.length === 0
  );
}

// The clause of a canceled or timed-out summary that states what the kill reaches.
const KILL_CLAUSE =
  "the runtime killed the command's own process group on POSIX or its process tree on Windows, and an orphan that left it can survive";
const MAX_CHANGED_PATHS = 20;
// The bound and the redaction that every reported path list gets, as the output text gets them.
const boundedPaths = (paths) => paths.slice(0, MAX_CHANGED_PATHS).map(redactAndClean);

// The snapshots around each command, kept off the result so they never reach an output.
const snapshots = new WeakMap();
// Results of a command that never ran, which have no late change to report.
const notRun = new WeakSet();

/**
 * Reports the paths that differ between the after-command snapshot and the reviewer baseline as
 * `testRun.lateChangedPaths`, at most 20 and redacted like `changedPaths`. It names a write by a
 * process that the command left behind, made between the two snapshots, which the baseline
 * absorbs. `lateChangedCount` names the total before the cap, or null when the path list is null.
 * The field is `null` when a second cancel ended the after-command snapshot. A turn that takes no
 * baseline never calls this, for example a cancel before it. A command that never ran reports none,
 * so the field is absent, and the report is advisory and never fails the turn.
 */
export function reportLateChangedPaths(testRun, baseline) {
  if (notRun.has(testRun)) return;
  const { before, final } = snapshots.get(testRun) ?? {};
  if (!final) {
    testRun.lateChangedPaths = null;
    testRun.lateChangedCount = null;
    return;
  }
  if (!sameModes(before, final) || !sameModes(final, baseline)) modeChanged.add(testRun);
  const changed = diffSnapshots(final, baseline);
  testRun.lateChangedPaths = boundedPaths(changed);
  testRun.lateChangedCount = changed.length;
}
// The advisory result of a command that never ran: every output field is empty. A run that ran
// overrides the output fields.
function baseTestRun(command, status, durationMs, summary) {
  return {
    command: redactAndClean(command),
    status,
    exitCode: null,
    timedOut: false,
    durationMs,
    summary,
    outputBytes: 0,
    truncated: false,
    tail: "",
    workTreeChanged: false,
    changedPaths: [],
    changedCount: 0,
    advisory: true,
  };
}

// The advisory result of a command that the runtime did not start (ADR 0040).
function notRunResult(command, status, summary, durationMs) {
  const testRun = baseTestRun(command, status, durationMs, summary);
  notRun.add(testRun);
  return testRun;
}

/**
 * Holds a machine-wide test slot for one run of the command (ADR 0040). The wait has its own
 * bound, `AGENT_LOOP_TEST_SLOT_WAIT` or 1800 s, before `timeoutSeconds` starts. Returns the slot,
 * or a result for a command that did not run: `slot-timeout` at the wait bound, whose summary holds
 * the `describeSlotMiss` text (ADR 0347), and `error` when
 * the slot cannot be acquired, so the command never runs unthrottled. A cancel during the wait
 * throws a cancel error that carries a `canceled` result, with no slot held.
 */
async function holdSlotFor(command, signal) {
  const startedAt = Date.now();
  let options;
  let slot;
  let miss;
  try {
    options = testSlotOptions();
    slot = await holdTestSlot({
      ...options,
      command,
      signal: signal ?? new AbortController().signal,
      onMiss: (text) => (miss = text),
    });
  } catch (err) {
    const reason = redactAndClean(readableErrorText(err));
    logError(`test slot acquisition failed; the user command did not run: ${reason}`);
    return {
      testRun: notRunResult(
        command,
        "error",
        `the command did not run, because the test slot could not be acquired: ${reason}`,
        Date.now() - startedAt,
      ),
    };
  }
  if (slot !== null) {
    return { slot };
  }
  const durationMs = Date.now() - startedAt;
  if (signal?.aborted) {
    throw canceledError("test command canceled", {
      testRun: notRunResult(
        command,
        "canceled",
        "canceled while the command waited for a test slot; the command did not run",
        durationMs,
      ),
    });
  }
  // In full: the holder command is bounded, and a cut would drop the end of the line.
  logWarnFull(
    `no test slot won within ${options.waitSeconds}s; ${miss}; the user command did not run`,
  );
  return {
    testRun: notRunResult(
      command,
      "slot-timeout",
      `the command did not run, because no test slot was free within ${options.waitSeconds} seconds (${miss}); this is neither a pass nor a failure`,
      durationMs,
    ),
  };
}

/**
 * Runs `command` inside a machine-wide test slot (ADR 0040): a command that cannot win a slot
 * does not run, and its result is `slot-timeout` or `error` (see `holdSlotFor`). With the slot held,
 * runs `command` through the platform shell (`/bin/sh -c` on POSIX, `cmd.exe`
 * on Windows) in `cwd`, so the command is written in the syntax of the shell
 * that runs it and the runtime adds no quoting. The command and its child
 * processes are killed when the bound expires, which reports `timed-out` with
 * `exitCode: null`, whatever code the killed command exited with. An unkilled
 * command settles 10 s after the bound or cancel, or when a later Windows turn end step ends
 * (ADR 0423).
 *
 * The kill reaches the process group of the command on POSIX. On Windows it reaches the command
 * tree, and the turn end step tries to end linked Git Bash commands (ADR 0367). An orphan outside
 * that group or unlinked on Windows can survive (ADR 0017).
 *
 * Output is read as a rolling window, so a noisy command cannot exhaust memory.
 * The work tree is compared before and after the command; the caller takes its
 * reviewer snapshot after this returns, so the changes are reported here and are
 * not a mutation by the reviewer. A snapshot failure throws. A cancel kills the
 * tree, takes the same after snapshot, and throws an error with `isCanceled` and the
 * result, `status: "canceled"`, as `testRun`, so a write made before the cancel is
 * reported. Every other failure of the command is a result.
 * `forceSignal` (default: the second-SIGINT signal of `signal`) ends the after-command snapshot. The
 * result then keeps its status, and `workTreeChanged` and
 * `changedCount` are `null`, which means not captured.
 *
 * @param {{ command: string, timeoutSeconds?: number, cwd: string, signal?: AbortSignal,
 *   forceSignal?: AbortSignal, onStart?: () => void, commandLabel?: string }} options
 * @returns {Promise<object>} the advisory result: `status` is `pass`, `fail`, `timed-out`, `slot-timeout`, `error`, or `canceled` (thrown)
 */
export async function runTestCmd({
  command,
  timeoutSeconds = DEFAULT_TEST_CMD_TIMEOUT_SECONDS,
  cwd,
  signal,
  forceSignal = forceCancelSignal(signal),
  // Injectable so a test can shorten the settle bound; production keeps 10 s.
  killGraceMs = KILL_GRACE_MS,
  // Overrides the child environment of the command and of its snapshots.
  env,
  // The platform that the kill-request record reads. A test overrides it, so no other platform
  // branch, slot read, or process identity read sees the change; production keeps process.platform.
  platform = process.platform,
  // Runs once, after the command process starts and the bound and the cancel are armed. It does not
  // run for a command that never started, also when the run throws. Its exception is only logged.
  onStart,
  // Starts each settle and Windows end warning of this command. None holds the command line.
  commandLabel = "test command",
}) {
  const { slot, testRun: notStarted } = await holdSlotFor(command, signal);
  if (notStarted) {
    return notStarted;
  }
  try {
    return await runInSlot({
      command,
      timeoutSeconds,
      cwd,
      signal,
      forceSignal,
      slotEnv: slot.env,
      env,
      killGraceMs,
      platform,
      onStart,
      commandLabel,
    });
  } finally {
    // A failed release never replaces the result or the cancel of the command. The slot then stays
    // held until this process exits, when the stale-owner rules reclaim it.
    await slot.release().catch((err) => {
      logError(`test slot release failed: ${redactAndClean(readableErrorText(err))}`);
    });
  }
}

async function runInSlot({
  command,
  timeoutSeconds,
  cwd,
  signal,
  forceSignal,
  slotEnv,
  env,
  killGraceMs,
  platform,
  onStart,
  commandLabel,
}) {
  const before = await snapshot(cwd, { signal, env });
  const startedAt = Date.now();
  logInfo(`user command starting (bound ${timeoutSeconds}s)`);

  let subprocess;
  try {
    subprocess = startUserCommand(() =>
      execBounded(command, [], {
        cwd,
        env: env === undefined ? slotEnv : { ...slotEnv, ...env },
        shell: true,
        stdin: "ignore",
        all: true,
        buffer: false,
        // The runtime sends the immediate SIGKILL to the group at the bound or on the cancel.
        // `killBound` arms the settle bound of `execBounded` from the same timeout and cancel. An
        // unkilled command settles 10 s later, or at a later step end (ADR 0423).
        killBound: { timeoutMs: timeoutSeconds * 1000, signal },
        killGraceMs,
        // On Windows, that SIGKILL follows the turn end step (ADR 0367).
        windowsEndLabel: commandLabel,
        platform,
      }),
    );
  } catch (err) {
    if (err.code !== NO_SYSTEM_SHELL) throw err;
    logError(`user command did not start: ${err.message}`);
    return notRunResult(
      command,
      "error",
      `the command did not run: ${err.message}`,
      Date.now() - startedAt,
    );
  }
  // The runtime owns the bound and the cancel, and kills what it owns and nothing else. execa
  // starts the command as the leader of a process group of its own on POSIX, so SIGKILL to that
  // group reaches the command and the descendants and orphans that stayed in the group. On Windows
  // execa runs `taskkill /T /F`, which walks the parent links of the command. The runtime never
  // signals a process by name, by environment, or by a host-wide scan.
  //
  // On Windows, the turn end step can run before that kill, to end linked Git Bash commands whose
  // parent exited (ADR 0367). Approved limit (maintainer, 2026-10-04, ADR 0017): an orphan that
  // left the group, for example through `setsid`, survives on POSIX. An orphan that the step cannot
  // link can survive on Windows. Neither Node nor execa exposes a Windows job object.
  let timedOut = false;
  let canceled = false;
  // The request is recorded before the kill, so a later failed read can correlate the pid. The
  // result states the request, not the outcome, because execa owns the kill on Windows. Only the
  // Windows kill runs taskkill: on POSIX the group signal needs no record.
  const requestKill = () => {
    if (platform === "win32" && Number.isInteger(subprocess.pid)) {
      recordProcessEnd({ pid: subprocess.pid, status: "requested" });
    }
    subprocess.killAfterStep("SIGKILL");
  };
  const timer = setTimeout(() => {
    timedOut = true;
    requestKill();
  }, timeoutSeconds * 1000);
  const onAbort = () => {
    canceled = true;
    requestKill();
  };
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
  }
  let window = Buffer.alloc(0);
  let total = 0;
  subprocess.all.on("data", (chunk) => {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    window = Buffer.concat([window, bytes]);
    if (window.length > CAPTURE_WINDOW_BYTES * 2) {
      window = window.subarray(window.length - CAPTURE_WINDOW_BYTES);
    }
  });
  // A failed spawn has no pid. The call comes last, so the bound and the handlers are armed.
  if (Number.isInteger(subprocess.pid)) {
    try {
      onStart?.();
    } catch (err) {
      logError(`user command start observer failed: ${redactAndClean(readableErrorText(err))}`);
    }
  }
  let result;
  try {
    result = await subprocess;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  const durationMs = Date.now() - startedAt;

  // The cancel is already set when it ended the command, and the changed paths are its evidence,
  // so this read ignores it. Only `forceSignal`, the second cancel, ends it. The change is then
  // unknown (`null`), never "none".
  let changed = null;
  let finalSnapshot = null;
  const endEvidenceRead = beginEvidenceRead(forceSignal);
  try {
    finalSnapshot = await snapshot(cwd, { signal: forceSignal, env });
    changed = diffSnapshots(before, finalSnapshot);
  } catch (err) {
    if (!err?.isCanceled) {
      throw err;
    }
  } finally {
    endEvidenceRead();
  }

  let from = Math.max(0, window.length - CAPTURE_WINDOW_BYTES);
  // The byte cut can land in a UTF-8 character, which has at most three continuation bytes.
  for (const end = from + 3; total > CAPTURE_WINDOW_BYTES && from < end; from += 1) {
    if ((window[from] & 0xc0) !== 0x80) break;
  }
  const text = redactAndClean(window.subarray(from).toString("utf8"));
  const truncated = total > CAPTURE_WINDOW_BYTES || text.length > TAIL_CHARS;
  const tail = tailText(text, TAIL_CHARS);

  const exitCode =
    !timedOut && !canceled && typeof result.exitCode === "number" ? result.exitCode : null;
  let status;
  let summary;
  if (canceled) {
    status = "canceled";
    summary = `canceled before the command finished; ${KILL_CLAUSE}`;
  } else if (timedOut) {
    status = "timed-out";
    summary = `timed out after ${timeoutSeconds} seconds; ${KILL_CLAUSE}; this is neither a pass nor a failure`;
  } else if (exitCode === null) {
    status = "error";
    summary = `did not run to an exit code${result.signal ? ` (signal ${result.signal})` : ""}`;
  } else {
    status = exitCode === 0 ? "pass" : "fail";
    summary = `exit ${exitCode}`;
  }
  // Only the change evidence is lost. The status above stays.
  if (changed === null) {
    summary += "; the work tree change was not captured, because a second cancel ended the read";
  }
  logInfo(`user command result after ${durationMs}ms: ${status}`);

  const testRun = {
    ...baseTestRun(command, status, durationMs, summary),
    exitCode,
    timedOut,
    outputBytes: total,
    truncated,
    tail,
    workTreeChanged: changed === null ? null : changed.length > 0,
    changedPaths: boundedPaths(changed ?? []),
    changedCount: changed?.length ?? null,
  };
  if (finalSnapshot) {
    snapshots.set(testRun, { before, final: finalSnapshot });
  }
  if (canceled) {
    throw canceledError("test command canceled", { testRun });
  }
  return testRun;
}
