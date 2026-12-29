// The reviewed baseline of a reviewer session across turns (ADR 0416). The baseline sits in one
// record per session, outside the transcript and the run state. The role holds `reviewedMark`,
// which binds that record to the last reviewer turn of the loaded state or transcript. A baseline
// needs positive proof: a session that starts in the turn, or a mark that matches the record. A
// resumed turn without that proof records an answer, which is a random value, and no baseline. A
// missing record is the safe state.

import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { canonicalPath, firstAncestorMatch } from "./canonical-path.mjs";
import { readableErrorText } from "./error-message.mjs";
import { sha256 } from "./hash.mjs";
import { logWarn } from "./log.mjs";
import { redactAndClean } from "./redact.mjs";
import { compareReviewedState, isBaseline } from "./reviewed-files.mjs";
import {
  readReviewedRecord,
  removeReviewedRecord,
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
 * runs before the CLI starts, and `restart` before each fresh session of the turn. `complete` runs
 * before the last cancel check of an ok turn, and `discard` after any other end.
 * `role.reviewedMark` is `{ sessionId, digest, promptBytes }`. It matches a record by the digest
 * while `promptBytes` equals the prompt byte sum of the role, which each reviewer turn raises.
 * @param {object} role role state that this turn updates
 * @param {string} cwd
 */
export function createReviewedTurn(role, cwd) {
  const { kind, sessionId: startId, reviewedMark: mark, sessionPromptBytes: startBytes } = role;
  let current = null;
  // True after the loaded mark matched the record, a baseline or an answer.
  let proven = false;
  // True after the runtime started a fresh session inside this turn.
  let fresh = false;
  // The session ids whose record a failed turn still has to remove. The id of the loaded session
  // stays here after a compare that lists no file, because that record stays as it is.
  const held = new Set(startId ? [startId] : []);
  // The work tree that a record must stay outside of. The guard starts no Git process: it takes the
  // root of the compare, else the `.git` entries. A cleanup after a cancel stays local.
  const root = async () => current?.root ?? (await markedRoot(cwd));

  const remove = async () => {
    for (const id of held) {
      held.delete(id);
      try {
        const failure = await removeReviewedRecord(await root(), kind, id);
        if (failure) warn("delete", failure);
      } catch (err) {
        warn("delete", err);
      }
    }
  };

  return {
    /** Removes the record. A cancel can follow `complete`, so a mark that it set goes too. */
    async discard() {
      if (role.reviewedMark !== mark) delete role.reviewedMark;
      await remove();
    },

    /**
     * Returns the files that changed since the baseline, or null when the present rule applies. It
     * removes the record unless the list is empty, so a killed turn on a change leaves none.
     */
    async compare({ snap, signal }) {
      const readBaseline = async (tree) => {
        if (!startId) return undefined;
        const text = await readReviewedRecord(tree, kind, startId);
        const matched =
          mark?.sessionId === startId &&
          mark.promptBytes === startBytes &&
          text !== null &&
          sha256(text) === mark.digest;
        const record = matched ? parsed(text) : undefined;
        proven = typeof record?.answered === "string" || isBaseline(record, record?.head?.length);
        return record;
      };
      const session = { kind, sessionId: startId };
      const result = await compareReviewedState({ cwd, snap, readBaseline, session, signal });
      current = result.current;
      const empty = result.changes?.changed.length === 0 && result.changes.deleted.length === 0;
      if (!empty) await remove();
      return result.changes;
    },

    /**
     * Removes the record of the session that the runtime drops. The fresh session is a new one, so
     * `complete` records a baseline for it.
     */
    async restart() {
      fresh = true;
      await remove();
    },

    /**
     * Records an ok turn that reviewed an exact state: a baseline for a first, fresh, or proven
     * turn, else an answer. After an empty list on the same session id, it writes no record, and the
     * mark keeps the digest of the present one. `compacted` is also true when the check for a
     * compaction could not complete.
     */
    async complete({ report, compacted, replaced }) {
      const id = role.sessionId;
      delete role.reviewedMark;
      if (report === null || compacted || replaced || !id || current === null) return remove();
      // Only the loaded id can be held here, and only after a compare that lists no file.
      let digest = held.has(id) ? mark.digest : null;
      if (digest === null) {
        const text = JSON.stringify(
          fresh || !startId || proven
            ? { kind, sessionId: id, ...current }
            : { answered: randomUUID() },
        );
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
