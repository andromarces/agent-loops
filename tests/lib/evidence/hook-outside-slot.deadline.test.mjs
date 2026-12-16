import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath } from "../../fs-helpers.mjs";

// Every file system call is counted and one named path is delayed past the bound. A fake size lets
// the aggregate-cap case use small empty files. The slowed step resolves `slowStartedPromise`,
// created fresh in `beforeEach` for each case, so a case waits for the event itself.
const calls = vi.hoisted(() => ({
  count: 0,
  slowPath: null,
  slowStarted: false,
  slowFinished: false,
  slowStartedPromise: null,
  slowStartedResolve: null,
  sizes: new Map(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  const slow = async (path) => {
    if (path === calls.slowPath) {
      calls.slowStarted = true;
      calls.slowStartedResolve?.();
      await new Promise((resolve) => setTimeout(resolve, 250));
      calls.slowFinished = true;
    }
  };
  const counted =
    (fn) =>
    async (...args) => {
      calls.count++;
      await slow(args[0]);
      return fn(...args);
    };
  return {
    ...real,
    default: real,
    readdir: counted(real.readdir),
    readFile: counted(real.readFile),
    stat: async (...args) => {
      calls.count++;
      await slow(args[0]);
      const size = calls.sizes.get(args[0]);
      return size === undefined ? real.stat(...args) : { size };
    },
  };
});
const { readHookEvidence } = await import("../../../src/lib/evidence/hook-outside-slot.mjs");

let root;
let trace2Dir;
let slotLog;
beforeEach(async () => {
  calls.count = 0;
  calls.slowPath = null;
  calls.slowStarted = false;
  calls.slowFinished = false;
  calls.slowStartedPromise = new Promise((resolve) => {
    calls.slowStartedResolve = resolve;
  });
  calls.sizes.clear();
  root = await mkdtemp(join(tmpdir(), "hook-evidence-deadline-"));
  trace2Dir = join(root, "trace2");
  await mkdir(trace2Dir);
  slotLog = join(root, "intervals.log");
});
afterEach(async () => {
  await removePath(root);
});

// Yields real event-loop turns, so a read that settled on the deadline or the abort is observed
// before its settled state is asserted. Each turn is one event-loop pass, not a wall-clock wait.
async function flushTurns() {
  for (let turn = 0; turn < 10; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// Usefulness: ADR 0207 — a file system step that outlasts the deadline ends the read at the
// deadline, and no evidence is returned after it. A slow readdir never makes the turn wait.
test("a slow fs step past the deadline omits the evidence", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    calls.slowPath = trace2Dir;
    let readSettled = false;
    let value;
    const pending = readHookEvidence({
      trace2Dir,
      slotLogPath: slotLog,
      deadlineMs: Date.now() + 20,
    });
    pending.then((result) => {
      value = result;
      readSettled = true;
    });
    // Race the read itself: a read that ends before the slowed step starts returns from this
    // wait at once and fails the `slowStarted` assertion below. No turn count or time bound.
    await Promise.race([calls.slowStartedPromise, pending]);
    await flushTurns();
    expect(calls.slowStarted).toBe(true);
    expect(readSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(19);
    // Still pending just before the deadline: only the deadline ends this read.
    expect(readSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushTurns();
    expect(readSettled).toBe(true);
    expect(value).toBeNull();
    expect(calls.slowFinished).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    warn.mockRestore();
  }
});

// Usefulness: ADR 0207 — an abort during a file system step ends the read at once, and no evidence
// is returned after the abort. The read is cancellation-aware, not only deadline-bounded.
test("an abort during a slow fs step omits the evidence", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const controller = new AbortController();
    calls.slowPath = trace2Dir;
    let readSettled = false;
    let value;
    const pending = readHookEvidence({
      trace2Dir,
      slotLogPath: slotLog,
      deadlineMs: Date.now() + 10_000,
      signal: controller.signal,
    });
    pending.then((result) => {
      value = result;
      readSettled = true;
    });
    // Race the read itself, as in the deadline case: no turn count or time bound on this wait.
    await Promise.race([calls.slowStartedPromise, pending]);
    await flushTurns();
    expect(calls.slowStarted).toBe(true);
    expect(readSettled).toBe(false);
    controller.abort(new Error("canceled"));
    await flushTurns();
    expect(readSettled).toBe(true);
    expect(value).toBeNull();
    expect(calls.slowFinished).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    warn.mockRestore();
  }
});

// Usefulness: ADR 0207 — the trace2 files share one aggregate byte cap, so a turn cannot exhaust
// memory by producing many files that each fit the per-file bound. Above the cap the field is
// omitted with a warning.
test("trace2 files above the aggregate byte cap omit the evidence", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const eightMiB = 8 * 1024 * 1024;
  for (let index = 0; index < 9; index++) {
    const file = join(trace2Dir, `event-${index}`);
    await writeFile(file, "");
    calls.sizes.set(file, eightMiB);
  }
  expect(
    await readHookEvidence({ trace2Dir, slotLogPath: slotLog, deadlineMs: Date.now() + 10_000 }),
  ).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});
