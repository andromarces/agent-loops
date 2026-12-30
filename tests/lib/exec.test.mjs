import { afterEach, expect, test, vi } from "vite-plus/test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecError, SPAWNED_RUN_ENV, exec, execFailureCause } from "../../src/lib/exec.mjs";
import { setVerbose } from "../../src/lib/log.mjs";
import { pidAlive } from "../../src/lib/process-identity.mjs";
import { sessionRecordsRoot } from "../../src/lib/session-record.mjs";
import { stateRoot } from "../../src/lib/runstate.mjs";
import { slotsRoot } from "../../src/lib/root-pins.mjs";
import { removePath } from "../fs-helpers.mjs";

// Captures the spawn options that `exec` passes to execa for a case that asserts only the child
// environment, so the case starts no child process. A case can also set `child`, a controlled
// thenable subprocess, and the capture returns it instead of the plain result. Every other call
// reaches the real execa.
const execaCapture = vi.hoisted(() => ({ active: false, options: null, child: null }));
vi.mock("execa", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    execa: (command, args, options) => {
      if (!execaCapture.active) return actual.execa(command, args, options);
      execaCapture.options = options;
      return execaCapture.child ?? { exitCode: 0, stdout: "", stderr: "" };
    },
  };
});

// Captures the record step for the one-attempt case, so a failed read is observable. Every other
// call reaches the real module.
const recordCapture = vi.hoisted(() => ({ active: false, calls: 0, result: null }));
const cleanupCapture = vi.hoisted(() => ({ active: false }));
vi.mock("../../src/lib/exec-tree.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    recordDescendants: (...args) => {
      if (!recordCapture.active) return actual.recordDescendants(...args);
      recordCapture.calls += 1;
      return recordCapture.result;
    },
    endDescendantTrees: (...args) => {
      if (cleanupCapture.active) throw new Error("cleanup failed");
      return actual.endDescendantTrees(...args);
    },
  };
});

afterEach(() => {
  setVerbose(false);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Usefulness: verifies successful execution returns stdout and stderr.
// Process: the output comes from a real child.
test("exec returns stdout on successful command", async () => {
  const result = await exec(process.execPath, ["-e", 'console.log("hello")']);
  expect(result.stdout.trim()).toBe("hello");
  expect(result.stderr).toBe("");
});

// Usefulness: verifies an invalid drain grace is rejected, so a typo cannot shorten the bound to zero.
test("exec rejects a drainGraceMs that is not a finite number of 0 or more", async () => {
  for (const value of [Number.NaN, -1, Number.POSITIVE_INFINITY, "500"]) {
    await expect(exec(process.execPath, ["-e", ""], { drainGraceMs: value })).rejects.toThrow(
      /drainGraceMs/,
    );
  }
});

// Usefulness: verifies stdin input is passed to the process.
// Process: stdin must reach a real child.
test("exec passes input on stdin", async () => {
  const result = await exec(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
    input: "stdin data",
  });
  expect(result.stdout).toBe("stdin data");
});

// Usefulness: verifies an env option reaches the child while the parent environment stays inherited.
// Process: the inherited environment is what a real child reads.
test("exec merges env into the inherited child environment", async () => {
  const result = await exec(
    process.execPath,
    ["-e", "console.log(process.env.AGENT_LOOP_TEST_ENV, typeof process.env.PATH)"],
    { env: { AGENT_LOOP_TEST_ENV: "set" } },
  );
  expect(result.stdout.trim()).toBe("set string");
});

// Usefulness: verifies only a worker or reviewer spawn carries the run marker, so a headless orchestrator process, whose descendants include a nested parent, never holds it (issue #392).
// Options: `execOptionsFor` captures the child environment in process, so no child starts.
test("exec marks a worker or reviewer spawn and leaves every other spawn unmarked", async () => {
  vi.stubEnv(SPAWNED_RUN_ENV, "");
  const marker = async (options) => {
    const { env } = await execOptionsFor(options);
    return env[SPAWNED_RUN_ENV] || "none";
  };
  const worker = await marker({ role: "worker", cwd: tmpdir() });
  expect(worker).not.toBe("none");
  expect(await marker({ role: "reviewer", cwd: tmpdir() })).toBe(worker);
  expect(await marker({ role: "orchestrator", cwd: tmpdir() })).toBe("none");
  expect(await marker({ cwd: tmpdir() })).toBe("none");
});

// Usefulness: verifies non-zero exit code throws ExecError with fields.
// Process: the exit code and stderr come from one real child.
test("exec throws ExecError on failure", async () => {
  const error = await exec(process.execPath, [
    "-e",
    'console.error("err_msg"); process.exit(42);',
  ]).catch((caught) => caught);
  expect(error).toBeInstanceOf(ExecError);
  expect(error.exitCode).toBe(42);
  expect(error.stderr.trim()).toBe("err_msg");
  expect(error.timedOut).toBe(false);
  expect(error.isCanceled).toBe(false);
});

// Usefulness: verifies timeout aborts, sets timedOut, and names the cause not an exit code (#20).
// Process: a real child must keep running past the bound, so the timeout path is process-level.
test("exec sets timedOut and names the cause when execution exceeds timeout", async () => {
  const before = Date.now();
  try {
    await exec(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeout: 0.1 });
    expect.unreachable("should have thrown ExecError");
  } catch (err) {
    expect(err).toBeInstanceOf(ExecError);
    expect(err.timedOut).toBe(true);
    expect(err.message).toContain("timed out");
    expect(err.message).not.toContain("undefined");
    expect(err.timeoutStartedAt).toBeGreaterThanOrEqual(before);
    expect(err.timeoutEndedAt - err.timeoutStartedAt).toBe(100);
  }
});

