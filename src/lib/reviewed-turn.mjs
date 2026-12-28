// The reviewed baseline of a reviewer session across turns (ADR 0416). The baseline sits in one
// record per session, outside the transcript and the run state. The role holds `reviewedMark`,
// which binds that record to the last reviewer turn of the loaded state or transcript.

import { readableErrorText } from "./error-message.mjs";
import { sha256 } from "./hash.mjs";
import { logWarn } from "./log.mjs";
import { redactAndClean } from "./redact.mjs";
import { compareReviewedState } from "./reviewed-files.mjs";
import {
  isInsideByIdentity,
  readReviewedRecord,
  removeReviewedRecord,
  reviewedRecordPath,
  writeReviewedRecord,
} from "./session-record.mjs";

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const warn = (action, err) =>
  logWarn(`reviewer: reviewed record ${action} failed: ${redactAndClean(readableErrorText(err))}`);

/**
 * Tracks one reviewer turn of `role`. Call it before the turn sends a prompt. `compare` runs before
 * the CLI starts, `complete` runs after an ok turn, and `discard` after any other end.
 *
 * `role.reviewedMark` is `{ sessionId, digest, promptBytes }`, or `{ sessionId, nullReport: true }`
 * after a turn with a null report. A record counts only with its digest and while `promptBytes`
 * equals the prompt byte sum of the role. A reviewer turn of any version raises that sum.
 * @param {object} role role state that this turn updates
 */
export function createReviewedTurn(role) {
  const { kind, sessionId: startId, reviewedMark: mark, sessionPromptBytes: startBytes } = role;
  // The turn after a null report can be a report-only turn, which reads no file.
  const reportOnly = mark?.nullReport === true && mark.sessionId === startId;
  const removed = new Set();
  let current = null;
  let held = null;

  const textFor = (sessionId) =>
    current === null ? null : JSON.stringify({ kind, sessionId, ...current });

  const remove = async (sessionId) => {
    if (!sessionId || removed.has(sessionId)) return;
    removed.add(sessionId);
    try {
      await removeReviewedRecord(kind, sessionId);
    } catch (err) {
      warn("delete", err);
    }
  };

  // Only the session that the turn started with can hold a record.
  const discard = () => remove(startId);

  return {
    discard,

    /**
     * Returns the files that changed since the record, or null when the present rule applies. A
     * state that differs from the record removes it, so a killed turn leaves none.
     */
    async compare({ cwd, snap, signal }) {
      let baseline;
      if (mark?.sessionId === startId && mark?.promptBytes === startBytes) {
        const text = startId ? await readReviewedRecord(kind, startId) : null;
        if (text !== null && sha256(text) === mark.digest) {
          held = text;
          baseline = parsed(text);
        }
      }
      const session = { kind, sessionId: startId };
      const result = await compareReviewedState({ cwd, snap, baseline, session, signal });
      current = result.current;
      if (held === null || textFor(startId) !== held) await remove(startId);
      return result.changes;
    },

    /** Records the state of an ok turn that reviewed it, and writes nothing for an equal record. */
    async complete({ report, compacted, replaced }) {
      const id = role.sessionId;
      const reviewed = !reportOnly && report !== null && !compacted && !replaced && Boolean(id);
      const text = reviewed ? textFor(id) : null;
      delete role.reviewedMark;
      if (text === null) {
        await discard();
        if (report === null && id) role.reviewedMark = { sessionId: id, nullReport: true };
        return;
      }
      if (id !== startId || text !== held) {
        // A record inside the work tree would read as a mutation of the next turn.
        if (await isInsideByIdentity(current.root, reviewedRecordPath(kind, id))) return;
        try {
          await writeReviewedRecord(kind, id, text);
        } catch (err) {
          warn("write", err);
          return;
        }
      }
      role.reviewedMark = {
        sessionId: id,
        digest: sha256(text),
        promptBytes: role.sessionPromptBytes,
      };
    },
  };
}
