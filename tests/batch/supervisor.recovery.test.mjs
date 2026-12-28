import { mkdir, mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { expect, test, vi } from "vite-plus/test";
import { git, pathIdentity } from "../../src/batch/git.mjs";
import {
  applyStopControl,
  applyTaskControl,
  createControlRequest,
  removeControlRequest,
} from "../../src/batch/controls.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import { canonicalPath } from "../../src/lib/canonical-path.mjs";
import {
  answerDecision,
  createDecision,
  newDecisionId,
  readDecision,
} from "../../src/batch/decisions.mjs";
import {
  acquireClaim,
  batchPaths,
  createBatchStore,
  readClaim,
  readLoop,
  readManifest,
  releaseOwnClaim,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
import { queuedLoop } from "../../src/batch/loop-records.mjs";
import { newBatchId, runBatch } from "../../src/batch/supervisor.mjs";
import { INTERRUPTED_TURN_RULE, taskIdentityDigest } from "../../src/batch/worker.mjs";
import { endSubprocessTree } from "../../src/lib/exec-tree.mjs";
import { pidAlive } from "../../src/lib/process-identity.mjs";
import { tryStateLock } from "../../src/lib/state-lock.mjs";
import { removePath } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";
import { pollUntil, within } from "../wait-helpers.mjs";
import {
  BODY,
  batchRepo,
  childDouble,
  cleanupRepo,
  deferred,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
  pushLoop,
  valueAfter,
  waitForLaunch,
  waitForRunningChild,
  waitForStatus,
  waitPrepared,
} from "./supervisor-helpers.mjs";
import { HARD_KILL_CHILD, hardKillFiles, hardKillGh, hardKillPids } from "./hard-kill-child.mjs";

const WORKER_SESSION = "0f0f0f0f-1111-4222-8333-444444444444";
const lockHook = vi.hoisted(() => ({ current: null }));
const storeLockHook = vi.hoisted(() => ({ current: null }));
const controlListHook = vi.hoisted(() => ({ current: null }));
const requestReadHook = vi.hoisted(() => ({ current: null }));
const ownerCheckHook = vi.hoisted(() => ({ current: null }));

// Lets one case act at a control pass read or at a request read.
vi.mock("../../src/batch/controls.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listControlRequests: async (options) => {
      await controlListHook.current?.();
      return actual.listControlRequests(options);
    },
    readControlRequest: async (options) => {
      await requestReadHook.current?.();
      return actual.readControlRequest(options);
    },
  };
});

// Lets one case act after the owner check of a claim read.
vi.mock("../../src/lib/process-identity.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ownerAlive: async (...args) => {
      const alive = await actual.ownerAlive(...args);
      await ownerCheckHook.current?.(...args);
      return alive;
    },
  };
});
const pollSpan = vi.hoisted(() => ({ inPoll: false }));

// Marks the async span of the wait poll, so a lock hook can tell the pending-decision lock check
// (inside waits.poll) from the scheduling acquisition (after the poll returns).
vi.mock("../../src/batch/wait-polling.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createWaitPolling: (options) => {
      const waits = actual.createWaitPolling(options);
      return {
        ...waits,
        poll: async (pollOptions) => {
          pollSpan.inPoll = true;
          try {
            return await waits.poll(pollOptions);
          } finally {
            pollSpan.inPoll = false;
          }
        },
      };
    },
  };
});

// Wraps the real state lock so one case can force an ordering around one acquisition. With no
// hook set every call is the original, so the other cases are unchanged.
vi.mock("../../src/lib/state-lock.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    tryStateLock: (file, options) => {
      const hook = lockHook.current;
      return hook === null
        ? actual.tryStateLock(file, options)
        : hook(file, options, actual.tryStateLock);
    },
    withStateLock: async (...args) => {
      await storeLockHook.current?.();
      return actual.withStateLock(...args);
    },
  };
});

// Usefulness: a resume spends only the remaining budget on the same transcript.
test("a resume with 3 of 10 steps spent passes --max-steps 7 and the same transcript", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 3, hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const first = child.calls[0];
    expect(first.maxSteps).toBe("10");

    const childResume = childDouble({ steps: 2 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childResume.spawn,
        installSignal: false,
      },
    });
    expect(childResume.calls).toHaveLength(1);
    expect(childResume.calls[0].transcript).toBe(first.transcript);
    expect(childResume.calls[0].maxSteps).toBe("7");
    expect(childResume.calls[0].args).toContain("--continue-from");
    expect(resumed.summary.loops[0].stepsUsed).toBe(5);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a resume with no pending work creates no child, claim, or checkpoint write.
test("a resume with no pending work writes nothing", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
    const manifestFile = batchPaths(runsRoot).manifest(prepared.id);
    const beforeLoop = await stat(checkpoint, { bigint: true });
    const beforeManifest = await stat(manifestFile, { bigint: true });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(1);
    expect(resumed.exitCode).toBe(0);
    expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(beforeLoop.mtimeNs);
    expect((await stat(manifestFile, { bigint: true })).mtimeNs).toBe(beforeManifest.mtimeNs);
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: an answered decision resumes the loop after the owner resolves the state.
test("an answered decision resumes the loop after the owner resolves the state", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "needs-owner",
      reason: "a resolved state",
      pid: null,
      startTime: null,
    }));

    const pendingChild = childDouble();
    const pending = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: pendingChild.spawn,
        installSignal: false,
      },
    });
    expect(pendingChild.calls).toHaveLength(0);
    expect(pending.exitCode).toBe(1);
    expect(pending.summary.status).toBe("waiting");
    const pendingLoop = await readLoop(runsRoot, prepared.id, 1);
    expect(pendingLoop.status).toBe("needs-owner");
    expect((await readDecision(runsRoot, prepared.id, pendingLoop.decision)).ok).toBe(true);

    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: pendingLoop.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);

    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
      },
    });
    expect(resumeChild.calls).toHaveLength(1);
    expect(resumed.summary.loops[0].status).toBe("succeeded");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: #2101 — a resumed declared PR compares the head when the rulesets read is refused.
test("a resumed loop with a declared pull request compares the head when the rulesets read is refused", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ pr: 7, hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;

    const resumeChild = childDouble({ pr: 7 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ rulesetsUnreadable: true }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
      },
    });
    expect(resumeChild.calls).toHaveLength(1);
    const args = resumeChild.calls[0].args;
    expect(args).toContain("--continue-from");
    expect(args).not.toContain("--pr");
    expect(args).not.toContain("--require-ci");
    expect(args[args.indexOf("--compare-head") + 1]).toBe("7");
    expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded", pr: 7 });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a recorded transcript exit 0 is a success and is never restarted.
test("a transcript that exited 0 is not restarted on recovery", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const transcript = child.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    await writeFile(transcript, JSON.stringify({ ...data, exitCode: 0 }));
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.summary.loops[0].status).toBe("succeeded");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: one resumed loop end reads its transcript once, so a late delete cannot hide a read.
test("a resumed loop end reads its transcript once", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 3, hold: true });
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await waitForLaunch(child);
    controller.abort();
    await run;
    const transcript = child.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    const text = JSON.stringify({ ...data, exitCode: 0 });
    let reads = 0;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        readTranscript: async () => {
          reads += 1;
          await removePath(transcript);
          return text;
        },
      },
    });
    expect(reads).toBe(1);
    expect(resumed.summary.loops[0].status).toBe("succeeded");
    expect(resumed.summary.loops[0].report.state).toBe("read");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a recorded transcript exit 2 is a failure and is never restarted.
test("a transcript that exited 2 is not retried on recovery", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 3, hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const transcript = child.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    await writeFile(transcript, JSON.stringify({ ...data, exitCode: 2 }));
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "failed", reason: "exit-2" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a proven transcript exit 4 stops needs-owner on recovery and reuses its decision.
test("a transcript that exited 4 stops needs-owner on recovery", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 3, hold: true, pr: 42 });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const transcript = child.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    await writeFile(transcript, JSON.stringify({ ...data, exitCode: 4 }));
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
      },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "pr-head-unresolved",
      pr: 42,
    });
    expect(resumed.summary.loops[0].workTree).toBe(join(prepared.workTreeRoot, "issue-1"));
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    expect((await stat(claim)).isFile()).toBe(true);
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
    const before = await stat(checkpoint, { bigint: true });
    const again = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
      },
    });
    const after = await readLoop(runsRoot, prepared.id, 1);
    expect(again.exitCode).toBe(1);
    expect(after.decision).toBe(loop.decision);
    expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a recovery refusal keeps the undeclared pull request that the transcript resolved.
test("a recovery refusal keeps the undeclared pull request", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 1, undeclared: 42, hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, prUndeclared: null }));

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        reconcileLoop: async () => ({
          status: "needs-owner",
          reason: "the reconciliation read failed",
          pr: null,
          requireCi: null,
        }),
      },
    });
    expect(resumed.summary.loops[0]).toMatchObject({ status: "needs-owner", prUndeclared: 42 });
    expect((await readLoop(runsRoot, prepared.id, 1)).prUndeclared).toBe(42);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a recovery failure keeps the undeclared pull request that the transcript resolved.
test("a recovery failure keeps the undeclared pull request", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 1, undeclared: 42, hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const transcript = child.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    await writeFile(transcript, JSON.stringify({ ...data, exitCode: 2 }));
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, prUndeclared: null }));

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "exit-2",
      prUndeclared: 42,
    });
    expect((await readLoop(runsRoot, prepared.id, 1)).prUndeclared).toBe(42);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: two simultaneous resumes launch one loop once.
test("two simultaneous resumes launch a loop once", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const resumeChild = childDouble({ hold: true });
    const a = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
      },
    });
    const b = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
      },
    });
    await waitForLaunch(resumeChild);
    resumeChild.pending[0]?.resolve({ exitCode: 0 });
    await Promise.all([a, b]);
    expect(resumeChild.calls).toHaveLength(1);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: the loop's resume lock, not its child record, excludes a live loop of another PID
// namespace, and a loop that the resume skips holds no slot. Not redundant: the other resume-lock
// cases use an owner of this host and give every loop its own slot.
test("a loop with a resume lock of another PID namespace is skipped and its sibling launches", async () => {
  const prepared = await waitPrepared([1, 2], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  const resumeController = new AbortController();
  const resumeChild = childDouble();
  const deps = { ...fakeGitDeps, notifier: noNotify, installSignal: false };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...deps, spawn: child.spawn, signal: controller.signal },
    });
    await waitForLaunch(child);
    controller.abort();
    await run;
    // A container owner: its pid is absent here, and the child record holds no stamp.
    const absent = await deadPid();
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "running",
      pid: absent,
      startTime: null,
    }));
    // A host reads any namespace-only stamp as alive here: namespace 1 is not its own, and a
    // platform with no PID namespace cannot compare one.
    const lockFile = join(runsRoot, "batches", prepared.id, "loops", "issue-1.resume.lock");
    await writeFile(
      lockFile,
      JSON.stringify({ pid: absent, startedAt: "old", startTime: "linux-pidns:1" }),
    );

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...deps, spawn: resumeChild.spawn, signal: resumeController.signal },
    });

    expect(resumeChild.calls.map((call) => call.cwd)).toEqual([
      join(prepared.workTreeRoot, "issue-2"),
    ]);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "running",
      pid: absent,
    });
    expect(resumed.summary.loops[0].status).toBe("running");
  } finally {
    controller.abort();
    resumeController.abort();
  }
});

// Usefulness: a live recorded PID with no start stamp is never restarted.
test("a live recorded process with no start stamp is not restarted", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "running",
      pid: process.pid,
      startTime: null,
    }));
    const resumeChild = childDouble();
    const resumeController = new AbortController();
    const resumed = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
        signal: resumeController.signal,
      },
    });
    await pollUntil(async () => {
      const loop = await readLoop(runsRoot, prepared.id, 1);
      return loop?.reason === "unverified-process-identity" ? loop : undefined;
    }, 10_000);
    resumeController.abort();
    const first = await resumed;
    expect(resumeChild.calls).toHaveLength(0);
    expect(first.summary.loops[0].status).toBe("needs-owner");
    expect((await readLoop(runsRoot, prepared.id, 1)).pid).toBe(process.pid);
    const secondChild = childDouble();
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { notifier: noNotify, spawn: secondChild.spawn, installSignal: false },
    });
    expect(secondChild.calls).toHaveLength(0);
    expect(second.summary.loops[0].status).toBe("needs-owner");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (#1935) — a recovery wait over a live owner probes the start time once
// per cache age window, and an owner that reports dead ends the wait and lets recovery resume.
// Not redundant: no other test observes the probe count of the recovery wait.
test("a recovery wait probes a live owner once per cache age window and resumes after it dies", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const stamp = "darwin-lstart:1000";
  const holder = { pid: 2_147_400_000, alive: true };
  // The test names a holder pid that is no real process, so the liveness probe answers for that
  // pid here and every other pid keeps the real check.
  const realKill = process.kill.bind(process);
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid !== holder.pid) return realKill(pid, signal);
    if (holder.alive) return true;
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  });
  const child = childDouble({ hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "running",
      pid: holder.pid,
      startTime: stamp,
    }));
    const probe = vi.fn(async () => stamp);
    const resumeChild = childDouble();
    const resumed = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
        processStartTime: probe,
      },
    });
    // The startup slot check, the fresh recovery check, and the first wait poll each probe once.
    // Further polls inside the cache age window must not.
    await pollUntil(() => (probe.mock.calls.length >= 2 ? true : undefined), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe.mock.calls.every(([pid]) => pid === holder.pid)).toBe(true);
    holder.alive = false;
    const launch = await waitForLaunch(resumeChild);
    expect(launch.args).toContain("--continue-from");
    expect(probe).toHaveBeenCalledTimes(3);
    const result = await resumed;
    expect(result.summary.loops[0].status).toBe("succeeded");
  } finally {
    kill.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: a PR declared by the earlier transcript is imported before recovery, so the resumed
// attempt passes --pr and --require-ci for it.
test("a transcript PR declaration reaches the resumed attempt", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await waitForLaunch(child);
    controller.abort();
    await run;
    // Process: the case resumes a declared pull request, so reconcileLoop fetches the pushed
    // branch and compares the remote head with the local head; a fake remote would not exercise it.
    await pushLoop(prepared);
    const workTree = join(prepared.workTreeRoot, "issue-1");
    const head = (await git(["rev-parse", "HEAD"], workTree)).stdout;
    const transcript = child.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    await writeFile(
      transcript,
      JSON.stringify({
        ...data,
        exitCode: 130,
        options: { pr: null, requireCi: null },
        events: [...data.events, { type: "pr-declared", pr: 5, stepsUsed: 0 }],
      }),
    );
    const pull = {
      number: 5,
      state: "OPEN",
      headRefOid: head,
      isCrossRepository: false,
      baseRefName: prepared.base,
    };
    const gh = (args) => {
      if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
        return {
          status: 1,
          stdout: "",
          stderr: "Could not resolve to a PullRequest with the number.",
        };
      }
      if (args[0] === "pr" && args[1] === "list" && args.includes("--head")) {
        return { status: 0, stdout: JSON.stringify([pull]), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return {
          status: 0,
          stdout: JSON.stringify({ state: "OPEN", headRefOid: head, mergeCommit: null }),
          stderr: "",
        };
      }
      if (args[0] === "issue" && args[1] === "view") {
        return {
          status: 0,
          stdout: JSON.stringify({ state: "OPEN", closedByPullRequestsReferences: [] }),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
        return {
          status: 1,
          stdout: "",
          stderr: "Could not resolve to a PullRequest with the number.",
        };
      }
      return { status: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
    };
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps: { notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(1);
    const args = resumeChild.calls[0].args;
    expect(args[args.indexOf("--pr") + 1]).toBe("5");
    expect(args[args.indexOf("--require-ci") + 1]).toBe("5");
    expect(resumed.summary.loops[0].pr).toBe(5);
  } finally {
    await cleanupRepo(repo);
  }
});

// Process: a forced kill must end a descendant that inherited the group, so the case needs its own
// real process tree; it is the only case in this file that spawns outside the child double.
test("a forced kill ends the child process tree", async () => {
  const script = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
    "process.stdout.write(String(child.pid));",
    "setTimeout(() => {}, 60000);",
  ].join(" ");
  const subprocess = execa(process.execPath, ["-e", script], {
    killDescendants: true,
    stdout: "pipe",
  });
  subprocess.catch(() => {});
  const pid = await new Promise((resolve, reject) => {
    subprocess.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
    subprocess.catch(reject);
  });
  expect(Number.isInteger(pid)).toBe(true);
  endSubprocessTree(subprocess);
  await pollUntil(() => (pidAlive(pid) ? undefined : true), 10_000);
  expect(pidAlive(pid)).toBe(false);
});

// Usefulness: a lost checkpoint that says queued does not restart a child whose transcript
// already recorded exit 0.
test("a queued checkpoint does not restart a proven transcript", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "queued",
      cleanup: null,
    }));
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.summary.loops[0].status).toBe("succeeded");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a fatal exit with no gate event is still a recorded attempt and is never retried.
test("a fatal exit without a gate event is not retried", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 1, hold: true });
  const controller = new AbortController();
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const transcript = child.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    await writeFile(
      transcript,
      JSON.stringify({
        ...data,
        exitCode: 1,
        error: "detected a mutation",
        events: data.events.filter((event) => event.type !== "gate"),
      }),
    );
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "failed", reason: "exit-1" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a resumed transcript that ended in an abort keeps the aborted reason and names it.
test("a transcript that ended in an abort is aborted on recovery", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 1, hold: true });
  const controller = new AbortController();
  const lines = [];
  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation((line) => lines.push(String(line)));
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const transcript = child.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    await writeFile(
      transcript,
      JSON.stringify({
        ...data,
        exitCode: 1,
        error: "the issue is already done",
        events: [
          ...data.events.filter((event) => event.type !== "gate"),
          { type: "action", action: { action: "abort", reason: "the issue is already done" } },
        ],
      }),
    );
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    const failures = lines.filter((line) => line.includes("failed (aborted"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("the issue is already done");
  } finally {
    errorSpy.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: a resume that loses the ownership lock never reports a running loop as complete.
test("a loop owned by another resume is not reported complete", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  let release;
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
    await waitForLaunch(child);
    controller.abort();
    await run;
    const lockFile = join(runsRoot, "batches", prepared.id, "loops", "issue-1.resume.lock");
    release = await tryStateLock(lockFile, { label: "Batch loop", noun: "batch loop" });
    expect(release).not.toBe(null);
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.status).toBe("paused");
  } finally {
    await release?.();
    await cleanupRepo(repo);
  }
});

// Usefulness: a held lock reports paused even when the skipped loop keeps a needs-owner checkpoint.
test("a needs-owner loop owned by another resume reports paused", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  let release;
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, spawn: child.spawn, installSignal: false, signal: controller.signal },
    });
    await waitForLaunch(child);
    controller.abort();
    await run;
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "needs-owner",
      reason: "the owner must resolve the remote state",
      pid: null,
      startTime: null,
    }));
    const lockFile = join(runsRoot, "batches", prepared.id, "loops", "issue-1.resume.lock");
    release = await tryStateLock(lockFile, { label: "Batch loop", noun: "batch loop" });
    expect(release).not.toBe(null);
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.status).toBe("paused");
    expect(resumed.summary.loops[0].status).toBe("needs-owner");
  } finally {
    await release?.();
    await cleanupRepo(repo);
  }
});

// One absolute deadline for every wait of a case. A call never starts with less than one whole
// millisecond left, and a result that arrives after the deadline is refused even when its timer
// fired late.
function sharedBudget(totalMs, label) {
  const deadline = performance.now() + totalMs;
  const expired = Symbol("expired");
  const remaining = () => Math.floor(deadline - performance.now());
  const left = (what) => {
    const ms = remaining();
    if (ms < 1) throw new Error(`the ${label} budget of ${totalMs} ms expired before ${what}`);
    return ms;
  };
  const race = async (promise, what) => {
    const ms = left(what);
    const guarded = Promise.resolve(promise);
    guarded.catch(() => {});
    let timer;
    const result = await Promise.race([
      guarded.then((value) => ({ value })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(expired), ms);
      }),
    ]).finally(() => clearTimeout(timer));
    if (result === expired || performance.now() > deadline) {
      throw new Error(`the ${label} budget of ${totalMs} ms expired during ${what}`);
    }
    return result.value;
  };
  const poll = async (check, what) => {
    for (;;) {
      // The check starts only with budget left, and it reads fresh each time.
      const value = await race(Promise.resolve().then(check), what);
      if (value !== undefined) return value;
      const ms = left(what);
      await race(new Promise((resolve) => setTimeout(resolve, Math.min(25, ms))), what);
    }
  };
  return { remaining, left, race, poll };
}

// Arms the state-lock hook of one case. Every acquisition of the named loop lock passes through
// it. A busy result is held while the case asks, and a returned release is wrapped so the case
// learns when the release promise that the supervisor stored has settled.
function lockHookFor(suffix, budget, { hold = false } = {}) {
  const state = { armed: false, done: false };
  const busy = deferred();
  const released = deferred();
  lockHook.current = async (file, options, original) => {
    budget.left(`the lock acquisition of ${file}`);
    // The pending-decision lock check runs inside waits.poll; the scheduling acquisition runs
    // from runOne after the poll returns. Only the latter may consume an armed hold.
    const inPoll = pollSpan.inPoll;
    const result = await original(file, options);
    if (!String(file).endsWith(suffix)) return result;
    if (result === null) {
      if (inPoll) return result;
      if (!state.armed) return result;
      busy.resolve();
      if (!hold) return result;
      await budget.race(released.promise, "the own lock release");
      // removeWithRetry returns in a microtask after the stored release settles, and
      // releaseLoopLock then deletes the ownership entry with no further I/O await. One
      // immediate turn is after both, so the entry is gone when this busy result returns.
      await budget.race(new Promise((resolve) => setImmediate(resolve)), "the ownership update");
      return result;
    }
    const wrapped = async () => {
      const value = await result();
      // A successful unlink schedules this after the ownership update above.
      setImmediate(() => released.resolve());
      return value;
    };
    wrapped.nonce = result.nonce;
    return wrapped;
  };
  return { state, busy };
}

// Usefulness: a decision answered while the foreground supervisor runs, whose continuation
// finishes with its siblings, leaves that supervisor completed with the overlap report stored.
test("a live answer during the foreground run completes with the overlap report stored", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 2 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ exitCode: 4, pr: 42 });
  const second = childDouble();
  const continued = childDouble();
  const children = [first, second, continued];
  let spawnIndex = 0;
  const spawn = (options) => children[Math.min(spawnIndex++, children.length - 1)].spawn(options);
  const decisionSeen = deferred();
  const notifierRelease = deferred();
  const notifier = async (event) => {
    if (event.kind !== "decision") return { spawned: false, ok: true };
    decisionSeen.resolve();
    await notifierRelease.promise;
    return { spawned: false, ok: true };
  };
  const budget = sharedBudget(5000, "live answer");
  let clock = 0;
  let sleepCalls = 0;
  let answerInSleep = null;
  let done = false;
  const answeredInSleep = deferred();
  const sleep = async (ms, signal) => {
    clock += ms;
    sleepCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
    // A poll wait that the control sleep abandoned must not write the answer.
    if (signal?.aborted || done || answerInSleep === null) return;
    const request = answerInSleep;
    answerInSleep = null;
    const answered = await budget.race(answerDecision(request), "the decision answer");
    answeredInSleep.resolve(answered);
  };
  const controller = new AbortController();
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const stderrLines = [];
  let stderrSpy;
  let run;
  try {
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk, ...rest) => {
      stderrLines.push(String(chunk));
      return stderrWrite(chunk, ...rest);
    });
    run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier,
        spawn,
        installSignal: false,
        signal: controller.signal,
        pollIntervalMs: 10,
        now: () => clock,
        sleep,
      },
    });
    await budget.race(decisionSeen.promise, "the decision notification");
    // Two poll waits prove a poll ran while the settling child still held the loop lock.
    await budget.poll(() => (sleepCalls >= 2 ? true : undefined), "two poll waits");
    const loop = await budget.race(readLoop(runsRoot, prepared.id, 1), "the loop checkpoint");
    expect(loop.status).toBe("needs-owner");
    answerInSleep = {
      runsRoot,
      batchId: prepared.id,
      decisionId: loop.decision,
      option: "resume",
    };
    expect((await budget.race(answeredInSleep.promise, "the decision answer")).ok).toBe(true);
    // The scheduling path is the only caller that prints a busy line: the pending-decision
    // lock check returns its skip silently. The line therefore proves that the branch the fix
    // changed ran while the settle still held the lock, and the notifier stays held until it.
    await budget.poll(
      () =>
        stderrLines.some((line) =>
          /issue 1: (another resume owns the loop|the loop's own settle)/.test(line),
        )
          ? true
          : undefined,
      "the scheduling busy line",
    );
    notifierRelease.resolve();
    const resumed = await budget.race(run, "the batch run");
    const stored = await budget.race(readManifest(runsRoot, prepared.id), "the batch manifest");
    // Names the state behind a failing exit code: the summary status, the pause reason, and
    // every loop state. The exit code must still be 0.
    const loopStates = resumed.summary.loops
      .map((entry) => `${entry.issue}: ${entry.status} (${entry.reason ?? "no reason"})`)
      .join("; ");
    expect(
      resumed.exitCode,
      `exit ${resumed.exitCode}, status ${resumed.summary.status}, pause reason ${stored.pauseReason ?? "none"}, loops ${loopStates}`,
    ).toBe(0);
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([]);
    expect(
      (await budget.race(readManifest(runsRoot, prepared.id), "the batch manifest")).overlapGroups,
    ).toEqual([]);
    // A pass proves the own-lock requeue branch ran, not only a later acquisition.
    expect(
      stderrLines.some((line) => line.includes("the loop's own settle")),
      "the scheduling busy branch requeued the loop after its own settle",
    ).toBe(true);
  } finally {
    done = true;
    stderrSpy?.mockRestore();
    controller.abort();
    notifierRelease.resolve();
    await run?.catch(() => {});
    await cleanupRepo(repo);
  }
});

