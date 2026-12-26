import { existsSync } from "node:fs";
import { readableErrorText, readProp } from "./error-message.mjs";
import { endCommandTrees, killLiveTrees } from "./exec-tree.mjs";
import { logWarn, logError } from "./log.mjs";

/** The one text of a SIGINT cancel, shared by the exit paths and the cancel error. */
export const SIGINT_MESSAGE = "Interrupted by SIGINT";

/**
 * The cancel error, as the rest of the role CLI reports it, so Ctrl+C exits 130. `message` names
 * another cancel, and `fields` adds its result to the error.
 */
export const canceledError = (message = SIGINT_MESSAGE, fields) =>
  Object.assign(new Error(message), { isCanceled: true }, fields);

const FORCE_EXIT_WAIT_MS = 2000;

// Milliseconds that a deferred exit waits for the run to write its result before it exits.
const DEFERRED_EXIT_WAIT_MS = 5000;

const forceSignals = new WeakMap();
const evidenceReads = new WeakMap();

/**
 * The signal that `cancelOnSigInt` aborts on the second SIGINT, for the controller signal `signal`.
 * A read that must still run after the first cancel, such as the changed-path evidence snapshot of
 * a canceled turn, ends on this signal instead. Returns undefined for a signal that no
 * `cancelOnSigInt` call owns.
 * @param {AbortSignal | undefined} signal
 * @returns {AbortSignal | undefined}
 */
export function forceCancelSignal(signal) {
  return signal ? forceSignals.get(signal) : undefined;
}

/**
 * Gives `signal` a forced cancel that no SIGINT listener of this module drives, for an owner of its
 * own listener. Returns the function that aborts `forceCancelSignal(signal)`.
 * @param {AbortSignal} signal
 * @returns {() => void}
 */
export function ownForceCancel(signal) {
  const force = new AbortController();
  forceSignals.set(signal, force.signal);
  return () => force.abort();
}

/**
 * Marks an evidence read as running, for the force-cancel signal `forceSignal`. A second SIGINT that
 * arrives while one runs ends the read and lets the run write its canceled result before the exit.
 * Returns the function that ends the mark. With no signal, it returns a no-op.
 * @param {AbortSignal | undefined} forceSignal
 * @returns {() => void}
 */
export function beginEvidenceRead(forceSignal) {
  if (!forceSignal) {
    return () => {};
  }
  evidenceReads.set(forceSignal, (evidenceReads.get(forceSignal) ?? 0) + 1);
  let ended = false;
  return () => {
    if (!ended) {
      ended = true;
      evidenceReads.set(forceSignal, evidenceReads.get(forceSignal) - 1);
    }
  };
}

const exit = () => process.exit(130);

/**
 * Aborts `controller` on the first SIGINT. On a second SIGINT it escalates, in this order:
 * force-kills the process tree of every live child (`killLiveTrees`), runs `onForceExit` (a
 * write of the transcript or envelope that the run holds), and exits with code 130. `onForceExit`
 * runs under a catch, so a failed write never keeps the process alive. When it returns a promise
 * (a write already in flight), the exit waits for it, for at most `FORCE_EXIT_WAIT_MS`.
 *
 * The second SIGINT aborts `forceCancelSignal(controller.signal)` first. If an evidence read runs
 * (`beginEvidenceRead`), the exit is deferred: the read ends as canceled, the run writes its result,
 * and the exit with code 130 follows when the returned remover runs, or after
 * `DEFERRED_EXIT_WAIT_MS` through the steps below. A third SIGINT runs the steps below at once.
 *
 * The listener uses `on`, not `once`: Node removes a `once` listener before it runs, so the execa
 * exit handler finds no SIGINT listener and re-raises the signal before the run sets exit 130 and
 * writes its transcript. ADR 0033 lists what the second SIGINT keeps and drops.
 *
 * With `consoleEvents` on Windows, two more events use the same path (ADR 0339). `SIGBREAK`
 * (Ctrl+Break) counts as a SIGINT. `SIGHUP` (console close) runs the forced steps at once, because
 * Windows ends the process a few seconds after it.
 * @param {AbortController} controller
 * @param {{ onForceExit?: () => void | Promise<void>, cancelFile?: string,
 *   consoleEvents?: boolean, platform?: NodeJS.Platform }} [options]
 * @returns {() => void} removes the listeners; every exit path of the caller must call it
 */
export function cancelOnSigInt(
  controller,
  {
    onForceExit,
    cancelFile = process.env.AGENT_LOOP_CANCEL_FILE,
    consoleEvents = false,
    platform = process.platform,
  } = {},
) {
  const force = new AbortController();
  forceSignals.set(controller.signal, force.signal);
  let deferredExit = null;
  const cancel = () => {
    // Before the abort: the abort kills the group of the child. A descendant that left that group
    // is found only while the child lives.
    endCommandTrees();
    controller.abort();
  };
  // The forced steps. `cause` names the event in the log.
  const forceExit = (cause) => {
    clearTimeout(deferredExit);
    logWarn(`${cause}: ending the child processes and exiting with code 130`);
    force.abort();
    endCommandTrees();
    killLiveTrees();
    // Only a close arrives with a live signal. The abort follows the kill pass, because it starts an
    // asynchronous kill of the same trees, and precedes `onForceExit`, so the signal is aborted
    // while the exit waits for a write in flight.
    controller.abort();
    let pending;
    try {
      pending = onForceExit?.();
    } catch (err) {
      logError(
        `${cause}: the final write failed: ${readProp(err, "code") ?? readableErrorText(err)}`,
      );
    }
    if (typeof pending?.then !== "function") {
      exit();
      return;
    }
    const bound = setTimeout(exit, FORCE_EXIT_WAIT_MS);
    pending.then(
      () => {
        clearTimeout(bound);
        exit();
      },
      () => {
        clearTimeout(bound);
        exit();
      },
    );
  };
  const interrupt = (cause) => {
    if (!controller.signal.aborted) {
      cancel();
      return;
    }
    if (deferredExit === null && !force.signal.aborted && evidenceReads.get(force.signal) > 0) {
      logWarn(`${cause}: ending the evidence snapshot; exiting with code 130 after the write`);
      force.abort();
      deferredExit = setTimeout(forceExit, DEFERRED_EXIT_WAIT_MS, cause);
      return;
    }
    forceExit(cause);
  };
  const listeners = { SIGINT: () => interrupt("second SIGINT") };
  if (consoleEvents && platform === "win32") {
    listeners.SIGBREAK = () => interrupt("SIGBREAK");
    listeners.SIGHUP = () => forceExit("SIGHUP");
  }
  for (const [name, listener] of Object.entries(listeners)) process.on(name, listener);
  let cancelTimer = null;
  if (cancelFile) {
    const onCancelFile = () => {
      if (controller.signal.aborted) {
        clearInterval(cancelTimer);
        cancelTimer = null;
        return;
      }
      if (!existsSync(cancelFile)) return;
      clearInterval(cancelTimer);
      cancelTimer = null;
      cancel();
    };
    cancelTimer = setInterval(onCancelFile, 100);
    cancelTimer.unref?.();
    onCancelFile();
  }
  return () => {
    if (cancelTimer !== null) clearInterval(cancelTimer);
    for (const [name, listener] of Object.entries(listeners)) {
      process.removeListener(name, listener);
    }
    // The run finished its writes, so the deferred exit happens now.
    if (deferredExit !== null) {
      clearTimeout(deferredExit);
      endCommandTrees();
      killLiveTrees();
      process.exit(130);
    }
  };
}
