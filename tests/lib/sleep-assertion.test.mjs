import { spawn } from "node:child_process";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import {
  asleepLogLine,
  asleepMsFromPmsetLog,
  holdSleepAssertion,
  readAsleepMs,
  sleepAssertionCommand,
} from "../../src/lib/sleep-assertion.mjs";
import { removePath } from "../fs-helpers.mjs";
import { within } from "../wait-helpers.mjs";

// Real lines from `pmset -g log` on macOS, 1 Dec 2026, with the same columns as the source.
// The 09:00 Wake line is synthetic, so a window before the first real Sleep has a known state.
const PMSET_LOG = [
  "2026-12-01 09:00:00 +0800 Wake                \tWake from Normal Sleep [CDNVA] : due to UserActivity Using BATT (Charge:100%) 5 secs",
  "2026-12-01 09:38:04 +0800 Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active Using Batt (Charge:100%) 595 secs",
  "2026-12-01 09:47:59 +0800 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to NUB.SPMI0.SW3 nub-spmi0.0x02 rtc/Maintenance Using BATT (Charge:100%) 9 secs",
  "2026-12-01 09:48:08 +0800 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using Batt (Charge:100%) 902 secs",
  "2026-12-01 10:03:10 +0800 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to smc.sysState.Wake(0x70070000) wifibt SMC.OutboxNotEmpty/ Using BATT (Charge:100%) 13 secs",
].join("\n");

const at = (text) => Date.parse(text);

// Usefulness: checks the macOS helper waits on this process so the assertion ends with the run.
test("the macOS helper is caffeinate waiting on the process id", () => {
  expect(sleepAssertionCommand("darwin", 4242)).toEqual({
    command: "caffeinate",
    args: ["-i", "-w", "4242"],
  });
});

// Usefulness: checks the Linux helper blocks sleep through systemd-inhibit and tracks the parent.
test("the Linux helper uses systemd-inhibit with a parent liveness wait", () => {
  const helper = sleepAssertionCommand("linux", 4242);
  expect(helper.command).toBe("systemd-inhibit");
  expect(helper.args).toContain("--what=idle:sleep");
  expect(helper.args).toContain("--mode=block");
  expect(helper.args).toContain('while kill -0 "$1" 2>/dev/null; do sleep 1; done');
  expect(helper.args.at(-1)).toBe("4242");
});

// Usefulness: checks the Windows helper sets the execution state in memory without Add-Type and
// exits with the parent.
test("the Windows helper keeps the system awake until the parent ends", () => {
  const helper = sleepAssertionCommand("win32", 4242);
  expect(helper.command).toBe("powershell.exe");
  const script = helper.args.at(-1);
  expect(script).not.toContain("Add-Type");
  expect(script).toContain(
    "[AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'AgentLoop'), 'Run')",
  );
  expect(script).toContain(".DefineDynamicModule('AgentLoop')");
  expect(script).toContain(".DefineType('Power', 'Public,Class')");
  expect(script).toContain(
    ".DefinePInvokeMethod('SetThreadExecutionState', 'kernel32.dll', 'Public,Static,PinvokeImpl', 'Standard', [uint32], [Type[]]@([uint32]), 'Winapi', 'Auto')",
  );
  expect(script).toContain(".SetImplementationFlags('PreserveSig')");
  expect(script).toContain(".CreateType()");
  expect(script).toContain("$ErrorActionPreference = 'Stop'");
  expect(script).toContain("[uint32]2147483649");
  expect(script).toContain("if ($result -eq [uint32]0) { exit 1 }");
  expect(script).toContain("} catch {\n  exit 1\n}");
  expect(script).toContain("if ($null -eq $parent) { exit 0 }");
  expect(script).toContain("try { $parent.WaitForExit() } catch { exit 1 }");
  expect(script).not.toContain("Start-Sleep");
  expect(script).toContain("4242");
});

