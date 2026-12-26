// The Windows end of a timed-out or canceled agent turn
// (adr/0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md). MSYS (Git Bash) can leave a
// command whose Windows parent exited, which `taskkill /T` does not reach. One helper process reads
// the Windows and MSYS process tables, pins a pid with a handle, and ends a held handle. The runtime
// runs `taskkill`. Every decision is made here.
import { execFile, spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { win32 } from "node:path";
import { isInside } from "./canonical-path.mjs";
import { system32File, warnPids } from "./exec-tree.mjs";
import { errorLine } from "./error-message.mjs";
import { logDebug, logWarn } from "./log.mjs";
import { recordProcessEnd } from "./process-end-log.mjs";

/** The one deadline of the step, from the trigger to the end of the helper. */
export const TURN_END_DEADLINE_MS = 7000;

// The largest difference, in 100 ns ticks, between the creation time of a table row and of a handle.
const CREATED_TOLERANCE = 10n;

// The real path of a Windows path, or its resolved form when `realpath` fails.
const canonicalWindows = async (path) => {
  try {
    return await realpath(path);
  } catch {
    return win32.resolve(path);
  }
};

const isFileAt = (path) =>
  stat(path).then(
    (entry) => entry.isFile(),
    () => false,
  );
const existsAt = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );

// The `git.exe` of the first absolute `PATH` entry that holds one, or null. A `git.com`, a `.cmd`
// shim, and a relative entry are not taken.
async function gitOnPath(env, isFile) {
  const names = Object.keys(env).filter((name) => name.toUpperCase() === "PATH");
  for (const entry of (env[names.sort()[0]] ?? "").split(";")) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(directory)) continue;
    const file = win32.join(directory, "git.exe");
    if (await isFile(file)) return file;
  }
  return null;
}

// The nearest directory at or above `directory` that holds `.git`, else `directory`.
async function workTreeOf(directory, exists) {
  for (let current = directory; ; current = win32.dirname(current)) {
    if (await exists(win32.join(current, ".git"))) return current;
    if (win32.dirname(current) === current) return directory;
  }
}

/**
 * The MSYS install of the `git.exe` of the runtime `PATH`, as `{ root, ps }`, or null. Paths are
 * resolved to their real form, so a short name or a junction compares as its target. A `git.exe`
 * or a `ps` inside the work tree that holds `cwd` is refused. Every read is asynchronous, so a slow
 * `PATH` entry holds no signal back.
 */
export async function trustedMsysInstall({
  cwd = process.cwd(),
  env = process.env,
  isFile = isFileAt,
  exists = existsAt,
  canonical = canonicalWindows,
} = {}) {
  const found = await gitOnPath(env, isFile);
  if (!found) return null;
  const tree = (await workTreeOf(await canonical(cwd), exists)).toLowerCase();
  const inTree = (path) => isInside(tree, path.toLowerCase(), win32);
  const git = await canonical(found);
  if (inTree(git)) return null;
  // `<root>\cmd\git.exe`, `<root>\bin\git.exe`, or `<root>\<toolchain>\bin\git.exe`.
  let root = win32.dirname(git);
  for (let level = 0; level < 2; level += 1) {
    root = win32.dirname(root);
    const ps = win32.join(root, "usr", "bin", "ps.exe");
    if (!(await isFile(ps))) continue;
    const resolved = await canonical(ps);
    return inTree(resolved) ? null : { root: await canonical(root), ps: resolved };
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

// A Git Bash shell of another install lists its processes in a table that the trusted `ps` does not read.
async function foreignShells(pids, windows, root, canonical) {
  const shells = [];
  for (const pid of pids) {
    const image = windows.get(pid)?.image ?? "";
    if (!/^(?:ba)?sh\.exe$/i.test(win32.basename(image))) continue;
    const real = (await canonical(image)).toLowerCase();
    if (!isInside(root.toLowerCase(), real, win32)) shells.push(pid);
  }
  return shells;
}

/**
 * Pins the processes that a chain of parent links from the root reaches. A Windows link leaves any
 * reached process. An MSYS parent link leaves only a held one, because the `ps` row of a pid that
 * changed can describe another process. A linked process was created at or after the linking one.
 * `held` lists the pinned pids in walk order. `unproven` lists the pids that only an MSYS process
 * group links, or that an MSYS parent link reaches with no readable creation time: they can belong
 * to the turn, and they extend no link.
 */
async function pinTree({ helper, rootPid, windows, rows, isLive, open, inTime }) {
  const children = Map.groupBy(windows.values(), (entry) => entry.ppid);
  const byWindows = new Map(rows.map((entry) => [entry.w, entry]));
  const reached = [rootPid];
  const seen = new Set(reached);
  const held = [];
  const linkers = [];
  const unproven = new Set();
  for (const pid of reached) {
    const { created } = windows.get(pid);
    const pinned = await helper.pin(pid);
    inTime();
    const delta = pinned.state === "held" ? pinned.start - created : undefined;
    const same = delta !== undefined && delta < CREATED_TOLERANCE && delta > -CREATED_TOLERANCE;
    if (same) held.push(pid);
    if (same || pinned.state === "denied") open.add(pid);
    // A live root that is not held gives no walk. One that is gone has exited by itself.
    if (pid === rootPid && !same && pinned.state !== "gone" && isLive()) {
      throw new Error(`the root process ${rootPid} was not pinned`);
    }
    const take = (child) => {
      const entry = windows.get(child);
      if (!entry || seen.has(child) || entry.created < created) return;
      seen.add(child);
      reached.push(child);
    };
    for (const entry of children.get(pid) ?? []) take(entry.pid);
    const self = same && byWindows.get(pid);
    if (!self) continue;
    linkers.push({ m: self.m, created });
    for (const entry of rows) {
      // MSYS reports parent 1 for a process with no MSYS parent.
      if (entry.pp !== self.m || self.m === 1) continue;
      if (windows.get(entry.w)?.created) take(entry.w);
      else unproven.add(entry.w);
    }
  }
  for (const { m, created } of linkers) {
    for (const entry of rows) {
      const known = windows.get(entry.w)?.created;
      if (entry.g === m && (!known || known >= created)) unproven.add(entry.w);
    }
  }
  return { held, reached, unproven: [...unproven].filter((pid) => !seen.has(pid)) };
}

// Ends the tree of one turn through `helper`, and throws when it gives up before the end pass. `open`
// holds each pid that a pin reached and that is not known to have ended. `inTime` throws past the
// deadline, and each awaited stage calls it before the next one starts.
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
  inTime,
}) {
  const windows = await helper.windows();
  inTime();
  // A child that ended can leave a pid that another process holds. The root is a child of this one.
  if (!isLive()) throw new Error("the child exited during the first read");
  if (windows.get(rootPid)?.ppid !== ownerPid) throw new Error("no root row of this runtime");
  const rows = await helper.msys();
  inTime();
  const walk = { helper, rootPid, windows, rows, isLive, open, inTime };
  const { held, reached, unproven } = await pinTree(walk);
  warnPids(
    "may belong to the turn, not ended by its link (process group or no creation time), pids",
    unproven,
  );
  const shells = await foreignShells(reached, windows, install.root, canonical);
  inTime();
  warnPids("shell of another MSYS install, its commands are not covered, pids", shells);
  // A child that exited by itself has no tree to kill. Its links are proven, so the rest still ends.
  if (isLive() && held.includes(rootPid)) {
    record({ pid: rootPid, status: await helper.taskkill(rootPid) });
  }
  const entries = held.map((pid) => ({ pid }));
  for (const { pid } of parentsFirst(entries, (entry) =>
    parentPid(rows, entry.pid, windows.get(entry.pid).ppid),
  )) {
    inTime();
    if ((await helper.end(pid)) !== "failed") open.delete(pid);
  }
  warnPids("pids not ended", [...open]);
  logDebug(`${label}: the turn end step held ${held.length} process(es)`);
}

