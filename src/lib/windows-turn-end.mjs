// The Windows end of a timed-out or canceled agent turn
// (adr/0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md). MSYS (Git Bash) can leave a
// command whose Windows parent exited, which `taskkill /T` does not reach. One helper process reads
// the Windows and MSYS process tables, pins a pid with a handle, and ends a held handle. The runtime
// runs `taskkill`. Every decision is made here.
import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { win32 } from "node:path";
import { isInside } from "./canonical-path.mjs";
import { system32File, warnPids } from "./exec-tree.mjs";
import { errorLine } from "./error-message.mjs";
import { logDebug, logWarn } from "./log.mjs";
import { recordProcessEnd } from "./process-end-log.mjs";
import { programOnPath } from "./program-lookup.mjs";

/** The one deadline of the step, from the trigger to the end of the helper. */
export const TURN_END_DEADLINE_MS = 7000;

// The largest difference, in 100 ns ticks, between the creation time of a table row and of a handle.
const CREATED_TOLERANCE = 10n;

const canonicalSync = (path) => {
  try {
    return realpathSync.native(path);
  } catch {
    return win32.resolve(path);
  }
};

/**
 * The MSYS install of the `git.exe` of the runtime `PATH`, as `{ root, ps }`, or null. Both paths
 * are resolved, so a short name or a junction compares as its target. A `ps` inside `cwd`, the run
 * work tree, is refused, and so is a relative `PATH` hit.
 */
export function trustedMsysInstall({
  cwd = process.cwd(),
  findGit = () => programOnPath("git", { platform: "win32" }),
  exists = existsSync,
  canonical = canonicalSync,
} = {}) {
  let git;
  try {
    git = findGit();
  } catch {
    return null;
  }
  if (!win32.isAbsolute(git)) return null;
  // `<root>\cmd\git.exe`, `<root>\bin\git.exe`, or `<root>\<toolchain>\bin\git.exe`.
  let root = win32.dirname(git);
  for (let level = 0; level < 2; level += 1) {
    root = win32.dirname(root);
    const ps = win32.join(root, "usr", "bin", "ps.exe");
    if (!exists(ps)) continue;
    const resolved = canonical(ps);
    const tree = canonical(cwd).toLowerCase();
    if (isInside(tree, resolved.toLowerCase(), win32)) return null;
    return { root: canonical(root), ps: resolved };
  }
  return null;
}

/**
 * Orders `entries` so that each one follows its parent. `parentOf` names the parent pid of an entry,
 * and a parent outside `entries` is ignored. A shell so ends before its command, or it would run its
 * next step when the command ends.
 * @template {{ pid: number }} T
 * @param {T[]} entries
 * @param {(entry: T) => number | undefined} parentOf
 * @returns {T[]}
 */
function parentsFirst(entries, parentOf) {
  const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
  const visited = new Set();
  const ordered = [];
  const visit = (entry) => {
    if (!entry || visited.has(entry.pid)) return;
    visited.add(entry.pid);
    visit(byPid.get(parentOf(entry)));
    ordered.push(entry);
  };
  entries.forEach(visit);
  return ordered;
}

// The pid of the parent of `pid`: the MSYS parent of its row, else `fallback`.
function parentPid(rows, pid, fallback) {
  const self = rows.find((entry) => entry.w === pid);
  const parent = self && self.pp !== 1 && rows.find((entry) => entry.m === self.pp);
  return parent ? parent.w : fallback;
}

/**
 * The processes of one turn, parents first. A process is taken when its Windows parent is taken, or
 * its MSYS parent or MSYS process group is a taken process, and only when it was created at or after
 * the process that links it. `msys` marks a process that only an MSYS link reached.
 * @param {number} rootPid
 * @param {Map<number, { pid: number, ppid: number, created: bigint }>} windows
 * @param {{ w: number, m: number, pp: number, g: number }[]} rows the MSYS table
 * @returns {{ pid: number, created: bigint, msys: boolean }[]}
 */
