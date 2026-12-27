import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { applyTaskControl, createControlRequest } from "../../src/batch/controls.mjs";
import { answerDecision, readDecision } from "../../src/batch/decisions.mjs";
import { queuedLoop } from "../../src/batch/loop-records.mjs";
import {
  acquireClaim,
  batchPaths,
  createBatchStore,
  readLoop,
  readManifest,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
import { newBatchId, runBatch } from "../../src/batch/supervisor.mjs";
import { taskIdentityDigest, WORKER_REFUSAL_UNCOMMITTED_RULE } from "../../src/batch/worker.mjs";
import {
  batchRepo,
  childDouble,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
  valueAfter,
} from "./supervisor-helpers.mjs";

const RESET_AT = "2099-01-01T00:00:00.000Z";
const WORKER_SESSION = "11111111-2222-4333-8444-555555555555";

function storedManifest(prepared, issues, settings = {}, extra = {}) {
  return {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    createdAt: new Date().toISOString(),
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues,
    items: issues.map((issue) => ({
      kind: "issue",
      number: issue,
      key: issue,
      mode: "work-first",
      task: null,
    })),
    skipped: [],
    status: "failed",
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
      ...settings,
    },
    ...extra,
  };
}

function recordedWorkTree(prepared, issue) {
  const workTreePath = join(prepared.workTreeRoot, `issue-${issue}`);
  return {
    path: workTreePath,
    canonicalPath: workTreePath,
    dev: "1",
    ino: "1",
    branch: `batch/${prepared.id}/${issue}`,
  };
}

async function storedRateLimitAttempt(
  prepared,
  runsRoot,
  { rateLimitedWorkerModels = [], mainWorkTreeChanged = null, roles = null } = {},
) {
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { status: "running", rateLimitedWorkerModels },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "running",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: 2 ** 30,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    workTree: prepared.workTreeRoot,
    pid: 2 ** 30,
    startTime: null,
  });
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: roles ?? { worker: { kind: "opencode", model: "p/m1", effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: {
            role: "worker",
            status: "error",
            quotaExhausted: true,
            quotaResetAt: RESET_AT,
            ...(mainWorkTreeChanged === null ? {} : { mainWorkTreeChanged }),
          },
        },
        {
          type: "action",
          action: {
            action: "abort",
            reason:
              mainWorkTreeChanged === null ? "worker rate limited" : "The main work tree changed.",
          },
        },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  return { loop, paths };
}

function captureProgress() {
  const lines = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return { lines, restore: () => spy.mockRestore() };
}

let sharedRateLimitPrepared = null;
async function rateLimitPrepared() {
  if (sharedRateLimitPrepared === null) {
    sharedRateLimitPrepared = preparedFor(await batchRepo(), [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      fallbackWorkerModel: "p/m2",
    });
  }
  const base = await sharedRateLimitPrepared;
  const id = newBatchId();
  return { ...base, id, workTreeRoot: join(base.workTreeRoot, id) };
}

// Usefulness: verifies acceptance: a rate-limited abort continues the loop on the usable fallback.
// Not redundant: the kept-edits note and manifest record are part of the same stop rule.
test("a rate-limit abort continues with the fallback and records the reset time", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerRateLimitedResetAt: RESET_AT,
    abort: "worker rate limited",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 2, pr: 42 });
  const spawn = (options) =>
    failed.calls.length === 0 ? failed.spawn(options) : resumed.spawn(options);
  const progress = captureProgress();
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async ({ loop }) =>
          loop.workerRefusalEditsKept === true
            ? {
                status: "resume",
                reason: null,
                pr: 42,
                uncommitted: true,
                uncommittedSource: "worker-refusal",
              }
            : {
                status: "needs-owner",
                reason: "the work tree holds uncommitted changes",
                pr: null,
              },
        notifier: noNotify,
        spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      fallbackWorkerUsed: true,
      fallbackWorkerModel: "p/m2",
    });
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
      valueAfter(failed.calls[0].args, "--transcript"),
    );
    expect(resumed.calls[0].cwd).toBe(failed.calls[0].cwd);
    expect(valueAfter(resumed.calls[0].args, "--worker-note")).toBe(
      WORKER_REFUSAL_UNCOMMITTED_RULE,
    );
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.rateLimitedWorkerModels).toEqual([{ model: "p/m1", resetAt: RESET_AT }]);
    expect(manifest.refusedWorkerModels ?? []).toEqual([]);
    const line = progress.lines.find((entry) => entry.includes("p/m1"));
    expect(line).toContain(RESET_AT);
    expect(line).toContain("p/m2");
    expect(line).toContain("issue 1");
  } finally {
    progress.restore();
  }
});

// Usefulness: verifies decision 7: no usable fallback stops needs-owner and resume continues on the same loop.
// Not redundant: the answer path keeps edits and the transcript while no fallback exists.
test("a rate-limit stop without fallback offers needs-owner and resume keeps the loop state", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerRateLimitedResetAt: RESET_AT,
    abort: "worker rate limited",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  let run = 1;
  const spawn = (options) => {
    if (run === 1) return failed.spawn(options);
    return resumed.spawn(options);
  };
  const reconcileLoop = async ({ loop }) =>
    loop.workerRefusalEditsKept === true
      ? {
          status: "resume",
          reason: null,
          pr: 42,
          uncommitted: true,
          uncommittedSource: "worker-refusal",
        }
      : { status: "needs-owner", reason: "the work tree holds uncommitted changes", pr: null };
  try {
    const first = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, reconcileLoop, notifier: noNotify, spawn, installSignal: false },
    });
    expect(first.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "worker-rate-limited",
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    const decision = await readDecision(runsRoot, prepared.id, stopped.decision);
    expect(decision.ok).toBe(true);
    expect(decision.decision.evidence).toContain("p/m1");
    expect(decision.decision.evidence).toContain(RESET_AT);
    expect(decision.decision.options.map((option) => option.key)).toEqual(["resume", "abandon"]);
    expect(stopped.workerRefusalEditsKept).toBe(true);
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({ ...loop, pid: null, startTime: null }));
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    run = 2;
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, reconcileLoop, notifier: noNotify, spawn, installSignal: false },
    });
    expect(second.summary.loops[0].status).toBe("succeeded");
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
      valueAfter(failed.calls[0].args, "--transcript"),
    );
    expect(valueAfter(resumed.calls[0].args, "--max-steps")).toBe("8");
    expect(valueAfter(resumed.calls[0].args, "--worker-note")).toBe(
      WORKER_REFUSAL_UNCOMMITTED_RULE,
    );
  } finally {
    // captured paths are cleaned by the helpers after all
  }
});

// Usefulness: verifies the resume launch path uses the same rate-limit fallback rule as the live finish.
// Not redundant: this enters through batch resume with a stored aborted transcript.
test("batch resume continues a rate-limit loop with the fallback and records the reset", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const manifest = storedManifest(prepared, [1], { fallbackWorkerModel: "p/m2" });
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "running",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: 2 ** 30,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    workTree: prepared.workTreeRoot,
    pid: 2 ** 30,
    startTime: null,
  });
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "opencode", model: "p/m1", effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: {
            role: "worker",
            status: "error",
            quotaExhausted: true,
            quotaResetAt: RESET_AT,
          },
        },
        { type: "action", action: { action: "abort", reason: "worker rate limited" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  const { summary } = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: fallback.spawn, installSignal: false },
  });
  expect(fallback.calls).toHaveLength(1);
  expect(valueAfter(fallback.calls[0].args, "--worker-model")).toBe("p/m2");
  expect(valueAfter(fallback.calls[0].args, "--continue-from")).toBe(loop.transcript);
  expect(summary.loops[0].status).toBe("succeeded");
  expect((await readManifest(runsRoot, prepared.id)).rateLimitedWorkerModels).toEqual([
    { model: "p/m1", resetAt: RESET_AT },
  ]);
});