// Usefulness: checks the helper is spawned once in its own process group with ignored stdio and unref.
test("the helper is spawned once in its own process group", () => {
  const child = {
    once: vi.fn(),
    unref: vi.fn(),
  };
  const spawn = vi.fn(() => child);
  const state = { attempted: false };
  const first = holdSleepAssertion({ platform: "darwin", pid: 4242, spawn, state });
  const second = holdSleepAssertion({ platform: "darwin", pid: 4242, spawn, state });
  expect(first).toBe(child);
  expect(second).toBeNull();
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn).toHaveBeenCalledWith("caffeinate", ["-i", "-w", "4242"], {
    stdio: "ignore",
    windowsHide: true,
    detached: true,
  });
  expect(child.unref).toHaveBeenCalledTimes(1);
});

// Usefulness: checks the real Windows helper outlives its parent process and ends after it.
test.skipIf(process.platform !== "win32")(
  "the real Windows helper stays alive until the parent ends",
  async () => {
    const startedAt = performance.now();
    // Every deadline is absolute from the case start. The ready deadline (parent spawn and
    // marker) equals the earlier case's 1500 ms dwell plus its 5000 ms exit wait, the whole
    // time a helper start had before; it is not a larger allowance. The exit deadline caps
    // the 5000 ms post-kill wait at 11500 ms, and teardown ends by 14500 ms.
    const readyDeadline = startedAt + 6500;
    const exitDeadline = startedAt + 11500;
    const teardownDeadline = startedAt + 14500;
    // Whole milliseconds left until an absolute deadline, capped when the caller has its own
    // bound. Null means no wait may start: less than 1 ms remains.
    const boundedMs = (deadline, capMs = Infinity) => {
      const left = Math.min(capMs, Math.floor(deadline - performance.now()));
      return left >= 1 ? left : null;
    };
    const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    const observed = new WeakMap();
    const observe = (child) => {
      if (!observed.has(child)) {
        observed.set(
          child,
          new Promise((resolve) => {
            child.once("close", (code, signal) => resolve({ outcome: "close", code, signal }));
            child.once("error", (error) => resolve({ outcome: "error", error }));
          }),
        );
      }
      return observed.get(child);
    };
    const settle = (child, ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ outcome: "alive" }), ms);
        observe(child).then((result) => {
          clearTimeout(timer);
          resolve(result);
        });
      });
    observe(parent);
    let helper = null;
    let markerAt = null;
    let parentEndedAt = null;
    observe(parent).then(() => {
      parentEndedAt = performance.now();
    });
    // The recurrence data of this section, from values this case already observes. No extra
    // process starts for it.
    const failureData = () =>
      JSON.stringify({
        marker:
          markerAt === null
            ? "did not arrive"
            : Math.round(markerAt - startedAt) + " ms after case start",
        parentEnded:
          parentEndedAt === null
            ? "had not ended"
            : Math.round(parentEndedAt - startedAt) + " ms after case start",
        helperPid: helper?.pid ?? null,
        helperState:
          helper === null
            ? "not started"
            : helper.exitCode === null && helper.signalCode === null
              ? "alive"
              : "closed",
        helperExitCode: helper?.exitCode ?? null,
        helperSignal: helper?.signalCode ?? null,
      });
    try {
      const parentSpawnWaitMs = boundedMs(readyDeadline);
      const parentSpawned =
        parentSpawnWaitMs === null
          ? { outcome: "timeout" }
          : await new Promise((resolve) => {
              const timer = setTimeout(() => resolve({ outcome: "timeout" }), parentSpawnWaitMs);
              parent.once("spawn", () => {
                clearTimeout(timer);
                resolve({ outcome: "spawn" });
              });
              parent.once("error", (error) => {
                clearTimeout(timer);
                resolve({ outcome: "error", error });
              });
            });
      expect(
        parentSpawned.outcome,
        "the stand-in parent did not spawn by the 6500 ms ready deadline from case start (spawn wait: " +
          parentSpawned.outcome +
          (parentSpawned.error ? ", " + parentSpawned.error.message : "") +
          ")",
      ).toBe("spawn");
      // The real helper gives no ready signal, and its start (powershell.exe start and the
      // reflection emit setup) takes unbounded wall time under load. The test spawn starts the
      // real command with the real script changed in two ways only: stdout is a pipe, and
      // one line directly before the WaitForExit line reads $parent.Handle (so the helper
      // holds the process handle it then waits on) and writes a ready marker to stdout.
      // The parent ends only after that marker arrives, by the ready deadline above, so the
      // helper start time no longer sits inside the post-kill exit wait.
      const readyMarker = "agent-loop-helper-ready";
      let insertError = null;
      const spawnWithReadyMarker = (command, args, options) => {
        const scriptIndex = args.length - 1;
        const scriptLines = String(args[scriptIndex]).split("\n");
        const waitIndex = scriptLines.findIndex((line) => line.includes("$parent.WaitForExit()"));
        if (waitIndex === -1) {
          insertError = new Error(
            "the Windows helper script no longer holds its WaitForExit line, so the ready marker cannot be inserted before it",
          );
          throw insertError;
        }
        scriptLines.splice(
          waitIndex,
          0,
          `  $null = $parent.Handle; [Console]::WriteLine('${readyMarker}'); [Console]::Out.Flush()`,
        );
        const markedArgs = [...args];
        markedArgs[scriptIndex] = scriptLines.join("\n");
        return spawn(command, markedArgs, {
          ...options,
          stdio: ["ignore", "pipe", "ignore"],
        });
      };
      const waitForMarker = (child, waitMs) =>
        new Promise((resolve) => {
          let buffered = "";
          function finish(result) {
            clearTimeout(timer);
            child.stdout?.off("data", onData);
            resolve(result);
          }
          function onData(chunk) {
            buffered += chunk;
            if (buffered.includes(readyMarker)) {
              markerAt = performance.now();
              finish({ outcome: "ready" });
            }
          }
          const timer = setTimeout(() => finish({ outcome: "timeout" }), waitMs);
          child.stdout?.on("data", onData);
          observe(child).then(finish);
        });
      helper = holdSleepAssertion({
        platform: "win32",
        pid: parent.pid,
        spawn: spawnWithReadyMarker,
        state: { attempted: false },
      });
      expect(
        insertError?.message ?? null,
        "the real helper script must hold its WaitForExit line so the ready marker can be inserted before it",
      ).toBeNull();
      expect(helper).not.toBeNull();
      observe(helper);
      const markerWaitMs = boundedMs(readyDeadline);
      const ready =
        markerWaitMs === null ? { outcome: "timeout" } : await waitForMarker(helper, markerWaitMs);
      expect(
        ready,
        "the Windows helper ready marker did not arrive by the 6500 ms ready deadline from case start, or the helper closed first; " +
          failureData(),
      ).toEqual({ outcome: "ready" });
      expect(helper.exitCode).toBeNull();
      expect(helper.signalCode).toBeNull();
      expect(parent.exitCode).toBeNull();
      expect(parent.signalCode).toBeNull();
      parent.kill();
      const exitWaitMs = boundedMs(exitDeadline, 5000);
      const exited =
        exitWaitMs === null ? { outcome: "timeout" } : await settle(helper, exitWaitMs);
      expect(
        exited,
        "the helper did not close within 5000 ms of the parent end and by the 11500 ms exit deadline from case start; " +
          failureData(),
      ).toEqual({ outcome: "close", code: 0, signal: null });
    } finally {
      if (helper?.pid && helper.exitCode === null && helper.signalCode === null) helper.kill();
      if (parent.exitCode === null && parent.signalCode === null) parent.kill();
      const teardownWaitMs = boundedMs(teardownDeadline, 3000);
      let timer;
      const timeout = new Promise((resolve) => {
        timer =
          teardownWaitMs === null
            ? null
            : setTimeout(() => resolve({ timedOut: true }), teardownWaitMs);
      });
      const children = helper === null ? [parent] : [helper, parent];
      const teardown =
        teardownWaitMs === null
          ? { timedOut: true }
          : await Promise.race([
              Promise.all(children.map((child) => observe(child))).then(() => ({
                timedOut: false,
              })),
              timeout,
            ]);
      if (timer !== null) clearTimeout(timer);
      expect(
        teardown.timedOut,
        "teardown did not end within 3000 ms and by the 14500 ms teardown deadline from case start; " +
          failureData(),
      ).toBe(false);
    }
  },
);

