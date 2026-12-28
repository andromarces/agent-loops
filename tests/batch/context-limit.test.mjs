import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { parseBatchArgs } from "../../src/batch/args.mjs";
import { resumeBatch, storedBatchSettings } from "../../src/batch/cli.mjs";
import { readManifest } from "../../src/batch/store.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { childArguments } from "../../src/batch/worker.mjs";
import {
  childDouble,
  cleanupRepo,
  fakeGh,
  fakeGitDeps,
  noNotify,
  valueAfter,
  waitForLaunch,
  waitPrepared,
} from "./supervisor-helpers.mjs";

const FLAG = "--context-limit-tokens";
const BASE = [
  "--repo",
  "repo",
  "--issue",
  "1",
  "--orchestrator",
  "claude",
  "--worker",
  "claude",
  "--reviewer",
  "codex",
  "--loops",
  "1",
  "--max-steps",
  "1",
];

const deps = (child) => ({ ...fakeGitDeps, notifier: noNotify, spawn: child.spawn });

/** Runs one batch and returns the loop arguments, the manifest, and the context limit warnings. */
async function run(overrides) {
  const prepared = await waitPrepared([1], overrides);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => {
    lines.push(String(line));
  });
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...deps(child), installSignal: false },
    });
  } finally {
    spy.mockRestore();
    await cleanupRepo();
  }
  return {
    prepared,
    runsRoot,
    calls: child.calls,
    manifest: await readManifest(runsRoot, prepared.id),
    warnings: lines.filter((line) => line.includes("context limit")),
  };
}

// Usefulness: verifies batch start reads the flag, keeps an unnamed value apart from a named one,
// and refuses a bad value in argument parsing, before any store, work tree, or loop.
test("batch start parses the flag and refuses a bad value", () => {
  expect(parseBatchArgs(BASE).contextLimitTokens).toBeNull();
  expect(parseBatchArgs([...BASE, FLAG, "150000"]).contextLimitTokens).toBe(150_000);
  expect(parseBatchArgs([...BASE, FLAG, "off"]).contextLimitTokens).toBe("off");
  for (const value of ["99999", "0", "1.5", "1e6", "all"]) {
    expect(() => parseBatchArgs([...BASE, FLAG, value]), value).toThrow(FLAG);
  }
});

// Usefulness: verifies a batch with no named flag passes no flag to a loop, which would override the
// operator variable, and a named value, off included, reaches each loop as named, on a fallback
// worker model and on a continued loop too.
test("a loop receives the flag only when the batch names it", () => {
  const roles = {
    orchestrator: { kind: "claude", model: null, effort: null },
    worker: { kind: "claude", model: "primary", effort: null },
    reviewer: { kind: "codex", model: null, effort: null },
  };
  const argsFor = (contextLimitTokens, continueFrom) =>
    childArguments({
      prepared: { roles, fallbackWorkerModel: "backup", contextLimitTokens, timeout: 60 },
      loop: { kind: "issue", mode: "work-first", task: "work", number: 1, remainingSteps: 5 },
      workTree: "C:/work",
      transcript: "run.json",
      maxSteps: 9,
      workerModel: continueFrom ? "backup" : undefined,
      resume: { continueFrom, pr: null },
    });
  for (const continueFrom of [null, "run.json"]) {
    expect(argsFor(null, continueFrom)).not.toContain(FLAG);
    expect(argsFor(undefined, continueFrom)).not.toContain(FLAG);
    expect(valueAfter(argsFor(150_000, continueFrom), FLAG)).toBe("150000");
    expect(valueAfter(argsFor("off", continueFrom), FLAG)).toBe("off");
  }
});

const WITH_FALLBACK = {
  maxSteps: 9,
  fallbackWorkerModel: "backup",
  roles: {
    orchestrator: { kind: "claude", model: null, effort: null },
    worker: { kind: "claude", model: "primary", effort: null },
    reviewer: { kind: "codex", model: null, effort: null },
  },
};

/** Starts one batch and cancels it in the first child turn, which leaves the loop unfinished. */
async function interrupted(overrides) {
  const prepared = await waitPrepared([1], { ...WITH_FALLBACK, ...overrides });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  const running = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: { ...deps(child), installSignal: false, signal: controller.signal },
  });
  await waitForLaunch(child);
  controller.abort();
  await running;
  return { prepared, runsRoot, manifest: await readManifest(runsRoot, prepared.id) };
}

/** The arguments of each loop that a resume launches: one refused turn, then the fallback model. */
async function resumedArguments({ prepared, runsRoot }) {
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    workerRefusalModel: "primary",
    abort: "worker model refused",
  });
  const finished = childDouble();
  let spawned = 0;
  const spawn = (options) => [refused, finished][Math.min(spawned++, 1)].spawn(options);
  await resumeBatch({
    runsRoot,
    id: prepared.id,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
  });
  return [...refused.calls, ...finished.calls].map((call) => call.args);
}

// Usefulness: verifies a resume rebuilds a named value and passes it to each loop that it launches,
// on the fallback worker model too.
test("a resume passes the stored limit to each loop that it launches", async () => {
  const batch = await interrupted({ contextLimitTokens: 150_000 });
  expect(batch.manifest.settings.contextLimitTokens).toBe(150_000);

  const calls = await resumedArguments(batch);
  expect(calls.map((args) => valueAfter(args, "--worker-model"))).toEqual(["primary", "backup"]);
  expect(calls.map((args) => valueAfter(args, FLAG))).toEqual(["150000", "150000"]);
});

// Usefulness: verifies a resume of a batch that named no flag, as a manifest of main also reads,
// passes no flag, which would override the operator variable.
test("a resume of a batch with no named flag passes no flag", async () => {
  const batch = await interrupted({ contextLimitTokens: null });
  expect(batch.manifest.settings).not.toHaveProperty("contextLimitTokens");
  expect(storedBatchSettings(batch.manifest).contextLimitTokens).toBeNull();

  const calls = await resumedArguments(batch);
  expect(calls.map((args) => valueAfter(args, "--worker-model"))).toEqual(["primary", "backup"]);
  expect(calls.map((args) => args.includes(FLAG))).toEqual([false, false]);
});

// Usefulness: verifies a stored value of another type or out of range stops a resume, with no
// coercion of a string.
test("a stored limit must be a number in range or off", () => {
  const stored = (contextLimitTokens) =>
    storedBatchSettings({ settings: { contextLimitTokens } }).contextLimitTokens;

  for (const value of ["150000", [150_000], null, 99_999, 150_000.5]) {
    expect(() => stored(value), JSON.stringify(value)).toThrow(FLAG);
  }
  expect(stored("off")).toBe("off");
  expect(stored(100_000)).toBe(100_000);
});

// Usefulness: verifies batch start warns once and names a role that reaches copilot or agy only
// as the fallback reviewer, and an off batch does not warn.
test("batch start warns once for a fallback reviewer that takes no limit", async () => {
  const fallbackReviewer = { kind: "agy", model: "m", effort: null };
  const roles = Object.fromEntries(
    ["orchestrator", "worker", "reviewer"].map((role) => [
      role,
      { kind: "claude", model: null, effort: null },
    ]),
  );
  const overrides = { roles, fallbackReviewer };
  const warned = await run(overrides);

  expect(warned.warnings).toHaveLength(1);
  expect(warned.warnings[0]).toContain("fallback reviewer (agy)");
  expect((await run({ ...overrides, contextLimitTokens: "off" })).warnings).toEqual([]);
});
