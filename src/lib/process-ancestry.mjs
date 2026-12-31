// Process-ancestry harness detection. A nested harness inherits the
// parent's session variables, so no environment variable can identify the
// running harness. The nearest harness process above the shell command can.
// Reports no harness, with the reason, when the ancestry is absent or broken, and throws
// when the process table cannot be read, so the Claude, Codex, Antigravity, and Muse skills
// refuse to start instead of registering the wrong parent.
import { exec } from "./exec.mjs";
import { harnessForCommand } from "./harnesses.mjs";

// Characters of decoded text per output stream of a process-table read.
const PROCESS_TABLE_MAX_BUFFER = 32 * 1024 * 1024;

// The Muse binary carries its version in its process name, for example
// `muse-bin-1.5.5-R11585.1.exe`. Only this shape and the exact `muse` command match;
// another name that starts with `muse` does not.
const MUSE_VERSIONED_PROCESS = /^muse-bin-.+$/;

/**
 * Returns the known harness for a process name, or null. The name drops its directory, lowercases,
 * and loses a trailing `.exe`, `.cmd`, `.bat`, or `.com`.
 */
export function harnessForProcessName(name) {
  if (typeof name !== "string" || name.trim() === "") {
    return null;
  }
  const normalized = name
    .trim()
    .split(/[\\/]/)
    .pop()
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com)$/, "");
  return harnessForCommand(normalized) ?? (MUSE_VERSIONED_PROCESS.test(normalized) ? "muse" : null);
}

// Seconds that a process-table read waits before it ends the process. The end signal is SIGTERM,
// and `exec` force-kills after execa's 5 s default delay, so a read that ignores SIGTERM ends about
// 35 s after the start on POSIX.
const PROCESS_READ_TIMEOUT_SECONDS = 30;

/**
 * Failure of a process-table read. The message and `reason` hold the reason class only: timeout,
 * cancel, exit code, signal termination, spawn failure, or unreadable output. They never hold output of the read,
 * because the process table carries the command lines of every process on the host, and those
 * lines can carry the secrets of other programs.
 */
export class ProcessReadError extends Error {
  constructor(reason, { isCanceled = false } = {}) {
    super(`process table read ${reason}`);
    this.name = "ProcessReadError";
    this.reason = reason;
    this.isCanceled = isCanceled;
  }
}

function readFailure(err, timeout) {
  if (err?.isCanceled) {
    return new ProcessReadError("was canceled", { isCanceled: true });
  }
  if (err?.timedOut) {
    return new ProcessReadError(`timed out after ${timeout} second${timeout === 1 ? "" : "s"}`);
  }
  if (err?.streamEnded) {
    return new ProcessReadError("was ended by its stdout handler");
  }
  if (Number.isInteger(err?.exitCode)) {
    return new ProcessReadError(`exited with code ${err.exitCode}`);
  }
  if (err?.isTerminated) {
    return new ProcessReadError("was killed by a signal");
  }
  return new ProcessReadError("failed to start");
}

// Each column has its `ps` keyword and its `Win32_Process` property. A numeric column is a pid.
const PROCESS_COLUMNS = {
  pid: { ps: "pid=", win: "ProcessId", numeric: true },
  ppid: { ps: "ppid=", win: "ParentProcessId", numeric: true },
  created: {
    win: "CreationSeconds",
    winProjection:
      "@{Name='CreationSeconds';Expression={[DateTimeOffset]::new($_.CreationDate).ToUnixTimeSeconds()}}",
    numeric: true,
  },
  // Decimal division keeps the count exact; a double does not hold the .NET tick count.
  createdMicros: {
    win: "CreationMicros",
    winProjection:
      "@{Name='CreationMicros';Expression={[long][decimal]::Floor(([DateTimeOffset]::new($_.CreationDate).UtcTicks - 621355968000000000) / [decimal]10)}}",
    numeric: true,
  },
  name: { ps: "comm=", win: "Name" },
  command: { ps: "command=", win: "CommandLine" },
};

/**
 * Reads the process table with the named columns. The read runs through `exec`, so `signal` cancels
 * it and `timeout` (seconds) bounds it. `columns` lists the numeric columns first and one text
 * column last, for example `["pid", "ppid", "name"]`. Every failure rejects with a
 * `ProcessReadError`, whose `isCanceled` is true for a cancel. `env` overrides the child
 * environment of the read.
 * @param {(keyof typeof PROCESS_COLUMNS)[]} columns
 * @param {{ signal?: AbortSignal, timeout?: number, env?: object }} [options]
 * @returns {Promise<Record<string, string | number>[]>}
 */
