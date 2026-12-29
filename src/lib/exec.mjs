import { Socket } from "node:net";
import { execa } from "execa";
import { endDescendantTrees, killTreeOnExit, recordDescendants } from "./exec-tree.mjs";
import { errorLine, readProp } from "./error-message.mjs";
import { logDebug, logInfo, logWarn } from "./log.mjs";
import { rootPins } from "./root-pins.mjs";
import { cwdHash } from "./runstate.mjs";
import { forceCancelSignal } from "./sigint.mjs";
import { endWindowsTurn, TURN_END_DEADLINE_MS } from "./windows-turn-end.mjs";

/**
 * Environment variable that marks a process spawned for a worker or reviewer turn. Its value is
 * a comma-separated list of run keys, the names of state directories: the keys of every enclosing
 * run, outermost first, then the key of the run that dispatched the turn. `role extend`, `set-model`, `finish`,
 * and `abort` refuse a caller whose list holds the key they use to find the run state, so a
 * descendant of a run never ends or extends it, while a parent that inherited the marker of
 * another run is not refused. Every descendant of the spawned process inherits it. An empty value
 * counts as unset.
 */
export const SPAWNED_RUN_ENV = "AGENT_LOOP_SPAWNED_RUN";

/** Appends `key` to the marker list that this process inherited, once. */
function markerFor(key) {
  const keys = (process.env[SPAWNED_RUN_ENV] ?? "").split(",").filter(Boolean);
  return (keys.includes(key) ? keys : [...keys, key]).join(",");
}

/** True when the inherited marker list holds `key`. */
export function isSpawnedByRun(key) {
  return (process.env[SPAWNED_RUN_ENV] ?? "").split(",").includes(key);
}

/** The `SPAWNED_RUN_ENV` value that a child spawned in `cwd` receives. */
export function spawnedRunMarker(cwd = process.cwd()) {
  return markerFor(cwdHash(cwd));
}

// `exec` adds no marker for the orchestrator or any other spawn. A process keeps a marker it
// inherited.
const MARKED_ROLES = new Set(["worker", "reviewer"]);

// npm reads these settings from an environment name of any case, with `_` or `-` before the key.
const NPM_LOG_NAME = /^npm_config_logs[_-](dir|max)$/i;
const settingOf = (name) => NPM_LOG_NAME.exec(name)?.[1].toLowerCase();

/**
 * Returns `env`, the complete child environment, with the npm log settings resolved to one spelling
 * each, so npm writes no debug log in a child turn that the cleanup rule cannot clear.
 * npm writes them to its cache, outside the work tree and the turn temporary directory.
 * `callerEnv` is the `env` option of the spawn. For each of `logs_dir` and `logs_max`, the value
 * is the last non-empty one in the process environment and then in `callerEnv`, in any spelling,
 * so a caller wins. Every spelling is removed and the value is set once, as `npm_config_<key>`. An
 * empty value counts as unset, as for the roots, and no empty alias is left to mask a user value
 * (names that differ in case are one name on Windows). With neither setting held, `logs_max` is
 * `0`, which writes no log for the run. A held `logs_dir` keeps the default out, so the chosen
 * directory still receives its logs. The caller must spawn without `extendEnv`, because a name
 * that is missing from `env` would return from the process environment.
 */
function withNpmLogSettings(env, callerEnv = {}) {
  const held = {};
  for (const source of [process.env, callerEnv]) {
    for (const [name, value] of Object.entries(source)) {
      const key = settingOf(name);
      if (key && value) held[key] = value;
    }
  }
  const out = Object.fromEntries(Object.entries(env).filter(([name]) => !settingOf(name)));
  if (!held.dir && !held.max) held.max = "0";
  for (const [key, value] of Object.entries(held)) out[`npm_config_logs_${key}`] = value;
  return out;
}

// pnpm reads this setting from an environment name of any case.
const PNPM_DEPS_CHECK_NAME = /^pnpm_config_verify_deps_before_run$/i;

/**
 * Returns `env`, the complete child environment, with `pnpm_config_verify_deps_before_run` set to
 * `warn` in one spelling. That stops pnpm from installing from its dependency check before
 * `pnpm run` or `pnpm exec`. The default `install` can write to the
 * `node_modules` of the work tree and to the shared pnpm store, outside the reach of the mutation
 * check. The environment overrides a `verifyDepsBeforeRun` workspace setting. An inherited value
 * of any case is dropped, and `warn` wins over a user value.
 */
function withPnpmDepsCheckWarn(env) {
  const out = Object.fromEntries(
    Object.entries(env).filter(([name]) => !PNPM_DEPS_CHECK_NAME.test(name)),
  );
  out.pnpm_config_verify_deps_before_run = "warn";
  return out;
}

