// The `agent-loop body-diff` command (ADR 0260). It compares two files as latin1 bytes.
// Line endings stay in the compared lines, and each changed line prints with a JSON-quoted sign.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { diff } from "node:util";
import { logError, logWarn } from "./log.mjs";
import { envSpellings } from "./program-lookup.mjs";

const BODY_DIFF_USAGE_EXIT = 64;
const BODY_DIFF_FAILURE_EXIT = 1;
// known-limit: util.diff keeps a quadratic trace. A span above this line count can need
// gigabytes and run out of memory, so the command prints the whole span, all removed lines
// first and then all added lines, including equal lines.
const BODY_DIFF_SPAN_LINE_LIMIT = 4096;
// STATUS_CONTROL_C_EXIT, the exit code of a Windows process that a console Ctrl+C ended.
const WINDOWS_CTRL_C_EXIT = 3221225786;
const PRINT_CHILD_END_WAIT_MS = 5000;
// Reads stdin to its end, then writes those bytes to stdout. A write error sets exit code 1.
const PRINT_CHILD_SCRIPT = `
const chunks = [];
const fail = () => { process.exitCode = 1; };
process.stdout.on("error", fail);
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  process.stdout.write(Buffer.concat(chunks), (error) => error && fail());
});
`;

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

// Copies the environment without the inherited NODE_OPTIONS value and a non-empty OPENSSL_CONF.
// Each can load code that writes to stdout.
function printChildEnv() {
  const env = { ...process.env };
  for (const name of envSpellings(env, "NODE_OPTIONS")) delete env[name];
  // An empty value names no configuration file.
  for (const name of envSpellings(env, "OPENSSL_CONF")) if (env[name]) delete env[name];
  return env;
}

/**
 * Sends the text that `print` writes to a Node child process that inherits stdout.
 * A signal that is aborted at the call starts no child.
 * The caller must not touch `process.stdout` while the child runs.
 * An abort during the run requests the end of the child and starts a 5-second timer that also ends
 * the wait.
 * `onInterrupt` runs for an observed exit code of 3221225786 or an observed SIGINT end.
 * Resolves to true for an observed child exit 0, and to false otherwise.
 */
export async function printInChild(lines, signal, { spawn: spawnChild = spawn, onInterrupt } = {}) {
  if (signal?.aborted) return false;
  const bytes = Buffer.from(lines.map((line) => `${line}\n`).join(""), "latin1");
  let child;
  try {
    child = spawnChild(process.execPath, ["-e", PRINT_CHILD_SCRIPT], {
      env: printChildEnv(),
      stdio: ["pipe", "inherit", "ignore"],
    });
  } catch {
    return false;
  }
  let onAbort = null;
  let timer = null;
  const end = await new Promise((resolve) => {
    child.on("exit", (code, exitSignal) => resolve({ code, signal: exitSignal }));
    // An error with no PID is a failed start, so the wait ends here.
    child.on("error", () => {
      if (child.pid === undefined) resolve({ code: null });
    });
    // Ignores a stdin error, because the exit, a failed start, or the timer gives the result.
    child.stdin?.on("error", () => {});
    onAbort = () => {
      child.kill();
      timer = setTimeout(() => {
        logWarn(`diff print child ${child.pid}: no exit seen 5 seconds after the kill request`);
        child.stdin?.destroy();
        child.unref();
        resolve({ code: null });
      }, PRINT_CHILD_END_WAIT_MS);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin?.end(bytes);
  });
  signal?.removeEventListener("abort", onAbort);
  clearTimeout(timer);
  const interrupted = end.code === WINDOWS_CTRL_C_EXIT || end.signal === "SIGINT";
  if (interrupted) onInterrupt?.();
  return end.code === 0;
}

/**
 * Compares two latin1 texts and prints each changed line in file order.
 * Removed lines come before added lines within one change.
 * The output shows a carriage return as `\r`, and bytes match the file bytes.
 * A span over 4096 removed and added lines prints every removed line, then every added line.
 * Resolves to `{ code, printed }`, where `code` is 0 for equal texts and 1 for different texts.
 * `write` prints the lines. For different texts, `printed` is the result of `write`.
 */
export async function compareBodyTexts(firstText, editedText, signal = null, write = print) {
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
  const printed = await write(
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
