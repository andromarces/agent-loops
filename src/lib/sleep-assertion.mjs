// A system sleep assertion for a batch, headless, or role run, and the asleep part of a timed-out turn.
// The assertion ends when this process ends. On Windows the helper can outlive the parent for a few
// seconds while it removes its startup files. A host that cannot take one warns once and the run
// continues (adr/0188-hold-a-system-sleep-assertion-during-a-batch.md).
import { spawn as nodeSpawn } from "node:child_process";
import { errorLine, readProp } from "./error-message.mjs";
import { execBounded } from "./exec.mjs";
import { logWarn } from "./log.mjs";
import { canceledError } from "./sigint.mjs";

// The OS read bound. A timeout gives no asleep figure and never changes the turn timeout.
export const ASLEEP_READ_TIMEOUT_MS = 5000;
// The `pmset -g log` output holds several megabytes on this host, so the cap keeps a read bounded.
export const ASLEEP_READ_MAX_BUFFER = 16 * 1024 * 1024;

// One attempt per process. A failed attempt is not retried.
const processAssertion = { attempted: false };

/**
 * The helper that holds a sleep assertion for `pid`, or null on a platform with no helper.
 * The macOS helper is `caffeinate -i -w <pid>`. The Linux helper is `systemd-inhibit` around a
 * shell loop that exits when `pid` ends. The Windows helper runs through `cmd.exe` so PowerShell
 * leaves the parent job, sets `SetThreadExecutionState` through a P/Invoke defined in memory with
 * reflection emit, exits 1 on a setup failure, and exits 0 after the parent ends, when a reused
 * parent pid started later than the helper, or when a start time cannot be read.
 */
