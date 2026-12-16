import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { ownerAlive, pidAlive, processStartTime } from "../../src/lib/process-identity.mjs";
import { withStateLock } from "../../src/lib/state-lock.mjs";
import { statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { exists, removePath, trackedTempDir } from "../fs-helpers.mjs";

// The start-time query runs `ps` or PowerShell. Its failure modes (error, timeout,
// empty or unparseable output) cannot be produced on demand with the real command,
// so `execBounded` is replaced by a stub that answers each query with a chosen result.
// `err` stands for the result of a failed query: a spawn error or a timeout. `overflow`
// stands for an output that exceeded the buffer limit and was cut, with exit code 0.
let answer = { err: null, out: "", overflow: false };
let calls = [];

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  execBounded: vi.fn(async (command, args) => {
    calls.push({ command, args });
    return answer.err
      ? { exitCode: undefined, stdout: "", timedOut: Boolean(answer.err.killed) }
      : {
          exitCode: 0,
          stdout: answer.out,
          timedOut: false,
          isMaxBuffer: Boolean(answer.overflow),
        };
  }),
}));

// The darwin query path is the one under test, so the platform is fixed to it.
const realPlatform = process.platform;

beforeAll(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
});

afterAll(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
});

let dirs = [];

afterEach(async () => {
  for (const dir of dirs) {
    await removePath(dir);
  }
  dirs = [];
});

const FAILURES = [
  ["a failed query", { err: new Error("spawn ps ENOENT"), out: "" }],
  ["a timed-out query", { err: Object.assign(new Error("timeout"), { killed: true }), out: "" }],
  [
    "an overflowed read of a valid line",
    { err: null, out: "Thu Jan  1 00:01:00 1970\n", overflow: true },
  ],
  ["an empty answer", { err: null, out: "  \n" }],
  ["an unparseable answer", { err: null, out: "mar.  6 oct. 04:22:29 2026\n" }],
  ["a 31st of a 30-day month", { err: null, out: "Tue Jun 31 10:00:00 2026\n" }],
  ["a 29th of February in a common year", { err: null, out: "Mon Feb 29 10:00:00 2027\n" }],
  ["hour 24", { err: null, out: "Tue Jan  6 24:00:00 2026\n" }],
  ["second 60", { err: null, out: "Tue Jan  6 10:00:60 2026\n" }],
];

// Usefulness: verifies every failed, timed-out, empty, or unparseable read of the
// current start time counts as alive, so an unknown stamp never frees a live lock.
test.each(FAILURES)("a live lock is kept after %s", async (_name, result) => {
  answer = result;
  const dir = await trackedTempDir("runstate-starttime-", dirs);
  const lockFile = join(dir, "state.lock");
  await writeFile(
    lockFile,
    JSON.stringify({ pid: process.pid, startedAt: "old", startTime: "darwin-lstart:86400" }),
    "utf8",
  );

  await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
    /locked by a live process/,
  );
});

// Usefulness: verifies processStartTime reports an unreadable start time as null, so
// a caller can tell it from a real stamp.
test.each(FAILURES)("processStartTime is null after %s", async (_name, result) => {
  answer = result;

  await expect(processStartTime(process.pid)).resolves.toBeNull();
});

// Usefulness: verifies a valid `ps` line, a leap day included, parses to the epoch
// seconds of that UTC time, so the calendar check rejects only dates that do not exist.
test.each([
  ["Thu Jan  1 00:01:00 1970", 60],
  ["Sat Feb 29 12:00:00 2020", 1_582_977_600],
])("processStartTime parses %j", async (out, epoch) => {
  answer = { err: null, out: `${out}\n` };

  await expect(processStartTime(process.pid)).resolves.toBe(`darwin-lstart:${epoch}`);
});

// Usefulness: verifies a stamp of the same kind that differs beyond the tolerance is a
// reused pid, so the lock is taken over (the positive case of the alive-on-failure rule).
test("a lock whose recorded stamp differs from the current one is taken over", async () => {
  answer = { err: null, out: "Thu Jan  1 00:01:00 1970\n" };
  const dir = await trackedTempDir("runstate-starttime-", dirs);
  const lockFile = join(dir, "state.lock");
  await writeFile(
    lockFile,
    JSON.stringify({ pid: process.pid, startedAt: "old", startTime: "darwin-lstart:86400" }),
    "utf8",
  );

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
});

// Usefulness: verifies a recorded epoch stamp that is not plain digits (not finite,
// signed, fractional, exponential, empty, or with extra parts) never frees a lock on
// either epoch platform; the fresh read is valid, so only the recorded value decides.
test.each([
  ["darwin", "darwin-lstart", "Thu Jan  1 00:01:00 1970\n"],
  ["win32", "win32-creation", "60\n"],
])("a live lock with a malformed %s stamp is kept", async (platform, kind, out) => {
  const dir = await trackedTempDir("runstate-starttime-", dirs);
  answer = { err: null, out };
  Object.defineProperty(process, "platform", { value: platform });
  try {
    const values = ["Infinity", "1e999", "NaN", "abc", "", "-5", "1.5", "12:34", "0x10"];
    for (const [i, value] of values.entries()) {
      const lockFile = join(dir, `state.${i}.lock`);
      await writeFile(
        lockFile,
        JSON.stringify({ pid: process.pid, startedAt: "old", startTime: `${kind}:${value}` }),
        "utf8",
      );

      await expect(withStateLock(lockFile, async () => "ran")).rejects.toThrow(
        /locked by a live process/,
      );
    }
  } finally {
    Object.defineProperty(process, "platform", { value: "darwin" });
  }
});

