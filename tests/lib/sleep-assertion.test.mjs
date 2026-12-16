import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, vi } from "vite-plus/test";
import {
  asleepLogLine,
  asleepMsFromPmsetLog,
  holdSleepAssertion,
  readAsleepMs,
  sleepAssertionCommand,
} from "../../src/lib/sleep-assertion.mjs";
import { readProcessTableWithCreation } from "../../src/lib/process-ancestry.mjs";
import { exists, removePath } from "../fs-helpers.mjs";
import { processExists } from "../process-helpers.mjs";
import { within } from "../wait-helpers.mjs";

// Whole milliseconds left until an absolute deadline, capped when the caller has its own bound.
// Null means less than 1 ms remains, so no wait may start.
const remainingMs = (deadline, capMs = Infinity) => {
  const left = Math.min(capMs, Math.floor(deadline - performance.now()));
  return left >= 1 ? left : null;
};

// One bounded process-table read. The signal and timeout both end the read at the deadline, so a
// hung read cannot outlive the caller's bound.
async function boundedProcessTable(deadline, label) {
  const left = remainingMs(deadline);
  if (left === null) throw new Error(`${label}: less than 1 ms remains.`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), left);
  try {
    return await within(
      readProcessTableWithCreation({
        signal: controller.signal,
        timeout: Math.max(1, Math.ceil(left / 1000)),
      }),
      left,
      label,
    );
  } finally {
    clearTimeout(timer);
  }
}

