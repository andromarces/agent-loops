import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath } from "../fs-helpers.mjs";
import { deadPid, processExists } from "../process-helpers.mjs";
import { within } from "../wait-helpers.mjs";

// `helperArgs` replaces the arguments of the removal helper, so the test runs a helper that hangs
// or dies instead of the real one. A hanging case instead enters through `hanging`, which holds
// the pid file the helper writes, the startup limit for that write, and the one absolute deadline
// that bounds every await after the helper reports itself started, teardown included.
const hook = vi.hoisted(() => ({
  helperArgs: null,
  reject: false,
  result: null,
  hanging: null,
  child: null,
  settled: null,
  childDone: true,
  childPid: null,
  forwardedTimeoutMs: null,
  startupError: null,
  pid: null,
  readyAt: null,
  deadline: null,
  aliveAtReady: null,
}));

vi.mock("../../src/lib/exec.mjs", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    execBounded: (command, args, options) => {
      if (hook.reject) return Promise.reject(new Error("the removal failed"));
      if (hook.result) return Promise.resolve(hook.result);
      if (!hook.hanging) return actual.execBounded(command, hook.helperArgs ?? args, options);
      // Only the helper arguments change. The original options, the removal bound included, go
      // to the real `execBounded`, whose timeout and forced end do the kill; this double sends
      // no signal and builds no result. `execBounded` spawns the child before it returns, so
      // this synchronous block runs after the spawn: it holds the test thread, and with it the
      // parent timeout timer, until the helper writes its pid. The real timer then cannot fire
      // before the helper started, even when the start takes longer than the bound. The helper
      // installs its SIGTERM handler before the write, so the forced end is what ends it.
      const child = actual.execBounded(command, hook.helperArgs, options);
      hook.forwardedTimeoutMs = options?.timeoutMs ?? null;
      hook.child = child;
      hook.childDone = false;
      hook.childPid = child.pid ?? null;
      hook.settled = Promise.resolve(child).then(
        () => {
          hook.childDone = true;
        },
        () => {
          hook.childDone = true;
        },
      );
      const { pidFile, maxWaitMs } = hook.hanging;
      const blockStartedAt = Date.now();
      const pause = new Int32Array(new SharedArrayBuffer(4));
      let pid = null;
      while (Date.now() - blockStartedAt < maxWaitMs) {
        try {
          const read = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(read) && read > 0) {
            pid = read;
            break;
          }
        } catch {
          // The helper has not written its pid yet.
        }
        Atomics.wait(pause, 0, 0, 10);
      }
      if (pid === null) {
        // The real bound still ends the child once this thread unblocks. The case fails on
        // `startupError` instead of passing for a helper that never started.
        hook.startupError = `the hanging helper did not write its pid within ${maxWaitMs} ms`;
        hook.deadline = blockStartedAt + maxWaitMs;
      } else {
        hook.pid = pid;
        hook.readyAt = Date.now();
        hook.deadline = hook.readyAt + maxWaitMs;
        hook.aliveAtReady = processExists(pid);
      }
      return child;
    },
  };
});

const { removeAbandonedTurnTmpdir, withTurnTmpdir } = await import("../../src/lib/turn-tmpdir.mjs");
const { withRunWarnings } = await import("../../src/lib/run-warnings.mjs");

const BOUND_MS = 400;
// The bound, the forced end after a refused SIGTERM, and slack for a loaded machine. The startup
// block and every wait after the helper-started signal derive from this one value, so a slow
// helper start cannot stretch the turn wait past the bound plus the forced end.
const MAX_WAIT_MS = BOUND_MS + 1000 + 4000;
// The teardown wait on a failed case starts at the case deadline and lasts at most this long.
const TEARDOWN_LIMIT_MS = 1000;

let dir;
let warnings;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "turn-tmpdir-bound-"));
  warnings = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  if (hook.child && !hook.childDone) {
    // Failure path only: in a passing case the real bound has already ended the child. End the
    // helper the case started, then await its exit within the teardown limit that starts at
    // the case deadline, before the directory removal below.
    hook.child.kill("SIGKILL");
    const limit = hook.deadline
      ? Math.max(0, hook.deadline + TEARDOWN_LIMIT_MS - Date.now())
      : TEARDOWN_LIMIT_MS;
    await within(hook.settled, limit, "the hanging helper child").catch(() => {});
  }
  hook.helperArgs = null;
  hook.reject = false;
  hook.result = null;
  hook.hanging = null;
  hook.child = null;
  hook.settled = null;
  hook.childDone = true;
  hook.childPid = null;
  hook.forwardedTimeoutMs = null;
  hook.startupError = null;
  hook.pid = null;
  hook.readyAt = null;
  hook.deadline = null;
  hook.aliveAtReady = null;
  warnings.mockRestore();
  await removePath(dir);
});

