// The `agent-loop body-lock` command (ADR 0208, ADR 0238, ADR 0271, ADR 0321, ADR 0335, ADR 0388, ADR 0432).
// It parses one repository and number and takes the machine-wide body lock.
// It runs a command, appends lines, reads the body, or replaces the body itself.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { compareBodyTexts, printInChild } from "./body-diff-cli.mjs";
import { runGh } from "./checks/gh-api.mjs";
import { killLiveTrees } from "./exec-tree.mjs";
import { execBounded } from "./exec.mjs";
import { isJsonObject, tryParseJson } from "./json.mjs";
import { logError, logInfo, logWarn, setLogsToStderr } from "./log.mjs";
import { DEFAULT_BODY_LOCK_WAIT_SECONDS, holdBodyLock } from "./body-lock.mjs";
import { usageError, waitSeconds } from "./test-slot.mjs";
import { NO_SYSTEM_SHELL, startUserCommand } from "./user-command.mjs";

const BODY_LOCK_USAGE_EXIT = 64;
const BODY_LOCK_TIMEOUT_EXIT = 75;

const BODY_LOCK_HELP = `
Usage:

  agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] [--kind issue|pr] [--] "<command>"
  agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] [--kind issue|pr] -- <executable> <argument> [<argument>...]
  agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] --append <line> [--append <line> ...] [--kind issue|pr]
  agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] --append-file <path> [--append <line> ...] [--kind issue|pr]
  agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] [--kind issue|pr] --read <file>
  agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] [--kind issue|pr] --replace <first file> <edited file>

Runs a command only while this process holds the machine-wide exclusive lock of
one issue or pull request body. Workers of concurrent loops on this machine
that edit the same body take the same lock, so one write cannot drop the lines
that another added. The caller puts its whole read, edit, compare, write, and
re-read of the body in that one command, for example a scratch script outside
the repository.

The append form does that edit in this command for an append-only change. It
reads the body, appends every given line that the body does not already hold,
writes it with --body-file, re-reads it, and verifies the result. When every
non-empty row is already present it writes nothing. A failed, empty, or
unparseable first read writes nothing. A failed or empty re-read restores nothing
and writes nothing more. A valid re-read restores only the missing lines and
reports each one. A cancel at any phase, including the body-file preparation, exits 130,
starts no further call, and reports no success; the write that already ran can
stay. The append form takes no command after --.

For a line that holds shell characters, write the lines to a file and pass it
with --append-file <path>. The file holds one line per row, and a shell does
not expand its rows.

In that file, an empty row is a separator: one blank line. It is written only
with the next non-empty row, and it adds no second blank line. The re-read check
compares the non-empty appended rows, so a restore can leave out a separator.

Use the read form to write the live body as UTF-8 to <file>, with no added line
break. It replaces an existing file, as a shell redirect does. A failed, empty, or
unparseable read exits 1 and writes no file. A failed file write exits 1 with a
message. The read, replace, append, and command forms are mutually exclusive. The
read and replace forms are separate calls, and each takes the lock for itself.

Use the replace form to write an edited body under the lock. Read both files before
the lock, and refuse two paths to one file with equal device and inode when both
inodes are nonzero. A bad path, invalid UTF-8, an empty first file, or an empty or
whitespace-only edited file exits 64. The command reads the live body and exits 1 without writing
when it differs from <first file>. It writes nothing and exits 0 when the live body
and <edited file> both equal <first file>. It prints the changed lines in body-diff
format, writes with --body-file, and reads back.

A failed diff print writes nothing and exits 1. A read-back equal to the edited body
exits 0. A failed, empty, or unparseable read-back exits 1 and restores nothing.

A valid different read-back exits 1 and writes nothing when it equals the first body. It
writes the first body back only when CRLF and final line breaks normalize equal. That
write is not read again, so read the body again. A failed restore write is reported and
never claims a restore. Otherwise it restores nothing and tells you to read the body
again.

The lock covers only writers on this machine that take it. A human edit or an
edit from another machine takes no lock and still races.

One argument after -- is a shell string, run through the platform shell
(/bin/sh -c, or cmd.exe on Windows) in the current directory, as --test-cmd runs
its command. Quote it as one argument for the calling shell. Two or more
arguments after -- form an argument vector, spawned without a shell, so no shell
quoting applies. On Windows the vector must start with a real executable such as
node, not a .cmd or .bat shim such as pnpm. stdout and stderr pass through, and a
piped or redirected stdin passes through to the command. A terminal stdin is
closed, so a command that leads its own process group on POSIX cannot stop on a
terminal read (SIGTTIN).

Options:

  --repo <owner>/<repo>  Repository that holds the body. Required.
  --number <n>           Issue or pull request number. Required. A positive integer.
  --append <line>        One line to append. Repeat for more lines. A value that
                         holds a line break, is empty, or names another option of
                         this command is refused. With --append, no command runs,
                         and every given line that the body already holds is
                         skipped.
  --append-file <path>   Read the lines to append from a UTF-8 file, one line per
                         row. Every row is literal text, even a row such as
                         --kind. One final line ending adds no row. LF and CRLF
                         row endings are accepted, and a leading byte order mark
                         is dropped. Use it for a line that holds
                         shell characters, such as backticks or a dollar sign. It
                         is accepted once, and it combines with --append; the
                         --append lines come first. A missing, unreadable, or
                         empty file, invalid UTF-8, a bare carriage return, and
                         an empty row with no non-empty row directly after it
                         are usage errors before any lock or read.
  --read <file>          Write the live body as UTF-8 to <file> and exit. It replaces
                         an existing file with no added line break. The read form
                         takes no command after -- and no append flag.
  --replace <first file> <edited file>
                         Replace the live body with <edited file> under the lock. It
                         refuses when <first file> differs from the live body, and it
                         prints the changed lines in body-diff format. Two paths to
                         one file with equal device and inode are refused when both
                         inodes are nonzero.
  --kind issue|pr        Body kind for the read, replace, append, and append-file
                         forms. Defaults to issue. A pull request uses gh pr view and
                         gh pr edit. The command form accepts the flag and does not
                         use it.
  --wait <seconds>       Wait bound for the lock, not an exact maximum. Defaults to
                         __WAIT_DEFAULT__. 0 is one attempt: run if the lock is free
                         now, else exit 75 at once. Env: AGENT_LOOP_BODY_LOCK_WAIT.
  -h, --help             Print this help.

A flag wins over its env, and an env value is read only when its flag is absent.
An empty env value counts as unset, and an invalid one is a usage error.
--wait also accepts --wait=<seconds>, and the other value flags take their
inline form too.

The lock is a lock file under <os tmpdir>/agent-loops/body-locks (env
AGENT_LOOP_BODY_LOCKS_ROOT overrides the directory), with a name derived from
the repository and number. The repository is lowercased first, because GitHub
owner and repository names are case-insensitive. The parent pins the absolute
root before a turn directory exists, and a relative value resolves against the
parent's OS temp directory, so every work tree and child turn of one machine
shares one root. A lock whose owner process is gone is reclaimed. The directory is not per user: where the OS temp directory is shared
between users, as /tmp on Linux, set AGENT_LOOP_BODY_LOCKS_ROOT to a directory
per user.

Each body writes one event log beside its lock file: <lock hash>.events.log,
with one rotation file <lock hash>.events.log.1. The log holds one JSON line per
event. The event values are "acquired" (after the lock is won), "releasing"
(while held, after this holder's nonce is confirmed), "released" (after the lock
file is removed, even when a later claim cleanup throws), "release-failed" (when
the removal throws and the lock file stays, or the owner record cannot be read),
"release-refused" (when the owner record holds another nonce),
"stale-owner-removing" (by the waiter that unlinks a stale file, before the
unlink), and "wait-bound-reached" (when the wait bound ends with no lock). A
release-failed line holds reason "remove-error" or "owner-unreadable". A line
holds the ISO time, event, repository and number, pid, process start time, lock
nonce, remover pid (null except for a stale-owner removal), and reason (null
except for a release-failed line); it holds no body text, no command text, and
no environment value, and it identifies the body-lock process by pid, start
time, and nonce. Rotation runs only on a write made while the holder holds the
lock; every other event only appends. At 1 MiB the file rotates once, so lines
written outside the lock can grow it past 1 MiB until the next held write
rotates it. A failed log write warns and never changes the lock result, the exit
code, or the command; a missing line is not evidence of a fault. A write is
synchronous, so a slow filesystem can delay the lock by one append.

A release writes one stderr line for the outcome the log records: an info line
only after a confirmed removal; a warn that names an unconfirmed removal when
the guarded re-read cannot confirm it; a warn that names an unreadable owner
record when the owner cannot be read; and the another-owner warn when the owner
record holds another nonce. A failed removal throws as before. A throw after a reported
removal prints the released line first, then rethrows the same error.

No attempt starts at or after the bound. One attempt in progress can finish past
it. The command never runs after a timeout, and a lock won at or after the bound
is freed unused.

A command that calls body-lock again for the same body waits for the lock that
its own outer call holds. SIGINT or SIGTERM requests the end of child processes,
then frees the lock. A release removes the lock only while the lock still holds
this acquisition's owner record.

Exit codes:

  <command's code>     The command ran. A command ended by a signal gives 128 + the signal number.
  64                   Usage error. The command did not run.
  75                   No lock was won within the wait bound. The command did not run.
  130, 143             SIGINT or SIGTERM reached the wrapper.
  1                    An append, read, or replace read, write, or re-read failed, or
                       any other wrapper failure, such as an unwritable lock directory.
`
  .trim()
  .replace("__WAIT_DEFAULT__", String(DEFAULT_BODY_LOCK_WAIT_SECONDS));

