import { appendFileSync } from "node:fs";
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
