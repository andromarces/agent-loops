// Machine-wide exclusive lock for one issue or pull request body (ADR 0208). Two workers of
// concurrent batch loops on one machine that edit one body take the same lock, so neither write
// drops the other's lines. The lock file, its owner record, and stale-owner recovery are those of
// `state-lock.mjs`. Every lock event also appends one line to the per-body event log beside the
// lock file (ADR 0234), so a later clash can be traced to a body-lock process.
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { recordBodyLockEvent } from "./body-lock-log.mjs";
import { sha256 } from "./hash.mjs";
import { logInfo, logWarn } from "./log.mjs";
import { ownRecordedStartTime } from "./process-identity.mjs";
import { bodyLocksRoot } from "./root-pins.mjs";
import { releaseOwnedLock, tryStateLock } from "./state-lock.mjs";

/** The default wait for a body lock, in seconds. */
export const DEFAULT_BODY_LOCK_WAIT_SECONDS = 300;

// Each wait between passes is this long plus a random part of the same size, so waiting callers do
// not poll in step.
const POLL_MS = 500;

/**
 * The lock file of one repository body: a SHA-256 of the repository and number under the body-lock
 * root, so any repository and number length stays a safe file name. The repository is lowercased
 * first, because GitHub owner and repository names are case-insensitive.
 */
export function bodyLockFile(repo, number) {
  return join(bodyLocksRoot(), `${sha256(`${repo.toLowerCase()}\u0000${number}`)}.lock`);
}

/**
 * Takes the body lock of one repository issue or pull request and returns `{ release }`. Resolves
 * null at the wait bound or on an abort of `signal`, with no lock held. Throws when the lock
 * directory cannot be used. A lock whose owner process is dead is reclaimed by `state-lock.mjs`.
 * The caller holds the lock across its whole read, edit, write, and re-read of the body. Each
 * acquisition, release attempt, release result, stale-owner removal, and wait bound appends one
 * event line; a failed write never changes the result. `recordEvent` and `releaseLock` are
 * injectable for a test.
 */
export async function holdBodyLock({
  repo,
  number,
  waitSeconds,
  signal,
  recordEvent = recordBodyLockEvent,
  releaseLock = releaseOwnedLock,
}) {
  const lockFile = bodyLockFile(repo, number);
  const label = `Body ${repo}#${number}`;
  const deadline = Date.now() + waitSeconds * 1000;
  let waiting = false;

  // The holder fields that the log records. The start time is memoized by `ownRecordedStartTime` after the
  // acquisition already read it, so this costs no extra query.
  const holder = async (nonce) => ({
    lockFile,
    repo,
    number,
    pid: process.pid,
    startTime: (await ownRecordedStartTime()) ?? null,
    nonce,
  });
  const record = (event, identity, rotate = false) => recordEvent(event, identity, { rotate });
  const waitBound = async () => {
    if (!signal.aborted) record("wait-bound-reached", await holder(null), false);
    return null;
  };
  // The releasing line is written after the nonce check inside the guarded release and before the
  // removal attempt, so the log order matches the lock order. The outcome callback reports what
  // happened without changing the helper's return value or error: released only after the lock
  // file was removed, release-failed with a reason when it was not, release-refused only for
  // another owner, and no line when the guarded re-read did not confirm the removal. The status
  // also names the outcome of the stderr line that the release writes. A throw after a reported
  // removal calls `onRemovedThenThrow` before it rethrows the same error, so the release is not
  // hidden by the cleanup failure.
  const releaseHeld = async (identity, onRemovedThenThrow) => {
    let reported = false;
    let status = null;
    const onOutcome = (outcome) => {
      reported = true;
      status = outcome.status;
      if (outcome.status === "removed") {
        record("released", identity, false);
      } else if (outcome.status === "remove-error") {
        record("release-failed", { ...identity, reason: "remove-error" }, false);
      } else if (outcome.status === "owner-unreadable") {
        record("release-failed", { ...identity, reason: "owner-unreadable" }, false);
      } else if (outcome.status === "refused") {
        record("release-refused", identity, false);
      }
      // A kept outcome writes no line: a missing line is not evidence of a fault.
    };
    try {
      const released = await releaseLock(lockFile, identity.nonce, {
        label,
        beforeRemove: () => record("releasing", identity, true),
        onOutcome,
      });
      return { released, status };
    } catch (err) {
      // An injected or failed helper that reported no outcome is a removal error. A throw after a
      // reported removal keeps the released line and adds nothing to the event log; the release
      // function writes the released stderr line before this same error propagates.
      if (!reported) record("release-failed", { ...identity, reason: "remove-error" }, false);
      if (status === "removed") onRemovedThenThrow?.();
      throw err;
    }
  };

  for (;;) {
    // No attempt starts at or after the bound. A `waitSeconds` of 0 is one attempt with no bound
    // check, as the test slot treats it.
    if (waitSeconds > 0 && Date.now() >= deadline) {
      return waitBound();
    }
    const release = await tryStateLock(lockFile, {
      label,
      noun: "body",
      onStaleRemoving: (owner) =>
        record(
          "stale-owner-removing",
          { lockFile, repo, number, ...owner, removerPid: process.pid },
          false,
        ),
    });
    // The bound also holds when one pass is slow: a lock won at or after it is freed unused. The
    // acquisition is logged first, so every releasing line follows an acquired line.
    if (release && ((waitSeconds > 0 && Date.now() >= deadline) || signal.aborted)) {
      const identity = await holder(release.nonce);
      record("acquired", identity, true);
      await releaseHeld(identity);
      return signal.aborted ? null : waitBound();
    }
    if (release) {
      const identity = await holder(release.nonce);
      record("acquired", identity, true);
      logInfo(`body lock for ${repo}#${number} acquired`);
      return {
        release: async () => {
          // The claim removal keeps a lock that another owner retook after this holder appeared dead.
          // The stderr line names the same outcome as the event log, so a release that the log does
          // not call released is never reported as one.
          const { released, status } = await releaseHeld(identity, () =>
            logInfo(`body lock for ${repo}#${number} released`),
          );
          switch (status) {
            case "removed":
              logInfo(`body lock for ${repo}#${number} released`);
              break;
            case "kept":
              logWarn(
                `body lock for ${repo}#${number} was not released: the guarded re-read did not confirm the removal`,
              );
              break;
            case "owner-unreadable":
              logWarn(
                `body lock for ${repo}#${number} was not released: its owner record could not be read`,
              );
              break;
            case "remove-error":
              logWarn(`body lock for ${repo}#${number} was not released: the removal failed`);
              break;
            case "refused":
              logWarn(`body lock for ${repo}#${number} was not released: it holds another owner`);
              break;
            default:
              // A helper that reports no outcome keeps its return value as the stderr outcome.
              if (released) logInfo(`body lock for ${repo}#${number} released`);
              else
                logWarn(`body lock for ${repo}#${number} was not released: it holds another owner`);
          }
        },
      };
    }
    const left = deadline - Date.now();
    if (left <= 0 || signal.aborted) {
      return signal.aborted ? null : waitBound();
    }
    if (!waiting) {
      waiting = true;
      logInfo(`waiting for the body lock of ${repo}#${number} (bound ${waitSeconds}s)`);
    }
    try {
      await delay(Math.min(left, POLL_MS + Math.random() * POLL_MS), undefined, { signal });
    } catch {
      return null;
    }
  }
}