// Usefulness: acceptance (#2286 review) — a cleanup that throws logs a warning and keeps the timeout result.
// Process: a real POSIX child stays alive past the timeout, while the cleanup is replaced in process.
test.skipIf(process.platform === "win32")(
  "a throwing cleanup does not replace the timeout result",
  async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const child = "setInterval(() => {}, 1000);";
    recordCapture.active = true;
    recordCapture.result = new Map([[424242, "snapshot"]]);
    cleanupCapture.active = true;
    try {
      const error = await exec(process.execPath, ["-e", child], {
        turnEnd: true,
        timeout: 0.05,
      }).catch((caught) => caught);
      expect(error).toBeInstanceOf(ExecError);
      expect(error.timedOut).toBe(true);
      const warnings = warn.mock.calls.map((call) => String(call[0])).join("\n");
      expect(warnings).toContain("cleanup failed");
    } finally {
      recordCapture.active = false;
      recordCapture.result = null;
      cleanupCapture.active = false;
      warn.mockRestore();
    }
  },
);

// Usefulness: acceptance (#2286 review) — a spawn hook that outlives the deadline does not fail a child that already exited 0 on either platform branch; no other case covers this disarm, and the POSIX row fails when the timeout trigger stays armed after the child ends.
// Process: a controlled child ends through the execa capture while the in-process hook stays
// pending, so the child end, the deadline, and the hook end are events of the test. The platform
// is stubbed to the row value on every host: the POSIX row runs the runtime-owned trigger branch,
// and the Windows row runs the branch that passes the timeout to execa and owns no trigger timer.
test.each(["linux", "win32"])(
  "a spawn hook past the timeout does not fail an exited child on %s",
  async (platformValue) => {
    vi.useFakeTimers();
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platformValue });
    const childEnd = Promise.withResolvers();
    const hookStarted = Promise.withResolvers();
    const hookGate = Promise.withResolvers();
    const hook = vi.fn(async () => {
      hookStarted.resolve();
      await hookGate.promise;
    });
    const subprocess = {
      pid: 424242,
      kill: vi.fn(() => true),
      nodeChildProcess: new EventEmitter(),
      // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
      then: (...callbacks) => childEnd.promise.then(...callbacks),
      catch: (...callbacks) => childEnd.promise.catch(...callbacks),
      finally: (...callbacks) => childEnd.promise.finally(...callbacks),
    };
    let settled = false;
    recordCapture.active = true;
    recordCapture.calls = 0;
    recordCapture.result = null;
    execaCapture.active = true;
    execaCapture.options = null;
    execaCapture.child = subprocess;
    const promise = exec(process.execPath, ["-e", ""], {
      turnEnd: true,
      timeout: 0.1,
      onSpawn: hook,
    });
    // Both handlers set the flag, so a rejection while the hook is pending is never unhandled.
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    try {
      await hookStarted.promise;
      expect(hook).toHaveBeenCalledTimes(1);
      childEnd.resolve({ exitCode: 0, stdout: "spawn-hook-out", stderr: "" });
      // Flush the microtasks in which exec disarms the trigger, before the deadline passes.
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(101);
      expect(settled).toBe(false);
      hookGate.resolve();
      const result = await promise;
      expect(result.stdout).toBe("spawn-hook-out");
      expect(hook).toHaveBeenCalledTimes(1);
      expect(recordCapture.calls).toBe(0);
    } finally {
      childEnd.resolve({ exitCode: 0, stdout: "spawn-hook-out", stderr: "" });
      hookGate.resolve();
      execaCapture.active = false;
      execaCapture.child = null;
      execaCapture.options = null;
      recordCapture.active = false;
      recordCapture.calls = 0;
      recordCapture.result = null;
      Object.defineProperty(process, "platform", platform);
      vi.useRealTimers();
    }
  },
);

// Usefulness: acceptance (#2286 review) — a fractional timeout is rejected with the execa message before any child starts.
test("exec rejects a turnEnd timeout that execa rejects and starts no child", async () => {
  const onSpawn = vi.fn();
  await expect(
    exec(process.execPath, ["-e", ""], { turnEnd: true, timeout: 0.0005, onSpawn }),
  ).rejects.toThrow(
    "Expected the `timeout` option to be a non-negative integer up to 2147483647, got `0.5` (number)",
  );
  expect(onSpawn).not.toHaveBeenCalled();
});

// Usefulness: acceptance (#2818) — whole milliseconds pass as seconds, although 64.001 * 1000 is not
// an integer.
test("exec accepts a timeout of whole milliseconds", async () => {
  await expect(
    exec(process.execPath, ["-e", ""], { turnEnd: true, timeout: 64.001 }),
  ).resolves.toBeDefined();
});

