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

// Usefulness: verifies the manifest keeps a named value and a resume rebuilds it, and a manifest
// that main wrote, with no field, reads as not named.
test("a resume keeps the stored limit", async () => {
  const named = await run({ contextLimitTokens: 150_000 });

  expect(named.manifest.settings.contextLimitTokens).toBe(150_000);
  expect(valueAfter(named.calls[0].args, FLAG)).toBe("150000");
  expect(storedBatchSettings(named.manifest).contextLimitTokens).toBe(150_000);
  const legacy = { settings: { ...named.manifest.settings } };
  delete legacy.settings.contextLimitTokens;
  expect(storedBatchSettings(legacy).contextLimitTokens).toBeNull();

  const child = childDouble();
  await resumeBatch({
    runsRoot: named.runsRoot,
    id: named.prepared.id,
    gh: fakeGh(),
    deps: { ...deps(child), installSignal: false },
  });
  for (const call of child.calls) expect(valueAfter(call.args, FLAG)).toBe("150000");

  const unnamed = await run({ contextLimitTokens: null });
  expect(unnamed.manifest.settings).not.toHaveProperty("contextLimitTokens");
  expect(unnamed.calls[0].args).not.toContain(FLAG);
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
