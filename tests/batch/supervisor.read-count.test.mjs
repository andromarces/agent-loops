import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";

const probe = vi.hoisted(() => ({ reads: 0 }));
vi.mock("../../src/batch/store.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    readManifest: async (...args) => {
      probe.reads += 1;
      return real.readManifest(...args);
    },
  };
});

import { runBatch } from "../../src/batch/supervisor.mjs";
import {
  childDouble,
  cleanupRepo,
  fakeGh,
  fakeGitDeps,
  noNotify,
  waitPrepared,
} from "./supervisor-helpers.mjs";

// Usefulness: a no-retry start reads the manifest no more often than main does, so the root
// cleanup adds no standalone read. Not redundant: it pins the read count that main has.
test("a no-retry start adds no manifest read before root cleanup", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const before = probe.reads;
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    expect(summary.status).toBe("completed");
    expect(probe.reads - before).toBe(0);
  } finally {
    await cleanupRepo();
  }
});
