import { dirname, join, sep } from "node:path";
import { rmSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { describe, expect, test, vi } from "vite-plus/test";
import { createControlRequest, createSupervisorLease } from "../../src/batch/controls.mjs";
import { answerDecision, createDecision, newDecisionId } from "../../src/batch/decisions.mjs";
import {
  acquireClaim,
  batchPaths,
  readLoop,
  readManifest,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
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
import { deadPid } from "../process-helpers.mjs";

// A test runs one step at a lock. `held` runs under a held lock before its guarded work, and
// `after` runs under it after that work. `trying` and `tried` run around one attempt to take a
// lock, and `release` replaces the release of a taken one. `atFile` runs one step after a file
// write, or before a read, a rename, or a removal. `renamingSync` runs before a synchronous rename.
const { atLock, atFile } = vi.hoisted(() => ({ atLock: {}, atFile: {} }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    renameSync: (from, to) => {
      atFile.renaming?.(String(to));
      atFile.renamingSync?.(String(to));
      return actual.renameSync(from, to);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readFile: async (file, ...rest) => {
      await atFile.reading?.(String(file));
      return actual.readFile(file, ...rest);
    },
    writeFile: async (file, ...rest) => {
      await actual.writeFile(file, ...rest);
      atFile.wrote?.(String(file));
    },
    rename: async (from, to) => {
      atFile.renaming?.(String(to));
      return actual.rename(from, to);
    },
    rm: async (file, options) => {
      atFile.removing?.(String(file));
      return actual.rm(file, options);
    },
  };
});

vi.mock("../../src/lib/state-lock.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    withStateLock: (file, fn, options) =>
      actual.withStateLock(
        file,
        async () => {
          if (file === atLock.file) atLock.held?.();
          const result = await fn();
          if (file === atLock.file) atLock.after?.();
          return result;
        },
        options,
      ),
    tryStateLock: async (file, options) => {
      if (file === atLock.file) atLock.trying?.();
      const release = await actual.tryStateLock(file, options);
      if (file !== atLock.file) return release;
      atLock.tried?.();
      if (release === null || atLock.release === undefined) return release;
      return Object.assign(atLock.release, { nonce: release.nonce });
    },
  };
});

// No `origin` repository, so the push permission check reads nothing and starts no process.
const noOrigin = async () => ({ exitCode: 1, stdout: "", stderr: "" });

const resetHooks = () => {
  for (const hooks of [atLock, atFile]) for (const name in hooks) delete hooks[name];
};