// Usefulness: acceptance (#2286 review) — a failed first record read is not retried by a later trigger after a signal.
// Process: a real POSIX child ignores SIGTERM, so a cancel and a timeout both fire while it runs.
test.skipIf(process.platform === "win32")(
  "a failed first record read is not retried by a later trigger",
  async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = await mkdtemp(join(tmpdir(), "agent-loop-record-"));
    const readyFile = join(dir, "ready");
    const child = [
      'const { writeFileSync } = require("node:fs");',
      'process.on("SIGTERM", () => {});',
      `writeFileSync(${JSON.stringify(readyFile)}, "ready");`,
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const controller = new AbortController();
    recordCapture.active = true;
    recordCapture.calls = 0;
    try {
      const promise = exec(process.execPath, ["-e", child], {
        turnEnd: true,
        timeout: 0.2,
        signal: controller.signal,
        forceKillAfterDelay: 600,
      }).catch((error) => error);
      const deadline = performance.now() + 5000;
      while (
        (await readFile(readyFile, "utf8").catch(() => null)) === null &&
        performance.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort();
      const error = await promise;
      expect(error).toBeInstanceOf(ExecError);
      expect(error.isCanceled).toBe(true);
      expect(recordCapture.calls).toBe(1);
      const warnings = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("not recorded"));
      expect(warnings).toHaveLength(1);
    } finally {
      recordCapture.active = false;
      warn.mockRestore();
      await removePath(dir);
    }
  },
);

// Usefulness: acceptance (#2286 review) — an invalid cancel signal is rejected with the execa message before the child starts.
test("exec rejects a cancel signal that execa rejects", async () => {
  const onSpawn = vi.fn();
  await expect(
    exec(process.execPath, ["-e", ""], { turnEnd: true, signal: {}, onSpawn }),
  ).rejects.toThrow("The `cancelSignal` option must be an AbortSignal: [object Object].");
  expect(onSpawn).not.toHaveBeenCalled();
});

// Usefulness: verifies cancel aborts, sets isCanceled, and names the cause not an exit code (#20).
// Process: a real child must keep running until the cancel, so the cancel path is process-level.
test("exec sets isCanceled and names the cause when signal aborts", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);

  try {
    await exec(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      signal: controller.signal,
    });
    expect.unreachable("should have thrown ExecError");
  } catch (err) {
    expect(err).toBeInstanceOf(ExecError);
    expect(err.isCanceled).toBe(true);
    expect(err.message).toContain("canceled");
    expect(err.message).not.toContain("undefined");
  }
});

// Usefulness: verifies a signal-killed command names the signal instead of
// "exited with code undefined" (issue #20 POSIX case). execa cannot detect
// signal termination on Windows, so this only runs on POSIX.
// Process: only a real child can end by a signal.
test.skipIf(process.platform === "win32")(
  "exec terminated message contains signal on POSIX",
  async () => {
    try {
      await exec(process.execPath, [
        "-e",
        "setTimeout(() => process.kill(process.pid, 'SIGKILL'), 100)",
      ]);
      expect.unreachable("should have thrown ExecError");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecError);
      expect(err.isTerminated).toBe(true);
      expect(err.message).toContain("killed");
      expect(err.message).not.toContain("undefined");
    }
  },
);

// Usefulness: verifies a command that cannot be spawned names the cause
// instead of "exited with code undefined" (issue #40 POSIX case). Windows
// reports exit code 1 for spawn failures, so this only runs on POSIX.
// Process: a spawn failure needs a real spawn attempt.
test.skipIf(process.platform === "win32")(
  "exec spawn failure message contains failed to start on POSIX",
  async () => {
    try {
      await exec("definitely-not-a-command-xyz", []);
      expect.unreachable("should have thrown ExecError");
    } catch (err) {
      expect(err).toBeInstanceOf(ExecError);
      expect(err.isTerminated).toBe(false);
      expect(err.message).toContain("failed to start");
      expect(err.message).not.toContain("undefined");
    }
  },
);