function withWin32(run) {
  return async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      calls = [];
      await run();
    } finally {
      Object.defineProperty(process, "platform", { value: "darwin" });
    }
  };
}

// Usefulness: verifies one Windows query that prints plain epoch digits gives a
// win32-creation stamp, so a readable StartTime needs no second query process.
test(
  "a win32 query with epoch digits gives a win32-creation stamp in one query",
  withWin32(async () => {
    answer = { err: null, out: "1600000000\n" };
    await expect(processStartTime(process.pid)).resolves.toBe("win32-creation:1600000000");
    expect(calls).toHaveLength(1);
  }),
);

// Usefulness: verifies both Windows reads failing gives no stamp and a live pid
// still reads as alive, so an unreadable reused pid never frees a lock.
test(
  "both win32 reads failing keeps a live pid alive",
  withWin32(async () => {
    expect(pidAlive(process.ppid)).toBe(true);
    answer = { err: new Error("spawn powershell.exe ENOENT"), out: "" };
    await expect(processStartTime(process.ppid)).resolves.toBeNull();
    await expect(
      ownerAlive({ pid: process.ppid, startTime: "win32-creation:1600000000" }),
    ).resolves.toBe(true);
  }),
);

// Usefulness: verifies an absent process gives no stamp on Windows, so a dead
// owner is settled by the pid probe and not by a made-up stamp.
test(
  "an absent process gives a null win32 stamp",
  withWin32(async () => {
    answer = { err: null, out: "" };
    await expect(processStartTime(2147483647)).resolves.toBeNull();
  }),
);

// The production Windows script is captured through the stub and run under real
// PowerShell in one process, with a StartTime override and a CIM shadow per case.
// The readable case returns a fixed epoch, so a case whose override did not take
// effect fails instead of passing on the real process values.
let psResults = null;

beforeAll(async () => {
  if (realPlatform !== "win32") {
    return;
  }
  Object.defineProperty(process, "platform", { value: "win32" });
  let liveScript;
  let absentScript;
  try {
    calls = [];
    answer = { err: null, out: "", overflow: false };
    await processStartTime(process.pid);
    liveScript = calls.at(-1).args.at(-1);
    calls = [];
    await processStartTime(2147483647);
    absentScript = calls.at(-1).args.at(-1);
  } finally {
    Object.defineProperty(process, "platform", { value: "darwin" });
  }
  const absentPid = 2147483647;
  const prelude = [
    "$global:CimCalls=0",
    "$global:CimMode='value'",
    "$global:StMode='empty'",
    "$global:ExpectedPid=0",
    "function Get-CimInstance { param($ClassName,$Filter) $global:CimCalls++; if($global:CimMode -eq 'throw'){throw 'cim denied'}; if($global:CimMode -eq 'none'){return $null}; $wanted=0; if($Filter -like 'ProcessId=*'){$wanted=[int]$Filter.Substring(10)}; if($ClassName -eq 'Win32_Process' -and $wanted -eq $global:ExpectedPid){return [pscustomobject]@{CreationDate=[DateTimeOffset]::FromUnixTimeSeconds(1600000000).UtcDateTime}}; return $null }",
    "Update-TypeData -TypeName System.Diagnostics.Process -MemberType ScriptProperty -MemberName StartTime -Value { if($global:StMode -eq 'empty'){$null} else {[DateTimeOffset]::FromUnixTimeSeconds(1500000000).UtcDateTime} } -Force",
  ].join("\n");
  const caseRun = (name, stMode, cimMode, expectedPid, script) =>
    [
      `$global:StMode='${stMode}'; $global:CimMode='${cimMode}'; $global:CimCalls=0; $global:ExpectedPid=${expectedPid}`,
      `$merged = & { ${script} } 2>&1
$caseOut = @($merged | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] })
$errCount = @($merged | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] }).Count`,
      `Write-Output ("${name}|" + $global:CimCalls + "|" + (@($caseOut) -join ",") + "|" + $errCount)`,
    ].join("\n");
  const script = [
    prelude,
    caseRun("empty", "empty", "value", process.pid, liveScript),
    caseRun("readable", "value", "value", process.pid, liveScript),
    caseRun("bothfail", "empty", "throw", process.pid, liveScript),
    caseRun("absent", "value", "none", absentPid, absentScript),
    caseRun("reject", "value", "value", absentPid, absentScript),
  ].join("\n");
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 8000,
  });
  psResults = { status: run.status, stderr: run.stderr ?? "", lines: {} };
  for (const line of (run.stdout ?? "").split(/\r?\n/)) {
    const [name, cimCalls, value, errors] = line.split("|");
    if (name) {
      psResults.lines[name] = { cimCalls, value, errors };
    }
  }
});

