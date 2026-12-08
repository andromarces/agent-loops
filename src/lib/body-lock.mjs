// Machine-wide exclusive lock for one issue or pull request body (ADR 0208). Two workers of
// concurrent batch loops on one machine that edit one body take the same lock, so neither write
// drops the other's lines. The lock file, its owner record, and stale-owner recovery are those of
// `state-lock.mjs`.
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "./hash.mjs";
import { logInfo, logWarn } from "./log.mjs";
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
 * The caller holds the lock across its whole read, edit, write, and re-read of the body.
 */
export async function holdBodyLock({ repo, number, waitSeconds, signal }) {
  const lockFile = bodyLockFile(repo, number);
  const deadline = Date.now() + waitSeconds * 1000;
  let waiting = false;
  for (;;) {
    // No attempt starts at or after the bound. A `waitSeconds` of 0 is one attempt with no bound
    // check, as the test slot treats it.
    if (waitSeconds > 0 && Date.now() >= deadline) {
      return null;
    }
    const release = await tryStateLock(lockFile, {
      label: `Body ${repo}#${number}`,
      noun: "body",
    });
    // The bound also holds when one pass is slow: a lock won at or after it is freed unused.
    if (release && ((waitSeconds > 0 && Date.now() >= deadline) || signal.aborted)) {
      await releaseOwnedLock(lockFile, release.nonce, { label: `Body ${repo}#${number}` });
      return null;
    }
    if (release) {
      const { nonce } = release;
      logInfo(`body lock for ${repo}#${number} acquired`);
      return {
        release: async () => {
          // The claim removal keeps a lock that another owner retook after this holder appeared dead.
          if (await releaseOwnedLock(lockFile, nonce, { label: `Body ${repo}#${number}` })) {
            logInfo(`body lock for ${repo}#${number} released`);
          } else {
            logWarn(`body lock for ${repo}#${number} was not released: it holds another owner`);
          }
        },
      };
    }
    const left = deadline - Date.now();
    if (left <= 0 || signal.aborted) {
      return null;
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