// Idle bound on the pipes of an exited child: no byte read for this long, and no read held back by
// a slow consumer. A descendant that inherited a pipe and outlived the child keeps the pipe open.
// The exit event of the child is then the last event that execa sees.
const STDIO_DRAIN_GRACE_MS = 3000;
// Bound on the wait for a child to exit after the timeout or the cancel killed it. It exceeds the
// force-kill delays of `exec` (5 s) and `execBounded` (1 s). A child that no kill ends, for example
// one stuck in a kernel I/O request, never emits `exit`. A late turn end step can defer the settle
// of a call with an execa force kill (ADR 0423).
export const KILL_GRACE_MS = 10_000;

// The time that a child has to exit, after the force kill that follows a turn end step, before a
// deferred settle (ADR 0423).
const FORCE_KILL_MARGIN_MS = 1000;

// The default force-kill delay of a `windowsTurnEnd` child after its abort.
const WINDOWS_FORCE_KILL_MS = 2000;

// The longest wait for a turn end step. The deadline timer of the step, `TURN_END_DEADLINE_MS`, is
// due first, so this wait ends only a step that does not settle.
const STEP_BACKSTOP_MS = TURN_END_DEADLINE_MS + 5000;

// Execa takes an absent value and `true` as its 5 s default. With `false`, it sends no force kill.
const forceKillMsOf = (delay = true) => (delay === true ? 5000 : delay);

// The longest delay that a Node timer accepts. A turnEnd child validates its timeout the same way,
// because execa does not see that value on its own timeout option.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

function validateTurnEndTimeout(delay) {
  if (!Number.isInteger(delay) || delay < 0 || delay > MAX_TIMEOUT_MS) {
    const type = delay === null ? "null" : typeof delay;
    throw new TypeError(
      `Expected the \`timeout\` option to be a non-negative integer up to ${MAX_TIMEOUT_MS}, got \`${delay}\` (${type})`,
    );
  }
}

// The same check and message that execa applies to the cancelSignal option on the origin path.
function validateTurnEndSignal(signal) {
  if (Object.prototype.toString.call(signal) !== "[object AbortSignal]") {
    throw new TypeError(`The \`cancelSignal\` option must be an AbortSignal: ${String(signal)}.`);
  }
}

// The idle pipe bound. Absent keeps the default. Any other value must be a finite number of 0 or more.
function drainGraceOf(value) {
  if (value === undefined) return STDIO_DRAIN_GRACE_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`drainGraceMs must be a finite number of 0 or more, got ${String(value)}.`);
  }
  return value;
}

/**
 * Waits for `subprocess` like `await subprocess`, with two bounds that never change a run that ends
 * on its own.
 * - `drainGraceMs` bounds an idle pipe that another process holds open after the child exits.
 *   The call then signals the process group it owns (POSIX) and ends that pipe.
 * - `KILL_GRACE_MS` bounds a child that no exit follows after `timeoutMs` or `signal`. The call
 *   settles as timed out or canceled with empty output, and the parent ends its pipe ends.
 *   A child that exited keeps its output. When a pipe is still open at that time, and no open pipe
 *   is paused or holds unread bytes, the open pipes end as above, and the result is marked timed
 *   out or canceled. Otherwise the check repeats after another `KILL_GRACE_MS`. A pipe behind an
 *   execa transform is not checked.
 * A descendant that left the process group survives both bounds, and so does a Windows descendant
 * of an exited child (ADR 0017).
 *
 * With a Windows turn end step and an execa force kill, a live child can settle after its give-up.
 * A later settle comes at the child exit, or `forceKillMs` plus `FORCE_KILL_MARGIN_MS` after the
 * present kill. `forceKillMs` is `false` for a call that waits for no force kill. The give-up fixes
 * the returned flags and ends the checks. A later settle adds `canceledAtStep`, the signal state at
 * the later of the step end and the give-up (ADR 0423).
 */
