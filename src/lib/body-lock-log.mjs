// The per-body lock event log (ADR 0208, ADR 0234). One JSON line per lock event beside that
// body's lock file, so a later clash can be traced to a body-lock process without the body or
// command text.
import { appendFileSync, renameSync, rmSync, statSync } from "node:fs";
import { errorLine } from "./error-message.mjs";
import { logWarn } from "./log.mjs";

/** The event log suffix beside the lock file of one body. */
export const BODY_LOCK_LOG_SUFFIX = ".events.log";

/** The size at which the event log rotates once, in bytes. */
export const BODY_LOCK_LOG_MAX_BYTES = 1024 * 1024;

/**
 * The event log path of one body, beside its lock file: `<lock hash>.events.log`. The lock file
 * name is `<lock hash>.lock`, so the log name never matches the lock, its temp, or its claim
 * patterns in `state-lock.mjs`.
 */
export function bodyLockLogFile(lockFile) {
  return `${lockFile.slice(0, -".lock".length)}${BODY_LOCK_LOG_SUFFIX}`;
}

/**
 * Appends one body-lock event as a JSON line to the log of `lockFile`. The line holds the time,
 * event, repository, number, pid, process start time, lock nonce, remover pid (null except for a
 * stale-owner removal), and reason (null except for a release-failed line), and no body text,
 * command text, or environment value. `lockFile` selects
 * the file and is not written. `rotate` is true only for a write made while this process holds the
 * lock; at the size bound such a write rotates the file once to `<name>.1`, and every other event
 * only appends. A failed write, including a failed rotation, warns and never throws, so logging
 * cannot change a lock result. known-limit: the append is synchronous, so a slow filesystem can
 * delay the lock by the duration of one append. `maxBytes` is injectable for a test.
 */
export function recordBodyLockEvent(
  event,
  { lockFile, repo, number, pid, startTime, nonce, removerPid, reason } = {},
  { maxBytes = BODY_LOCK_LOG_MAX_BYTES, rotate = false } = {},
) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    event,
    repo,
    number,
    pid: pid ?? null,
    startTime: startTime ?? null,
    nonce: nonce ?? null,
    removerPid: removerPid ?? null,
    reason: reason ?? null,
  });
  try {
    const file = bodyLockLogFile(lockFile);
    if (rotate) rotateLog(file, maxBytes);
    appendFileSync(file, `${line}\n`, "utf8");
  } catch (err) {
    logWarn(`body lock event log not written: ${errorLine(err)}`);
  }
}

// Keeps one previous file. A missing log needs no rotation. A rotation failure is left to the
// caller, which warns and skips the write, so a partial rotation never hides an event silently.
function rotateLog(file, maxBytes) {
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