// Usefulness: a settle release that lands while the lock acquisition is in flight must requeue
// the answered loop, not strand it as a held-lock skip. Not redundant: every other lock case
// releases the lock before or after the attempt, never during it.
test("a settle release during the lock attempt requeues the answered loop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ exitCode: 4, pr: 42 });
  const continued = childDouble();
  const children = [first, continued];
  let spawnIndex = 0;
  const spawn = (options) => children[Math.min(spawnIndex++, children.length - 1)].spawn(options);
  const decisionSeen = deferred();
  const notifierRelease = deferred();
  const notifier = async (event) => {
    if (event.kind !== "decision") return { spawned: false, ok: true };
    decisionSeen.resolve();
    await notifierRelease.promise;
    return { spawned: false, ok: true };
  };
  const budget = sharedBudget(5000, "settle release");
  const locks = lockHookFor("issue-1.resume.lock", budget, { hold: true });
  let clock = 0;
  let sleepCalls = 0;
  let answerInSleep = null;
  const answeredInSleep = deferred();
  const sleep = async (ms, signal) => {
    clock += ms;
    sleepCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
    // A poll wait that the control sleep abandoned must not write the answer.
    if (signal?.aborted || locks.state.done || answerInSleep === null) return;
    const request = answerInSleep;
    answerInSleep = null;
    // Armed before the answer can be visible: the control timer can abandon this sleep while
    // answerDecision still runs, and the poll then reaches the scheduling lock first. The hook
    // ignores acquisitions made inside the poll, so only the scheduling path consumes the hold.
    locks.state.armed = true;
    const answered = await budget.race(answerDecision(request), "the decision answer");
    if (locks.state.done) return;
    answeredInSleep.resolve(answered);
  };
  const controller = new AbortController();
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const stderrLines = [];
  let stderrSpy;
  let run;
  try {
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk, ...rest) => {
      stderrLines.push(String(chunk));
      return stderrWrite(chunk, ...rest);
    });
    run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier,
        spawn,
        installSignal: false,
        signal: controller.signal,
        pollIntervalMs: 10,
        now: () => clock,
        sleep,
      },
    });
    await budget.race(decisionSeen.promise, "the decision notification");
    await budget.poll(() => (sleepCalls >= 2 ? true : undefined), "two poll waits");
    const loop = await budget.race(readLoop(runsRoot, prepared.id, 1), "the loop checkpoint");
    expect(loop.status).toBe("needs-owner");
    answerInSleep = {
      runsRoot,
      batchId: prepared.id,
      decisionId: loop.decision,
      option: "resume",
    };
    expect((await budget.race(answeredInSleep.promise, "the decision answer")).ok).toBe(true);
    await budget.race(locks.busy.promise, "the busy lock attempt");
    notifierRelease.resolve();
    const resumed = await budget.race(run, "the batch run");
    const stored = await budget.race(readManifest(runsRoot, prepared.id), "the batch manifest");
    const loopStates = resumed.summary.loops
      .map((entry) => `${entry.issue}: ${entry.status} (${entry.reason ?? "no reason"})`)
      .join("; ");
    expect(
      resumed.exitCode,
      `exit ${resumed.exitCode}, status ${resumed.summary.status}, pause reason ${stored.pauseReason ?? "none"}, loops ${loopStates}`,
    ).toBe(0);
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([]);
    expect(
      (await budget.race(readManifest(runsRoot, prepared.id), "the batch manifest")).overlapGroups,
    ).toEqual([]);
    // A pass proves the released-lock branch ran, so the hold was not a pending-decision call.
    expect(
      stderrLines.some((line) => line.includes("released the lock; requeued")),
      "the scheduling busy branch requeued the loop after its own settle released the lock",
    ).toBe(true);
  } finally {
    locks.state.done = true;
    lockHook.current = null;
    stderrSpy?.mockRestore();
    controller.abort();
    notifierRelease.resolve();
    await run?.catch(() => {});
    await cleanupRepo(repo);
  }
});
// Shared setup of the resume-lock finalization cases: loop 1 starts in `status` and loop 2 is a
// fresh queued sibling. `body` runs while loop 1's lock is held across the startup refresh and
// loop 2 is live, and it may release the lock once.
async function withHeldLoopLock({ status, statLoopLock } = {}, body) {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const holding = childDouble({ hold: true });
  const controller = new AbortController();
  let run;
  let release;
  let released = false;
  const releaseOnce = async () => {
    if (released || release === undefined) return;
    released = true;
    await release();
  };
  try {
    await runBatch({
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
    const reason = "a waiting state";
    if (status === "needs-owner") {
      const decisionId = newDecisionId(prepared.id, 1, 1, reason);
      await createDecision({
        runsRoot,
        batchId: prepared.id,
        id: decisionId,
        issue: 1,
        attempt: 1,
        reason,
        evidence: reason,
      });
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        pid: null,
        startTime: null,
      }));
    } else {
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "interrupted",
        reason: "interrupted",
        pid: null,
        startTime: null,
      }));
    }
    const sibling = await readLoop(runsRoot, prepared.id, 2);
    await removePath(sibling.transcript);
    await updateLoop(runsRoot, prepared.id, 2, (loop) => ({
      ...loop,
      status: "queued",
      reason: null,
      skipReason: null,
      attempts: 0,
      stepsUsed: 0,
      remainingSteps: 10,
      pid: null,
      startTime: null,
    }));
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      status: "waiting",
      pauseReason: null,
      completionNotified: false,
      overlapGroups: undefined,
      overlapIncomplete: undefined,
      trialMergeGroups: undefined,
    }));
    const lockFile = join(runsRoot, "batches", prepared.id, "loops", "issue-1.resume.lock");
    release = await tryStateLock(lockFile, { label: "Batch loop", noun: "batch loop" });
    expect(release).not.toBe(null);
    run = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: holding.spawn,
        installSignal: false,
        signal: controller.signal,
        pollIntervalMs: 60_000,
        ...(statLoopLock === undefined ? {} : { statLoopLock }),
      },
    });
    await waitForLaunch(holding);
    await body({ run, releaseOnce, holding, runsRoot, prepared, lockFile, controller });
  } finally {
    controller.abort();
    for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
    await run?.catch(() => {});
    await releaseOnce().catch(() => {});
    await cleanupRepo(repo);
  }
}

// Usefulness: a released lock never completes a batch whose loop checkpoint is still interrupted.
test("a released resume-lock skip of an interrupted checkpoint stays paused", () =>
  withHeldLoopLock(
    { status: "needs-owner" },
    async ({ run, releaseOnce, holding, runsRoot, prepared }) => {
      await releaseOnce();
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "interrupted",
        reason: "interrupted",
      }));
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(1);
      expect(resumed.summary.status).toBe("paused");
      expect(resumed.summary.loops[0].status).toBe("interrupted");
      expect((await readManifest(runsRoot, prepared.id)).pauseReason).toBe(
        "a loop is owned by another resume",
      );
    },
  ));

// Usefulness: a skip that clears decides from the fresh failed checkpoint, not the older one.
test("a released resume-lock skip of a failed checkpoint reports failed", () =>
  withHeldLoopLock(
    { status: "interrupted" },
    async ({ run, releaseOnce, holding, runsRoot, prepared }) => {
      await releaseOnce();
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "failed",
        reason: "step-budget-exhausted",
      }));
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(1);
      expect(resumed.summary.status).toBe("failed");
      expect(resumed.summary.loops[0].status).toBe("failed");
    },
  ));

// Usefulness: an unreadable checkpoint after release keeps the held-lock pause and never throws.
test("an unreadable checkpoint after release stays paused", () =>
  withHeldLoopLock(
    { status: "interrupted" },
    async ({ run, releaseOnce, holding, runsRoot, prepared }) => {
      await releaseOnce();
      await writeFile(batchPaths(runsRoot).loop(prepared.id, 1), "{");
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(1);
      expect(resumed.summary.status).toBe("paused");
      expect((await readManifest(runsRoot, prepared.id)).pauseReason).toBe(
        "a loop is owned by another resume",
      );
    },
  ));

// Usefulness: an interrupt during the skip re-read still ends the batch interrupted.
test("an interrupt during the skip re-read ends interrupted", async () => {
  let abortDuringStat = null;
  const statLoopLock = async () => {
    abortDuringStat?.();
    throw Object.assign(new Error("gone"), { code: "ENOENT" });
  };
  await withHeldLoopLock(
    { status: "interrupted", statLoopLock },
    async ({ run, holding, controller, runsRoot, prepared }) => {
      abortDuringStat = () => controller.abort("test interrupt");
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(130);
      expect(resumed.summary.status).toBe("interrupted");
      expect((await readManifest(runsRoot, prepared.id)).status).toBe("interrupted");
    },
  );
});

// Usefulness: a succeeded loop with pending cleanup keeps the held-lock pause.
test("a succeeded loop with pending cleanup stays paused", () =>
  withHeldLoopLock(
    { status: "needs-owner" },
    async ({ run, releaseOnce, holding, runsRoot, prepared }) => {
      await releaseOnce();
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "succeeded",
        cleanup: null,
      }));
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(1);
      expect(resumed.summary.status).toBe("paused");
      expect((await readManifest(runsRoot, prepared.id)).pauseReason).toBe(
        "a loop is owned by another resume",
      );
    },
  ));

// Usefulness: a retryable setup-failed checkpoint with an absent lock keeps the held-lock pause.
test("a retryable setup-failed loop with an absent lock stays paused", () =>
  withHeldLoopLock(
    { status: "interrupted" },
    async ({ run, releaseOnce, holding, runsRoot, prepared }) => {
      await releaseOnce();
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "failed",
        reason: "setup-failed",
        attempts: 0,
      }));
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(1);
      expect(resumed.summary.status).toBe("paused");
      expect((await readManifest(runsRoot, prepared.id)).pauseReason).toBe(
        "a loop is owned by another resume",
      );
    },
  ));

// Usefulness: a lock that reappears after the checkpoint read keeps the held-lock pause.
test("a lock that reappears at the second stat stays paused", async () => {
  let stats = 0;
  const statLoopLock = async () => {
    stats += 1;
    if (stats === 1) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return { isFile: () => true };
  };
  await withHeldLoopLock(
    { status: "needs-owner", statLoopLock },
    async ({ run, releaseOnce, holding, runsRoot, prepared }) => {
      await releaseOnce();
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, status: "succeeded" }));
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(1);
      expect(resumed.summary.status).toBe("paused");
      expect((await readManifest(runsRoot, prepared.id)).pauseReason).toBe(
        "a loop is owned by another resume",
      );
    },
  );
});

// Usefulness: an aged malformed lock with no live writer stays held, so the batch is paused.
test("an aged malformed resume lock stays paused", () =>
  withHeldLoopLock(
    { status: "needs-owner" },
    async ({ run, holding, runsRoot, prepared, lockFile }) => {
      await writeFile(lockFile, "{");
      const aged = new Date(Date.now() - 120_000);
      await utimes(lockFile, aged, aged);
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, status: "succeeded" }));
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(1);
      expect(resumed.summary.status).toBe("paused");
      expect((await readManifest(runsRoot, prepared.id)).pauseReason).toBe(
        "a loop is owned by another resume",
      );
      expect((await stat(lockFile)).isFile()).toBe(true);
    },
  ));

// Usefulness: a released lock of a needs-owner loop keeps the held-lock pause instead of waiting.
test("a released resume-lock skip of a needs-owner loop stays paused", () =>
  withHeldLoopLock(
    { status: "needs-owner" },
    async ({ run, releaseOnce, holding, runsRoot, prepared }) => {
      await releaseOnce();
      for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
      const resumed = await run;
      expect(resumed.exitCode).toBe(1);
      expect(resumed.summary.status).toBe("paused");
      expect(resumed.summary.loops[0].status).toBe("needs-owner");
      expect((await readManifest(runsRoot, prepared.id)).pauseReason).toBe(
        "a loop is owned by another resume",
      );
    },
  ));

// Usefulness: an interrupt during the residual lock check ends interrupted with no residual pause reason.
test("an interrupt during the residual lock check ends interrupted", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const controller = new AbortController();
  try {
    await runBatch({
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
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      status: "paused",
      pauseReason: null,
    }));
    // A crash left this lock on the finished loop, with an owner that is no real process.
    const lockFile = join(runsRoot, "batches", prepared.id, "loops", "issue-1.resume.lock");
    await writeFile(
      lockFile,
      JSON.stringify({
        pid: 2_147_400_000,
        startedAt: new Date().toISOString(),
        nonce: "stale",
        startTime: null,
      }),
    );
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        signal: controller.signal,
        acquireResidualLock: async () => {
          controller.abort("test interrupt");
          return null;
        },
      },
    });
    expect(resumed.exitCode).toBe(130);
    expect(resumed.summary.status).toBe("interrupted");
    const stored = await readManifest(runsRoot, prepared.id);
    expect(stored.status).toBe("interrupted");
    expect(stored.pauseReason ?? null).toBeNull();
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a queued checkpoint trusts no replaced work tree. It stops as needs-owner.
test("a queued checkpoint with a replaced work tree stops before launch", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await waitForLaunch(child);
    controller.abort();
    await run;
    const workTree = join(prepared.workTreeRoot, "issue-1");
    const transcript = child.calls[0].transcript;
    await removePath(workTree);
    await mkdir(workTree);
    await removePath(transcript);
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "queued",
      setupDone: true,
      pid: null,
      startTime: null,
    }));
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.summary.loops[0].status).toBe("needs-owner");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a malformed decision file fails closed and never restarts the loop.
test("a malformed decision keeps the loop needs-owner on resume", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await runBatch({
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
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "needs-owner",
      reason: "a damaged state",
      decision: "bad-decision",
      pid: null,
      startTime: null,
    }));
    await mkdir(batchPaths(runsRoot).decisions(prepared.id), { recursive: true });
    await writeFile(batchPaths(runsRoot).decision(prepared.id, "bad-decision"), "{");
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(0);
    expect(resumed.summary.loops[0].status).toBe("needs-owner");
    expect(resumed.exitCode).toBe(1);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a pending decision and a merge wait both survive, and only the unblocked loop runs.
test("a pending decision and a merge wait survive a resume", async () => {
  const prepared = await waitPrepared([1, 2], { loops: 2 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const ghWith = (openIssue1) => (args) => {
    if (args[0] === "issue" && args[1] === "view") {
      const issue = Number(args[2]);
      if (args.includes("state,blockedBy")) {
        const open = openIssue1 && issue === 1 ? [{ number: 9, state: "OPEN" }] : [];
        return {
          status: 0,
          stdout: JSON.stringify({ state: "OPEN", blockedBy: { nodes: open } }),
          stderr: "",
        };
      }
      if (args.some((arg) => arg.includes("blockedBy"))) {
        const open = openIssue1 && issue === 1 ? [{ number: 9, state: "OPEN" }] : [];
        if (args.includes("state,blockedBy,body,title")) {
          return {
            status: 0,
            stdout: JSON.stringify({ state: "OPEN", blockedBy: { nodes: open }, body: BODY }),
            stderr: "",
          };
        }
        return { status: 0, stdout: JSON.stringify({ blockedBy: { nodes: open } }), stderr: "" };
      }
      if (args.includes("body"))
        return { status: 0, stdout: JSON.stringify({ body: BODY }), stderr: "" };
      if (args.includes("title")) {
        return { status: 0, stdout: JSON.stringify({ title: "A title" }), stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify([]), stderr: "" };
    }
    if (args[0] === "repo" && args[1] === "view") {
      return { status: 0, stdout: JSON.stringify({ nameWithOwner: "o/r" }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
      return {
        status: 1,
        stdout: "",
        stderr: "Could not resolve to a PullRequest with the number.",
      };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  try {
    const firstController = new AbortController();
    const first = runBatch({
      prepared,
      runsRoot,
      gh: ghWith(true),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        signal: firstController.signal,
        pollIntervalMs: 60_000,
        sleep: (ms, signal) =>
          new Promise((resolve) => {
            signal?.addEventListener("abort", resolve, { once: true });
          }),
      },
    });
    await waitForStatus(runsRoot, prepared.id, 1, "waiting");
    await waitForStatus(runsRoot, prepared.id, 2, "succeeded");
    firstController.abort();
    await first;
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("waiting");
    expect((await readLoop(runsRoot, prepared.id, 2)).status).toBe("succeeded");
    await updateLoop(runsRoot, prepared.id, 2, (loop) => ({
      ...loop,
      status: "needs-owner",
      reason: "the owner must resolve the state",
      decision: null,
      pid: null,
      startTime: null,
    }));
    let now = 0;
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: ghWith(false),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        pollIntervalMs: 1000,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0].cwd).toContain("issue-1");
    expect(resumed.summary.loops[0].status).toBe("succeeded");
    expect(resumed.summary.loops[1].status).toBe("needs-owner");
    expect(resumed.summary.loops[1].decision).toBeTruthy();
    expect(resumed.summary.status).toBe("waiting");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a failure after the child declares a pull request clears a stale undeclared one, so
// the checkpoint never names the same pull request in both fields (ADR 0131).
test("a failure after the child declares a pull request clears the stale undeclared one", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({
    pr: 41,
    exitCode: 2,
    // A record left by an earlier attempt holds an undeclared pull request when the child declares one.
    beforeWrite: () =>
      updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, prUndeclared: 7 })),
  });
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "exit-2",
      pr: 41,
      prUndeclared: null,
    });
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({ pr: 41, prUndeclared: null });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a setup-failed loop with no attempt is the one failed loop that batch resume
// retries, and the retry takes the claim again, reruns setup in the kept work tree, and launches.
// Not redundant: no other test resumes a failed loop that never reached an attempt.
test("a resume retries a setup-failed loop that has no attempt", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const firstSetup = [];
  const retrySetup = [];
  try {
    const first = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async (file, args, options) => {
          firstSetup.push({ file, args, cwd: options.cwd });
          return { exitCode: 1, isCanceled: false };
        },
      },
    });
    expect(first.summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "setup-failed",
      attempts: 0,
    });
    expect(firstSetup).toHaveLength(1);
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async (file, args, options) => {
          retrySetup.push({ file, args, cwd: options.cwd });
          return { exitCode: 0, isCanceled: false };
        },
        spawn: child.spawn,
      },
    });
    expect(retrySetup).toHaveLength(1);
    expect(retrySetup[0].cwd).toBe(join(prepared.workTreeRoot, "issue-1"));
    expect(child.calls).toHaveLength(1);
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "succeeded",
      attempts: 1,
      workTree: join(prepared.workTreeRoot, "issue-1"),
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a second setup failure keeps the loop failed with reason setup-failed, reruns setup
// in the kept work tree, launches no child, and releases the retry claim. Not redundant: the
// success case does not cover the failure branch of the retry.
test("a retry whose setup fails again stays setup-failed and releases its claim", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const setupCalls = [];
  const failingSetup = async (file, args, options) => {
    setupCalls.push({ file, args, cwd: options.cwd });
    return { exitCode: 1, isCanceled: false };
  };
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: failingSetup,
      },
    });
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: failingSetup,
        spawn: child.spawn,
      },
    });
    expect(child.calls).toHaveLength(0);
    expect(setupCalls).toHaveLength(2);
    expect(setupCalls[1].cwd).toBe(join(prepared.workTreeRoot, "issue-1"));
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "setup-failed",
      attempts: 0,
    });
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(resumed.summary.status).toBe("failed");
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("failed");

    const later = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: failingSetup,
      },
    });
    expect(later.summary.status).toBe("failed");
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("failed");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a failed loop that is not a setup failure keeps the current resume behavior and
// launches nothing. Not redundant: the retry path must stay narrow to setup-failed loops.
test("a resume does not retry a failed loop that is not setup-failed", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        spawn: childDouble({ exitCode: 1 }).spawn,
      },
    });
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false, spawn: child.spawn },
    });
    expect(child.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "failed", reason: "exit-1" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a setup-failed loop with one attempt keeps the current resume behavior and launches
// nothing. Not redundant: the retry condition also requires zero attempts.
test("a resume does not retry a setup-failed loop that has an attempt", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const setupCalls = [];
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 1, isCanceled: false }),
      },
    });
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, attempts: 1 }));
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async (file, args, options) => {
          setupCalls.push({ file, args, cwd: options.cwd });
          return { exitCode: 0, isCanceled: false };
        },
        spawn: child.spawn,
      },
    });
    expect(setupCalls).toHaveLength(0);
    expect(child.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "setup-failed",
      attempts: 1,
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a claim held by another batch stops the retry before any setup runs, leaves the
// foreign claim in place, and writes no manifest or checkpoint. Not redundant: it covers the
// lost claim race and the no-op resume rule the owner decision names.
test("a setup retry whose claim is held elsewhere runs no setup and writes nothing", async () => {
  for (const timing of ["before", "after"]) {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const setupCalls = [];
    const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    try {
      await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          installSignal: false,
          execBounded: async () => ({ exitCode: 1, isCanceled: false }),
        },
      });
      let foreignText;
      if (timing === "before") {
        const claim = await acquireClaim(runsRoot, prepared.repoKey, 1, {
          batchId: "another-batch",
          repo: prepared.repo,
          workTree: null,
          pid: process.pid,
          startTime: null,
        });
        expect(claim.acquired).toBe(true);
        foreignText = await readFile(claimFile, "utf8");
      } else {
        foreignText = JSON.stringify({
          batchId: "another-batch",
          pid: process.ppid,
          issue: 1,
          startTime: null,
        });
      }
      let wrote = false;
      const gh = async (args) => {
        if (timing === "after" && !wrote && args[0] === "issue" && args[1] === "view") {
          wrote = true;
          await mkdir(dirname(claimFile), { recursive: true });
          await writeFile(claimFile, foreignText);
        }
        return fakeGh()(args);
      };
      const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
      const manifestFile = batchPaths(runsRoot).manifest(prepared.id);
      const beforeCheckpoint = await stat(checkpoint, { bigint: true });
      const beforeManifest = await stat(manifestFile, { bigint: true });
      const child = childDouble();
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh,
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          installSignal: false,
          execBounded: async (file, args, options) => {
            setupCalls.push({ file, args, cwd: options.cwd });
            return { exitCode: 0, isCanceled: false };
          },
          spawn: child.spawn,
        },
      });
      expect(wrote).toBe(timing === "after");
      expect(setupCalls).toHaveLength(0);
      expect(child.calls).toHaveLength(0);
      expect(resumed.summary.loops[0]).toMatchObject({
        status: "failed",
        reason: "setup-failed",
        attempts: 0,
      });
      expect((await readClaim(runsRoot, prepared.repoKey, 1)).record?.batchId).toBe(
        "another-batch",
      );
      expect(await readFile(claimFile, "utf8")).toBe(foreignText);
      expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(beforeCheckpoint.mtimeNs);
      expect((await stat(manifestFile, { bigint: true })).mtimeNs).toBe(beforeManifest.mtimeNs);
    } finally {
      await cleanupRepo(repo);
    }
  }
});

// Usefulness: a stale claim left by the dead setup process is acquired again through the normal
// path, so the retry owns it and no other batch can run setup beside it. Not redundant: no other
// test covers a same-batch stale claim.
test("a setup retry acquires a stale same-batch claim again", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const deadPid = 2147483646;
  let observed = null;
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 1, isCanceled: false }),
      },
    });
    const stale = await acquireClaim(runsRoot, prepared.repoKey, 1, {
      batchId: prepared.id,
      repo: prepared.repo,
      workTree: null,
      pid: deadPid,
      startTime: null,
    });
    expect(stale.acquired).toBe(true);
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => {
          observed = await readClaim(runsRoot, prepared.repoKey, 1);
          return { exitCode: 0, isCanceled: false };
        },
        spawn: child.spawn,
      },
    });
    expect(observed?.record?.batchId).toBe(prepared.id);
    expect(observed?.record?.pid).toBe(process.pid);
    expect(child.calls).toHaveLength(1);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 1 });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a cancel during re-setup keeps the loop retryable with no attempt and releases the
// claim, so the next resume reruns setup. Not redundant: no other test interrupts a retry.
test("a cancel during re-setup keeps the loop retryable and releases its claim", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 1, isCanceled: false }),
      },
    });
    const setupStarted = deferred();
    const controller = new AbortController();
    const running = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        signal: controller.signal,
        execBounded: async (file, args, options) => {
          setupStarted.resolve();
          await new Promise((resolve) => {
            if (options.signal?.aborted) {
              resolve();
              return;
            }
            options.signal?.addEventListener("abort", resolve, { once: true });
          });
          return { exitCode: 130, isCanceled: true };
        },
        spawn: childDouble().spawn,
      },
    });
    await setupStarted.promise;
    controller.abort();
    const cancelled = await running;
    expect(cancelled.summary.status).toBe("interrupted");
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "failed",
      reason: "setup-failed",
      attempts: 0,
      setupDone: false,
    });
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const child = childDouble();
    const retried = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 0, isCanceled: false }),
        spawn: child.spawn,
      },
    });
    expect(child.calls).toHaveLength(1);
    expect(retried.summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 1 });
  } finally {
    await cleanupRepo(repo);
  }
});

const setupOk = async () => ({ exitCode: 0, isCanceled: false });
const resumedDecision = (pr = null) => ({ status: "resume", reason: null, pr, requireCi: null });

// Fails the setup of one loop, then resumes it with the deps and gh that `arrange` returns. The
// fixture replaces issue 1 with another item.
async function resumeFailedSetup(arrange, { item = null, itemDeps = {}, itemGh = fakeGh() } = {}) {
  const repo = await batchRepo();
  const issueBatch = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const prepared =
    item === null ? issueBatch : { ...issueBatch, issues: [], items: [item], loops: 1 };
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const base = { ...fakeGitDeps, notifier: noNotify, installSignal: false, ...itemDeps };
  const resume = (gh, deps) =>
    runBatch({ prepared: { ...prepared, resume: true }, runsRoot, gh, deps });
  await runBatch({
    prepared,
    runsRoot,
    gh: itemGh,
    deps: { ...base, execBounded: async () => ({ exitCode: 1, isCanceled: false }) },
  });
  const controller = new AbortController();
  const child = childDouble();
  const { gh = itemGh, deps = {} } = await arrange({
    prepared,
    runsRoot,
    abort: () => controller.abort(),
  });
  const { summary } = await resume(gh, {
    ...base,
    signal: controller.signal,
    spawn: child.spawn,
    execBounded: setupOk,
    ...deps,
  });
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, item?.key ?? 1);
  return { prepared, runsRoot, base, resume, child, summary, claimFile, itemGh };
}

// Resumes again with no interrupt and returns the setup and child counts with the loop entry.
async function resumeAgain({ base, resume, itemGh }) {
  let setups = 0;
  const child = childDouble();
  const { summary } = await resume(itemGh, {
    ...base,
    spawn: child.spawn,
    execBounded: async () => {
      setups += 1;
      return setupOk();
    },
  });
  return {
    setups,
    children: child.calls.length,
    args: child.calls[0]?.args,
    loop: summary.loops[0],
  };
}

// The compare head read of a resumed pull request is the first gh call after reconciliation.
function atCompareRead(interrupt) {
  let armed = false;
  const reply = fakeGh();
  return {
    gh: (...call) => {
      if (armed) {
        armed = false;
        interrupt();
      }
      return reply(...call);
    },
    deps: {
      reconcileLoop: async () => {
        armed = true;
        return resumedDecision(41);
      },
    },
  };
}

// `setImmediate` runs after the pending microtasks and before the next file read settles, so the
// next `flushControl` sees the interrupt first.
const interruptedRetries = [
  {
    point: "before the setup",
    setupDone: false,
    arrange: ({ abort }) => ({
      deps: {
        reconcileLoop: async () => {
          abort();
          return resumedDecision();
        },
      },
    }),
  },
  {
    point: "after the setup",
    setupDone: true,
    arrange: ({ abort }) => ({
      deps: {
        execBounded: async () => {
          setImmediate(abort);
          return setupOk();
        },
      },
    }),
  },
  {
    point: "at the compare head read",
    setupDone: true,
    arrange: ({ abort }) => atCompareRead(abort),
  },
  {
    point: "after the compare head read",
    setupDone: true,
    arrange: ({ abort }) => atCompareRead(() => setImmediate(abort)),
  },
];