// Usefulness: verifies a fresh queued item uses the fallback before the reset and the primary after it.
// Not redundant: both clock sides and the new-process manifest read are covered together.
test("a queued item uses the fallback before the reset and the primary after it", async () => {
  for (const [resetAt, expected] of [
    [RESET_AT, "p/m2"],
    ["2020-01-01T00:00:00.000Z", "p/m1"],
  ]) {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      fallbackWorkerModel: "p/m2",
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const paths = batchPaths(runsRoot);
    const manifest = storedManifest(
      prepared,
      [1],
      { fallbackWorkerModel: "p/m2" },
      { status: "running", rateLimitedWorkerModels: [{ model: "p/m1", resetAt }] },
    );
    const loop = queuedLoop(paths, prepared.id, manifest.items[0], 10);
    await createBatchStore(runsRoot, manifest, [loop]);
    const child = childDouble({ exitCode: 0, steps: 0 });
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(summary.loops[0].status).toBe("succeeded");
    expect(child.calls).toHaveLength(1);
    expect(valueAfter(child.calls[0].args, "--worker-model")).toBe(expected);
  }
});

// Usefulness: verifies a fallback already rate limited before its reset is not usable.
// Not redundant: the no-fallback case leaves the manifest without a fallback entry.
test("a fallback rate limited before its reset stops the loop as needs-owner", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    {
      status: "running",
      rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }],
    },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, manifest.items[0], 10),
    status: "running",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: 2 ** 30,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    workTree: prepared.workTreeRoot,
    pid: 2 ** 30,
    startTime: null,
  });
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "opencode", model: "p/m1", effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: {
            role: "worker",
            status: "error",
            quotaExhausted: true,
            quotaResetAt: RESET_AT,
          },
        },
        { type: "action", action: { action: "abort", reason: "worker rate limited" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  const child = childDouble({ exitCode: 0, steps: 1 });
  const { summary } = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
  });
  expect(child.calls).toHaveLength(0);
  expect(summary.loops[0]).toMatchObject({ status: "needs-owner", reason: "worker-rate-limited" });
});
// The scripted Git reads of the clean-and-pushed gate that the main work tree stop runs.
function rateLimitGitReads() {
  return async (args) => {
    if (args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "rev-parse") return { exitCode: 0, stdout: "c0ffee", stderr: "" };
    if (args[0] === "ls-remote") return { exitCode: 0, stdout: "c0ffee\trefs/heads/x", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "unexpected git" };
  };
}

// Usefulness: verifies an owner resume after a main work tree stop applies the usable rate-limit fallback.
// Not redundant: the live finish stops on the main work tree change before any fallback.
test("an owner resume after a rate-limit main work tree stop uses the fallback model", async () => {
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
    workerRateLimitedResetAt: RESET_AT,
    rateLimitMainWorkTreeChanged: [".mcp.json"],
    abort: "worker rate limited",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  try {
    const stopped = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: rateLimitGitReads(),
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
      },
    });
    expect(stopped.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
    });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: loop.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: rateLimitGitReads(),
        notifier: noNotify,
        spawn: resumed.spawn,
        installSignal: false,
      },
    });
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
      valueAfter(first.calls[0].args, "--transcript"),
    );
    expect(second.summary.loops[0].status).toBe("succeeded");
  } finally {
    // Shared cleanup runs after all tests in the helper module.
  }
});

// Usefulness: verifies one attempt asks the main work tree question then the rate-limit question once.
// Not redundant: no other case resumes both stops in order on one transcript.
test("a main work tree change and a rate limit ask each question once on the same transcript", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerRateLimitedResetAt: RESET_AT,
    rateLimitMainWorkTreeChanged: [".mcp.json"],
    abort: "worker rate limited",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const spawn = (options) =>
    failed.calls.length === 0 ? failed.spawn(options) : resumed.spawn(options);
  const deps = {
    ...fakeGitDeps,
    git: rateLimitGitReads(),
    notifier: noNotify,
    spawn,
    installSignal: false,
  };
  const first = await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
  expect(first.summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "main-work-tree-changed",
  });
  const mainLoop = await readLoop(runsRoot, prepared.id, 1);
  expect((await readDecision(runsRoot, prepared.id, mainLoop.decision)).decision.reason).toBe(
    "main-work-tree-changed",
  );
  await answerDecision({
    runsRoot,
    batchId: prepared.id,
    decisionId: mainLoop.decision,
    option: "resume",
  });
  const second = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps,
  });
  expect(second.summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "worker-rate-limited",
  });
  const rateLoop = await readLoop(runsRoot, prepared.id, 1);
  expect(rateLoop.decision).not.toBe(mainLoop.decision);
  expect(rateLoop.stoppedContinuation).toMatchObject({ mainWorkTreeAnswered: true });
  expect(failed.calls).toHaveLength(1);
  expect(resumed.calls).toHaveLength(0);
  await answerDecision({
    runsRoot,
    batchId: prepared.id,
    decisionId: rateLoop.decision,
    option: "resume",
  });
  const third = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps,
  });
  expect(resumed.calls).toHaveLength(1);
  expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m1");
  expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
    valueAfter(failed.calls[0].args, "--transcript"),
  );
  expect(third.summary.loops[0].status).toBe("succeeded");
});

// Usefulness: verifies an abandon answer on the second stop ends the loop without another question.
// Not redundant: the resume row of the same stop pair runs the child.
test("an abandon answer on the rate-limit stop ends the loop without another question", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerRateLimitedResetAt: RESET_AT,
    rateLimitMainWorkTreeChanged: [".mcp.json"],
    abort: "worker rate limited",
  });
  const deps = {
    ...fakeGitDeps,
    git: rateLimitGitReads(),
    notifier: noNotify,
    spawn: failed.spawn,
    installSignal: false,
  };
  const progress = captureProgress();
  const rateLimitLines = () => progress.lines.filter((line) => line.includes("rate limited until"));
  try {
    await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
    expect(rateLimitLines()).toHaveLength(0);
    const mainLoop = await readLoop(runsRoot, prepared.id, 1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: mainLoop.decision,
      option: "resume",
    });
    await runBatch({ prepared: { ...prepared, resume: true }, runsRoot, gh: fakeGh(), deps });
    expect(rateLimitLines()).toHaveLength(1);
    expect(rateLimitLines()[0]).toContain("stopping as needs-owner (worker-rate-limited)");
    const rateLoop = await readLoop(runsRoot, prepared.id, 1);
    expect(rateLoop.reason).toBe("worker-rate-limited");
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: rateLoop.decision,
      option: "abandon",
    });
    const ended = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(ended.summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "owner-abandoned",
    });
    expect(rateLimitLines()).toHaveLength(1);
    expect(failed.calls).toHaveLength(1);
  } finally {
    progress.restore();
  }
});

// Usefulness: verifies an interrupted launch keeps the main work tree answer through a rate limit.
// Not redundant: no other case blocks the rate-limit fallback at the final admission point.
test("a rate-limit fallback blocked at admission keeps the main work tree answer", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerRateLimitedResetAt: RESET_AT,
    rateLimitMainWorkTreeChanged: [".mcp.json"],
    abort: "worker rate limited",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const spawn = (options) =>
    failed.calls.length === 0 ? failed.spawn(options) : resumed.spawn(options);
  const progress = captureProgress();
  const deps = {
    ...fakeGitDeps,
    git: rateLimitGitReads(),
    notifier: noNotify,
    spawn,
    installSignal: false,
  };
  try {
    await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
    const mainLoop = await readLoop(runsRoot, prepared.id, 1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: mainLoop.decision,
      option: "resume",
    });
    const blocked = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...deps,
        reconcileLoop: async () => {
          await updateManifest(runsRoot, prepared.id, (value) => ({
            ...value,
            refusedWorkerModels: ["p/m2"],
          }));
          return { status: "resume", reason: null, pr: 42 };
        },
      },
    });
    expect(blocked.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "worker-rate-limited",
    });
    const rateLoop = await readLoop(runsRoot, prepared.id, 1);
    expect(rateLoop.stoppedContinuation).toMatchObject({ mainWorkTreeAnswered: true });
    expect(resumed.calls).toHaveLength(0);
    const actions = progress.lines.filter((line) => line.includes("rate limited until"));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toContain("worker-rate-limited");
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: rateLoop.decision,
      option: "resume",
    });
    const continued = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
      valueAfter(failed.calls[0].args, "--transcript"),
    );
    expect(continued.summary.loops[0].status).toBe("succeeded");
    const allActions = progress.lines.filter((line) => line.includes("rate limited until"));
    expect(allActions).toHaveLength(2);
    expect(allActions[1]).toContain("continuing with the worker model p/m1");
  } finally {
    progress.restore();
  }
});