// Pids of every process below rootPid, found once with a bounded process-table read.
async function descendantPids(rootPid, deadline, label) {
  const table = await boundedProcessTable(deadline, label);
  const children = new Map();
  for (const row of table) {
    const parent = Number(row.ppid);
    const pid = Number(row.pid);
    if (!Number.isInteger(parent) || !Number.isInteger(pid)) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const found = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift();
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

// Ends each named pid and waits, under one absolute deadline, until none remains.
async function stopPids(pids, deadline) {
  const owned = [...new Set(pids)].filter(
    (pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid,
  );
  for (const pid of owned) {
    if (processExists(pid)) {
      try {
        process.kill(pid);
      } catch {
        // The process ended between the check and the signal.
      }
    }
  }
  for (;;) {
    if (owned.every((pid) => !processExists(pid))) return true;
    const left = remainingMs(deadline);
    if (left === null) return false;
    await delay(Math.min(50, left));
  }
}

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

// Usefulness: checks the Windows helper runs through cmd.exe as one PowerShell line, sets the
// execution state in memory without Add-Type, exits when the parent ends, and exits 0 when a
// reused parent pid started after the helper or a start time cannot be read.
test("the Windows helper keeps the system awake until the parent ends", () => {
  const helper = sleepAssertionCommand("win32", 4242);
  expect(helper.command).toBe("cmd.exe");
  expect(helper.args.slice(0, 8)).toEqual([
    "/d",
    "/c",
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
  ]);
  expect(helper.args).toHaveLength(9);
  const script = helper.args.at(-1);
  expect(script).not.toContain("Add-Type");
  expect(script).not.toMatch(/[\r\n"]/);
  expect(script).not.toMatch(/[%!^&|<>]/);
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
  expect(script).toContain("} catch { exit 1 }");
  expect(script).toContain("$parent = Get-Process -Id 4242 -ErrorAction SilentlyContinue");
  expect(script).toContain("if ($null -eq $parent) { exit 0 }");
  expect(script).toContain(
    "try { $parentStart = $parent.StartTime; $helperStart = (Get-Process -Id $PID).StartTime; if ($parentStart -gt $helperStart) { exit 0 } } catch { exit 0 }",
  );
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
    let helperCommand = null;
    let powershellPid = null;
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
        helperCommand,
        helperState:
          helper === null
            ? "not started"
            : helper.exitCode === null && helper.signalCode === null
              ? "alive"
              : "closed",
        helperExitCode: helper?.exitCode ?? null,
        helperSignal: helper?.signalCode ?? null,
        powershellPid,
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
      // The real helper gives no ready signal, and its start (cmd.exe, powershell.exe, and the
      // reflection emit setup) takes unbounded wall time under load. The test spawn starts the
      // real command with the real script changed in two ways only: stdout is a pipe, and a
      // statement directly before WaitForExit reads $parent.Handle (so the helper holds the
      // process handle it then waits on) and writes a ready marker with the PowerShell pid to
      // stdout. The parent ends only after that marker arrives, by the ready deadline above, so
      // the helper start time no longer sits inside the post-kill exit wait.
      const readyMarker = "agent-loop-helper-ready";
      let insertError = null;
      const spawnWithReadyMarker = (command, args, options) => {
        helperCommand = command;
        const scriptIndex = args.length - 1;
        const script = String(args[scriptIndex]);
        const waitText = "$parent.WaitForExit()";
        const waitIndex = script.indexOf(waitText);
        if (waitIndex === -1 || script.includes("\n")) {
          insertError = new Error(
            "the Windows helper script no longer holds its single-line WaitForExit text, so the ready marker cannot be inserted before it",
          );
          throw insertError;
        }
        const markedArgs = [...args];
        markedArgs[scriptIndex] =
          script.slice(0, waitIndex) +
          `$null = $parent.Handle; [Console]::WriteLine('${readyMarker} ' + $PID); [Console]::Out.Flush(); ` +
          script.slice(waitIndex);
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
            const match = new RegExp(`${readyMarker} (\\d+)\\r?\\n`).exec(buffered);
            if (match) {
              powershellPid = Number(match[1]);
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
        "the real helper script must hold its single-line WaitForExit text so the ready marker can be inserted before it",
      ).toBeNull();
      expect(helper).not.toBeNull();
      observe(helper);
      expect(
        helperCommand,
        "the helper child must run through cmd.exe so PowerShell leaves the parent job",
      ).toBe("cmd.exe");
      const markerWaitMs = boundedMs(readyDeadline);
      const ready =
        markerWaitMs === null ? { outcome: "timeout" } : await waitForMarker(helper, markerWaitMs);
      expect(
        ready,
        "the Windows helper ready marker did not arrive by the 6500 ms ready deadline from case start, or the helper closed first; " +
          failureData(),
      ).toEqual({ outcome: "ready" });
      expect(
        powershellPid,
        "the ready marker must name the PowerShell grandchild that produced it; " + failureData(),
      ).toBeGreaterThan(0);
      expect(powershellPid).not.toBe(helper.pid);
      expect(processExists(powershellPid)).toBe(true);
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
      const teardownLeftovers = [];
      if (powershellPid !== null) teardownLeftovers.push(powershellPid);
      if (powershellPid === null && helper?.pid) {
        const readDeadline = Math.min(teardownDeadline, performance.now() + 2000);
        try {
          teardownLeftovers.push(
            ...(await descendantPids(helper.pid, readDeadline, "The teardown descendant read")),
          );
        } catch {
          // Teardown still ends the known child; the read stayed inside its own bound.
        }
      }
      for (const pid of new Set(teardownLeftovers)) {
        if (pid > 0 && processExists(pid)) {
          try {
            process.kill(pid);
          } catch {
            // The process ended between the check and the signal.
          }
        }
      }
      if (helper?.pid && helper.exitCode === null && helper.signalCode === null) helper.kill();
      if (parent.exitCode === null && parent.signalCode === null) parent.kill();
      const teardownWaitMs = boundedMs(teardownDeadline, 3000);
      let timer = null;
      let teardown;
      if (teardownWaitMs === null) {
        teardown = { timedOut: true };
      } else {
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), teardownWaitMs);
        });
        const children = helper === null ? [parent] : [helper, parent];
        const work = (async () => {
          await Promise.all(children.map((child) => observe(child)));
          while ([...new Set(teardownLeftovers)].some((pid) => processExists(pid))) {
            const left = boundedMs(teardownDeadline);
            if (left === null) return { timedOut: false, leftoversGone: false };
            await delay(Math.min(50, left));
          }
          return { timedOut: false, leftoversGone: true };
        })();
        teardown = await Promise.race([work, timeout]);
        if (timer !== null) clearTimeout(timer);
      }
      expect(
        teardown.timedOut,
        "teardown did not end within 3000 ms and by the 14500 ms teardown deadline from case start; " +
          failureData(),
      ).toBe(false);
      expect(
        teardown.leftoversGone,
        "teardown left the PowerShell grandchild alive; " + failureData(),
      ).toBe(true);
    }
  },
);

// Usefulness: checks the Windows helper removes its PowerShell policy test files after the parent
// ends during helper startup, and leaves no helper process alive.
// Process: one Windows-only case starts one stand-in parent (node), one cmd.exe wrapper, and one
// powershell.exe grandchild. The stand-in parent ends as soon as the first file appears in the
// isolated temporary directory or at the first-file bound. One bounded process-table read finds
// the grandchild so teardown ends it by pid.
test.skipIf(process.platform !== "win32")(
  "the Windows helper leaves no policy file after the parent ends during startup",
  async () => {
    const startedAt = performance.now();
    const readyDeadline = startedAt + 8_000;
    const firstFileDeadline = startedAt + 18_000;
    const parentExitDeadline = startedAt + 22_000;
    const settleDeadline = startedAt + 32_000;
    const teardownDeadline = startedAt + 40_000;
    const isolated = await mkdtemp(join(tmpdir(), "sleep-helper-policy-tmp-"));
    const scratch = await mkdtemp(join(tmpdir(), "sleep-helper-policy-run-"));
    const helperPidFile = join(scratch, "helper.pid");
    const parentScript = join(scratch, "parent.mjs");
    const moduleUrl = new URL("../../src/lib/sleep-assertion.mjs", import.meta.url).href;
    let parent = null;
    let helperPid = null;
    let descendants = [];
    let firstFile = null;
    let lastFiles = [];
    let settled = false;
    try {
      await writeFile(
        parentScript,
        [
          'import { writeFileSync } from "node:fs";',
          'import { spawn } from "node:child_process";',
          "import { holdSleepAssertion } from " + JSON.stringify(moduleUrl) + ";",
          "const helper = holdSleepAssertion({",
          '  platform: "win32",',
          "  pid: process.pid,",
          "  spawn: (command, args, options) => {",
          "    const child = spawn(command, args, options);",
          "    writeFileSync(" + JSON.stringify(helperPidFile) + ", String(child.pid));",
          "    return child;",
          "  },",
          "  state: { attempted: false },",
          "});",
          "if (helper === null) process.exit(1);",
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      parent = spawn(process.execPath, [parentScript], {
        stdio: "ignore",
        env: { ...process.env, TEMP: isolated, TMP: isolated, TMPDIR: isolated },
      });
      const parentClosed = new Promise((resolve) => {
        parent.once("close", (code, signal) => resolve({ outcome: "close", code, signal }));
        parent.once("error", (error) => resolve({ outcome: "error", error }));
      });
      const spawnWait = remainingMs(readyDeadline);
      if (spawnWait === null) throw new Error("The stand-in parent spawn deadline already passed.");
      await within(
        new Promise((resolve, reject) => {
          parent.once("spawn", resolve);
          parent.once("error", reject);
        }),
        spawnWait,
        "The stand-in parent spawn",
      );
      for (;;) {
        if (await exists(helperPidFile)) {
          const pid = Number(await readFile(helperPidFile, "utf8"));
          if (Number.isInteger(pid) && pid > 0) {
            helperPid = pid;
            break;
          }
        }
        const left = remainingMs(readyDeadline);
        if (left === null) {
          throw new Error("The stand-in parent did not report a helper pid by the ready deadline.");
        }
        await delay(Math.min(20, left));
      }
      for (;;) {
        const left = remainingMs(firstFileDeadline);
        if (left === null) break;
        let entries;
        try {
          entries = await within(readdir(isolated), left, "The isolated temporary directory read");
        } catch (err) {
          if (remainingMs(firstFileDeadline) === null) break;
          throw err;
        }
        lastFiles = entries;
        if (entries.length > 0) {
          firstFile = entries[0];
          break;
        }
        const sleepLeft = remainingMs(firstFileDeadline);
        if (sleepLeft === null) break;
        await delay(Math.min(10, sleepLeft));
      }
      if (parent.exitCode === null && parent.signalCode === null) parent.kill();
      const parentWait = remainingMs(parentExitDeadline, 5000);
      if (parentWait === null) {
        throw new Error("The stand-in parent exit deadline already passed.");
      }
      const parentClosedResult = await within(parentClosed, parentWait, "The stand-in parent exit");
      expect(
        parentClosedResult.outcome,
        "the stand-in parent must close after the test ends it",
      ).toBe("close");
      descendants = await descendantPids(helperPid, settleDeadline, "The helper descendant read");
      for (;;) {
        const left = remainingMs(settleDeadline);
        if (left === null) break;
        let entries;
        try {
          entries = await within(readdir(isolated), left, "The isolated temporary directory read");
        } catch (err) {
          if (remainingMs(settleDeadline) === null) break;
          throw err;
        }
        lastFiles = entries;
        if (
          entries.length === 0 &&
          !processExists(helperPid) &&
          descendants.every((pid) => !processExists(pid))
        ) {
          settled = true;
          break;
        }
        const sleepLeft = remainingMs(settleDeadline);
        if (sleepLeft === null) break;
        await delay(Math.min(50, sleepLeft));
      }
      expect(
        settled,
        "the Windows helper did not end with an empty isolated temporary directory by the settle deadline (first file: " +
          (firstFile ?? "none") +
          ", remaining files: " +
          JSON.stringify(lastFiles) +
          ", helper alive: " +
          processExists(helperPid) +
          ", descendants alive: " +
          (descendants.filter((pid) => processExists(pid)).join(",") || "none") +
          ")",
      ).toBe(true);
    } finally {
      const roots = new Set();
      if (helperPid !== null) roots.add(helperPid);
      if (parent?.pid && processExists(parent.pid)) roots.add(parent.pid);
      for (const root of roots) {
        const left = remainingMs(teardownDeadline);
        if (left === null) break;
        try {
          const found = await descendantPids(
            root,
            Math.min(teardownDeadline, performance.now() + Math.min(left, 4000)),
            "The teardown descendant read",
          );
          descendants.push(...found);
        } catch {
          // Teardown still ends the known pids below.
        }
      }
      const pids = [...new Set([...descendants, helperPid, parent?.pid])];
      let stopped = false;
      try {
        stopped = await stopPids(pids, teardownDeadline);
      } finally {
        await removePath(scratch);
        await removePath(isolated);
      }
      expect(
        stopped,
        "teardown did not end every process the case started, the PowerShell grandchild included, by the teardown deadline",
      ).toBe(true);
    }
  },
  50_000,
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
