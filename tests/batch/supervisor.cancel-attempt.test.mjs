import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";

// The store write that records an attempt holds until the test cancels, so the window is exact.
const probe = vi.hoisted(() => ({ onAttempts: null }));
vi.mock("../../src/batch/store.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    updateLoop: async (runsRoot, batchId, issue, patch, options) => {
      if (probe.onAttempts) {
        const sample = typeof patch === "function" ? patch({}) : patch;
        if (sample?.attempts !== undefined && sample?.status === undefined)
          await probe.onAttempts();
      }
      return real.updateLoop(runsRoot, batchId, issue, patch, options);
    },
  };
});

import { runBatch } from "../../src/batch/supervisor.mjs";
import {
  batchRepo,
  childDouble,
  cleanupRepo,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
} from "./supervisor-helpers.mjs";

// Usefulness: #2101 — a cancel during the attempt write starts no child, as origin/main does.
test("a cancel during the attempt write starts no child", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const controller = new AbortController();
  let held = false;
  probe.onAttempts = async () => {
    if (held) return;
    held = true;
    controller.abort();
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await run;
    expect(child.calls).toHaveLength(0);
  } finally {
    probe.onAttempts = null;
    await cleanupRepo(repo);
  }
});