// Usefulness: verifies a rate-limit answer survives repeated held session stops without repeat lines.
// Not redundant: the same holder remains across two resumed attempts before the child starts.
test("a rate-limit answer survives repeated held session stops without a repeat line", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerRateLimitedResetAt: RESET_AT,
    abort: "worker rate limited",
    pr: 42,
    roles: {
      orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
      worker: { kind: "opencode", model: "p/m1", effort: null, sessionId: null },
      reviewer: { kind: "claude", model: null, effort: null, sessionId: WORKER_SESSION },
    },
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const spawn = (options) =>
    failed.calls.length === 0 ? failed.spawn(options) : resumed.spawn(options);
  const liveHolder = async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }];
  const deps = {
    ...fakeGitDeps,
    notifier: noNotify,
    spawn,
    installSignal: false,
    readProcessCommands: async () => [],
  };
  const progress = captureProgress();
  const rateLimitLines = () => progress.lines.filter((line) => line.includes("rate limited until"));
  try {
    await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
    expect(rateLimitLines()).toHaveLength(1);
    expect(rateLimitLines()[0]).toContain("stopping as needs-owner (worker-rate-limited)");
    const rateLoop = await readLoop(runsRoot, prepared.id, 1);
    expect(rateLoop.reason).toBe("worker-rate-limited");
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: rateLoop.decision,
      option: "resume",
    });
    for (const prior of [rateLoop.decision, null]) {
      const held = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: { ...deps, readProcessCommands: liveHolder },
      });
      expect(held.summary.loops[0]).toMatchObject({
        status: "needs-owner",
        reason: "process 4242 holds a role session of this loop",
      });
      expect(resumed.calls).toHaveLength(0);
      expect(rateLimitLines()).toHaveLength(1);
      const heldLoop = await readLoop(runsRoot, prepared.id, 1);
      if (prior !== null) expect(heldLoop.decision).not.toBe(prior);
      await answerDecision({
        runsRoot,
        batchId: prepared.id,
        decisionId: heldLoop.decision,
        option: "resume",
      });
    }
    const continued = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
      valueAfter(failed.calls[0].args, "--transcript"),
    );
    expect(continued.summary.loops[0].status).toBe("succeeded");
    expect(rateLimitLines()).toHaveLength(2);
    expect(rateLimitLines()[1]).toContain("continuing with the worker model p/m1");
    expect(rateLimitLines().some((line) => line.includes("process 4242"))).toBe(false);
  } finally {
    progress.restore();
  }
});

// Usefulness: verifies a new attempt with a new main work tree change asks that question again.
// Not redundant: a kept answer from the prior attempt must not suppress a new stop.
test("a new attempt with a new main work tree change asks again", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerRateLimitedResetAt: RESET_AT,
    rateLimitMainWorkTreeChanged: [".mcp.json"],
    abort: "worker rate limited",
    pr: 42,
  });
  const secondFail = childDouble({
    exitCode: 1,
    steps: 1,
    mainWorkTreeChanged: [".env"],
    abort: "the main work tree changed again",
    pr: 42,
  });
  const final = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const children = [failed, secondFail, final];
  let index = 0;
  const spawn = (options) => children[Math.min(index++, children.length - 1)].spawn(options);
  const deps = {
    ...fakeGitDeps,
    git: rateLimitGitReads(),
    notifier: noNotify,
    spawn,
    installSignal: false,
  };
  await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
  const mainLoop = await readLoop(runsRoot, prepared.id, 1);
  await answerDecision({
    runsRoot,
    batchId: prepared.id,
    decisionId: mainLoop.decision,
    option: "resume",
  });
  await runBatch({ prepared: { ...prepared, resume: true }, runsRoot, gh: fakeGh(), deps });
  const rateLoop = await readLoop(runsRoot, prepared.id, 1);
  await answerDecision({
    runsRoot,
    batchId: prepared.id,
    decisionId: rateLoop.decision,
    option: "resume",
  });
  const next = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps,
  });
  expect(secondFail.calls).toHaveLength(1);
  expect(next.summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "main-work-tree-changed",
  });
  expect((await readLoop(runsRoot, prepared.id, 1)).decision).not.toBe(rateLoop.decision);
  expect(final.calls).toHaveLength(0);
  expect(secondFail.calls).toHaveLength(1);
});

// Usefulness: verifies one rate-limit stop prints one fallback line when an interrupted launch repeats it.
// Not redundant: no other case reports the same stop action across two supervisor runs.
test("an interrupted fallback launch reports one line for the same stop action", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerRateLimitedResetAt: RESET_AT,
    rateLimitMainWorkTreeChanged: [".mcp.json"],
    abort: "worker rate limited",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const spawn = (options) =>
    failed.calls.length === 0 ? failed.spawn(options) : resumed.spawn(options);
  const progress = captureProgress();
  const deps = {
    ...fakeGitDeps,
    git: rateLimitGitReads(),
    notifier: noNotify,
    spawn,
    installSignal: false,
  };
  try {
    await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
    const mainLoop = await readLoop(runsRoot, prepared.id, 1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: mainLoop.decision,
      option: "resume",
    });
    const controller = new AbortController();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...deps,
        signal: controller.signal,
        reconcileLoop: async () => {
          controller.abort();
          return { status: "resume", reason: null, pr: 42 };
        },
      },
    });
    expect(resumed.calls).toHaveLength(0);
    const continuationLines = () =>
      progress.lines.filter((line) => line.includes("continuing with"));
    expect(continuationLines()).toHaveLength(0);
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(resumed.calls).toHaveLength(1);
    expect(second.summary.loops[0].status).toBe("succeeded");
    const fallbackLines = continuationLines().filter((line) =>
      line.includes("continuing with the fallback worker model p/m2"),
    );
    expect(fallbackLines).toHaveLength(1);
  } finally {
    progress.restore();
  }
});

// Usefulness: verifies an interrupted configured-model continuation prints no line before spawn.
// Not redundant: the fallback continuation has a separate model line and path.
test("an interrupted configured-model launch prints no continuation line before spawn", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerRateLimitedResetAt: RESET_AT,
    abort: "worker rate limited",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const spawn = (options) =>
    failed.calls.length === 0 ? failed.spawn(options) : resumed.spawn(options);
  const progress = captureProgress();
  const deps = {
    ...fakeGitDeps,
    notifier: noNotify,
    spawn,
    installSignal: false,
  };
  const continuationLines = () => progress.lines.filter((line) => line.includes("continuing with"));
  try {
    await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
    const rateLoop = await readLoop(runsRoot, prepared.id, 1);
    expect(rateLoop.reason).toBe("worker-rate-limited");
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: rateLoop.decision,
      option: "resume",
    });
    const controller = new AbortController();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...deps,
        signal: controller.signal,
        reconcileLoop: async () => {
          controller.abort();
          return { status: "resume", reason: null, pr: 42 };
        },
      },
    });
    expect(resumed.calls).toHaveLength(0);
    expect(continuationLines()).toHaveLength(0);
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(resumed.calls).toHaveLength(1);
    expect(second.summary.loops[0].status).toBe("succeeded");
    expect(continuationLines()).toHaveLength(1);
    expect(continuationLines()[0]).toContain("continuing with the worker model p/m1");
  } finally {
    progress.restore();
  }
});