function settleWithin(
  subprocess,
  {
    timeoutMs = 0,
    signal = null,
    label,
    killGraceMs = KILL_GRACE_MS,
    drainGraceMs = STDIO_DRAIN_GRACE_MS,
    turnEnd = null,
    forceKillMs,
  },
) {
  const child = subprocess.nodeChildProcess ?? subprocess;
  const timers = new Set();
  const { promise: gaveUp, resolve: stopWaiting } = Promise.withResolvers();
  const after = (ms, action) => timers.add(setTimeout(action, ms));
  // The OS pipes of the child. With a transform, the stream is the output of the transform. Execa
  // ends that stream with its input, so the bound leaves it alone.
  const pipes = [child.stdout, child.stderr].filter((stream) => stream instanceof Socket);
  let exited = false;
  let drainTimer;
  const armDrain = () => {
    clearTimeout(drainTimer);
    drainTimer = setTimeout(onDrainIdle, drainGraceMs);
  };
  // The give-up flag of an exited child whose pipe this call ended.
  let cutFlag;
  // Each later read restarts the idle bound, as the child exit does.
  const onRead = () => exited && armDrain();
  // Output already read stays in the result, and a downstream transform or reader still gets every byte.
  const endPipes = () => {
    for (const stream of pipes) stream.push(null);
  };
  // A pipe that ended is not held.
  const heldPipes = () => pipes.filter((stream) => !stream.readableEnded && !stream.destroyed);
  // A paused pipe, or one with unread bytes, waits for the consumer of this process.
  const awaitsConsumer = (held) =>
    held.some((stream) => stream.isPaused() || stream.readableLength > 0);
  // Reaches the process group on POSIX. Nothing reaches a descendant of an exited child on Windows.
  const cutRead = () => {
    subprocess.kill?.("SIGKILL");
    // The descendant no longer holds the call.
    endPipes();
  };
  // The result of a give-up of a live child.
  let held;
  let settled = false;
  const settle = () => stopWaiting(held);
  const forceKillLeft = () =>
    turnEnd.killedAt + forceKillMs + FORCE_KILL_MARGIN_MS - performance.now();
  // Removes each timer and listener that `settleWithin` arms.
  const disarm = () => {
    timers.forEach(clearTimeout);
    clearTimeout(drainTimer);
    for (const stream of pipes) stream.off("data", onRead);
    child.off?.("exit", onExit);
    child.off?.("exit", settle);
    signal?.removeEventListener("abort", onAbort);
  };
  const giveUp = (reason) => {
    if (exited) return giveUpExited(reason);
    logWarn(`${label}: the child did not exit ${killGraceMs}ms after ${reason}; not waiting`);
    endPipes();
    for (const stream of pipes) stream.destroy();
    child.unref?.();
    disarm();
    held = {
      exitCode: undefined,
      timedOut: reason === "the timeout",
      isCanceled: reason === "the cancel",
      isTerminated: false,
      isMaxBuffer: false,
      stdout: "",
      stderr: "",
    };
    // The settle waits only for a force kill that follows a turn end step (ADR 0423).
    if (!turnEnd?.step || forceKillMs === false || forceKillLeft() <= 0) return settle();
    // The exit ends the wait, also while another process holds a pipe that stays open.
    child.once?.("exit", settle);
    turnEnd.step.then(() => {
      held.canceledAtStep = signal?.aborted === true;
      if (!settled) after(forceKillLeft(), settle);
    });
  };
  // The output of an exited child stays. The read is cut only when no open pipe waits for this
  // process.
  function giveUpExited(reason) {
    const held = heldPipes();
    if (held.length === 0 || awaitsConsumer(held)) {
      after(killGraceMs, () => giveUpExited(reason));
      return;
    }
    logWarn(
      `${label}: the child exited, and a process keeps the output open after ${reason}; ending the read`,
    );
    cutFlag = reason === "the timeout" ? "timedOut" : "isCanceled";
    cutRead();
  }
  // A consumer of this process ends on its own. Any other idle pipe is held by another process.
  function onDrainIdle() {
    const held = heldPipes();
    if (held.length === 0) return;
    if (awaitsConsumer(held)) return armDrain();
    logWarn(
      `${label}: a process holds the output open ${drainGraceMs}ms after the child exit; ending the process group and the read`,
    );
    cutRead();
  }
  const onExit = () => {
    exited = true;
    armDrain();
  };
  const onAbort = () => after(killGraceMs, () => giveUp("the cancel"));

  for (const stream of pipes) stream.on("data", onRead);
  if (child.exitCode != null || child.signalCode != null) onExit();
  else child.once?.("exit", onExit);
  if (timeoutMs > 0) after(timeoutMs + killGraceMs, () => giveUp("the timeout"));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  // Read now: `execBounded` replaces `then` on the subprocess with this result.
  // A spawn double in a test can return a plain result, which `await` passes through.
  const finished =
    typeof subprocess.then === "function"
      ? new Promise((resolve, reject) => subprocess.then(resolve, reject))
      : Promise.resolve(subprocess);
  // Neither Node nor execa can reach a descendant that survives both bounds (ADR 0017).
  // Execa reports no flag for a bound that it does not hold, such as `killBound`. A child that ends
  // after a give-up does not replace the result of that give-up.
  const marked = finished.then(
    (result) => {
      if (held) return held;
      if (cutFlag && !result.timedOut && !result.isCanceled) result[cutFlag] = true;
      return result;
    },
    (error) => {
      if (held) return held;
      throw error;
    },
  );
  return Promise.race([marked, gaveUp]).finally(() => {
    settled = true;
    disarm();
  });
}

