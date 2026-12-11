import { spawnSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { logDebug, logWarn } from "./log.mjs";

const TASKKILL_TIMEOUT_MS = 5000;
// `taskkill` reports 128 when no process has the pid. It is neither a failure nor a confirmed kill.
const TASKKILL_NO_SUCH_PROCESS = 128;

// Bound on one process-table read of a tree end, and on the whole walk. A read that passes its bound
// is ended. The walk stops at its budget, so a hung `ps` cannot hold the parent exit past it.
const TREE_READ_TIMEOUT_MS = 2000;
const TREE_WALK_BUDGET_MS = 4000;
const TREE_WALK_MAX_ROUNDS = 32;
const TREE_READ_MAX_BUFFER = 16 * 1024 * 1024;

const liveRuns = new Set();
// POSIX only: children whose descendants a parent signal ends with a process-table walk.
const commandTrees = new Set();
let exitHandlerInstalled = false;
let sigTermHandlerInstalled = false;

// Same root test as execa: a drive-absolute directory, so the exit handler never runs a
// `taskkill` that a relative path or a `PATH` lookup resolves.
function taskkillFile() {
  const root = [process.env.SystemRoot, process.env.windir].find(
    (dir) => dir && isAbsolute(dir) && /^[a-z]:/i.test(dir),
  );
  return root === undefined ? undefined : join(root, "System32", "taskkill.exe");
}

/**
 * Parses `ps -eo pid=,ppid=,lstart=` output into a map of pid to its parent pid and start stamp.
 * The stamp is the text that `ps` printed, so two reads of one process compare equal.
 * @param {string} text
 * @returns {Map<number, { pid: number, ppid: number, start: string }>}
 */
export function processTableRows(text) {
  const rows = new Map();
  for (const line of String(text).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid)) {
      rows.set(pid, { pid, ppid: Number(match[2]), start: match[3].trim() });
    }
  }
  return rows;
}

/**
 * Reads the process table with each pid's parent and start stamp, or null when the read fails.
 * @param {{ timeoutMs?: number }} [options]
 */