// A value of --append, --read, or --replace that names another option of this command is a
// usage error before any read. The same applies to an empty value. A line such as a checklist item stays a line.
const BODY_LOCK_OPTION_VALUE =
  /^(?:--(?:repo|number|wait|append-file|append|kind|help|read|replace)(?:=.*)?|-h|--)$/;

/**
 * Two or more arguments after `--` form an argument vector, returned as `command` and `args`, and one argument keeps the shell-string form as `command` alone.
 * Repeated `--append` values and one `--append-file` path select the append form.
 * `--read <path>` and `--replace <first> <edited>` select their forms, and the four forms are mutually exclusive.
 * A flag wins over its env, which is read only when absent, and an empty env counts as unset.
 * Throws an error with `usage: true` on an invalid value that applies.
 * @returns {{ help: true } | { repo: string, number: number, waitSeconds: number, command: string, args?: string[] } | { repo: string, number: number, waitSeconds: number, append: string[], appendFile?: string, kind: "issue" | "pr" } | { repo: string, number: number, waitSeconds: number, read: string, kind: "issue" | "pr" } | { repo: string, number: number, waitSeconds: number, replace: { first: string, edited: string }, kind: "issue" | "pr" }}
 */
export function parseBodyLockArgs(argv, env = process.env) {
  let repo = null;
  let number = null;
  let wait = null;
  let append = null;
  let appendFile = null;
  let read = null;
  let replace = null;
  let kind = null;
  let rest = [];
  let afterSeparator = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { help: true };
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === "--replace") {
      if (eq !== -1) {
        throw usageError("--replace takes two separate paths, not an inline value.");
      }
      if (replace !== null) {
        throw usageError("--replace is accepted once.");
      }
      const first = argv[++i];
      const edited = argv[++i];
      if (first === undefined || edited === undefined) {
        throw usageError("--replace needs two paths: <first file> <edited file>.");
      }
      if (first === "" || edited === "") {
        throw usageError("--replace needs two non-empty paths.");
      }
      if (BODY_LOCK_OPTION_VALUE.test(first) || BODY_LOCK_OPTION_VALUE.test(edited)) {
        throw usageError("--replace paths must not name a body-lock option.");
      }
      replace = { first, edited };
      continue;
    }
    if (flag === "--read") {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "") {
        throw usageError("--read needs a non-empty path.");
      }
      if (BODY_LOCK_OPTION_VALUE.test(value)) {
        throw usageError("--read path must not name a body-lock option.");
      }
      if (read !== null) {
        throw usageError("--read is accepted once.");
      }
      read = value;
      continue;
    }
    if (
      flag === "--repo" ||
      flag === "--number" ||
      flag === "--wait" ||
      flag === "--append" ||
      flag === "--append-file" ||
      flag === "--kind"
    ) {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined) {
        throw usageError(`${flag} needs a value.`);
      }
      if (flag === "--repo") {
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
          throw usageError(`--repo must be <owner>/<repo>, got "${value}".`);
        }
        repo = value;
      } else if (flag === "--number") {
        const parsed = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
          throw usageError(`--number must be a positive integer, got "${value}".`);
        }
        number = parsed;
      } else if (flag === "--append") {
        if (/[\r\n]/.test(value)) {
          throw usageError("--append takes one line with no line break.");
        }
        if (value === "" || BODY_LOCK_OPTION_VALUE.test(value)) {
          throw usageError(`${flag} needs one line that is not a command flag or an empty value.`);
        }
        (append ??= []).push(value);
      } else if (flag === "--append-file") {
        if (value === "") {
          throw usageError(`${flag} needs a non-empty path.`);
        }
        if (appendFile !== null) {
          throw usageError("--append-file is accepted once.");
        }
        appendFile = value;
      } else if (flag === "--kind") {
        if (value !== "issue" && value !== "pr") {
          throw usageError(`--kind must be issue or pr, got "${value}".`);
        }
        kind = value;
      } else {
        wait = waitSeconds(value, flag);
      }
      continue;
    }
    if (arg !== "--" && arg.startsWith("-")) {
      throw usageError(`Unknown option ${arg}.`);
    }
    afterSeparator = arg === "--";
    rest = argv.slice(afterSeparator ? i + 1 : i);
    break;
  }
  const forms = [
    append !== null || appendFile !== null ? "append" : null,
    read !== null ? "read" : null,
    replace !== null ? "replace" : null,
    rest.length > 0 || afterSeparator ? "command" : null,
  ].filter(Boolean);
  if (forms.length > 1) {
    throw usageError("The read, replace, append, and command forms are mutually exclusive.");
  }
  if (append !== null || appendFile !== null) {
    if (repo === null) {
      throw usageError("--repo is required.");
    }
    if (number === null) {
      throw usageError("--number is required.");
    }
    if (rest.length > 0 || afterSeparator) {
      throw usageError("The append form takes no command after --.");
    }
    return {
      ...bodyLockOptions(env, wait),
      repo,
      number,
      append: append ?? [],
      ...(appendFile !== null ? { appendFile } : {}),
      kind: kind ?? "issue",
    };
  }
  if (read !== null || replace !== null) {
    if (repo === null) {
      throw usageError("--repo is required.");
    }
    if (number === null) {
      throw usageError("--number is required.");
    }
    return {
      ...bodyLockOptions(env, wait),
      repo,
      number,
      ...(read !== null ? { read } : { replace }),
      kind: kind ?? "issue",
    };
  }
  const commandForm =
    'Pass the command as one quoted argument, or as two or more arguments after "--" that run without a shell.';
  if (rest.length === 0 || rest[0].trim() === "") {
    throw usageError(commandForm);
  }
  if (repo === null) {
    throw usageError("--repo is required.");
  }
  if (number === null) {
    throw usageError("--number is required.");
  }
  if (afterSeparator && rest.length >= 2) {
    return { ...bodyLockOptions(env, wait), repo, number, command: rest[0], args: rest.slice(1) };
  }
  if (rest.length !== 1) {
    throw usageError(commandForm);
  }
  return { ...bodyLockOptions(env, wait), repo, number, command: rest[0] };
}