// Usefulness: verifies a blocked fallback line appears once when the fallback later becomes usable.
// Not redundant: the stale mark suppressed the actual spawn line after a later reset.
test("a blocked fallback that later becomes usable prints its actual launch line", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerRateLimitedResetAt: RESET_AT,
    rateLimitMainWorkTreeChanged: [".mcp.json"],
    abort: "worker rate limited",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const spawn = (options) =>
    failed.calls.length === 0 ? failed.spawn(options) : resumed.spawn(options);
  const FALLBACK_RESET = "2026-12-28T00:00:00.000Z";
  let now = Date.parse("2026-12-27T12:00:00.000Z");
  const deps = {
    ...fakeGitDeps,
    git: rateLimitGitReads(),
    notifier: noNotify,
    spawn,
    installSignal: false,
    wallNow: () => now,
  };
  const progress = captureProgress();
  const rateLimitLines = () => progress.lines.filter((line) => line.includes("rate limited until"));
  const continuationLines = () => progress.lines.filter((line) => line.includes("continuing with"));
  try {
    await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
    const mainLoop = await readLoop(runsRoot, prepared.id, 1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: mainLoop.decision,
      option: "resume",
    });
    const controller = new AbortController();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...deps,
        signal: controller.signal,
        reconcileLoop: async () => {
          controller.abort();
          return { status: "resume", reason: null, pr: 42 };
        },
      },
    });
    expect(resumed.calls).toHaveLength(0);
    expect(continuationLines()).toHaveLength(0);
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      rateLimitedWorkerModels: [
        ...(value.rateLimitedWorkerModels ?? []),
        { model: "p/m2", resetAt: FALLBACK_RESET },
      ],
    }));
    const blocked = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(blocked.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "worker-rate-limited",
    });
    expect(continuationLines()).toHaveLength(0);
    expect(rateLimitLines()).toHaveLength(1);
    const rateLoop = await readLoop(runsRoot, prepared.id, 1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: rateLoop.decision,
      option: "resume",
    });
    now = Date.parse("2026-12-28T12:00:00.000Z");
    const continued = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(continued.summary.loops[0].status).toBe("succeeded");
    expect(continuationLines()).toHaveLength(1);
    expect(continuationLines()[0]).toContain("continuing with the fallback worker model p/m2");
    expect(rateLimitLines()).toHaveLength(2);
    expect(rateLimitLines()[0]).toContain("stopping as needs-owner (worker-rate-limited)");
  } finally {
    progress.restore();
  }
});

// Requirement: an answered rate-limit resume keeps its answer when the fallback is limited again.
test("an answered rate-limit resume keeps its answer at final admission", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const R1 = "2027-01-02T00:00:00.000Z";
  const R2 = "2027-01-04T00:00:00.000Z";
  let now = Date.parse("2027-01-01T00:00:00.000Z");
  await storedRateLimitAttempt(prepared, runsRoot, {
    rateLimitedWorkerModels: [{ model: "p/m2", resetAt: R1 }],
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const deps = {
    ...fakeGitDeps,
    notifier: noNotify,
    spawn: resumed.spawn,
    installSignal: false,
    wallNow: () => now,
  };
  const progress = captureProgress();
  const rateLimitLines = () => progress.lines.filter((line) => line.includes("rate limited until"));
  try {
    await runBatch({ prepared: { ...prepared, resume: true }, runsRoot, gh: fakeGh(), deps });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({ status: "needs-owner", reason: "worker-rate-limited" });
    expect(stopped.attempts).toBe(1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "resume",
    });
    now = Date.parse("2027-01-03T00:00:00.000Z");
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...deps,
        reconcileLoop: async () => {
          await updateManifest(runsRoot, prepared.id, (value) => ({
            ...value,
            rateLimitedWorkerModels: [
              ...(value.rateLimitedWorkerModels ?? []),
              { model: "p/m2", resetAt: R2 },
            ],
          }));
          return { status: "resume", reason: null, pr: 42 };
        },
      },
    });
    expect(resumed.calls).toHaveLength(1);
    expect(second.summary.loops[0].status).toBe("succeeded");
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m1");
    expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(2);
    expect(rateLimitLines().filter((line) => line.includes("worker-rate-limited"))).toHaveLength(1);
    expect(
      rateLimitLines().filter((line) => line.includes("continuing") && line.includes("p/m1")),
    ).toHaveLength(1);
  } finally {
    progress.restore();
  }
});

// Requirement: an answered rate-limit resume rejects a refused transcript model without a usable fallback.
// Usefulness: covers before-resume and admission refusals, plus held-session and main-work-tree cases.
test("an answered rate-limit resume does not launch a refused transcript model without a usable fallback", async () => {
  const R1 = "2027-01-02T00:00:00.000Z";
  const now = Date.parse("2027-01-01T00:00:00.000Z");
  const liveHolder = async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }];
  const heldRoles = {
    orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
    worker: { kind: "opencode", model: "p/m1", effort: null, sessionId: null },
    reviewer: { kind: "claude", model: null, effort: null, sessionId: WORKER_SESSION },
  };
  const scenarios = [
    { name: "refused before resume", timing: "before" },
    { name: "refused at final admission", timing: "admission" },
    { name: "refused at final admission with a held session", timing: "admission", held: true },
    {
      name: "refused before resume after a main work tree stop",
      timing: "before",
      mainWorkTree: true,
    },
  ];
  for (const scenario of scenarios) {
    const prepared = await rateLimitPrepared();
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const { loop: initialLoop } = await storedRateLimitAttempt(prepared, runsRoot, {
      rateLimitedWorkerModels: [{ model: "p/m2", resetAt: R1 }],
      ...(scenario.held ? { roles: heldRoles } : {}),
      ...(scenario.mainWorkTree ? { mainWorkTreeChanged: [".mcp.json"] } : {}),
    });
    const child = childDouble({ exitCode: 0, steps: 1, pr: 42 });
    const progress = captureProgress();
    const baseDeps = {
      ...fakeGitDeps,
      ...(scenario.mainWorkTree ? { git: rateLimitGitReads() } : {}),
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      wallNow: () => now,
      readProcessCommands: async () => [],
    };
    const recordRefusal = async () => {
      await updateManifest(runsRoot, prepared.id, (value) => ({
        ...value,
        refusedWorkerModels: [...(value.refusedWorkerModels ?? []), "p/m1"],
      }));
    };
    const runRecovered = (deps = baseDeps) =>
      runBatch({ prepared: { ...prepared, resume: true }, runsRoot, gh: fakeGh(), deps });
    const answerResume = async (loop) => {
      const answered = await answerDecision({
        runsRoot,
        batchId: prepared.id,
        decisionId: loop.decision,
        option: "resume",
      });
      expect(answered.ok).toBe(true);
    };
    try {
      const first = await runRecovered();
      let stopped = await readLoop(runsRoot, prepared.id, 1);
      if (scenario.mainWorkTree) {
        expect(first.summary.loops[0]).toMatchObject({
          status: "needs-owner",
          reason: "main-work-tree-changed",
        });
        await answerResume(stopped);
        const second = await runRecovered();
        expect(second.summary.loops[0]).toMatchObject({
          status: "needs-owner",
          reason: "worker-rate-limited",
        });
        stopped = await readLoop(runsRoot, prepared.id, 1);
      } else {
        expect(first.summary.loops[0]).toMatchObject({
          status: "needs-owner",
          reason: "worker-rate-limited",
        });
      }
      if (scenario.held) {
        await answerResume(stopped);
        const held = await runRecovered({ ...baseDeps, readProcessCommands: liveHolder });
        expect(held.summary.loops[0]).toMatchObject({ status: "needs-owner" });
        expect(child.calls).toHaveLength(0);
        stopped = await readLoop(runsRoot, prepared.id, 1);
        await answerResume(stopped);
      } else {
        if (scenario.timing === "before") await recordRefusal();
        await answerResume(stopped);
      }
      const finalDeps =
        scenario.timing === "admission"
          ? {
              ...baseDeps,
              reconcileLoop: async () => {
                await recordRefusal();
                return { status: "resume", reason: null, pr: 42 };
              },
            }
          : baseDeps;
      const final = await runRecovered(finalDeps);
      const finalLoop = await readLoop(runsRoot, prepared.id, 1);
      expect(child.calls, scenario.name).toHaveLength(0);
      expect(final.summary.loops[0], scenario.name).toMatchObject({ status: "failed" });
      expect(final.summary.loops[0].reason, scenario.name).toContain("worker-model-refused: p/m1");
      expect(finalLoop.attempts, scenario.name).toBe(initialLoop.attempts);
      expect(finalLoop.workTree?.path, scenario.name).toBe(initialLoop.workTree.path);
      expect(finalLoop.decision, scenario.name).toBe(stopped.decision);
      expect(
        progress.lines.filter((line) => line.includes("continuing with")),
        scenario.name,
      ).toHaveLength(0);
    } finally {
      progress.restore();
    }
  }
});