function readProcessTableSync({ timeoutMs = TREE_READ_TIMEOUT_MS } = {}) {
  const result = spawnSync("ps", ["-eo", "pid=,ppid=,lstart="], {
    encoding: "utf8",
    timeout: Math.max(1, Math.min(TREE_READ_TIMEOUT_MS, timeoutMs)),
    maxBuffer: TREE_READ_MAX_BUFFER,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  return result.error || result.status !== 0 ? null : processTableRows(result.stdout);
}

/**
 * Reads the process table once and returns every descendant of `pid` with its start stamp.
 * The walk follows the parent links of that one table. It finds a descendant that left the child's
 * process group while its parent chain stayed intact. Returns null when the read fails.
 * A read is bounded at 2 s. Pid 1 and lower, and this process, are never recorded.
 * @param {number} pid
 * @param {{ readTable?: (options: { timeoutMs: number }) =>
 *   Map<number, { pid: number, ppid: number, start: string }> | null }} [options]
 * @returns {Map<number, string> | null}
 */
export function recordDescendants(pid, { readTable = readProcessTableSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return new Map();
  const table = readTable({ timeoutMs: TREE_READ_TIMEOUT_MS });
  if (!table) return null;
  const seen = new Set([pid]);
  const recorded = new Map();
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of table.values()) {
      if (seen.has(row.pid) || row.pid <= 1 || row.pid === process.pid) continue;
      if (!seen.has(row.ppid)) continue;
      seen.add(row.pid);
      recorded.set(row.pid, row.start);
      grew = true;
    }
  }
  return recorded;
}

// The log bound is 300 characters, so one pid warning keeps its text short enough that no pid is cut.
const PID_WARNING_LIMIT = 240;

/**
 * Logs a warning that names every pid in `pids`, split across lines so no list is truncated.
 * @param {string} text
 * @param {number[]} pids
 */
function warnPids(text, pids) {
  if (pids.length === 0) return;
  const prefix = `process tree end: ${text}: `;
  let line = prefix;
  for (const pid of pids) {
    const part = `${line === prefix ? "" : ", "}${pid}`;
    if (line.length + part.length > PID_WARNING_LIMIT) {
      logWarn(line);
      line = prefix + String(pid);
    } else {
      line += part;
    }
  }
  logWarn(line);
}

/**
 * Ends the Codex child and its descendants with a freeze from the top. The Codex child is stopped
 * first. It is this process's own unreaped child, so its pid is safe to signal. A stopped child reaps
 * nothing. Then each round reads the table, sends `SIGSTOP` to the rows whose parent is already
 * stopped, and keeps those pids held.
 *
 * After the last round, the stopped rows receive `SIGKILL` from the leaves up. A parent is still
 * stopped and alive when its children are killed, so it releases no zombie child to init. The Codex
 * child is killed last. A signal to a held zombie is harmless, and a row that a failed kill leaves
 * stopped receives `SIGCONT`.
 *
 * The first level also needs a second read, as a guard. A row whose start stamp changed is not
 * stopped. A row that was reparented is not found. Each read is bounded, and the walk ends at its
 * budget or its round cap.
 * With `expectedStarts`, each root is stopped and its start stamp is read again. A root whose
 * stamp changed is resumed and left alive. A failed read then resumes every stopped root and warns
 * with the recorded pids. A recorded cleanup ends no pid it did not check.
 * @param {{ roots?: number[],
 *   readTable?: (options: { timeoutMs: number }) =>
 *     Map<number, { pid: number, ppid: number, start: string }> | null,
 *   expectedStarts?: Map<number, string> | null,
 *   stop?: (pid: number) => void,
 *   kill?: (pid: number) => void,
 *   resume?: (pid: number) => void,
 *   now?: () => number,
 *   budgetMs?: number,
 *   maxRounds?: number }} [options]
 * @returns {number[]} the pids that the kill call accepted, leaves first
 */
export function endDescendantTrees({
  roots = [],
  readTable = readProcessTableSync,
  expectedStarts = null,
  stop,
  kill,
  resume,
  now = () => performance.now(),
  budgetMs = TREE_WALK_BUDGET_MS,
  maxRounds = TREE_WALK_MAX_ROUNDS,
} = {}) {
  const liveRoots = [...new Set(roots)].filter((pid) => Number.isInteger(pid) && pid > 1);
  if (liveRoots.length === 0) return [];
  const rootPids = new Set();
  // Freeze order: the roots first, then one level per round. The reverse order kills the leaves first.
  const stopped = new Map();
  // A pid whose recorded start stamp changed is never stopped or killed again under any root.
  const rejected = new Set();
  const deadline = now() + budgetMs;
  const doStop = stop ?? ((pid) => process.kill(pid, "SIGSTOP"));
  const doKill = kill ?? ((pid) => process.kill(pid, "SIGKILL"));
  const doResume = resume ?? ((pid) => process.kill(pid, "SIGCONT"));
  for (const pid of liveRoots) {
    try {
      doStop(pid);
      stopped.set(pid, null);
      rootPids.add(pid);
    } catch (error) {
      // A root that ended before the stop has no tree to freeze. A stop that fails for a live
      // recorded pid is named, so the operator learns which pid the cleanup left alone.
      if (expectedStarts && error?.code !== "ESRCH") {
        logWarn(`process tree end: pid ${pid} not stopped: ${error?.code ?? error?.message}`);
      }
    }
  }
  if (rootPids.size === 0) return [];
  const read = () => {
    const remaining = deadline - now();
    return remaining <= 0
      ? null
      : readTable({ timeoutMs: Math.min(TREE_READ_TIMEOUT_MS, remaining) });
  };
  // A recorded cleanup ends no pid it did not check. It resumes the stopped set and names every
  // recorded pid that stays alive.
  const endUnchecked = (pids) => {
    warnPids("the process table read failed; pids not ended", pids);
    for (const pid of stopped.keys()) {
      try {
        doResume(pid);
      } catch {
        // A pid that ended needs no resume.
      }
    }
    stopped.clear();
    rootPids.clear();
  };
  if (expectedStarts) {
    const table = read();
    if (!table) {
      endUnchecked([...expectedStarts.keys()]);
      return [];
    }
    const rootList = [...stopped.keys()];
    for (const pid of rootList) {
      const row = table.get(pid);
      if (row && row.start === expectedStarts.get(pid)) continue;
      stopped.delete(pid);
      rootPids.delete(pid);
      rejected.add(pid);
      try {
        doResume(pid);
      } catch {
        // A pid that ended needs no resume.
      }
      logWarn(`process tree end: pid ${pid} not ended: its start stamp changed`);
    }
    if (rootPids.size === 0) return [];
  }
  try {
    for (let round = 0; round < maxRounds; round += 1) {
      const table = read();
      if (!table) {
        if (expectedStarts) {
          endUnchecked([...expectedStarts.keys()]);
          return [];
        }
        break;
      }
      const frozen = new Set(stopped.keys());
      const candidates = [];
      for (const row of table.values()) {
        if (row.pid <= 1 || frozen.has(row.pid) || rejected.has(row.pid)) continue;
        if (!frozen.has(row.ppid)) continue;
        candidates.push(row);
      }
      if (candidates.length === 0) break;
      let accepted = candidates;
      if (candidates.some((row) => rootPids.has(row.ppid))) {
        // A second read drops a row whose start stamp changed before the stop.
        const again = read();
        if (!again) {
          if (expectedStarts) {
            endUnchecked([...expectedStarts.keys()]);
            return [];
          }
          break;
        }
        accepted = candidates.filter((row) => {
          if (!rootPids.has(row.ppid)) return true;
          const seen = again.get(row.pid);
          return seen?.ppid === row.ppid && seen.start === row.start;
        });
      }
      let progressed = false;
      for (const row of accepted) {
        try {
          doStop(row.pid);
          stopped.set(row.pid, row.ppid);
          progressed = true;
        } catch {
          // A row that ended between the read and the stop needs no stop.
        }
      }
      if (!progressed) break;
    }
  } catch (error) {
    if (expectedStarts) {
      endUnchecked([...expectedStarts.keys()]);
      return [];
    }
    logWarn(`process tree end: the process table read failed: ${error?.code ?? error?.message}`);
  }
  const ended = [];
  for (const pid of [...stopped.keys()].reverse()) {
    try {
      doKill(pid);
      ended.push(pid);
    } catch (error) {
      logWarn(`process tree end: pid ${pid} not ended: ${error?.code ?? error?.message}`);
      try {
        doResume(pid);
      } catch {
        // A pid that ended needs no resume.
      }
    }
  }
  return ended;
}

/**
 * Ends every live child that registered a tree end, and its descendants. A child that settled is
 * skipped, so a pid that the OS reassigned is never walked. Returns the pids that were signaled.
 * @returns {number[]}
 */
export function endCommandTrees() {
  if (process.platform === "win32") return [];
  const roots = [];
  for (const subprocess of commandTrees) {
    const child = subprocess.nodeChildProcess ?? subprocess;
    if (
      Number.isInteger(child.pid) &&
      child.pid > 1 &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      roots.push(child.pid);
    }
  }
  if (roots.length === 0) return [];
  const ended = endDescendantTrees({ roots });
  if (ended.length > 0) {
    logDebug(`process tree end: ended ${ended.length} process(es) of ${roots.join(", ")}`);
  }
  return ended;
}

// Delay and cap of the SIGTERM re-send that follows the tree walk on a parent signal.
const SIGTERM_RESEND_MS = 20;
const SIGTERM_RESEND_LIMIT = 50;

// A SIGTERM listener keeps signal-exit from re-sending the signal while other listeners exist.
// This listener walks the trees, removes itself, and re-sends SIGTERM. The parent still ends by
// SIGTERM, and the walk is synchronous and bounded. A re-sent signal is dispatched on a later
// loop turn, and a pending signal does not hold the loop open. The timer sends again until the
// signal ends this process, so an emptied loop never swallows the signal.
function onParentSigTerm() {
  try {
    endCommandTrees();
  } catch (error) {
    logWarn(`process tree end failed on SIGTERM: ${error?.code ?? error?.message}`);
  }
  process.removeListener("SIGTERM", onParentSigTerm);
  let sent = 0;
  const resend = setInterval(() => {
    if (sent === SIGTERM_RESEND_LIMIT) {
      clearInterval(resend);
      return;
    }
    sent += 1;
    process.kill(process.pid, "SIGTERM");
  }, SIGTERM_RESEND_MS);
  process.kill(process.pid, "SIGTERM");
}

function killTree(subprocess) {
  if (process.platform !== "win32") {
    // execa signals the process group when the run set `killDescendants`, else the direct child.
    // It returns false, and never throws, when the signal reaches no process.
    if (!subprocess.kill("SIGKILL")) {
      logWarn(`process tree of pid ${subprocess.pid} not ended: SIGKILL was not delivered`);
    }
    return;
  }
  // execa keeps the exit state on the Node child process that it wraps.
  const { pid, exitCode, signalCode } = subprocess.nodeChildProcess ?? subprocess;
  // A child that exited can leave a pid that the OS reassigned, so its tree is never signaled.
  if (!Number.isInteger(pid) || pid <= 0 || exitCode !== null || signalCode !== null) {
    return;
  }
  const file = taskkillFile();
  if (file === undefined) {
    logWarn(`process tree of pid ${pid} not ended: no absolute SystemRoot, killing the child only`);
    subprocess.kill();
    return;
  }
  const result = spawnSync(file, ["/pid", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
    timeout: TASKKILL_TIMEOUT_MS,
  });
  if (result.error || (result.status !== 0 && result.status !== TASKKILL_NO_SUCH_PROCESS)) {
    const reason = result.error?.code ?? `exit code ${result.status}`;
    logWarn(`process tree of pid ${pid} not ended on exit: taskkill failed (${reason})`);
  } else if (result.status === TASKKILL_NO_SUCH_PROCESS) {
    // The root ended between the exit check and the kill. `taskkill /T` walks parent links from a
    // live root, so nothing shows that its descendants ended.
    logDebug(`taskkill found no process with pid ${pid} on exit: descendants not checked`);
  } else {
    logDebug(`process tree of pid ${pid} ended on exit`);
  }
}

/**
 * Ends the process tree of one subprocess now, on every platform: SIGKILL to its process group on
 * POSIX, or `taskkill /T /F` on Windows. Safe for a child that already ended.
 */
export function endSubprocessTree(subprocess) {
  killTree(subprocess);
}

/**
 * Force-kills the process tree of every live run at once, on every platform: SIGKILL to the process
 * group on POSIX, and `taskkill /T /F` on Windows. It never throws, so the remaining runs still get
 * their kill, and it blocks for up to one `taskkill` bound per live run on Windows.
 */
export function killLiveTrees() {
  for (const subprocess of liveRuns) {
    try {
      killTree(subprocess);
    } catch (error) {
      logWarn(`process tree of pid ${subprocess.pid} not ended on exit: ${error?.code ?? error}`);
    }
  }
}

/**
 * Records `subprocess` for `killLiveTrees` on every platform, and ends its process tree when this
 * process exits while the subprocess is live. Returns `subprocess`. Only Windows needs the exit
 * handler: execa `cleanup` starts `taskkill` without waiting,
 * and `taskkill /T` cannot find the descendants of a process that already exited, so a tree
 * outlived a parent that called `process.exit`. A `taskkill` that finishes inside
 * the `exit` event ends the tree before the parent ends. The handler skips a child that exited,
 * a pid that is not a positive integer, and a run that settled, and it runs `taskkill` from the
 * `SystemRoot` directory only. A failure is logged and never thrown. A parent that a hard kill
 * ends runs no handler, so its tree can survive (ADR 0028).
 *
 * With `treeEnd` on POSIX, a parent signal also freezes the child and its descendants. The ones
 * that left its process group are ended by pid before the parent ends (ADR 0071).
 */
export function killTreeOnExit(subprocess, { treeEnd = false } = {}) {
  const pid = subprocess?.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    return subprocess;
  }
  liveRuns.add(subprocess);
  if (treeEnd) {
    commandTrees.add(subprocess);
    if (process.platform !== "win32" && !sigTermHandlerInstalled) {
      sigTermHandlerInstalled = true;
      process.on("SIGTERM", onParentSigTerm);
    }
  }
  const release = () => {
    liveRuns.delete(subprocess);
    commandTrees.delete(subprocess);
  };
  subprocess.then(release, release);
  if (process.platform === "win32" && !exitHandlerInstalled) {
    exitHandlerInstalled = true;
    process.on("exit", killLiveTrees);
  }
  return subprocess;
}