// Usefulness: checks the Windows helper leaves no file in an isolated temporary directory when it
// ends while starting or early, so no compiler file stays behind.
// Process: one Windows-only case starts three helpers in sequence and ends each early. The test
// process is the parent, so no stand-in parent runs and the count stays low for this entry point.
test.skipIf(process.platform !== "win32")(
  "the Windows helper leaves no file when ended early in an isolated temporary directory",
  async () => {
    const isolated = await mkdtemp(join(tmpdir(), "sleep-helper-tmp-"));
    const helper = sleepAssertionCommand("win32", process.pid);
    try {
      for (const delayMs of [0, 150, 300]) {
        const child = spawn(helper.command, helper.args, {
          stdio: "ignore",
          windowsHide: true,
          detached: false,
          env: { ...process.env, TEMP: isolated, TMP: isolated, TMPDIR: isolated },
        });
        const closed = new Promise((resolve) => {
          child.once("close", (code, signal) => resolve({ code, signal }));
        });
        const spawned = await within(
          new Promise((resolve, reject) => {
            child.once("spawn", () => resolve(true));
            child.once("error", reject);
          }),
          5000,
          "The Windows helper spawn",
        );
        expect(spawned).toBe(true);
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await within(closed, 5000, "The early-ended Windows helper exit");
        expect(await readdir(isolated, { recursive: true }), "delay " + delayMs + " ms").toEqual(
          [],
        );
      }
    } finally {
      await removePath(isolated);
    }
  },
);