for (const mainWorkTree of [false, true]) {
  // Requirement: a fallback whose limit ends during reconciliation is usable at final admission.
  // Usefulness: covers answered and unanswered stops with and without a held session.
  test(`a fallback that becomes usable during reconciliation launches at final admission ${mainWorkTree ? "with" : "without"} a main work tree stop`, async () => {
    const RESET = "2027-01-02T00:00:00.000Z";
    const BEFORE_RESET = Date.parse("2027-01-01T00:00:00.000Z");
    const AFTER_RESET = Date.parse("2027-01-03T00:00:00.000Z");
    const liveHolder = async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }];
    const heldRoles = {
      orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
      worker: { kind: "opencode", model: "p/m1", effort: null, sessionId: null },
      reviewer: { kind: "claude", model: null, effort: null, sessionId: WORKER_SESSION },
    };
    const scenarios = [];
    for (const held of [false, true]) {
      for (const answered of [false, true]) {
        scenarios.push({
          answered,
          held,
          mainWorkTree,
          name: `${answered ? "answered" : "unanswered"}, ${held ? "held session" : "no held session"}, ${mainWorkTree ? "main work tree stop" : "no main work tree stop"}`,
        });
      }
    }
    for (const scenario of scenarios) {
      const prepared = await rateLimitPrepared();
      const runsRoot = join(prepared.workTreeRoot, "runs");
      let now = BEFORE_RESET;
      await storedRateLimitAttempt(prepared, runsRoot, {
        rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET }],
        ...(scenario.held ? { roles: heldRoles } : {}),
        ...(scenario.mainWorkTree ? { mainWorkTreeChanged: [".mcp.json"] } : {}),
      });
      await updateManifest(runsRoot, prepared.id, (value) => ({
        ...value,
        refusedWorkerModels: ["p/m1"],
      }));
      const child = childDouble({ exitCode: 0, steps: 1, pr: 42 });
      const baseDeps = {
        ...fakeGitDeps,
        ...(scenario.mainWorkTree ? { git: rateLimitGitReads() } : {}),
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        wallNow: () => now,
        readProcessCommands: async () => [],
      };
      const runResume = (extra = {}) =>
        runBatch({
          prepared: { ...prepared, resume: true },
          runsRoot,
          gh: fakeGh(),
          deps: { ...baseDeps, ...extra },
        });
      const answerResume = async () => {
        const loop = await readLoop(runsRoot, prepared.id, 1);
        const answered = await answerDecision({
          runsRoot,
          batchId: prepared.id,
          decisionId: loop.decision,
          option: "resume",
        });
        expect(answered.ok, scenario.name).toBe(true);
      };
      const advanceDuringReconcile = async () => {
        now = AFTER_RESET;
        return { status: "resume", reason: null, pr: 42 };
      };
      if (scenario.mainWorkTree) {
        const main = await runResume();
        expect(main.summary.loops[0], scenario.name).toMatchObject({
          status: "needs-owner",
          reason: "main-work-tree-changed",
        });
        expect(child.calls, scenario.name).toHaveLength(0);
        await answerResume();
      }
      if (scenario.answered) {
        const stop = await runResume();
        expect(stop.summary.loops[0], scenario.name).toMatchObject({
          status: "needs-owner",
          reason: "worker-rate-limited",
        });
        expect(child.calls, scenario.name).toHaveLength(0);
        await answerResume();
      }
      if (scenario.held) {
        const held = await runResume({ readProcessCommands: liveHolder });
        expect(held.summary.loops[0], scenario.name).toMatchObject({ status: "needs-owner" });
        expect(held.summary.loops[0].reason, scenario.name).toContain("holds a role session");
        expect(child.calls, scenario.name).toHaveLength(0);
        await answerResume();
      }
      const final = await runResume({ reconcileLoop: advanceDuringReconcile });
      expect(child.calls, scenario.name).toHaveLength(1);
      expect(valueAfter(child.calls[0].args, "--worker-model"), scenario.name).toBe("p/m2");
      expect(final.summary.loops[0].status, scenario.name).toBe("succeeded");
      expect(now, scenario.name).toBe(AFTER_RESET);
    }
  });
}

