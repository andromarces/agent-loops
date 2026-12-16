import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath } from "../fs-helpers.mjs";
import { processExists } from "../process-helpers.mjs";
import { pollUntil } from "../wait-helpers.mjs";

// `helperArgs` replaces the arguments of the removal helper, so the test runs a helper that hangs
// or dies instead of the real one. A hanging case instead enters through `hanging`, which holds
// the pid file the helper writes and the one absolute deadline that bounds every await after the
// helper reports itself started.
const hook = vi.hoisted(() => ({
  helperArgs: null,
  reject: false,
  hanging: null,
  child: null,
  childDone: true,
  childPid: null,
  pid: null,
  readyAt: null,
  deadline: null,
  aliveAtReady: null,
}));

vi.mock("../../src/lib/exec.mjs", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    execBounded: async (command, args, options) => {
      if (hook.reject) throw new Error("the removal failed");
      if (!hook.hanging) return actual.execBounded(command, hook.helperArgs ?? args, options);
      // The product bound starts at the spawn, so a helper that starts slowly can end before it
      // writes its pid file and the case proves nothing about a started helper. This double
      // spawns the one helper the case needs without a spawn bound, waits for its pid file, and
      // only then runs the bound: SIGTERM at the bound, force at the bound plus the forced-end
      // delay `execBounded` uses, as a timed-out result. The spawn-anchored kill of the real
      // `execBounded` is covered by the spawn-bounds tests.
      const boundMs = options?.timeoutMs ?? 0;
      const child = actual.execBounded(command, hook.helperArgs, { cwd: options?.cwd });
      hook.child = child;
      hook.childDone = false;
      hook.childPid = child.pid;
      const { pidFile, maxWaitMs } = hook.hanging;
      try {
        hook.pid = await pollUntil(
          () => {
            try {
              const pid = Number(readFileSync(pidFile, "utf8").trim());
              return Number.isInteger(pid) && pid > 0 ? pid : undefined;
            } catch {
              return undefined;
            }
          },
          maxWaitMs,
          "hanging helper startup",
        );
      } catch (err) {
        child.kill("SIGKILL");
        await Promise.resolve(child).catch(() => {});
        hook.childDone = true;
        throw err;
      }
      hook.readyAt = Date.now();
      hook.deadline = hook.readyAt + maxWaitMs;
      hook.aliveAtReady = processExists(hook.pid);
      const timers = [
        setTimeout(() => child.kill(), boundMs),
        setTimeout(() => child.kill("SIGKILL"), boundMs + 1000),
      ];
      try {
        const remaining = Math.max(0, hook.deadline - Date.now());
        let timer;
        const result = await Promise.race([
          Promise.resolve(child),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("the hanging helper did not end by the case deadline.")),
              remaining,
            );
          }),
        ]).finally(() => clearTimeout(timer));
        hook.childDone = true;
        return { ...result, timedOut: true };
      } finally {
        timers.forEach(clearTimeout);
      }
    },
  };
});

const { withTurnTmpdir } = await import("../../src/lib/turn-tmpdir.mjs");
const { withRunWarnings } = await import("../../src/lib/run-warnings.mjs");

const BOUND_MS = 400;
// The bound, the forced end after a refused SIGTERM, and slack for a loaded machine. This is the
// wait from the helper-started signal, so a slow helper start cannot stretch it.
const MAX_WAIT_MS = BOUND_MS + 1000 + 4000;

let dir;
let warnings;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "turn-tmpdir-bound-"));
  warnings = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  if (hook.child && !hook.childDone) {
    hook.child.kill("SIGKILL");
    await Promise.resolve(hook.child).catch(() => {});
  }
  hook.helperArgs = null;
  hook.reject = false;
  hook.hanging = null;
  hook.child = null;
  hook.childDone = true;
  hook.childPid = null;
  hook.pid = null;
  hook.readyAt = null;
  hook.deadline = null;
  hook.aliveAtReady = null;
  warnings.mockRestore();
  await removePath(dir);
});

// A helper that ignores SIGTERM and records its pid, as the instrumented helper of the review did.
// The delay before the pid write stands for a slow process start: the pid write can land after
// any spawn-anchored bound, so the case must anchor its bound at the pid write, not at the spawn.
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

// The started-helper proof of a hanging case: the helper wrote its pid, was alive at that write,
// and is the child the bound ran on. A helper that never started leaves `readyAt` unset, so the
// case fails here instead of passing.
function expectStartedHelper(pidFile) {
  expect(hook.readyAt).not.toBeNull();
  expect(hook.aliveAtReady).toBe(true);
  expect(Number(readFileSync(pidFile, "utf8"))).toBe(hook.childPid);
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
  await hook.child;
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
  await hook.child;
  expect(processExists(hook.pid)).toBe(false);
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
