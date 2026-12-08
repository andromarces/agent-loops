import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath } from "../../fs-helpers.mjs";

// Every file system call is counted and one named path is delayed past the bound. A fake size lets
// the aggregate-cap case use small empty files.
const calls = vi.hoisted(() => ({
  count: 0,
  slowPath: null,
  sizes: new Map(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  const slow = async (path) => {
    if (path === calls.slowPath) await new Promise((resolve) => setTimeout(resolve, 250));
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
  calls.sizes.clear();
  root = await mkdtemp(join(tmpdir(), "hook-evidence-deadline-"));
  trace2Dir = join(root, "trace2");
  await mkdir(trace2Dir);
  slotLog = join(root, "intervals.log");
});
afterEach(async () => {
  await removePath(root);
});

// Usefulness: ADR 0207 — a file system step that outlasts the deadline ends the read at the
// deadline, and no evidence is returned after it. A slow readdir never makes the turn wait.
test("a slow fs step past the deadline omits the evidence", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  calls.slowPath = trace2Dir;
  const started = Date.now();
  const read = await readHookEvidence({
    trace2Dir,
    slotLogPath: slotLog,
    deadlineMs: Date.now() + 20,
  });
  expect(read).toBeNull();
  expect(Date.now() - started).toBeLessThan(150);
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

// Usefulness: ADR 0207 — an abort during a file system step ends the read at once, and no evidence
// is returned after the abort. The read is cancellation-aware, not only deadline-bounded.
test("an abort during a slow fs step omits the evidence", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const controller = new AbortController();
  calls.slowPath = trace2Dir;
  const pending = readHookEvidence({
    trace2Dir,
    slotLogPath: slotLog,
    deadlineMs: Date.now() + 10_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error("canceled")), 20);
  const started = Date.now();
  expect(await pending).toBeNull();
  expect(Date.now() - started).toBeLessThan(150);
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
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