// Usefulness: each interrupt of a setup retry before its child releases the claim. Not redundant: the cancel test interrupts only the setup.
test.each(interruptedRetries)(
  "an interrupt $point of a setup retry releases the claim",
  async ({ arrange, setupDone }) => {
    try {
      const run = await resumeFailedSetup(arrange);
      expect(run.child.calls).toHaveLength(0);
      expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toMatchObject({
        status: "queued",
        reason: "setup-failed",
        attempts: 0,
        setupDone,
      });
      await expect(stat(run.claimFile)).rejects.toMatchObject({ code: "ENOENT" });

      const later = await resumeAgain(run);
      expect(later).toMatchObject({
        setups: setupDone ? 0 : 1,
        children: 1,
        loop: { status: "succeeded", attempts: 1 },
      });
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: the release of an interrupted retry keeps a claim of another batch. Not redundant: the store test covers no launch path.
test("an interrupted setup retry leaves a claim of another batch unchanged", async () => {
  try {
    let foreign;
    const run = await resumeFailedSetup(({ prepared, runsRoot, abort }) => ({
      deps: {
        execBounded: async () => {
          const file = batchPaths(runsRoot).claim(prepared.repoKey, 1);
          const record = JSON.parse(await readFile(file, "utf8"));
          foreign = JSON.stringify({ ...record, batchId: "another-batch" });
          await writeFile(file, foreign);
          setImmediate(abort);
          return setupOk();
        },
      },
    }));
    expect(run.child.calls).toHaveLength(0);
    expect(await readFile(run.claimFile, "utf8")).toBe(foreign);
  } finally {
    await cleanupRepo();
  }
});

// Sends one control request during the setup of a retry. `interruptAfter` names the progress line
// of the applied request that the interrupt follows.
async function controlledRetry(request, interruptAfter) {
  let spy;
  try {
    return await resumeFailedSetup(({ prepared, runsRoot, abort }) => {
      const write = process.stderr.write.bind(process.stderr);
      spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk, ...rest) => {
        if (interruptAfter !== null && String(chunk).includes(interruptAfter)) abort();
        return write(chunk, ...rest);
      });
      return {
        deps: {
          execBounded: async () => {
            await requestControl(prepared, runsRoot, request);
            return setupOk();
          },
        },
      };
    });
  } finally {
    spy?.mockRestore();
  }
}

// Usefulness: an owner stop of a setup retry keeps its claim option, also before an interrupt. Not redundant: no stop test retries a setup.
test.each([
  { keepClaim: true, interruptAfter: null, claimState: "kept", when: "with no interrupt" },
  {
    keepClaim: true,
    interruptAfter: "stopped (",
    claimState: "kept",
    when: "and then interrupted",
  },
  {
    keepClaim: false,
    interruptAfter: "stopped (",
    claimState: "released",
    when: "and then interrupted",
  },
])(
  "a setup retry stopped by its owner $when leaves the claim $claimState",
  async ({ keepClaim, interruptAfter, claimState }) => {
    try {
      const request = { kind: "stop", reason: "probe", keepClaim };
      const run = await controlledRetry(request, interruptAfter);
      expect(run.summary.status === "interrupted").toBe(interruptAfter !== null);
      expect(run.child.calls).toHaveLength(0);
      expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toMatchObject({
        status: "stopped",
        claimState,
      });
      const claim = await readClaim(run.runsRoot, run.prepared.repoKey, 1);
      expect(claim.record?.batchId ?? null).toBe(keepClaim ? run.prepared.id : null);
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: a replaced task ends the retry and its queued loop keeps the claim. Not redundant: no replacement test retries a setup.
test("an interrupt after a task replacement of a setup retry keeps the claim", async () => {
  try {
    const run = await controlledRetry(replacement(), "task replaced");
    expect(run.summary.status).toBe("interrupted");
    expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toMatchObject({
      status: "queued",
      reason: null,
      setupDone: true,
    });
    const claim = await readClaim(run.runsRoot, run.prepared.repoKey, 1);
    expect(claim.record?.batchId).toBe(run.prepared.id);
    expect(await resumeAgain(run)).toMatchObject({ setups: 0, children: 1 });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: ADR 0200 decision 4 keeps the claim of a needs-owner queued retry. Not redundant: no test interrupts its reconciliation.
test("an interrupted read of a queued setup retry ends needs-owner and keeps the claim", async () => {
  try {
    const run = await resumeFailedSetup(async ({ prepared, runsRoot, abort }) => {
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, status: "queued" }));
      const reply = fakeGh();
      return {
        gh: (args, ...rest) => {
          if (args[0] === "pr" && args[1] === "list" && args.includes("--head")) abort();
          return reply(args, ...rest);
        },
        deps: {
          reconcileLoop: undefined,
          pathIdentity: async () => ({ dev: "1", ino: "1" }),
          canonicalPath: async (path) => path,
          git: async () => ({ exitCode: 0, stdout: `batch/${prepared.id}/1`, stderr: "" }),
        },
      };
    });
    expect(run.child.calls).toHaveLength(0);
    expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toMatchObject({
      status: "needs-owner",
      reason: "the pull request list read failed: the call was canceled",
    });
    const claim = await readClaim(run.runsRoot, run.prepared.repoKey, 1);
    expect(claim.record?.batchId).toBe(run.prepared.id);
  } finally {
    await cleanupRepo();
  }
});

// Runs `write` during the setup of a retry, which succeeds, then interrupts before `flushControl`.
const interruptedAfterSetup = (write) =>
  resumeFailedSetup(({ prepared, runsRoot, abort }) => ({
    deps: {
      execBounded: async () => {
        await write(prepared, runsRoot);
        setImmediate(abort);
        return setupOk();
      },
    },
  }));

// Stands in for the exit of the interrupted batch process, so a later resume can take its claim.
async function endClaimOwner(claimFile) {
  const record = JSON.parse(await readFile(claimFile, "utf8"));
  await writeFile(claimFile, JSON.stringify({ ...record, pid: 2147483646, startTime: null }));
}

// Usefulness: a pending owner request keeps the claim until a resume applies it. Not redundant: the other stop cases apply first.
test.each([
  {
    name: "a keep-claim stop",
    request: () => ({ kind: "stop", reason: "probe", keepClaim: true }),
    later: { setups: 0, children: 0, loop: { status: "stopped", claimState: "kept" } },
    claimLeft: true,
  },
  {
    name: "a release-claim stop",
    request: () => ({ kind: "stop", reason: "probe", keepClaim: false }),
    later: { setups: 0, children: 0, loop: { status: "stopped", claimState: "released" } },
    claimLeft: false,
  },
  {
    name: "a task replacement",
    request: replacement,
    later: {
      setups: 0,
      children: 1,
      args: expect.arrayContaining([expect.stringContaining("Replacement task.")]),
      loop: { status: "succeeded" },
    },
  },
])(
  "an interrupted setup retry with $name pending keeps the claim",
  async ({ request, later, claimLeft }) => {
    try {
      const run = await interruptedAfterSetup((prepared, runsRoot) =>
        requestControl(prepared, runsRoot, request()),
      );
      expect(run.child.calls).toHaveLength(0);
      expect((await readClaim(run.runsRoot, run.prepared.repoKey, 1)).record?.batchId).toBe(
        run.prepared.id,
      );

      await endClaimOwner(run.claimFile);
      expect(await resumeAgain(run)).toMatchObject(later);
      if (claimLeft !== undefined) {
        const claim = await readClaim(run.runsRoot, run.prepared.repoKey, 1);
        expect(claim.exists).toBe(claimLeft);
      }
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: a request file that cannot be parsed or read keeps the claim. Not redundant: the valid requests take another branch.
test.each([
  { name: "a malformed", write: (file) => writeFile(file, "not json") },
  { name: "an unreadable", write: (file) => mkdir(file) },
])("an interrupted setup retry with $name request file keeps the claim", async ({ write }) => {
  try {
    const run = await interruptedAfterSetup(async (prepared, runsRoot) => {
      const file = batchPaths(runsRoot).control(prepared.id, 1);
      await mkdir(dirname(file), { recursive: true });
      await write(file);
    });
    expect(run.summary.status).toBe("interrupted");
    expect((await readClaim(run.runsRoot, run.prepared.repoKey, 1)).record?.batchId).toBe(
      run.prepared.id,
    );
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: no request acts on a failed loop, so a canceled setup releases its claim. Not redundant: the cancel test sends no request.
test("a canceled setup retry with a stop request pending releases the claim", async () => {
  try {
    const run = await resumeFailedSetup(({ prepared, runsRoot, abort }) => ({
      deps: {
        execBounded: async () => {
          await requestControl(prepared, runsRoot, {
            kind: "stop",
            reason: "probe",
            keepClaim: true,
          });
          abort();
          return setupOk();
        },
      },
    }));
    await expect(stat(run.claimFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await resumeAgain(run)).toMatchObject({
      setups: 1,
      children: 1,
      loop: { status: "succeeded" },
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an unreadable request keeps the claim of a queued retry only, so a failed retry releases it. Not redundant: the queued cases keep it.
test.each([
  { name: "a malformed", write: (file) => writeFile(file, "not json") },
  { name: "an unreadable", write: (file) => mkdir(file) },
])("a canceled setup retry with $name request file releases the claim", async ({ write }) => {
  try {
    const run = await resumeFailedSetup(({ prepared, runsRoot, abort }) => ({
      deps: {
        execBounded: async () => {
          const file = batchPaths(runsRoot).control(prepared.id, 1);
          await mkdir(dirname(file), { recursive: true });
          await write(file);
          abort();
          return { exitCode: 130, isCanceled: true };
        },
      },
    }));
    expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toMatchObject({
      status: "failed",
      reason: "setup-failed",
    });
    expect(await claimOwner(run)).toBeNull();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a stop at the last admission flush restores the failed loop and frees its claim. Not redundant: no other case stops there.
test.each([
  { name: "no request", request: null },
  { name: "a pending stop", request: { kind: "stop", reason: "probe", keepClaim: true } },
])(
  "an interrupt at the last admission flush with $name restores the failed loop",
  async ({ request }) => {
    try {
      let admissionFlushes = 0;
      const run = await resumeFailedSetup(({ prepared, runsRoot, abort }) => {
        // Only the last admission flush runs while the loop is `running`.
        controlListHook.current = async () => {
          const loop = await readLoop(runsRoot, prepared.id, 1);
          if (loop?.status !== "running") return;
          admissionFlushes += 1;
          if (request !== null) await requestControl(prepared, runsRoot, request);
          abort();
        };
        return {};
      });
      controlListHook.current = null;
      expect(admissionFlushes).toBe(1);
      expect(run.child.calls).toHaveLength(0);
      expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toMatchObject({
        status: "failed",
        reason: "setup-failed",
        attempts: 0,
        setupDone: true,
      });
      await expect(stat(run.claimFile)).rejects.toMatchObject({ code: "ENOENT" });
      if (request === null) {
        expect(await resumeAgain(run)).toMatchObject({ setups: 0, children: 1 });
      } else {
        const next = { batchId: "next-batch", pid: process.pid };
        const claim = await acquireClaim(run.runsRoot, run.prepared.repoKey, 1, next);
        expect(claim.acquired).toBe(true);
      }
    } finally {
      controlListHook.current = null;
      await cleanupRepo();
    }
  },
);

// Stands in for another resume that applies and consumes a `--keep-claim` stop.
const peerStop = (prepared, runsRoot) =>
  updateLoop(runsRoot, prepared.id, 1, (loop) => ({
    ...loop,
    status: "stopped",
    claimState: "kept",
  }));

// Runs `act` once, at the next control request read.
function atRequestRead(act) {
  requestReadHook.current = async () => {
    requestReadHook.current = null;
    await act();
  };
}

const claimOwner = async ({ runsRoot, prepared }, key = 1) =>
  (await readClaim(runsRoot, prepared.repoKey, key)).record?.batchId ?? null;

// Usefulness: the release reads the stored record after the request. Not redundant: the other stops stay pending or apply in this run.
test("a stop that another resume applies before the release keeps the claim", async () => {
  try {
    const run = await interruptedAfterSetup((prepared, runsRoot) =>
      atRequestRead(() => peerStop(prepared, runsRoot)),
    );
    expect(run.child.calls).toHaveLength(0);
    expect(run.summary.loops[0].status).toBe("stopped");
    expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toMatchObject({
      status: "stopped",
      claimState: "kept",
    });
    expect(await claimOwner(run)).toBe(run.prepared.id);
  } finally {
    requestReadHook.current = null;
    await cleanupRepo();
  }
});

// Runs `stop` once at the first gh call that `matches`, then gives the reply.
const ghStopping = (stop, matches, reply) => {
  let done = false;
  return async (args) => {
    if (!done && matches(args)) {
      done = true;
      await stop();
    }
    return reply(args);
  };
};
const isOpenPulls = (args) => args[0] === "pr" && args[1] === "list";
const isIssueView = (args) => args[0] === "issue" && args[1] === "view";
const failedPullList = async (args) =>
  isOpenPulls(args) ? { status: 1, stdout: "", stderr: "probe" } : fakeGh()(args);
const fullCommitPage = async (args) => {
  const commit = (n) => ({ commit: { message: n % 50 === 0 ? "closes #9" : `commit ${n}` } });
  if (args[0] === "pr" && args[1] === "list") {
    return {
      status: 0,
      stdout: JSON.stringify([
        { number: 42, closingIssuesReferences: [], baseRefName: "main", body: "" },
      ]),
      stderr: "",
    };
  }
  if (args[0] === "repo" && args[1] === "view") {
    return {
      status: 0,
      stdout: JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" } }),
      stderr: "",
    };
  }
  if (args[0] === "api" && String(args[1]).includes("/pulls/42/commits")) {
    const page = Number(new URL(`https://x/${args[1]}`).searchParams.get("page"));
    const count = page < 3 ? 100 : 50;
    return {
      status: 0,
      stdout: JSON.stringify(Array.from({ length: count }, (_, i) => commit((page - 1) * 100 + i))),
      stderr: "",
    };
  }
  return fakeGh()(args);
};
const reconciledAs = (decision) => (stop) => ({
  deps: {
    reconcileLoop: async () => {
      await stop();
      return decision;
    },
  },
});
const setupExit = (exitCode) => (stop) => ({
  deps: {
    execBounded: async () => {
      await stop();
      return { exitCode, isCanceled: false };
    },
  },
});

// `claimed` tells if the launch holds the claim at that point.
const stopPoints = [
  {
    at: "a failed open pull request list",
    claimed: false,
    arrange: (stop) => ({
      gh: ghStopping(stop, isOpenPulls, async (args) =>
        isOpenPulls(args) ? { status: 1, stdout: "", stderr: "probe" } : fakeGh()(args),
      ),
    }),
  },
  {
    at: "an open pull request with a 250-commit page",
    claimed: false,
    arrange: (stop) => {
      const commit = (n) => ({
        commit: { message: n % 50 === 0 ? "closes #9" : `commit ${n}` },
      });
      return {
        gh: ghStopping(stop, isOpenPulls, async (args) => {
          if (args[0] === "pr" && args[1] === "list") {
            return {
              status: 0,
              stdout: JSON.stringify([
                { number: 42, closingIssuesReferences: [], baseRefName: "main", body: "" },
              ]),
              stderr: "",
            };
          }
          if (args[0] === "repo" && args[1] === "view") {
            return {
              status: 0,
              stdout: JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" } }),
              stderr: "",
            };
          }
          if (args[0] === "api" && String(args[1]).includes("/pulls/42/commits")) {
            const page = Number(new URL(`https://x/${args[1]}`).searchParams.get("page"));
            const count = page < 3 ? 100 : 50;
            return {
              status: 0,
              stdout: JSON.stringify(
                Array.from({ length: count }, (_, i) => commit((page - 1) * 100 + i)),
              ),
              stderr: "",
            };
          }
          return fakeGh()(args);
        }),
      };
    },
  },
  {
    at: "a readable open pull request list",
    claimed: true,
    arrange: (stop) => ({ gh: ghStopping(stop, isOpenPulls, fakeGh()) }),
  },
  {
    at: "a closed issue",
    claimed: false,
    arrange: (stop) => ({ gh: ghStopping(stop, isIssueView, fakeGh({ closed: new Set([1]) })) }),
  },
  {
    at: "a blocked issue",
    claimed: false,
    arrange: (stop) => ({
      gh: ghStopping(stop, isIssueView, fakeGh({ blocked: [{ number: 9, state: "OPEN" }] })),
    }),
  },
  {
    at: "a refused work tree",
    claimed: true,
    arrange: (stop) => ({
      deps: {
        verifyWorkTree: async () => {
          await stop();
          return "the recorded head is not checked out";
        },
      },
    }),
  },
  {
    at: "a needs-owner reconciliation",
    claimed: true,
    arrange: reconciledAs({ status: "needs-owner", reason: "probe" }),
  },
  {
    at: "a merged reconciliation",
    claimed: true,
    arrange: reconciledAs({ status: "succeeded", reason: null, pr: 7 }),
  },
  { at: "a resumed reconciliation", claimed: true, arrange: reconciledAs(resumedDecision()) },
  { at: "a failed setup", claimed: true, arrange: setupExit(1) },
  { at: "a finished setup", claimed: true, arrange: setupExit(0) },
  {
    at: "a spawn error",
    claimed: true,
    arrange: (stop) => ({
      deps: {
        spawn: async () => {
          await stop();
          throw new Error("probe");
        },
      },
    }),
  },
];

// Usefulness: a peer stop survives each launch write before the child spawn. Not redundant: the other stop cases apply at a control read.
test.each(
  stopPoints.flatMap((point) => [
    { ...point, claimState: "kept" },
    { ...point, claimState: "released" },
  ]),
)(
  "a peer stop at $at with a $claimState claim stays stored",
  async ({ arrange, claimed, claimState }) => {
    const notices = [];
    let cleanups = 0;
    let stored;
    try {
      const run = await resumeFailedSetup(async ({ prepared, runsRoot }) => {
        // A queued retry reaches each write. A failed retry returns early at some points.
        await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, status: "queued" }));
        await updateManifest(runsRoot, prepared.id, (value) => ({
          ...value,
          setupRetryIssues: [1],
        }));
        const { gh = fakeGh(), deps = {} } = arrange(async () => {
          await applyStopControl({
            runsRoot,
            manifest: await readManifest(runsRoot, prepared.id),
            item: 1,
            request: {
              kind: "stop",
              reason: "peer stop",
              keepClaim: claimState === "kept",
            },
            initial: await readLoop(runsRoot, prepared.id, 1),
          });
          stored = await readLoop(runsRoot, prepared.id, 1);
        });
        return {
          gh,
          deps: {
            notifier: async (event) => {
              notices.push(event.kind);
              return { spawned: false, ok: true };
            },
            cleanupLoop: async () => {
              cleanups += 1;
              return { removed: false, reason: "test" };
            },
            ...deps,
          },
        };
      });
      expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toMatchObject({
        status: "stopped",
        reason: "peer stop",
        claimState,
      });
      expect(await readLoop(run.runsRoot, run.prepared.id, 1)).toEqual(stored);
      expect((await readManifest(run.runsRoot, run.prepared.id)).completionEpoch).toBeUndefined();
      expect(run.child.calls).toHaveLength(0);
      expect(cleanups).toBe(0);
      expect(notices).not.toContain("decision");
      expect(notices).not.toContain("merge-required");
      expect(await claimOwner(run)).toBe(claimed && claimState === "kept" ? run.prepared.id : null);
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: a lost eligibility write leaves the batch running for its next item. Not redundant: the table holds one item.
test.each([
  { name: "a failed open pull request list", reply: failedPullList },
  { name: "a 250-commit page", reply: fullCommitPage },
])("a peer stop at $name does not pause the next item", async ({ reply }) => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  let lists = 0;
  // Only the first open pull request read, the read of item 1, gets the stop and the bad reply.
  const gh = async (args) => {
    if (isOpenPulls(args)) {
      lists += 1;
      if (lists === 1) await peerStop(prepared, runsRoot);
    }
    return lists === 1 ? reply(args) : fakeGh()(args);
  };
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0].cwd.endsWith("issue-2")).toBe(true);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({ status: "stopped" });
    expect(await readLoop(runsRoot, prepared.id, 2)).toMatchObject({ status: "succeeded" });
    expect((await readManifest(runsRoot, prepared.id)).pauseReason ?? null).toBeNull();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a peer stop during the running write stays stored with and without an interrupt. Not redundant: the table has no interrupt.
test.each([
  { name: "an interrupt", interrupt: true, request: false },
  { name: "no interrupt", interrupt: false, request: false },
  { name: "its request still on disk", interrupt: false, request: true },
])(
  "a peer stop at the last admission flush with $name stays stored",
  async ({ interrupt, request }) => {
    try {
      let stored;
      const run = await resumeFailedSetup(({ prepared, runsRoot, abort }) => {
        controlListHook.current = async () => {
          const loop = await readLoop(runsRoot, prepared.id, 1);
          if (loop?.status !== "running") return;
          await updateLoop(runsRoot, prepared.id, 1, (current) => ({
            ...current,
            status: "stopped",
            reason: "peer stop",
            claimState: "kept",
          }));
          stored = await readLoop(runsRoot, prepared.id, 1);
          if (request) {
            await requestControl(prepared, runsRoot, {
              kind: "stop",
              reason: "peer stop",
              keepClaim: true,
            });
          }
          if (interrupt) abort();
        };
        return {};
      });
      expect(run.child.calls).toHaveLength(0);
      const final = await readLoop(run.runsRoot, run.prepared.id, 1);
      expect(final).toMatchObject({
        status: "stopped",
        reason: "peer stop",
        claimState: "kept",
      });
      expect(final).toEqual(stored);
      expect(await claimOwner(run)).toBe(run.prepared.id);
    } finally {
      controlListHook.current = null;
      await cleanupRepo();
    }
  },
);

const DEAD_PID = 2147483646;
// `owner` gives the claim fields, or null for no claim. `kept` tells if the file stays unchanged.
const claimRows = [
  {
    claim: "an own claim of a dead process",
    owner: (id) => ({ batchId: id, pid: DEAD_PID }),
    kept: false,
  },
  {
    claim: "an own claim of this process",
    owner: (id) => ({ batchId: id, pid: process.pid }),
    kept: false,
  },
  {
    claim: "an own claim of another live process",
    owner: (id) => ({ batchId: id, pid: process.ppid }),
    kept: true,
  },
  {
    claim: "a claim of another batch",
    owner: () => ({ batchId: "other-batch", pid: DEAD_PID }),
    kept: true,
  },
  { claim: "no claim", owner: null, kept: false },
];

// Usefulness: a refused worker model leaves a failed setup retry unchanged and skips a queued one.
test.each([
  {
    name: "a failed setup retry",
    status: "failed",
    expected: { status: "failed", reason: "setup-failed" },
  },
  {
    name: "a queued setup retry",
    status: "queued",
    expected: { status: "skipped", skipReason: "worker-model-unavailable" },
  },
])("$name with a refused worker model writes the right outcome", async ({ status, expected }) => {
  try {
    let before;
    const run = await resumeFailedSetup(async ({ prepared, runsRoot }) => {
      await updateManifest(runsRoot, prepared.id, (value) => ({
        ...value,
        refusedWorkerModels: [null],
      }));
      if (status === "queued") {
        await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, status: "queued" }));
        expect(
          (
            await acquireClaim(runsRoot, prepared.repoKey, 1, {
              batchId: prepared.id,
              pid: DEAD_PID,
              startTime: null,
            })
          ).acquired,
        ).toBe(true);
      }
      before = await readLoop(runsRoot, prepared.id, 1);
      return {};
    });
    expect(run.child.calls).toHaveLength(0);
    const final = await readLoop(run.runsRoot, run.prepared.id, 1);
    if (status === "failed") expect(final).toEqual(before);
    else expect(final).toMatchObject(expected);
    await expect(
      stat(batchPaths(run.runsRoot).claim(run.prepared.repoKey, 1)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a skipped launch leaves no own claim and touches no other claim. Not redundant: the retry cases end failed or queued.
test.each(claimRows)(
  "a closed issue skipped with $claim leaves the right claim file",
  async ({ owner, kept }) => {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    const child = childDouble();
    try {
      const text =
        owner === null
          ? null
          : JSON.stringify({ ...owner(prepared.id), issue: 1, startTime: null });
      if (text !== null) {
        await mkdir(dirname(claimFile), { recursive: true });
        await writeFile(claimFile, text);
      }
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh({ closed: new Set([1]) }),
        deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
      expect(summary.loops[0]).toMatchObject({ status: "skipped", skipReason: "closed" });
      expect(child.calls).toHaveLength(0);
      if (kept) expect(await readFile(claimFile, "utf8")).toBe(text);
      else await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
      // A release with no claim creates no store directory.
      if (text === null)
        await expect(stat(dirname(claimFile))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: a release deletes only the record that it checked. Not redundant: the claim rows change no file during a release.
test("a claim that another process takes during the owner check stays", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = (pid) =>
    JSON.stringify({ batchId: prepared.id, pid, issue: 1, startTime: null });
  try {
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText(DEAD_PID));
    ownerCheckHook.current = async () => {
      ownerCheckHook.current = null;
      await writeFile(claimFile, claimText(process.ppid));
    };
    expect(await releaseOwnClaim(runsRoot, prepared.repoKey, 1, prepared.id)).toBe(false);
    expect(await readFile(claimFile, "utf8")).toBe(claimText(process.ppid));
  } finally {
    ownerCheckHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: a stored peer stop wins over each decision answer write. Not redundant: no other case changes the loop during a decision answer.
test.each([
  { name: "resume", option: "resume" },
  { name: "abandon", option: "abandon" },
  { name: "skip", option: "skip" },
  { name: "no decision", option: null },
])("a peer stop during the decision poll with $name stays stored", async ({ option }) => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: first.spawn, installSignal: false },
    });
    const reason = "a waiting state";
    const decisionId = newDecisionId(prepared.id, 1, 1, reason);
    if (option !== null) {
      await createDecision({
        runsRoot,
        batchId: prepared.id,
        id: decisionId,
        issue: 1,
        attempt: 1,
        reason,
        evidence: reason,
        options: [
          { key: "resume", label: "Resume the loop after the owner resolves the state" },
          { key: "abandon", label: "Stop the loop as failed and keep its work tree" },
          { key: "skip", label: "Stop the loop as skipped and keep its work tree" },
        ],
        recommended: "resume",
      });
    }
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "needs-owner",
      reason,
      decision: option === null ? null : decisionId,
      decisionAnswer: null,
      attempts: 1,
      pid: option === null ? null : process.pid,
      startTime: null,
    }));
    if (option !== null) {
      const answered = await answerDecision({
        runsRoot,
        batchId: prepared.id,
        decisionId,
        option,
      });
      expect(answered.ok).toBe(true);
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        pid: null,
        startTime: null,
      }));
    }
    expect(
      (
        await acquireClaim(runsRoot, prepared.repoKey, 1, {
          batchId: prepared.id,
          pid: DEAD_PID,
          startTime: null,
        })
      ).acquired,
    ).toBe(true);
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      status: "waiting",
      pauseReason: null,
      completionNotified: false,
    }));
    let saved = null;
    lockHook.current = async (file, options, original) => {
      if (saved !== null || !String(file).endsWith("issue-1.resume.lock")) {
        return original(file, options);
      }
      lockHook.current = null;
      await peerStop(prepared, runsRoot);
      saved = await readLoop(runsRoot, prepared.id, 1);
      return original(file, options);
    };
    const resumedChild = childDouble();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumedChild.spawn,
        installSignal: false,
      },
    });
    expect(saved).not.toBeNull();
    expect(await readLoop(runsRoot, prepared.id, 1)).toEqual(saved);
    expect(resumedChild.calls).toHaveLength(0);
    expect(await claimOwner({ runsRoot, prepared })).toBe(prepared.id);
  } finally {
    lockHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: an unreadable process identity keeps a stored peer stop. Not redundant: the other recover cases have no peer stop.
test("a peer stop during an unreadable process identity stays stored", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const notices = [];
  let saved = null;
  let probed = false;
  try {
    await interruptedRun({ prepared, runsRoot, child: childDouble({ hold: true }) });
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "running",
      attempts: 1,
      pid: process.ppid,
      startTime: null,
    }));
    const resumedChild = childDouble();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: async (event) => {
          notices.push(event.kind);
          return { spawned: false, ok: true };
        },
        spawn: resumedChild.spawn,
        installSignal: false,
        processStartTime: async (pid) => {
          if (probed || pid !== process.ppid) return null;
          probed = true;
          await peerStop(prepared, runsRoot);
          saved = await readLoop(runsRoot, prepared.id, 1);
          return null;
        },
      },
    });
    expect(saved).not.toBeNull();
    expect(await readLoop(runsRoot, prepared.id, 1)).toEqual(saved);
    expect(resumedChild.calls).toHaveLength(0);
    expect(notices).not.toContain("decision");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a stored peer stop blocks a task replacement manifest write. Not redundant: the other request cases have no peer stop.
test("a peer stop before a task replacement stays stored", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  let saved = null;
  try {
    await interruptedRun({ prepared, runsRoot, child: childDouble({ hold: true }) });
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "interrupted",
      attempts: 1,
      pid: DEAD_PID,
      startTime: null,
    }));
    const before = await readManifest(runsRoot, prepared.id);
    const beforeText = before.items.find((item) => item.key === 1).taskText;
    await requestControl(prepared, runsRoot, replacement());
    ownerCheckHook.current = async (owner, cache) => {
      if (owner?.pid !== DEAD_PID || cache !== undefined) return;
      ownerCheckHook.current = null;
      await peerStop(prepared, runsRoot);
      saved = await readLoop(runsRoot, prepared.id, 1);
    };
    const resumedChild = childDouble();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumedChild.spawn,
        installSignal: false,
      },
    });
    expect(saved).not.toBeNull();
    expect(await readLoop(runsRoot, prepared.id, 1)).toEqual(saved);
    expect(resumedChild.calls).toHaveLength(0);
    const after = await readManifest(runsRoot, prepared.id);
    expect(after.items.find((item) => item.key === 1).taskText).toBe(beforeText);
    await expect(stat(batchPaths(runsRoot).control(prepared.id, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    ownerCheckHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: a work tree failure releases this batch's dead own claim. Not redundant: the other claim rows hold another cause.
test.each([
  {
    end: "a work tree failure",
    expected: { status: "failed", reason: "work-tree-failed: probe" },
    deps: {
      createWorkTree: async () => {
        throw new Error("probe");
      },
    },
  },
])("a launch that ends with $end leaves no own claim", async ({ expected, deps }) => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  try {
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(
      claimFile,
      JSON.stringify({ batchId: prepared.id, pid: DEAD_PID, issue: 1, startTime: null }),
    );
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        ...deps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject(expected);
    expect(child.calls).toHaveLength(0);
    await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a setup retry launch error still releases its own claim. Not redundant: no other case throws from retry reconciliation.
test("a launch error of a setup retry releases its claim", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 1, isCanceled: false }),
      },
    });
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "queued",
      reason: "setup-failed",
      setupDone: false,
      attempts: 0,
    }));
    await updateManifest(runsRoot, prepared.id, (value) => ({ ...value, status: "running" }));
    let outcome = "ended";
    try {
      await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          spawn: child.spawn,
          installSignal: false,
          reconcileLoop: async () => {
            throw new Error("probe");
          },
        },
      });
    } catch (err) {
      outcome = `rejected: ${err.message}`;
    }
    expect(outcome).toBe("rejected: probe");
    expect(child.calls).toHaveLength(0);
    await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a queued loop that is no setup retry keeps its claim after a launch error. Not redundant: the retry case releases it.
