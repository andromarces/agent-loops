import { appendFileSync, closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { errorLine } from "./error-message.mjs";
import { logWarn } from "./log.mjs";

/**
 * The environment variable that names the file where the test-slot wrapper records the intervals
 * in which it held a slot. The runtime sets it for each child turn, and reads the file after the
 * turn (ADR 0207). The name holds no `KEY`, `SECRET`, or `TOKEN`, so the Codex default shell
 * environment policy keeps it.
 */
export const SLOT_LOG_ENV = "AGENT_LOOP_TEST_SLOT_LOG";
// The file name inside the turn temporary directory that the runtime owns.
export const SLOT_LOG_FILE = "test-slot-intervals.log";
// A child can write the file, so a read stays bounded whatever it holds.
const MAX_LOG_BYTES = 64 * 1024;
// One record is at most this many bytes; a longer line is a malformed record and is skipped.
const MAX_LINE_BYTES = 4096;

/** The child-turn environment entry that names the slot log file under `dir`. */
export const slotLogEnv = (dir) => ({ [SLOT_LOG_ENV]: join(dir, SLOT_LOG_FILE) });

/**
 * Appends one `{ start, end }` interval in milliseconds to the slot log that `env` names, or
 * writes nothing when the variable is unset. A write failure warns and never throws, so logging
 * changes neither the wrapper exit code nor its behavior.
 */
export function recordSlotInterval({ start, end }, env = process.env) {
  const file = env[SLOT_LOG_ENV];
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({ start, end })}\n`);
  } catch (err) {
    logWarn(`test slot log not written: ${errorLine(err)}`);
  }
}

/**
 * The intervals of a slot log text, in file order. A line that is not a `{ start, end }` object
 * with two finite numbers and `end >= start` is skipped, so a partial write or a foreign line
 * changes no interval.
 * @returns {{ start: number, end: number }[]}
 */
export function parseSlotIntervals(text) {
  const intervals = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.length === 0 || line.length > MAX_LINE_BYTES) continue;
    try {
      const value = JSON.parse(line);
      if (
        Number.isFinite(value?.start) &&
        Number.isFinite(value?.end) &&
        value.end >= value.start
      ) {
        intervals.push({ start: value.start, end: value.end });
      }
    } catch {}
  }
  return intervals;
}

/**
 * Reads a slot log up to `MAX_LOG_BYTES`, or "" when the file is missing or unreadable. A read
 * failure warns and returns "", so it never changes a turn. `file` is undefined when the turn
 * received no private temporary directory.
 */
export async function readSlotLog(file) {
  if (!file) return "";
  let fd;
  try {
    fd = openSync(file, "r");
    const { size } = statSync(file);
    const length = Math.min(size, MAX_LOG_BYTES);
    const buffer = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const read = readSync(fd, buffer, total, length - total, total);
      if (read === 0) break;
      total += read;
    }
    return buffer.subarray(0, total).toString("utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") {
      logWarn(`test slot log not read: ${errorLine(err)}`);
    }
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}
