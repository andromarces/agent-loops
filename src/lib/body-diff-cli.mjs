// The `agent-loop body-diff` command (ADR 0260). It compares two files as latin1 bytes.
// Line endings stay in the compared lines, and each changed line prints with a JSON-quoted sign.
import { readFileSync } from "node:fs";
import { diff } from "node:util";
import { logError } from "./log.mjs";

const BODY_DIFF_USAGE_EXIT = 64;
const BODY_DIFF_FAILURE_EXIT = 1;
// known-limit: util.diff keeps a quadratic trace. A span above this line count can need
// gigabytes and run out of memory, so the command prints the whole span, all removed lines
// first and then all added lines, including equal lines.
const BODY_DIFF_SPAN_LINE_LIMIT = 4096;

// Lines as the body compare pairs them: the line ending stays, and a trailing newline leaves no
// extra empty line.
function lines(text) {
  const value = text.split(/(?<=\n)/);
  if (value[value.length - 1] === "") value.pop();
  return value;
}

// Writes lines to stdout as one latin1 write and returns false on a failed write.
// An aborted signal ends the wait so the caller can exit.
// The error listener stays until the pending write settles, so a late EPIPE cannot crash the process.
async function print(lines, signal) {
  if (signal?.aborted) return false;
  let failed = false;
  let aborted = false;
  let writeSettled = false;
  let removeScheduled = false;
  const onError = () => {
    failed = true;
  };
  process.stdout.on("error", onError);
  const remove = () => process.stdout.off("error", onError);
  const scheduleRemove = () => {
    if (removeScheduled) return;
    removeScheduled = true;
    setImmediate(remove);
  };
  let onAbort = null;
  try {
    const text = lines.map((line) => `${line}\n`).join("");
    await new Promise((resolve) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (error) failed = true;
        resolve();
      };
      if (signal) {
        onAbort = () => {
          aborted = true;
          finish();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      process.stdout.write(text, "latin1", (error) => {
        writeSettled = true;
        if (error) failed = true;
        scheduleRemove();
        finish(error);
      });
    });
    await new Promise((resolve) => setImmediate(resolve));
    return !failed && !aborted;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    if (writeSettled) scheduleRemove();
  }
}

/**
 * Compares two latin1 texts and prints each changed line in file order.
 * Removed lines come before added lines within one change.
 * The output shows a carriage return as `\r`, and bytes match the file bytes.
 * A span over 4096 removed and added lines prints every removed line, then every added line.
 * Resolves to `{ code, printed }`, where `code` is 0 for equal texts and 1 for different texts.
 * `printed` is false when stdout rejected the write or a signal ended the wait.
 */
export async function compareBodyTexts(firstText, editedText, signal = null) {
  const x = lines(firstText);
  const y = lines(editedText);
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  let j = 0;
  while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  const removed = x.slice(i, x.length - j);
  const added = y.slice(i, y.length - j);
  if (removed.length === 0 && added.length === 0) return { code: 0, printed: true };
  // util.diff marks an entry 1 for a removed line, -1 for an added line, and 0 for an equal one.
  const changes =
    removed.length + added.length > BODY_DIFF_SPAN_LINE_LIMIT
      ? [...removed.map((line) => [1, line]), ...added.map((line) => [-1, line])]
      : diff(removed, added).filter(([code]) => code !== 0);
  const printed = await print(
    changes.map(([code, line]) => (code === 1 ? "-" : "+") + JSON.stringify(line)),
    signal,
  );
  return { code: 1, printed };
}

/**
 * Compares the two files of the argument vector and prints changed lines in file order.
 * The output shows a carriage return as `\r`.
 * Resolves to 0 for equal files, 64 for a wrong argument count, and 1 on a read failure or difference.
 * A closed stdout stays ignored, so the exit code still reports the difference.
 */
export async function runBodyDiff(argv) {
  if (argv.length !== 2) {
    logError("body-diff needs exactly two files: <first file> <edited file>.");
    return BODY_DIFF_USAGE_EXIT;
  }
  const [first, edited] = argv;
  let firstText;
  let editedText;
  try {
    firstText = readFileSync(first, "latin1");
  } catch (err) {
    logError(`body-diff cannot read "${first}": ${err?.message ?? err}`);
    return BODY_DIFF_FAILURE_EXIT;
  }
  try {
    editedText = readFileSync(edited, "latin1");
  } catch (err) {
    logError(`body-diff cannot read "${edited}": ${err?.message ?? err}`);
    return BODY_DIFF_FAILURE_EXIT;
  }
  return (await compareBodyTexts(firstText, editedText)).code;
}