// A helper that ignores SIGTERM and records its pid, as the instrumented helper of the review did.
// The delay before the pid write stands for a slow process start past the bound: the case must
// not depend on the helper winning that race.
function hangingHelper(startDelayMs = 0) {
  const script = join(dir, "hang.mjs");
  const pidFile = join(dir, "hang.pid");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
await new Promise((resolve) => setTimeout(resolve, ${startDelayMs}));
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);`,
  );
  hook.helperArgs = [script];
  hook.hanging = { pidFile, maxWaitMs: MAX_WAIT_MS };
  return pidFile;
}

const warned = () => warnings.mock.calls.some(([line]) => String(line).includes("not removed"));

// The started-helper proof of a hanging case: the removal bound reached the real `execBounded`,
// the helper wrote its pid and was alive at that write, and the pid is the spawned child. A
// helper that never writes its pid fails here with the startup message instead of passing.
function expectStartedHelper(pidFile) {
  if (hook.startupError) throw new Error(hook.startupError);
  expect(hook.forwardedTimeoutMs).toBe(BOUND_MS);
  expect(hook.readyAt).not.toBeNull();
  expect(hook.aliveAtReady).toBe(true);
  expect(hook.pid).toBe(hook.childPid);
  expect(Number(readFileSync(pidFile, "utf8"))).toBe(hook.childPid);
}

async function expectChildEndedByDeadline() {
  const remaining = Math.max(0, hook.deadline - Date.now());
  await within(hook.settled, remaining, "the hanging helper child");
}

// Awaits the turn itself, ending at the case deadline the mock sets at the helper-started signal:
// ready time plus MAX_WAIT_MS, the same absolute deadline as every later wait. At the deadline
// the case fails with the bound message instead of running into the case timeout. The observed
// promise always carries handlers, so a turn promise the case stopped waiting for cannot raise
// an unhandled rejection when it settles during teardown.
async function awaitTurnByDeadline(turnPromise) {
  const observed = turnPromise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  for (;;) {
    const remaining = hook.deadline === null ? 25 : Math.max(0, hook.deadline - Date.now());
    let timer;
    const winner = await Promise.race([
      observed,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), remaining);
      }),
    ]).finally(() => clearTimeout(timer));
    if (winner !== null) {
      if (!winner.ok) throw winner.error;
      return winner.value;
    }
    if (hook.startupError) throw new Error(hook.startupError);
    if (hook.deadline !== null && Date.now() >= hook.deadline) {
      throw new Error(
        "the turn waited past the bound: it did not end within " +
          MAX_WAIT_MS +
          " ms of the helper starting",
      );
    }
  }
}

// Usefulness: verifies a helper that ignores SIGTERM ends at the bound by force, the turn result
// survives, and the turn waits no longer than the bound plus the forced end after the helper
// started. The delayed start stands for a slow process start past a spawn-anchored bound.
test("a hanging removal helper ends at the bound and never fails the turn", async () => {
  const pidFile = hangingHelper(600);
  const result = await awaitTurnByDeadline(
    withTurnTmpdir(async () => "turn result", { removalBoundMs: BOUND_MS }),
  );
  const settledAt = Date.now();
  expect(result).toBe("turn result");
  expectStartedHelper(pidFile);
  expect(settledAt - hook.readyAt).toBeLessThan(MAX_WAIT_MS);
  expect(processExists(hook.pid)).toBe(false);
  await expectChildEndedByDeadline();
  expect(warned()).toBe(true);
});

// Usefulness: verifies a delete-by-hand warning of the turn directory reaches the run warning list.
test("a delete-by-hand turn directory warning reaches the run warning list", async () => {
  hook.reject = true;
  const collected = [];
  await withRunWarnings(collected, () =>
    withTurnTmpdir(async () => "turn result", { removalBoundMs: BOUND_MS }),
  );
  expect(collected.some((line) => line.includes("delete it by hand"))).toBe(true);
});

// Usefulness: issue #2437 — a refused or failed removal after the dead-turn checks prints the
// recorded-pid row in the log only. Not redundant: the only case that also checks the run warnings.
test("a refused or failed dead-turn removal states the recorded-pid row in the log only", async () => {
  const child = { pid: await deadPid() };
  const failed = { exitCode: 1, timedOut: true };
  const collected = [];
  const lines = () => warnings.mock.calls.map(([line]) => String(line));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  let record;

  await withRunWarnings(collected, async () => {
    // A normal turn records no dead child, so its warning stays as before.
    hook.result = failed;
    await withTurnTmpdir(async () => "turn result", {
      removalBoundMs: BOUND_MS,
      onCreated: (made) => {
        record = { ...made, child };
      },
    });
    expect(lines().at(-1)).toMatch(/passed its bound of 400 ms$/);

    // Only the Windows branch holds a table at the removal. The doubled helper starts no process.
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const readTable = async () => [];
      await removeAbandonedTurnTmpdir(record, BOUND_MS, { readTable });
      hook.result = { exitCode: 3 };
      await removeAbandonedTurnTmpdir(record, BOUND_MS, { readTable });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  const note = `recorded child row: none, the process table lists no pid ${child.pid}`;
  expect(lines().slice(-4)).toEqual([
    expect.stringContaining("passed its bound of 400 ms"),
    `[agent-loop] warn: ${note}`,
    expect.stringContaining(`it is not the directory created: ${record.dir}`),
    `[agent-loop] warn: ${note}`,
  ]);
  const unchanged = `turn temporary directory not removed, delete it by hand: ${record.dir}: the removal helper run passed its bound of 400 ms`;
  expect(collected).toEqual([unchanged, unchanged]);
});

// Usefulness: issue #2437 — a supplied table that is not an array never stops the removal and never
// rejects. Not redundant: the only case where the row lookup throws past a passed check.
test("a non-array process table does not stop a dead-turn removal", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const child = { pid: await deadPid() };
  let record;
  hook.result = { exitCode: 3 };
  await withTurnTmpdir(async () => "turn result", {
    onCreated: (made) => {
      record = { ...made, child };
    },
  });

  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    await removeAbandonedTurnTmpdir(record, BOUND_MS, { readTable: async () => new Set() });
  } finally {
    Object.defineProperty(process, "platform", platform);
  }

  expect(warnings.mock.calls.slice(-2).map(([line]) => String(line))).toEqual([
    expect.stringContaining(`it is not the directory created: ${record.dir}`),
    "[agent-loop] warn: recorded child row: not read, the record or the process table cannot be read",
  ]);
});

// Usefulness: verifies a canceled or timed-out turn does not wait past the bound for the helper
// and still reports its own error. The wait is measured from the helper-started signal, so a slow
// helper start cannot stretch the turn past the bound plus the forced end.
test("a failed turn does not wait past the bound for a hanging helper", async () => {
  const pidFile = hangingHelper(600);
  const failure = Object.assign(new Error("canceled"), { isCanceled: true });
  let caught = null;
  try {
    await awaitTurnByDeadline(
      withTurnTmpdir(
        async () => {
          throw failure;
        },
        { removalBoundMs: BOUND_MS },
      ),
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(failure);
  const settledAt = Date.now();
  expectStartedHelper(pidFile);
  expect(settledAt - hook.readyAt).toBeLessThan(MAX_WAIT_MS);
  expect(processExists(hook.pid)).toBe(false);
  await expectChildEndedByDeadline();
  expect(warned()).toBe(true);
});

// Usefulness: verifies a helper that is killed from outside only warns.
test("a killed removal helper only warns", async () => {
  const script = join(dir, "die.mjs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(script, 'process.kill(process.pid, "SIGKILL");\nsetInterval(() => {}, 1000);');
  hook.helperArgs = [script];
  await expect(withTurnTmpdir(async () => "turn result")).resolves.toBe("turn result");
  expect(warned()).toBe(true);
});

// Usefulness: a helper run that passed its bound with exit code 0 leaves no directory, so the
// warning names the passed bound and asks for no delete by hand. Not redundant: no hanging case
// exits 0.
test("a removal helper run past its bound with exit 0 warns without a delete by hand", async () => {
  hook.result = { exitCode: 0, timedOut: true, stdout: "", stderr: "" };
  const collected = [];
  await withRunWarnings(collected, () =>
    withTurnTmpdir(async () => "turn result", { removalBoundMs: BOUND_MS }),
  );
  expect(collected).toEqual([]);
  const lines = warnings.mock.calls.map(([line]) => String(line));
  expect(lines.some((line) => line.includes("passed its bound"))).toBe(true);
  expect(warned()).toBe(false);
});