// Usefulness: verifies descendant kill when canceling a process tree.
// Process: it verifies a real process tree, including a detached grandchild on Windows.
test("exec terminates descendants when canceled", async () => {
  const controller = new AbortController();
  const dir = await mkdtemp(join(tmpdir(), "agent-loop-exec-"));
  const pidFile = join(dir, "grandchild.pid");

  // On Windows, Node places the direct child's descendants in a job object, so
  // killing the direct child also kills the grandchild. That hides whether
  // execa ran its own tree kill. A detached grandchild opts out of the job
  // object: it survives a plain parent kill, yet taskkill /T still reaches it,
  // so the assertion below fails if descendant termination breaks. On POSIX the
  // grandchild stays in the direct child's process group, which the group
  // signal reaches.
  const grandchildOptions =
    process.platform === "win32"
      ? '{ stdio: "ignore", detached: true, windowsHide: true }'
      : '{ stdio: "ignore" }';

  // Child spawns a long-running grandchild and writes the grandchild pid to a
  // file. The file is the readiness signal: the test knows the descendant
  // exists before it cancels, without guessing at a fixed delay.
  const script = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const sub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], ${grandchildOptions});
    writeFileSync(${JSON.stringify(pidFile)}, String(sub.pid));
    setInterval(() => {}, 1000);
  `;

  let grandchildPid = null;
  try {
    const promise = exec(process.execPath, ["-e", script], { signal: controller.signal });

    const spawnDeadline = Date.now() + 5000;
    while (grandchildPid === null && Date.now() < spawnDeadline) {
      grandchildPid = await readPidFile(pidFile);
      if (grandchildPid === null) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    controller.abort();

    let caughtErr;
    try {
      await promise;
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(ExecError);
    expect(caughtErr.isCanceled).toBe(true);
    expect(grandchildPid).not.toBeNull();

    // Descendant termination is dispatched asynchronously (on Windows, taskkill
    // runs without being awaited), so the grandchild can outlive the cancel
    // rejection by more than any fixed delay. Poll to a deadline instead of
    // sampling once, so slow teardown under load does not read as a surviving
    // descendant (issue #221).
    const exitDeadline = Date.now() + 5000;
    while (pidAlive(grandchildPid) && Date.now() < exitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(pidAlive(grandchildPid)).toBe(false);
  } finally {
    if (grandchildPid !== null && pidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid);
      } catch {
        // Already gone.
      }
    }
    await removePath(dir);
  }
});

// Builds a script for a turnEnd child. It starts a grandchild in its own session. That grandchild
// starts a great-grandchild. Both record their pid before they hang.
function detachedTreeScript(grandchildFile, greatFile) {
  const great = [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    'const great = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
    `writeFileSync(${JSON.stringify(greatFile)}, String(great.pid));`,
    "setInterval(() => {}, 1000);",
  ].join("\n");
  return [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    `const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(great)}], { stdio: "ignore", detached: true });`,
    "grandchild.unref();",
    `writeFileSync(${JSON.stringify(grandchildFile)}, String(grandchild.pid));`,
    "setInterval(() => {}, 1000);",
  ].join("\n");
}

async function waitForPids(files, settled, timeoutMs) {
  const pids = files.map(() => null);
  const deadline = performance.now() + timeoutMs;
  while (pids.some((pid) => pid === null) && !settled() && performance.now() < deadline) {
    for (const [index, file] of files.entries()) {
      pids[index] ??= await readPidFile(file);
    }
    if (pids.some((pid) => pid === null)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  return pids;
}

async function waitUntilGone(pids, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (pids.some((pid) => pidAlive(pid)) && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Usefulness: acceptance (#2286) — a timed-out turnEnd turn ends a detached grandchild and its great-grandchild.
// Not redundant: no other test starts a detached descendant tree and times the turn out.
// Process: the grandchild and great-grandchild must be real processes that outlive the group signal.
test.skipIf(process.platform === "win32")(
  "exec with turnEnd ends a detached descendant tree when the timeout fires",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-loop-exec-tree-"));
    const grandchildFile = join(dir, "grandchild.pid");
    const greatFile = join(dir, "great.pid");
    const script = detachedTreeScript(grandchildFile, greatFile);
    let pids = [null, null];
    let error;
    try {
      const promise = exec(process.execPath, ["-e", script], { turnEnd: true, timeout: 2 }).then(
        (value) => value,
        (caught) => {
          error = caught;
          return undefined;
        },
      );
      pids = await waitForPids([grandchildFile, greatFile], () => error !== undefined, 10_000);
      await promise;

      expect(error).toBeInstanceOf(ExecError);
      expect(error.timedOut).toBe(true);
      expect(pids[0]).not.toBeNull();
      expect(pids[1]).not.toBeNull();
      await waitUntilGone(pids, 5000);
      expect(pidAlive(pids[0])).toBe(false);
      expect(pidAlive(pids[1])).toBe(false);
    } finally {
      for (const pid of pids) {
        if (pid !== null && pidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      await removePath(dir);
    }
  },
  30_000,
);

// Usefulness: acceptance (#2286) — a canceled turnEnd turn ends the same detached grandchild and great-grandchild.
// Not redundant: the timeout case runs a different trigger, and no other test cancels one.
// Process: the grandchild and great-grandchild must be real processes that outlive the group signal.
test.skipIf(process.platform === "win32")(
  "exec with turnEnd ends a detached descendant tree when the cancel fires",
  async () => {
    const controller = new AbortController();
    const dir = await mkdtemp(join(tmpdir(), "agent-loop-exec-tree-"));
    const grandchildFile = join(dir, "grandchild.pid");
    const greatFile = join(dir, "great.pid");
    const script = detachedTreeScript(grandchildFile, greatFile);
    let pids = [null, null];
    let error;
    try {
      const promise = exec(process.execPath, ["-e", script], {
        turnEnd: true,
        signal: controller.signal,
      }).then(
        (value) => value,
        (caught) => {
          error = caught;
          return undefined;
        },
      );
      pids = await waitForPids([grandchildFile, greatFile], () => error !== undefined, 10_000);
      controller.abort();
      await promise;

      expect(error).toBeInstanceOf(ExecError);
      expect(error.isCanceled).toBe(true);
      expect(error.timedOut).toBe(false);
      expect(pids[0]).not.toBeNull();
      expect(pids[1]).not.toBeNull();
      await waitUntilGone(pids, 5000);
      expect(pidAlive(pids[0])).toBe(false);
      expect(pidAlive(pids[1])).toBe(false);
    } finally {
      for (const pid of pids) {
        if (pid !== null && pidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      await removePath(dir);
    }
  },
  30_000,
);

async function readPidFile(path) {
  try {
    const text = (await readFile(path, "utf8")).trim();
    return text === "" ? null : Number(text);
  } catch {
    return null;
  }
}

// Usefulness: verifies issue #26 — each agent invocation logs start and successful stop with
// the command name, duration, and exit code at info level.
// Process: the log lines describe a real child invocation.
test("exec logs start and stop with command name, duration, and exit code", async () => {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

  const result = await exec(process.execPath, ["-e", 'console.log("hello")'], {
    role: "reviewer",
  });

  expect(result.stdout.trim()).toBe("hello");
  const lines = logSpy.mock.calls.map((call) => call.join(" "));
  const startLine = lines.find((line) => line.includes("reviewer") && line.includes("node"));
  const stopLine = lines.find((line) => line.includes("reviewer") && line.includes("exit 0"));
  expect(startLine).toBeTruthy();
  expect(stopLine).toMatch(/ms/);
});

// Usefulness: verifies issue #26 — a failing command still produces a terminating invocation
// line at the exec boundary, so no exec caller is left with a start line and no end. The caller
// owns the error level, so this diagnostic detail rides at debug (visible with --verbose).
// Process: the log lines describe a real failing child.
test("exec logs a debug failure line with duration and cause when the command throws", async () => {
  setVerbose(true);
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

  await expect(
    exec(process.execPath, ["-e", "process.exit(42)"], { role: "reviewer" }),
  ).rejects.toThrow(ExecError);

  const lines = logSpy.mock.calls.map((call) => call.join(" "));
  expect(
    lines.some(
      (line) =>
        line.includes("debug: reviewer:") && line.includes("failed in") && line.includes("code 42"),
    ),
  ).toBe(true);

  setVerbose(false);
  logSpy.mockClear();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  await expect(
    exec(process.execPath, ["-e", "process.exit(42)"], { role: "reviewer" }),
  ).rejects.toThrow(ExecError);
  const outLines = logSpy.mock.calls.map((call) => call.join(" "));
  const errLines = errorSpy.mock.calls.map((call) => call.join(" "));
  expect(outLines.some((line) => line.includes("debug:"))).toBe(false);
  expect(errLines.some((line) => line.includes("debug:"))).toBe(false);
});

const ROOT_ENV = [
  "AGENT_LOOP_RUNS_ROOT",
  "AGENT_LOOP_TEST_SLOTS_ROOT",
  "AGENT_LOOP_SESSION_RECORDS_ROOT",
];
// The child environment that `exec` gives execa for `options`, with no child process. Only the
// environment cases use it; they assert the same environment that the child received.
async function execOptionsFor(options) {
  execaCapture.active = true;
  execaCapture.options = null;
  try {
    await exec(process.execPath, ["-e", ""], options);
    const captured = execaCapture.options;
    const env =
      captured.extendEnv === false ? (captured.env ?? {}) : { ...process.env, ...captured.env };
    return { ...captured, env };
  } finally {
    execaCapture.active = false;
  }
}
const rootsOf = async (options) => {
  const { env } = await execOptionsFor(options);
  return ROOT_ENV.map((name) => env[name] || null);
};

// Usefulness: verifies a worker or reviewer child gets the three machine-wide roots that the parent resolves, so no adapter leaves them to a child `TMP` override (issue #970); other spawns stay unpinned.
test("exec pins the machine-wide roots for a worker or reviewer spawn only", async () => {
  for (const name of ROOT_ENV) vi.stubEnv(name, "");
  const parent = [stateRoot(), slotsRoot(), sessionRecordsRoot()];
  expect(await rootsOf({ role: "worker", cwd: tmpdir() })).toEqual(parent);
  expect(await rootsOf({ role: "reviewer", cwd: tmpdir() })).toEqual(parent);
  expect(await rootsOf({ role: "orchestrator", cwd: tmpdir() })).toEqual([null, null, null]);
  expect(await rootsOf({ cwd: tmpdir() })).toEqual([null, null, null]);
});

// Usefulness: verifies a user-set root wins over the parent resolved path in a worker child.
test("exec keeps a user-set root for a worker spawn", async () => {
  for (const name of ROOT_ENV) vi.stubEnv(name, "");
  vi.stubEnv("AGENT_LOOP_TEST_SLOTS_ROOT", join(tmpdir(), "mine"));
  const [runs, slots] = await rootsOf({ role: "worker", cwd: tmpdir() });
  expect(slots).toBe(join(tmpdir(), "mine"));
  expect(runs).toBe(stateRoot());
});

// Usefulness: verifies a worker child that moves TMP, TEMP, and TMPDIR still resolves the slot directory of the parent.
// Process: the child resolves its roots after it moves its own environment.
test("a worker child that overrides TMP resolves the parent slot directory", async () => {
  vi.stubEnv("AGENT_LOOP_TEST_SLOTS_ROOT", "");
  const other = await mkdtemp(join(tmpdir(), "other-tmp-"));
  try {
    const script = `