/**
 * The wait bound: the flag value when not null, else its environment value, else the default.
 * Throws an error with `usage: true` on an invalid environment value that applies.
 * @returns {{ waitSeconds: number }}
 */
export function bodyLockOptions(env = process.env, wait = null) {
  wait ??= env.AGENT_LOOP_BODY_LOCK_WAIT
    ? waitSeconds(env.AGENT_LOOP_BODY_LOCK_WAIT, "AGENT_LOOP_BODY_LOCK_WAIT")
    : DEFAULT_BODY_LOCK_WAIT_SECONDS;
  return { waitSeconds: wait };
}

// Lines as the append mode compares them: the line ending is removed, and a trailing newline leaves
// no extra empty line.
function splitBodyLines(body) {
  const lines = body.split(/\r\n|\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Reads the `--append-file` rows: UTF-8 text, one line per row, with LF or CRLF endings and a
 * dropped leading byte order mark. Every row is literal text. Throws a usage error, before any
 * lock or `gh` call. It covers a missing or unreadable path, an empty file, invalid UTF-8,
 * a bare carriage return, or an empty row with no non-empty row directly after it. An accepted
 * empty row is a separator. A message names the path and the row number only.
 */
async function readAppendFileLines(path) {
  let bytes;
  try {
    bytes = await readFile(path);
  } catch {
    throw usageError(`--append-file path "${path}" cannot be read.`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw usageError(`--append-file file "${path}" is not valid UTF-8.`);
  }
  if (text === "") {
    throw usageError(`--append-file file "${path}" is empty.`);
  }
  const rows = splitBodyLines(text);
  rows.forEach((row, index) => {
    if (row === "" && !rows[index + 1]) {
      throw usageError(
        `--append-file file "${path}" row ${index + 1} is empty with no non-empty row directly after it, so it separates nothing.`,
      );
    }
    if (row.includes("\r")) {
      throw usageError(
        `--append-file file "${path}" row ${index + 1} holds a bare carriage return.`,
      );
    }
  });
  return rows;
}

// The body's own line ending. A body with no carriage return keeps LF.
function bodyLineEnding(body) {
  return body.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * The number of appended separators that a re-read still holds. A separator is an empty line of
 * `written` at or after index `firstAdded`, and its row is the next line of `written`. The re-read
 * is aligned with `written` by their longest common subsequence, and among the longest alignments
 * the one with the fewest separators counts. A separator cannot match an empty line when its row
 * occurs in the re-read and neither a copy of that row nor a line that `written` lacks follows the
 * empty line.
 */
function survivingSeparators(written, firstAdded, reread) {
  const isSeparator = (line, index) => index >= firstAdded && line === "";
  const total = written.filter(isSeparator).length;
  const unchanged =
    written.length === reread.length && written.every((line, index) => line === reread[index]);
  if (total === 0 || unchanged) return total;
  const known = new Set(written);
  const lastForeign = reread.findLastIndex((line) => !known.has(line));
  // A match scores `weight`, a separator match one less. `weight` exceeds the number of separators,
  // so the best score is matches * weight - separator matches.
  const weight = total + 1;
  const best = Array.from({ length: reread.length + 1 }, () => 0);
  // known-limit: time grows with the product of the line counts; a GitHub body holds 65536 characters.
  written.forEach((line, index) => {
    const separator = isSeparator(line, index);
    const score = separator ? weight - 1 : weight;
    const rowAt = separator ? reread.lastIndexOf(written[index + 1]) : -1;
    let diagonal = 0;
    for (let j = 1; j <= reread.length; j++) {
      const above = best[j];
      const restoredSpot = rowAt !== -1 && j - 1 > Math.max(rowAt, lastForeign);
      const matched = line === reread[j - 1] && !restoredSpot ? diagonal + score : 0;
      best[j] = Math.max(above, best[j - 1], matched);
      diagonal = above;
    }
  });
  const top = best[reread.length];
  return Math.ceil(top / weight) * weight - top;
}

// Every body-edit gh call passes here. A cancel during a preceding await starts no child.
async function sharedGh(gh, args, cwd, signal) {
  if (signal?.aborted) return { canceled: true };
  return gh(args, cwd, { signal });
}

// Reads one issue or pull request body as JSON. The reply body text never reaches a log line.
async function readSharedBody({ repo, number, kind, gh, signal, cwd }) {
  const verb = kind === "pr" ? "pr" : "issue";
  const result = await sharedGh(
    gh,
    [verb, "view", String(number), "--repo", repo, "--json", "body"],
    cwd,
    signal,
  );
  if (result.canceled) return { canceled: true };
  if (result.status !== 0) {
    return { error: `${verb} view exited ${result.status}` };
  }
  const parsed = tryParseJson(result.stdout ?? "");
  if (!isJsonObject(parsed) || typeof parsed.body !== "string") {
    return { error: "the reply did not parse as a JSON object with a body string" };
  }
  if (parsed.body.trim() === "") {
    return { error: "the reply body is empty" };
  }
  return { body: parsed.body };
}

// Writes one body through a temporary --body-file and removes the temporary folder.
// A cleanup failure warns and keeps the edit result.
async function writeSharedBody({ repo, number, kind, body, gh, signal, cwd }) {
  const dir = await mkdtemp(join(tmpdir(), "agent-loop-body-append-"));
  try {
    const file = join(dir, "body.txt");
    await writeFile(file, body, "utf8");
    const verb = kind === "pr" ? "pr" : "issue";
    const result = await sharedGh(
      gh,
      [verb, "edit", String(number), "--repo", repo, "--body-file", file],
      cwd,
      signal,
    );
    if (result.canceled) return { canceled: true };
    return { ok: result.status === 0, status: result.status };
  } finally {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      logWarn(`body temp cleanup failed for ${repo}#${number}: ${err?.message ?? err}`);
    }
  }
}

/**
 * Appends the given lines to one issue or pull request body under the caller's body lock: read,
 * append only the lines that the body does not already hold, write with `--body-file`, re-read,
 * verify every line, and restore only the missing lines from a valid re-read. An empty entry is a
 * separator of the next non-empty entry: it is written only with that entry, and not after a blank
 * line. The re-read check, a restore, and `missing` cover non-empty appended entries only, and the
 * count of the first-read lines leaves out the surviving appended separators. A no-op when every
 * non-empty line is present writes nothing. A failed, empty, or unparseable first read writes nothing; a
 * failed or empty re-read restores nothing and writes nothing more. The body's own line ending is
 * kept, and a log line never holds a body byte beyond the caller's own line text.
 * @returns {Promise<{ ok: boolean, missing: string[], restored: boolean }>}
 */
export async function appendSharedBody({
  repo,
  number,
  kind = "issue",
  lines,
  gh = runGh,
  signal = null,
  cwd = process.cwd(),
}) {
  logInfo(`body append started for ${repo}#${number}`);
  const canceled = () => {
    logInfo(`body append canceled for ${repo}#${number}; no further step`);
    return { ok: false, canceled: true, missing: [], restored: false };
  };
  const first = await readSharedBody({ repo, number, kind, gh, signal, cwd });
  if (signal?.aborted || first.canceled) return canceled();
  if (first.error) {
    logError(`append read failed for ${repo}#${number}: ${first.error}; wrote nothing`);
    return { ok: false, missing: [], restored: false };
  }
  const body = first.body;
  const bodyLines = splitBodyLines(body);
  const present = new Set(bodyLines);
  const missing = [];
  const added = [];
  let separator = false;
  for (const line of lines) {
    if (line === "") {
      separator = true;
      continue;
    }
    const separated = separator;
    separator = false;
    if (present.has(line) || missing.includes(line)) continue;
    if (separated && (added.at(-1) ?? bodyLines.at(-1)).trim() !== "") added.push("");
    added.push(line);
    missing.push(line);
  }
  if (missing.length === 0) {
    logInfo(`body append for ${repo}#${number} found every line present; wrote nothing`);
    return { ok: true, missing: [], restored: false };
  }

  const eol = bodyLineEnding(body);
  const endedWithEol = body.endsWith("\n");
  let next = body + (endedWithEol ? "" : eol) + added.map((line) => `${line}${eol}`).join("");
  if (!endedWithEol) next = next.slice(0, -eol.length);
  let write;
  if (signal?.aborted) return canceled();
  try {
    write = await writeSharedBody({ repo, number, kind, body: next, gh, signal, cwd });
  } catch (err) {
    if (signal?.aborted) return canceled();
    logError(`append write failed for ${repo}#${number}: ${err?.message ?? err}; wrote nothing`);
    return { ok: false, missing, restored: false };
  }
  if (signal?.aborted || write.canceled) return canceled();
  if (!write.ok) {
    logError(
      `append write failed for ${repo}#${number}: edit exited ${write.status}; wrote nothing more`,
    );
    return { ok: false, missing, restored: false };
  }
  logInfo(`body append wrote ${missing.length} line(s) to ${repo}#${number}; re-reading`);

  const second = await readSharedBody({ repo, number, kind, gh, signal, cwd });
  if (signal?.aborted || second.canceled) return canceled();
  if (second.error) {
    logError(
      `append re-read failed for ${repo}#${number}: ${second.error}; restored nothing and wrote nothing more`,
    );
    return { ok: false, missing, restored: false };
  }

  const rereadLines = splitBodyLines(second.body);
  const rereadCounts = new Map();
  for (const line of rereadLines) {
    rereadCounts.set(line, (rereadCounts.get(line) ?? 0) + 1);
  }
  // When the re-read holds the row of an appended separator, the separator matches no empty line
  // after both the last copy of that row and the last line that the written lines lack (ADR 0335).
  const separators = survivingSeparators([...bodyLines, ...added], bodyLines.length, rereadLines);
  if (separators > 0) rereadCounts.set("", rereadCounts.get("") - separators);
  const firstSeen = new Map();
  const lostFirst = [];
  splitBodyLines(body).forEach((line, index) => {
    const seen = (firstSeen.get(line) ?? 0) + 1;
    firstSeen.set(line, seen);
    if (seen > (rereadCounts.get(line) ?? 0)) lostFirst.push({ line, index });
  });
  for (const { index } of lostFirst) {
    logWarn(`append re-read is missing line ${index + 1} of the first read`);
  }
  const lostAppended = [];
  const appendedSeen = new Map();
  for (const line of missing) {
    const seen = (appendedSeen.get(line) ?? 0) + 1;
    appendedSeen.set(line, seen);
    if (seen > (rereadCounts.get(line) ?? 0)) lostAppended.push(line);
  }
  for (const line of lostAppended) {
    logWarn(`append re-read is missing the appended line: ${line}`);
  }
  const toRestore = [...lostFirst.map(({ line }) => line), ...lostAppended];
  if (toRestore.length === 0) {
    logInfo(`body append finished for ${repo}#${number}: every line is present`);
    return { ok: true, missing, restored: false };
  }

  if (signal?.aborted) return canceled();
  const restoreEol = eol;
  const restoreEndedWithEol = second.body.endsWith("\n");
  let restored = second.body + (restoreEndedWithEol ? "" : restoreEol);
  restored += toRestore.map((line) => `${line}${restoreEol}`).join("");
  // A last restored line that is empty exists only through its own line ending, so that ending stays.
  if (!restoreEndedWithEol && toRestore.at(-1) !== "") {
    restored = restored.slice(0, -restoreEol.length);
  }
  try {
    write = await writeSharedBody({ repo, number, kind, body: restored, gh, signal, cwd });
  } catch (err) {
    if (signal?.aborted) return canceled();
    logError(
      `append restore write failed for ${repo}#${number}: ${err?.message ?? err}; restored nothing`,
    );
    return { ok: false, missing, restored: false };
  }
  if (signal?.aborted || write.canceled) return canceled();
  if (!write.ok) {
    logError(
      `append restore write failed for ${repo}#${number}: edit exited ${write.status}; restored nothing`,
    );
    return { ok: false, missing, restored: false };
  }
  logInfo(
    `body append finished for ${repo}#${number}: restored ${toRestore.length} missing line(s)`,
  );
  return { ok: true, missing, restored: true };
}

// Decodes one replace input file as UTF-8 without dropping a leading byte order mark. A read
// failure or invalid UTF-8 is a usage error before any lock or gh call.
async function readReplaceInputFile(path) {
  let bytes;
  try {
    bytes = await readFile(path);
  } catch {
    throw usageError(`--replace path "${path}" cannot be read.`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw usageError(`--replace file "${path}" is not valid UTF-8.`);
  }
}

/**
 * Reads both replace files before the lock.
 * The first body is the body that the worker read, and the edited body is the intended new body.
 * An empty first file and an empty or whitespace-only edited file are usage errors.
 * Same-file detection uses `stat` with `bigint: true` on `dev` and `ino`, refusing only when both `ino` values are nonzero and `dev` and `ino` match.
 * Throws an error with `usage: true`; a message names no body text.
 */
export async function readReplaceInputs({ first, edited }) {
  const firstBody = await readReplaceInputFile(first);
  if (firstBody === "") {
    throw usageError(`--replace first file "${first}" is empty.`);
  }
  const editedBody = await readReplaceInputFile(edited);
  if (editedBody.trim() === "") {
    throw usageError(`--replace edited file "${edited}" is empty or whitespace-only.`);
  }
  let firstStat;
  let editedStat;
  try {
    [firstStat, editedStat] = await Promise.all([
      stat(first, { bigint: true }),
      stat(edited, { bigint: true }),
    ]);
  } catch {
    throw usageError(`--replace paths "${first}" and "${edited}" cannot be read.`);
  }
  // Either ino 0 refuses nothing. With one file twice, the live body either equals it and nothing is written, or differs and replace refuses.
  const sameFile =
    firstStat.ino !== 0n &&
    editedStat.ino !== 0n &&
    firstStat.dev === editedStat.dev &&
    firstStat.ino === editedStat.ino;
  if (sameFile) {
    throw usageError("--replace needs two different files; an edit in place loses the first read.");
  }
  return { firstBody, editedBody };
}

// Compares two body texts after CRLF becomes LF and final line breaks go.
function normalizeForRestore(body) {
  return body.replace(/\r\n/g, "\n").replace(/\n+$/, "");
}

/**
 * Reads one issue or pull request body under the lock and writes its exact text as UTF-8 to a
 * file, with no added line break. It replaces an existing file. A failed, empty, or unparseable
 * read exits 1, writes no file, and leaves an existing file unchanged. A failed file write exits 1.
 * @returns {Promise<{ ok: boolean, canceled?: boolean }>}
 */
export async function readSharedBodyToFile({
  repo,
  number,
  kind = "issue",
  file,
  gh = runGh,
  signal = null,
  cwd = process.cwd(),
}) {
  logInfo(`body read started for ${repo}#${number}`);
  const canceled = () => {
    logInfo(`body read canceled for ${repo}#${number}; no further step`);
    return { ok: false, canceled: true };
  };
  const first = await readSharedBody({ repo, number, kind, gh, signal, cwd });
  if (signal?.aborted || first.canceled) return canceled();
  if (first.error) {
    logError(`read failed for ${repo}#${number}: ${first.error}; wrote no file`);
    return { ok: false };
  }
  if (signal?.aborted) return canceled();
  try {
    await writeFile(file, first.body, "utf8");
  } catch (err) {
    logError(`body read write failed for ${repo}#${number}: ${err?.message ?? err}`);
    return { ok: false };
  }
  if (signal?.aborted) return canceled();
  logInfo(`body read finished for ${repo}#${number}`);
  return { ok: true };
}

/**
 * Replaces one issue or pull request body with `edited` under the caller's body lock.
 * Writes `edited` only when the live body equals `first`, and prints the changed lines before that write.
 * `ok` is true when the read-back equals `edited`, or with no write when all three bodies are equal.
 * A failed, empty, or unparseable read-back restores nothing.
 * A read-back that equals `edited` apart from CRLF and final line breaks attempts to send `first` back unless it already equals `first` or is canceled.
 * Every other read-back that differs restores nothing.
 * @returns {Promise<{ ok: boolean, restored?: boolean, canceled?: boolean }>}
 */
export async function replaceSharedBody({
  repo,
  number,
  kind = "issue",
  first,
  edited,
  gh = runGh,
  signal = null,
  cwd = process.cwd(),
  print,
}) {
  logInfo(`body replace started for ${repo}#${number}`);
  const canceled = () => {
    logInfo(`body replace canceled for ${repo}#${number}; no further step`);
    return { ok: false, canceled: true };
  };
  const firstRead = await readSharedBody({ repo, number, kind, gh, signal, cwd });
  if (signal?.aborted || firstRead.canceled) return canceled();
  if (firstRead.error) {
    logError(`replace read failed for ${repo}#${number}: ${firstRead.error}; wrote nothing`);
    return { ok: false };
  }
  if (firstRead.body !== first) {
    logError(
      `body replace refused for ${repo}#${number}: the live body differs from the first file; read the body again and apply the edit again; wrote nothing`,
    );
    return { ok: false };
  }
  if (edited === first) {
    logInfo(
      `body replace for ${repo}#${number}: the edited body equals the live body; wrote nothing`,
    );
    return { ok: true };
  }
  if (signal?.aborted) return canceled();
  const firstLatin1 = Buffer.from(first, "utf8").toString("latin1");
  const editedLatin1 = Buffer.from(edited, "utf8").toString("latin1");
  const diff = await compareBodyTexts(firstLatin1, editedLatin1, signal, print);
  if (signal?.aborted) return canceled();
  if (!diff.printed) {
    logError(`replace diff print failed for ${repo}#${number}; wrote nothing`);
    return { ok: false };
  }
  let write;
  try {
    write = await writeSharedBody({ repo, number, kind, body: edited, gh, signal, cwd });
  } catch (err) {
    if (signal?.aborted) return canceled();
    logError(`replace write failed for ${repo}#${number}: ${err?.message ?? err}; wrote nothing`);
    return { ok: false };
  }
  if (signal?.aborted || write.canceled) return canceled();
  if (!write.ok) {
    logError(
      `replace write failed for ${repo}#${number}: edit exited ${write.status}; wrote nothing more`,
    );
    return { ok: false };
  }
  logInfo(`body replace wrote the edited body to ${repo}#${number}; re-reading`);

  const second = await readSharedBody({ repo, number, kind, gh, signal, cwd });
  if (signal?.aborted || second.canceled) return canceled();
  if (second.error) {
    logError(
      `replace re-read failed for ${repo}#${number}: ${second.error}; restored nothing and wrote nothing more`,
    );
    return { ok: false };
  }
  const reread = second.body;
  if (reread === edited) {
    logInfo(`body replace finished for ${repo}#${number}`);
    return { ok: true };
  }
  if (reread === first) {
    logWarn(
      `body replace re-read for ${repo}#${number}: the first body is already live; wrote nothing more`,
    );
    return { ok: false };
  }
  if (normalizeForRestore(reread) === normalizeForRestore(edited)) {
    if (signal?.aborted) return canceled();
    let restore;
    try {
      restore = await writeSharedBody({ repo, number, kind, body: first, gh, signal, cwd });
    } catch (err) {
      if (signal?.aborted) return canceled();
      logError(
        `replace restore write failed for ${repo}#${number}: ${err?.message ?? err}; restored nothing`,
      );
      return { ok: false };
    }
    if (signal?.aborted || restore.canceled) return canceled();
    if (!restore.ok) {
      logError(
        `replace restore write failed for ${repo}#${number}: edit exited ${restore.status}; restored nothing`,
      );
      return { ok: false };
    }
    logWarn(
      `body replace restore sent the first body for ${repo}#${number}; the body was not read again; read the body again`,
    );
    return { ok: false, restored: true };
  }
  logWarn(
    `body replace re-read for ${repo}#${number} differs from the edited body; restored nothing; read the body again`,
  );
  return { ok: false };
}

const signalExit = (name) => 128 + (constants.signals[name] ?? 0);

// Runs the command with the `--test-cmd` runner semantics: a shell string in the platform shell,
// or an argument vector spawned without a shell, and a tree that `killLiveTrees` ends. A top-level
// run leads a process group of its own on POSIX. The command text is never logged.
async function runCommand({ command, args }, { env, ownGroup }) {
  logInfo("body lock command started");
  // A terminal stdin stays closed: the command leads its own process group on POSIX when
  // killDescendants is set, and a read from a terminal in a background group stops it with
  // SIGTTIN. A piped or redirected stdin is inherited, so the command reads the caller's bytes.
  const stdin = process.stdin.isTTY ? "ignore" : "inherit";
  let result;
  try {
    result = await startUserCommand(() =>
      execBounded(command, args ?? [], {
        shell: args === undefined,
        stdin,
        stdout: "inherit",
        stderr: "inherit",
        env,
        killDescendants: ownGroup,
      }),
    );
  } catch (err) {
    if (err.code !== NO_SYSTEM_SHELL) throw err;
    logError(`body lock command did not start: ${err.message}`);
    return 1;
  }
  if (typeof result.exitCode === "number") {
    logInfo(`body lock command finished: exit ${result.exitCode}`);
    return result.exitCode;
  }
  if (result.signal) {
    logInfo(`body lock command finished: signal ${result.signal}`);
    return signalExit(result.signal);
  }
  logError(`body lock command did not start: ${result.code ?? "unknown error"}`);
  return 1;
}

/**
 * Runs `agent-loop body-lock` and returns its exit code (see `BODY_LOCK_HELP`). Side effects:
 * creates and removes a body lock file, routes every log line to stderr, and listens for SIGINT and
 * SIGTERM until it returns. A signal calls `killLiveTrees` and requests the end of a running Windows
 * print child. The lock release can follow with no observed exit of that child.
 * `gh`, `platform`, and `spawn` are injectable for a test.
 */
export async function runBodyLock(argv, { gh = runGh, platform = process.platform, spawn } = {}) {
  setLogsToStderr(true);
  let options;
  try {
    options = parseBodyLockArgs(argv);
  } catch (err) {
    if (!err.usage) {
      throw err;
    }
    logError(err.message);
    return BODY_LOCK_USAGE_EXIT;
  }
  if (options.help) {
    console.log(BODY_LOCK_HELP);
    return 0;
  }
  if (options.appendFile !== undefined) {
    try {
      const fileLines = await readAppendFileLines(options.appendFile);
      options = { ...options, append: [...options.append, ...fileLines] };
    } catch (err) {
      if (!err.usage) {
        throw err;
      }
      logError(err.message);
      return BODY_LOCK_USAGE_EXIT;
    }
  }
  if (options.replace !== undefined) {
    try {
      const { firstBody, editedBody } = await readReplaceInputs(options.replace);
      options = { ...options, replaceFirst: firstBody, replaceEdited: editedBody };
    } catch (err) {
      if (!err.usage) {
        throw err;
      }
      logError(err.message);
      return BODY_LOCK_USAGE_EXIT;
    }
  }
  const controller = new AbortController();
  let received = null;
  const onSignal = (name) => {
    received ??= name;
    controller.abort();
    killLiveTrees();
  };
  const run = async (env, ownGroup) => {
    if (received) return signalExit(received);
    if (options.append) {
      const result = await appendSharedBody({
        repo: options.repo,
        number: options.number,
        kind: options.kind,
        lines: options.append,
        gh,
        signal: controller.signal,
      });
      return received ? signalExit(received) : result.ok ? 0 : 1;
    }
    if (options.read !== undefined) {
      const result = await readSharedBodyToFile({
        repo: options.repo,
        number: options.number,
        kind: options.kind,
        file: options.read,
        gh,
        signal: controller.signal,
      });
      return received ? signalExit(received) : result.ok ? 0 : 1;
    }
    if (options.replace !== undefined) {
      const result = await replaceSharedBody({
        repo: options.repo,
        number: options.number,
        kind: options.kind,
        first: options.replaceFirst,
        edited: options.replaceEdited,
        gh,
        signal: controller.signal,
        // Windows writes the diff from a child, so the cancel listener can run (#2828).
        print:
          platform === "win32"
            ? (lines, signal) =>
                printInChild(lines, signal, { spawn, onInterrupt: () => onSignal("SIGINT") })
            : undefined,
      });
      return received ? signalExit(received) : result.ok ? 0 : 1;
    }
    const code = await runCommand(options, { env, ownGroup });
    return received ? signalExit(received) : code;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    let lock;
    try {
      lock = await holdBodyLock({ ...options, signal: controller.signal });
    } catch (err) {
      if (received) return signalExit(received);
      logError(`body lock acquisition failed; the command did not run: ${err?.message ?? err}`);
      return 1;
    }
    if (lock === null) {
      if (received) {
        return signalExit(received);
      }
      logError(
        `no body lock for ${options.repo}#${options.number} won within ${options.waitSeconds}s; the command did not run`,
      );
      return BODY_LOCK_TIMEOUT_EXIT;
    }
    try {
      return await run(undefined, true);
    } finally {
      await lock.release();
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
