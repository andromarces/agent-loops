// The `agent-loop body-diff` command (ADR 0260). It compares two files as latin1 bytes with line
// endings included, and prints each changed line as a JSON-quoted `-` or `+` line.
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

// Writes the lines to stdout in one latin1 write, one byte per character. A failed write is
// ignored: the exit code already reports a difference.
async function print(lines) {
  // A failed write also raises a stream 'error' event, which crashes the process when unheard.
  const ignore = () => {};
  process.stdout.on("error", ignore);
  const text = lines.map((line) => `${line}\n`).join("");
  await new Promise((resolve) => process.stdout.write(text, "latin1", resolve));
  await new Promise((resolve) => setImmediate(resolve));
  process.stdout.off("error", ignore);
}

/**
 * Compares two texts as latin1 byte strings and prints each changed line in file order, with
 * removed lines before added lines within one change. After the common first and last lines are
 * trimmed, a span of more than 4096 removed and added lines prints every removed line and then
 * every added line, including equal lines, to bound the diff memory. The output shows a carriage
 * return as `\r`. Apart from the JSON escapes, the printed bytes of a line are the bytes that the
 * file holds. Resolves to 0 only for equal texts and 1 when they differ, also when stdout is closed.
 */
export async function compareBodyTexts(firstText, editedText) {
  const x = lines(firstText);
  const y = lines(editedText);
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  let j = 0;
  while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  const removed = x.slice(i, x.length - j);
  const added = y.slice(i, y.length - j);
  if (removed.length === 0 && added.length === 0) return 0;
  // util.diff marks an entry 1 for a removed line, -1 for an added line, and 0 for an equal one.
  const changes =
    removed.length + added.length > BODY_DIFF_SPAN_LINE_LIMIT
      ? [...removed.map((line) => [1, line]), ...added.map((line) => [-1, line])]
      : diff(removed, added).filter(([code]) => code !== 0);
  await print(changes.map(([code, line]) => (code === 1 ? "-" : "+") + JSON.stringify(line)));
  return 1;
}

/**
 * Compares the two files of the argument vector and prints each changed line in file order, with
 * removed lines before added lines within one change. The output shows a carriage return as
 * `\r`. Resolves to 0 only for equal files, 64 for a wrong argument count, and 1 when a file
 * cannot be read or the files differ, also when stdout is closed.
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
  return compareBodyTexts(firstText, editedText);
}
