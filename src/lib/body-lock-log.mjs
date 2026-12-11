// The body-lock event log (ADR 0208, ADR 0234). One JSON line per lock event under the body-lock
// root, so a later clash can be traced to a holder without the body or command text.
import { appendFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { errorLine } from "./error-message.mjs";
import { logWarn } from "./log.mjs";
import { bodyLocksRoot } from "./root-pins.mjs";

/** The event log file name under the body-lock root. */
export const BODY_LOCK_LOG_FILE = "body-lock-events.log";

/** The size at which the event log rotates once, in bytes. */
export const BODY_LOCK_LOG_MAX_BYTES = 1024 * 1024;

/** The event log path beside the lock files of the machine-wide body-lock root. */
export function bodyLockLogFile() {
  return join(bodyLocksRoot(), BODY_LOCK_LOG_FILE);
}

/**
 * Appends one body-lock event as a JSON line to the log under the body-lock root. The line holds
 * the time, event, repository, number, pid, process start time, and lock nonce, and no body text,
 * command text, or environment value. At the size bound the file rotates once to
 * `<name>.1`. A failed write, including a failed rotation, warns and never throws, so logging
 * cannot change a lock result or delay its command. `maxBytes` is injectable for a test.
 */
export function recordBodyLockEvent(
  event,
  { repo, number, pid, startTime, nonce } = {},
  { maxBytes = BODY_LOCK_LOG_MAX_BYTES } = {},
) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    event,
    repo,
    number,
    pid: pid ?? null,
    startTime: startTime ?? null,
    nonce: nonce ?? null,
  });
  try {
    const file = bodyLockLogFile();
    rotate(file, maxBytes);
    appendFileSync(file, `${line}\n`, "utf8");
  } catch (err) {
    logWarn(`body lock event log not written: ${errorLine(err)}`);
  }
}

// Keeps one previous file. A missing log needs no rotation. A rotation failure is left to the
// caller, which warns and skips the write, so a partial rotation never hides an event silently.
function rotate(file, maxBytes) {
  let size;
  try {
    size = statSync(file).size;
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  if (size < maxBytes) return;
  const rotated = `${file}.1`;
  rmSync(rotated, { force: true });
  renameSync(file, rotated);
}