/**
 * The Windows end of one child at its first trigger (ADR 0352, ADR 0367). `end` runs the turn end
 * step and then `kill`, or runs `kill` at once for an exited child or an aborted forced signal. A
 * call of `end` after the step started does nothing. An abort of `forceSignal` ends a running step.
 * `trigger` names the trigger that classifies the result of `exec`. A failed step does not reject
 * `step`, and `killedAt` is the `performance.now()` time of the kill that followed it, `Infinity`
 * before that kill (ADR 0423).
 */
function windowsEnd(subprocess, { cwd, label, signal, forceSignal }) {
  const child = subprocess.nodeChildProcess ?? subprocess;
  const isLive = () => child.exitCode === null && child.signalCode === null;
  const state = { trigger: null, step: undefined, killedAt: Infinity };
  state.end = (trigger, kill) => {
    if (state.step) return;
    // A timeout stands whatever the child state, as on POSIX. A cancel of an exited child leaves
    // the classification of `exec` to execa. An exited child gets no step.
    if (trigger === "timeout" || isLive()) state.trigger ??= trigger;
    // A forced exit is under way, and it does not wait for a step.
    if (!isLive() || forceCancelSignal(signal)?.aborted) {
      kill();
      return;
    }
    const { promise: overdue, resolve: giveUpStep } = Promise.withResolvers();
    const backstop = setTimeout(() => {
      logWarn(`${label}: the turn end step did not settle in ${STEP_BACKSTOP_MS}ms`);
      giveUpStep();
    }, STEP_BACKSTOP_MS);
    // The async wrapper turns a throw of the step into a rejection.
    const step = (async () =>
      endWindowsTurn({ rootPid: subprocess.pid, cwd, label, isLive, forceSignal }))();
    state.step = Promise.race([step, overdue])
      .catch((error) => logWarn(`${label}: the turn end step failed: ${errorLine(error)}`))
      .finally(() => {
        clearTimeout(backstop);
        state.killedAt = performance.now();
        kill();
      });
  };
  return state;
}

export class ExecError extends Error {
  constructor(
    message,
    {
      command,
      exitCode,
      stdout,
      stderr,
      timedOut,
      isCanceled,
      isTerminated,
      isMaxBuffer,
      signal,
      timeoutStartedAt,
      timeoutEndedAt,
      streamEnded,
    } = {},
  ) {
    super(message);
    this.name = "ExecError";
    this.streamEnded = Boolean(streamEnded);
    this.command = command;
    this.exitCode = exitCode;
    this.stdout = stdout ?? "";
    this.stderr = stderr ?? "";
    this.timedOut = Boolean(timedOut);
    this.isCanceled = Boolean(isCanceled);
    this.isTerminated = Boolean(isTerminated);
    this.isMaxBuffer = Boolean(isMaxBuffer);
    // The signal name or description, for a caller that reports the termination cause. It travels as
    // a field, not in the message, so every adapter keeps the message `exec` builds.
    this.signal = signal ?? null;
    // The timer window of a timeout. The start is stamped at child launch, within milliseconds of
    // the timer start, and the end is the deadline it fires at. A caller can report the asleep part.
    this.timeoutStartedAt = timeoutStartedAt ?? null;
    this.timeoutEndedAt = timeoutEndedAt ?? null;
  }
}

/**
 * Names why a child ended abnormally, in the wording of the `exec` error message: a timeout, a
 * cancel, a buffer overflow, a signal, or a spawn failure. Returns an empty string for an ordinary
 * non-zero exit, which `exec` words with the exit code. `failure` takes the `ExecError` fields
 * `timedOut`, `isCanceled`, `isMaxBuffer`, `isTerminated`, `exitCode`, and `signal`, and may be any
 * value. `timeout` is the bound in seconds; a non-number gives the wording without it.
 */
export function execFailureCause(command, failure, timeout) {
  // Each read is guarded, so a hostile getter on an error never replaces the original failure.
  const read = (key) => readProp(failure, key);
  if (read("timedOut")) {
    return typeof timeout === "number"
      ? `${command} timed out after ${timeout} seconds.`
      : `${command} timed out.`;
  }
  if (read("isCanceled")) return `${command} was canceled.`;
  if (read("isMaxBuffer")) return `${command} output exceeded the buffer limit and was cut.`;
  if (read("isTerminated")) {
    // POSIX-only: execa cannot detect signal termination on Windows.
    return `${command} was killed by ${read("signal") ?? "a signal"}.`;
  }
  if (read("streamEnded")) return `${command} was ended by its stdout handler.`;
  // POSIX-only: execa leaves exitCode undefined when the subprocess
  // could not be spawned (Windows reports exit code 1 instead).
  if (read("exitCode") == null) return `${command} failed to start.`;
  return "";
}

