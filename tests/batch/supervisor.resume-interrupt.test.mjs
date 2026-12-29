import { join } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { describe, expect, test, vi } from "vite-plus/test";
import { batchPaths, readManifest, updateLoop, updateManifest } from "../../src/batch/store.mjs";
import { tryStateLock } from "../../src/lib/state-lock.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import {
  childDouble,
  fakeGh,
  fakeGitDeps,
  noNotify,
  SUMMARY,
  waitForLaunch,
  waitPrepared,
} from "./supervisor-helpers.mjs";

// A test runs one step at a lock: after a held lock is taken and before its guarded work, or
// after one attempt to take a lock.
const atLock = vi.hoisted(() => ({ file: null, held: null, tried: null }));

vi.mock("../../src/lib/state-lock.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    withStateLock: (file, fn, options) =>
      actual.withStateLock(
        file,
        async () => {
          if (file === atLock.file) atLock.held?.();
          return fn();
        },
        options,
      ),
    tryStateLock: async (file, options) => {
      const release = await actual.tryStateLock(file, options);
      if (file === atLock.file) atLock.tried?.();
      return release;
    },
  };
});

// No `origin` repository, so the push permission check reads nothing and starts no process.
const noOrigin = async () => ({ exitCode: 1, stdout: "", stderr: "" });

async function command(batch, { child = childDouble({ summary: SUMMARY }), ...deps } = {}) {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    return await runBatch({
      prepared: batch.prepared,
      runsRoot: batch.runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        gitRun: noOrigin,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        ...deps,
      },
    });
  } finally {
    errors.mockRestore();
    Object.assign(atLock, { file: null, held: null, tried: null });
  }
}

// A stored batch that an interrupt stopped while the child of its first loop ran.
async function stoppedBatch(issues = [1]) {
  const prepared = await waitPrepared(issues);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  const started = command({ prepared, runsRoot }, { child, signal: controller.signal });
  try {
    await waitForLaunch(child);
  } finally {
    controller.abort();
  }
  await started;
  return {
    runsRoot,
    paths: batchPaths(runsRoot),
    id: prepared.id,
    prepared: { ...prepared, resume: true },
  };
}

// The loop record of each resume path that can end before the resume owns the batch.
const resumePaths = {
  "no pending loop": (loop) => ({ ...loop, status: "failed" }),
  "no actionable loop": (loop) => ({ ...loop, status: "needs-owner", decision: "unanswered" }),
  "a loop to launch": (loop) => loop,
};

async function storedBatch(path, status) {
  const batch = await stoppedBatch();
  await updateLoop(batch.runsRoot, batch.id, 1, resumePaths[path]);
  await updateManifest(batch.runsRoot, batch.id, (value) => ({ ...value, status }));
  return batch;
}

async function storedState(runsRoot) {
  const state = {};
  for (const entry of await readdir(runsRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    state[file] = await readFile(file, "utf8");
  }
  return state;
}

const holdControlLock = (batch) =>
  tryStateLock(batch.paths.controlsGate(batch.id), {
    label: "Batch control",
    noun: "batch control",
  });

const expectInterrupted = (outcome, step) => {
  expect(outcome.exitCode, step).toBe(130);
  expect(outcome.summary.status, step).toBe("interrupted");
};

describe("an interrupt of a batch resume", () => {
  // Usefulness: acceptance — a resume that does not own the batch changes no stored status. Not
  // redundant: it covers each early path, outside the push permission check.
  test.for(["running", "completed"])(
    "a resume interrupted before it owns a %s batch writes nothing",
    async (status) => {
      for (const path of Object.keys(resumePaths)) {
        const batch = await storedBatch(path, status);
        const before = await storedState(batch.runsRoot);
        const controller = new AbortController();
        const child = childDouble({ summary: SUMMARY });
        const outcome = await command(batch, {
          child,
          signal: controller.signal,
          beforeResumeLease: () => controller.abort(),
        });
        expectInterrupted(outcome, path);
        expect(child.calls, path).toHaveLength(0);
        expect.soft(await storedState(batch.runsRoot), path).toEqual(before);
      }
    },
  );

  // Usefulness: a resume that does not own the batch releases no claim. Not redundant: one failed
  // loop with a claim sits beside a loop to launch.
  test("a resume interrupted before its running write keeps a failed loop claim", async () => {
    const batch = await stoppedBatch([1, 2]);
    await updateLoop(batch.runsRoot, batch.id, 1, resumePaths["no pending loop"]);
    const before = await storedState(batch.runsRoot);
    const controller = new AbortController();
    const outcome = await command(batch, {
      signal: controller.signal,
      beforeResumeLease: () => controller.abort(),
    });
    expectInterrupted(outcome);
    expect(await storedState(batch.runsRoot)).toEqual(before);
  });

  // Usefulness: acceptance — the interrupt result wins over a held control lock. Not redundant:
  // only this path waits for that lock.
  test("an interrupted resume exits 130 while another holder has the control lock", async () => {
    const batch = await storedBatch("a loop to launch", "running");
    const release = await holdControlLock(batch);
    try {
      const before = await storedState(batch.runsRoot);
      const controller = new AbortController();
      const outcome = await command(batch, {
        signal: controller.signal,
        beforeResumeLease: () => controller.abort(),
      });
      expectInterrupted(outcome);
      expect(await storedState(batch.runsRoot)).toEqual(before);
    } finally {
      await release();
    }
  });

  // Usefulness: a held control lock stays an error without an interrupt. Not redundant: the other
  // held-lock tests of a batch command start a batch.
  test("a resume with no interrupt still fails on a held control lock", async () => {
    const batch = await storedBatch("a loop to launch", "running");
    const release = await holdControlLock(batch);
    let clock;
    try {
      // The clock passes the wait bound after the first attempt, so the test waits for nothing.
      atLock.file = batch.paths.controlsGate(batch.id);
      atLock.tried = () => {
        clock = vi.spyOn(performance, "now").mockReturnValue(Number.MAX_SAFE_INTEGER);
      };
      await expect(command(batch)).rejects.toMatchObject({
        lockBusy: true,
        message: "Batch control is locked by another live process.",
      });
    } finally {
      clock?.mockRestore();
      await release();
    }
  });

  // Usefulness: an interrupt between a check and its write still changes no status. Not redundant:
  // the signal aborts under the batch store lock.
  test.for([
    ["waiting", "no actionable loop", "completed"],
    ["running", "a loop to launch", "completed"],
    ["final", "no pending loop", "running"],
  ])("an interrupt at the store lock stops the %s write", async ([, path, status]) => {
    const batch = await storedBatch(path, status);
    const manifest = batch.paths.manifest(batch.id);
    const before = await readFile(manifest, "utf8");
    const controller = new AbortController();
    atLock.file = batch.paths.lock(batch.id);
    atLock.held = () => controller.abort();
    const outcome = await command(batch, { signal: controller.signal });
    expectInterrupted(outcome);
    expect(await readFile(manifest, "utf8")).toBe(before);
  });

  // Usefulness: an interrupt after the status write exits 130 and keeps that status. Not
  // redundant: the signal aborts in the completion notification.
  test("a resume interrupted after it stored the status exits 130", async () => {
    const batch = await storedBatch("no pending loop", "running");
    const controller = new AbortController();
    const outcome = await command(batch, {
      signal: controller.signal,
      notifier: async () => controller.abort(),
    });
    expect(controller.signal.aborted).toBe(true);
    expect(outcome.exitCode).toBe(130);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("failed");
  });
});
