// The JSON envelope of `agent-loop role`: the error result for a thrown value and the stdout write.
import { writeSync } from "node:fs";
import { errorMessage, redactedText, readProp, UNREADABLE_MESSAGE } from "../lib/error-message.mjs";
import { SIGINT_MESSAGE } from "../lib/sigint.mjs";
import { redactJsonReplacer } from "../lib/redact.mjs";

// The refusal that `agent-loop role` reports as a one-line error envelope.
export class RoleError extends Error {}

const consume = () => {};

/**
 * The budget of the state that dispatch last saved, when the error carries one. It keeps an error
 * envelope short and reports only values that reached the state file.
 */
function savedBudgetFields(err) {
  const saved = readProp(err, "savedBudget");
  const stepsUsed = readProp(saved, "stepsUsed");
  const maxSteps = readProp(saved, "maxSteps");
  return Number.isSafeInteger(stepsUsed) && Number.isSafeInteger(maxSteps)
    ? { stepsUsed, maxSteps }
    : {};
}

/** One error envelope for a thrown value. A cancel keeps exit 130. */
export function errorResult(err) {
  // A cancel outside the turn `try` block, such as the process-table read of a resume or an init.
  if (readProp(err, "isCanceled")) {
    return {
      exitCode: 130,
      payload: { status: "error", error: SIGINT_MESSAGE, ...savedBudgetFields(err) },
    };
  }
  try {
    // A wait that failed with a `gh` child whose exit it never observed says so. The parent
    // then settles that process before it starts another wait.
    return {
      exitCode: 1,
      payload: {
        status: "error",
        error: errorMessage(err),
        ...savedBudgetFields(err),
        ...(readProp(err, "errorKind") === "context-limit" ? { errorKind: "context-limit" } : {}),
        ...(readProp(err, "quotaExhausted") === true ? { quotaExhausted: true } : {}),
        ...(readProp(err, "quotaExhausted") === true &&
        typeof readProp(err, "quotaResetAt") === "string" &&
        readProp(err, "quotaResetAt") !== ""
          ? { quotaResetAt: readProp(err, "quotaResetAt") }
          : {}),
        ...(readProp(err, "childExitUnconfirmed") === true ? { childExitUnconfirmed: true } : {}),
      },
    };
  } catch (formatErr) {
    // Reading the message threw. Keep one envelope, and keep a cancel as exit 130.
    const canceled = Boolean(readProp(formatErr, "isCanceled"));
    return {
      exitCode: canceled ? 130 : 1,
      payload: {
        status: "error",
        error: canceled ? SIGINT_MESSAGE : UNREADABLE_MESSAGE,
        ...savedBudgetFields(err),
      },
    };
  }
}

/**
 * Writes the envelope as one stdout line and sets the exit code. A failed write
 * cannot be retried on the same stream. It is reported on stderr and turns a
 * zero exit code into 1. Any other exit code, such as 130, is kept. `console.log` swallows a write error, so the write
 * callback is the only place the failure shows.
 */
export async function printEnvelope(payload, exitCode) {
  let line;
  try {
    line = JSON.stringify(payload, redactJsonReplacer);
  } catch {
    line = JSON.stringify({ status: "error", error: "Unserializable envelope" });
    exitCode ||= 1;
  }
  // Node also emits a failed write as a stream 'error' event after the callback. With no
  // listener that event crashes the process, so one stays until the event queue drains.
  process.stdout.on("error", consume);
  const failure = await new Promise((resolve) => {
    try {
      process.stdout.write(`${line}\n`, resolve);
    } catch (err) {
      resolve(err);
    }
  });
  setImmediate(() => process.stdout.off("error", consume));
  process.exitCode = exitCode;
  if (failure) {
    console.error(
      redactedText(
        `Failed to write the envelope to stdout: ${redactedText(readProp(failure, "code") ?? readProp(failure, "message"))}`,
      ),
    );
    process.exitCode ||= 1;
  }
}

/**
 * Writes all of `text` to `fd` with `writeSync`. It continues after a partial write and retries
 * `EAGAIN` (a non-blocking pipe that is full) for at most 2 s, then throws. A text shorter than
 * `PIPE_BUF` (4096 bytes) reaches a pipe whole or not at all, so the cancel envelope never lands
 * cut there. Any other failure throws.
 */
export function writeAllSync(fd, text) {
  const buffer = Buffer.from(text);
  const deadline = Date.now() + 2000;
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (err) {
      if (err?.code !== "EAGAIN" || Date.now() > deadline) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}
