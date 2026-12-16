import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { ownerAlive, pidAlive, processStartTime } from "../../src/lib/process-identity.mjs";
import { withStateLock } from "../../src/lib/state-lock.mjs";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";

// The start-time query runs `ps` or PowerShell. Its failure modes (error, timeout,
// empty or unparseable output) cannot be produced on demand with the real command,
// so `execBounded` is replaced by a stub that answers each query with a chosen result.
// `err` stands for the result of a failed query: a spawn error or a timeout. `overflow`
// stands for an output that exceeded the buffer limit and was cut, with exit code 0.
let answer = { err: null, out: "", overflow: false };
let calls = [];

vi.mock("../../src/lib/exec.mjs", () => ({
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
  const prelude = [
    "$global:CimCalls=0",
    "$global:CimMode='value'",
    "$global:StMode='empty'",
    "function Get-CimInstance { param($ClassName,$Filter) $global:CimCalls++; if($global:CimMode -eq 'throw'){throw 'cim denied'}; if($global:CimMode -eq 'none'){return $null}; [pscustomobject]@{CreationDate=[DateTimeOffset]::FromUnixTimeSeconds(1600000000).UtcDateTime} }",
    "Update-TypeData -TypeName System.Diagnostics.Process -MemberType ScriptProperty -MemberName StartTime -Value { if($global:StMode -eq 'empty'){$null} elseif($global:StMode -eq 'throw'){throw 'denied'} else {[DateTimeOffset]::FromUnixTimeSeconds(1500000000).UtcDateTime} } -Force",
  ].join("\n");
  const caseRun = (name, stMode, cimMode, script) =>
    [
      `$global:StMode='${stMode}'; $global:CimMode='${cimMode}'; $global:CimCalls=0`,
      `$caseOut = & { ${script} }`,
      `Write-Output ("${name}|" + $global:CimCalls + "|" + (@($caseOut) -join ","))`,
    ].join("\n");
  const script = [
    prelude,
    caseRun("empty", "empty", "value", liveScript),
    caseRun("throw", "throw", "value", liveScript),
    caseRun("readable", "value", "value", liveScript),
    caseRun("bothfail", "empty", "throw", liveScript),
    caseRun("absent", "value", "none", absentScript),
  ].join("\n");
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 55000,
  });
  psResults = { status: run.status, stderr: run.stderr ?? "", lines: {} };
  for (const line of (run.stdout ?? "").split(/\r?\n/)) {
    const [name, cimCalls, value] = line.split("|");
    if (name) {
      psResults.lines[name] = { cimCalls, value };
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
  expect(psCase(ctx)?.empty).toEqual({ cimCalls: "1", value: "1600000000" });
});

// Usefulness: verifies a throwing StartTime read falls back to the CIM
// CreationDate epoch, so a denied StartTime still gives a stamp.
test("a throwing StartTime gives the CIM epoch under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.throw).toEqual({ cimCalls: "1", value: "1600000000" });
});

// Usefulness: verifies a readable StartTime makes no CIM query and wins, so
// the common path pays no CIM cost and keeps its current source.
test("a readable StartTime makes no CIM query under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.readable).toEqual({ cimCalls: "0", value: "1500000000" });
});

// Usefulness: verifies both reads failing prints no digits, so no error text
// or default date becomes a stamp and the pid reads alive.
test("both reads failing prints no stamp under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.bothfail).toEqual({ cimCalls: "1", value: "" });
});

// Usefulness: verifies an absent process prints no stamp under real
// PowerShell, so a dead pid is not given a reused-pid stamp.
test("an absent process prints no stamp under real PowerShell", (ctx) => {
  expect(psCase(ctx)?.absent).toEqual({ cimCalls: "1", value: "" });
});