for (const returnKind of [
  "reconciliation question",
  "held session",
  "claim failure",
  "stop request",
  "interrupt",
  "unreadable store",
]) {
  // Requirement: an accepted answer survives each return before a child spawns.
  // Usefulness: covers the main work tree answer, rate-limit answer, and both for this return.
  test(`accepted rate-limit answers survive the ${returnKind} return before a spawn`, async () => {
    const liveHolder = async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }];
    const heldRoles = {
      orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
      worker: { kind: "opencode", model: "p/m1", effort: null, sessionId: null },
      reviewer: { kind: "claude", model: null, effort: null, sessionId: WORKER_SESSION },
    };
    const answerKinds = ["main work tree answer", "rate-limit answer", "both"];
    for (const answerKind of answerKinds) {
      const name = `${answerKind}, ${returnKind}`;
      const prepared = await rateLimitPrepared();
      const runsRoot = join(prepared.workTreeRoot, "runs");
      const needsMain = answerKind !== "rate-limit answer";
      const wantsRate = answerKind !== "main work tree answer";
      await storedRateLimitAttempt(prepared, runsRoot, {
        rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }],
        ...(needsMain ? { mainWorkTreeChanged: [".mcp.json"] } : {}),
        ...(returnKind === "held session" ? { roles: heldRoles } : {}),
      });
      const child = childDouble({ exitCode: 0, steps: 1, pr: 42 });
      const baseDeps = {
        ...fakeGitDeps,
        ...(needsMain ? { git: rateLimitGitReads() } : {}),
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      };
      const progress = captureProgress();
      const runOnce = (extra = {}) =>
        runBatch({
          prepared: { ...prepared, resume: true },
          runsRoot,
          gh: fakeGh(),
          deps: { ...baseDeps, ...extra },
        });
      const answer = async () => {
        const loop = await readLoop(runsRoot, prepared.id, 1);
        const answered = await answerDecision({
          runsRoot,
          batchId: prepared.id,
          decisionId: loop.decision,
          option: "resume",
        });
        expect(answered.ok, name).toBe(true);
      };
      const rateOwnerLines = () =>
        progress.lines.filter((line) =>
          line.includes("stopping as needs-owner (worker-rate-limited)"),
        );
      const mainStopLines = () =>
        progress.lines.filter((line) => line.includes("needs-owner (main-work-tree-changed)"));
      const manifestFile = batchPaths(runsRoot).manifest(prepared.id);
      let manifestBefore = null;
      try {
        if (needsMain) {
          const mainStop = await runOnce();
          expect(mainStop.summary.loops[0], name).toMatchObject({
            status: "needs-owner",
            reason: "main-work-tree-changed",
          });
          await answer();
          if (answerKind === "both") {
            const rateStop = await runOnce();
            expect(rateStop.summary.loops[0], name).toMatchObject({
              status: "needs-owner",
              reason: "worker-rate-limited",
            });
            expect(rateOwnerLines(), name).toHaveLength(1);
            await answer();
          }
        } else {
          const rateStop = await runOnce();
          expect(rateStop.summary.loops[0], name).toMatchObject({
            status: "needs-owner",
            reason: "worker-rate-limited",
          });
          expect(rateOwnerLines(), name).toHaveLength(1);
          await answer();
        }
        const triggerDeps = (() => {
          if (returnKind === "reconciliation question") {
            return {
              reconcileLoop: async () => ({
                status: "needs-owner",
                reason: "the remote branch could not be read",
                pr: null,
              }),
            };
          }
          if (returnKind === "held session") return { readProcessCommands: liveHolder };
          if (returnKind === "claim failure") {
            return {
              readClaim: async () => {
                throw new Error("EIO");
              },
            };
          }
          if (returnKind === "stop request") {
            return {
              reconcileLoop: async () => {
                const created = await createControlRequest({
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
                expect(created.created, name).toBe(true);
                return { status: "resume", reason: null, pr: null };
              },
            };
          }
          if (returnKind === "interrupt") {
            const controller = new AbortController();
            return {
              signal: controller.signal,
              reconcileLoop: async () => {
                controller.abort();
                return { status: "resume", reason: null, pr: null };
              },
            };
          }
          return {
            reconcileLoop: async () => {
              manifestBefore = await readFile(manifestFile, "utf8");
              await writeFile(manifestFile, "not json");
              return { status: "resume", reason: null, pr: null };
            },
          };
        })();
        if (returnKind === "unreadable store") {
          await expect(runOnce(triggerDeps), name).rejects.toThrow(/not valid JSON/);
          await writeFile(manifestFile, manifestBefore);
        } else {
          const returned = await runOnce(triggerDeps);
          if (returnKind === "reconciliation question") {
            expect(returned.summary.loops[0], name).toMatchObject({
              status: "needs-owner",
              reason: "the remote branch could not be read",
            });
          } else if (returnKind === "held session") {
            expect(returned.summary.loops[0], name).toMatchObject({ status: "needs-owner" });
            expect(returned.summary.loops[0].reason, name).toContain("holds a role session");
          } else if (returnKind === "claim failure") {
            expect(returned.summary.loops[0], name).toMatchObject({
              status: "needs-owner",
              reason: "the claim is not held by this batch",
            });
          } else if (returnKind === "stop request") {
            expect(returned.summary.loops[0], name).toMatchObject({ status: "stopped" });
          }
        }
        expect(child.calls, name).toHaveLength(0);
        const returnedLoop = await readLoop(runsRoot, prepared.id, 1);
        expect(typeof returnedLoop.stoppedContinuation?.taskDigest, name).toBe("string");
        expect(returnedLoop.stoppedContinuation?.mainWorkTreeAnswered === true, name).toBe(
          needsMain,
        );
        expect(returnedLoop.stoppedContinuation?.rateLimitAnswered === true, name).toBe(wantsRate);
        if (returnKind === "stop request" || returnKind === "unreadable store") continue;
        if (returnedLoop.status === "needs-owner") await answer();
        const verified = await runOnce();
        if (answerKind === "main work tree answer") {
          expect(child.calls, name).toHaveLength(0);
          expect(verified.summary.loops[0], name).toMatchObject({
            status: "needs-owner",
            reason: "worker-rate-limited",
          });
          expect(rateOwnerLines(), name).toHaveLength(1);
          expect(mainStopLines(), name).toHaveLength(1);
        } else {
          expect(child.calls, name).toHaveLength(1);
          expect(valueAfter(child.calls[0].args, "--worker-model"), name).toBe("p/m1");
          expect(verified.summary.loops[0].status, name).toBe("succeeded");
          expect(rateOwnerLines(), name).toHaveLength(1);
          if (needsMain) expect(mainStopLines(), name).toHaveLength(1);
        }
      } finally {
        if (manifestBefore !== null) {
          const current = await readFile(manifestFile, "utf8").catch(() => null);
          if (current !== manifestBefore) await writeFile(manifestFile, manifestBefore);
        }
        progress.restore();
      }
    }
  });
}

// Requirement: an unanswered rate-limit stop on the last step fails by exhausted step budget.
// Usefulness: pins the budget precedence, kept work tree, no owner line, and manifest record.
test("an unanswered rate-limit stop with no remaining steps fails with step-budget-exhausted", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
    maxSteps: 1,
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const { loop: initialLoop } = await storedRateLimitAttempt(prepared, runsRoot, {
    rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }],
  });
  const child = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const progress = captureProgress();
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "step-budget-exhausted",
    });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.workTree?.path).toBe(initialLoop.workTree.path);
    expect(loop.decision ?? null).toBeNull();
    expect(progress.lines.filter((line) => line.includes("rate limited until"))).toHaveLength(0);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.rateLimitedWorkerModels).toContainEqual({
      model: "p/m1",
      resetAt: RESET_AT,
    });
  } finally {
    progress.restore();
  }
});

// Requirement: a marker left by a checkpoint read failure after spawn never answers the next attempt.
// Usefulness: covers the rate-limit answer alone and both answers from the stopped attempt.
test("a marker left after a post-spawn read failure does not answer the next attempt", async () => {
  for (const answerKind of ["rate-limit answer", "both"]) {
    const name = answerKind;
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      fallbackWorkerModel: "p/m2",
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const needsMain = answerKind === "both";
    await storedRateLimitAttempt(prepared, runsRoot, {
      rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }],
      ...(needsMain ? { mainWorkTreeChanged: [".mcp.json"] } : {}),
    });
    const baseDeps = {
      ...fakeGitDeps,
      ...(needsMain ? { git: rateLimitGitReads() } : {}),
      notifier: noNotify,
      installSignal: false,
      readProcessCommands: async () => [],
    };
    const runOnce = (extra = {}) =>
      runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: { ...baseDeps, ...extra },
      });
    const answer = async () => {
      const loop = await readLoop(runsRoot, prepared.id, 1);
      const answered = await answerDecision({
        runsRoot,
        batchId: prepared.id,
        decisionId: loop.decision,
        option: "resume",
      });
      expect(answered.ok, name).toBe(true);
    };
    const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
    const backupFile = `${loopFile}.bak`;
    let moved = false;
    const attemptTwo = childDouble({
      exitCode: 1,
      steps: 2,
      workerRateLimitedResetAt: RESET_AT,
      abort: "worker rate limited",
      beforeWrite: async () => {
        await rename(loopFile, backupFile);
        await mkdir(loopFile);
        moved = true;
      },
    });
    try {
      if (needsMain) {
        const mainStop = await runOnce({ spawn: attemptTwo.spawn });
        expect(mainStop.summary.loops[0]).toMatchObject({
          status: "needs-owner",
          reason: "main-work-tree-changed",
        });
        await answer();
      }
      const rateStop = await runOnce({ spawn: attemptTwo.spawn });
      expect(rateStop.summary.loops[0]).toMatchObject({
        status: "needs-owner",
        reason: "worker-rate-limited",
      });
      await answer();
      await expect(runOnce({ spawn: attemptTwo.spawn }), name).rejects.toThrow();
      expect(moved, name).toBe(true);
      await rm(loopFile, { recursive: true, force: true });
      await rename(backupFile, loopFile);
      moved = false;
      const marked = await readLoop(runsRoot, prepared.id, 1);
      expect(marked.attempts, name).toBe(2);
      const later = childDouble({ exitCode: 0, steps: 1, pr: 42 });
      const next = await runOnce({ spawn: later.spawn });
      expect(later.calls, name).toHaveLength(0);
      expect(next.summary.loops[0], name).toMatchObject({
        status: "needs-owner",
        reason: "worker-rate-limited",
      });
    } finally {
      if (moved) {
        await rm(loopFile, { recursive: true, force: true });
        await rename(backupFile, loopFile);
      }
    }
  }
});