function psCase(ctx) {
  if (realPlatform !== "win32") {
    ctx.skip();
    return null;
  }
  expect(psResults?.status, psResults?.stderr).toBe(0);
  return psResults.lines;
}

// Usefulness: verifies an empty StartTime falls back to the CIM CreationDate
// epoch, so a live process the user cannot open still gives a stamp.
test("an empty StartTime gives the CIM epoch under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.empty).toEqual({ cimCalls: "1", value: "1600000000", errors: "0" });
});

// Usefulness: verifies a GetProcessById exception on the first read falls
// back to the CIM CreationDate epoch for that pid, so the first try/catch is
// what turns a rejected pid into a stamp.
test("a pid GetProcessById rejects gives the CIM epoch under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.reject).toEqual({ cimCalls: "1", value: "1600000000", errors: "0" });
});

// Usefulness: verifies a readable StartTime makes no CIM query and wins, so
// the common path pays no CIM cost and keeps its current source.
test("a readable StartTime makes no CIM query under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.readable).toEqual({ cimCalls: "0", value: "1500000000", errors: "0" });
});

// Usefulness: verifies both reads failing prints no digits, so no error text
// or default date becomes a stamp and the pid reads alive.
test("both reads failing prints no stamp under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.bothfail).toEqual({ cimCalls: "1", value: "", errors: "0" });
});

// Usefulness: verifies an absent process prints no stamp under real
// PowerShell, so a dead pid is not given a reused-pid stamp.
test("an absent process prints no stamp under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.absent).toEqual({ cimCalls: "1", value: "", errors: "0" });
});

// The remove-state cases feed the epoch the captured production script printed
// for an empty StartTime (the CIM value) through the execBounded stub under
// win32, so the removal case fails when the fallback is removed. On a host
// without PowerShell the stubbed epoch is the JavaScript-side case.
function fallbackEpoch() {
  if (realPlatform !== "win32") {
    return "1600000000";
  }
  expect(psResults?.status, psResults?.stderr).toBe(0);
  return psResults.lines?.empty?.value;
}

async function writeTerminalRun(recordedStamp) {
  const root = await trackedTempDir("runstate-remove-state-", dirs);
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = root;
  const cwd = join(root, "work-tree");
  const paths = statePaths({ cwd });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(
    paths.stateFile,
    `${JSON.stringify({
      cwd,
      lifecycle: "finished",
      lastDispatch: {
        role: "worker",
        turnTmpdir: { child: { pid: process.ppid, startTime: recordedStamp } },
      },
    })}\n`,
  );
  return {
    cwd,
    paths,
    restore() {
      if (previous === undefined) {
        delete process.env.AGENT_LOOP_RUNS_ROOT;
      } else {
        process.env.AGENT_LOOP_RUNS_ROOT = previous;
      }
    },
  };
}

// Usefulness: verifies removeState removes a terminal run when the current
// stamp comes from the CIM fallback and differs from the recorded stamp, so
// a reused child pid does not keep the directory.
test(
  "removeState removes a terminal run whose recorded child stamp differs from the fallback stamp",
  withWin32(async () => {
    expect(pidAlive(process.ppid)).toBe(true);
    answer = { err: null, out: `${fallbackEpoch()}\n` };
    await expect(processStartTime(process.ppid)).resolves.toBe("win32-creation:1600000000");
    const run = await writeTerminalRun("win32-creation:1599900000");
    try {
      const result = await executeRoleCommand(parseRoleArgs(["remove-state", "--cwd", run.cwd]));
      expect(result.exitCode).toBe(0);
      expect(result.payload.removed).toBe(true);
      expect(await exists(run.paths.stateDir)).toBe(false);
    } finally {
      run.restore();
    }
  }),
);

// Usefulness: verifies removeState keeps a terminal run when the fallback
// stamp matches the recorded stamp, so a child that still runs keeps its
// directory and a mismatched fallback value flips the outcome to removal.
test(
  "removeState keeps a terminal run whose recorded child stamp matches the fallback stamp",
  withWin32(async () => {
    expect(pidAlive(process.ppid)).toBe(true);
    answer = { err: null, out: `${fallbackEpoch()}\n` };
    await expect(processStartTime(process.ppid)).resolves.toBe("win32-creation:1600000000");
    const run = await writeTerminalRun("win32-creation:1600000000");
    try {
      const result = await executeRoleCommand(parseRoleArgs(["remove-state", "--cwd", run.cwd]));
      expect(result.exitCode).not.toBe(0);
      expect(result.payload.removed).toBe(false);
      expect(result.payload.reason).toMatch(/live child/i);
      expect(await exists(run.paths.stateDir)).toBe(true);
    } finally {
      run.restore();
    }
  }),
);