test("a launch error of a queued loop keeps its claim", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const workTree = join(prepared.workTreeRoot, "issue-1");
  try {
    await createBatchStore(
      runsRoot,
      {
        id: prepared.id,
        repo: prepared.repo,
        repoKey: prepared.repoKey,
        createdAt: new Date().toISOString(),
        base: prepared.base,
        workTreeRoot: prepared.workTreeRoot,
        issues: [1],
        items: [item],
        skipped: [],
        status: "running",
        completionNotified: false,
        settings: {
          loops: 1,
          maxSteps: 10,
          taskTemplate: prepared.taskTemplate,
          requireSpecification: false,
          trialMerge: false,
          setupCmd: null,
          setupTimeout: 600,
          testCmd: null,
          testCmdTimeout: null,
          timeout: prepared.timeout,
          reviewerSandbox: null,
          reportFormat: "json",
          workerNoShell: false,
          workerNoBrowser: false,
          noCopyLocalFiles: false,
          roles: prepared.roles,
        },
      },
      [
        {
          ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
          reason: "an earlier state",
          workTree: {
            path: workTree,
            canonicalPath: workTree,
            dev: "1",
            ino: "1",
            branch: `batch/${prepared.id}/1`,
          },
        },
      ],
    );
    let outcome = "ended";
    try {
      await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          spawn: child.spawn,
          installSignal: false,
          reconcileLoop: async () => {
            throw new Error("probe");
          },
        },
      });
    } catch (err) {
      outcome = `rejected: ${err.message}`;
    }
    expect(outcome).toBe("rejected: probe");
    expect(child.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({ status: "queued" });
    expect(await claimOwner({ runsRoot, prepared })).toBe(prepared.id);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a fresh launch skips when another live owner takes the claim after eligibility; the foreign claim stays.
test("a fresh item whose claim is taken after eligibility keeps the foreign claim", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const foreignText = JSON.stringify({
    batchId: "another-batch",
    pid: process.ppid,
    issue: 1,
    startTime: null,
  });
  const child = childDouble();
  try {
    let wrote = false;
    const gh = async (args) => {
      if (!wrote && args[0] === "issue" && args[1] === "view") {
        wrote = true;
        await mkdir(dirname(claimFile), { recursive: true });
        await writeFile(claimFile, foreignText);
      }
      return fakeGh()(args);
    };
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(wrote).toBe(true);
    expect(summary.loops[0]).toMatchObject({ status: "skipped", skipReason: "claimed" });
    expect(child.calls).toHaveLength(0);
    expect(await readFile(claimFile, "utf8")).toBe(foreignText);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resumed recorded attempt ending $end releases its own claim. Not redundant: needs-owner keeps its claim.
test.each([
  { end: "failed", exitCode: 2, expected: { status: "failed", reason: "exit-2" } },
  { end: "succeeded", exitCode: 0, expected: { status: "succeeded" } },
])(
  "a resumed recorded attempt that ends $end releases its claim",
  async ({ exitCode, expected }) => {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    const child = childDouble({ steps: 3, hold: true });
    const controller = new AbortController();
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
      await waitForLaunch(child);
      controller.abort();
      await run;
      const transcript = child.calls[0].transcript;
      const data = JSON.parse(await readFile(transcript, "utf8"));
      await writeFile(transcript, JSON.stringify({ ...data, exitCode }));
      await mkdir(dirname(claimFile), { recursive: true });
      await writeFile(
        claimFile,
        JSON.stringify({ batchId: prepared.id, pid: DEAD_PID, issue: 1, startTime: null }),
      );
      const resumeChild = childDouble();
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          spawn: resumeChild.spawn,
          installSignal: false,
        },
      });
      expect(resumeChild.calls).toHaveLength(0);
      expect(resumed.summary.loops[0]).toMatchObject(expected);
      await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: an unreadable loop record at launch end keeps the own claim. Not redundant: readable ends release it.
test("an unreadable loop record at launch end keeps the own claim", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: DEAD_PID,
    issue: 1,
    startTime: null,
  });
  const child = childDouble();
  try {
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    let corrupted = false;
    requestReadHook.current = async () => {
      if (corrupted) return;
      corrupted = true;
      await writeFile(loopFile, "not json");
    };
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ closed: new Set([1]) }),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(corrupted).toBe(true);
    expect(summary.loops[0]).toMatchObject({ status: "skipped", skipReason: "closed" });
    expect(child.calls).toHaveLength(0);
    expect(await readFile(claimFile, "utf8")).toBe(claimText);
  } finally {
    requestReadHook.current = null;
    await cleanupRepo();
  }
});

const freshManifest = (prepared, items) => ({
  id: prepared.id,
  repo: prepared.repo,
  repoKey: prepared.repoKey,
  createdAt: new Date().toISOString(),
  base: prepared.base,
  workTreeRoot: prepared.workTreeRoot,
  issues: items.map((item) => item.key),
  items,
  skipped: [],
  status: "running",
  completionNotified: false,
  settings: {
    loops: items.length,
    maxSteps: 10,
    taskTemplate: prepared.taskTemplate,
    requireSpecification: false,
    trialMerge: false,
    setupCmd: null,
    setupTimeout: 600,
    testCmd: null,
    testCmdTimeout: null,
    timeout: prepared.timeout,
    reviewerSandbox: null,
    reportFormat: "json",
    workerNoShell: false,
    workerNoBrowser: false,
    noCopyLocalFiles: false,
    roles: prepared.roles,
  },
});

// Usefulness: an answer that loses to a stop keeps the claim. Not redundant: the normal answer releases it.
test.each(["abandon", "skip"])(
  "an answer that loses to a stop keeps the claim for %s",
  async (option) => {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
    const reason = "a waiting state";
    const decisionId = newDecisionId(prepared.id, 1, 1, reason);
    const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    const claimText = JSON.stringify({
      batchId: prepared.id,
      pid: DEAD_PID,
      issue: 1,
      startTime: null,
    });
    try {
      await createDecision({
        runsRoot,
        batchId: prepared.id,
        id: decisionId,
        issue: 1,
        attempt: 1,
        reason,
        evidence: reason,
        options: [
          { key: "resume", label: "Resume the loop" },
          { key: "abandon", label: "Abandon the loop" },
          { key: "skip", label: "Skip the loop" },
        ],
        recommended: "resume",
      });
      await createBatchStore(runsRoot, freshManifest(prepared, [item]), [
        {
          ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
          status: "needs-owner",
          reason,
          decision: decisionId,
          decisionAnswer: null,
          attempts: 1,
          pid: DEAD_PID,
          startTime: null,
        },
      ]);
      await mkdir(dirname(claimFile), { recursive: true });
      await writeFile(claimFile, claimText);
      let stopped = null;
      ownerCheckHook.current = async (owner) => {
        if (owner?.pid !== DEAD_PID) return;
        ownerCheckHook.current = null;
        await applyStopControl({
          runsRoot,
          manifest: await readManifest(runsRoot, prepared.id),
          item: 1,
          request: { kind: "stop", reason: "peer stop", keepClaim: true },
          initial: await readLoop(runsRoot, prepared.id, 1),
        });
        stopped = await readLoop(runsRoot, prepared.id, 1);
      };
      const result = await answerDecision({ runsRoot, batchId: prepared.id, decisionId, option });
      expect(result.ok).toBe(true);
      expect(stopped).not.toBeNull();
      expect(await readLoop(runsRoot, prepared.id, 1)).toEqual(stopped);
      const claimAfter = await readFile(claimFile, "utf8").catch(() => null);
      expect(claimAfter).toBe(claimText);
    } finally {
      ownerCheckHook.current = null;
      await cleanupRepo();
    }
  },
);

// Usefulness: a release request leaves a live foreign claim and its request pending. Not redundant: the retry case releases a dead claim.
test("a release request leaves the claim of another live process", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: process.ppid,
    issue: 1,
    startTime: null,
  });
  const requestFile = batchPaths(runsRoot).control(prepared.id, 1);
  const child = childDouble();
  try {
    await createBatchStore(runsRoot, freshManifest(prepared, [item]), [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
        status: "interrupted",
        reason: "interrupted",
        attempts: 1,
        pid: DEAD_PID,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    await requestControl(prepared, runsRoot, {
      kind: "stop",
      reason: "probe",
      keepClaim: false,
    });
    let outcome = "resolved";
    try {
      await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
    } catch (err) {
      outcome = `rejected: ${err.message}`;
    }
    expect(outcome).toBe("resolved");
    const claimAfter = await readFile(claimFile, "utf8").catch(() => null);
    expect(claimAfter).toBe(claimText);
    expect((await readLoop(runsRoot, prepared.id, 1)).status).not.toBe("stopped");
    expect(
      await stat(requestFile).then(
        () => true,
        () => false,
      ),
    ).toBe(true);
    expect(child.calls).toHaveLength(0);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a loop another process ended releases this supervisor's claim. Not redundant: the stop cases keep their claim.
test("a decision that another process ended releases the claim of this supervisor", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const reason = "a waiting state";
  const decisionId = newDecisionId(prepared.id, 1, 1, reason);
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: process.pid,
    issue: 1,
    startTime: null,
  });
  const child = childDouble();
  let now = 0;
  try {
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decisionId,
      issue: 1,
      attempt: 1,
      reason,
      evidence: reason,
    });
    await createBatchStore(runsRoot, freshManifest(prepared, [item1, item2]), [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        attempts: 1,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "waiting",
        skipReason: "blocked",
        reason: "open blocking issues: 9",
        blockingIssues: [{ number: 9, state: "OPEN" }],
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    controlListHook.current = async () => {
      controlListHook.current = null;
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "failed",
        reason: "peer failed",
        pid: null,
        startTime: null,
      }));
    };
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: async (args) => {
        if (args[0] === "issue" && args[1] === "view" && args.includes("state,blockedBy")) {
          return {
            status: 0,
            stdout: JSON.stringify({ state: "CLOSED", blockedBy: { nodes: [] } }),
            stderr: "",
          };
        }
        return fakeGh()(args);
      },
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        pollIntervalMs: 1,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
    expect(
      await stat(claimFile).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(child.calls).toHaveLength(0);
  } finally {
    controlListHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: a setup retry success with kept cleanup releases its claim. Not redundant: the launch end test lacked succeeded.
test("a setup retry that reconciles a merged pull request with cleanup kept releases its claim", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const child = childDouble();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 1, isCanceled: false }),
      },
    });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        cleanupLoop: async () => ({ removed: false, reason: "the work tree is not clean" }),
        reconcileLoop: async () => ({ status: "succeeded", reason: null, pr: 7 }),
      },
    });
    expect(child.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "succeeded",
      cleanup: { removed: false, reason: "the work tree is not clean" },
    });
    expect(
      await stat(claimFile).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a peer success without cleanup keeps the claim. Not redundant: cleanup later releases it.
test("a peer success without cleanup keeps the claim until cleanup is recorded", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const reason = "a waiting state";
  const decisionId = newDecisionId(prepared.id, 1, 1, reason);
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: DEAD_PID,
    issue: 1,
    startTime: null,
  });
  let now = 0;
  let calls = 0;
  let afterPoll = null;
  try {
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decisionId,
      issue: 1,
      attempt: 1,
      reason,
      evidence: reason,
    });
    await createBatchStore(runsRoot, freshManifest(prepared, [item1, item2]), [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        attempts: 1,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "waiting",
        skipReason: "blocked",
        reason: "open blocking issues: 9",
        blockingIssues: [{ number: 9, state: "OPEN" }],
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    controlListHook.current = async () => {
      calls += 1;
      if (calls === 1) {
        await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
          ...loop,
          status: "succeeded",
          reason: null,
          skipReason: null,
          pid: null,
          startTime: null,
          cleanup: null,
        }));
      } else if (calls === 2) {
        afterPoll = await readFile(claimFile, "utf8").catch(() => null);
        await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
          ...loop,
          cleanup: { removed: false, reason: "test" },
        }));
      }
    };
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: async (args) => {
        if (args[0] === "issue" && args[1] === "view" && args.includes("state,blockedBy")) {
          return {
            status: 0,
            stdout: JSON.stringify({ state: "CLOSED", blockedBy: { nodes: [] } }),
            stderr: "",
          };
        }
        return fakeGh()(args);
      },
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        pollIntervalMs: 1,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
    expect(afterPoll).toBe(claimText);
    expect(
      await stat(claimFile).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  } finally {
    controlListHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: a peer success without cleanup records completed and keeps its claim. Not redundant: recorded cleanup lets the next resume release it.
test("a last poll that reads a peer success without cleanup records completed", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const reason = "a waiting state";
  const decisionId = newDecisionId(prepared.id, 1, 1, reason);
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: DEAD_PID,
    issue: 1,
    startTime: null,
  });
  let now = 0;
  let calls = 0;
  const cleanupCalls = [];
  const child = childDouble();
  try {
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decisionId,
      issue: 1,
      attempt: 1,
      reason,
      evidence: reason,
    });
    await createBatchStore(runsRoot, freshManifest(prepared, [item1, item2]), [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        attempts: 1,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "waiting",
        skipReason: "blocked",
        reason: "open blocking issues: 9",
        blockingIssues: [{ number: 9, state: "OPEN" }],
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    controlListHook.current = async () => {
      calls += 1;
      if (calls === 1) {
        await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
          ...loop,
          status: "succeeded",
          reason: null,
          skipReason: null,
          pid: null,
          startTime: null,
          cleanup: null,
        }));
      }
    };
    const deps = {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      pollIntervalMs: 1,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      cleanupLoop: async ({ loop }) => {
        cleanupCalls.push(loop.issue);
        return { removed: false, reason: "test" };
      },
    };
    const gh = async (args) => {
      if (args[0] === "issue" && args[1] === "view" && args.includes("state,blockedBy")) {
        return {
          status: 0,
          stdout: JSON.stringify({ state: "CLOSED", blockedBy: { nodes: [] } }),
          stderr: "",
        };
      }
      return fakeGh()(args);
    };
    const first = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps,
    });
    expect(first.summary.status).toBe("completed");
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("completed");
    expect(await readFile(claimFile, "utf8")).toBe(claimText);
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      cleanup: { removed: false, reason: "test" },
    }));
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps,
    });
    expect(cleanupCalls).toEqual([]);
    expect(second.summary.status).toBe("completed");
    expect(child.calls).toHaveLength(0);
    await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    controlListHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: a loop taken over and then failed releases the supervisor claim at run end. Not redundant: the pending case stays tracked.
test("a loop a peer took over and then failed releases the claim at run end", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const reason = "a waiting state";
  const decisionId = newDecisionId(prepared.id, 1, 1, reason);
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: process.pid,
    issue: 1,
    startTime: null,
  });
  let now = 0;
  let calls = 0;
  let beforeFailed = null;
  try {
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decisionId,
      issue: 1,
      attempt: 1,
      reason,
      evidence: reason,
    });
    await createBatchStore(runsRoot, freshManifest(prepared, [item1, item2]), [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        attempts: 1,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "waiting",
        skipReason: "blocked",
        reason: "open blocking issues: 9",
        blockingIssues: [{ number: 9, state: "OPEN" }],
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    controlListHook.current = async () => {
      calls += 1;
      if (calls === 1) {
        await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
          ...loop,
          status: "running",
          reason: "peer running",
          pid: null,
          startTime: null,
        }));
      } else if (calls === 2) {
        beforeFailed = await readFile(claimFile, "utf8").catch(() => null);
        await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
          ...loop,
          status: "failed",
          reason: "peer failed",
          pid: null,
          startTime: null,
        }));
      }
    };
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: async (args) => {
        if (args[0] === "issue" && args[1] === "view" && args.includes("state,blockedBy")) {
          return {
            status: 0,
            stdout: JSON.stringify({ state: "CLOSED", blockedBy: { nodes: [] } }),
            stderr: "",
          };
        }
        return fakeGh()(args);
      },
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        pollIntervalMs: 1,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
    expect(beforeFailed).toBe(claimText);
    expect(
      await stat(claimFile).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  } finally {
    controlListHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: an answer beside another live claim keeps the claim text. Not redundant: a dead claim release differs.
test.each([{ option: "abandon" }, { option: "skip" }])(
  "an answer beside another live claim keeps the claim for $option",
  async ({ option }) => {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
    const reason = "a waiting state";
    const decisionId = newDecisionId(prepared.id, 1, 1, reason);
    const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    const claimText = JSON.stringify({
      batchId: prepared.id,
      pid: process.ppid,
      issue: 1,
      startTime: null,
    });
    try {
      await createDecision({
        runsRoot,
        batchId: prepared.id,
        id: decisionId,
        issue: 1,
        attempt: 1,
        reason,
        evidence: reason,
        options: [
          { key: "resume", label: "Resume the loop" },
          { key: "abandon", label: "Abandon the loop" },
          { key: "skip", label: "Skip the loop" },
        ],
        recommended: "resume",
      });
      await createBatchStore(runsRoot, freshManifest(prepared, [item]), [
        {
          ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
          status: "needs-owner",
          reason,
          decision: decisionId,
          decisionAnswer: null,
          attempts: 1,
          pid: null,
          startTime: null,
        },
      ]);
      await mkdir(dirname(claimFile), { recursive: true });
      await writeFile(claimFile, claimText);
      const result = await answerDecision({ runsRoot, batchId: prepared.id, decisionId, option });
      expect(result.ok).toBe(true);
      expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
        status: option === "abandon" ? "failed" : "skipped",
      });
      const claimAfter = await readFile(claimFile, "utf8").catch(() => null);
      expect(claimAfter).toBe(claimText);
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: a live supervisor releases its own claim after a CLI answer. Not redundant: the live claim stays until then.
test.each([
  { name: "at the next poll", answerCall: 1 },
  { name: "after the last poll", answerCall: 4 },
])("a live supervisor releases its own claim after a CLI answer $name", async ({ answerCall }) => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const reason = "a waiting state";
  const decisionId = newDecisionId(prepared.id, 1, 1, reason);
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: process.pid,
    issue: 1,
    startTime: null,
  });
  let now = 0;
  let calls = 0;
  let afterAnswer = null;
  let afterFirstPoll = null;
  try {
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decisionId,
      issue: 1,
      attempt: 1,
      reason,
      evidence: reason,
    });
    await createBatchStore(runsRoot, freshManifest(prepared, [item1, item2]), [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        attempts: 1,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "waiting",
        skipReason: "blocked",
        reason: "open blocking issues: 9",
        blockingIssues: [{ number: 9, state: "OPEN" }],
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    controlListHook.current = async () => {
      calls += 1;
      if (calls === 2 && answerCall === 1) {
        afterFirstPoll = await readFile(claimFile, "utf8").catch(() => null);
      }
      if (calls === answerCall) {
        ownerCheckHook.current = async (owner) => {
          if (owner?.pid === process.pid) owner.pid = process.ppid;
        };
        try {
          const result = await answerDecision({
            runsRoot,
            batchId: prepared.id,
            decisionId,
            option: "abandon",
          });
          expect(result.ok).toBe(true);
        } finally {
          ownerCheckHook.current = null;
        }
        afterAnswer = await readFile(claimFile, "utf8").catch(() => null);
      }
    };
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: async (args) => {
        if (args[0] === "issue" && args[1] === "view" && args.includes("state,blockedBy")) {
          return {
            status: 0,
            stdout: JSON.stringify({ state: "CLOSED", blockedBy: { nodes: [] } }),
            stderr: "",
          };
        }
        return fakeGh()(args);
      },
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        pollIntervalMs: 1,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
    expect(afterAnswer).toBe(claimText);
    if (answerCall === 1) expect(afterFirstPoll).toBeNull();
    expect(
      await stat(claimFile).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  } finally {
    controlListHook.current = null;
    ownerCheckHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: a resume answer after the last poll leaves the batch waiting. Not redundant: abandon changes status.
test("a CLI resume answer after the last poll leaves the batch waiting", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const reason = "a waiting state";
  const decisionId = newDecisionId(prepared.id, 1, 1, reason);
  let now = 0;
  let calls = 0;
  try {
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decisionId,
      issue: 1,
      attempt: 1,
      reason,
      evidence: reason,
    });
    await createBatchStore(runsRoot, freshManifest(prepared, [item1, item2]), [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        attempts: 1,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "waiting",
        skipReason: "blocked",
        reason: "open blocking issues: 9",
        blockingIssues: [{ number: 9, state: "OPEN" }],
        pid: null,
        startTime: null,
      },
    ]);
    controlListHook.current = async () => {
      calls += 1;
      if (calls === 4) {
        const result = await answerDecision({
          runsRoot,
          batchId: prepared.id,
          decisionId,
          option: "resume",
        });
        expect(result.ok).toBe(true);
      }
    };
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: async (args) => {
        if (args[0] === "issue" && args[1] === "view" && args.includes("state,blockedBy")) {
          return {
            status: 0,
            stdout: JSON.stringify({ state: "CLOSED", blockedBy: { nodes: [] } }),
            stderr: "",
          };
        }
        return fakeGh()(args);
      },
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        pollIntervalMs: 1,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
    expect(resumed.summary.status).toBe("waiting");
  } finally {
    controlListHook.current = null;
    await cleanupRepo();
  }
});

// Usefulness: a peer terminal record before the lock-skip refresh releases its ended claim. Not redundant: a kept lock pauses.
test.each([
  {
    name: "skipped",
    patch: { status: "skipped", skipReason: "closed", reason: "the issue state is CLOSED" },
    expected: "completed",
  },
  {
    name: "failed",
    patch: { status: "failed", reason: "exit-2", skipReason: null },
    expected: "failed",
  },
  {
    name: "succeeded",
    patch: { status: "succeeded", reason: null, skipReason: null, cleanup: { removed: true } },
    expected: "completed",
  },
])(
  "a peer $name record before the lock-skip refresh releases its ended loop claim",
  async ({ patch, expected }) => {
    let peerStep = null;
    const statLoopLock = async (file) => {
      if (peerStep !== null) {
        const step = peerStep;
        peerStep = null;
        await step();
      }
      return stat(file);
    };
    await withHeldLoopLock(
      { status: "interrupted", statLoopLock },
      async ({ run, releaseOnce, holding, runsRoot, prepared }) => {
        const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
        const claimText = JSON.stringify({
          batchId: prepared.id,
          pid: DEAD_PID,
          issue: 1,
          startTime: null,
        });
        await mkdir(dirname(claimFile), { recursive: true });
        await writeFile(claimFile, claimText);
        peerStep = async () => {
          await releaseOnce();
          await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
            ...loop,
            ...patch,
            attempts: 1,
            pid: null,
            startTime: null,
          }));
        };
        for (const pending of holding.pending) pending.resolve({ exitCode: 0 });
        const resumed = await run;
        expect(resumed.summary.status).toBe(expected);
        expect(resumed.exitCode).toBe(expected === "completed" ? 0 : 1);
        await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
      },
    );
  },
);

// Usefulness: a resume of an ended batch releases a dead ended-loop claim. Not redundant: a live holder keeps it.
test.each([
  {
    status: "completed",
    patch: { status: "succeeded", reason: null, skipReason: null, cleanup: { removed: true } },
  },
  {
    status: "failed",
    patch: { status: "failed", reason: "exit-2", skipReason: null, cleanup: null },
  },
])(
  "a resume of an ended $status batch releases a dead ended-loop claim",
  async ({ status, patch }) => {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
    const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    const claimText = JSON.stringify({
      batchId: prepared.id,
      pid: DEAD_PID,
      issue: 1,
      startTime: null,
    });
    const child = childDouble();
    try {
      const manifest = freshManifest(prepared, [item]);
      manifest.status = status;
      manifest.completionNotified = true;
      await createBatchStore(runsRoot, manifest, [
        {
          ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
          ...patch,
          attempts: 1,
          pid: null,
          startTime: null,
        },
      ]);
      await mkdir(dirname(claimFile), { recursive: true });
      await writeFile(claimFile, claimText);
      const manifestBefore = await readManifest(runsRoot, prepared.id);
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
      expect(resumed.summary.status).toBe(status);
      expect(await readManifest(runsRoot, prepared.id)).toEqual(manifestBefore);
      expect(child.calls).toHaveLength(0);
      await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: a resume of an ended batch with no claim creates no claims directory. Not redundant: a dead claim is removed.
test("a resume of an ended batch with no claim creates no claims directory", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const child = childDouble();
  try {
    const manifest = freshManifest(prepared, [item]);
    manifest.status = "completed";
    manifest.completionNotified = true;
    await createBatchStore(runsRoot, manifest, [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
        status: "succeeded",
        reason: null,
        skipReason: null,
        cleanup: { removed: true },
        attempts: 1,
        pid: null,
        startTime: null,
      },
    ]);
    const manifestBefore = await readManifest(runsRoot, prepared.id);
    await expect(stat(batchPaths(runsRoot).claims)).rejects.toMatchObject({ code: "ENOENT" });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(await readManifest(runsRoot, prepared.id)).toEqual(manifestBefore);
    expect(child.calls).toHaveLength(0);
    await expect(stat(batchPaths(runsRoot).claims)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an ended batch that starts cleanup also releases an ended loop claim. Not redundant: cleanup also removes its own loop claim.
test("a resume that cleans a succeeded loop sweeps an ended loop claim", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: DEAD_PID,
    issue: 1,
    startTime: null,
  });
  const cleanupCalls = [];
  const child = childDouble();
  try {
    const manifest = freshManifest(prepared, [item1, item2]);
    manifest.status = "failed";
    await createBatchStore(runsRoot, manifest, [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "succeeded",
        reason: null,
        skipReason: null,
        cleanup: { removed: true },
        attempts: 1,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "succeeded",
        reason: null,
        skipReason: null,
        cleanup: null,
        attempts: 1,
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        cleanupLoop: async ({ loop }) => {
          cleanupCalls.push(loop.issue);
          return { removed: false, reason: "test" };
        },
      },
    });
    expect(cleanupCalls).toEqual([2]);
    expect(resumed.summary.status).toBe("completed");
    expect(child.calls).toHaveLength(0);
    await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a launch branch plan refusal releases an inherited claim. Not redundant: the start check skips before a claim.
test("a pull request branch plan refusal during launch releases an inherited claim", async () => {
  const item = {
    kind: "pr",
    number: 5,
    key: "pr-5",
    mode: "review-first",
    task: null,
    head: "pr-head",
    headRefName: "fix-5",
    foreign: false,
  };
  const prepared = await waitPrepared([], { items: [item], loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, "pr-5");
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: DEAD_PID,
    issue: "pr-5",
    startTime: null,
  });
  const child = childDouble();
  const planCalls = [];
  const gh = (args) => {
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.some((arg) => typeof arg === "string" && arg.startsWith("state,headRefOid"))
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({
          state: "OPEN",
          headRefOid: "pr-head",
          headRefName: "fix-5",
          isCrossRepository: false,
        }),
        stderr: "",
      };
    }
    return fakeGh()(args);
  };
  try {
    await createBatchStore(runsRoot, freshManifest(prepared, [item]), [
      queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        planPrWorkTree: async (request) => {
          planCalls.push(request);
          const error = new Error("pull request 5 head moved");
          error.code = "pr-head-moved";
          throw error;
        },
      },
    });
    expect(planCalls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "skipped", skipReason: "pr-head-moved" });
    expect(child.calls).toHaveLength(0);
    expect(
      await stat(claimFile).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resume releases an ended loop claim left after the last sweep. Not redundant: a live holder keeps the claim.
test.each([
  { name: "skip", status: "skipped", reason: "the owner stopped the loop", expected: "completed" },
  { name: "abandon", status: "failed", reason: "owner-abandoned", expected: "failed" },
])(
  "a resume releases the claim left after the last sweep for $name",
  async ({ status, reason, expected }) => {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
    const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    const claimText = JSON.stringify({
      batchId: prepared.id,
      pid: DEAD_PID,
      issue: 1,
      startTime: null,
    });
    const child = childDouble();
    try {
      const manifest = freshManifest(prepared, [item]);
      manifest.status = "waiting";
      await createBatchStore(runsRoot, manifest, [
        {
          ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
          status,
          reason,
          skipReason: status === "skipped" ? "owner-skipped" : null,
          attempts: 1,
          pid: null,
          startTime: null,
        },
      ]);
      await mkdir(dirname(claimFile), { recursive: true });
      await writeFile(claimFile, claimText);
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
      expect(resumed.summary.status).toBe(expected);
      expect(child.calls).toHaveLength(0);
      await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: a resume leaves a live other-process claim byte-identical and warns once. Not redundant: a dead claim releases.
test("a resume keeps an ended loop claim held by another live process", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: process.ppid,
    issue: 1,
    startTime: null,
  });
  const child = childDouble();
  try {
    const manifest = freshManifest(prepared, [item]);
    manifest.status = "waiting";
    await createBatchStore(runsRoot, manifest, [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
        status: "skipped",
        skipReason: "closed",
        reason: "the issue state is CLOSED",
        attempts: 1,
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    const stderrLines = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((line) => {
      stderrLines.push(String(line));
    });
    let first;
    try {
      first = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
    } finally {
      errorSpy.mockRestore();
    }
    expect(first.summary.status).toBe("completed");
    const stored = await readManifest(runsRoot, prepared.id);
    expect(stored.status).toBe("completed");
    expect(await readFile(claimFile, "utf8")).toBe(claimText);
    const heldWarnings = stderrLines.filter(
      (line) =>
        line.includes("[agent-loop] warn:") &&
        line.includes("issue 1") &&
        line.includes("later batch resume"),
    );
    expect(heldWarnings).toHaveLength(1);
    const deadText = JSON.stringify({
      batchId: prepared.id,
      pid: DEAD_PID,
      issue: 1,
      startTime: null,
    });
    await writeFile(claimFile, deadText);
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(second.summary.status).toBe("completed");
    expect(child.calls).toHaveLength(0);
    await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a live ended-loop claim beside a needs-owner loop leaves the batch waiting. Not redundant: no pause rule applies.
test("an ended live claim beside a needs-owner loop keeps the batch waiting", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const reason = "a waiting state";
  const decisionId = newDecisionId(prepared.id, 2, 1, reason);
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: process.ppid,
    issue: 1,
    startTime: null,
  });
  const child = childDouble();
  try {
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decisionId,
      issue: 2,
      attempt: 1,
      reason,
      evidence: reason,
    });
    const manifest = freshManifest(prepared, [item1, item2]);
    manifest.status = "waiting";
    await createBatchStore(runsRoot, manifest, [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "skipped",
        skipReason: "closed",
        reason: "the issue state is CLOSED",
        attempts: 1,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        attempts: 1,
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(resumed.summary.status).toBe("waiting");
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("waiting");
    expect(await readFile(claimFile, "utf8")).toBe(claimText);
    expect(child.calls).toHaveLength(0);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a setup retry that marks a failed batch running sweeps an ended loop claim. Not redundant: no setup-retry start path covers this.
test("a failed batch setup retry sweeps an ended loop claim at its end", async () => {
  const prepared = await waitPrepared([1, 2], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 2);
  const claimText = JSON.stringify({
    batchId: prepared.id,
    pid: DEAD_PID,
    issue: 2,
    startTime: null,
  });
  const child = childDouble();
  try {
    const manifest = freshManifest(prepared, [item1, item2]);
    manifest.status = "failed";
    await createBatchStore(runsRoot, manifest, [
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item1, 10),
        status: "failed",
        reason: "setup-failed",
        setupDone: false,
        attempts: 0,
        pid: null,
        startTime: null,
      },
      {
        ...queuedLoop(batchPaths(runsRoot), prepared.id, item2, 10),
        status: "skipped",
        skipReason: "closed",
        reason: "the issue state is CLOSED",
        attempts: 1,
        pid: null,
        startTime: null,
      },
    ]);
    await mkdir(dirname(claimFile), { recursive: true });
    await writeFile(claimFile, claimText);
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        execBounded: async () => ({ exitCode: 0, isCanceled: false }),
      },
    });
    expect(child.calls).toHaveLength(1);
    expect(resumed.summary.status).toBe("completed");
    await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

const taskAt = (task, day) => ({
  kind: "set-task",
  task,
  source: { kind: "inline", name: null, at: `2026-01-0${day}T00:00:00.000Z` },
});

// Stands in for another resume that applies and consumes a `set-task` request with no relaunch.
const peerTask = async (prepared, runsRoot, item, request) =>
  applyTaskControl({
    runsRoot,
    manifest: await readManifest(runsRoot, prepared.id),
    item,
    request,
    initial: await readLoop(runsRoot, prepared.id, item),
  });

const prRetry = () => {
  const view = { state: "OPEN", headRefOid: "pr-head", headRefName: "fix-5" };
  return {
    item: {
      kind: "pr",
      number: 5,
      key: "pr-5",
      mode: "review-first",
      task: null,
      head: "pr-head",
      headRefName: "fix-5",
      foreign: false,
    },
    itemDeps: {
      git: scriptedGitReads(),
      planPrWorkTree: async () => ({ fetched: "pr-head", localHead: null }),
    },
    itemGh: (args) =>
      args[0] === "pr" && args[1] === "view"
        ? { status: 0, stdout: JSON.stringify(view), stderr: "" }
        : fakeGh()(args),
  };
};

const taskRetry = () => ({
  item: {
    kind: "task",
    number: null,
    key: "task-b",
    text: "do it",
    mode: "work-first",
    task: null,
  },
});

// Usefulness: a replacement that another resume applies keeps the claim. Not redundant: only this case changes the task of a setup retry.
test.each([
  { name: "an issue", key: 1 },
  { name: "a pull request", key: "pr-5", fixture: prRetry },
  { name: "a task item", key: "task-b", fixture: taskRetry },
  { name: "an issue with the same task text", key: 1, held: "Replacement task." },
])(
  "a task replacement of $name that another resume applies keeps the claim",
  async ({ key, fixture, held }) => {
    const request = taskAt("Replacement task.", 2);
    try {
      const run = await resumeFailedSetup(async ({ prepared, runsRoot, abort }) => {
        // A control pass drops a request for a `failed` loop, so the held task goes to the record.
        if (held !== undefined) await peerTask(prepared, runsRoot, key, taskAt(held, 1));
        return {
          deps: {
            execBounded: async () => {
              atRequestRead(() => peerTask(prepared, runsRoot, key, request));
              setImmediate(abort);
              return setupOk();
            },
          },
        };
      }, fixture?.());
      expect(run.child.calls).toHaveLength(0);
      expect(await readLoop(run.runsRoot, run.prepared.id, key)).toMatchObject({
        status: "queued",
        reason: "setup-failed",
        setupDone: true,
        taskText: "Replacement task.",
        taskSource: request.source,
      });
      expect(await claimOwner(run, key)).toBe(run.prepared.id);

      await endClaimOwner(run.claimFile);
      expect(await resumeAgain(run)).toMatchObject({
        setups: 0,
        children: 1,
        args: expect.arrayContaining([expect.stringContaining("Replacement task.")]),
        loop: { status: "succeeded" },
      });
    } finally {
      requestReadHook.current = null;
      await cleanupRepo();
    }
  },
);

// Usefulness: an unread loop record keeps the claim. Not redundant: the other releases read the record.
test("a release that cannot read the loop record keeps the claim", async () => {
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => lines.push(String(line)));
  try {
    const run = await interruptedAfterSetup((prepared, runsRoot) =>
      atRequestRead(() => writeFile(batchPaths(runsRoot).loop(prepared.id, 1), "not json")),
    );
    expect(await claimOwner(run)).toBe(run.prepared.id);
    expect(lines.join("\n")).toContain("the loop record could not be read");
  } finally {
    requestReadHook.current = null;
    spy.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: only an interrupt keeps the stored reason of a queued setup retry. Not redundant: the other interrupts come after the eligibility reads.
test.each([
  {
    read: "open pull request list",
    matches: isOpenPulls,
    failed: { status: "queued", reason: "eligibility-unverified" },
    expectedStatus: "paused",
  },
  {
    read: "issue state",
    matches: isIssueView,
    failed: { status: "skipped", skipReason: "eligibility-unverified" },
    expectedStatus: "completed",
  },
])(
  "a failed $read read of a queued setup retry changes its reason only without an interrupt",
  async ({ matches, failed, expectedStatus }) => {
    for (const interrupted of [true, false]) {
      try {
        const run = await resumeFailedSetup(async ({ prepared, runsRoot, abort }) => {
          await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, status: "queued" }));
          await updateManifest(runsRoot, prepared.id, (value) => ({
            ...value,
            status: "interrupted",
          }));
          return {
            gh: async (args) => {
              if (!matches(args)) return fakeGh()(args);
              if (interrupted) abort();
              return { status: 1, stdout: "", stderr: "probe" };
            },
          };
        });
        const loop = await readLoop(run.runsRoot, run.prepared.id, 1);
        expect(loop).toMatchObject(
          interrupted ? { status: "queued", reason: "setup-failed" } : failed,
        );
        expect(run.summary.status).toBe(interrupted ? "interrupted" : expectedStatus);
        expect(run.child.calls).toHaveLength(0);
        expect(await claimOwner(run)).toBeNull();
      } finally {
        await cleanupRepo();
      }
    }
  },
);

// Usefulness: a closed issue leaves a setup retry untouched, with no
// checkpoint write, no manifest write, and the failed exit code. Not redundant: no other test
// closes the issue before a retry.
test("a closed issue leaves a setup retry untouched and writes nothing", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const setupCalls = [];
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 1, isCanceled: false }),
      },
    });
    const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
    const manifestFile = batchPaths(runsRoot).manifest(prepared.id);
    const beforeCheckpoint = await stat(checkpoint, { bigint: true });
    const beforeManifest = await stat(manifestFile, { bigint: true });
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ closed: new Set([1]) }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async (file, args, options) => {
          setupCalls.push({ file, args, cwd: options.cwd });
          return { exitCode: 0, isCanceled: false };
        },
        spawn: child.spawn,
      },
    });
    expect(setupCalls).toHaveLength(0);
    expect(child.calls).toHaveLength(0);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.status).toBe("failed");
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "setup-failed",
      attempts: 0,
    });
    expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(beforeCheckpoint.mtimeNs);
    expect((await stat(manifestFile, { bigint: true })).mtimeNs).toBe(beforeManifest.mtimeNs);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a retry that cannot use its kept work tree leaves the failed loop and its report