// Usefulness: checks each platform's spawn keeps the form that holds its helper alive.
test("the Windows spawn stays attached and the other platforms detach", () => {
  const spawns = {};
  for (const platform of ["darwin", "linux", "win32"]) {
    const child = { once: vi.fn(), unref: vi.fn() };
    spawns[platform] = vi.fn(() => child);
    holdSleepAssertion({
      platform,
      pid: 4242,
      spawn: spawns[platform],
      state: { attempted: false },
    });
  }
  expect(spawns.darwin.mock.calls[0][2]).toEqual({
    stdio: "ignore",
    windowsHide: true,
    detached: true,
  });
  expect(spawns.linux.mock.calls[0][2].detached).toBe(true);
  expect(spawns.win32.mock.calls[0][2]).toEqual({
    stdio: "ignore",
    windowsHide: true,
    detached: false,
  });
});

// Usefulness: checks a spawn failure warns once and never fails the run.
test("a spawn failure logs one warning and returns null", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = holdSleepAssertion({
      platform: "darwin",
      pid: 4242,
      spawn: () => {
        throw new Error("spawn failed");
      },
      state: { attempted: false },
    });
    expect(result).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain("sleep assertion");
  } finally {
    error.mockRestore();
  }
});

// Usefulness: checks an early helper failure warns once and keeps the run alive.
test("an early helper exit logs one warning", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const handlers = new Map();
  const child = {
    once: (event, fn) => handlers.set(event, fn),
    unref: () => {},
  };
  try {
    holdSleepAssertion({
      platform: "darwin",
      pid: 4242,
      spawn: () => child,
      state: { attempted: false },
    });
    handlers.get("exit")?.(1, null);
    handlers.get("error")?.(new Error("ENOENT"));
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain("sleep assertion");
  } finally {
    error.mockRestore();
  }
});

// Usefulness: checks a zero helper exit after startup still logs a lost assertion.
test("a later zero helper exit logs one warning", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const handlers = new Map();
  const child = {
    once: (event, fn) => handlers.set(event, fn),
    unref: () => {},
  };
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    holdSleepAssertion({
      platform: "darwin",
      pid: 4242,
      spawn: () => child,
      state: { attempted: false },
    });
    now.mockReturnValue(2500);
    handlers.get("exit")?.(0, null);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain("sleep assertion");
  } finally {
    now.mockRestore();
    error.mockRestore();
  }
});