export function takeTree(rootPid, windows, rows) {
  const root = windows.get(rootPid);
  if (!root) return [];
  const children = Map.groupBy(windows.values(), (entry) => entry.ppid);
  const byWindows = new Map(rows.map((entry) => [entry.w, entry]));
  const taken = [{ pid: rootPid, created: root.created, msys: false }];
  const seen = new Set([rootPid]);
  for (const parent of taken) {
    const take = (pid, msys) => {
      const entry = windows.get(pid);
      if (!entry || seen.has(pid) || entry.created < parent.created) return;
      seen.add(pid);
      taken.push({ pid, created: entry.created, msys });
    };
    for (const entry of children.get(parent.pid) ?? []) take(entry.pid, false);
    const self = byWindows.get(parent.pid);
    if (!self) continue;
    for (const entry of rows) {
      // MSYS reports parent 1 for a process with no MSYS parent.
      if ((entry.pp === self.m && self.m !== 1) || entry.g === self.m) take(entry.w, true);
    }
  }
  return parentsFirst(taken, ({ pid }) => parentPid(rows, pid, windows.get(pid).ppid));
}

// A Git Bash shell of another install lists its processes in a table that the trusted `ps` does not read.
function foreignShells(tree, windows, root, canonical) {
  return tree
    .filter(({ pid }) => {
      const image = windows.get(pid)?.image ?? "";
      if (!/^(?:ba)?sh\.exe$/i.test(win32.basename(image))) return false;
      return !isInside(root.toLowerCase(), canonical(image).toLowerCase(), win32);
    })
    .map(({ pid }) => pid);
}

// Ends the tree of one turn through `helper`, and throws when it gives up before the end pass. `open`
// holds each pid that a pin reached and that is not known to have ended.
async function endTree({
  helper,
  rootPid,
  ownerPid,
  isLive,
  install,
  record,
  label,
  canonical,
  open,
}) {
  const windows = await helper.windows();
  // A child that ended can leave a pid that another process holds. The root is a child of this one.
  if (!isLive()) throw new Error("the child exited during the first read");
  if (windows.get(rootPid)?.ppid !== ownerPid) throw new Error("no root row of this runtime");
  const rows = await helper.msys();
  const tree = takeTree(rootPid, windows, rows);
  const shells = foreignShells(tree, windows, install.root, canonical);
  if (shells.length > 0) {
    warnPids("shell of another MSYS install, its commands are not covered, pids", shells);
  }

  // Held processes. `mpid` is the MSYS pid of one that has a row, and `mpids` holds its start.
  const held = [];
  const known = new Set(tree.map(({ pid }) => pid));
  const mpids = new Map();
  const byWindows = new Map(rows.map((entry) => [entry.w, entry]));
  let rootState;
  const hold = async (pid, matches, msys, mpid) => {
    const pinned = await helper.pin(pid);
    if (pid === rootPid) rootState = pinned.state;
    if (pinned.state === "denied") open.add(pid);
    if (pinned.state !== "held" || !matches(pinned.start)) return false;
    held.push({ pid, msys, mpid });
    open.add(pid);
    if (mpid !== undefined) mpids.set(mpid, pinned.start);
    return true;
  };
  for (const { pid, created, msys } of tree) {
    const same = (start) => {
      const delta = start - created;
      return delta < CREATED_TOLERANCE && delta > -CREATED_TOLERANCE;
    };
    await hold(pid, same, msys, byWindows.get(pid)?.m);
  }
  // A child that exited by itself has no tree to kill. Its links are proven, so the rest still runs.
  if (isLive() && rootState !== "gone") {
    // An MSYS link of the root can order another process first, so the root is looked up by pid.
    if (!held.some(({ pid }) => pid === rootPid)) {
      throw new Error(`the root process ${rootPid} was not pinned`);
    }
    record({ pid: rootPid, status: await helper.taskkill(rootPid) });
  }

  // Processes that started after the first read, under a held MSYS process or group.
  let last = await helper.msys();
  let late = 0;
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of last) {
      const linked = mpids.get(entry.pp) ?? mpids.get(entry.g);
      if (known.has(entry.w) || linked === undefined) continue;
      known.add(entry.w);
      if (await hold(entry.w, (start) => start >= linked, true, entry.m)) {
        late += 1;
        grew = true;
      }
    }
  }
  if (late > 0) last = await helper.msys();
  const now = new Map(last.map((entry) => [entry.w, entry]));

  const allRows = [...rows, ...last];
  const ordered = parentsFirst(held, ({ pid }) => parentPid(allRows, pid, windows.get(pid)?.ppid));
  for (const { pid, msys, mpid } of ordered) {
    // An MSYS link holds only while the last read shows the same MSYS process at the pid.
    const ended =
      msys && now.get(pid)?.m !== mpid
        ? await helper.exited(pid)
        : (await helper.end(pid)) !== "failed";
    if (ended) open.delete(pid);
  }
  warnPids("pids not ended", [...open]);
  logDebug(`${label}: the turn end step held ${held.length} process(es), ${late} of them late`);
}