// Requirement: a replaced task does not reuse the previous task's accepted rate-limit answer.
// Usefulness: covers a queued answer after the old attempt marker fails its digest check.
test("a replaced task asks the rate-limit question again", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await storedRateLimitAttempt(prepared, runsRoot, {
    rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }],
  });
  const baseDeps = {
    ...fakeGitDeps,
    notifier: noNotify,
    installSignal: false,
    readProcessCommands: async () => [],
  };
  const unused = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const runOnce = (extra = {}) =>
    runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...baseDeps, spawn: unused.spawn, ...extra },
    });
  const answer = async () => {
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: loop.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
  };
  const first = await runOnce();
  expect(first.summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "worker-rate-limited",
  });
  await answer();
  const controller = new AbortController();
  await runOnce({
    signal: controller.signal,
    reconcileLoop: async () => {
      controller.abort();
      return { status: "resume", reason: null, pr: null };
    },
  });
  const marked = await readLoop(runsRoot, prepared.id, 1);
  expect(marked.stoppedContinuation).toMatchObject({ rateLimitAnswered: true });
  expect(marked.decisionAnswer).toBe("resume");
  const changed = await applyTaskControl({
    runsRoot,
    manifest: await readManifest(runsRoot, prepared.id),
    item: 1,
    request: { task: "New task", source: { kind: "inline" } },
    initial: marked,
    relaunch: false,
  });
  expect(changed).toBe(true);
  const later = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const next = await runOnce({ spawn: later.spawn });
  expect(later.calls).toHaveLength(0);
  expect(next.summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "worker-rate-limited",
  });
});

// Stores the state of a loop whose task was replaced after its rate-limited attempt.
async function replaceStoredTask(prepared, runsRoot) {
  await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
    ...loop,
    workerRefusalTaskDigest: taskIdentityDigest(loop),
  }));
  const initial = await readLoop(runsRoot, prepared.id, 1);
  const changed = await applyTaskControl({
    runsRoot,
    manifest: await readManifest(runsRoot, prepared.id),
    item: 1,
    request: { task: "New task", source: { kind: "inline" } },
    initial,
    relaunch: true,
  });
  expect(changed).toBe(true);
}

// Requirement: a task that replaced a rate-limited attempt uses the usable fallback (ADR 0380, ADR 0381).
// Usefulness: the rate-limit rule and the replacement rule both match this abort, and only one can choose the model.
test("a replaced task after a rate-limit abort starts on the usable fallback", async () => {
  const prepared = await rateLimitPrepared();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await storedRateLimitAttempt(prepared, runsRoot);
  await replaceStoredTask(prepared, runsRoot);
  const child = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const progress = captureProgress();
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(1);
    expect(valueAfter(child.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(child.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    const continued = progress.lines.filter((line) => line.includes("continuing with the"));
    expect(continued).toHaveLength(1);
    expect(continued[0]).toContain("rate limited until");
  } finally {
    progress.restore();
  }
});

// Requirement: a replaced task keeps its own rate-limit answer through a held session stop (ADR 0380, ADR 0381).
// Usefulness: the held stop opens a new decision, so only the stored record holds the answer of the new task.
test("a replaced task keeps its rate-limit answer through a held session stop", async () => {
  const prepared = await rateLimitPrepared();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await storedRateLimitAttempt(prepared, runsRoot, {
    rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }],
    roles: {
      orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
      worker: { kind: "opencode", model: "p/m1", effort: null, sessionId: null },
      reviewer: { kind: "claude", model: null, effort: null, sessionId: WORKER_SESSION },
    },
  });
  await replaceStoredTask(prepared, runsRoot);
  const child = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const runOnce = (commands) =>
    runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        readProcessCommands: async () => commands,
      },
    });
  const answer = async () => {
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: loop.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
  };
  const asked = await runOnce([]);
  expect(child.calls).toHaveLength(0);
  expect(asked.summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "worker-rate-limited",
  });
  await answer();
  const held = await runOnce([{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }]);
  expect(child.calls).toHaveLength(0);
  expect(held.summary.loops[0].status).toBe("needs-owner");
  expect(held.summary.loops[0].reason).not.toBe("worker-rate-limited");
  await answer();
  const { summary } = await runOnce([]);
  expect(child.calls).toHaveLength(1);
  expect(valueAfter(child.calls[0].args, "--task")).toBe("New task");
  expect(valueAfter(child.calls[0].args, "--worker-model")).toBe("p/m1");
  expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
});

// Requirement: a replaced task after a no-route failure skips a fallback that is rate limited at admission (ADR 0380, ADR 0381).
// Usefulness: the final read must apply the rate limit of the fallback, not only its refusal.
test("a replaced task after no-route starts on its own model when the fallback becomes rate limited", async () => {
  const prepared = await rateLimitPrepared();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const { loop } = await storedRateLimitAttempt(prepared, runsRoot);
  const transcript = JSON.parse(await readFile(loop.transcript, "utf8"));
  transcript.events[1].result = { role: "worker", status: "error", transient: "no-route" };
  transcript.events[2].action.reason = "no route to the worker model";
  await writeFile(loop.transcript, JSON.stringify(transcript));
  await replaceStoredTask(prepared, runsRoot);
  const child = childDouble({ exitCode: 0, steps: 1 });
  const { summary } = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      readProcessCommands: async () => [],
      reconcileLoop: async () => {
        await updateManifest(runsRoot, prepared.id, (value) => ({
          ...value,
          rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }],
        }));
        return { status: "resume", reason: null, pr: null };
      },
    },
  });
  expect(child.calls).toHaveLength(1);
  expect(valueAfter(child.calls[0].args, "--worker-model")).toBe("p/m1");
  expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
});

// Requirement: a replaced task after a no-route failure uses a fallback whose rate limit ends before admission (ADR 0381 decision 3).
// Usefulness: the final read must select the fallback, not only confirm the earlier choice.
test("a replaced task after no-route uses a fallback whose rate limit ends before admission", async () => {
  const prepared = await rateLimitPrepared();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  let now = Date.parse("2027-01-01T00:00:00.000Z");
  const { loop } = await storedRateLimitAttempt(prepared, runsRoot, {
    rateLimitedWorkerModels: [{ model: "p/m2", resetAt: "2027-01-02T00:00:00.000Z" }],
  });
  const transcript = JSON.parse(await readFile(loop.transcript, "utf8"));
  transcript.events[1].result = { role: "worker", status: "error", transient: "no-route" };
  transcript.events[2].action.reason = "no route to the worker model";
  await writeFile(loop.transcript, JSON.stringify(transcript));
  await replaceStoredTask(prepared, runsRoot);
  const child = childDouble({ exitCode: 0, steps: 1 });
  const { summary } = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      wallNow: () => now,
      readProcessCommands: async () => [],
      reconcileLoop: async () => {
        now = Date.parse("2027-01-03T00:00:00.000Z");
        return { status: "resume", reason: null, pr: null };
      },
    },
  });
  expect(child.calls).toHaveLength(1);
  expect(valueAfter(child.calls[0].args, "--worker-model")).toBe("p/m2");
  expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
});

// Requirement: a rate-limit answer without an attempt in the continuation record asks again.
// Usefulness: keeps the marker reader from treating a main-form record as a rate-limit answer.
test("a rate-limit answer without an attempt asks the owner again", async () => {
  const prepared = await rateLimitPrepared();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  await storedRateLimitAttempt(prepared, runsRoot, {
    rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }],
  });
  await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
    ...loop,
    stoppedContinuation: {
      taskDigest: taskIdentityDigest(loop),
      rateLimitAnswered: true,
    },
  }));
  const child = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const { summary } = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
  });
  expect(child.calls).toHaveLength(0);
  expect(summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "worker-rate-limited",
  });
});

