import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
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
import { runBatch } from "../../src/batch/supervisor.mjs";
import { WORKER_REFUSAL_UNCOMMITTED_RULE } from "../../src/batch/worker.mjs";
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

function captureProgress() {
  const lines = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return { lines, restore: () => spy.mockRestore() };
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
  expect(ended.summary.loops[0].status).toBe("failed");
  expect(failed.calls).toHaveLength(1);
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
    expect(actions).toHaveLength(2);
    expect(actions[0]).toContain("main-work-tree-changed");
    expect(actions[1]).toContain("worker-rate-limited");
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
  } finally {
    progress.restore();
  }
});

// Usefulness: verifies a rate-limit answer survives a held session stop before the child starts.
// Not redundant: the held session question follows the rate-limit answer in the same attempt.
test("a rate-limit answer survives a held session stop before launch", async () => {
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
  await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
  const rateLoop = await readLoop(runsRoot, prepared.id, 1);
  expect(rateLoop.reason).toBe("worker-rate-limited");
  await answerDecision({
    runsRoot,
    batchId: prepared.id,
    decisionId: rateLoop.decision,
    option: "resume",
  });
  const held = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: { ...deps, readProcessCommands: liveHolder },
  });
  expect(held.summary.loops[0]).toMatchObject({ status: "needs-owner" });
  expect(held.summary.loops[0].reason).toBe("process 4242 holds a role session of this loop");
  expect(resumed.calls).toHaveLength(0);
  const heldLoop = await readLoop(runsRoot, prepared.id, 1);
  expect(heldLoop.decision).not.toBe(rateLoop.decision);
  await answerDecision({
    runsRoot,
    batchId: prepared.id,
    decisionId: heldLoop.decision,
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
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(resumed.calls).toHaveLength(1);
    expect(second.summary.loops[0].status).toBe("succeeded");
    const fallbackLines = progress.lines.filter((line) =>
      line.includes("continuing with the fallback worker model p/m2"),
    );
    expect(fallbackLines).toHaveLength(1);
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

// Usefulness: verifies the rate-limit progress line names the final needs-owner action.
// Not redundant: a failed reconciliation must not announce fallback continuation.
test("a rate-limit line reports the final needs-owner action after reconciliation", async () => {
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
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("p/m1");
    expect(lines[0]).toContain(RESET_AT);
    expect(lines[0]).toContain("needs-owner");
    expect(lines[0]).toContain("the work tree holds uncommitted changes");
    expect(lines[0]).not.toContain("continuing with the fallback");
  } finally {
    progress.restore();
  }
});