// Usefulness: checks a platform with no proven helper logs one warning and continues.
test("an unsupported platform logs one warning", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(
      holdSleepAssertion({ platform: "freebsd", pid: 4242, state: { attempted: false } }),
    ).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
  } finally {
    error.mockRestore();
  }
});

// Usefulness: checks the parser sums the sleep intervals inside the window only.
test("the parser sums only the asleep part of the window", () => {
  const since = at("2026-12-01T09:30:00+08:00");
  const until = at("2026-12-01T10:00:00+08:00");
  expect(asleepMsFromPmsetLog(PMSET_LOG, since, until)).toBe(1_307_000);
});

// Usefulness: checks a window that starts inside a sleep counts from the window start.
test("the parser clips a sleep that started before the window", () => {
  const since = at("2026-12-01T09:40:00+08:00");
  const until = at("2026-12-01T09:50:00+08:00");
  expect(asleepMsFromPmsetLog(PMSET_LOG, since, until)).toBe(591_000);
});

// Usefulness: checks an empty log or a window before the first event gives no figure.
test("the parser refuses a window with no earlier event", () => {
  const since = at("2026-12-01T08:00:00+08:00");
  const until = at("2026-12-01T08:30:00+08:00");
  expect(asleepMsFromPmsetLog("", since, until)).toBeNull();
  expect(asleepMsFromPmsetLog(PMSET_LOG, since, until)).toBeNull();
});

// Usefulness: checks a log that starts inside the window gives no figure.
test("the parser refuses a log that starts inside the window", () => {
  const since = at("2026-12-01T09:30:00+08:00");
  const until = at("2026-12-01T10:00:00+08:00");
  const inside = PMSET_LOG.split("\n").slice(1).join("\n");
  expect(asleepMsFromPmsetLog(inside, since, until)).toBeNull();
  expect(
    asleepMsFromPmsetLog(
      "2026-12-01 09:47:59 +0800 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to NUB.SPMI0.SW3 nub-spmi0.0x02 rtc/Maintenance Using BATT (Charge:100%) 9 secs",
      since,
      until,
    ),
  ).toBeNull();
});

// Usefulness: checks the read is bounded and returns no figure on a failed read.
test("a failed pmset read gives no asleep figure", async () => {
  let options = null;
  const result = await readAsleepMs({
    platform: "darwin",
    since: 0,
    until: 1000,
    run: async (_command, _args, passed) => {
      options = passed;
      return { exitCode: 1, timedOut: false, stdout: "" };
    },
  });
  expect(result).toEqual({ known: false });
  expect(options.timeoutMs).toBeGreaterThan(0);
  expect(options.maxBuffer).toBeGreaterThan(0);
  expect(
    await readAsleepMs({
      platform: "darwin",
      since: 0,
      until: 1000,
      run: async () => ({ exitCode: 0, isMaxBuffer: true, stdout: "" }),
    }),
  ).toEqual({ known: false });
  expect(
    await readAsleepMs({
      platform: "darwin",
      since: 0,
      until: 1000,
      run: async () => ({ exitCode: 0, stdout: "" }),
    }),
  ).toEqual({ known: false });
});

// Usefulness: checks a platform with no proven source reports no figure and reads nothing.
test("an unsupported platform reports no asleep figure without a read", async () => {
  const run = vi.fn();
  expect(await readAsleepMs({ platform: "linux", since: 0, until: 1000, run })).toEqual({
    known: false,
  });
  expect(run).not.toHaveBeenCalled();
});

// Usefulness: checks a known figure and an unknown one each read clearly in the timeout line.
test("the timeout line names the asleep figure or says it is unknown", () => {
  expect(asleepLogLine({ known: true, asleepMs: 3_377_000 })).toBe(
    "the host spent 3377 seconds asleep during the timed-out turn",
  );
  expect(asleepLogLine({ known: false })).toBe(
    "the host sleep time during the timed-out turn is not known",
  );
});
