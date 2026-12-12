// The kept pid set of a turn-end cleanup, and its check before the next turn of that role (ADR 0240).
// The set holds each pid that a cleanup named as not ended, with the start stamp of that read.
// POSIX only: the caller records nothing and reads nothing on Windows.
import { readProcessTableSync } from "./exec-tree.mjs";
import { logWarn } from "./log.mjs";

/** The most entries that the kept set holds. A later insert over the cap is dropped. */
export const KEPT_PID_LIMIT = 20;

// One kept entry, or null when the value is not `{ pid: <pid above 1>, start: <text> }`.
function pidEntry(value) {
  if (value === null || typeof value !== "object") return null;
  const { pid, start } = value;
  return Number.isInteger(pid) && pid > 1 && typeof start === "string" && start !== ""
    ? { pid, start }
    : null;
}

/**
 * The kept pid set of `role`, or an empty array. An absent field reads as empty. A malformed value
 * reads as empty and logs one warning (ADR 0240, decision 8). A duplicate pid or an entry past the
 * cap is malformed too.
 * @param {{ keptTurnEndPids?: unknown }} role
 * @param {{ roleName?: string }} [options]
 * @returns {{ pid: number, start: string }[]}
 */
export function keptPidsOf(role, { roleName = "role" } = {}) {
  const stored = role.keptTurnEndPids;
  if (stored === undefined) return [];
  if (!Array.isArray(stored)) return malformedSet(roleName);
  const entries = stored.map(pidEntry);
  const pids = new Set(entries.map((entry) => entry?.pid));
  if (
    entries.some((entry) => entry === null) ||
    pids.size !== entries.length ||
    entries.length > KEPT_PID_LIMIT
  ) {
    return malformedSet(roleName);
  }
  return entries;
}

// Logs the one malformed-set warning, and returns the empty set that the caller reads.
function malformedSet(roleName) {
  logWarn(`turn end survivors: ${roleName}: the kept pid set is malformed; reading it as empty`);
  return [];
}

// Stores `next` in the role, and removes the field when the set is empty.
function setKept(role, next) {
  if (next.length === 0) {
    delete role.keptTurnEndPids;
  } else {
    role.keptTurnEndPids = next;
  }
}

/**
 * Checks the kept set of `role` before the next turn of the role spawns (ADR 0240, decision 6).
 * One bounded process-table read serves the whole set. A live pid with an equal stamp keeps its
 * entry and logs one warning. A missing pid, or another stamp, counts as ended and leaves the set.
 * A failed read logs one warning and keeps the set unchanged. The check sends a pid no signal.
 * @param {{ keptTurnEndPids?: unknown }} role
 * @param {{ roleName?: string,
 *   readTable?: (options: { timeoutMs?: number }) =>
 *     Map<number, { pid: number, ppid: number, start: string }> | null }} [options]
 * @returns {boolean} true when the check changed the set
 */
export function checkKeptPids(role, { roleName = "role", readTable = readProcessTableSync } = {}) {
  const present = role.keptTurnEndPids !== undefined;
  const kept = keptPidsOf(role, { roleName });
  if (kept.length === 0) {
    if (!present) return false;
    setKept(role, []);
    return true;
  }
  const table = readTable({});
  if (!table) {
    logWarn(
      `turn end survivors: ${roleName}: the process table read failed; the check did not run`,
    );
    return false;
  }
  const next = kept.filter((entry) => {
    const row = table.get(entry.pid);
    if (row?.start !== entry.start) return false;
    logWarn(
      `turn end survivors: ${roleName}: pid ${entry.pid} of an earlier turn end is still alive`,
    );
    return true;
  });
  if (next.length === kept.length) return false;
  setKept(role, next);
  return true;
}

/**
 * Adds the pids that a turn-end cleanup did not end to the kept set of `role`. A pid already in
 * the set replaces its entry, and no duplicate is kept. The cap is checked before every insert
 * (ADR 0240, decision 5). One insert over the cap is dropped, and one warning names the count.
 * @param {{ keptTurnEndPids?: unknown }} role
 * @param {{ pid: number, start: string }[]} survivors
 * @param {{ roleName?: string, limit?: number }} [options]
 * @returns {number} the number of dropped entries
 */
export function addKeptPids(role, survivors, { roleName = "role", limit = KEPT_PID_LIMIT } = {}) {
  const next = keptPidsOf(role, { roleName });
  let dropped = 0;
  for (const value of survivors) {
    const entry = pidEntry(value);
    if (entry === null) continue;
    const at = next.findIndex((kept) => kept.pid === entry.pid);
    if (at >= 0) {
      next[at] = entry;
    } else if (next.length >= limit) {
      dropped += 1;
    } else {
      next.push(entry);
    }
  }
  if (dropped > 0) {
    logWarn(
      `turn end survivors: ${roleName}: dropped ${dropped} pid(s) over the ${limit}-entry cap`,
    );
  }
  setKept(role, next);
  return dropped;
}