/**
 * Ends the processes of one Windows agent turn at its timeout or cancel, and never rejects. The
 * deadline counts from the call, lookup included. With no trusted `ps`, or after a failed, late, or
 * abandoned step, it warns once with the reason, and the caller still runs its tree kill.
 * @param {{ rootPid: number, cwd?: string, label: string, isLive: () => boolean,
 *   deadlineMs?: number, ownerPid?: number, findInstall?: Function, openHelper?: Function,
 *   record?: Function, canonical?: (path: string) => Promise<string> }} options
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
  canonical = canonicalWindows,
}) {
  const deadline = Date.now() + deadlineMs;
  const open = new Set();
  let helper;
  let timer;
  let over = false;
  const late = () => new Error(`no result within ${deadlineMs} ms`);
  const inTime = () => {
    if (over || Date.now() >= deadline) throw late();
  };
  const step = async () => {
    const install = await findInstall({ cwd });
    inTime();
    if (!install) {
      logWarn(`${label}: no trusted MSYS ps for the turn end step; using the tree kill`);
      return;
    }
    helper = openHelper({ ps: install.ps, deadline });
    const tree = { helper, rootPid, ownerPid, isLive, install, record, label, canonical };
    await endTree({ ...tree, open, inTime });
  };
  try {
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        over = true;
        reject(late());
      }, deadlineMs);
    });
    await Promise.race([step(), expired]);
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
// when stdin closes, or 1 s after the deadline. The text holds no double quote, so it passes a Windows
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
  # The wait outlasts the deadline by 1 s, so the runtime, which closes the helper at the deadline,
  # ends a running taskkill first.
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
    }
  } catch {
    Send ('error ' + $_.Exception.GetType().Name)
  }
}
`;

/**
 * Starts the helper process of one step. It is not a `killTreeOnExit` child, so it adds nothing to
 * the exit handler. The helper holds the handle of the root, so `close`, or a failure of the helper,
 * also kills a running `taskkill`. The kill is asynchronous and can follow the end of the helper:
 * that window is the `taskkill` race that ADR 0301 decision 1 accepts. A `ps` that the helper started
 * can outlive both, and it only reads.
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
    killer?.kill();
    pending?.reject(failure);
    pending = null;
  };
  child.on("error", fail);
  // `exit` comes before `close`, which waits while another process holds the output.
  child.on("exit", (code) => fail(new Error(`the helper ended with code ${code}`)));
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  const lines = createInterface({ input: child.stdout });
  lines.on("error", fail);
  lines.on("close", () => fail(new Error("the helper closed its output")));
  lines.on("line", (line) => {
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
    close: () => {
      fail(new Error("the helper is closed"));
      child.kill();
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
    },
  };
}