export function sleepAssertionCommand(platform, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === "darwin") {
    return { command: "caffeinate", args: ["-i", "-w", String(pid)] };
  }
  if (platform === "linux") {
    return {
      command: "systemd-inhibit",
      args: [
        "--what=idle:sleep",
        "--mode=block",
        "--why=agent-loop keeps the host awake",
        "/bin/sh",
        "-c",
        'while kill -0 "$1" 2>/dev/null; do sleep 1; done',
        "sh",
        String(pid),
      ],
    };
  }
  if (platform === "win32") {
    // cmd.exe receives one script line with no double quote and no cmd.exe metacharacter, so it
    // passes the PowerShell script through unchanged. Only cmd.exe stays in the parent job, so
    // PowerShell leaves it, removes its startup policy files, and exits shortly after the parent.
    // A reused parent pid that started after the helper, or an unreadable start time, exits 0 so
    // the helper never waits on an unrelated process without a bound.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "try { $type = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'AgentLoop'), 'Run').DefineDynamicModule('AgentLoop').DefineType('Power', 'Public,Class'); $method = $type.DefinePInvokeMethod('SetThreadExecutionState', 'kernel32.dll', 'Public,Static,PinvokeImpl', 'Standard', [uint32], [Type[]]@([uint32]), 'Winapi', 'Auto'); $method.SetImplementationFlags('PreserveSig'); $power = $type.CreateType(); $result = $power::SetThreadExecutionState([uint32]2147483649); if ($result -eq [uint32]0) { exit 1 } } catch { exit 1 }",
      `$parent = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
      "if ($null -eq $parent) { exit 0 }",
      "try { $parentStart = $parent.StartTime; $helperStart = (Get-Process -Id $PID).StartTime; if ($parentStart -gt $helperStart) { exit 0 } } catch { exit 0 }",
      "try { $parent.WaitForExit() } catch { exit 1 }",
    ].join("; ");
    return {
      command: "cmd.exe",
      args: [
        "/d",
        "/c",
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
    };
  }
  return null;
}

/**
 * Holds one system sleep assertion for `pid` until that process ends. The macOS and Linux helper
 * runs in its own process group, so a Ctrl+C to the foreground group does not end it. The Windows
 * helper runs through `cmd.exe` with `CREATE_NO_WINDOW`, so it does not share this process's
 * console and PowerShell leaves the parent job and exits shortly after the parent ends. Returns the
 * helper child, or null when the host has no helper or the helper fails to start. Logs at most one
 * warning and never throws, so a failed assertion never fails a batch or a loop.
 * `state` defaults to the process-wide attempt, so a later call in one process does nothing.
 */
export function holdSleepAssertion({
  platform = process.platform,
  pid = process.pid,
  spawn = nodeSpawn,
  state = processAssertion,
} = {}) {
  if (state.attempted) return null;
  state.attempted = true;
  const helper = sleepAssertionCommand(platform, pid);
  if (helper === null) {
    logWarn(`the system sleep assertion could not be held on ${platform}; the run continues`);
    return null;
  }
  let warned = false;
  const warnOnce = (reason) => {
    if (warned) return;
    warned = true;
    logWarn(`the system sleep assertion could not be held: ${reason}; the run continues`);
  };
  let child;
  try {
    child = spawn(helper.command, helper.args, {
      stdio: "ignore",
      windowsHide: true,
      // A detached Windows helper exits at once, so only macOS and Linux detach into their own
      // process group.
      detached: platform !== "win32",
    });
  } catch (err) {
    warnOnce(errorLine(err));
    return null;
  }
  if (child === null || typeof child?.once !== "function") {
    warnOnce("the helper did not start");
    return null;
  }
  child.once("error", (err) => warnOnce(errorLine(err)));
  // A helper outlives the run while the assertion holds. Its exit while this process runs is a
  // lost assertion on every platform, including a zero exit.
  child.once("exit", (code) => {
    warnOnce(`the helper exited while the run was active (code ${code ?? "none"})`);
  });
  child.unref?.();
  return child;
}

// One `pmset -g log` event line: its local timestamp with offset, then Sleep, DarkWake, or Wake.
// `Wake Requests` is a request list, not a wake event.
const PMSET_EVENT =
  /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}) (Sleep|DarkWake|Wake)\s+(?!Requests\b)/;

/**
 * The milliseconds of [`since`, `until`] inside the sleep intervals of `pmset -g log` text.
 * Returns null when no Sleep, Wake, or DarkWake entry at or before `since` proves the state at
 * the window start. An empty log, or one that starts inside the window, gives no figure.
 */
export function asleepMsFromPmsetLog(text, since, until) {
  const events = [];
  for (const line of String(text).split("\n")) {
    const match = PMSET_EVENT.exec(line);
    if (match === null) continue;
    const time = Date.parse(match[1]);
    if (!Number.isFinite(time)) continue;
    events.push({ time, asleep: match[2] === "Sleep" });
  }
  events.sort((left, right) => left.time - right.time);
  const before = events.filter((event) => event.time <= since);
  if (before.length === 0) return null;
  let asleep = before.at(-1).asleep;
  let lastTime = since;
  let asleepMs = 0;
  for (const event of events) {
    if (event.time <= since) continue;
    if (event.time > until) break;
    if (asleep) asleepMs += event.time - lastTime;
    asleep = event.asleep;
    lastTime = event.time;
  }
  if (asleep) asleepMs += until - lastTime;
  return Math.max(0, Math.round(asleepMs));
}

/**
 * Reads the asleep part of [`since`, `until`] from the OS. Returns `{ known: true, asleepMs }` on
 * macOS, and `{ known: false }` on another platform. A bounded read that fails, or a log that
 * proves no sleep state at the window start, returns `{ known: false }`. The bounded
 * `pmset -g log` read is the proven source.
 *
 * `signal` cancels the bounded read and rejects with a cancel error.
 */
export async function readAsleepMs({
  since,
  until = Date.now(),
  platform = process.platform,
  run = execBounded,
  signal = null,
} = {}) {
  if (platform !== "darwin") return { known: false };
  if (signal?.aborted) throw canceledError();
  let result;
  try {
    result = await run("pmset", ["-g", "log"], {
      timeoutMs: ASLEEP_READ_TIMEOUT_MS,
      maxBuffer: ASLEEP_READ_MAX_BUFFER,
      ...(signal ? { signal } : {}),
    });
  } catch {
    // A failed read gives no figure, while a cancel ends the caller as a cancel.
    if (signal?.aborted) throw canceledError();
    return { known: false };
  }
  if (signal?.aborted) throw canceledError();
  if (
    result?.timedOut ||
    result?.isMaxBuffer ||
    result?.exitCode !== 0 ||
    typeof result?.stdout !== "string"
  ) {
    return { known: false };
  }
  const asleepMs = asleepMsFromPmsetLog(result.stdout, since, until);
  return asleepMs === null ? { known: false } : { known: true, asleepMs };
}

/** The warning line of a timed-out turn: the asleep figure, or that the host cannot give one. */
export function asleepLogLine({ known, asleepMs } = {}) {
  if (known === true && Number.isFinite(asleepMs)) {
    return `the host spent ${Math.round(asleepMs / 1000)} seconds asleep during the timed-out turn`;
  }
  return "the host sleep time during the timed-out turn is not known";
}

/**
 * Logs the asleep part of a timed-out turn from the timer stamps on `error`. A missing stamp or a
 * failed read logs the not-known line. A cancel on `signal` ends the read wait with a cancel error
 * and logs no line. The read never changes the turn result.
 */
export async function logTimedOutTurnAsleep(error, { readAsleep = readAsleepMs, signal } = {}) {
  // An aborted run starts no read, so a dropped read rejection cannot end the process early.
  if (signal?.aborted) throw canceledError();
  let asleep = { known: false };
  const timeoutStartedAt = readProp(error, "timeoutStartedAt");
  const timeoutEndedAt = readProp(error, "timeoutEndedAt");
  if (Number.isFinite(timeoutStartedAt) && Number.isFinite(timeoutEndedAt)) {
    try {
      asleep = await readOrCancel(
        readAsleep({
          since: timeoutStartedAt,
          until: timeoutEndedAt,
          ...(signal ? { signal } : {}),
        }),
        signal,
      );
    } catch (err) {
      // Only the caller's aborted signal ends the turn as a cancel. Every other read error
      // gives no figure.
      if (signal?.aborted && readProp(err, "isCanceled")) throw err;
    }
  }
  if (signal?.aborted) throw canceledError();
  logWarn(asleepLogLine(asleep));
}

// Ends a read at once when `signal` aborts, even when the read ignores the signal.
function readOrCancel(read, signal) {
  if (!signal) return read;
  // The handler attaches before any abort check, so no read rejection goes unhandled.
  const settled = read.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(canceledError());
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    settled.then((outcome) => {
      signal.removeEventListener("abort", onAbort);
      if ("error" in outcome) reject(outcome.error);
      else resolve(outcome.value);
    });
  });
}
