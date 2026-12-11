// The `agent-loop body-lock` command (ADR 0208). It parses one repository and number, waits for
// the machine-wide lock of that body, and runs one command only while it holds the lock.
import { constants } from "node:os";
import { killLiveTrees } from "./exec-tree.mjs";
import { execBounded } from "./exec.mjs";
import { logError, logInfo, setLogsToStderr } from "./log.mjs";
import { DEFAULT_BODY_LOCK_WAIT_SECONDS, holdBodyLock } from "./body-lock.mjs";
import { usageError, waitSeconds } from "./test-slot.mjs";

const BODY_LOCK_USAGE_EXIT = 64;
const BODY_LOCK_TIMEOUT_EXIT = 75;

const BODY_LOCK_HELP = `
Usage:

  agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] [--] "<command>"
  agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] -- <executable> <argument> [<argument>...]

Runs a command only while this process holds the machine-wide exclusive lock of
one issue or pull request body. Workers of concurrent loops on this machine
that edit the same body take the same lock, so one write cannot drop the lines
that another added. The caller puts its whole read, edit, compare, write, and
re-read of the body in that one command, for example a scratch script outside
the repository.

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
its own outer call holds. SIGINT or SIGTERM ends the command's process tree,
then frees the lock. A release removes the lock only while the lock still holds
this acquisition's owner record.

Exit codes:

  <command's code>     The command ran. A command ended by a signal gives 128 + the signal number.
  64                   Usage error. The command did not run.
  75                   No lock was won within the wait bound. The command did not run.
  130, 143             SIGINT or SIGTERM reached the wrapper.
  1                    Any other wrapper failure, such as a lock directory that cannot be written.
`
  .trim()
  .replace("__WAIT_DEFAULT__", String(DEFAULT_BODY_LOCK_WAIT_SECONDS));

/**
 * Parses the `body-lock` argv. Two or more arguments after `--` form an argument vector, returned
 * as `command` plus `args`; one argument keeps the shell-string form, returned as `command`
 * alone. A flag wins over its environment value, which is read only when the flag is absent; an
 * empty environment value counts as unset. Throws an error with `usage: true` on an invalid value
 * that applies.
 * @returns {{ help: true } | { repo: string, number: number, waitSeconds: number, command: string, args?: string[] }}
 */
export function parseBodyLockArgs(argv, env = process.env) {
  let repo = null;
  let number = null;
  let wait = null;
  let rest = [];
  let afterSeparator = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { help: true };
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === "--repo" || flag === "--number" || flag === "--wait") {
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
  const result = await execBounded(command, args ?? [], {
    shell: args === undefined,
    stdin,
    stdout: "inherit",
    stderr: "inherit",
    env,
    killDescendants: ownGroup,
  });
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
 * SIGTERM until it returns. A signal ends the command's process tree before the lock is freed.
 */
export async function runBodyLock(argv) {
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
  const controller = new AbortController();
  let received = null;
  const onSignal = (name) => {
    received ??= name;
    controller.abort();
    killLiveTrees();
  };
  const run = async (env, ownGroup) => {
    const code = received ? null : await runCommand(options, { env, ownGroup });
    return received ? signalExit(received) : code;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    let lock;
    try {
      lock = await holdBodyLock({ ...options, signal: controller.signal });
    } catch (err) {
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