const slots = ${JSON.stringify(new URL("../../src/lib/root-pins.mjs", import.meta.url).href)};
for (const name of ["TMP", "TEMP", "TMPDIR"]) process.env[name] = ${JSON.stringify(other)};
const { slotsRoot } = await import(slots);
console.log(slotsRoot());`;
    const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script], {
      role: "worker",
      cwd: tmpdir(),
    });
    expect(stdout.trim()).toBe(slotsRoot());
  } finally {
    await removePath(other);
  }
});

// Usefulness: verifies an empty root value counts as unset and is replaced, because the root readers fall back to the `os.tmpdir()` default for it and a kept empty value would let a child `TMP` override move the root.
test("exec replaces an empty root value for a worker spawn", async () => {
  for (const name of ROOT_ENV) vi.stubEnv(name, "");
  const parent = [stateRoot(), slotsRoot(), sessionRecordsRoot()];
  const seen = await rootsOf({ role: "worker", cwd: tmpdir(), env: {} });
  expect(seen).toEqual(parent);
  expect(seen.every(Boolean)).toBe(true);
});

const NPM_LOG_NAME = /^npm_config_logs[_-](dir|max)$/i;
// The npm log settings that the child sees, one entry per spelling, names lower-cased.
const npmLogOf = async (options) => {
  const { env } = await execOptionsFor(options);
  return Object.entries(env)
    .filter(([name]) => NPM_LOG_NAME.test(name))
    .map(([name, value]) => [name.toLowerCase(), value]);
};
const clearNpmLog = () => {
  for (const name of Object.keys(process.env).filter((key) => NPM_LOG_NAME.test(key))) {
    vi.stubEnv(name, undefined);
  }
};
const OFF = [["npm_config_logs_max", "0"]];

// Usefulness: verifies a worker or reviewer child writes no npm debug log outside its own directories, so the cleanup rule has no log to delete (issue #995); other spawns stay unchanged.
test("exec turns npm debug logs off for a worker or reviewer spawn only", async () => {
  clearNpmLog();
  expect(await npmLogOf({ role: "worker", cwd: tmpdir() })).toEqual(OFF);
  expect(await npmLogOf({ role: "reviewer", cwd: tmpdir() })).toEqual(OFF);
  expect(await npmLogOf({ role: "orchestrator", cwd: tmpdir() })).toEqual([]);
  expect(await npmLogOf({ cwd: tmpdir() })).toEqual([]);
});

// Usefulness: verifies an empty inherited value of any spelling counts as unset, so the default still takes effect and no second spelling reaches npm to conflict with it.
test("exec replaces an empty npm log setting of any spelling with the default", async () => {
  clearNpmLog();
  vi.stubEnv("NPM_CONFIG_LOGS_MAX", "");
  vi.stubEnv("Npm_Config_Logs_Dir", "");
  expect(await npmLogOf({ role: "worker", cwd: tmpdir() })).toEqual(OFF);
  expect(
    await npmLogOf({ role: "worker", cwd: tmpdir(), env: { npm_config_logs_dir: "" } }),
  ).toEqual(OFF);
});

// Usefulness: verifies a user-set log directory or maximum is kept in any case, from the environment or the caller, and that a user-set directory is not switched off by the default.
test("exec keeps a user-set npm log directory or maximum for a worker spawn", async () => {
  clearNpmLog();
  const dir = join(tmpdir(), "npm-logs");
  expect(
    await npmLogOf({ role: "worker", cwd: tmpdir(), env: { npm_config_logs_dir: dir } }),
  ).toEqual([["npm_config_logs_dir", dir]]);
  expect(
    await npmLogOf({ role: "reviewer", cwd: tmpdir(), env: { Npm_Config_Logs_Max: "5" } }),
  ).toEqual([["npm_config_logs_max", "5"]]);
  vi.stubEnv("Npm_Config_Logs_Dir", dir);
  expect(await npmLogOf({ role: "worker", cwd: tmpdir() })).toEqual([["npm_config_logs_dir", dir]]);
});

// Usefulness: verifies an empty alias of a log setting cannot mask a user value, whichever of the inherited or caller environments holds each spelling, and that exactly one spelling reaches npm (Windows treats spellings that differ in case as one name).
test("exec leaves one spelling of a user-set npm log setting for a worker spawn", async () => {
  clearNpmLog();
  const dir = join(tmpdir(), "npm-logs");
  vi.stubEnv("NPM_CONFIG_LOGS_DIR", "");
  expect(
    await npmLogOf({ role: "worker", cwd: tmpdir(), env: { npm_config_logs_dir: dir } }),
  ).toEqual([["npm_config_logs_dir", dir]]);
  vi.stubEnv("NPM_CONFIG_LOGS_DIR", "");
  vi.stubEnv("npm_config_logs_dir", dir);
  expect(await npmLogOf({ role: "reviewer", cwd: tmpdir() })).toEqual([
    ["npm_config_logs_dir", dir],
  ]);
  clearNpmLog();
  vi.stubEnv("NPM_CONFIG_LOGS_MAX", "");
  expect(
    await npmLogOf({ role: "worker", cwd: tmpdir(), env: { npm_config_logs_max: "5" } }),
  ).toEqual([["npm_config_logs_max", "5"]]);
  vi.stubEnv("NPM_CONFIG_LOGS_MAX", "5");
  expect(
    await npmLogOf({ role: "worker", cwd: tmpdir(), env: { npm_config_logs_max: "" } }),
  ).toEqual([["npm_config_logs_max", "5"]]);
});

const PNPM_DEPS_CHECK = /^pnpm_config_verify_deps_before_run$/i;
// The pnpm dependency check settings that the child sees, one entry per spelling, names lower-cased.
const pnpmDepsCheckOf = async (options) => {
  const { env } = await execOptionsFor(options);
  return Object.entries(env)
    .filter(([name]) => PNPM_DEPS_CHECK.test(name))
    .map(([name, value]) => [name.toLowerCase(), value]);
};
const clearPnpmDepsCheck = () => {
  for (const name of Object.keys(process.env).filter((key) => PNPM_DEPS_CHECK.test(key))) {
    vi.stubEnv(name, undefined);
  }
};

// Usefulness: verifies a worker or reviewer child cannot make pnpm install from its dependency check before `pnpm run` or `pnpm exec` (issue #1145, issue #1385). Other spawns stay unchanged.
test("exec sets the pnpm dependency check to warn for a worker and reviewer spawn", async () => {
  clearPnpmDepsCheck();
  const warn = [["pnpm_config_verify_deps_before_run", "warn"]];
  expect(await pnpmDepsCheckOf({ role: "worker", cwd: tmpdir() })).toEqual(warn);
  expect(await pnpmDepsCheckOf({ role: "reviewer", cwd: tmpdir() })).toEqual(warn);
  expect(await pnpmDepsCheckOf({ role: "orchestrator", cwd: tmpdir() })).toEqual([]);
  expect(await pnpmDepsCheckOf({ cwd: tmpdir() })).toEqual([]);
});

// Usefulness: verifies an inherited or caller `install` value, in any spelling, never reaches a worker or reviewer child. Exactly one spelling is left because Windows treats names that differ in case as one name.
test.each(["worker", "reviewer"])(
  "exec replaces an inherited pnpm dependency check install for a %s spawn",
  async (role) => {
    clearPnpmDepsCheck();
    const warn = [["pnpm_config_verify_deps_before_run", "warn"]];
    vi.stubEnv("PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN", "install");
    expect(await pnpmDepsCheckOf({ role, cwd: tmpdir() })).toEqual(warn);
    clearPnpmDepsCheck();
    expect(
      await pnpmDepsCheckOf({
        role,
        cwd: tmpdir(),
        env: { pnpm_config_verify_deps_before_run: "install" },
      }),
    ).toEqual(warn);
  },
);

// Usefulness: verifies the spawn hook gets the pid of the child while it runs, and that a hook which
// rejects never changes the outcome of the child.
// Process: the hook receives a real child pid.
test("exec hands the child pid to onSpawn and ignores a rejecting hook", async () => {
  const pids = [];
  const result = await exec(process.execPath, ["-e", 'console.log("ran")'], {
    onSpawn: async (pid) => {
      pids.push(pid);
      throw new Error("hook failed");
    },
  });
  expect(result.stdout.trim()).toBe("ran");
  expect(pids).toHaveLength(1);
  expect(Number.isInteger(pids[0])).toBe(true);
});

// A controlled child and a stubbed POSIX platform drive stdout, timeout, and cancel order in
// process. `recordCapture` avoids a real process-table read.
function stdoutTurnChild() {
  const stdout = new EventEmitter();
  const end = Promise.withResolvers();
  const subprocess = {
    pid: 424242,
    stdout,
    kill: vi.fn(() => true),
    nodeChildProcess: new EventEmitter(),
    // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
    then: (...callbacks) => end.promise.then(...callbacks),
    catch: (...callbacks) => end.promise.catch(...callbacks),
    finally: (...callbacks) => end.promise.finally(...callbacks),
  };
  return { subprocess, stdout, end };
}

async function withControlledStdout(run) {
  vi.useFakeTimers();
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  const child = stdoutTurnChild();
  recordCapture.active = true;
  recordCapture.calls = 0;
  recordCapture.result = null;
  execaCapture.active = true;
  execaCapture.options = {};
  execaCapture.child = child.subprocess;
  try {
    await run(child);
  } finally {
    child.end.resolve({ exitCode: 0, stdout: "", stderr: "" });
    execaCapture.active = false;
    execaCapture.child = null;
    execaCapture.options = null;
    recordCapture.active = false;
    recordCapture.calls = 0;
    recordCapture.result = null;
    Object.defineProperty(process, "platform", platform);
    vi.useRealTimers();
  }
}

// Usefulness: verifies the first stdout callback error wins and later stdout chunks call no callback.
// Not redundant: no other case throws on stdout twice or after the outcome is recorded.
test("the first stdout callback error wins and later data calls no callback", async () => {
  await withControlledStdout(async ({ stdout, end }) => {
    const boom = new Error("first boom");
    let calls = 0;
    const promise = exec(process.execPath, [], {
      turnEnd: true,
      onStdoutData: () => {
        calls += 1;
        if (calls === 1) throw boom;
        return true;
      },
    }).catch((error) => error);
    stdout.emit("data", Buffer.from("one\n"));
    stdout.emit("data", Buffer.from("two\n"));
    expect(calls).toBe(1);
    end.resolve({ exitCode: null, stdout: "", stderr: "" });
    expect(await promise).toBe(boom);
  });
});

// Usefulness: verifies a stream stop ignores a later callback error and timeout.
// Not redundant: no other case orders a stream stop before a throwing callback.
test("a stream stop keeps its identity over a later callback error and timeout", async () => {
  await withControlledStdout(async ({ stdout, end }) => {
    let calls = 0;
    const promise = exec(process.execPath, [], {
      turnEnd: true,
      timeout: 1,
      onStdoutData: () => {
        calls += 1;
        if (calls === 1) return true;
        throw new Error("late callback failure");
      },
    }).catch((error) => error);
    stdout.emit("data", Buffer.from("stop\n"));
    stdout.emit("data", Buffer.from("late\n"));
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    end.resolve({ exitCode: null, stdout: "", stderr: "" });
    const error = await promise;
    expect(error).toBeInstanceOf(ExecError);
    expect(error.streamEnded).toBe(true);
    expect(error.timedOut).toBe(false);
  });
});

// Usefulness: verifies a timeout ignores a later callback error and keeps timedOut.
// Not redundant: no other case orders a timeout before a throwing callback.
test("a timeout keeps its identity over a later callback error", async () => {
  await withControlledStdout(async ({ stdout, end }) => {
    let calls = 0;
    const promise = exec(process.execPath, [], {
      turnEnd: true,
      timeout: 1,
      onStdoutData: () => {
        calls += 1;
        throw new Error("late callback failure");
      },
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1000);
    stdout.emit("data", Buffer.from("late\n"));
    expect(calls).toBe(0);
    end.resolve({ exitCode: null, stdout: "", stderr: "" });
    const error = await promise;
    expect(error).toBeInstanceOf(ExecError);
    expect(error.timedOut).toBe(true);
    expect(error.streamEnded).toBe(false);
  });
});

// Usefulness: verifies a cancel ignores a later callback error and keeps isCanceled.
// Not redundant: no other case orders a cancel before a throwing callback.
test("a cancel keeps its identity over a later callback error", async () => {
  await withControlledStdout(async ({ stdout, end }) => {
    const controller = new AbortController();
    let calls = 0;
    const promise = exec(process.execPath, [], {
      turnEnd: true,
      signal: controller.signal,
      onStdoutData: () => {
        calls += 1;
        throw new Error("late callback failure");
      },
    }).catch((error) => error);
    controller.abort();
    stdout.emit("data", Buffer.from("late\n"));
    expect(calls).toBe(0);
    end.resolve({ exitCode: null, isCanceled: true, stdout: "", stderr: "" });
    const error = await promise;
    expect(error).toBeInstanceOf(ExecError);
    expect(error.isCanceled).toBe(true);
    expect(error.streamEnded).toBe(false);
  });
});

// Usefulness: verifies onStdoutData without the platform turn-end option rejects before a child starts.
// Not redundant: both platform-required option names are checked at the call boundary.
test.each(["linux", "win32"])(
  "exec rejects onStdoutData without the %s turn-end option",
  async (platformValue) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platformValue });
    execaCapture.active = true;
    execaCapture.options = null;
    execaCapture.child = null;
    try {
      const error = await exec(process.execPath, ["-e", ""], {
        onStdoutData: () => false,
      }).catch((caught) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toMatch(/onStdoutData/);
      expect(execaCapture.options).toBeNull();
    } finally {
      execaCapture.active = false;
      execaCapture.child = null;
      execaCapture.options = null;
      Object.defineProperty(process, "platform", platform);
    }
  },
);

// Usefulness: an internal stdout end is its own identity, not a cancel or timeout, and ends the child.
// Not redundant: no other exec case uses the stdout callback end path.
test("an internal stdout end carries streamEnded without isCanceled or timedOut", async () => {
  const started = Date.now();
  const error = await exec(
    process.execPath,
    ["-e", `process.stdout.write("stop\\n"); setInterval(() => {}, 1000)`],
    {
      turnEnd: true,
      windowsTurnEnd: true,
      timeout: 5,
      onStdoutData: (chunk) => chunk.toString().includes("stop"),
    },
  ).catch((err) => err);
  expect(error).toBeInstanceOf(ExecError);
  expect(error.streamEnded).toBe(true);
  expect(error.isCanceled).toBe(false);
  expect(error.timedOut).toBe(false);
  expect(error.isTerminated).toBe(false);
  expect(Date.now() - started).toBeLessThan(3000);
});

// Usefulness: a throwing stdout callback ends the child and rejects with that same error.
// Not redundant: the callback failure path is separate from the normal internal end.
test("a throwing stdout callback ends the child and rejects with that error", async () => {
  const boom = new Error("stdout handler exploded");
  const started = Date.now();
  const error = await exec(
    process.execPath,
    ["-e", `process.stdout.write("x\\n"); setInterval(() => {}, 1000)`],
    {
      turnEnd: true,
      windowsTurnEnd: true,
      timeout: 2,
      onStdoutData: () => {
        throw boom;
      },
    },
  ).catch((err) => err);
  expect(error).toBe(boom);
  expect(Date.now() - started).toBeLessThan(1500);
});

// Usefulness: verifies a failure whose property getters throw still yields the cause of the first readable flag, so a hostile error never replaces the original failure on an adapter error path.
test("execFailureCause reads each failure property safely", () => {
  const hostile = (name, rest) => {
    const failure = { ...rest };
    Object.defineProperty(failure, name, {
      get() {
        throw new Error(`${name} getter threw`);
      },
    });
    return failure;
  };

  expect(execFailureCause("tool", hostile("timedOut", { isCanceled: true }), 5)).toBe(
    "tool was canceled.",
  );
  expect(execFailureCause("tool", hostile("isCanceled", { isMaxBuffer: true }), 5)).toBe(
    "tool output exceeded the buffer limit and was cut.",
  );
  expect(execFailureCause("tool", hostile("isMaxBuffer", { isTerminated: true }), 5)).toBe(
    "tool was killed by a signal.",
  );
  expect(execFailureCause("tool", hostile("signal", { isTerminated: true, exitCode: 1 }), 5)).toBe(
    "tool was killed by a signal.",
  );
  expect(execFailureCause("tool", hostile("exitCode", {}), 5)).toBe("tool failed to start.");
  expect(execFailureCause("tool", { exitCode: null, streamEnded: true }, 5)).toBe(
    "tool was ended by its stdout handler.",
  );
});