// untouched, releases the retry claim, and writes nothing. Not redundant: it covers the work-tree
// verification error path beside the eligibility refusal.
test("a retry that cannot use its kept work tree writes nothing", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const setupCalls = [];
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 1, isCanceled: false }),
      },
    });
    const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
    const manifestFile = batchPaths(runsRoot).manifest(prepared.id);
    const beforeCheckpoint = await stat(checkpoint, { bigint: true });
    const beforeManifest = await stat(manifestFile, { bigint: true });
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        verifyWorkTree: async () => "the recorded work tree is missing",
        execBounded: async (file, args, options) => {
          setupCalls.push({ file, args, cwd: options.cwd });
          return { exitCode: 0, isCanceled: false };
        },
        spawn: child.spawn,
      },
    });
    expect(setupCalls).toHaveLength(0);
    expect(child.calls).toHaveLength(0);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.status).toBe("failed");
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "setup-failed",
      attempts: 0,
    });
    expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(beforeCheckpoint.mtimeNs);
    expect((await stat(manifestFile, { bigint: true })).mtimeNs).toBe(beforeManifest.mtimeNs);
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a queued setup retry that finds a closed issue follows the fresh-launch skip
// result instead of staying queued. Not redundant: it covers the crash-during-re-setup state.
test("a queued setup retry on a closed issue follows the fresh-launch skip", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        execBounded: async () => ({ exitCode: 1, isCanceled: false }),
      },
    });
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "queued",
      reason: "setup-failed",
      setupDone: false,
      attempts: 0,
    }));
    await updateManifest(runsRoot, prepared.id, (value) => ({ ...value, status: "running" }));

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ closed: new Set([1]) }),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    expect(resumed.exitCode).toBe(0);
    expect(resumed.summary.status).toBe("completed");
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "skipped",
      skipReason: "closed",
    });
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("completed");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: the fresh-launch path at the crash after its launch checkpoint and before the child
// spawns stops as unverified-steps on the next resume. This is the main comparison for finding 1,
// not a retry fix.
test("a fresh launch crash after the launch checkpoint stops as unverified-steps", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ pr: 11 }).spawn,
        installSignal: false,
      },
    });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    await removePath(loop.transcript);
    await updateLoop(runsRoot, prepared.id, 1, (current) => ({
      ...current,
      status: "running",
      reason: null,
      setupDone: true,
      attempts: 1,
      pid: null,
      startTime: null,
    }));
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "unverified-steps",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the fresh-launch path after a crash during setup leaves a queued loop, and a later
// resume with a closed issue skips it and reports completed. This is the main comparison for
// finding 2, not a retry fix.
test("a fresh launch crash during setup follows the closed-issue skip", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const setupStarted = deferred();
  const controller = new AbortController();
  try {
    const running = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        signal: controller.signal,
        execBounded: async (file, args, options) => {
          setupStarted.resolve();
          await new Promise((resolve) => {
            if (options.signal?.aborted) {
              resolve();
              return;
            }
            options.signal?.addEventListener("abort", resolve, { once: true });
          });
          return { exitCode: 130, isCanceled: true };
        },
        spawn: childDouble().spawn,
      },
    });
    await setupStarted.promise;
    controller.abort();
    await running;
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "queued",
      reason: null,
      setupDone: false,
      attempts: 0,
    });

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ closed: new Set([1]) }),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    expect(resumed.exitCode).toBe(0);
    expect(resumed.summary.status).toBe("completed");
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "skipped",
      skipReason: "closed",
    });
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("completed");
  } finally {
    await cleanupRepo(repo);
  }
});

// The scripted Git reads of the clean-and-pushed check that the main work tree change stop runs.
// Each call is recorded, so a case proves which work tree path, repository, and ref the batch read.
function scriptedGitReads({ status = "", head = "c0ffee", remote = "c0ffee", reads = [] } = {}) {
  return async (args, cwd) => {
    reads.push({ args, cwd });
    if (args[0] === "status") return { exitCode: 0, stdout: status, stderr: "" };
    if (args[0] === "rev-parse") return { exitCode: 0, stdout: head, stderr: "" };
    if (args[0] === "ls-remote") {
      return remote === null
        ? { exitCode: 2, stdout: "", stderr: "" }
        : { exitCode: 0, stdout: `${remote}\t${args[3]}`, stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
  };
}

/** The child double of an attempt that the main work tree change stopped. */
function mainWorkTreeAbort(overrides = {}) {
  return childDouble({
    exitCode: 1,
    steps: 3,
    abort: "The main work tree changed.",
    mainWorkTreeChanged: [".mcp.json"],
    ...overrides,
  });
}

// Usefulness: an aborted attempt whose last worker envelope reports a changed main work tree stops
// the loop as needs-owner with the resume and abandon decision, keeps its claim and work tree, and
// names the changed paths only. Not redundant: no other test offers this decision.
test("a main work tree change stop offers the resume and abandon decision", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const reads = [];
  const workTree = join(prepared.workTreeRoot, "issue-1");
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads({ reads }),
        notifier: noNotify,
        spawn: mainWorkTreeAbort().spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(1);
    expect(summary.status).toBe("waiting");
    expect(summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
    });
    expect(summary.loops[0].workTree).toBe(workTree);
    expect((await stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).isFile()).toBe(true);
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const decision = await readDecision(runsRoot, prepared.id, loop.decision);
    expect(decision.ok).toBe(true);
    expect(decision.decision.reason).toBe("main-work-tree-changed");
    expect(decision.decision.options.map((option) => option.key)).toEqual(["resume", "abandon"]);
    expect(decision.decision.recommended).toBe("resume");
    expect(decision.decision.evidence).toContain(".mcp.json");
    const statusRead = reads.find((entry) => entry.args[0] === "status");
    expect(statusRead.args).toEqual(["status", "--porcelain", "--untracked-files=all"]);
    expect(statusRead.cwd).toBe(workTree);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a no-route worker envelope that also reports a changed main work tree stops as
// needs-owner before the no-route fallback, on the live path and on a resume with no answer, and
// no fallback child starts.
test("a no-route turn with a main work tree change stops as needs-owner before the fallback", async () => {
  const prepared = await waitPrepared([1], { fallbackWorkerModel: "p/m2" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const reads = [];
  const stopped = mainWorkTreeAbort({
    steps: 0,
    mainWorkTreeChanged: null,
    workerNoRoute: true,
    noRouteMainWorkTreeChanged: [".mcp.json"],
  });
  try {
    const first = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads({ reads }),
        notifier: noNotify,
        spawn: stopped.spawn,
        installSignal: false,
      },
    });
    expect(stopped.calls).toHaveLength(1);
    expect(first.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
    });
    const resumedChild = childDouble({ exitCode: 0 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: resumedChild.spawn,
        installSignal: false,
      },
    });
    expect(resumedChild.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the owner answer resume continues the same transcript on the same work tree with the
// remaining steps, which is the abort-then-resume path of the issue. Not redundant: no other test
// resumes this stop.
test("the owner resume continues the main work tree change on the same transcript", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = mainWorkTreeAbort();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
      },
    });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: loop.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const resumedChild = childDouble({ steps: 2 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn: resumedChild.spawn,
        installSignal: false,
      },
    });
    expect(resumedChild.calls).toHaveLength(1);
    const args = resumedChild.calls[0].args;
    expect(valueAfter(args, "--continue-from")).toBe(first.calls[0].transcript);
    expect(valueAfter(args, "--max-steps")).toBe("7");
    expect(resumedChild.calls[0].cwd).toBe(join(prepared.workTreeRoot, "issue-1"));
    expect(resumed.summary.loops[0].status).toBe("succeeded");
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the owner answer abandon keeps the failing state, the work tree, and the branch, so
// the work stays for the owner. Not redundant: no other test abandons this stop.
test("the owner abandon of a main work tree change keeps the failed work tree", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = mainWorkTreeAbort();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
      },
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "abandon",
    });
    expect(answered.ok).toBe(true);
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(0);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.status).toBe("failed");
    expect(loop.reason).toBe("aborted");
    expect(loop.workTree.path).toBe(join(prepared.workTreeRoot, "issue-1"));
    expect(loop.branch).toBe(stopped.branch);
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a dirty or untracked-only work tree keeps the aborted failure, because the owner
// decision is offered only with a clean work tree read. Not redundant: no other case covers the
// clean clause.
test("a dirty or untracked-only work tree keeps the aborted failure", async () => {
  for (const status of [" M src/app.mjs\n", "?? note.md\n"]) {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    try {
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads({ status }),
          notifier: noNotify,
          spawn: mainWorkTreeAbort().spawn,
          installSignal: false,
        },
      });
      expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
      expect((await readLoop(runsRoot, prepared.id, 1)).decision).toBeNull();
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: a local head that the remote branch does not hold, and an absent remote branch, both
// keep the aborted failure. Not redundant: no other case reads the pushed proof of this stop.
test("an unpushed or absent branch keeps the aborted failure", async () => {
  for (const remote of ["d".repeat(40), null]) {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    try {
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads({ remote }),
          notifier: noNotify,
          spawn: mainWorkTreeAbort().spawn,
          installSignal: false,
        },
      });
      expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
      expect((await readLoop(runsRoot, prepared.id, 1)).decision).toBeNull();
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: a worker result that carries both refusedModel and a main work tree change takes
// the owner stop before the worker fallback, with or without a usable fallback, and the manifest
// holds the refused model. Not redundant: no other test combines the two fields.
test("a refused worker result with a main work tree change stops before the fallback", async () => {
  for (const fallbackWorkerModel of ["p/m2", undefined]) {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      worker: "opencode",
      workerModel: "p/m1",
      ...(fallbackWorkerModel === undefined ? {} : { fallbackWorkerModel }),
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const stopped = mainWorkTreeAbort({
      steps: 2,
      workerRefusalModel: "p/m1",
      refusalMainWorkTreeChanged: [".mcp.json"],
    });
    try {
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads(),
          notifier: noNotify,
          spawn: stopped.spawn,
          installSignal: false,
        },
      });
      expect(stopped.calls).toHaveLength(1);
      expect(summary.loops[0]).toMatchObject({
        status: "needs-owner",
        reason: "main-work-tree-changed",
      });
      expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toEqual(["p/m1"]);
    } finally {
      await cleanupRepo(repo);
    }
  }
});

// Usefulness: when the clean-and-pushed gate refuses the stop of a refused worker result with a
// main work tree change, the loop keeps the aborted failure and starts no fallback child, while
// the manifest still holds the refused model. Not redundant: no other test covers this gate for a
// refused result.
test("a refused worker result with a main work tree change keeps the aborted failure when the gate refuses", async () => {
  for (const reads of [{ status: " M src/app.mjs\n" }, { remote: "d".repeat(40) }]) {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      worker: "opencode",
      workerModel: "p/m1",
      fallbackWorkerModel: "p/m2",
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const stopped = mainWorkTreeAbort({
      steps: 2,
      workerRefusalModel: "p/m1",
      refusalMainWorkTreeChanged: [".mcp.json"],
    });
    try {
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads(reads),
          notifier: noNotify,
          spawn: stopped.spawn,
          installSignal: false,
        },
      });
      expect(stopped.calls).toHaveLength(1);
      expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
      expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toEqual(["p/m1"]);
    } finally {
      await cleanupRepo(repo);
    }
  }
});

// Usefulness: the check reads the work tree path that the checkpoint recorded, without resolving or
// rewriting it, so a Windows 8.3 short temporary name and a macOS resolved /private/var path both
// reach Git as recorded. Not redundant: no other case compares a recorded work tree path.
const LIVE_HOLDER = async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }];

// Requirement: a stop before the attempt keeps the main work tree answer (issue #2683). No other test stops an answered continuation.
test.each([
  [
    "a live holder",
    false,
    { readProcessCommands: LIVE_HOLDER },
    null,
    "process 4242 holds a role session of this loop",
    "",
  ],
  ["a damaged claim file", true, {}, "{", "the claim could not be read", ""],
  [
    "a failed claim read at admission",
    true,
    {
      readClaim: async () => {
        throw new Error("EIO");
      },
    },
    null,
    "the claim is not held by this batch",
    "",
  ],
  [
    "a live holder and a later dirty work tree",
    false,
    { readProcessCommands: LIVE_HOLDER },
    null,
    "process 4242 holds a role session of this loop",
    " M src/app.mjs\n",
  ],
])(
  "%s after an answered main work tree change keeps the answer",
  async (_, refusedModel, stopDeps, claimText, reason, laterStatus) => {
    const repo = await batchRepo();
    const prepared = await preparedFor(
      repo,
      [1],
      refusedModel ? { worker: "opencode", workerModel: "p/m1", fallbackWorkerModel: "p/m2" } : {},
    );
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const run = (child, { resume = true, git = scriptedGitReads(), ...deps } = {}) =>
      runBatch({
        prepared: { ...prepared, resume },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git,
          notifier: noNotify,
          spawn: child.spawn,
          installSignal: false,
          readProcessCommands: async () => [],
          ...deps,
        },
      });
    const answer = async () => {
      const { decision } = await readLoop(runsRoot, prepared.id, 1);
      const answered = await answerDecision({
        runsRoot,
        batchId: prepared.id,
        decisionId: decision,
        option: "resume",
      });
      expect(answered.ok).toBe(true);
    };
    try {
      await run(
        mainWorkTreeAbort(
          refusedModel
            ? { steps: 2, workerRefusalModel: "p/m1", refusalMainWorkTreeChanged: [".mcp.json"] }
            : {
                roles: {
                  orchestrator: { kind: "codex" },
                  worker: { kind: "claude", sessionId: WORKER_SESSION },
                  reviewer: { kind: "codex" },
                },
              },
        ),
        { resume: false },
      );
      expect((await readLoop(runsRoot, prepared.id, 1)).reason).toBe("main-work-tree-changed");
      await answer();

      const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
      const own = await readFile(claimFile, "utf8");
      if (claimText !== null) await writeFile(claimFile, claimText);
      const stopped = childDouble();
      await run(stopped, stopDeps);
      expect(stopped.calls).toHaveLength(0);
      expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
        status: "needs-owner",
        reason,
        attempts: 1,
      });
      await writeFile(claimFile, own);
      await answer();

      const resumed = childDouble();
      await run(resumed, { git: scriptedGitReads({ status: laterStatus }) });
      const last = await readLoop(runsRoot, prepared.id, 1);
      // The clean and pushed gate still runs with a kept answer.
      if (laterStatus !== "") {
        expect(resumed.calls).toHaveLength(0);
        expect(last).toMatchObject({ status: "failed", reason: "aborted" });
        return;
      }
      expect(resumed.calls).toHaveLength(1);
      if (refusedModel) expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m2");
      expect(last.attempts).toBe(2);
      expect(last.stoppedContinuation ?? null).toBeNull();
    } finally {
      await cleanupRepo(repo);
    }
  },
);

// Requirement: a main work tree answer record without an attempt keeps main resume behavior.
test("a main work tree answer record without an attempt keeps the main resume behavior", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {});
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const run = (child, { resume = true, git = scriptedGitReads(), ...deps } = {}) =>
    runBatch({
      prepared: { ...prepared, resume },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
        ...deps,
      },
    });
  const answer = async () => {
    const { decision } = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
  };
  const roles = {
    orchestrator: { kind: "codex" },
    worker: { kind: "claude", sessionId: WORKER_SESSION },
    reviewer: { kind: "codex" },
  };
  try {
    await run(mainWorkTreeAbort({ roles }), { resume: false });
    expect((await readLoop(runsRoot, prepared.id, 1)).reason).toBe("main-work-tree-changed");
    await answer();
    const held = childDouble();
    await run(held, { readProcessCommands: LIVE_HOLDER });
    expect(held.calls).toHaveLength(0);
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    const built = stopped.stoppedContinuation;
    const mainRecord = { taskDigest: built.taskDigest, mainWorkTreeAnswered: true };
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      stoppedContinuation: mainRecord,
    }));
    await answer();
    const resumed = childDouble({ exitCode: 0, steps: 1 });
    const final = await run(resumed);
    expect(resumed.calls).toHaveLength(1);
    expect(final.summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    expect(built).toEqual(mainRecord);
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: a set-task during reconciliation drops a kept main work tree answer so the new task stops.
test("a set-task after a kept main work tree answer needs a fresh decision", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {});
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const run = (child, { resume = true, git = scriptedGitReads(), ...deps } = {}) =>
    runBatch({
      prepared: { ...prepared, resume },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
        ...deps,
      },
    });
  const answer = async () => {
    const { decision } = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
  };
  try {
    await run(
      mainWorkTreeAbort({
        roles: {
          orchestrator: { kind: "codex" },
          worker: { kind: "claude", sessionId: WORKER_SESSION },
          reviewer: { kind: "codex" },
        },
      }),
      { resume: false },
    );
    expect((await readLoop(runsRoot, prepared.id, 1)).reason).toBe("main-work-tree-changed");
    await answer();

    const stopped = childDouble();
    await run(stopped, { readProcessCommands: LIVE_HOLDER });
    expect(stopped.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "needs-owner",
      reason: "process 4242 holds a role session of this loop",
      attempts: 1,
    });
    await answer();

    const controller = new AbortController();
    const replaced = childDouble();
    await run(replaced, {
      signal: controller.signal,
      reconcileLoop: async () => {
        await applyTaskControl({
          runsRoot,
          manifest: await readManifest(runsRoot, prepared.id),
          item: 1,
          request: {
            task: "New task",
            source: { kind: "inline", name: null, at: new Date().toISOString() },
          },
          initial: await readLoop(runsRoot, prepared.id, 1),
          relaunch: true,
        });
        controller.abort();
        return { status: "resume", reason: null, pr: null };
      },
    });
    expect(replaced.calls).toHaveLength(0);

    const next = childDouble();
    await run(next);
    expect(next.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
      attempts: 1,
    });
  } finally {
    await cleanupRepo(repo);
  }
});

test("the pushed check reads the recorded work tree path unchanged", async () => {
  const forms = [
    "C:\\runner\\RUNNER~1\\Temp\\batch-root\\issue-1",
    "/private/var/folders/xy/T/batch-root/issue-1",
  ];
  for (const form of forms) {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const reads = [];
    try {
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          createWorkTree: async ({ branch }) => ({
            path: form,
            canonicalPath: form,
            dev: "1",
            ino: "1",
            branch,
          }),
          git: scriptedGitReads({ reads }),
          notifier: noNotify,
          spawn: mainWorkTreeAbort().spawn,
          installSignal: false,
        },
      });
      expect(summary.loops[0]).toMatchObject({
        status: "needs-owner",
        reason: "main-work-tree-changed",
      });
      const statusRead = reads.find((entry) => entry.args[0] === "status");
      expect(statusRead.cwd).toBe(form);
      const remoteRead = reads.find((entry) => entry.args[0] === "ls-remote");
      expect(remoteRead.cwd).toBe(prepared.repo);
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: an issue loop that holds an open pull request takes the same stop and continues on
// its pull request when the owner resumes. Not redundant: it is the only case that reads the real
// work tree, its pushed branch, and the pull request after this stop.
test("an issue loop with an open pull request resumes after a main work tree change", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const workTree = join(prepared.workTreeRoot, "issue-1");
  const readGh = fakeGh();
  let head = null;
  // Process: the case reconciles a declared pull request, so the loop branch must be pushed and
  // the work tree clean. A scripted Git read would not exercise the real reconciliation.
  const first = childDouble({
    exitCode: 1,
    steps: 3,
    pr: 42,
    abort: "The main work tree changed during the worker turn.",
    mainWorkTreeChanged: [".mcp.json"],
    beforeWrite: async () => {
      await pushLoop(prepared);
      head = (await git(["rev-parse", "HEAD"], workTree)).stdout;
    },
  });
  const gh = (args) => {
    if (args[0] === "pr" && args[1] === "list" && args.includes("--head")) {
      return {
        status: 0,
        stdout: JSON.stringify([
          {
            number: 42,
            state: "OPEN",
            headRefOid: head,
            isCrossRepository: false,
            baseRefName: prepared.base,
          },
        ]),
        stderr: "",
      };
    }
    return readGh(args);
  };
  try {
    const stopped = await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: { notifier: noNotify, spawn: first.spawn, installSignal: false },
    });
    expect(stopped.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
      pr: 42,
    });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: loop.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const resumedChild = childDouble({ steps: 2 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps: { notifier: noNotify, spawn: resumedChild.spawn, installSignal: false },
    });
    expect(resumedChild.calls).toHaveLength(1);
    expect(resumedChild.calls[0].cwd).toBe(workTree);
    expect(resumedChild.calls[0].args).toContain("--continue-from");
    expect(valueAfter(resumedChild.calls[0].args, "--pr")).toBe("42");
    expect(resumed.summary.loops[0].status).toBe("succeeded");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a pull request batch item passes through the same stop and continues on the same