/**
 * Ends the processes of one Windows agent turn at its timeout or cancel, and never rejects. With no
 * trusted `ps`, or after a failed, late, or abandoned step, it warns once with the reason, and the
 * caller still runs its tree kill.
 * @param {{ rootPid: number, cwd?: string, label: string, isLive: () => boolean,
 *   deadlineMs?: number, ownerPid?: number, findInstall?: Function, openHelper?: Function,
 *   record?: Function, canonical?: (path: string) => string }} options
 */
export async function endWindowsTurn({
  rootPid,
  cwd,
  label,
  isLive,
  deadlineMs = TURN_END_DEADLINE_MS,
  ownerPid = process.pid,
  findInstall = trustedMsysInstall,
  openHelper = spawnTurnEndHelper,
  record = recordProcessEnd,
  canonical = canonicalSync,
}) {
  const open = new Set();
  let helper;
  let timer;
  try {
    const install = findInstall({ cwd });
    if (!install) {
      logWarn(`${label}: no trusted MSYS ps for the turn end step; using the tree kill`);
      return;
    }
    helper = openHelper({ ps: install.ps, deadline: Date.now() + deadlineMs });
    const late = new Promise((_, reject) => {
      timer = setTimeout(reject, deadlineMs, new Error(`no result within ${deadlineMs} ms`));
    });
    await Promise.race([
      endTree({ helper, rootPid, ownerPid, isLive, install, record, label, canonical, open }),
      late,
    ]);
  } catch (error) {
    logWarn(
      `${label}: the turn end step did not finish (${errorLine(error)}); using the tree kill`,
    );
    warnPids("pids not ended", [...open]);
  } finally {
    clearTimeout(timer);
    // The helper is ended here, so a late step ends nothing afterwards.
    helper?.close();
  }
}