async function command(
  batch,
  { child = childDouble({ summary: SUMMARY }), lines = [], ...deps } = {},
) {
  const errors = vi.spyOn(console, "error").mockImplementation((line) => lines.push(String(line)));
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
    resetHooks();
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
    await waitForLaunch(child, issues.length - 1);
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

// Loop records of resume paths that can end before the resume owns the batch.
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

const isClaim = (file) => file.split(sep).includes("claims");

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

const isManifest = (batch, file) => file.endsWith(join(batch.id, "batch.json"));
const isManifestTemp = (batch, file) =>
  isManifest(batch, file.replace(/\.\d+\.\d+\.tmp$/, "")) && file.endsWith(".tmp");

const busy = () => Object.assign(new Error("EPERM: held file"), { code: "EPERM" });

// Three status writes of a resume: the kind, the path that reaches it, and the replaced status.
const statusWrites = [
  ["waiting", "no actionable loop", "completed"],
  ["running", "a loop to launch", "completed"],
  ["final", "no pending loop", "running"],
];

// A failed batch whose only work is the retry of one setup.
async function setupRetryBatch(issues = [1]) {
  const batch = await stoppedBatch(issues);
  await updateManifest(batch.runsRoot, batch.id, (value) => ({ ...value, status: "failed" }));
  await updateLoop(batch.runsRoot, batch.id, 1, (loop) => ({
    ...loop,
    status: "failed",
    reason: "setup-failed",
    attempts: 0,
    setupDone: false,
  }));
  // A failed setup keeps no claim.
  await rm(batch.paths.claim(batch.prepared.repoKey, 1), { force: true });
  batch.prepared = { ...batch.prepared, setupCmd: "install the deps" };
  return batch;
}

const setupOk = async () => ({ exitCode: 0, isCanceled: false });

// A setup retry of a loop that already retried once, so its success resets the batch status.
async function laterSetupRetry() {
  const batch = await setupRetryBatch();
  await updateManifest(batch.runsRoot, batch.id, (value) => ({ ...value, setupRetryIssues: [1] }));
  return batch;
}

const merged = {
  verifyWorkTree: async () => null,
  reconcileLoop: async () => ({ status: "succeeded", pr: 9 }),
};

// A setup retry that another batch blocks with its claim.
async function blockedSetupRetry() {
  const batch = await setupRetryBatch();
  await acquireClaim(batch.runsRoot, batch.prepared.repoKey, 1, {
    batchId: "another",
    pid: process.pid,
  });
  return batch;
}

// A setup retry beside a second loop that waits for the owner.
async function setupRetryBesideDecision(patch) {
  const batch = await setupRetryBatch([1, 2]);
  await updateLoop(batch.runsRoot, batch.id, 2, (loop) => ({
    ...loop,
    status: "needs-owner",
    startTime: null,
    ...patch,
  }));
  return batch;
}

// A pass with only setup retries, in which the retry is blocked. A waiting loop gets its answer
// during the push permission check, which follows the choice of the pass.
async function answeredBesideBlockedRetry() {
  const batch = await stoppedBatch([1, 2]);
  const { runsRoot, id, prepared } = batch;
  await updateLoop(runsRoot, id, 1, (loop) => ({
    ...loop,
    status: "failed",
    reason: "setup-failed",
    attempts: 0,
    setupDone: false,
  }));
  await rm(batch.paths.claim(prepared.repoKey, 1), { force: true });
  await acquireClaim(runsRoot, prepared.repoKey, 1, { batchId: "another", pid: process.pid });
  const reason = "unverified-steps";
  const decision = newDecisionId(id, 2, 1, reason);
  await createDecision({
    runsRoot,
    batchId: id,
    id: decision,
    issue: 2,
    attempt: 1,
    reason,
    evidence: reason,
  });
  await updateLoop(runsRoot, id, 2, (loop) => ({
    ...loop,
    status: "needs-owner",
    reason,
    attempts: 1,
    decision,
    pid: null,
    startTime: null,
  }));
  await updateManifest(runsRoot, id, (value) => ({ ...value, status: "waiting" }));
  const answer = { result: null };
  answer.gitRun = async () => {
    answer.result ??= await answerDecision({
      runsRoot,
      batchId: id,
      decisionId: decision,
      option: "resume",
    });
    return noOrigin();
  };
  return { batch, runsRoot, id, answer };
}

const leaseFiles = (batch) => readdir(batch.paths.supervisors(batch.id));

// The writes of a peer that completes the setup retry of loop 1.
async function peerCompletesRetry(batch) {
  await updateLoop(batch.runsRoot, batch.id, 1, (loop) => ({
    ...loop,
    status: "succeeded",
    reason: null,
    pr: 9,
  }));
  await updateManifest(batch.runsRoot, batch.id, (value) => ({
    ...value,
    status: "completed",
    completionEpoch: 1,
    completionNotified: true,
  }));
}

// The retry mark of a peer, which advances no completion epoch.
const peerMarksRetry = (batch) =>
  updateManifest(batch.runsRoot, batch.id, (value) => ({ ...value, status: "running" }));

const batchRecords = async (batch) => [
  await readManifest(batch.runsRoot, batch.id),
  await readLoop(batch.runsRoot, batch.id, 1),
];

describe("an interrupt of a batch resume", () => {
  // Usefulness: acceptance — a resume that does not own the batch changes no stored status. Not
  // redundant: it covers the paths of `resumePaths`, with the abort before the lease.
  test.for(["running", "completed"])(
    "a resume interrupted before it owns a %s batch changes no status or loop record",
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
        // A resume that only finalizes still releases the claim of the ended loop.
        const expected =
          path === "no pending loop"
            ? Object.fromEntries(Object.entries(before).filter(([file]) => !isClaim(file)))
            : before;
        expect.soft(await storedState(batch.runsRoot), path).toEqual(expected);
      }
    },
  );

  // Usefulness: a resume stopped before the lease runs no claim release. Not redundant: one failed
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

  // Usefulness: the cancel summary of a resume claims no missing trial merge result, because a
  // peer can record one. Not redundant: the peer records it after the resume reads the manifest.
  test("a cancel summary makes no claim against a later trial merge result of a peer", async () => {
    const batch = await storedBatch("a loop to launch", "completed");
    batch.prepared = { ...batch.prepared, trialMerge: true };
    const manifest = batch.paths.manifest(batch.id);
    const controller = new AbortController();
    let peer;
    const outcome = await command(batch, {
      signal: controller.signal,
      beforeResumeLease: async () => {
        await updateManifest(batch.runsRoot, batch.id, (value) => ({
          ...value,
          trialMergeGroups: [{ issues: [1] }],
        }));
        peer = await readFile(manifest, "utf8");
        controller.abort();
      },
    });
    expectInterrupted(outcome);
    expect(await readFile(manifest, "utf8")).toBe(peer);
    expect(outcome.summary).not.toHaveProperty("trialMergeNotRun");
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
  test.for(statusWrites)("an interrupt at the store lock stops the %s write", async (row) => {
    const [, path, status] = row;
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

  // Usefulness: acceptance — an interrupt recorded before the rename call stops the write. Not
  // redundant: the store lock test aborts before the temporary file exists.
  test.for(statusWrites)(
    "an interrupt after the temporary file exists stops the %s write",
    async ([, path, status]) => {
      const batch = await storedBatch(path, status);
      const manifest = batch.paths.manifest(batch.id);
      const before = await readFile(manifest, "utf8");
      const controller = new AbortController();
      atFile.wrote = (file) => {
        if (isManifestTemp(batch, file)) controller.abort();
      };
      const sent = [];
      const outcome = await command(batch, {
        signal: controller.signal,
        notifier: async (notification) => sent.push(notification),
      });
      expect(controller.signal.aborted).toBe(true);
      expectInterrupted(outcome);
      expect(await readFile(manifest, "utf8")).toBe(before);
      // A refused final write completes no batch, so it announces none.
      expect(sent).toEqual([]);
      const files = Object.keys(await storedState(batch.runsRoot));
      expect(files.filter((file) => file.endsWith(".tmp"))).toEqual([]);
    },
  );

  // Usefulness: each rename retry takes the decision again. Not redundant: only here the interrupt
  // comes between two rename calls of one write.
  test("an interrupt after a refused rename stops the retry of the running write", async () => {
    const batch = await storedBatch("a loop to launch", "completed");
    const before = await storedState(batch.runsRoot);
    const controller = new AbortController();
    atFile.renaming = (to) => {
      if (!isManifest(batch, to) || controller.signal.aborted) return;
      controller.abort();
      throw busy();
    };
    const outcome = await command(batch, { signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect(await storedState(batch.runsRoot)).toEqual(before);
  });

  // Usefulness: an interrupt inside the rename call counts as after the write, and the summary holds
  // the stored status. Not redundant: only here the interrupt comes inside that call.
  test.for([
    ["waiting", "no actionable loop", "completed", "waiting"],
    ["running", "a loop to launch", "completed", "interrupted"],
    ["final", "no pending loop", "running", "failed"],
  ])(
    "an interrupt in the rename of the %s write reports the stored status",
    async ([, path, status, stored]) => {
      const batch = await storedBatch(path, status);
      const controller = new AbortController();
      atFile.renaming = (to) => {
        if (isManifest(batch, to)) controller.abort();
      };
      const outcome = await command(batch, { signal: controller.signal });
      expect(controller.signal.aborted).toBe(true);
      expect(outcome.exitCode).toBe(130);
      expect(outcome.summary.status).toBe(stored);
      expect((await readManifest(batch.runsRoot, batch.id)).status).toBe(stored);
    },
  );

  // Usefulness: a later error after a landed status write keeps exit 130 and the stored status.
  // Not redundant: each row fails at another step after the write.
  test.for([
    ["completion mark", "no pending loop", "running", "failed"],
    ["release after the final write", "no pending loop", "running", "failed"],
    ["release after the waiting write", "no actionable loop", "completed", "waiting"],
  ])("a failed %s of an interrupted resume keeps the stored status", async (row) => {
    const [step, path, status, stored] = row;
    const batch = await storedBatch(path, status);
    const controller = new AbortController();
    const fail = () => {
      controller.abort();
      throw busy();
    };
    atLock.file = batch.paths.lock(batch.id);
    if (step !== "completion mark") atLock.after = fail;
    const outcome = await command(batch, {
      signal: controller.signal,
      notifier: async () => {
        atLock.held = fail;
      },
    });
    expect(controller.signal.aborted).toBe(true);
    expect(outcome.exitCode).toBe(130);
    expect(outcome.summary.status).toBe(stored);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe(stored);
  });

  // Usefulness: a lease that the gate could not hand over is still removed. Not redundant: only
  // here the control gate release fails.
  test("a failed control lock release leaves no lease and exits 130", async () => {
    const batch = await storedBatch("a loop to launch", "running");
    const controller = new AbortController();
    const lines = [];
    atLock.file = batch.paths.controlsGate(batch.id);
    atLock.release = async () => {
      controller.abort();
      throw busy();
    };
    const outcome = await command(batch, { signal: controller.signal, lines });
    expectInterrupted(outcome);
    expect(await leaseFiles(batch)).toEqual([]);
    expect(lines.join("\n")).toContain("EPERM: held file");
  });

  // Usefulness: a failed lease removal does not replace the cancel result. Not redundant: the
  // other release failures throw before the lease removal.
  test("a failed lease removal of an interrupted resume exits 130", async () => {
    const batch = await storedBatch("a loop to launch", "completed");
    const controller = new AbortController();
    const lines = [];
    atLock.file = batch.paths.lock(batch.id);
    atLock.held = () => controller.abort();
    atFile.removing = (file) => {
      if (file.startsWith(batch.paths.supervisors(batch.id))) throw busy();
    };
    const outcome = await command(batch, { signal: controller.signal, lines });
    expectInterrupted(outcome);
    expect(lines.join("\n")).toContain("supervisor lease removal failed: EPERM: held file");
  });

  // Usefulness: a failed lease removal stays an error without an interrupt. Not redundant: it
  // bounds the warning to an interrupted resume.
  test("a resume with no interrupt still fails on a failed lease removal", async () => {
    const batch = await storedBatch("a loop to launch", "running");
    atFile.removing = (file) => {
      if (file.startsWith(batch.paths.supervisors(batch.id))) throw busy();
    };
    await expect(command(batch)).rejects.toMatchObject({ code: "EPERM" });
  });

  // Usefulness: acceptance — a recorded interrupt starts no lease and no loop lock. Not redundant:
  // a state comparison cannot see a lease or a lock that the resume removes again.
  test.for(["a loop to launch", "no actionable loop"])(
    "an interrupted resume with %s takes no lease and no loop lock",
    async (path) => {
      const batch = await storedBatch(path, "completed");
      const controller = new AbortController();
      const taken = [];
      atLock.file = join(batch.paths.batchDir(batch.id), "loops", "issue-1.resume.lock");
      atLock.trying = () => taken.push("loop lock");
      atFile.wrote = (file) => {
        if (file.startsWith(batch.paths.supervisors(batch.id))) taken.push("lease");
      };
      const outcome = await command(batch, {
        signal: controller.signal,
        beforeResumeLease: () => controller.abort(),
      });
      expectInterrupted(outcome);
      expect(taken).toEqual([]);
    },
  );

  // Usefulness: an interrupt inside a setup retry pass starts no issue claim. Not redundant: the
  // pass holds its lease and a loop lock there, and still owns no batch.
  test("a setup retry interrupted at its loop lock takes no claim", async () => {
    const batch = await setupRetryBatch();
    const controller = new AbortController();
    const taken = [];
    atLock.file = join(batch.paths.batchDir(batch.id), "loops", "issue-1.resume.lock");
    atLock.tried = () => controller.abort();
    atFile.wrote = (file) => {
      if (file.startsWith(dirname(batch.paths.claim(batch.prepared.repoKey, 1)))) taken.push(file);
    };
    const outcome = await command(batch, { signal: controller.signal, execBounded: setupOk });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect(taken).toEqual([]);
  });

  // Usefulness: a work tree created before the interrupt stays recorded. Not redundant: only here
  // a loop write completes a step that the interrupt cut.
  test("a setup retry interrupted in the work tree creation records the tree", async () => {
    const batch = await setupRetryBatch();
    await updateLoop(batch.runsRoot, batch.id, 1, (loop) => ({ ...loop, workTree: null }));
    const manifest = batch.paths.manifest(batch.id);
    const before = await readFile(manifest, "utf8");
    const controller = new AbortController();
    const outcome = await command(batch, {
      signal: controller.signal,
      createWorkTree: async (request) => {
        controller.abort();
        return fakeGitDeps.createWorkTree(request);
      },
    });
    expectInterrupted(outcome);
    expect((await readLoop(batch.runsRoot, batch.id, 1)).workTree).not.toBeNull();
    expect(await readFile(manifest, "utf8")).toBe(before);
  });

  // Usefulness: a write that changes no batch status is not a landed write. Not redundant: each row
  // ends through another return path or writes other fields.
  test.for([
    ["no pending loop", () => storedBatch("no pending loop", "failed")],
    ["a blocked setup retry", blockedSetupRetry],
    [
      "new report fields",
      async () => {
        const batch = await storedBatch("no pending loop", "failed");
        await updateManifest(batch.runsRoot, batch.id, (value) => ({
          ...value,
          completionCleared: true,
        }));
        return batch;
      },
    ],
  ])("an interrupt after a final write with %s reports interrupted", async ([, stored]) => {
    const batch = await stored();
    const controller = new AbortController();
    const outcome = await command(batch, {
      signal: controller.signal,
      notifier: async () => controller.abort(),
    });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    const manifest = await readManifest(batch.runsRoot, batch.id);
    expect(manifest.status).toBe("failed");
    // The interrupt comes before the rename of the completion mark, so no mark is written.
    expect(manifest.completionNotified).not.toBe(true);
  });

  // Usefulness: an interrupt before the running write of a setup retry stores nothing. Not
  // redundant: a setup retry writes `running` apart from the other launches.
  test("a setup retry interrupted before its running write stores no batch status", async () => {
    const batch = await setupRetryBatch();
    const manifest = batch.paths.manifest(batch.id);
    const before = await readFile(manifest, "utf8");
    const controller = new AbortController();
    const child = childDouble({ summary: SUMMARY });
    let setups = 0;
    atFile.wrote = (file) => {
      if (isManifestTemp(batch, file)) controller.abort();
    };
    const execBounded = async () => {
      setups += 1;
      return setupOk();
    };
    const outcome = await command(batch, { child, signal: controller.signal, execBounded });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect(await readFile(manifest, "utf8")).toBe(before);
    expect([setups, child.calls.length]).toEqual([0, 0]);
    // The loop stays a setup retry, so the next resume runs it.
    await command(batch, { child, execBounded });
    expect([setups, child.calls.length]).toEqual([1, 1]);
  });

  // Usefulness: a landed running write of a setup retry gives the resume the batch. Not
  // redundant: only here the retry takes ownership.
  test("a setup retry interrupted after its running write stores interrupted", async () => {
    const batch = await setupRetryBatch();
    const controller = new AbortController();
    atFile.renaming = (to) => {
      if (isManifest(batch, to)) controller.abort();
    };
    const outcome = await command(batch, { signal: controller.signal, execBounded: setupOk });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("interrupted");
  });

  // Usefulness: a child start from a stored `running` gives the resume the batch. Not redundant:
  // the retry mark is already stored, so no write gives ownership.
  test("a setup retry with a stored running mark owns the batch at its child start", async () => {
    const batch = await setupRetryBatch();
    await updateManifest(batch.runsRoot, batch.id, (value) => ({
      ...value,
      status: "running",
      pauseReason: null,
      setupRetryIssues: [1],
    }));
    const controller = new AbortController();
    const child = childDouble({ hold: true });
    const started = command(batch, { child, signal: controller.signal, execBounded: setupOk });
    try {
      await waitForLaunch(child);
    } finally {
      controller.abort();
    }
    expectInterrupted(await started);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("interrupted");
  });

  // Usefulness: a stored retry mark gives no ownership before the child start. Not redundant: it
  // is the interrupt before the start in the fixture of the test above.
  test("an interrupt during the setup of a stored retry mark keeps the running status", async () => {
    const batch = await laterSetupRetry();
    await updateManifest(batch.runsRoot, batch.id, (value) => ({ ...value, status: "running" }));
    const controller = new AbortController();
    const child = childDouble();
    const execBounded = async () => {
      controller.abort();
      return { exitCode: 0, isCanceled: false };
    };
    const outcome = await command(batch, { child, signal: controller.signal, execBounded });
    expect(controller.signal.aborted).toBe(true);
    expect(outcome.exitCode).toBe(130);
    expect(child.calls).toHaveLength(0);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("running");
  });

  // Usefulness: an interrupt in the last write of a setup retry pass that started no retry exits
  // 130. Not redundant: this pass ends through the scheduling loop, outside the early finalizers.
  test("a blocked setup retry interrupted in the final write rename exits 130", async () => {
    const batch = await blockedSetupRetry();
    await updateManifest(batch.runsRoot, batch.id, (value) => ({ ...value, status: "running" }));
    const controller = new AbortController();
    atFile.renaming = (to) => {
      if (isManifest(batch, to)) controller.abort();
    };
    const outcome = await command(batch, { signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expect(outcome.exitCode).toBe(130);
    expect(outcome.summary.status).toBe((await readManifest(batch.runsRoot, batch.id)).status);
  });

  // Usefulness: a launch that a decision answer adds to a pass with only setup retries gives the
  // resume the batch. Not redundant: the blocked retry writes no `running` status there.
  test("an answered loop that launches beside a blocked setup retry owns the batch", async () => {
    const { batch, runsRoot, id, answer } = await answeredBesideBlockedRetry();
    const controller = new AbortController();
    const child = childDouble({ hold: true });
    const started = command(batch, { child, signal: controller.signal, gitRun: answer.gitRun });
    try {
      await waitForLaunch(child);
    } finally {
      controller.abort();
    }
    expectInterrupted(await started);
    expect(answer.result.ok).toBe(true);
    expect((await readManifest(runsRoot, id)).status).toBe("interrupted");
  });

  // Usefulness: a recorded interrupt stops the resume before the launch of a loop. Not redundant:
  // only an unowned pass reaches a launch that takes the batch.
  test("an interrupt at the loop lock of an answered loop launches no child", async () => {
    const { batch, runsRoot, id, answer } = await answeredBesideBlockedRetry();
    const controller = new AbortController();
    const child = childDouble({ summary: SUMMARY });
    atLock.file = join(batch.paths.batchDir(id), "loops", "issue-2.resume.lock");
    atLock.tried = () => controller.abort();
    const started = [];
    atFile.wrote = (file) => {
      if (controller.signal.aborted && isManifestTemp(batch, file)) started.push(file);
    };
    const outcome = await command(batch, {
      child,
      signal: controller.signal,
      gitRun: answer.gitRun,
    });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect([child.calls.length, started]).toEqual([0, []]);
    expect((await readManifest(runsRoot, id)).status).toBe("waiting");
  });

  // Usefulness: acceptance — an interrupted resume whose store was removed exits 130. Not
  // redundant: the removed store tests of the CLI have no interrupt.
  test.for(Object.keys(resumePaths))(
    "an interrupted resume of a removed store with %s exits 130",
    async (path) => {
      const batch = await storedBatch(path, "running");
      const controller = new AbortController();
      const outcome = await command(batch, {
        signal: controller.signal,
        beforeResumeLease: async () => {
          await rm(batch.runsRoot, { recursive: true, force: true });
          controller.abort();
        },
      });
      expectInterrupted(outcome);
      await expect(readdir(batch.runsRoot)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  // Usefulness: acceptance — a refused retry reset stops the resume before the loop record and the
  // notification. Not redundant: only a later setup retry writes the batch status there.
  test.for([
    ["a merged pull request", "failed", null],
    ["a missing work tree", "queued", "the recorded work tree is missing"],
  ])(
    "an interrupt at the kept work tree check of %s stores nothing",
    async ([, status, refused]) => {
      const batch = await laterSetupRetry();
      await updateLoop(batch.runsRoot, batch.id, 1, (loop) => ({ ...loop, status }));
      const manifest = batch.paths.manifest(batch.id);
      const before = await readFile(manifest, "utf8");
      const loop = await readLoop(batch.runsRoot, batch.id, 1);
      const controller = new AbortController();
      const sent = [];
      const outcome = await command(batch, {
        ...merged,
        signal: controller.signal,
        execBounded: setupOk,
        notifier: async (notification) => sent.push(notification),
        verifyWorkTree: async () => {
          controller.abort();
          return refused;
        },
      });
      expect(controller.signal.aborted).toBe(true);
      expectInterrupted(outcome);
      expect(await readFile(manifest, "utf8")).toBe(before);
      expect(await readLoop(batch.runsRoot, batch.id, 1)).toEqual(loop);
      expect(sent).toEqual([]);
    },
  );

  // Usefulness: a landed reset of a later setup retry gives the resume the batch. Not redundant:
  // only that write sets `running` without the other running writes.
  test("a setup retry interrupted in the reset rename stores interrupted", async () => {
    const batch = await laterSetupRetry();
    const controller = new AbortController();
    atFile.renaming = (to) => {
      if (isManifest(batch, to)) controller.abort();
    };
    const outcome = await command(batch, {
      ...merged,
      signal: controller.signal,
      execBounded: setupOk,
    });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("interrupted");
  });

  // Usefulness: acceptance — an interrupt before the rename of the completion mark stops it. Not
  // redundant: only this write follows a landed status write.
  test("an interrupt at the temporary file of the completion mark writes no mark", async () => {
    const batch = await storedBatch("no pending loop", "running");
    const controller = new AbortController();
    const outcome = await command(batch, {
      signal: controller.signal,
      notifier: async () => {
        atFile.wrote = (file) => {
          if (isManifestTemp(batch, file)) controller.abort();
        };
      },
    });
    expect(controller.signal.aborted).toBe(true);
    expect(outcome.exitCode).toBe(130);
    expect(outcome.summary.status).toBe("failed");
    const manifest = await readManifest(batch.runsRoot, batch.id);
    expect(manifest.status).toBe("failed");
    expect(manifest.completionNotified).not.toBe(true);
    const files = Object.keys(await storedState(batch.runsRoot));
    expect(files.filter((file) => file.endsWith(".tmp"))).toEqual([]);
  });

  // Usefulness: a refused item write of a task request stops the resume and keeps the request. Not
  // redundant: only this manifest write runs inside the handler of control requests.
  test("an interrupt at the item write of a task request keeps the request", async () => {
    const batch = await setupRetryBesideDecision({ decision: "unanswered", pid: null });
    const at = new Date().toISOString();
    const { created } = await createControlRequest({
      paths: batch.paths,
      batchId: batch.id,
      record: {
        kind: "set-task",
        batchId: batch.id,
        item: 2,
        createdAt: at,
        task: "the replaced task",
        source: { kind: "inline", name: null, at },
      },
    });
    expect(created).toBe(true);
    const manifest = batch.paths.manifest(batch.id);
    const before = await readFile(manifest, "utf8");
    const controller = new AbortController();
    const lines = [];
    atFile.wrote = (file) => {
      if (isManifestTemp(batch, file)) controller.abort();
    };
    const outcome = await command(batch, { signal: controller.signal, lines });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect(await readFile(manifest, "utf8")).toBe(before);
    expect(await readFile(batch.paths.control(batch.id, 2), "utf8")).toContain("the replaced task");
    expect(lines.join("\n")).not.toContain("The request stays pending");
  });

  // Usefulness: a recorded interrupt starts no running write. Not redundant: the writer refuses
  // that write only after its temporary file exists.
  test("an interrupt at the lease write starts no batch status write", async () => {
    const batch = await storedBatch("a loop to launch", "completed");
    const controller = new AbortController();
    const started = [];
    atFile.wrote = (file) => {
      if (file.startsWith(batch.paths.supervisors(batch.id))) controller.abort();
      if (isManifestTemp(batch, file)) started.push(file);
    };
    const outcome = await command(batch, { signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect(started).toEqual([]);
  });

  // Usefulness: an interrupted resume takes no ownership of a batch that another process marked
  // running. Not redundant: only here the running step writes nothing.
  test("an interrupt at a running step with no write keeps the status of a peer", async () => {
    const batch = await storedBatch("a loop to launch", "completed");
    const controller = new AbortController();
    const outcome = await command(batch, {
      signal: controller.signal,
      beforeResumeLease: async () => {
        await updateManifest(batch.runsRoot, batch.id, (value) => ({
          ...value,
          status: "running",
          pauseReason: null,
        }));
        atLock.file = batch.paths.lock(batch.id);
        atLock.held = () => controller.abort();
      },
    });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("running");
  });

  // Usefulness: acceptance — an interrupt under one loop lock starts no other loop lock. Not
  // redundant: only the refresh of pending decisions takes more than one.
  test("an interrupt at the loop lock of a pending decision takes no other loop lock", async () => {
    const batch = await setupRetryBatch([1, 2, 3]);
    for (const issue of [2, 3]) {
      await updateLoop(batch.runsRoot, batch.id, issue, (loop) => ({
        ...loop,
        status: "needs-owner",
        decision: "unanswered",
        pid: null,
        startTime: null,
      }));
    }
    const lockOf = (issue) =>
      join(batch.paths.batchDir(batch.id), "loops", `issue-${issue}.resume.lock`);
    const controller = new AbortController();
    const taken = [];
    atLock.file = lockOf(2);
    atLock.tried = () => {
      controller.abort();
      delete atLock.tried;
      atLock.file = lockOf(3);
      atLock.trying = () => taken.push(3);
    };
    const outcome = await command(batch, { signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect(taken).toEqual([]);
  });

  // Usefulness: the interrupt wins over the unknown-batch error of the lease. Not redundant: the
  // store goes away after the push permission check.
  test("an interrupt that finds the store removed at the lease exits 130", async () => {
    const batch = await storedBatch("a loop to launch", "running");
    const controller = new AbortController();
    atLock.file = batch.paths.controlsGate(batch.id);
    atLock.trying = () => {
      controller.abort();
      rmSync(batch.runsRoot, { recursive: true, force: true });
    };
    const outcome = await command(batch, { signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    await expect(readdir(batch.runsRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Usefulness: an interrupt during the residual lock check of a finalizer with no lease stores
  // nothing. Not redundant: the recovery test of that check owns the batch.
  test("an interrupt during the residual lock check of a finalizer stores nothing", async () => {
    const batch = await storedBatch("no pending loop", "running");
    await updateLoop(batch.runsRoot, batch.id, 1, (loop) => ({
      ...loop,
      status: "succeeded",
      cleanup: {},
    }));
    await writeFile(
      join(batch.paths.batchDir(batch.id), "loops", "issue-1.resume.lock"),
      JSON.stringify({ pid: await deadPid(), nonce: "stale", startTime: null }),
    );
    const before = await readFile(batch.paths.manifest(batch.id), "utf8");
    const controller = new AbortController();
    const taken = [];
    const outcome = await command(batch, {
      signal: controller.signal,
      beforeResidualLockReap: () => controller.abort(),
      acquireResidualLock: async (file) => {
        taken.push(file);
        return null;
      },
    });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect(await readFile(batch.paths.manifest(batch.id), "utf8")).toBe(before);
    expect(taken).toEqual([]);
  });

  // Usefulness: a failed release in the residual lock check keeps its cause in the log. Not
  // redundant: that check returns the failure as a reason, which an interrupt drops.
  test("an interrupt keeps the cause of a failed residual lock release", async () => {
    const batch = await storedBatch("no pending loop", "running");
    await updateLoop(batch.runsRoot, batch.id, 1, (loop) => ({
      ...loop,
      status: "succeeded",
      cleanup: {},
    }));
    await writeFile(
      join(batch.paths.batchDir(batch.id), "loops", "issue-1.resume.lock"),
      JSON.stringify({ pid: await deadPid(), nonce: "stale", startTime: null }),
    );
    const controller = new AbortController();
    const lines = [];
    const outcome = await command(batch, {
      signal: controller.signal,
      lines,
      releaseOwnedLock: async () => {
        controller.abort();
        throw Object.assign(new Error("EIO: stuck lock"), { code: "EIO" });
      },
    });
    expectInterrupted(outcome);
    expect(lines.join("\n")).toContain("EIO: stuck lock");
  });

  // Usefulness: acceptance — a stored `running` value and a held loop lock give no ownership. Not
  // redundant: only here another supervisor holds both the lock and a live lease.
  test("an interrupt at a held loop lock keeps the running status of a peer", async () => {
    const batch = await storedBatch("a loop to launch", "running");
    const lockFile = join(batch.paths.batchDir(batch.id), "loops", "issue-1.resume.lock");
    const release = await tryStateLock(lockFile, { label: "Batch loop", noun: "batch loop" });
    const lease = await createSupervisorLease({ paths: batch.paths, batchId: batch.id });
    const peerFiles = () =>
      Promise.all(
        [batch.paths.manifest(batch.id), lockFile, lease].map((file) => readFile(file, "utf8")),
      );
    const before = await peerFiles();
    const controller = new AbortController();
    atLock.file = lockFile;
    atLock.trying = () => controller.abort();
    try {
      const outcome = await command(batch, { signal: controller.signal });
      expect(controller.signal.aborted).toBe(true);
      expect(outcome.exitCode).toBe(130);
      expect(await peerFiles()).toEqual(before);
    } finally {
      await release();
    }
  });

  // Usefulness: a loop that is not a setup retry gives no ownership before its child starts. Not
  // redundant: only here such a loop ends with no child beside a blocked setup retry.
  test("an interrupt at the merge check of an answered loop keeps the waiting status", async () => {
    const { batch, runsRoot, id, answer } = await answeredBesideBlockedRetry();
    const controller = new AbortController();
    const child = childDouble({ summary: SUMMARY });
    const outcome = await command(batch, {
      child,
      signal: controller.signal,
      gitRun: answer.gitRun,
      ...merged,
      reconcileLoop: async () => {
        controller.abort();
        return merged.reconcileLoop();
      },
    });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect(child.calls.length).toBe(0);
    expect((await readManifest(runsRoot, id)).status).toBe("waiting");
  });

  // Usefulness: a landed setup retry mark gives the resume the batch. Not redundant: only here the
  // mark lands on a stored `running`, so it changes no status.
  test("a setup retry mark that lands on a stored running status owns the batch", async () => {
    const batch = await setupRetryBatch();
    await updateManifest(batch.runsRoot, batch.id, (value) => ({ ...value, status: "running" }));
    const controller = new AbortController();
    atFile.renaming = (to) => {
      if (isManifest(batch, to)) controller.abort();
    };
    const outcome = await command(batch, { signal: controller.signal, execBounded: setupOk });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("interrupted");
  });

  // Usefulness: a takeover of a live child gives the resume the batch. Not redundant: only here the
  // resume starts no child and writes no status.
  test("an interrupt after the takeover of a live child stores interrupted", async () => {
    const batch = await storedBatch("a loop to launch", "running");
    await updateLoop(batch.runsRoot, batch.id, 1, (loop) => ({
      ...loop,
      status: "running",
      pid: process.pid,
      startTime: "stamp",
    }));
    const controller = new AbortController();
    let lockTaken = false;
    atLock.file = join(batch.paths.batchDir(batch.id), "loops", "issue-1.resume.lock");
    atLock.tried = () => {
      lockTaken = true;
    };
    const outcome = await command(batch, {
      signal: controller.signal,
      // The abort runs in a later macrotask, after the wait for the child began.
      processStartTime: async () => {
        if (lockTaken) setImmediate(() => controller.abort());
        return "stamp";
      },
    });
    expectInterrupted(outcome);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("interrupted");
  });

  // Usefulness: a child start that throws gives no ownership. Not redundant: only here
  // the start throws.
  test("an interrupt at a child start that fails keeps the running status", async () => {
    const batch = await storedBatch("a loop to launch", "running");
    const controller = new AbortController();
    const child = {
      spawn: async () => {
        controller.abort();
        throw new Error("spawn failed");
      },
    };
    const outcome = await command(batch, { child, signal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expectInterrupted(outcome);
    expect((await readManifest(batch.runsRoot, batch.id)).status).toBe("running");
  });

  // Usefulness: an uninterrupted resume keeps the write timing of an owner of the batch. Not
  // redundant: no other test reads the form of the rename.
  test("an uninterrupted resume renames the manifest off the event loop", async () => {
    const batch = await storedBatch("a loop to launch", "completed");
    const renames = [];
    const blocking = [];
    atFile.renaming = (to) => {
      if (isManifest(batch, to)) renames.push(to);
    };
    atFile.renamingSync = (to) => {
      if (isManifest(batch, to)) blocking.push(to);
    };
    const outcome = await command(batch);
    expect(outcome.exitCode).toBe(0);
    expect(renames.length).toBeGreaterThan(0);
    expect(blocking).toEqual([]);
  });

  // Usefulness: an interrupted resume that landed its final status reports that status, and not the
  // later status of a peer. Not redundant: only here a peer writes after the landed status.
  test.for([
    ["completes the retry at the notification", peerCompletesRetry, "notification", "notification"],
    ["completes the retry at the root check", peerCompletesRetry, "rootCheck", "rootCheck"],
    ["marks a retry before the completion mark", peerMarksRetry, "notification", "rootCheck"],
  ])("an interrupted resume keeps its landed status when a peer %s", async (row) => {
    const [, peer, peerAt, stopAt] = row;
    const batch = await blockedSetupRetry();
    await updateManifest(batch.runsRoot, batch.id, (value) => ({
      ...value,
      status: "running",
      setupRetryIssues: [1],
    }));
    const controller = new AbortController();
    let landedByPeer = null;
    let atInterrupt = null;
    const reach = async (step) => {
      if (step === peerAt) {
        await peer(batch);
        landedByPeer = (await readManifest(batch.runsRoot, batch.id)).status;
      }
      if (step !== stopAt) return;
      atInterrupt = await batchRecords(batch);
      controller.abort();
    };
    const outcome = await command(batch, {
      signal: controller.signal,
      notifier: async () => {
        await reach("notification");
        // The first manifest read after the completion mark is the check before the root cleanup.
        atFile.renaming = (to) => {
          if (!isManifest(batch, to)) return;
          delete atFile.renaming;
          atFile.reading = async (file) => {
            if (!isManifest(batch, file)) return;
            delete atFile.reading;
            await reach("rootCheck");
          };
        };
      },
    });
    expect(controller.signal.aborted).toBe(true);
    expect(outcome.exitCode).toBe(130);
    expect(outcome.summary.status).toBe("failed");
    expect(outcome.summary.loops.map((loop) => loop.status)).toEqual(["failed"]);
    expect(atInterrupt[0].status).toBe(landedByPeer);
    expect(await batchRecords(batch)).toEqual(atInterrupt);
  });
});