// transcript, so the stop is not limited to an issue loop in work-first. Not redundant: no other
// case covers that loop shape.
test("a pull request item continues after the stop", async () => {
  const item = {
    kind: "pr",
    number: 5,
    key: "pr-5",
    mode: "review-first",
    task: null,
    head: "pr-head",
    headRefName: "fix-5",
    foreign: false,
  };
  const prGh = (args) => {
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.some((arg) => typeof arg === "string" && arg.startsWith("state,headRefOid"))
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({
          state: "OPEN",
          headRefOid: "pr-head",
          headRefName: "fix-5",
          isCrossRepository: false,
        }),
        stderr: "",
      };
    }
    return fakeGh()(args);
  };
  const cases = [
    {
      prepared: await waitPrepared([], { items: [item], loops: 1 }),
      gh: prGh,
      key: "pr-5",
      mode: "review-first",
      pr: "5",
    },
  ];
  for (const entry of cases) {
    const prepared = entry.prepared;
    const runsRoot = join(prepared.workTreeRoot, "runs");
    try {
      const stopped = await runBatch({
        prepared,
        runsRoot,
        gh: entry.gh,
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads(),
          planPrWorkTree: async () => ({ fetched: "pr-head", localHead: null }),
          notifier: noNotify,
          spawn: mainWorkTreeAbort({ pr: entry.pr === null ? null : 5 }).spawn,
          installSignal: false,
        },
      });
      expect(stopped.summary.loops[0]).toMatchObject({
        status: "needs-owner",
        reason: "main-work-tree-changed",
      });
      const loop = await readLoop(runsRoot, prepared.id, entry.key);
      const answered = await answerDecision({
        runsRoot,
        batchId: prepared.id,
        decisionId: loop.decision,
        option: "resume",
      });
      expect(answered.ok).toBe(true);
      const resumedChild = childDouble({ steps: 1 });
      await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: entry.gh,
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads(),
          planPrWorkTree: async () => ({ fetched: "pr-head", localHead: null }),
          notifier: noNotify,
          spawn: resumedChild.spawn,
          installSignal: false,
        },
      });
      expect(resumedChild.calls).toHaveLength(1);
      const args = resumedChild.calls[0].args;
      expect(args).toContain("--continue-from");
      expect(valueAfter(args, "--mode")).toBe(entry.mode);
      expect(resumedChild.calls[0].cwd).toBe(join(prepared.workTreeRoot, entry.key));
      if (entry.pr === null) expect(args).not.toContain("--pr");
      else expect(valueAfter(args, "--pr")).toBe(entry.pr);
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: an unrelated resume answer never bypasses the clean and pushed gate, so a crashed
// supervisor state cannot resume an aborted loop that fails the gate, and a pushed clean loop
// stops again for its owner. Not redundant: no other case covers an unrelated answer.
test("an unrelated resume answer never bypasses the clean and pushed gate", async () => {
  for (const ready of [false, true]) {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const first = mainWorkTreeAbort();
    try {
      await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads(),
          notifier: noNotify,
          spawn: first.spawn,
          installSignal: false,
        },
      });
      // A crashed supervisor can leave the loop with an unrelated decision that the owner answers.
      const reason = "unverified-process-identity";
      const decisionId = newDecisionId(prepared.id, 1, 1, reason);
      await createDecision({
        runsRoot,
        batchId: prepared.id,
        id: decisionId,
        issue: 1,
        attempt: 1,
        reason,
        evidence: reason,
      });
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "needs-owner",
        reason,
        decision: decisionId,
        decisionAnswer: null,
        pid: null,
        startTime: null,
      }));
      const answered = await answerDecision({
        runsRoot,
        batchId: prepared.id,
        decisionId,
        option: "resume",
      });
      expect(answered.ok).toBe(true);
      const resumedChild = childDouble({ steps: 1 });
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads(ready ? {} : { remote: null }),
          notifier: noNotify,
          spawn: resumedChild.spawn,
          installSignal: false,
        },
      });
      expect(resumedChild.calls).toHaveLength(0);
      const loop = await readLoop(runsRoot, prepared.id, 1);
      if (ready) {
        expect(loop).toMatchObject({ status: "needs-owner", reason: "main-work-tree-changed" });
        expect(loop.decision).not.toBe(decisionId);
        expect(resumed.summary.loops[0]).toMatchObject({ status: "needs-owner" });
      } else {
        expect(loop).toMatchObject({ status: "failed", reason: "aborted" });
        expect(resumed.summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
      }
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: the recorded-exit recovery keeps the pull request that the transcript declares and
// stores the abort report of the finished attempt, so a later abandon leaves both in the failed
// checkpoint. Not redundant: no other case starts from a pre-crash checkpoint without a PR.
test("a recorded-exit recovery keeps the declared pull request and the abort report", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn: mainWorkTreeAbort({ pr: 42, error: "The main work tree changed." }).spawn,
        installSignal: false,
      },
    });
    // The crash left a running checkpoint with no pull request and no report.
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "running",
      pid: null,
      startTime: null,
      pr: null,
      prUndeclared: null,
      decision: null,
      decisionAnswer: null,
      report: null,
    }));
    const raised = childDouble({ steps: 1 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn: raised.spawn,
        installSignal: false,
      },
    });
    expect(raised.calls).toHaveLength(0);
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
      pr: 42,
    });
    expect(stopped.report.state).toBe("read");
    expect(stopped.report.error).toBe("The main work tree changed.");
    expect(resumed.summary.loops[0]).toMatchObject({ status: "needs-owner", pr: 42 });
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "abandon",
    });
    expect(answered.ok).toBe(true);
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    const failed = await readLoop(runsRoot, prepared.id, 1);
    expect(failed).toMatchObject({ status: "failed", reason: "aborted", pr: 42 });
    expect(failed.report.state).toBe("read");
    expect(failed.report.error).toBe("The main work tree changed.");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the live stop keeps the declared pull request and the abort report, so the abandon
// of that stop leaves both in the failed checkpoint. Not redundant: the recorded-exit case starts
// from a crashed checkpoint, and no other case abandons a live stop.
test("an abandon of a live stop keeps the declared pull request and the abort report", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn: mainWorkTreeAbort({ pr: 42, error: "The main work tree changed." }).spawn,
        installSignal: false,
      },
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
      pr: 42,
    });
    expect(stopped.report.state).toBe("read");
    expect(stopped.report.error).toBe("The main work tree changed.");
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "abandon",
    });
    expect(answered.ok).toBe(true);
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    const failed = await readLoop(runsRoot, prepared.id, 1);
    expect(failed).toMatchObject({ status: "failed", reason: "aborted", pr: 42 });
    expect(failed.report.state).toBe("read");
    expect(failed.report.error).toBe("The main work tree changed.");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an abandon of a pr-head-unresolved stop keeps the readable report when the
// transcript is unreadable. Not redundant: the main-work-tree-change abandon case reads a readable
// transcript, so it never exercises a rebuild over a saved readable report.
test("an abandon of an unreadable pr-head-unresolved transcript keeps the readable report", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ exitCode: 4, pr: 42 }).spawn,
        installSignal: false,
      },
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({
      status: "needs-owner",
      reason: "pr-head-unresolved",
      pr: 42,
    });
    expect(stopped.report.state).toBe("read");
    await writeFile(stopped.transcript, "{not json");
    await mkdir(batchPaths(runsRoot).answers(prepared.id), { recursive: true });
    await writeFile(
      batchPaths(runsRoot).answer(prepared.id, stopped.decision),
      JSON.stringify({
        decisionId: stopped.decision,
        batchId: prepared.id,
        issue: 1,
        option: "abandon",
        createdAt: new Date().toISOString(),
      }),
    );
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    const failed = await readLoop(runsRoot, prepared.id, 1);
    expect(failed).toMatchObject({ status: "failed", reason: "owner-abandoned", pr: 42 });
    expect(failed.report.state).toBe("read");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a review-only launch records no worker envelope, so this stop cannot be offered for
// it and the aborted loop keeps the failed reason. Not redundant: no other case covers a
// review-only transcript.
test("a review-only launch cannot offer the main work tree change decision", async () => {
  const prepared = await waitPrepared([], {
    items: [{ kind: "issue", number: 1, key: 1, mode: "review-only", task: null }],
    loops: 1,
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const reads = [];
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads({ reads }),
        notifier: noNotify,
        spawn: childDouble({
          exitCode: 1,
          steps: 0,
          abort: "The main work tree changed.",
          error: "The main work tree changed.",
        }).spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.decision).toBeNull();
    expect(reads.some((read) => read.args[0] === "status")).toBe(false);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a second abort that declares a pull request clears the undeclared number that an
// earlier attempt recorded, so the pending and abandoned checkpoints never show both. Not
// redundant: no other case aborts twice across a declared and an undeclared pull request.
test("a second abort clears a stale undeclared pull request", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = mainWorkTreeAbort({ undeclared: 42 });
  const second = mainWorkTreeAbort({ pr: 42 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn,
        installSignal: false,
      },
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({ status: "needs-owner", pr: null, prUndeclared: 42 });
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn,
        installSignal: false,
      },
    });
    expect(second.calls).toHaveLength(1);
    const raised = await readLoop(runsRoot, prepared.id, 1);
    expect(raised).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
      pr: 42,
    });
    expect(raised.prUndeclared).toBeNull();
    const abandoned = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: raised.decision,
      option: "abandon",
    });
    expect(abandoned.ok).toBe(true);
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    const failed = await readLoop(runsRoot, prepared.id, 1);
    expect(failed).toMatchObject({ status: "failed", reason: "aborted", pr: 42 });
    expect(failed.prUndeclared).toBeNull();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a recorded exit-1 abort without a main work tree envelope and a recorded exit 2 leave
// the checkpoint pull request unset, so batch status never reads GitHub for such a loop. Not
// redundant: no other case records those exits on the reconciliation path.
test("a recorded plain abort and exit 2 leave the checkpoint pull request unset", async () => {
  const cases = [
    { exitCode: 1, abort: "The issue is already done on the base branch." },
    { exitCode: 2, abort: null },
  ];
  for (const entry of cases) {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const first = childDouble({
      exitCode: entry.exitCode,
      steps: 3,
      pr: 42,
      ...(entry.abort === null ? {} : { abort: entry.abort }),
    });
    try {
      await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: { ...fakeGitDeps, notifier: noNotify, spawn: first.spawn, installSignal: false },
      });
      // The crash left a running checkpoint with no pull request.
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        status: "running",
        pid: null,
        startTime: null,
        pr: null,
        prUndeclared: null,
        decision: null,
        decisionAnswer: null,
        report: null,
      }));
      const reads = [];
      const raised = childDouble({ steps: 1 });
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: scriptedGitReads({ reads }),
          notifier: noNotify,
          spawn: raised.spawn,
          installSignal: false,
        },
      });
      expect(raised.calls).toHaveLength(0);
      expect(reads.some((read) => read.args[0] === "status")).toBe(false);
      expect(reads.some((read) => read.args[0] === "ls-remote")).toBe(false);
      const failed = await readLoop(runsRoot, prepared.id, 1);
      expect(failed.status).toBe("failed");
      expect(failed.reason).toBe(entry.exitCode === 1 ? "aborted" : "exit-2");
      expect(failed.pr).toBeNull();
      expect(failed.prUndeclared).toBeNull();
      expect(resumed.summary.loops[0].pr).toBeNull();
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: a crash between the launch attempt record and the child's transcript segment leaves a
// transcript that does not account for the checkpoint attempt, so recovery offers no decision and
// ends failed/aborted. Not redundant: no other case stops between the attempt record and the
// transcript write.
test("a launch crash before the transcript segment does not offer the decision", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = mainWorkTreeAbort();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
      },
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({ status: "needs-owner", reason: "main-work-tree-changed" });
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    // Attempt 2 is recorded and starts, and the supervisor ends before it writes a segment. The
    // stop waits for the spawn handle itself, because the running checkpoint is written before the
    // child starts and a stop in that window rolls the attempt count back. Both waits share one
    // deadline below the test timeout, so a recovery that never starts fails instead of hanging.
    const deadline = performance.now() + 10_000;
    const remaining = () => Math.max(0, deadline - performance.now());
    const startSeen = deferred();
    let finishLaunch;
    const held = new Promise((resolve) => {
      finishLaunch = resolve;
    });
    const controller = new AbortController();
    const spawn = async () => {
      startSeen.resolve();
      return {
        pid: process.pid,
        startTime: null,
        done: held,
        stop: async () => finishLaunch({ exitCode: 130 }),
        kill: () => finishLaunch({ exitCode: 130 }),
        hardKill: () => finishLaunch({ exitCode: 130 }),
        close: () => {},
      };
    };
    const resumeRun = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    try {
      await within(startSeen.promise, remaining(), "the launch of attempt 2");
    } catch (err) {
      controller.abort();
      try {
        await within(resumeRun, remaining(), "the supervisor stop");
      } catch (shutdownErr) {
        // A shutdown that failed or outlived the deadline is reported, and the launch error stays the
        // thrown diagnostic.
        console.warn(
          `The bounded shutdown after the missed launch also failed: ${shutdownErr.message}`,
        );
      }
      throw err;
    }
    controller.abort();
    await within(resumeRun, remaining(), "the supervisor stop");
    const crashed = await readLoop(runsRoot, prepared.id, 1);
    expect(crashed).toMatchObject({ attempts: 2, transcript: stopped.transcript });
    const reads = [];
    const raised = childDouble({ steps: 1 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads({ reads }),
        notifier: noNotify,
        spawn: raised.spawn,
        installSignal: false,
      },
    });
    expect(raised.calls).toHaveLength(0);
    expect(reads.some((read) => read.args[0] === "status")).toBe(false);
    expect(reads.some((read) => read.args[0] === "ls-remote")).toBe(false);
    const failed = await readLoop(runsRoot, prepared.id, 1);
    expect(failed).toMatchObject({ status: "failed", reason: "aborted" });
    expect(failed.decision).toBe(stopped.decision);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
  } finally {
    await cleanupRepo();
  }
});

// A work tree double that is a plain directory with its real identity, so no Git process runs.
async function createPlainWorkTree({ workTree, branch }) {
  await mkdir(workTree, { recursive: true });
  const identity = await pathIdentity(workTree);
  return {
    path: workTree,
    canonicalPath: await canonicalPath(workTree),
    dev: String(identity.dev),
    ino: String(identity.ino),
    branch,
  };
}

// Usefulness: verifies the resume check names a failed branch or head read, keeps each real and
// unborn difference reason, and launches no child (#2542).
test("the resume check names a failed branch or head read and launches nothing", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      createWorkTree: createPlainWorkTree,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      signal: controller.signal,
    },
  });
  await waitForLaunch(child);
  controller.abort();
  await run;
  // With no transcript, a queued loop takes the path that checks its recorded work tree.
  await removePath(child.calls[0].transcript);
  const { branch } = (await readLoop(runsRoot, prepared.id, 1)).workTree;
  const branchRead = ["rev-parse", "--abbrev-ref", "HEAD"];
  const headRead = ["rev-parse", "HEAD"];
  const ended = (exitCode, stdout = "", stderr = "", timedOut = false) => ({
    exitCode,
    stdout,
    stderr,
    timedOut,
  });
  const head = "a".repeat(40);
  const cases = [];
  for (const [detached, args, difference] of [
    [false, branchRead, "the recorded branch is not checked out"],
    [true, headRead, "the recorded head is not checked out"],
  ]) {
    const failure = `the work tree read failed: git ${args.join(" ")}`;
    cases.push(
      [detached, args, ended(1), `${failure} exit 1`],
      [detached, args, ended(3221225794), `${failure} exit 3221225794`],
      [detached, args, ended(128, "HEAD", "fatal: bad"), `${failure} exit 128: fatal: bad`],
      [detached, args, ended(0, "", "", true), `${failure} timed out`],
      [detached, args, ended(128, "HEAD"), difference, "(initial)"],
      [detached, args, ended(0, "other"), difference],
    );
  }
  for (const [detached, args, result, reason, oid = head] of cases) {
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      // A queued loop with no attempt takes the launch path, which checks the recorded tree.
      status: "queued",
      attempts: 0,
      setupDone: true,
      pid: null,
      startTime: null,
      decision: null,
      workTree: { ...loop.workTree, detached, head },
    }));
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        verifyWorkTree: undefined,
        git: async (gitArgs) => {
          const key = gitArgs.join(" ");
          if (key === args.join(" ")) return result;
          if (gitArgs[1] === "--porcelain=v2") return ended(0, `# branch.oid ${oid}`);
          return ended(0, key === branchRead.join(" ") ? branch : head);
        },
        notifier: noNotify,
        spawn: resumeChild.spawn,
        installSignal: false,
      },
    });
    expect(resumeChild.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "needs-owner", reason });
  }
});

// Runs one batch, or one resume of it, until its first child is live, then interrupts it.
async function interruptedRun({
  prepared,
  runsRoot,
  child,
  gh = fakeGh(),
  deps = fakeGitDeps,
  resume = false,
}) {
  const controller = new AbortController();
  const run = runBatch({
    prepared: { ...prepared, resume },
    runsRoot,
    gh,
    deps: {
      ...deps,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      signal: controller.signal,
    },
  });
  await waitForLaunch(child);
  controller.abort();
  await run;
}

function resumeRun({ prepared, runsRoot, child, gh = fakeGh(), deps = fakeGitDeps }) {
  return runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh,
    deps: { ...deps, notifier: noNotify, spawn: child.spawn, installSignal: false },
  });
}

const interruptedUndeclared = () => childDouble({ steps: 1, undeclared: 42, hold: true });

const TASK_ITEM = {
  kind: "task",
  number: null,
  key: "task-a",
  text: "do it",
  mode: "work-first",
  task: null,
};

// Usefulness: issue #2584 — every resume of a loop with a recorded undeclared pull request passes
// --compare-head and keeps the record through an interrupt and a success. Not redundant: no other
// case resumes such a loop into a child that records no pull request.
test.each([
  ["an issue loop", {}, 1, null],
  ["a queued checkpoint", {}, 1, "queued"],
  ["a task item", { items: [TASK_ITEM] }, "task-a", null],
])("%s keeps its undeclared pull request across resumes", async (_name, overrides, key, status) => {
  const prepared = await waitPrepared([1], overrides);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh({ closingReferences: new Map([[42, [1]]]) });
  const requeue = async () => {
    if (status === null) return;
    await updateLoop(runsRoot, prepared.id, key, (loop) => ({ ...loop, status }));
  };
  try {
    await interruptedRun({ prepared, runsRoot, child: interruptedUndeclared(), gh });
    await requeue();
    const second = childDouble({ hold: true });
    await interruptedRun({ prepared, runsRoot, child: second, gh, resume: true });
    expect(await readLoop(runsRoot, prepared.id, key)).toMatchObject({
      status: "interrupted",
      prUndeclared: 42,
    });
    await requeue();
    const third = childDouble({ compared: 42 });
    const { summary } = await resumeRun({ prepared, runsRoot, child: third, gh });

    for (const child of [second, third]) {
      expect(child.calls).toHaveLength(1);
      expect(valueAfter(child.calls[0].args, "--compare-head")).toBe("42");
      expect(child.calls[0].args).not.toContain("--pr");
      expect(child.calls[0].args).not.toContain("--require-ci");
    }
    const kept = { status: "succeeded", pr: null, prUndeclared: 42 };
    expect(summary.loops[0]).toMatchObject(kept);
    expect(summary.loops[0].partialReasons ?? []).not.toContain("no-pull-request");
    expect(await readLoop(runsRoot, prepared.id, key)).toMatchObject(kept);
    expect((await readBatchStatus({ runsRoot, id: prepared.id })).loops[0]).toMatchObject(kept);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2584 — a declared pull request wins over a recorded undeclared number, with
// readable and with unreadable rulesets. Not redundant: no other case holds both numbers.
test.each([
  ["readable", false, ["--pr", "7"]],
  ["unreadable", true, ["--compare-head", "7"]],
])(
  "a resumed declared pull request keeps its argv with %s rulesets",
  async (_name, rulesetsUnreadable, [flag, value]) => {
    const prepared = await waitPrepared([1]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    try {
      await interruptedRun({ prepared, runsRoot, child: childDouble({ pr: 7, hold: true }) });
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, prUndeclared: 42 }));
      const child = childDouble();
      await resumeRun({ prepared, runsRoot, child, gh: fakeGh({ rulesetsUnreadable }) });
      expect(child.calls).toHaveLength(1);
      expect(valueAfter(child.calls[0].args, flag)).toBe(value);
      expect(child.calls[0].args).not.toContain("42");
    } finally {
      await cleanupRepo();
    }
  },
);

// Usefulness: issue #2584 — a `pr` item and a `review-only` loop take no flag from a recorded
// undeclared number. Not redundant: the other cases cover only the loops that take it.
test.each([
  [
    "a pr item",
    {
      kind: "pr",
      number: 5,
      key: "pr-5",
      mode: "review-first",
      task: null,
      head: "pr-head",
      headRefName: "fix-5",
      foreign: false,
    },
    "5",
    { exitCode: 1 },
    "failed",
  ],
  [
    "a review-only loop",
    { kind: "issue", number: 1, key: 1, mode: "review-only" },
    null,
    { exitCode: 1 },
    "failed",
  ],
])(
  "%s takes no compare from a recorded undeclared number",
  async (_name, item, pr, end, status) => {
    const prepared = await waitPrepared([1], { items: [item] });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const gh = (args) =>
      args[0] === "pr" && args[1] === "view" && args.join(" ").includes("state,headRefOid")
        ? {
            status: 0,
            stdout: JSON.stringify({
              state: "OPEN",
              headRefOid: "pr-head",
              headRefName: "fix-5",
              isCrossRepository: false,
            }),
            stderr: "",
          }
        : fakeGh()(args);
    const deps = {
      ...fakeGitDeps,
      planPrWorkTree: async () => ({ fetched: "pr-head", localHead: null }),
      createPrWorkTree: fakeGitDeps.createWorkTree,
    };
    try {
      await interruptedRun({ prepared, runsRoot, child: childDouble({ hold: true }), gh, deps });
      await updateLoop(runsRoot, prepared.id, item.key, (loop) => ({ ...loop, prUndeclared: 42 }));
      const child = childDouble(end);
      await resumeRun({ prepared, runsRoot, child, gh, deps });
      expect(child.calls).toHaveLength(1);
      expect(child.calls[0].args).not.toContain("--compare-head");
      expect(valueAfter(child.calls[0].args, "--pr")).toBe(pr);
      expect(await readLoop(runsRoot, prepared.id, item.key)).toMatchObject({
        status,
        prUndeclared: null,
      });
    } finally {
      await cleanupRepo();
    }
  },
);

// The reconciliation reads of one loop branch, answered in process.
function branchGit(branch, { pushed }) {
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
  return async (args) => {
    if (args[0] === "status") return ok();
    if (args[0] === "fetch") return pushed ? ok() : { exitCode: 128, stdout: "", stderr: "" };
    if (args[0] === "ls-remote") return { exitCode: 2, stdout: "", stderr: "" };
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return ok(branch);
    if (args[0] === "rev-parse") return ok("c0ffee");
    return { exitCode: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
  };
}

// Usefulness: issue #2584 — the reconciliation of a resumed undeclared loop launches a compare for
// a pushed branch whose open or merged pull request the finish then judges. A moved head, a closed
// or unread pull request, and an absent branch stop it with the record kept. Not redundant: the
// reconciliation unit tests start no child and cover no undeclared record in these states.
test.each([
  ["an open pull request at the head", {}, null],
  // The open issue resumes, and the head compare of the child refuses the merged pull request.
  ["a merged pull request on an open issue", { state: "MERGED" }, null],
  ["a moved head", { headRefOid: "d0d0" }, "pull request 42 names another head"],
  ["a closed pull request", { state: "CLOSED" }, "pull request 42 is closed without a merge"],
  ["an unread pull request", { unreadable: true }, "the pull request list read failed"],
  ["an absent branch", { pushed: false }, "the remote branch could not be read"],
])("a resumed undeclared loop with %s", async (_name, change, reason) => {
  const launches = reason === null;
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const { pushed = true, unreadable = false, ...pullChange } = change;
  const branch = `batch/${prepared.id}/1`;
  const pull = {
    number: 42,
    state: "OPEN",
    headRefOid: "c0ffee",
    baseRefName: prepared.base,
    isCrossRepository: false,
    ...pullChange,
  };
  const reads = fakeGh({ pulls: [pull] });
  const gh = (args) =>
    unreadable && args[0] === "pr" && args[1] === "list" && args.includes("--head")
      ? { status: 1, stdout: "", stderr: "gh: read failed" }
      : reads(args);
  const { reconcileLoop: _fake, ...gitDeps } = fakeGitDeps;
  try {
    await interruptedRun({ prepared, runsRoot, child: interruptedUndeclared() });
    const child = childDouble();
    const { summary } = await resumeRun({
      prepared,
      runsRoot,
      child,
      gh,
      deps: {
        ...gitDeps,
        git: branchGit(branch, { pushed }),
        // The fake work tree exists in no directory.
        pathIdentity: async () => ({ dev: "1", ino: "1" }),
        canonicalPath: async (path) => path,
      },
    });
    expect(child.calls).toHaveLength(launches ? 1 : 0);
    if (launches) expect(valueAfter(child.calls[0].args, "--compare-head")).toBe("42");
    expect(summary.loops[0]).toMatchObject({
      status: launches ? "succeeded" : "needs-owner",
      prUndeclared: 42,
    });
    if (!launches) expect(summary.loops[0].reason).toContain(reason);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2584 — the fallback reviewer relaunch compares the pull request that the
// refused attempt left undeclared. Not redundant: this relaunch runs in the same supervisor, not
// through a batch resume.
test("a fallback reviewer relaunch compares the undeclared pull request", async () => {
  const prepared = await waitPrepared([1], { fallbackReviewer: "claude" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    steps: 1,
    undeclared: 42,
    reviewerRefusal: true,
    abort: "the reviewer refused",
  });
  const second = childDouble();
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--compare-head")).toBe("42");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", prUndeclared: 42 });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2584 — an unreadable declaration and a stop request of a resumed attempt keep
// the recorded undeclared number. Not redundant: both write the checkpoint outside the normal
// finish.
test.each([
  ["an unreadable declaration", { pr: "x" }, false, "needs-owner"],
  ["a stop request", {}, true, "stopped"],
])("%s keeps the undeclared pull request", async (_name, childOptions, stop, status) => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await interruptedRun({ prepared, runsRoot, child: interruptedUndeclared() });
    const child = childDouble({
      ...childOptions,
      beforeWrite: async () => {
        if (!stop) return;
        await createControlRequest({
          paths: batchPaths(runsRoot),
          batchId: prepared.id,
          record: {
            kind: "stop",
            batchId: prepared.id,
            item: 1,
            reason: "probe",
            keepClaim: true,
            createdAt: new Date().toISOString(),
          },
        });
      },
    });
    const { summary } = await resumeRun({ prepared, runsRoot, child });
    expect(child.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status, prUndeclared: 42 });
  } finally {
    await cleanupRepo();
  }
});

// Writes one control request of the loop of item 1.
const requestControl = (prepared, runsRoot, fields) =>
  createControlRequest({
    paths: batchPaths(runsRoot),
    batchId: prepared.id,
    record: { batchId: prepared.id, item: 1, createdAt: new Date().toISOString(), ...fields },
  });

function replacement() {
  return {
    kind: "set-task",
    task: "Replacement task.",
    source: { kind: "inline", name: null, at: new Date().toISOString() },
  };
}

// Usefulness: issue #2584 — a resumed attempt that exited 0 without a compare, and whose
// supervisor ended before the settlement, gives no closing evidence for the recorded number. Not
// redundant: the other cases settle a final attempt that compared or recorded the number.
test("a recorded exit with no compare reads no closing reference", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const closingCalls = [];
  const gh = fakeGh({ closingReferences: new Map([[42, [1]]]), closingCalls });
  try {
    await interruptedRun({ prepared, runsRoot, child: interruptedUndeclared(), gh });
    const { transcript } = await readLoop(runsRoot, prepared.id, 1);
    const data = JSON.parse(await readFile(transcript, "utf8"));
    data.events.push({ type: "continued", exitCode: 130 }, { type: "gate" });
    await writeFile(transcript, JSON.stringify({ ...data, exitCode: 0 }));
    const child = childDouble();
    const { summary } = await resumeRun({ prepared, runsRoot, child, gh });
    expect(child.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      pr: null,
      prUndeclared: 42,
      partial: true,
      partialReasons: ["closing-reference-unread"],
    });
    expect(closingCalls).not.toContain(42);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2584 — the closing reference of a recorded number is read only when the final
// attempt compared it. Not redundant: it covers the finish of a resumed child, in both forms.
test.each([
  ["a compare", 42, true],
  ["no compare", null, false],
])("a resumed child with %s decides the closing read", async (_name, compared, reads) => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const closingCalls = [];
  const gh = fakeGh({ closingReferences: new Map([[42, [1]]]), closingCalls });
  try {
    await interruptedRun({ prepared, runsRoot, child: interruptedUndeclared(), gh });
    const { summary } = await resumeRun({
      prepared,
      runsRoot,
      child: childDouble({ steps: 1, compared }),
      gh,
    });
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", prUndeclared: 42 });
    expect(summary.loops[0].partialReasons ?? []).toEqual(
      reads ? [] : ["closing-reference-unread"],
    );
    expect(closingCalls.includes(42)).toBe(reads);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2584 — a task replaced after the child recorded an undeclared number keeps
// that number: the relaunch compares it, and a spent budget keeps it in the failed record. The
// relaunch takes the fresh-launch recovery, not the batch resume. Not redundant: no other case
// replaces a task beside an unstored declaration.
test.each([
  ["a relaunch", {}, "succeeded", 2, 1],
  ["a spent step budget", { maxSteps: 1 }, "failed", 1, 1],
  ["an unreadable step count", {}, "needs-owner", 1, 1.5],
])(
  "a live task replacement with %s keeps the undeclared number",
  async (_name, overrides, status, launches, steps) => {
    const prepared = await waitPrepared([1], overrides);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const first = childDouble({ steps, undeclared: 42, hold: true });
    const second = childDouble();
    const spawn = (options) =>
      first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    try {
      await waitForLaunch(first);
      await requestControl(prepared, runsRoot, replacement());
      const { summary } = await run;
      expect(first.calls.length + second.calls.length).toBe(launches);
      for (const call of second.calls) {
        expect(valueAfter(call.args, "--compare-head")).toBe("42");
      }
      expect(summary.loops[0]).toMatchObject({ status, pr: null, prUndeclared: 42 });
    } finally {
      for (const gate of first.pending) gate.resolve({ exitCode: 130 });
      await run.catch(() => {});
      await cleanupRepo();
    }
  },
);

// Requirement: a live set-task after a worker refusal records the model and uses the fallback.
// Usefulness: the live replacement path applies the same refusal rule. Not redundant: resume cases use stored checkpoints.
test("a live set-task after a worker refusal records the model and uses the fallback", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    hold: true,
  });
  const second = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn,
      installSignal: false,
      readProcessCommands: async () => [],
    },
  });
  try {
    await waitForLaunch(first);
    requestReadHook.current = async () => {
      requestReadHook.current = null;
      await requestControl(prepared, runsRoot, replacement());
    };
    first.pending[0].resolve({ exitCode: 1 });
    const { summary } = await run;
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--task")).toBe("Replacement task.");
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m2");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toContain("p/m1");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    const started = await readLoop(runsRoot, prepared.id, 1);
    expect(started.taskReplacementStopped).toBe(false);
    expect(started.workerRefusalTaskDigest).toBe(taskIdentityDigest(started));
  } finally {
    requestReadHook.current = null;
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo();
  }
});