/**
 * Runs `command` and returns `{ stdout, stderr, durationMs }` after an exit with code 0.
 * Throws `ExecError` for a non-zero exit, a timeout, a cancel, a signal kill, a spawn failure, or
 * output past `maxBuffer`.
 * The option comments below state the contracts of `role`, `onSpawn`, `treeEnd`, `turnEnd`,
 * `onTurnEndSurvivors`, and `drainGraceMs`.
 * With `windowsTurnEnd` on Windows, the first `timeout` or `signal` trigger of a live child runs
 * `endWindowsTurn`, which has a 7 s deadline, before the abort. The call settles after that step, or
 * after `STEP_BACKSTOP_MS` without it, and classifies the result from the trigger. An absent
 * `forceKillAfterDelay` is 2000 ms there. A forced
 * cancel, or a `signal` that is aborted at the start, skips the step (ADR 0352).
 * With `onStdoutData`, pass `turnEnd` on POSIX or `windowsTurnEnd` on Windows.
 */
export async function exec(command, args = [], options = {}) {
  const {
    cwd,
    input,
    timeout,
    signal,
    role,
    env,
    maxBuffer,
    onSpawn,
    treeEnd,
    turnEnd,
    windowsTurnEnd,
    onTurnEndSurvivors,
    forceKillAfterDelay,
    drainGraceMs,
    onStdoutData,
  } = options;
  // drainGraceMs overrides the idle pipe bound, while production keeps the 3000 ms default.
  const drainGrace = drainGraceOf(drainGraceMs);

  const label = role ? `${role}: ${command}` : command;
  const startedAt = Date.now();
  logInfo(`${label} started`);

  const execaOptions = {
    cwd,
    reject: false,
    input,
    stdin: input === undefined ? "ignore" : undefined,
    killDescendants: true,
  };

  // Characters of decoded text per output stream. Unset keeps the execa default.
  if (maxBuffer !== undefined) {
    execaOptions.maxBuffer = maxBuffer;
  }

  // execa merges env with process.env; the child still inherits the launcher environment. A marked
  // role passes the whole environment, because `withNpmLogSettings` must drop inherited spellings.
  // The child environment holds `env` over the process environment, the run marker
  // `SPAWNED_RUN_ENV`, the root pins from `rootPins`, and the npm log settings from
  // `withNpmLogSettings`.
  const marked = MARKED_ROLES.has(role);
  if (env || marked) {
    const childEnv = {
      ...(marked && rootPins()),
      ...env,
      ...(marked && { [SPAWNED_RUN_ENV]: spawnedRunMarker(cwd) }),
    };
    if (marked) {
      const markedEnv = withNpmLogSettings({ ...process.env, ...childEnv }, env);
      // A worker and a reviewer also get the pnpm deps check set to `warn`.
      execaOptions.env = withPnpmDepsCheckWarn(markedEnv);
      execaOptions.extendEnv = false;
    } else {
      // Any other role keeps the inherited environment, with `env` over it.
      execaOptions.env = childEnv;
    }
  }

  // The rounding removes a float error, as in `1.001 * 1000`, and keeps a part of a millisecond.
  const timeoutMs =
    typeof timeout === "number" && timeout > 0 ? Math.round(timeout * 1_000_000) / 1000 : 0;

  // The runtime owns the timeout and cancel trigger of a turnEnd child on POSIX. It records the
  // child's descendants while it is alive. It then aborts the controller that execa holds, so no
  // signal from that trigger reaches the child before the record (ADR 0239).
  // turnEnd installs no parent-signal walk, so the origin parent-signal behavior stays.
  // A windowsTurnEnd child is owned the same way on Windows: the turn end step runs before the
  // abort, and ends before the call settles (ADR 0352). A call that is canceled already takes the
  // path of a plain child, so that child does no work while a step reads.
  const ownsWindowsEnd =
    Boolean(windowsTurnEnd) && process.platform === "win32" && !signal?.aborted;
  const ownsTurnEnd = ownsWindowsEnd || (Boolean(turnEnd) && process.platform !== "win32");
  // The same values that execa validates on the origin path, rejected before the child starts.
  if (ownsTurnEnd && timeoutMs > 0) validateTurnEndTimeout(timeoutMs);
  if (ownsTurnEnd && signal) validateTurnEndSignal(signal);
  const streamEnds = typeof onStdoutData === "function";
  if (streamEnds && (process.platform === "win32" ? !windowsTurnEnd : !turnEnd)) {
    throw new TypeError(
      process.platform === "win32"
        ? "onStdoutData requires the windowsTurnEnd option on Windows."
        : "onStdoutData requires the turnEnd option on POSIX.",
    );
  }
  const turnEndController =
    ownsTurnEnd && (timeoutMs > 0 || signal || streamEnds) ? new AbortController() : null;
  if (timeoutMs > 0 && !turnEndController) {
    execaOptions.timeout = timeoutMs;
  }

  // Injectable so a test can shorten the delay. Production keeps execa's 5000 ms default, and a
  // Windows turn keeps 2 s (ADR 0352). Every given value, `null` included, reaches execa, which
  // validates it.
  const killDelay =
    forceKillAfterDelay === undefined && ownsWindowsEnd
      ? WINDOWS_FORCE_KILL_MS
      : forceKillAfterDelay;
  if (killDelay !== undefined) {
    execaOptions.forceKillAfterDelay = killDelay;
  }

  if (turnEndController) {
    execaOptions.cancelSignal = turnEndController.signal;
  } else if (signal) {
    execaOptions.cancelSignal = signal;
  }

  // The timeout window starts at child launch, within milliseconds of the timer start. A step
  // before this call, such as a session save, stays outside the window.
  const timeoutStartedAt = timeoutMs > 0 ? Date.now() : null;
  // treeEnd ends the child and its descendants at a parent SIGTERM or SIGINT (POSIX only, ADR 0071).
  const subprocess = killTreeOnExit(execa(command, args, execaOptions), { treeEnd });
  const { pid } = subprocess;
  // The timeout and the cancel record the child's descendants before the abort that execa sees.
  const recorded = turnEndController === null || ownsWindowsEnd ? null : { pids: null };
  const windows = ownsWindowsEnd ? windowsEnd(subprocess, { cwd, label, signal }) : null;
  let turnEndTrigger = null;
  let triggerTimer;
  let onCallerAbort;
  let onStdoutDataListener = null;
  let hasStreamError = false;
  let streamError;
  // The first trigger owns the outcome. Later triggers and stdout chunks change nothing.
  if (turnEndController !== null) {
    let recordAttempted = false;
    let triggered = false;
    // The first trigger makes the only read, before its signal. A failed read is not retried.
    const takeRecord = () => {
      if (recordAttempted) return;
      recordAttempted = true;
      recorded.pids = recordDescendants(pid);
      if (recorded.pids === null) {
        logWarn(`${label}: the process table read failed; descendants of pid ${pid} not recorded`);
      }
    };
    const endOnPosix = (trigger) => {
      turnEndTrigger ??= trigger;
      takeRecord();
      turnEndController.abort();
    };
    const endOnWindows = (trigger) => windows.end(trigger, () => turnEndController.abort());
    const end = ownsWindowsEnd ? endOnWindows : endOnPosix;
    const trigger = (name) => {
      if (triggered) return false;
      triggered = true;
      end(name);
      return true;
    };
    if (timeoutMs > 0) {
      triggerTimer = setTimeout(() => trigger("timeout"), timeoutMs);
    }
    if (signal) {
      onCallerAbort = () => trigger("cancel");
      if (signal.aborted) onCallerAbort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    if (streamEnds) {
      const stdout = subprocess.stdout ?? subprocess.nodeChildProcess?.stdout;
      if (stdout && typeof stdout.on === "function") {
        onStdoutDataListener = (chunk) => {
          if (triggered) return;
          let endTurn = false;
          try {
            endTurn = onStdoutData(chunk) === true;
          } catch (error) {
            if (trigger("stream")) {
              hasStreamError = true;
              streamError = error;
            }
            return;
          }
          if (endTurn) trigger("stream");
        };
        stdout.on("data", onStdoutDataListener);
      }
    }
  }
  // Settled at once, so a rejection before the child ends is never unhandled. Called once beside
  // the child, only when it has a pid, and awaited before `exec` returns or throws. A rejection
  // warns and never changes the outcome.
  const hook =
    Number.isInteger(pid) && onSpawn
      ? Promise.resolve()
          .then(() => onSpawn(pid))
          .catch((err) => logWarn(`${label}: the spawn hook failed: ${errorLine(err)}`))
      : undefined;
  const result = await settleWithin(subprocess, {
    timeoutMs,
    signal,
    label,
    drainGraceMs: drainGrace,
    turnEnd: windows,
    forceKillMs: forceKillMsOf(killDelay),
  });

  // The trigger is disarmed at the child's own end. A spawn hook that outlives the deadline never
  // turns an exited child into a timeout.
  if (triggerTimer !== undefined) clearTimeout(triggerTimer);
  if (onCallerAbort) signal?.removeEventListener("abort", onCallerAbort);
  if (onStdoutDataListener) {
    const stdout = subprocess.stdout ?? subprocess.nodeChildProcess?.stdout;
    stdout?.off?.("data", onStdoutDataListener);
  }
  // The call settles only after the step, so no caller runs beside a step that still ends processes.
  await windows?.step;
  if (windows) turnEndTrigger = windows.trigger;
  // The cleanup hands over each pid it did not end, with the stamp of its read, for the next turn.
  const survivors = [];
  if (turnEndTrigger !== null && recorded?.pids && recorded.pids.size > 0) {
    try {
      const ended = endDescendantTrees({
        roots: [...recorded.pids.keys()],
        expectedStarts: recorded.pids,
        onSurvivors: (kept) => survivors.push(...kept),
      });
      logDebug(
        `${label}: ended ${ended.length} descendant process(es) after the ${turnEndTrigger}`,
      );
    } catch (error) {
      // A failed cleanup never replaces the timeout or cancel result.
      logWarn(`${label}: the process-tree cleanup failed: ${errorLine(error)}`);
    }
  }
  if (survivors.length > 0) {
    try {
      onTurnEndSurvivors?.(survivors);
    } catch (error) {
      // A failed record never replaces the timeout or cancel result.
      logWarn(`${label}: the kept pid record failed: ${errorLine(error)}`);
    }
  }
  await hook;

  if (hasStreamError) throw streamError;

  const internalStop = turnEndTrigger === "stream";
  const timedOut = Boolean(result.timedOut) || turnEndTrigger === "timeout";
  // On Windows the step can end the child before execa sees the abort, so the trigger decides.
  const isCanceled =
    !internalStop &&
    turnEndTrigger !== "timeout" &&
    (Boolean(result.isCanceled) || (ownsWindowsEnd && turnEndTrigger === "cancel"));
  const isTerminated = !internalStop && Boolean(result.isTerminated);
  // execa can report an overflow with exit code 0 and a cut stream.
  const isMaxBuffer = Boolean(result.isMaxBuffer);

  if (
    result.exitCode !== 0 ||
    timedOut ||
    isCanceled ||
    isTerminated ||
    internalStop ||
    isMaxBuffer
  ) {
    const signal = result.signalDescription ?? result.signal;
    const cause = internalStop
      ? `${command} was ended by its stdout handler.`
      : execFailureCause(
          command,
          { timedOut, isCanceled, isMaxBuffer, isTerminated, exitCode: result.exitCode, signal },
          timeout,
        ) || `${command} exited with code ${result.exitCode}.`;

    // An overflow cuts a stream at an arbitrary character, so it can end inside a secret value
    // that exact-value redaction no longer matches. The error therefore keeps none of the output.
    const output = isMaxBuffer ? [] : [result.stderr?.trim(), result.stdout?.trim()];
    const message = [cause, ...output].filter(Boolean).join("\n\n");

    // The caller owns the failure level (it knows whether the runtime recovers); this
    // debug line terminates the invocation trace when the caller does not log one.
    logDebug(`${label} failed in ${Date.now() - startedAt}ms: ${cause}`);

    throw new ExecError(message, {
      command,
      exitCode: result.exitCode,
      stdout: isMaxBuffer ? "" : result.stdout,
      stderr: isMaxBuffer ? "" : result.stderr,
      timedOut,
      isCanceled,
      isTerminated,
      isMaxBuffer,
      signal,
      streamEnded: internalStop,
      ...(timedOut && timeoutStartedAt !== null
        ? { timeoutStartedAt, timeoutEndedAt: timeoutStartedAt + timeoutMs }
        : {}),
    });
  }

  const durationMs = Date.now() - startedAt;
  logInfo(`${label} finished in ${durationMs}ms (exit 0)`);

  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    durationMs,
  };
}

