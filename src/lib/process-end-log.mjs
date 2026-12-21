// A cross-process record of pid-based Windows `taskkill` attempts, for the capture of a failed
// audit checkout read. A process appends one short line per attempt only when the opt-in
// AGENT_LOOP_KILL_LOG names a file, so a run that does not set it writes nothing. A reader takes a
// bounded tail of the file. A failed write or read never throws, delays, or changes a kill or an
// audit result.
//
// A pid match between a failed read and this record is a correlation, not proof: a `taskkill`
// attempt can exit 128 and kill nothing, and a missing entry can come from the tail bound.
// known-limit: concurrent appends from several processes can interleave one line on a file system
// with no atomic append. A cut or garbled line does not parse and is dropped.
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";

export const PROCESS_END_LOG_ENV = "AGENT_LOOP_KILL_LOG";

// Bounds: one field token, one tail read in bytes, and the lines parsed from that tail.
const MAX_TOKEN = 24;
const TAIL_BYTES = 16 * 1024;
const TAIL_LINES = 64;
const LINE = /^(\d{1,15}) (\d{1,10}) (\d{1,10}) (\S{1,24})$/;

/**
 * Appends one attempt to the record: the wall-clock ms, the recording pid, the target pid, and the
 * taskkill exit code or its error code. Writes only when the opt-in variable names a file.
 * @param {{ pid: number, status: number | string, at?: number, sourcePid?: number }} attempt
 */
export function recordProcessEnd({ pid, status, at = Date.now(), sourcePid = process.pid }) {
  const file = process.env[PROCESS_END_LOG_ENV];
  if (!file) return;
  const token = String(status ?? "none")
    .replace(/\s+/g, "_")
    .slice(0, MAX_TOKEN);
  try {
    appendFileSync(file, `${at} ${sourcePid} ${pid} ${token}\n`);
  } catch {
    // The record is best effort: a full disk or a held file changes no kill.
  }
}

/**
 * Reads the bounded tail of the record and returns the entries with `since <= at <= until`,
 * oldest first, at most `limit`. Each entry is `{ at, sourcePid, pid, status }`, where `status`
 * is a number for a taskkill exit code and a string for an error code. An unset variable, a
 * missing file, or a failed read returns no entry.
 * @param {{ since?: number, until?: number, limit?: number }} [window]
 * @returns {{ at: number, sourcePid: number, pid: number, status: number | string }[]}
 */
export function readProcessEnds({ since = 0, until = Date.now(), limit = 8 } = {}) {
  const file = process.env[PROCESS_END_LOG_ENV];
  if (!file) return [];
  let text;
  try {
    const handle = openSync(file, "r");
    try {
      const { size } = fstatSync(handle);
      const length = Math.min(size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      readSync(handle, buffer, 0, length, size - length);
      text = buffer.toString("utf8");
    } finally {
      closeSync(handle);
    }
  } catch {
    return [];
  }
  const lines = text.split("\n");
  // The last element is the empty tail of a terminated file, or a partial line that a concurrent
  // writer has not finished. A partial line can misstate a field (128 for 12), so neither parses.
  // known-limit: a partial first line, cut by the tail start, can still parse as another entry.
  lines.pop();
  const entries = [];
  for (const line of lines.slice(-TAIL_LINES)) {
    const match = LINE.exec(line);
    if (!match) continue;
    const at = Number(match[1]);
    if (at < since || at > until) continue;
    const token = match[4];
    entries.push({
      at,
      sourcePid: Number(match[2]),
      pid: Number(match[3]),
      // A numeric exit status keeps its number whatever its width: a Windows exit code can pass
      // 2 ** 31. Only a token that is no number stays a string, such as an error code.
      status: /^\d{1,10}$/.test(token) ? Number(token) : token,
    });
  }
  return entries.slice(-Math.max(1, limit));
}

/**
 * One entry as one short line: a UTC time of day, both pids, and the result. One line per entry
 * keeps it under the 300-character log cut.
 * @param {{ at: number, sourcePid: number, pid: number, status: number | string }} entry
 * @returns {string}
 */
export function formatProcessEnd({ at, sourcePid, pid, status }) {
  const time = new Date(at).toISOString().slice(11, 23);
  const result =
    typeof status === "number"
      ? `exit ${status}`
      : status === "requested"
        ? "kill requested"
        : `error ${status}`;
  return `${time} from pid ${sourcePid} target pid ${pid} ${result}`;
}