// Requirement: a live set-task replacement after no-route uses the transcript model when its fallback is refused at admission.
// Usefulness: the live set-task path shares the replacement model rule. Not redundant: resume and live finish have separate setups.
test("a live set-task replacement after a no-route fallback refusal starts on the transcript model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerNoRoute: true,
    abort: "no route to the worker model",
    hold: true,
  });
  const second = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      reconcileLoop: async () => {
        await updateManifest(runsRoot, prepared.id, (value) => ({
          ...value,
          refusedWorkerModels: [...(value.refusedWorkerModels ?? []), "p/m2"],
        }));
        return { status: "resume", reason: null, pr: null };
      },
      notifier: noNotify,
      spawn,
      installSignal: false,
      readProcessCommands: async () => [],
    },
  });
  try {
    await waitForLaunch(first);
    requestReadHook.current = async () => {
      requestReadHook.current = null;
      await requestControl(prepared, runsRoot, replacement());
    };
    first.pending[0].resolve({ exitCode: 1 });
    const { summary } = await run;
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--task")).toBe("Replacement task.");
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m1");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toContain("p/m2");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  } finally {
    requestReadHook.current = null;
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo();
  }
});

// Requirement: a pending live set-task at zero budget records an accounted worker refusal.
// Usefulness: the next item uses the fallback model. Not redundant: no test covers live zero-budget settlement.
test("a pending live set-task at zero budget records the accounted worker refusal", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    maxSteps: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    steps: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    hold: true,
  });
  const second = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn,
      installSignal: false,
      readProcessCommands: async () => [],
    },
  });
  try {
    await waitForLaunch(first);
    requestReadHook.current = async () => {
      requestReadHook.current = null;
      await requestControl(prepared, runsRoot, replacement());
    };
    first.pending[0].resolve({ exitCode: 1 });
    const { summary } = await run;
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--task")).toContain("Work 2");
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m2");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toContain("p/m1");
    expect(summary.loops.find((loop) => loop.issue === 1)).toMatchObject({
      status: "failed",
      reason: "step-budget-exhausted",
    });
  } finally {
    requestReadHook.current = null;
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo(repo);
  }
});

// Requirement: a pending live stop records an accounted worker refusal for a later item.
// Usefulness: the next item uses the fallback model. Not redundant: the stop intent takes another early return.
test("a pending live stop records the accounted worker refusal", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    maxSteps: 5,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    steps: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    hold: true,
  });
  const second = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn,
      installSignal: false,
      readProcessCommands: async () => [],
    },
  });
  try {
    await waitForLaunch(first);
    requestReadHook.current = async () => {
      requestReadHook.current = null;
      await requestControl(prepared, runsRoot, {
        kind: "stop",
        reason: "probe",
        keepClaim: true,
      });
    };
    first.pending[0].resolve({ exitCode: 1 });
    const { summary } = await run;
    expect(summary.loops.find((loop) => loop.issue === 1)).toMatchObject({ status: "stopped" });
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m2");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toContain("p/m1");
  } finally {
    requestReadHook.current = null;
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo(repo);
  }
});

// Requirement: a pending live stop records an accounted worker rate limit for a later item (ADR 0380).
// Usefulness: a control settles the loop before the continuation path that records the limit. Not redundant: the refusal case takes another branch.
test("a pending live stop records the accounted worker rate limit", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    maxSteps: 5,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    steps: 1,
    workerRateLimitedResetAt: "2099-01-01T00:00:00.000Z",
    abort: "worker rate limited",
    hold: true,
  });
  const second = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn,
      installSignal: false,
      readProcessCommands: async () => [],
    },
  });
  try {
    await waitForLaunch(first);
    requestReadHook.current = async () => {
      requestReadHook.current = null;
      await requestControl(prepared, runsRoot, {
        kind: "stop",
        reason: "probe",
        keepClaim: true,
      });
    };
    first.pending[0].resolve({ exitCode: 1 });
    const { summary } = await run;
    expect(summary.loops.find((loop) => loop.issue === 1)).toMatchObject({ status: "stopped" });
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m2");
    expect((await readManifest(runsRoot, prepared.id)).rateLimitedWorkerModels).toEqual([
      { model: "p/m1", resetAt: "2099-01-01T00:00:00.000Z" },
    ]);
  } finally {
    requestReadHook.current = null;
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo(repo);
  }
});

// Requirement: an interrupted live finish records an accounted worker refusal.
// Usefulness: a later resume sees the refused model. Not redundant: the interrupted early return skips the normal record.
test("an interrupted live finish records the accounted worker refusal", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    maxSteps: 5,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    steps: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    hold: true,
  });
  const controller = new AbortController();
  const spawn = async (options) => ({ ...(await first.spawn(options)), kill: () => {} });
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      signal: controller.signal,
      notifier: noNotify,
      spawn,
      installSignal: false,
      readProcessCommands: async () => [],
    },
  });
  try {
    await waitForLaunch(first);
    controller.abort();
    first.pending[0].resolve({ exitCode: 1 });
    await run;
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("interrupted");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toContain("p/m1");
  } finally {
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo(repo);
  }
});

// Requirement: an unreadable pull request declaration records an accounted worker refusal.
// Usefulness: a later loop sees the refused model. Not redundant: the unreadable pull request return skips the normal record.
test("an unreadable pull request declaration records the accounted worker refusal", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    maxSteps: 5,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    steps: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    hold: true,
  });
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: first.spawn,
      installSignal: false,
      readProcessCommands: async () => [],
    },
  });
  try {
    await waitForLaunch(first);
    const transcript = first.calls[0].transcript;
    const data = JSON.parse(await readFile(transcript, "utf8"));
    const abortIndex = data.events.findIndex(
      (event) => event.type === "action" && event.action?.action === "abort",
    );
    data.events.splice(abortIndex, 0, { type: "pr-declared", pr: "bad" });
    await writeFile(transcript, JSON.stringify(data));
    first.pending[0].resolve({ exitCode: 1 });
    await run;
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop).toMatchObject({ status: "needs-owner" });
    expect(loop.reason).toContain("unreadable pull request");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toContain("p/m1");
  } finally {
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo(repo);
  }
});

// Requirement: an interrupted set-task resumed without the replacement selector prints no model line.
// Usefulness: the progress claim is limited to selector launches. Not redundant: the other progress cases use the selector.
test("an interrupted set-task resumed prints no replacement model line", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ steps: 1, hold: true });
  await interruptedRun({ prepared, runsRoot, child: first });
  const loop = await readLoop(runsRoot, prepared.id, 1);
  expect(loop.status).toBe("interrupted");
  await applyTaskControl({
    runsRoot,
    manifest: await readManifest(runsRoot, prepared.id),
    item: 1,
    request: replacement(),
    initial: loop,
    relaunch: true,
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  const lines = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    const { summary } = await resumeRun({ prepared, runsRoot, child: next });
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--task")).toBe("Replacement task.");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded" });
    expect(lines.some((line) => line.includes("replacement task; continuing with the"))).toBe(
      false,
    );
  } finally {
    spy.mockRestore();
    await cleanupRepo();
  }
});

// Sets an interrupted loop to the state that a supervisor leaves when it ends before it settles:
// a running checkpoint with a dead child and no stored pull request.
async function unsettledLoop(prepared, runsRoot) {
  await interruptedRun({ prepared, runsRoot, child: interruptedUndeclared() });
  const pid = await deadPid();
  await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
    ...loop,
    status: "running",
    pid,
    prUndeclared: null,
  }));
  return await readLoop(runsRoot, prepared.id, 1);
}

// Usefulness: issue #2584 — a stop and a task replacement that no settlement applies store the
// number in the write that clears the child, from the poll and from the resume that waited for the
// child. Not redundant: the settlement cases run with a live child.
test.each([
  ["stop", "the poll"],
  ["set-task", "the poll"],
  ["stop", "the recovery"],
  ["set-task", "the recovery"],
])("a leftover %s applied by %s stores the undeclared number", async (kind, path) => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  // The recovery path needs a child that the poll reads as live. No real process has this pid.
  const holder = { pid: 2_147_400_000, alive: true };
  const realKill = process.kill.bind(process);
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid !== holder.pid) return realKill(pid, signal);
    if (holder.alive) return true;
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  });
  const stamp = "darwin-lstart:1000";
  const probe = vi.fn(async () => stamp);
  try {
    await unsettledLoop(prepared, runsRoot);
    if (path === "the recovery") {
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
        ...loop,
        pid: holder.pid,
        startTime: stamp,
      }));
    }
    await requestControl(
      prepared,
      runsRoot,
      kind === "stop" ? { kind, reason: "probe", keepClaim: true } : replacement(),
    );
    let applied;
    const resumed = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        processStartTime: probe,
        removeControlRequest: async (options) => {
          applied ??= await readLoop(runsRoot, prepared.id, 1);
          return removeControlRequest(options);
        },
      },
    });
    if (path === "the recovery") {
      await pollUntil(() => (probe.mock.calls.length >= 2 ? true : undefined), 10_000);
      holder.alive = false;
    }
    await resumed;
    expect(applied).toMatchObject({
      status: kind === "stop" ? "stopped" : "queued",
      pid: null,
      prUndeclared: 42,
    });
  } finally {
    holder.alive = false;
    kill.mockRestore();
    await cleanupRepo();
  }
});

const OFFLINE_EVENTS = [{ type: "pr-undeclared", pr: 42 }];

// Usefulness: issue #2584 — an offline stop and task replacement store the pull request of the
// ended attempt by the rule of the settlement. Not redundant: they write with no supervisor.
test.each(
  [
    ["an unstored undeclared number", {}, OFFLINE_EVENTS, { pr: null, prUndeclared: 42 }],
    ["a review-only loop", { mode: "review-only" }, OFFLINE_EVENTS, { prUndeclared: null }],
    ["a pr item", { kind: "pr", pr: 5 }, OFFLINE_EVENTS, { pr: 5, prUndeclared: null }],
    ["a stored declared pull request", { pr: 7 }, OFFLINE_EVENTS, { pr: 7, prUndeclared: null }],
    [
      "an unreadable declaration",
      { prUndeclared: 41 },
      [{ type: "pr-declared", pr: "x" }],
      { pr: null, prUndeclared: 41 },
    ],
  ].flatMap(([name, ...row]) => [
    ["stop", name, ...row],
    ["set-task", name, ...row],
  ]),
)("an offline %s records %s", async (kind, _name, fields, events, expected) => {
  const runsRoot = await mkdtemp(join(tmpdir(), "offline-control-"));
  const manifest = { id: newBatchId(), repoKey: "repo", items: [] };
  const initial = {
    issue: 1,
    kind: "issue",
    mode: "work-first",
    pr: null,
    prUndeclared: null,
    status: "running",
    pid: await deadPid(),
    attempts: 1,
    transcript: "unused",
    ...fields,
  };
  const readTranscriptFile = async () => ({ ok: true, data: { events } });
  const options = { runsRoot, manifest, item: 1, initial, readTranscriptFile };
  await mkdir(join(batchPaths(runsRoot).batchDir(manifest.id), "loops"), { recursive: true });
  try {
    if (kind === "stop") {
      await applyStopControl({ ...options, request: { reason: "probe", keepClaim: true } });
    } else {
      await applyTaskControl({ ...options, request: replacement(), relaunch: true });
    }
    expect(await readLoop(runsRoot, manifest.id, 1)).toMatchObject(expected);
  } finally {
    await removePath(runsRoot);
  }
});

// Interrupts the first attempt, appends `events` to its transcript, records `exitCode`, and
// returns the checkpoint.
async function unsettledExit({ prepared, runsRoot, child, events, exitCode }) {
  await interruptedRun({ prepared, runsRoot, child });
  const loop = await readLoop(runsRoot, prepared.id, 1);
  const data = JSON.parse(await readFile(loop.transcript, "utf8"));
  data.events.push(...events, { type: "gate" });
  await writeFile(loop.transcript, JSON.stringify({ ...data, exitCode }));
  return loop;
}

const UNREADABLE_STEPS = { type: "result", stepsUsed: 1.5 };

// Usefulness: issue #2584 — a declared-only loop keeps its checkpoint `pr` on a resume that ends it,
// so no `batch status` read is added. Not redundant: the other cases hold an undeclared number.
test.each([
  ["a recorded failure", { exitCode: 1 }, "failed"],
  ["an unreadable step count", { events: [UNREADABLE_STEPS] }, "needs-owner"],
  [
    "a spent step budget",
    { overrides: { maxSteps: 1 }, events: [{ type: "result", stepsUsed: 1 }] },
    "failed",
  ],
  [
    "a reconciliation refusal",
    { deps: { reconcileLoop: async () => ({ status: "needs-owner", reason: "probe", pr: null }) } },
    "needs-owner",
  ],
  ["a leftover stop", { stop: true }, "stopped"],
])("%s on resume leaves a declared-only checkpoint unset", async (_name, row, status) => {
  const { overrides, events = [], exitCode = 130, deps, stop = false } = row;
  const prepared = await waitPrepared([1], overrides);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    await unsettledExit({
      prepared,
      runsRoot,
      child: childDouble({ hold: true }),
      events: [{ type: "pr-declared", pr: 7 }, ...events],
      exitCode,
    });
    if (stop) {
      const pid = await deadPid();
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, status: "running", pid }));
      await requestControl(prepared, runsRoot, { kind: "stop", reason: "probe", keepClaim: true });
    }
    const child = childDouble();
    await resumeRun({ prepared, runsRoot, child, deps: { ...fakeGitDeps, ...deps } });
    expect(child.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({ status, pr: null });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2584 — a resume that ends the loop loses no undeclared number: a declaration
// replaces the stored one in `pr`, and a number that only the transcript holds is stored. Not
// redundant: these exits write no pull request of their own.
test.each([
  [
    "a declared replacement on exit 2",
    { events: [{ type: "pr-declared", pr: 43 }], exitCode: 2 },
    { status: "failed", pr: 43, prUndeclared: null },
  ],
  [
    "an unstored number on an unreadable step count",
    { events: [UNREADABLE_STEPS], exitCode: 130, erase: true },
    { status: "needs-owner", pr: null, prUndeclared: 42 },
  ],
])("%s keeps the pull request", async (_name, { events, exitCode, erase = false }, expected) => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const child = interruptedUndeclared();
    await unsettledExit({ prepared, runsRoot, child, events, exitCode });
    if (erase) {
      await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, prUndeclared: null }));
    }
    const later = childDouble();
    await resumeRun({ prepared, runsRoot, child: later });
    expect(later.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject(expected);
  } finally {
    await cleanupRepo();
  }
});

const mergedPull = (prepared) => ({
  number: 42,
  state: "MERGED",
  headRefOid: "c0ffee",
  baseRefName: prepared.base,
  isCrossRepository: false,
});

// The real reconciliation over fake reads. The fake work tree exists in no directory.
function reconcileDeps(prepared, key) {
  const { reconcileLoop: _fake, ...gitDeps } = fakeGitDeps;
  const git = branchGit(`batch/${prepared.id}/${key}`, { pushed: true });
  return {
    ...gitDeps,
    git: (args, options) =>
      args[0] === "rev-list"
        ? Promise.resolve({ exitCode: 0, stdout: "0", stderr: "" })
        : git(args, options),
    pathIdentity: async () => ({ dev: "1", ino: "1" }),
    canonicalPath: async (path) => path,
  };
}

// Usefulness: issue #2584 — a merged pull request equal to the recorded undeclared number proves
// success and stays undeclared, with the batch resume of a closed issue and with the queued launch
// after a task replacement. Not redundant: each caller of the reconciliation writes its own record.
// A queued launch skips a closed issue before the reconciliation, so it takes a task item.
test.each([
  ["the recorded number on a closed issue", {}, 1, 42],
  ["the recorded number on a task item", { items: [TASK_ITEM] }, "task-a", 42],
  // Another pull request of the branch is the delivery, so `pr` takes it (ADR 0328 decision 3).
  ["another number", {}, 1, 43],
])("a merged pull request with %s is recorded", async (_name, overrides, key, number) => {
  const prepared = await waitPrepared([1], overrides);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  // The issue closes and the pull request merges during the first attempt.
  const closed = new Set();
  const pulls = [];
  const merge = () => {
    closed.add(1);
    if (number !== 42) pulls.push({ ...mergedPull(prepared), state: "CLOSED" });
    pulls.push({ ...mergedPull(prepared), number });
  };
  const closingCalls = [];
  const gh = fakeGh({
    closed,
    pulls,
    closingReferences: new Map([[number, [1]]]),
    closingCalls,
  });
  const deps = reconcileDeps(prepared, key);
  const first = interruptedUndeclared();
  const later = childDouble();
  try {
    let summary;
    if (key === 1) {
      await interruptedRun({ prepared, runsRoot, child: first, gh, deps });
      // A later attempt starts and records nothing, so only the merge vouches for the number.
      const { transcript } = await readLoop(runsRoot, prepared.id, 1);
      const data = JSON.parse(await readFile(transcript, "utf8"));
      data.events.push({ type: "continued", exitCode: 130 });
      await writeFile(transcript, JSON.stringify(data));
      merge();
      ({ summary } = await resumeRun({ prepared, runsRoot, child: later, gh, deps }));
    } else {
      const run = runBatch({
        prepared,
        runsRoot,
        gh,
        deps: { ...deps, notifier: noNotify, spawn: first.spawn, installSignal: false },
      });
      await waitForLaunch(first);
      merge();
      await requestControl(prepared, runsRoot, { ...replacement(), item: key });
      ({ summary } = await run);
    }
    expect(later.calls).toHaveLength(0);
    expect(first.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      pr: number === 42 ? null : number,
      prUndeclared: number === 42 ? 42 : null,
    });
    expect(summary.loops[0].partialReasons ?? []).toEqual([]);
    expect(closingCalls.includes(number)).toBe(key === 1);
  } finally {
    for (const gate of first.pending) gate.resolve({ exitCode: 130 });
    await cleanupRepo();
  }
});

// Usefulness: issue #2584 — a checkpoint whose number a released version erased still ends through
// the head compare, by the unreadable-rulesets fallback of the branch read. Not redundant: the
// other cases hold the number in the checkpoint or name a declared one.
test("an erased undeclared number still resumes into a head compare", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = fakeGh({
    rulesetsUnreadable: true,
    pulls: [{ ...mergedPull(prepared), state: "OPEN" }],
  });
  const deps = reconcileDeps(prepared, 1);
  try {
    await interruptedRun({ prepared, runsRoot, child: interruptedUndeclared(), gh, deps });
    const { transcript } = await readLoop(runsRoot, prepared.id, 1);
    const data = JSON.parse(await readFile(transcript, "utf8"));
    data.events.push({ type: "continued", exitCode: 130 });
    await writeFile(transcript, JSON.stringify(data));
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, prUndeclared: null }));
    const child = childDouble();
    await resumeRun({ prepared, runsRoot, child, gh, deps });
    expect(valueAfter(child.calls[0].args, "--compare-head")).toBe("42");
  } finally {
    await cleanupRepo();
  }
});

// One loop with a claim, a transcript, and a stopped first child. `killed` rewrites the checkpoint to
// the state that a hard kill leaves, and `resume` runs the batch again over it.
async function killedLoop({ roles = null } = {}) {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gone = await deadPid();
  const held = childDouble({ hold: true, roles });
  const controller = new AbortController();
  const reconcileLoop = async () => ({
    status: "resume",
    reason: null,
    pr: null,
    uncommitted: true,
    uncommittedSource: "interrupted-turn",
  });
  const resume = (child, extra = {}) =>
    runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        ...extra,
      },
    });
  // A hard kill leaves a running checkpoint with the pid of the gone child.
  const killed = (overrides = {}) =>
    updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "running",
      reason: null,
      decision: null,
      decisionAnswer: null,
      pid: gone,
      startTime: null,
      ...overrides,
    }));
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: held.spawn,
      installSignal: false,
      signal: controller.signal,
    },
  });
  await waitForLaunch(held);
  controller.abort();
  await run;
  const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
  const { attempts } = await readLoop(runsRoot, prepared.id, 1);
  return { repo, prepared, runsRoot, gone, resume, killed, claimFile, attempts };
}

// Requirement: a killed worker turn resumes only with its claim, keeps its pid on refusal, and notes the leftover work (issue #2665).
test("a killed worker turn resumes only with its claim, and its note names the leftover work", async () => {
  const { repo, prepared, runsRoot, gone, resume, killed, claimFile, attempts } =
    await killedLoop();
  try {
    const own = await readFile(claimFile, "utf8");

    await killed();
    await writeFile(claimFile, JSON.stringify({ ...JSON.parse(own), batchId: "another-batch" }));
    const refused = childDouble();
    await resume(refused);
    expect(refused.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "needs-owner",
      reason: "the claim is held by another batch",
      pid: gone,
      attempts,
    });

    // A second resume with the decision still pending writes no record.
    const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
    const written = (await stat(checkpoint, { bigint: true })).mtimeNs;
    await resume(refused);
    expect(refused.calls).toHaveLength(0);
    expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(written);

    await killed();
    await writeFile(claimFile, own);
    const late = childDouble();
    await resume(late, {
      beforeKeptEditsAdmission: async () => {
        await writeFile(claimFile, JSON.stringify({ ...JSON.parse(own), batchId: "late-batch" }));
      },
    });
    expect(late.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "needs-owner",
      pid: gone,
      attempts,
    });

    await killed();
    await writeFile(claimFile, own);
    const resumed = childDouble();
    await resume(resumed);
    expect(valueAfter(resumed.calls[0].args, "--worker-note")).toBe(INTERRUPTED_TURN_RULE);
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: held or unreadable session stops before attempt; covers all roles and pending recheck (issue #2683).
test.each([
  [
    "worker live holder",
    "worker",
    "interrupted-turn",
    async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }],
    "process 4242 holds a role session of this loop",
  ],
  [
    "worker unreadable process table",
    "worker",
    "interrupted-turn",
    async () => {
      throw new Error("the process table read failed");
    },
    "the held session check could not run",
  ],
  [
    "reviewer live holder",
    "reviewer",
    null,
    async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }],
    "process 4242 holds a role session of this loop",
  ],
  [
    "orchestrator live holder",
    "orchestrator",
    null,
    async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }],
    "process 4242 holds a role session of this loop",
  ],
  [
    "reviewer unreadable process table",
    "reviewer",
    null,
    async () => {
      throw new Error("the process table read failed");
    },
    "the held session check could not run",
  ],
])(
  "%s stops a resumed loop as needs-owner",
  async (_name, role, source, readProcessCommands, reason) => {
    const roles = {
      orchestrator:
        role === "orchestrator" ? { kind: "claude", sessionId: WORKER_SESSION } : { kind: "codex" },
      worker: role === "worker" ? { kind: "claude", sessionId: WORKER_SESSION } : { kind: "codex" },
      reviewer:
        role === "reviewer" ? { kind: "claude", sessionId: WORKER_SESSION } : { kind: "codex" },
    };
    const { repo, prepared, runsRoot, gone, resume, killed, claimFile, attempts } =
      await killedLoop({
        roles,
      });
    try {
      const own = await readFile(claimFile, "utf8");
      const extra =
        source === null
          ? { reconcileLoop: async () => ({ status: "resume", reason: null, pr: null }) }
          : {};

      await killed();
      const refused = childDouble();
      await resume(refused, { readProcessCommands, ...extra });
      expect(refused.calls).toHaveLength(0);
      const stopped = await readLoop(runsRoot, prepared.id, 1);
      expect(stopped).toMatchObject({
        status: "needs-owner",
        reason,
        attempts,
      });
      expect(stopped.pid).toBe(source === "interrupted-turn" ? gone : null);
      expect(await readFile(claimFile, "utf8")).toBe(own);

      const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
      const before = await stat(checkpoint, { bigint: true });
      const pending = childDouble();
      await resume(pending, { readProcessCommands, ...extra });
      expect(pending.calls).toHaveLength(0);
      expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(before.mtimeNs);

      await killed();
      const resumed = childDouble();
      await resume(resumed, { readProcessCommands: async () => [], ...extra });
      expect(resumed.calls).toHaveLength(1);
      expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(attempts + 1);
    } finally {
      await cleanupRepo(repo);
    }
  },
);

const endPid = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
  }
};

// Requirement: after a hard kill during a worker turn, resume continues and no edit is lost (issue #2665).
// Processes: the kill needs a real supervisor, headless child, and worker process.
test("a hard kill during a worker turn resumes with every edit and the local commit", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const dir = await mkdtemp(join(tmpdir(), "hard-kill-"));
  const files = hardKillFiles(dir);
  const preparedFile = join(dir, "prepared.json");
  await writeFile(preparedFile, JSON.stringify(prepared));
  const env = { HARD_KILL_DIR: dir, HARD_KILL_BASE: repo.base };
  const supervisor = execa(
    process.execPath,
    [HARD_KILL_CHILD, "--supervisor", preparedFile, runsRoot],
    { env: { ...env, HARD_KILL_PHASE: "kill" }, reject: false, stdio: "ignore" },
  );
  // A pid leaves the cleanup list at its observed exit, so a reused pid gets no signal.
  const ended = new Set();
  supervisor.then(() => ended.add(supervisor.pid));
  // The supervisor first, so it sees no child end.
  const running = () =>
    [...new Set([supervisor.pid, ...hardKillPids(dir)])].filter((pid) => !ended.has(pid));
  // A process can end with its parent, as on Windows, so a gone pid is not an error.
  const kill = () => {
    for (const pid of running()) if (pidAlive(pid)) endPid(pid);
  };
  const allEnded = () => {
    for (const pid of running()) if (!pidAlive(pid)) ended.add(pid);
    return running().length === 0 || undefined;
  };
  try {
    // The worker process can finish before the supervisor stores the child pid.
    const ready = await pollUntil(async () => {
      const mark = await readFile(files.ready, "utf8").then(JSON.parse, () => undefined);
      const running = await readLoop(runsRoot, prepared.id, 1);
      return mark !== undefined && Number.isInteger(running?.pid) ? mark : undefined;
    }, 30_000);
    kill();
    await within(supervisor, 10_000, "the killed supervisor");
    await pollUntil(allEnded, 10_000);

    const workTree = join(prepared.workTreeRoot, "issue-1");
    const read = async () => ({
      files: await Promise.all(
        ["pushed.txt", "local.txt", "staged.txt", "untracked.txt"].map((name) =>
          readFile(join(workTree, name), "base64"),
        ),
      ),
      status: (await git(["status", "--porcelain", "--untracked-files=all"], workTree)).stdout,
      staged: (await git(["diff", "--cached"], workTree)).stdout,
      head: (await git(["rev-parse", "HEAD"], workTree)).stdout,
    });
    const before = await read();
    expect(before.head).not.toBe(ready.pushed);

    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: hardKillGh(dir),
      deps: {
        cliPath: HARD_KILL_CHILD,
        notifier: noNotify,
        installSignal: false,
        env: { ...env, HARD_KILL_PHASE: "resume" },
      },
    });
    expect(await readFile(files.prompt, "utf8")).toContain(INTERRUPTED_TURN_RULE);
    expect(await read()).toEqual(before);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({ attempts: 2, pr: 1 });
  } finally {
    kill();
    await removePath(dir);
  }
}, 120_000);