// The helper: one command line on stdin, then its data rows and one status line on stdout. It ends
// when stdin closes or the deadline passes. The text holds no double quote, so it passes a Windows
// command line unchanged.
const HELPER = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}
$deadline = [long]$env:AGENT_LOOP_TURN_END_DEADLINE
$tab = [char]9
$reader = New-Object IO.StreamReader([Console]::OpenStandardInput())
$held = @{}
function Get-Left { $deadline - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function Send($text) { [Console]::Out.WriteLine($text); [Console]::Out.Flush() }
# A table is written at once, because a write per row takes about a second.
function Send-Table($rows) { Send ((@($rows) + 'ok') -join [char]10) }
while ($true) {
  $task = $reader.ReadLineAsync()
  # The wait outlasts the deadline by 1 s. The runtime closes the helper at the deadline, so the
  # handle of the root is held for as long as a taskkill can run.
  $left = (Get-Left) + 1000
  if ($left -le 0 -or -not $task.Wait([int]$left)) { break }
  if ($null -eq $task.Result) { break }
  $word = $task.Result.Split(' ')
  $id = $word[1]
  try {
    switch ($word[0]) {
      'windows' {
        $rows = foreach ($r in Get-CimInstance -Query 'SELECT ProcessId,ParentProcessId,CreationDate,ExecutablePath FROM Win32_Process') {
          $created = 0
          if ($r.CreationDate) { $created = $r.CreationDate.ToUniversalTime().Ticks }
          ($r.ProcessId, $r.ParentProcessId, $created, $r.ExecutablePath) -join $tab
        }
        Send-Table $rows
      }
      'msys' {
        $ErrorActionPreference = 'Continue'
        $lines = & $env:AGENT_LOOP_TURN_END_PS -l 2>$null
        $code = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($code -ne 0) { throw ('ps exit code ' + $code) }
        $rows = foreach ($line in $lines) {
          if ($line -match '^[A-Z ]?\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s') {
            ($Matches[1], $Matches[2], $Matches[3], $Matches[4]) -join $tab
          }
        }
        Send-Table $rows
      }
      'pin' {
        try {
          $p = [Diagnostics.Process]::GetProcessById([int]$id)
          $null = $p.Handle
          $start = $p.StartTime.ToUniversalTime().Ticks
          $held[$id] = $p
          Send ('held ' + $start)
        } catch [ArgumentException] { Send 'gone' } catch { Send 'denied' }
      }
      'end' {
        if ((Get-Left) -le 0) { exit }
        $p = $held[$id]
        if ($p.HasExited) { Send 'gone' }
        else { try { $p.Kill(); Send 'ended' } catch { if ($p.HasExited) { Send 'gone' } else { Send 'failed' } } }
      }
      'exited' { if ($held[$id].HasExited) { Send 'ok 1' } else { Send 'ok 0' } }
    }
  } catch {
    Send ('error ' + $_.Exception.GetType().Name)
  }
}
`;

/**
 * Starts the helper process of one step. It is not a `killTreeOnExit` child, so it adds nothing to
 * the exit handler. `close`, or a failure of the helper, also ends a running `taskkill`. A `ps` that
 * the helper started can outlive both, and it only reads.
 * @param {{ ps: string, deadline: number, env?: NodeJS.ProcessEnv, spawnProcess?: Function,
 *   runFile?: Function }} options `deadline` in epoch milliseconds
 */
export function spawnTurnEndHelper({
  ps,
  deadline,
  env = process.env,
  spawnProcess = spawn,
  runFile = execFile,
}) {
  const shell = system32File("WindowsPowerShell\\v1.0\\powershell.exe", env, win32);
  const taskkill = system32File("taskkill.exe", env, win32);
  if (!shell || !taskkill) throw new Error("no absolute SystemRoot");
  // Windows PowerShell 5.1 cannot load its modules from the `PSModulePath` of PowerShell 7.
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"),
  );
  const child = spawnProcess(shell, ["-NoProfile", "-NonInteractive", "-Command", HELPER], {
    cwd: win32.dirname(taskkill),
    env: {
      ...childEnv,
      AGENT_LOOP_TURN_END_PS: ps,
      AGENT_LOOP_TURN_END_DEADLINE: String(deadline),
    },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  let pending = null;
  let killer = null;
  let failure = null;
  const fail = (error) => {
    failure ??= error;
    // The helper holds the handle of the root, so a `taskkill` does not outlive it.
    killer?.kill();
    pending?.reject(failure);
    pending = null;
  };
  child.on("error", fail);
  child.on("close", (code) => fail(new Error(`the helper ended with code ${code}`)));
  child.stdin.on("error", fail);
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!pending) return;
    if (line.includes("\t")) {
      pending.rows.push(line.split("\t"));
      return;
    }
    const [status, value] = line.split(" ");
    if (status === "error") pending.reject(new Error(`the helper reported ${value}`));
    else pending.resolve({ status, value, rows: pending.rows });
    pending = null;
  });
  const ask = (command) =>
    new Promise((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      pending = { resolve, reject, rows: [] };
      child.stdin.write(`${command}\n`);
    });
  return {
    windows: async () =>
      new Map(
        (await ask("windows")).rows.map(([pid, ppid, created, image]) => [
          Number(pid),
          { pid: Number(pid), ppid: Number(ppid), created: BigInt(created), image },
        ]),
      ),
    msys: async () =>
      (await ask("msys")).rows.map(([m, pp, g, w]) => ({
        m: Number(m),
        pp: Number(pp),
        g: Number(g),
        w: Number(w),
      })),
    pin: async (pid) => {
      const { status, value } = await ask(`pin ${pid}`);
      return { state: status, start: value === undefined ? undefined : BigInt(value) };
    },
    taskkill: (pid) =>
      new Promise((resolve, reject) => {
        if (failure || Date.now() >= deadline) {
          reject(failure ?? new Error("no time left for taskkill"));
          return;
        }
        const args = ["/pid", String(pid), "/T", "/F"];
        killer = runFile(taskkill, args, { windowsHide: true }, (error) =>
          resolve(error ? (error.code ?? error.signal) : 0),
        );
      }),
    end: async (pid) => (await ask(`end ${pid}`)).status,
    exited: async (pid) => (await ask(`exited ${pid}`)).value === "1",
    close: () => {
      fail(new Error("the helper is closed"));
      child.kill();
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
    },
  };
}
