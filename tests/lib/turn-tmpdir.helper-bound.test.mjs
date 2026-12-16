import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath } from "../fs-helpers.mjs";
import { processExists } from "../process-helpers.mjs";
import { within } from "../wait-helpers.mjs";

// `helperArgs` replaces the arguments of the removal helper, so the test runs a helper that hangs
// or dies instead of the real one. A hanging case instead enters through `hanging`, which holds
// the pid file the helper writes, the startup limit for that write, and the one absolute deadline
// that bounds every await after the helper reports itself started, teardown included.
const hook = vi.hoisted(() => ({
  helperArgs: null,
  reject: false,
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

const { withTurnTmpdir } = await import("../../src/lib/turn-tmpdir.mjs");
const { withRunWarnings } = await import("../../src/lib/run-warnings.mjs");

const BOUND_MS = 400;
// The bound, the forced end after a refused SIGTERM, and slack for a loaded machine. The startup
// block and every wait after the helper-started signal derive from this one value, so a slow
// helper start cannot stretch the turn wait past the bound plus the forced end.
const MAX_WAIT_MS = BOUND_MS + 1000 + 4000;

let dir;
let warnings;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "turn-tmpdir-bound-"));
  warnings = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  if (hook.child && !hook.childDone) {
    // Failure path only: in a passing case the real bound has already ended the child. The
    // wait derives from the case deadline; a deadline already past does not hold teardown.
    hook.child.kill("SIGKILL");
    const remaining = Math.max(0, (hook.deadline ?? Date.now()) - Date.now());
    await within(hook.settled, remaining, "the hanging helper child").catch(() => {});
  }
  hook.helperArgs = null;
  hook.reject = false;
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

// Usefulness: verifies a helper that ignores SIGTERM ends at the bound by force, the turn result
// survives, and the turn waits no longer than the bound plus the forced end after the helper
// started. The delayed start stands for a slow process start past a spawn-anchored bound.
test("a hanging removal helper ends at the bound and never fails the turn", async () => {
  const pidFile = hangingHelper(600);
  const result = await withTurnTmpdir(async () => "turn result", { removalBoundMs: BOUND_MS });
  const settledAt = Date.now();
  expect(result).toBe("turn result");
  expectStartedHelper(pidFile);
  expect(settledAt - hook.readyAt).toBeLessThan(MAX_WAIT_MS);
  await expectChildEndedByDeadline();
  expect(processExists(hook.pid)).toBe(false);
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

// Usefulness: verifies a canceled or timed-out turn does not wait past the bound for the helper
// and still reports its own error. The wait is measured from the helper-started signal, so a slow
// helper start cannot stretch the turn past the bound plus the forced end.
test("a failed turn does not wait past the bound for a hanging helper", async () => {
  const pidFile = hangingHelper(600);
  const failure = Object.assign(new Error("canceled"), { isCanceled: true });
  await expect(
    withTurnTmpdir(
      async () => {
        throw failure;
      },
      { removalBoundMs: BOUND_MS },
    ),
  ).rejects.toBe(failure);
  const settledAt = Date.now();
  expectStartedHelper(pidFile);
  expect(settledAt - hook.readyAt).toBeLessThan(MAX_WAIT_MS);
  await expectChildEndedByDeadline();
  expect(processExists(hook.pid)).toBe(false);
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