// Requirement: no Claude session skips process-table read; proves no unnecessary host scan (issue #2683).
test("a resumed loop with no Claude session does not read the process table", async () => {
  const roles = {
    orchestrator: { kind: "codex" },
    worker: { kind: "codex" },
    reviewer: { kind: "codex" },
  };
  const { repo, prepared, runsRoot, attempts, resume, killed } = await killedLoop({ roles });
  try {
    await killed();
    let reads = 0;
    const resumed = childDouble();
    await resume(resumed, {
      reconcileLoop: async () => ({ status: "resume", reason: null, pr: null, uncommitted: false }),
      readProcessCommands: async () => {
        reads += 1;
        return [];
      },
    });
    expect(resumed.calls).toHaveLength(1);
    expect(reads).toBe(0);
    expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(attempts + 1);
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: stop during held check keeps stop outcome; covers cancel race (issue #2683).
test("a stop during the held-session check does not mark needs-owner", async () => {
  const session = WORKER_SESSION;
  const roles = {
    orchestrator: { kind: "codex" },
    worker: { kind: "claude", sessionId: session },
    reviewer: { kind: "codex" },
  };
  const { repo, prepared, runsRoot, attempts, resume, killed } = await killedLoop({ roles });
  try {
    await killed();
    const controller = new AbortController();
    const child = childDouble();
    const result = await resume(child, {
      signal: controller.signal,
      reconcileLoop: async () => ({ status: "resume", reason: null, pr: null, uncommitted: false }),
      readProcessCommands: async () => {
        controller.abort();
        return [{ pid: 4242, command: `claude --resume ${session}` }];
      },
    });
    expect(child.calls).toHaveLength(0);
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.attempts).toBe(attempts);
    expect(loop.status).not.toBe("needs-owner");
    expect(result.summary.status).toBe("interrupted");
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: freshRecovery path checks held session; covers queued-resume launch path (issue #2683).
// Requirement: a queued loop with an earlier attempt checks the held session on resume (issue #2683). Covers continueLoop path.
test("a queued loop with an earlier attempt checks the held session on resume", async () => {
  const session = WORKER_SESSION;
  const roles = {
    orchestrator: { kind: "codex" },
    worker: { kind: "claude", sessionId: session },
    reviewer: { kind: "codex" },
  };
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const held = childDouble({ hold: true, roles });
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: held.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await waitForLaunch(held);
    controller.abort();
    await run;
    const before = await readLoop(runsRoot, prepared.id, 1);
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "queued",
      reason: null,
      decision: null,
      decisionAnswer: null,
      pid: null,
      startTime: null,
    }));
    const claimFile = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    const own = await readFile(claimFile, "utf8");
    const refused = childDouble();
    const result = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: refused.spawn,
        installSignal: false,
        readProcessCommands: async () => [{ pid: 4242, command: `claude --resume ${session}` }],
        reconcileLoop: async () => ({
          status: "resume",
          reason: null,
          pr: null,
          uncommitted: false,
        }),
      },
    });
    expect(refused.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "needs-owner",
      reason: "process 4242 holds a role session of this loop",
      attempts: before.attempts,
    });
    expect(await readFile(claimFile, "utf8")).toBe(own);
    expect(result.exitCode).toBe(1);
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: a peer stop between the held session check and its owner stop write stays stored (issues #2683 and #2684). The other peer stop cases have no held session.
test("a peer stop before the held session stop is written stays stored", async () => {
  const roles = {
    orchestrator: { kind: "codex" },
    worker: { kind: "claude", sessionId: WORKER_SESSION },
    reviewer: { kind: "codex" },
  };
  const { repo, prepared, runsRoot, resume, killed } = await killedLoop({ roles });
  let saved = null;
  try {
    await killed();
    const refused = childDouble();
    await resume(refused, {
      readProcessCommands: async () => {
        // The store queue holds this write, so the peer record goes to the file directly.
        storeLockHook.current = async () => {
          storeLockHook.current = null;
          const loop = await readLoop(runsRoot, prepared.id, 1);
          saved = { ...loop, status: "stopped", claimState: "kept" };
          await writeFile(batchPaths(runsRoot).loop(prepared.id, 1), JSON.stringify(saved));
        };
        return [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }];
      },
    });
    expect(refused.calls).toHaveLength(0);
    expect(saved).not.toBeNull();
    expect(await readLoop(runsRoot, prepared.id, 1)).toEqual(saved);
  } finally {
    storeLockHook.current = null;
    await cleanupRepo(repo);
  }
});

// Requirement: a task that arrives during the held check replaces the old task before the spawn (issue #2683). The spawn-window test covers a later point.
test("a set-task during the held check replaces the old task before the spawn", async () => {
  const roles = {
    orchestrator: { kind: "codex" },
    worker: { kind: "claude", sessionId: WORKER_SESSION },
    reviewer: { kind: "codex" },
  };
  const { repo, prepared, runsRoot, attempts, resume, killed } = await killedLoop({ roles });
  try {
    await killed({ status: "queued", pid: null, startTime: null });
    const before = await readLoop(runsRoot, prepared.id, 1);
    const paths = batchPaths(runsRoot);
    let seen = 0;
    const readProcessCommands = async () => {
      seen += 1;
      if (seen === 1) {
        await createControlRequest({
          paths,
          batchId: prepared.id,
          record: {
            kind: "set-task",
            batchId: prepared.id,
            item: 1,
            task: "New task during the check.",
            source: { kind: "inline", name: null, at: new Date().toISOString() },
            createdAt: new Date().toISOString(),
          },
        });
      }
      return [];
    };
    const child = childDouble();
    await resume(child, {
      reconcileLoop: async () => ({ status: "resume", reason: null, pr: null, uncommitted: false }),
      readProcessCommands,
    });
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0].args[child.calls[0].args.indexOf("--task") + 1]).toBe(
      "New task during the check.",
    );
    expect(child.calls[0].args[child.calls[0].args.indexOf("--task") + 1]).not.toBe(before.task);
    expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(attempts + 1);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a recovery launch refuses an oversized stored task before the attempt.
test("a recovery launch with an oversized stored task fails before the attempt", async () => {
  const { repo, prepared, runsRoot, resume, killed, claimFile, attempts } = await killedLoop();
  try {
    await killed();
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      task: "x".repeat(65_537),
    }));
    const child = childDouble();
    const { summary } = await resume(child);
    expect(child.calls).toHaveLength(0);
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop).toMatchObject({
      status: "failed",
      reason: "task-too-large",
      attempts,
      remainingSteps: 10,
    });
    expect(loop.workTree).not.toBeNull();
    expect(loop.report.error).toContain("65537");
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "task-too-large" });
    await expect(stat(claimFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo(repo);
  }
});

/** A child whose one worker turn changed the main work tree and stopped the run (ADR 0405). */
const stoppedChild = (options = {}) =>
  childDouble({
    exitCode: 1,
    steps: 3,
    mainWorkTreeChanged: [".mcp.json"],
    mainWorkTreeStop: true,
    ...options,
  });

/** One modeled batch of item 1, whose `run` starts or resumes it with a child double. */
async function stopBatch({ prepared: overrides = {}, deps = {} } = {}) {
  const prepared = await waitPrepared([1], overrides);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const state = { ready: true, merged: false, spawned: null };
  const run = (child, resume = true) =>
    runBatch({
      prepared: { ...prepared, resume },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: scriptedGitReads(),
        notifier: noNotify,
        installSignal: false,
        readProcessCommands: async () => [],
        workTreeCleanAndPushed: async () => state.ready,
        reconcileLoop: async () =>
          state.merged
            ? { status: "succeeded", reason: null, pr: 42 }
            : { status: "resume", reason: null, pr: null },
        ...deps,
        spawn: child.spawn,
      },
    });
  const loop = () => readLoop(runsRoot, prepared.id, 1);
  const answer = async (option) => {
    const { decision } = await loop();
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: decision,
      option,
    });
    expect(answered.ok).toBe(true);
  };
  return { prepared, runsRoot, state, run, loop, answer };
}

// Requirement: the runtime stop offers the same owner decision as the orchestrator abort, and both
// answers keep their results (issue #2761, ADR 0405).
// Usefulness: not redundant, because every other case here ends the attempt with an abort action.
test.each([
  ["resume", 1, { status: "succeeded" }],
  ["abandon", 0, { status: "failed", reason: "aborted" }],
])("a runtime main work tree stop takes the owner answer %s", async (option, launches, ended) => {
  const batch = await stopBatch();
  try {
    await batch.run(stoppedChild(), false);
    const stopped = await batch.loop();
    expect(stopped).toMatchObject({ status: "needs-owner", reason: "main-work-tree-changed" });
    const { decision } = await readDecision(batch.runsRoot, batch.prepared.id, stopped.decision);
    expect(decision.evidence).toContain(".mcp.json");
    expect(decision.options.map((entry) => entry.key)).toEqual(["resume", "abandon"]);
    await batch.answer(option);
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(next.calls).toHaveLength(launches);
    expect(await batch.loop()).toMatchObject(ended);
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a recorded stop reaches the owner before the budget check, however the attempt
// ended (issue #2761).
// Usefulness: not redundant, because each case ends the attempt another way with no step left.
test.each([
  ["one SIGINT", { exitCode: 130 }],
  ["a second SIGINT", { exitCode: 130, noGate: true, error: "Canceled." }],
  ["a lost process", { exitCode: 1, noGate: true, childExit: null }],
])("a stop with no step left reaches the owner after %s", async (_name, ending) => {
  const batch = await stopBatch();
  try {
    await batch.run(stoppedChild({ steps: 10, ...ending }), false);
    expect(await batch.loop()).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
      remainingSteps: 0,
    });
    await batch.answer("resume");
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(next.calls).toHaveLength(0);
    expect(await batch.loop()).toMatchObject({
      status: "failed",
      reason: "step-budget-exhausted",
    });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an interrupted loop whose tree the gate refuses stays recoverable and starts no
// attempt. It never reads succeeded from a merged pull request. It reaches the owner once fixed.
// Usefulness: not redundant, because only this case holds a stop across resumes (issue #2761).
test("an interrupted stop with a refused gate waits for the fix, also after a merge", async () => {
  const batch = await stopBatch();
  const err = vi.spyOn(process.stderr, "write");
  try {
    batch.state.ready = false;
    const held = await batch.run(stoppedChild({ exitCode: 130 }), false);
    expect(held.summary.status).toBe("paused");
    expect(held.exitCode).toBe(1);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
    expect(err.mock.calls.flat().join("")).toMatch(/not proven clean and pushed.*\.mcp\.json/);
    expect((await readClaim(batch.runsRoot, batch.prepared.repoKey, 1)).exists).toBe(true);

    batch.state.merged = true;
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
    expect(next.calls).toHaveLength(0);

    batch.state.ready = true;
    await batch.run(next);
    expect(await batch.loop()).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
    });
    expect(next.calls).toHaveLength(0);
  } finally {
    err.mockRestore();
    await cleanupRepo();
  }
});

// Requirement: a stop whose supervisor ended before the settlement stays recoverable when the gate
// refuses it.
// Usefulness: not redundant, because only this case resumes a record that still reads running.
test("a stop that no supervisor settled stays resumable with a refused gate", async () => {
  const batch = await stopBatch();
  try {
    await batch.run(stoppedChild(), false);
    await updateLoop(batch.runsRoot, batch.prepared.id, 1, (current) => ({
      ...current,
      status: "running",
      decision: null,
    }));
    batch.state.ready = false;
    await batch.run(childDouble({ steps: 1 }));
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an uninterrupted run whose tree the gate refuses keeps the ADR 0246 failed result.
// Usefulness: not redundant, because it bounds the recoverable rule to an interrupted loop.
test("an uninterrupted stop with a refused gate keeps the aborted failure", async () => {
  const batch = await stopBatch();
  try {
    batch.state.ready = false;
    await batch.run(stoppedChild(), false);
    expect(await batch.loop()).toMatchObject({ status: "failed", reason: "aborted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a canceled or fatal worker turn records no stop, so its loop continues as before.
// Usefulness: not redundant, because the record holds the changed paths with no stop mark.
test("an interrupted loop with no stop mark continues with a refused gate", async () => {
  const batch = await stopBatch();
  try {
    batch.state.ready = false;
    await batch.run(stoppedChild({ exitCode: 130, mainWorkTreeStop: false }), false);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(next.calls).toHaveLength(1);
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a later attempt answers the stop, also when that attempt ends before it finishes.
// Usefulness: not redundant, because only this case resumes a transcript with a later segment.
test("a resumed attempt that is interrupted leaves the old stop answered", async () => {
  const batch = await stopBatch();
  try {
    await batch.run(stoppedChild(), false);
    await batch.answer("resume");
    await batch.run(childDouble({ exitCode: 130 }));
    expect(await batch.loop()).toMatchObject({ status: "interrupted", attempts: 2 });
    batch.state.ready = false;
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(next.calls).toHaveLength(1);
    expect((await batch.loop()).status).toBe("succeeded");
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a later attempt answers the stop, although it wrote no transcript before it died.
// Usefulness: not redundant, because only this case leaves the run segments behind the attempts.
test("a crash of the resumed attempt before its first write leaves the old stop answered", async () => {
  const batch = await stopBatch();
  const lost = {
    pid: process.pid,
    startTime: null,
    done: Promise.resolve({ exitCode: null }),
    stop: async () => {},
    kill: () => {},
    hardKill: () => {},
    close: () => {},
  };
  try {
    await batch.run(stoppedChild(), false);
    await batch.answer("resume");
    await batch.run({ spawn: async () => lost });
    expect(await batch.loop()).toMatchObject({
      status: "needs-owner",
      reason: "unverified-steps",
      attempts: 2,
    });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a supervisor that ends after the answered attempt is counted records no new abort.
// Usefulness: not redundant, because here no settlement runs before the resume reads the record.
test("a resume after a lost supervisor keeps the old stop answered", async () => {
  const batch = await stopBatch();
  try {
    await batch.run(stoppedChild(), false);
    await updateLoop(batch.runsRoot, batch.prepared.id, 1, (current) => ({
      ...current,
      status: "running",
      attempts: 2,
      decision: null,
    }));
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(next.calls).toHaveLength(0);
    expect(await batch.loop()).toMatchObject({ status: "needs-owner", reason: "unverified-steps" });
  } finally {
    await cleanupRepo();
  }
});

/**
 * A batch whose stopped loop takes a live task replacement, with a transcript read that fails
 * `failures` times from the launch of the replacement on.
 */
async function replaceWithFailedReads(failures) {
  let left = 0;
  const batch = await stopBatch({
    deps: {
      afterTaskReplacementQueued: () => {
        left = failures;
      },
      readTranscript: async (file) => {
        if (left > 0) {
          left -= 1;
          throw Object.assign(new Error("synthetic read failure"), { code: "EIO" });
        }
        return readFile(file, "utf8");
      },
    },
  });
  const child = stoppedChild({ hold: true });
  const run = async () => {
    const running = batch.run(child, false);
    await waitForRunningChild(batch.runsRoot, batch.prepared.id, 1);
    const call = await waitForLaunch(child);
    await call.written;
    await requestControl(batch.prepared, batch.runsRoot, replacement());
    await running;
  };
  return { ...batch, child, replace: run };
}

/** A transcript reader that fails with `code` while `failed.left` is above zero. */
const failingReads = (failed, code = "EACCES") => ({
  readTranscript: async (file) => {
    if (failed.left > 0) {
      failed.left -= 1;
      throw Object.assign(new Error("synthetic read failure"), { code });
    }
    return readFile(file, "utf8");
  },
});

const expectStopDecision = async (batch) => {
  const loop = await batch.loop();
  expect(loop).toMatchObject({ status: "needs-owner", reason: "main-work-tree-changed" });
  const { decision } = await readDecision(batch.runsRoot, batch.prepared.id, loop.decision);
  expect(decision.options.map((entry) => entry.key)).toEqual(["resume", "abandon"]);
};

// Requirement: one failed transcript read never lets a replacement skip the pending stop, and it
// starts no child.
// Usefulness: not redundant, because only here the read before the launch fails once.
test.each([
  ["an open pull request", false],
  ["a merged pull request", true],
])("one failed read keeps the pending stop with %s", async (_name, merged) => {
  const batch = await replaceWithFailedReads(1);
  try {
    batch.state.merged = merged;
    await batch.replace();
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
    expect((await batch.loop()).reason).toContain("EIO");
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect([batch.child.calls.length, next.calls.length]).toEqual([1, 0]);
    await expectStopDecision(batch);
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an unreadable transcript of a previous attempt starts no child and records no
// success.
// Usefulness: not redundant, because only here every read before the launch fails.
test("an unreadable transcript of a stopped attempt starts no replacement", async () => {
  const batch = await replaceWithFailedReads(Infinity);
  try {
    batch.state.merged = true;
    await batch.replace();
    expect(batch.child.calls).toHaveLength(1);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a denied read keeps a stop resumable, and the decision follows when the read works
// (issue #2761, ADR 0405).
// Usefulness: not redundant, because each case fails the read of another route.
test.each([
  ["the finish of the attempt", {}, 1],
  ["a resume of the held loop", {}, 2],
  ["a resume after an interrupted run", { exitCode: 130 }, 2],
])("a denied read at %s keeps the stop for a resume", async (_name, ending, failures) => {
  const failed = { left: failures };
  const batch = await stopBatch({ deps: failingReads(failed) });
  try {
    const next = childDouble({ steps: 1 });
    await batch.run(stoppedChild(ending), false);
    for (let resume = 1; resume < failures; resume += 1) await batch.run(next);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
    await batch.run(next);
    expect(next.calls).toHaveLength(0);
    await expectStopDecision(batch);
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a denied read after the owner answer keeps the answered stop resumable.
// Usefulness: not redundant, because only this record reads queued with no reason.
test("a denied read after the owner answer keeps the answered stop resumable", async () => {
  const failed = { left: 0 };
  const batch = await stopBatch({ deps: failingReads(failed) });
  try {
    await batch.run(stoppedChild(), false);
    await batch.answer("resume");
    failed.left = 1;
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
    await batch.run(next);
    expect(next.calls).toHaveLength(1);
    expect((await batch.loop()).status).toBe("succeeded");
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a replacement request that waits at the settlement of a stopped attempt never turns
// the stop into an unverified budget.
// Usefulness: not redundant, because only here the child ends by itself beside a pending request.
test("a denied read beside a pending replacement keeps the stop", async () => {
  const batch = await stopBatch({ deps: failingReads({ left: 1 }) });
  const child = stoppedChild();
  const spawn = async (options) => {
    const spawned = await child.spawn(options);
    const done = spawned.done.then(async (result) => {
      await requestControl(batch.prepared, batch.runsRoot, replacement());
      return result;
    });
    return { ...spawned, done };
  };
  try {
    await batch.run({ spawn }, false);
    expect(child.calls).toHaveLength(1);
    await expectStopDecision(batch);
  } finally {
    await cleanupRepo();
  }
});

// Requirement: with no stop, each exit keeps its origin/main result, but an unreadable transcript
// holds exit 1 and an unknown exit (issue #2761, ADR 0405).
// Usefulness: not redundant, because every other case here ends a stopped attempt.
test.each([
  [0, "readable", "succeeded", null],
  [0, "denied", "succeeded", null],
  [0, "missing", "succeeded", null],
  [1, "readable", "failed", "exit-1"],
  [1, "denied", "interrupted", "EACCES"],
  [1, "missing", "failed", "exit-1"],
  [2, "readable", "failed", "exit-2"],
  [2, "denied", "failed", "exit-2"],
  [2, "missing", "failed", "exit-2"],
  [4, "readable", "needs-owner", "pr-head-unresolved"],
  [4, "denied", "needs-owner", "pr-head-unresolved"],
  [4, "missing", "needs-owner", "pr-head-unresolved"],
  [130, "readable", "interrupted", "interrupted"],
  [130, "denied", "interrupted", "interrupted"],
  [130, "missing", "interrupted", "interrupted"],
  [null, "readable", "failed", "exit-unknown"],
  [null, "denied", "interrupted", "EACCES"],
  [null, "missing", "failed", "exit-unknown"],
])("an ordinary exit %s with a %s transcript is %s", async (exitCode, kind, status, reason) => {
  const code = { denied: "EACCES", missing: "ENOENT" }[kind];
  const batch = await stopBatch({ deps: code ? failingReads({ left: Infinity }, code) : {} });
  try {
    const child = childDouble(
      exitCode === null ? { exitCode: 1, childExit: null, noGate: true } : { exitCode, steps: 1 },
    );
    await batch.run(child, false);
    const loop = await batch.loop();
    expect(loop.status).toBe(status);
    expect(loop.reason ?? "null").toContain(String(reason));
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an ordinary exit 1 that was held for a denied read gets its terminal reason when the
// read works.
// Usefulness: not redundant, because only here a loop with no stop resumes from the hold.
test("a held ordinary exit 1 ends with its reason after the read works", async () => {
  const failed = { left: 1 };
  const batch = await stopBatch({ deps: failingReads(failed) });
  try {
    await batch.run(childDouble({ exitCode: 1, steps: 1 }), false);
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(next.calls).toHaveLength(0);
    expect(await batch.loop()).toMatchObject({ status: "failed", reason: "exit-1" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a resume after a denied read selects the reviewer fallback that the settlement
// would have selected (issue #2761, ADR 0381).
// Usefulness: not redundant, because only here the settlement of a reviewer refusal fails its read.
test("a held reviewer refusal continues with the fallback reviewer", async () => {
  const batch = await stopBatch({
    prepared: { fallbackReviewer: { kind: "claude", model: null, effort: null } },
    deps: failingReads({ left: 1 }),
  });
  try {
    const refused = { exitCode: 1, reviewerRefusal: true, abort: "refused" };
    await batch.run(childDouble(refused), false);
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(valueAfter(next.calls[0].args, "--reviewer")).toBe("claude");
    expect((await batch.loop()).status).toBe("succeeded");
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an answered resume reads the clean-and-pushed result one time (issue #2761,
// ADR 0405). A later change of the work tree or the remote head ends no loop.
// Usefulness: not redundant, because each case continues on another path of the recorded abort.
test.each([
  ["the plain stop", {}, false],
  ["a refused worker model", { workerRefusalModel: "p/m1" }, false],
  ["a rate limit", { workerRateLimitedResetAt: "2999-01-01T00:00:00Z" }, false],
  ["a replaced task", {}, true],
])("a change before or after the answered gate never ends %s", async (name, evidence, replaced) => {
  const reads = [];
  const batch = await stopBatch({
    prepared: { worker: "opencode", workerModel: "p/m1", fallbackWorkerModel: "p/m2" },
    deps: { workTreeCleanAndPushed: async () => reads.shift() ?? true },
  });
  const changed = {
    "a refused worker model": "refusalMainWorkTreeChanged",
    "a rate limit": "rateLimitMainWorkTreeChanged",
  }[name];
  const stopped = stoppedChild({
    steps: 2,
    ...(changed ? { mainWorkTreeChanged: null, [changed]: [".mcp.json"] } : {}),
    ...evidence,
    hold: replaced,
  });
  try {
    const first = batch.run(stopped, false);
    if (replaced) {
      await waitForRunningChild(batch.runsRoot, batch.prepared.id, 1);
      await (
        await waitForLaunch(stopped)
      ).written;
      await requestControl(batch.prepared, batch.runsRoot, replacement());
    }
    await first;
    await batch.answer("resume");
    const next = childDouble({ steps: 1 });
    // A change before the gate reads the work tree holds the answered stop.
    reads.push(false);
    await batch.run(next);
    expect(next.calls).toHaveLength(0);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
    reads.push(true, false, false);
    await batch.run(next);
    expect(next.calls).toHaveLength(1);
    expect((await batch.loop()).status).toBe("succeeded");
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a queued replacement of an unsettled stop keeps a refused gate recoverable.
// Usefulness: not redundant, because the replacement clears the interrupted or running status.
test("a queued replacement of an unsettled stop keeps a dirty tree held", async () => {
  const batch = await stopBatch();
  try {
    await batch.run(stoppedChild(), false);
    await updateLoop(batch.runsRoot, batch.prepared.id, 1, (current) => ({
      ...current,
      status: "running",
      decision: null,
    }));
    batch.state.ready = false;
    await requestControl(batch.prepared, batch.runsRoot, replacement());
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    await batch.run(next);
    expect(next.calls).toHaveLength(0);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a resumed turn that fails before an orchestrator action keeps the stopped result
// due, so the loop stays resumable.
// Usefulness: not redundant, because this attempt answered the stop and still has to deliver it.
test("a failed delivery of the stopped result stays resumable", async () => {
  const batch = await stopBatch();
  try {
    await batch.run(stoppedChild(), false);
    await batch.answer("resume");
    await batch.run(childDouble({ exitCode: 1, error: "quota" }));
    expect(await batch.loop()).toMatchObject({ status: "interrupted", attempts: 2 });
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(next.calls).toHaveLength(1);
    expect((await batch.loop()).status).toBe("succeeded");
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an interrupted stop stays recoverable when its record already holds exit 1.
// Usefulness: not redundant, because only the interrupted status marks this attempt as ended early.
test("a lost process after its exit 1 record stays held across resumes", async () => {
  const batch = await stopBatch();
  try {
    batch.state.ready = false;
    await batch.run(stoppedChild({ childExit: null }), false);
    await batch.run(childDouble({ steps: 1 }));
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a task replacement that canceled a stopped attempt keeps a refused stop recoverable.
// Usefulness: not redundant, because this record reads neither running nor interrupted.
test("a task replacement of a stopped attempt with a refused gate stays held", async () => {
  const batch = await stopBatch();
  const child = stoppedChild({ exitCode: 130, hold: true });
  try {
    batch.state.ready = false;
    const running = batch.run(child, false);
    await waitForRunningChild(batch.runsRoot, batch.prepared.id, 1);
    await (
      await waitForLaunch(child)
    ).written;
    await requestControl(batch.prepared, batch.runsRoot, replacement());
    await running;
    expect(child.calls).toHaveLength(1);
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a refused worker model beside a stop keeps a refused gate recoverable (ADR 0282).
// Usefulness: not redundant, because the refusal rule reads the gate on its own path.
test("a held stop beside a worker refusal stays held across resumes", async () => {
  const batch = await stopBatch({ prepared: { worker: "opencode", workerModel: "p/m1" } });
  try {
    batch.state.ready = false;
    await batch.run(
      stoppedChild({
        exitCode: 130,
        steps: 2,
        mainWorkTreeChanged: null,
        workerRefusalModel: "p/m1",
        refusalMainWorkTreeChanged: [".mcp.json"],
      }),
      false,
    );
    await batch.run(childDouble({ steps: 1 }));
    expect(await batch.loop()).toMatchObject({ status: "interrupted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an interrupted batch still records the decision for a stopped attempt that exited 1.
// Usefulness: not redundant, because only here the interrupt arrives with an exit 1 attempt.
test("an interrupted batch records the owner decision for a stop that exited 1", async () => {
  const controller = new AbortController();
  const batch = await stopBatch({ deps: { signal: controller.signal } });
  try {
    await batch.run(stoppedChild({ beforeWrite: () => controller.abort() }), false);
    expect(await batch.loop()).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
    });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a task replacement of a stopped attempt with no step left still asks the owner.
// Usefulness: not redundant, because a replacement takes its own budget check and launch path.
test("a task replacement of a stopped attempt asks the owner before any result", async () => {
  const batch = await stopBatch();
  const child = stoppedChild({ steps: 10, hold: true });
  try {
    const running = batch.run(child, false);
    await waitForRunningChild(batch.runsRoot, batch.prepared.id, 1);
    await (
      await waitForLaunch(child)
    ).written;
    await requestControl(batch.prepared, batch.runsRoot, replacement());
    await running;
    expect(child.calls).toHaveLength(1);
    expect(await batch.loop()).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
    });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a refused or rate-limited worker model beside a stop stays recorded (ADR 0282,
// ADR 0380, ADR 0405). The resumed attempt then uses the fallback model.
// Usefulness: not redundant, because both readers must count the runtime stop as an aborted run.
test.each([
  ["refusal", { workerRefusalModel: "p/m1", refusalMainWorkTreeChanged: [".mcp.json"] }],
  [
    "rate limit",
    {
      workerRateLimitedResetAt: "2999-01-01T00:00:00Z",
      rateLimitMainWorkTreeChanged: [".mcp.json"],
    },
  ],
  [
    "refusal of an interrupted run",
    {
      exitCode: 130,
      workerRefusalModel: "p/m1",
      refusalMainWorkTreeChanged: [".mcp.json"],
    },
  ],
])("a runtime main work tree stop keeps the worker %s evidence", async (_name, evidence) => {
  const batch = await stopBatch({
    prepared: { worker: "opencode", workerModel: "p/m1", fallbackWorkerModel: "p/m2" },
  });
  try {
    await batch.run(stoppedChild({ steps: 2, mainWorkTreeChanged: null, ...evidence }), false);
    expect((await batch.loop()).reason).toBe("main-work-tree-changed");
    await batch.answer("resume");
    const next = childDouble({ steps: 1 });
    await batch.run(next);
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--worker-model")).toBe("p/m2");
  } finally {
    await cleanupRepo();
  }
});