// Requirement: a held session keeps the rate-limit resume answer through a fallback reset.
test("an answered rate-limit resume survives a held session and a new fallback limit", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const R1 = "2027-01-02T00:00:00.000Z";
  const R2 = "2027-01-04T00:00:00.000Z";
  let now = Date.parse("2027-01-01T00:00:00.000Z");
  await storedRateLimitAttempt(prepared, runsRoot, {
    rateLimitedWorkerModels: [{ model: "p/m2", resetAt: R1 }],
    roles: {
      orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
      worker: { kind: "opencode", model: "p/m1", effort: null, sessionId: null },
      reviewer: { kind: "claude", model: null, effort: null, sessionId: WORKER_SESSION },
    },
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const liveHolder = async () => [{ pid: 4242, command: `claude --resume ${WORKER_SESSION}` }];
  const deps = {
    ...fakeGitDeps,
    notifier: noNotify,
    spawn: resumed.spawn,
    installSignal: false,
    wallNow: () => now,
    readProcessCommands: async () => [],
  };
  const progress = captureProgress();
  const rateLimitLines = () => progress.lines.filter((line) => line.includes("rate limited until"));
  try {
    await runBatch({ prepared: { ...prepared, resume: true }, runsRoot, gh: fakeGh(), deps });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "resume",
    });
    now = Date.parse("2027-01-03T00:00:00.000Z");
    const held = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...deps, readProcessCommands: liveHolder },
    });
    expect(held.summary.loops[0]).toMatchObject({ status: "needs-owner" });
    expect(resumed.calls).toHaveLength(0);
    const heldLoop = await readLoop(runsRoot, prepared.id, 1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: heldLoop.decision,
      option: "resume",
    });
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...deps,
        reconcileLoop: async () => {
          await updateManifest(runsRoot, prepared.id, (value) => ({
            ...value,
            rateLimitedWorkerModels: [
              ...(value.rateLimitedWorkerModels ?? []),
              { model: "p/m2", resetAt: R2 },
            ],
          }));
          return { status: "resume", reason: null, pr: 42 };
        },
      },
    });
    expect(resumed.calls).toHaveLength(1);
    expect(second.summary.loops[0].status).toBe("succeeded");
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(rateLimitLines().filter((line) => line.includes("worker-rate-limited"))).toHaveLength(1);
  } finally {
    progress.restore();
  }
});

// Requirement: a main work tree answer survives with the rate-limit answer at admission.
test("a main work tree stop keeps the rate-limit answer through a new fallback limit", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const R1 = "2027-01-02T00:00:00.000Z";
  const R2 = "2027-01-04T00:00:00.000Z";
  let now = Date.parse("2027-01-01T00:00:00.000Z");
  await storedRateLimitAttempt(prepared, runsRoot, {
    rateLimitedWorkerModels: [{ model: "p/m2", resetAt: R1 }],
    mainWorkTreeChanged: [".mcp.json"],
  });
  const resumed = childDouble({ exitCode: 0, steps: 1, pr: 42 });
  const deps = {
    ...fakeGitDeps,
    git: rateLimitGitReads(),
    notifier: noNotify,
    spawn: resumed.spawn,
    installSignal: false,
    wallNow: () => now,
  };
  const progress = captureProgress();
  const rateLimitLines = () => progress.lines.filter((line) => line.includes("rate limited until"));
  try {
    await runBatch({ prepared: { ...prepared, resume: true }, runsRoot, gh: fakeGh(), deps });
    const mainLoop = await readLoop(runsRoot, prepared.id, 1);
    expect(mainLoop.reason).toBe("main-work-tree-changed");
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: mainLoop.decision,
      option: "resume",
    });
    await runBatch({ prepared: { ...prepared, resume: true }, runsRoot, gh: fakeGh(), deps });
    const rateLoop = await readLoop(runsRoot, prepared.id, 1);
    expect(rateLoop.reason).toBe("worker-rate-limited");
    expect(rateLimitLines().filter((line) => line.includes("worker-rate-limited"))).toHaveLength(1);
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: rateLoop.decision,
      option: "resume",
    });
    now = Date.parse("2027-01-03T00:00:00.000Z");
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...deps,
        reconcileLoop: async () => {
          await updateManifest(runsRoot, prepared.id, (value) => ({
            ...value,
            rateLimitedWorkerModels: [
              ...(value.rateLimitedWorkerModels ?? []),
              { model: "p/m2", resetAt: R2 },
            ],
          }));
          return { status: "resume", reason: null, pr: 42 };
        },
      },
    });
    expect(resumed.calls).toHaveLength(1);
    expect(second.summary.loops[0].status).toBe("succeeded");
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m1");
    expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(2);
    expect(rateLimitLines().filter((line) => line.includes("worker-rate-limited"))).toHaveLength(1);
    expect(
      rateLimitLines().filter((line) => line.includes("continuing") && line.includes("p/m1")),
    ).toHaveLength(1);
  } finally {
    progress.restore();
  }
});

// Usefulness: verifies fresh selection after primary refusal keeps main skip reasons through the shared check.
// Not redundant: a refused and rate-limited fallback must still skip naming that fallback.
test("a fresh item after primary refusal names a refused fallback as on main", async () => {
  for (const rateLimited of [false, true]) {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      fallbackWorkerModel: "p/m2",
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const paths = batchPaths(runsRoot);
    const manifest = storedManifest(
      prepared,
      [1],
      { fallbackWorkerModel: "p/m2" },
      {
        status: "running",
        refusedWorkerModels: ["p/m1", "p/m2"],
        ...(rateLimited ? { rateLimitedWorkerModels: [{ model: "p/m2", resetAt: RESET_AT }] } : {}),
      },
    );
    const loop = queuedLoop(paths, prepared.id, manifest.items[0], 10);
    await createBatchStore(runsRoot, manifest, [loop]);
    const child = childDouble({ exitCode: 0, steps: 0 });
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({
      status: "skipped",
      skipReason: "worker-model-unavailable",
    });
    expect(summary.loops[0].reason).toContain("p/m2");
  }
});

// Usefulness: verifies the child timeout fallback flag honors the shared rate-limit usability rule.
// Not redundant: the fallback is usable again only after its reset time.
test("a rate-limited fallback is omitted from the child until its reset time", async () => {
  for (const [resetAt, expected] of [
    [RESET_AT, false],
    ["2020-01-01T00:00:00.000Z", true],
  ]) {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      fallbackWorkerModel: "p/m2",
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const paths = batchPaths(runsRoot);
    const manifest = storedManifest(
      prepared,
      [1],
      { fallbackWorkerModel: "p/m2" },
      {
        status: "running",
        rateLimitedWorkerModels: [{ model: "p/m2", resetAt }],
      },
    );
    const loop = queuedLoop(paths, prepared.id, manifest.items[0], 10);
    await createBatchStore(runsRoot, manifest, [loop]);
    const child = childDouble({ exitCode: 0, steps: 0 });
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(summary.loops[0].status).toBe("succeeded");
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0].args.includes("--fallback-worker-model")).toBe(expected);
  }
});

// Usefulness: verifies another reconciliation stop prints no rate-limit line without a spawn.
// Not redundant: the final outcome belongs to the reconciliation stop, not a rate-limit event.
test("a reconciliation stop prints no rate-limit continuation line", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const manifest = storedManifest(prepared, [1], { fallbackWorkerModel: "p/m2" });
  const loop = {
    ...queuedLoop(paths, prepared.id, manifest.items[0], 10),
    status: "running",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: 2 ** 30,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    workTree: prepared.workTreeRoot,
    pid: 2 ** 30,
    startTime: null,
  });
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "opencode", model: "p/m1", effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: {
            role: "worker",
            status: "error",
            quotaExhausted: true,
            quotaResetAt: RESET_AT,
          },
        },
        { type: "action", action: { action: "abort", reason: "worker rate limited" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  const child = childDouble({ exitCode: 0, steps: 1 });
  const progress = captureProgress();
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => ({
          status: "needs-owner",
          reason: "the work tree holds uncommitted changes",
          pr: null,
        }),
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(child.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "the work tree holds uncommitted changes",
    });
    const lines = progress.lines.filter((line) => line.includes("rate limited until"));
    expect(lines).toHaveLength(0);
  } finally {
    progress.restore();
  }
});
