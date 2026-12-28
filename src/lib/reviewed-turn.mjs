// The reviewed baseline of a reviewer session across turns (ADR 0416). The baseline sits in one
// record per session, outside the transcript and the run state. The role holds `reviewedMark`,
// which binds that record to the last reviewer turn of the loaded state or transcript. After a null
// report, the record holds a marker in the place of the baseline, so no save has to keep that fact.
// The next completed turn answers the marker, and only a loaded mark of that answer ends it.

import { randomUUID } from "node:crypto";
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

// The open marker: the record text of a session after a null report. No digest of a mark matches it.
const NULL_REPORT = JSON.stringify({ nullReport: true });

// An answered marker holds a random value, so only the mark of the turn that wrote it matches.
const isAnswered = (text) => parsed(text ?? "")?.answered !== undefined;
const isMarker = (text) => text === NULL_REPORT || isAnswered(text);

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
 * `{ sessionId, nullReport: true }` after a turn with a null report. It matches a record by the digest
 * while `promptBytes` equals the prompt byte sum of the role, which each reviewer turn raises.
 * A null-report mark, an open marker, or an unmatched answered marker stops the list and the baseline.
 * @param {object} role role state that this turn updates
 * @param {string} cwd
 */
export function createReviewedTurn(role, cwd) {
  const { kind, sessionId: startId, reviewedMark: mark, sessionPromptBytes: startBytes } = role;
  const nullMark = mark?.nullReport === true && mark.sessionId === startId;
  // True for a turn that can follow a null report unanswered, so it can be a report-only turn.
  let marked = nullMark;
  const matches = (text) =>
    Boolean(startId) &&
    mark?.sessionId === startId &&
    mark.promptBytes === startBytes &&
    text !== null &&
    sha256(text) === mark.digest;
  let current = null;
  // True after a compare that lists no file, so the record stays as it is.
  let kept = false;
  // The session ids whose record a failed turn still has to remove.
  const held = new Set(startId ? [startId] : []);
  // The work tree that a record must stay outside of. The guard starts no Git process: it takes the
  // root of the compare, else the `.git` entries. A cleanup after a cancel stays local.
  const root = async () => current?.root ?? (await markedRoot(cwd));

  // Writes the open marker, also in the place of an answered one.
  const writeMarker = async (id) => {
    try {
      const tree = await root();
      if ((await readReviewedRecord(tree, kind, id)) !== NULL_REPORT) {
        await writeReviewedRecord(tree, kind, id, NULL_REPORT);
      }
    } catch (err) {
      warn("write", err);
    }
  };

  // Replaces the marker with an answered one, and names it in the mark. A failed write keeps the
  // null-report mark.
  const answerMarker = async (id) => {
    const text = JSON.stringify({ answered: randomUUID() });
    try {
      await writeReviewedRecord(await root(), kind, id, text);
      role.reviewedMark = {
        sessionId: id,
        digest: sha256(text),
        promptBytes: role.sessionPromptBytes,
      };
    } catch (err) {
      warn("write", err);
      role.reviewedMark = { sessionId: id, nullReport: true };
    }
  };

  // No removal drops a marker. Only a later write replaces one.
  const remove = async () => {
    for (const id of held) {
      try {
        const tree = await root();
        if (isMarker(await readReviewedRecord(tree, kind, id))) continue;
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
     * Removes the baseline, and keeps a marker. A cancel can follow `complete`, so a digest mark that
     * it set goes too. A null-report mark stays, and its marker covers a later older state.
     */
    async discard() {
      if (role.reviewedMark !== mark && !role.reviewedMark?.nullReport) delete role.reviewedMark;
      if (nullMark) {
        await writeMarker(startId);
        role.reviewedMark ??= mark;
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
        if (!startId) return undefined;
        const text = await readReviewedRecord(tree, kind, startId);
        return matches(text) ? parsed(text) : undefined;
      };
      const session = { kind, sessionId: startId };
      const result = await compareReviewedState({ cwd, snap, readBaseline, session, signal });
      current = result.current;
      // The record can hold a marker that the loaded mark does not know, as after a failed save.
      if (startId) {
        const text = await readReviewedRecord(await root(), kind, startId);
        marked ||= text === NULL_REPORT || (isAnswered(text) && !matches(text));
      }
      if (nullMark) await writeMarker(startId);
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
      const reviewed = !marked && report !== null && !compacted && !replaced && Boolean(id);
      delete role.reviewedMark;
      if (!reviewed || current === null) {
        if (report === null && id) {
          // A replaced session marks its old id too, which a state that was not saved still names.
          for (const each of new Set([startId ?? id, id])) await writeMarker(each);
          role.reviewedMark = { sessionId: id, nullReport: true };
        } else if (marked && id === startId) {
          await answerMarker(id);
        }
        await remove();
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