async function readProcessColumns(
  columns,
  { signal, timeout = PROCESS_READ_TIMEOUT_SECONDS, forceKillAfterDelay, env } = {},
) {
  const windows = process.platform === "win32";
  const specs = columns.map((column) => PROCESS_COLUMNS[column]);
  const [command, args] = windows
    ? [
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process | Select-Object ${specs.map((spec) => spec.winProjection ?? spec.win).join(",")} | ConvertTo-Json -Compress`,
        ],
      ]
    : ["ps", ["-eo", specs.map((spec) => spec.ps).join(",")]];
  let stdout;
  try {
    ({ stdout } = await exec(command, args, {
      signal,
      timeout,
      env,
      // Injectable so a test can shorten the delay; production keeps execa's 5000 ms default.
      forceKillAfterDelay,
      maxBuffer: PROCESS_TABLE_MAX_BUFFER,
    }));
  } catch (err) {
    throw readFailure(err, timeout);
  }
  if (windows) {
    let parsed;
    try {
      parsed = JSON.parse(stdout.trim() || "[]");
    } catch {
      throw new ProcessReadError("returned output that is not JSON");
    }
    return (Array.isArray(parsed) ? parsed : [parsed]).map((row) =>
      Object.fromEntries(
        columns.map((column) => [
          column,
          row[PROCESS_COLUMNS[column].win] ?? (column === "command" ? "" : undefined),
        ]),
      ),
    );
  }
  const line = new RegExp(
    `^\\s*${specs.map((spec) => (spec.numeric ? "(\\d+)\\s+" : "(.*)")).join("")}$`,
  );
  return stdout
    .split("\n")
    .map((text) => text.match(line))
    .filter(Boolean)
    .map((match) =>
      Object.fromEntries(
        columns.map((column, index) => [
          column,
          PROCESS_COLUMNS[column].numeric ? Number(match[index + 1]) : match[index + 1],
        ]),
      ),
    );
}

/**
 * Lists every process with its full command line, for a check that needs the arguments.
 * @param {{ signal?: AbortSignal, timeout?: number, env?: object }} [options]
 * @returns {Promise<{ pid: number, command: string }[]>}
 */
export function readProcessCommands(options) {
  return readProcessColumns(["pid", "command"], options);
}

/**
 * Lists every process with its parent and name, for the ancestry walk.
 * @param {{ signal?: AbortSignal, timeout?: number, env?: object }} [options]
 * @returns {Promise<{ pid: number, ppid: number, name: string }[]>}
 */
export function readProcessTable(options) {
  return readProcessColumns(["pid", "ppid", "name"], options);
}

/**
 * Lists every process with its parent, creation time, and name, for a descendant walk that must
 * tell a live child from a reused parent pid. On Windows `created` holds epoch seconds of the
 * process creation time and `createdMicros` holds epoch microseconds of the same time, and a row
 * whose creation time cannot be read carries neither. On another platform the rows are the ones of
 * `readProcessTable` and carry neither.
 * @param {{ signal?: AbortSignal, timeout?: number, env?: object }} [options]
 * @returns {Promise<{ pid: number, ppid: number, created?: number, createdMicros?: number, name: string }[]>}
 */
export function readProcessTableWithCreation(options) {
  return process.platform === "win32"
    ? readProcessColumns(["pid", "ppid", "created", "createdMicros", "name"], options)
    : readProcessTable(options);
}

/**
 * Walks from `startPid` to the first process that is a known harness.
 * @returns {Promise<{ harness: string | null, reason: "missing-parent" | "top-of-tree" | "invalid-start" | "cycle" | null }>}
 *   `harness` is the harness id, or null when ancestry is absent. `reason` is null on a match,
 *   `missing-parent` when the start pid or a parent pid is absent from the process table,
 *   `invalid-start` when `startPid` is not a positive integer, `top-of-tree` when the walk
 *   ends at parent pid 0, 1, or none, and `cycle` when a repeated pid ends the walk.
 */
export async function nearestHarness({
  startPid = process.ppid,
  readProcesses = readProcessTable,
  signal,
} = {}) {
  if (!Number.isInteger(Number(startPid)) || Number(startPid) <= 0) {
    return { harness: null, reason: "invalid-start" };
  }
  const byPid = new Map();
  for (const entry of await readProcesses({ signal })) {
    byPid.set(entry.pid, entry);
  }

  const seen = new Set();
  let pid = Number(startPid);
  while (pid && !seen.has(pid)) {
    seen.add(pid);
    const entry = byPid.get(pid);
    if (!entry) {
      return { harness: null, reason: "missing-parent" };
    }
    const harness = harnessForProcessName(entry.name);
    if (harness) {
      return { harness, reason: null };
    }
    if (entry.ppid === undefined || entry.ppid === null) {
      return { harness: null, reason: "top-of-tree" };
    }
    pid = entry.ppid;
    if (pid === 0 || pid === 1) {
      return { harness: null, reason: "top-of-tree" };
    }
  }
  return { harness: null, reason: "cycle" };
}