/**
 * Returns the execa result of `command`, with no rejection for exit, timeout, or cancel by default:
 * read `exitCode`, `timedOut`, `isCanceled`, and the output. `timeoutMs` and `signal` kill the
 * child, by `taskkill /T /F` on Windows, and by SIGTERM then SIGKILL on POSIX (1 s apart with
 * `timeoutMs`). `windowsEndLabel` names the settle warnings on every platform and runs the Windows
 * turn end step before that kill (ADR 0367).
 * Without `killBound`, the first trigger then names `timedOut` and `isCanceled` only if the step ran
 * or execa reports the abort. With `killBound`, `killAfterStep(killSignal)` on the returned subprocess sends the caller's
 * own kill after that step. `settleWithin` and the step log about the child, never its output, so a
 * caller that reads sensitive output controls what is logged of it.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, signal?: AbortSignal | null,
 *   killBound?: { timeoutMs?: number, signal?: AbortSignal | null } | null,
 *   windowsEndLabel?: string, platform?: NodeJS.Platform } &
 *   import("execa").Options} [options]
 */
export function execBounded(
  command,
  args,
  {
    cwd,
    timeoutMs = 0,
    signal = null,
    killBound = null,
    killGraceMs = KILL_GRACE_MS,
    drainGraceMs,
    windowsEndLabel,
    platform = process.platform,
    ...execaOptions
  } = {},
) {
  const drainGrace = drainGraceOf(drainGraceMs);
  // Other keys of the options pass to execa, such as `stripFinalNewline`.
  const options = { cwd, reject: false, cleanup: true, killDescendants: true, ...execaOptions };
  // `killBound` arms the give-up bound for a caller that sends its own kill. Its values reach
  // `settleWithin` and never execa, so they add no execa kill. The step of `windowsEndLabel` on
  // Windows also runs `taskkill` and ends held processes.
  const bound = {
    timeoutMs: killBound?.timeoutMs ?? timeoutMs,
    signal: killBound?.signal ?? signal,
  };
  // A call with an already aborted signal takes the path of a plain call, so no step delays the
  // kill of that child.
  const ownsWindowsEnd = Boolean(windowsEndLabel) && platform === "win32" && !bound.signal?.aborted;
  // Without `killBound`, execa holds the timeout and the cancel. This call then takes them over, and
  // execa gets a signal that is aborted after the step.
  const controller =
    ownsWindowsEnd && !killBound && (timeoutMs > 0 || signal) ? new AbortController() : null;
  if (controller && timeoutMs > 0) validateTurnEndTimeout(timeoutMs);
  if (controller && signal) validateTurnEndSignal(signal);
  if (timeoutMs > 0) {
    if (!controller) options.timeout = timeoutMs;
    options.forceKillAfterDelay = 1000;
  }
  if (controller) {
    options.cancelSignal = controller.signal;
  } else if (signal) {
    options.cancelSignal = signal;
  }
  const subprocess = killTreeOnExit(execa(command, args, options));
  if (typeof subprocess?.then !== "function") return subprocess;
  const windows = ownsWindowsEnd
    ? windowsEnd(subprocess, {
        cwd,
        label: windowsEndLabel,
        signal: bound.signal,
        forceSignal: forceCancelSignal(bound.signal),
      })
    : null;
  // The entry for the own kill of a `killBound` caller: the step, if any, and then `kill`. Forced
  // cleanup can call `kill`, so `kill` itself has no step.
  if (killBound) {
    subprocess.killAfterStep = (killSignal) => {
      const kill = () => subprocess.kill(killSignal);
      if (windows) windows.end(null, kill);
      else kill();
    };
  }
  // The bounds apply to `await` and to `.then`, while `kill`, `pid`, and the streams stay execa's.
  const settleLabel = windowsEndLabel ?? `${command} (bounded)`;
  let settled = settleWithin(subprocess, {
    ...bound,
    label: settleLabel,
    killGraceMs,
    drainGraceMs: drainGrace,
    turnEnd: windows,
    // A `killBound` caller sends its own kill, so the settle waits for no force kill.
    forceKillMs: controller ? forceKillMsOf(options.forceKillAfterDelay) : false,
  });
  if (windows) {
    let first;
    let timer;
    let onAbort;
    if (controller) {
      // Only the first trigger can name the result, whatever the child state. It disarms the other.
      const end = (trigger) => {
        first = trigger;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        windows.end(trigger, () => controller.abort());
      };
      if (timeoutMs > 0) timer = setTimeout(end, timeoutMs, "timeout");
      if (signal) {
        onAbort = () => end("cancel");
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    // The call settles only after the step ended or gave up.
    settled = settled
      .finally(async () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        await windows.step;
      })
      .then((result) => {
        // The step can end the shell before execa sees the abort, so the trigger names that result.
        // With no step, it does so only when execa reports the abort. Otherwise the shell ended
        // first, and the flags of execa and `settleWithin` stay.
        if (first && (windows.step || result.isCanceled)) {
          result.timedOut = first === "timeout";
          result.isCanceled = first === "cancel";
        }
        return result;
      });
  }
  for (const method of ["then", "catch", "finally"]) {
    subprocess[method] = (...callbacks) => settled[method](...callbacks);
  }
  // `await` and `Promise.resolve` take a native Promise as it is, and skip its own `then`, while its
  // `constructor` is `Promise`. `undefined` makes them call that `then`.
  subprocess.constructor = undefined;
  return subprocess;
}
