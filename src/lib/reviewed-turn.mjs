// The reviewed baseline of a reviewer session across turns (ADR 0416). The baseline sits in one
// record per session, outside the transcript and the run state. The role holds `reviewedMark`,
// which binds that record to the last reviewer turn of the loaded state or transcript. After a null
// report, the record holds a marker in the place of the baseline, so no save has to keep that fact.

import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { canonicalPath, firstAncestorMatch } from "./canonical-path.mjs";
import { readableErrorText } from "./error-message.mjs";
import { sha256 } from "./hash.mjs";
import { logWarn } from "./log.mjs";
import { redactAndClean } from "./redact.mjs";
import { compareReviewedState } from "./reviewed-files.mjs";
import {
  readReviewedRecord,
  removeReviewedRecord,
  writeReviewedRecord,
} from "./session-record.mjs";

// The record text of a session after a null report. No digest of a mark matches it.
const NULL_REPORT = JSON.stringify({ nullReport: true });

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const warn = (action, err) =>
  logWarn(`reviewer: reviewed record ${action} failed: ${redactAndClean(readableErrorText(err))}`);

// The nearest directory at or above the real path of `cwd` with a `.git` entry, else `cwd`.
const markedRoot = async (cwd) =>
  (await firstAncestorMatch(await canonicalPath(cwd), (dir) =>
    lstat(join(dir, ".git")).then(
      () => dir,
      () => undefined,
    ),
  )) ?? cwd;

/**
 * Tracks one reviewer turn of `role` in `cwd`. Call it before the turn sends a prompt. `compare`
 * runs before the CLI starts, `complete` before the last cancel check of an ok turn, and `discard`
 * after any other end. `role.reviewedMark` is `{ sessionId, digest, promptBytes }`, or
 * `{ sessionId, nullReport: true }` after a turn with a null report. A baseline counts only with its
 * digest and while `promptBytes` equals the prompt byte sum of the role, which each reviewer turn raises.
 * That mark or the null-report marker in the record stops the list and the baseline of a turn.
 * @param {object} role role state that this turn updates
 * @param {string} cwd
 */
export function createReviewedTurn(role, cwd) {
  const { kind, sessionId: startId, reviewedMark: mark, sessionPromptBytes: startBytes } = role;
  // The turn after a null report can be a report-only turn, which reads no file.
  let reportOnly = mark?.nullReport === true && mark.sessionId === startId;
  let current = null;
  // True after a compare that lists no file, so the record stays as it is.
  let kept = false;
  // The session ids whose record a failed turn still has to remove.
  const held = new Set(startId ? [startId] : []);
  // The work tree that a record must stay outside of. The guard starts no Git process: it takes the
  // root of the compare, else the `.git` entries. A cleanup after a cancel stays local.
  const root = async () => current?.root ?? (await markedRoot(cwd));

  const holdsMarker = async (tree, id) =>
    (await readReviewedRecord(tree, kind, id)) === NULL_REPORT;

  const writeMarker = async (id) => {
    try {
      const tree = await root();
      if (!(await holdsMarker(tree, id))) await writeReviewedRecord(tree, kind, id, NULL_REPORT);
    } catch (err) {
      warn("write", err);
    }
  };

  // Only a completed turn with a report passes `clearMarker`.
  const remove = async ({ clearMarker = false } = {}) => {
    for (const id of held) {
      try {
        const tree = await root();
        if (!clearMarker && (await holdsMarker(tree, id))) continue;
        held.delete(id);
        const failure = await removeReviewedRecord(tree, kind, id);
        if (failure) warn("delete", failure);
      } catch (err) {
        warn("delete", err);
      }
    }
  };

  return {
    /**
     * Removes the baseline, and keeps a null-report marker. A cancel can follow `complete`, so a
     * baseline mark that it set goes too, and a marker that it cleared comes back.
     */
    async discard() {
      if (role.reviewedMark !== mark && !role.reviewedMark?.nullReport) delete role.reviewedMark;
      if (reportOnly) {
        await writeMarker(startId);
        role.reviewedMark ??= { sessionId: startId, nullReport: true };
      }
      await remove();
    },

    /**
     * Returns the files that changed since the record, or null when the present rule applies. It
     * removes a baseline unless the list is empty, so a killed turn on a change leaves none. After a
     * null report, it puts the marker in the record before the CLI starts.
     */
    async compare({ snap, signal }) {
      const readBaseline = async (tree) => {
        if (!startId || mark?.sessionId !== startId || mark.promptBytes !== startBytes) {
          return undefined;
        }
        const text = await readReviewedRecord(tree, kind, startId);
        return text !== null && sha256(text) === mark.digest ? parsed(text) : undefined;
      };
      const session = { kind, sessionId: startId };
      const result = await compareReviewedState({ cwd, snap, readBaseline, session, signal });
      current = result.current;
      // The record can hold the marker without a mark, as after a failed save.
      if (startId) reportOnly ||= await holdsMarker(await root(), startId);
      if (reportOnly) await writeMarker(startId);
      kept = result.changes?.changed.length === 0 && result.changes.deleted.length === 0;
      if (!kept) await remove();
      return result.changes;
    },

    /**
     * Records the state of an ok turn that reviewed it. After an empty list on the same session id,
     * it writes no record, and the mark keeps the digest of the present one.
     */
    async complete({ report, compacted, replaced }) {
      const id = role.sessionId;
      const reviewed = !reportOnly && report !== null && !compacted && !replaced && Boolean(id);
      delete role.reviewedMark;
      if (!reviewed || current === null) {
        if (report === null && id) {
          // A replaced session marks its old id too, which a state that was not saved still names.
          for (const marked of new Set([startId ?? id, id])) await writeMarker(marked);
          role.reviewedMark = { sessionId: id, nullReport: true };
        }
        // Only a report of the marked session itself removes its marker.
        await remove({ clearMarker: report !== null && id === startId });
        return;
      }
      let digest = kept && id === startId ? mark.digest : null;
      if (digest === null) {
        const text = JSON.stringify({ kind, sessionId: id, ...current });
        try {
          await writeReviewedRecord(await root(), kind, id, text);
        } catch (err) {
          warn("write", err);
          return;
        }
        held.add(id);
        digest = sha256(text);
      }
      role.reviewedMark = { sessionId: id, digest, promptBytes: role.sessionPromptBytes };
    },
  };
}
