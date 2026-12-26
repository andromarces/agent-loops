// Raw-mode terminal helpers shared by the install prompt and `agent-loop status`.

const LATE_ERROR_GUARD = Symbol.for("agent-loop.late-output-error");

// A stream that stays open after a screen can emit an error with no reader.
// Node turns that event into an uncaught exception, so keep one inert listener
// on the stream once its screen has settled.
export function guardLateOutputError(output) {
  if (!output?.on || output[LATE_ERROR_GUARD]) {
    return;
  }
  output[LATE_ERROR_GUARD] = true;
  output.on("error", () => {});
}

/** True when the streams and terminal support a raw-mode screen. */
export function rawTerminalSupported({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
} = {}) {
  return Boolean(
    input?.isTTY && output?.isTTY && env?.TERM !== "dumb" && typeof input.setRawMode === "function",
  );
}

/** True when the input TTY accepts raw mode now. Leaves raw mode off again. */
export function canEnterRawMode(input) {
  if (!input?.isTTY || typeof input.setRawMode !== "function") {
    return false;
  }
  try {
    input.setRawMode(true);
    input.setRawMode(false);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes one cleanup chunk and resolves with its error, if any. The write callback always fires,
 * and the stream error event covers an early failure.
 */
export function writeSettled(output, text) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (err) => {
      if (done) {
        return;
      }
      done = true;
      output.off?.("error", finish);
      resolve(err ?? null);
    };
    output.on?.("error", finish);
    try {
      output.write(text, finish);
    } catch (err) {
      finish(err);
    }
  });
}
