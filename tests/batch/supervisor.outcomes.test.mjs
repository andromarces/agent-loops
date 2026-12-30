import { getEventListeners } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, vi } from "vite-plus/test";
import { applyTaskControl, createControlRequest } from "../../src/batch/controls.mjs";
import { answerDecision, readDecision } from "../../src/batch/decisions.mjs";
import { loopEntry, queuedLoop } from "../../src/batch/loop-records.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import {
  acquireClaim,
  batchPaths,
  createBatchStore,
  readLoop,
  readManifest,
  releaseClaim,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
import { newBatchId, runBatch } from "../../src/batch/supervisor.mjs";
import { trialMergeGroupsOf } from "../../src/batch/trial-merge.mjs";
import { forceCancelSignal } from "../../src/lib/sigint.mjs";
import { taskIdentityDigest, WORKER_REFUSAL_UNCOMMITTED_RULE } from "../../src/batch/worker.mjs";
import {
  batchRepo,
  childDouble,
  cleanupRepo,
  deferred,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
  roots,
  valueAfter,
  waitForLaunch,
  waitForRunningChild,
  waitPrepared,
} from "./supervisor-helpers.mjs";

async function waitForManifestRefusal(runsRoot, id, model) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const manifest = await readManifest(runsRoot, id);
    if ((manifest?.refusedWorkerModels ?? []).some((entry) => entry === model)) return;
    await delay(5);
  }
  throw new Error(`the refused worker model ${model} was not recorded within 10000 ms`);
}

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

// The scripted Git reads of the clean-and-pushed gate that the main work tree stop runs.
function pushedGitReads({ status = "", head = "c0ffee", remote = "c0ffee" } = {}) {
  return async (args) => {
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

// Every durable file of one batch store, with its modification time and size. Lock files and
// owner lease files are excluded, because a live process rewrites them.
async function storeSnapshot(runsRoot, id) {
  const snapshot = new Map();
  const walk = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "supervisors") continue;
        await walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      } else if (!entry.name.endsWith(".lock")) {
        const info = await stat(join(dir, entry.name), { bigint: true });
        snapshot.set(`${prefix}${entry.name}`, `${info.mtimeNs}:${info.size}`);
      }
    }
  };
  await walk(batchPaths(runsRoot).batchDir(id), "");
  return snapshot;
}

// One stored loop whose recorded exit is a worker refusal that also reports a main work tree
// change, before any owner stop was recorded.
async function storedRefusedMainWorkTree(prepared, { refused = [] } = {}) {
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const manifest = storedManifest(
    prepared,
    [1],
    prepared.fallbackWorkerModel === null || prepared.fallbackWorkerModel === undefined
      ? {}
      : { fallbackWorkerModel: prepared.fallbackWorkerModel },
    refused.length === 0 ? {} : { refusedWorkerModels: refused },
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
    pid: process.pid,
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
            refusedModel: "p/m1",
            mainWorkTreeChanged: [".mcp.json"],
          },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  return { runsRoot, loop };
}

// Usefulness: a status read changes no checkpoint mtime and reports a dead owner as stale.
test("a status read writes nothing and reports a dead owner as stale", async () => {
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
    const file = batchPaths(runsRoot).loop(prepared.id, 1);
    const before = await stat(file, { bigint: true });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    const after = await stat(file, { bigint: true });
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(status.loops[0].status).toBe("interrupted");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a normal exit 4 stops needs-owner, keeps its claim and work tree, and records the PR.
test("a child that exits 4 stops needs-owner on the normal path", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ exitCode: 4, pr: 42 });
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(1);
    expect(summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "pr-head-unresolved",
      pr: 42,
    });
    expect(summary.loops[0].workTree).toBe(join(prepared.workTreeRoot, "issue-1"));
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    expect((await stat(claim)).isFile()).toBe(true);
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const decision = await readDecision(runsRoot, prepared.id, loop.decision);
    expect(decision.ok).toBe(true);
    expect(decision.decision.options.map((option) => option.key)).toEqual(["resume", "abandon"]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: batch status names the pull request and the next action of an exit 4 loop.
test("batch status names the pull request and the next action", async () => {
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
        spawn: childDouble({ exitCode: 4, pr: 77 }).spawn,
        installSignal: false,
      },
    });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({ status: "needs-owner", pr: 77 });
    expect(status.loops[0].nextAction).toContain("pull request 77");
    expect(status.loops[0].nextAction).toContain("merge or resume");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: status names the branch and the missing pull request number when none is recorded.
test("batch status names the branch when no pull request is recorded", async () => {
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
        spawn: childDouble({ exitCode: 4 }).spawn,
        installSignal: false,
      },
    });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "pr-head-unresolved",
      pr: null,
    });
    expect(status.loops[0].nextAction).toContain(`branch ${status.loops[0].branch}`);
    expect(status.loops[0].nextAction).toContain("not recorded");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a child that exits 1 stays failed on the normal path and reports the failure once.
test("a child that exits 1 is failed on the normal path", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const lines = [];
  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation((line) => lines.push(String(line)));
  const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ exitCode: 1 }).spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "exit-1" });
    const failures = lines.filter((line) => line.includes("failed (exit 1)"));
    expect(failures).toHaveLength(1);
    expect(failures[0].startsWith("[agent-loop] error: ")).toBe(true);
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    errorSpy.mockRestore();
    writeSpy.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: an abort transcript stops failed with reason aborted, names it once, and frees the claim.
test("a child that exits 1 after an abort is aborted on the normal path", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const lines = [];
  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation((line) => lines.push(String(line)));
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({
          exitCode: 1,
          abort: "The issue is already done on the base branch.\nA later line stays out.",
          error: "The issue is already done on the base branch.",
        }).spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    const failures = lines.filter((line) => line.includes("failed (aborted"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("already done on the base branch");
    expect(failures[0]).not.toContain("A later line stays out");
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.reason).toBe("aborted");
  } finally {
    errorSpy.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: a reviewer provider-safety refusal relaunches the loop once with the fallback
// reviewer on its own work tree, and both the summary and batch status record it.
// Not redundant: no other test covers the fallback relaunch.
test("a reviewer refusal relaunches once with the fallback reviewer on the same work tree", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    noCopyLocalFiles: true,
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
  });
  const resumed = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) =>
    refused.calls.length === 0 ? refused.spawn(options) : resumed.spawn(options);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(stderr.mock.calls.join("")).toContain(
      "issue 1: reviewer refusal; fallback reviewer claude (claude-sonnet-5-5) selected, continuation not yet admitted",
    );
    expect(refused.calls).toHaveLength(1);
    expect(resumed.calls).toHaveLength(1);
    expect(resumed.calls[0].cwd).toBe(join(prepared.workTreeRoot, "issue-1"));
    expect(valueAfter(resumed.calls[0].args, "--reviewer")).toBe("claude");
    expect(valueAfter(resumed.calls[0].args, "--reviewer-model")).toBe("claude-sonnet-5-5");
    expect(resumed.calls[0].args).toContain("--continue-from");
    expect(refused.calls[0].args).toContain("--no-copy-local-files");
    expect(resumed.calls[0].args).toContain("--no-copy-local-files");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", fallbackUsed: true });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0].fallbackUsed).toBe(true);
    expect(status.loops[0].fallbackReviewer).toMatchObject({
      kind: "claude",
      model: "claude-sonnet-5-5",
    });
    expect(status.settings.fallbackReviewer).toMatchObject({ kind: "claude" });
  } finally {
    stderr.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: a fallback relaunch that starts no child releases the claim. Not redundant: the other spawn errors have no earlier child.
test("a fallback relaunch whose spawn fails ends failed and releases its claim", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
  });
  let spawns = 0;
  const spawn = async (options) => {
    spawns += 1;
    if (spawns === 1) return refused.spawn(options);
    throw new Error("probe");
  };
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(spawns).toBe(2);
    expect(summary.loops[0].status).toBe("failed");
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the fallback is used once, so a second reviewer refusal fails the loop with the
// aborted reason instead of relaunching again. Not redundant: no other test covers the second one.
test("a second reviewer refusal fails the loop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { fallbackReviewer: "claude" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "refused" });
  const second = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "refused again" });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(stderr.mock.calls.join("")).toContain(
      "issue 1: reviewer refusal; fallback reviewer claude selected, continuation not yet admitted",
    );
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "aborted",
      fallbackUsed: true,
    });
  } finally {
    stderr.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: a refusal with no fallback keeps the failure and launches nothing else.
// Not redundant: no other test runs the refusal path without a fallback.
test("a reviewer refusal without a fallback fails the loop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "refused" });
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(child.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    expect(summary.loops[0].fallbackUsed).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an abort that is not a reviewer provider-safety refusal keeps the failure, so a
// capacity or worker failure never resends the prompt. Not redundant: no other test covers it.
test("a non-refusal abort does not relaunch", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { fallbackReviewer: "claude" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({
    exitCode: 1,
    abort: "the run hit a capacity error",
    error: "the run hit a capacity error",
  });
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(child.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: at --loops 1 the fallback keeps the loop's slot, so the next loop never runs beside
// it. Not redundant: no other test covers capacity across a fallback relaunch.
test("a fallback relaunch never runs beside the next loop at --loops 1", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    fallbackReviewer: "claude",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refusal = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "refused" });
  const fallback = childDouble({ hold: true });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) => {
    if (refusal.calls.length === 0) return refusal.spawn(options);
    if (options.cwd === join(prepared.workTreeRoot, "issue-1")) return fallback.spawn(options);
    return second.spawn(options);
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    await waitForLaunch(fallback);
    expect(second.calls).toHaveLength(0);
    fallback.pending[0].resolve({ exitCode: 0 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(0);
    expect(second.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", fallbackUsed: true });
    expect(summary.loops[1]).toMatchObject({ status: "succeeded" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a refusal on the final allowed step does not relaunch and does not report a used
// fallback, so the step budget still wins. Not redundant: no other test covers exhaustion.
test("a refusal on the final allowed step does not relaunch or record a used fallback", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    maxSteps: 2,
    fallbackReviewer: "claude",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({
    exitCode: 1,
    steps: 2,
    reviewerRefusal: true,
    abort: "refused",
  });
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(child.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "step-budget-exhausted",
    });
    expect(summary.loops[0].fallbackUsed).toBeUndefined();
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: an earlier-segment refusal followed by a final abort with no child turn does not
// relaunch, so a stale refusal never reselects the fallback. Not redundant: no other test covers
// the segment boundary through the resume path.
test("an earlier-segment refusal with a final non-child abort does not relaunch", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "refused" });
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: first.spawn, installSignal: false },
    });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    const transcript = JSON.parse(await readFile(loop.transcript, "utf8"));
    transcript.events.push(
      { type: "continued", exitCode: 130 },
      { type: "action", action: { action: "abort", reason: "another reason" } },
      { type: "gate" },
    );
    await writeFile(loop.transcript, JSON.stringify(transcript));
    await updateLoop(runsRoot, prepared.id, 1, (current) => ({
      ...current,
      status: "interrupted",
      reason: "interrupted",
      pid: null,
      startTime: null,
      decision: null,
      decisionAnswer: null,
    }));
    const resumedChild = childDouble({ exitCode: 0 });
    const resumed = await runBatch({
      prepared: {
        ...prepared,
        resume: true,
        fallbackReviewer: { kind: "claude", model: null, effort: null },
      },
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
    expect(resumed.summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    expect(resumed.summary.loops[0].fallbackUsed).toBeUndefined();
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: verifies acceptance of issue #2402 — a loop with an earlier ok worker turn continues
// after a refused worker model with the fallback model, on the same transcript and pull request.
test("a worker model refusal continues with the fallback worker model on the same transcript and PR", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    noCopyLocalFiles: true,
    worker: "opencode",
    workerModel: "p/m1",
    workerEffort: "high",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 2, pr: 42 });
  const spawn = (options) =>
    refused.calls.length === 0 ? refused.spawn(options) : resumed.spawn(options);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => ({ status: "resume", reason: null, pr: 42 }),
        notifier: noNotify,
        spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(0);
    expect(stderr.mock.calls.join("")).toContain(
      "issue 1: worker model refusal; fallback worker model p/m2 selected, continuation not yet admitted",
    );
    expect(refused.calls).toHaveLength(1);
    expect(resumed.calls).toHaveLength(1);
    expect(refused.calls[0].args).toContain("--no-copy-local-files");
    expect(resumed.calls[0].args).toContain("--no-copy-local-files");
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(resumed.calls[0].args, "--worker-effort")).toBe("high");
    expect(valueAfter(resumed.calls[0].args, "--transcript")).toBe(
      valueAfter(refused.calls[0].args, "--transcript"),
    );
    expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
      valueAfter(refused.calls[0].args, "--transcript"),
    );
    expect(valueAfter(resumed.calls[0].args, "--pr")).toBe("42");
    expect(valueAfter(resumed.calls[0].args, "--require-ci")).toBe("42");
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      fallbackWorkerUsed: true,
      fallbackWorkerModel: "p/m2",
    });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.settings.fallbackWorkerModel).toBe("p/m2");
    expect(status.loops[0]).toMatchObject({
      fallbackWorkerUsed: true,
      fallbackWorkerModel: "p/m2",
    });
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.refusedWorkerModels).toEqual(["p/m1"]);
  } finally {
    stderr.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: a worker model refusal that kept edits in its owned work tree relaunches the
// fallback on the same work tree with the remaining budget and a note about the edits.
// Not redundant: no other case keeps a dirty tree through a refusal fallback.
test("a worker refusal with kept edits relaunches the fallback on the same work tree and budget", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 2, pr: 42 });
  const spawn = (options) =>
    refused.calls.length === 0 ? refused.spawn(options) : resumed.spawn(options);
  const seen = [];
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async ({ loop }) => {
          seen.push(loop);
          if (loop.workerRefusalEditsKept !== true) {
            return {
              status: "needs-owner",
              reason: "the work tree holds uncommitted changes",
              pr: null,
            };
          }
          return {
            status: "resume",
            reason: null,
            pr: 42,
            uncommitted: true,
            uncommittedSource: "worker-refusal",
          };
        },
        notifier: noNotify,
        spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(0);
    expect(seen[0].workerRefusalEditsKept).toBe(true);
    expect(seen[0].taskReplacementStopped).not.toBe(true);
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(resumed.calls[0].cwd).toBe(refused.calls[0].cwd);
    expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
      valueAfter(refused.calls[0].args, "--transcript"),
    );
    expect(valueAfter(resumed.calls[0].args, "--max-steps")).toBe("8");
    expect(valueAfter(resumed.calls[0].args, "--worker-note")).toBe(
      WORKER_REFUSAL_UNCOMMITTED_RULE,
    );
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.workTree.path).toBe(join(prepared.workTreeRoot, "issue-1"));
    expect(loop.transcript).toBe(refused.calls[0].transcript);
    expect(loop.workerRefusalEditsKept).toBe(false);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an answered needs-owner decision for a refused worker turn resumes with the stored
// kept edits instead of presenting the same clean-tree decision. Not redundant: it covers the
// decision answer that the live path does not.
test("an answered needs-owner decision after a worker refusal resumes with the stored kept edits", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 2, pr: 42 });
  const spawn = (options) =>
    refused.calls.length === 0 ? refused.spawn(options) : resumed.spawn(options);
  let run = 1;
  const reconcileLoop = async ({ loop }) => {
    if (run === 1) {
      return { status: "needs-owner", reason: "the work tree holds uncommitted changes", pr: null };
    }
    if (loop.workerRefusalEditsKept !== true) {
      return { status: "needs-owner", reason: "the work tree holds uncommitted changes", pr: null };
    }
    return {
      status: "resume",
      reason: null,
      pr: 42,
      uncommitted: true,
      uncommittedSource: "worker-refusal",
    };
  };
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, reconcileLoop, notifier: noNotify, spawn, installSignal: false },
    });
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      pid: null,
      startTime: null,
    }));
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({
      status: "needs-owner",
      workerRefusalEditsKept: true,
    });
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
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-note")).toBe(
      WORKER_REFUSAL_UNCOMMITTED_RULE,
    );
    expect(second.summary.loops[0].status).toBe("succeeded");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a kept-edits recovery starts no fallback when another batch holds the claim, so the
// exception never resumes work that this batch does not own. Not redundant: the held-claim case is
// absent from the fallback tests.
test("a kept-edits recovery does not launch when another batch holds the claim", async () => {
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
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { refusedWorkerModels: ["p/m1"] },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "running",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: null,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: "another-batch",
    repo: prepared.repo,
    pid: process.pid,
  });
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => ({
          status: "resume",
          reason: null,
          pr: null,
          uncommitted: true,
          uncommittedSource: "worker-refusal",
        }),
        notifier: noNotify,
        spawn: fallback.spawn,
        installSignal: false,
      },
    });
    expect(fallback.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "needs-owner" });
    expect((await readLoop(runsRoot, prepared.id, 1)).reason).toContain("claim");
  } finally {
    await cleanupRepo();
  }
});

// Requirement: the decision of a continuation stop keeps the facts that its step needs (issue #2665).
test("a reconciliation stop stores the reported facts as the decision evidence", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const loop = {
    ...queuedLoop(batchPaths(runsRoot), prepared.id, item, 10),
    status: "running",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    pid: null,
    startTime: null,
  };
  await createBatchStore(runsRoot, storedManifest(prepared, [1]), [loop]);
  await writeFile(loop.transcript, JSON.stringify({ events: [{ type: "gate" }], roles: {} }));
  const reason = "the remote branch is absent and the pull request read finds pull request 5";
  try {
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async ({ onEvidence }) => {
          onEvidence("pull request 5 is OPEN from a fork");
          return { status: "needs-owner", reason, pr: null };
        },
        notifier: noNotify,
        installSignal: false,
      },
    });
    const stored = await readLoop(runsRoot, prepared.id, 1);
    const { decision } = await readDecision(runsRoot, prepared.id, stored.decision);
    expect(decision).toMatchObject({
      reason,
      evidence: "pull request 5 is OPEN from a fork",
      recommended: "abandon",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a retained claim of this batch reaches the fallback after a supervisor restart, for a
// dirty and a clean tree. Not redundant: the recorded writer PID is dead while the batch id is ours.
test("a retained claim of this batch reaches the fallback after a restart", async () => {
  for (const dirty of [false, true]) {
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
    const manifest = storedManifest(
      prepared,
      [1],
      { fallbackWorkerModel: "p/m2" },
      { refusedWorkerModels: ["p/m1"] },
    );
    const loop = {
      ...queuedLoop(paths, prepared.id, item, 10),
      status: "queued",
      decision: "stored-decision",
      decisionAnswer: "resume",
      attempts: 1,
      stepsUsed: 1,
      remainingSteps: 9,
      workTree: recordedWorkTree(prepared, 1),
      task: "Work 1",
      pid: null,
      startTime: null,
    };
    await createBatchStore(runsRoot, manifest, [loop]);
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
            result: { role: "worker", status: "error", refusedModel: "p/m1" },
          },
          { type: "action", action: { action: "abort", reason: "worker model refused" } },
          { type: "gate" },
        ],
        exitCode: 1,
      }),
    );
    await acquireClaim(runsRoot, prepared.repoKey, 1, {
      batchId: prepared.id,
      repo: prepared.repo,
      pid: 2 ** 30,
    });
    const fallback = childDouble({ exitCode: 0, steps: 1 });
    try {
      const { summary } = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          reconcileLoop: async () =>
            dirty
              ? {
                  status: "resume",
                  reason: null,
                  pr: null,
                  uncommitted: true,
                  uncommittedSource: "worker-refusal",
                }
              : { status: "resume", reason: null, pr: null },
          notifier: noNotify,
          spawn: fallback.spawn,
          installSignal: false,
        },
      });
      expect(fallback.calls).toHaveLength(1);
      expect(summary.loops[0].status).toBe("succeeded");
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: a task replacement does not regain the kept-edits flag from the former task's refusal
// transcript. Not redundant: the earlier case starts with no replacement marker.
test("a task replacement does not regain the kept-edits flag", async () => {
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
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { refusedWorkerModels: ["p/m1"] },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Replacement task.",
    taskText: "Replacement task.",
    taskReplacementStopped: true,
    workerRefusalEditsKept: false,
    pid: null,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  let seen = null;
  try {
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async ({ loop: current }) => {
          seen = current;
          return {
            status: "resume",
            reason: null,
            pr: null,
            uncommitted: true,
            uncommittedSource: "task-replacement",
          };
        },
        notifier: noNotify,
        spawn: fallback.spawn,
        installSignal: false,
      },
    });
    expect(fallback.calls).toHaveLength(1);
    expect(seen.workerRefusalEditsKept).not.toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an offline task replacement after a refusal does not regain the kept-edits
// exception for the new task. Not redundant: the running-replacement case uses a different marker.
test("an offline task replacement after a refusal does not regain the kept-edits exception", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  try {
    await runBatch({
      prepared,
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
        spawn: refused.spawn,
        installSignal: false,
      },
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({ status: "needs-owner", workerRefusalEditsKept: true });
    const manifest = await readManifest(runsRoot, prepared.id);
    await applyTaskControl({
      runsRoot,
      manifest,
      item: 1,
      request: {
        task: "A new task.",
        source: { kind: "inline", name: null, at: new Date().toISOString() },
      },
      initial: stopped,
    });
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      pid: null,
      startTime: null,
    }));
    const afterTask = await readLoop(runsRoot, prepared.id, 1);
    expect(afterTask).toMatchObject({ task: "A new task.", workerRefusalEditsKept: false });
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: afterTask.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const fallback = childDouble({ exitCode: 0, steps: 1 });
    let seen = null;
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async ({ loop }) => {
          seen = loop;
          return { status: "resume", reason: null, pr: null };
        },
        notifier: noNotify,
        spawn: fallback.spawn,
        installSignal: false,
      },
    });
    expect(fallback.calls).toHaveLength(1);
    expect(seen.workerRefusalEditsKept).not.toBe(true);
    expect(fallback.calls[0].args).not.toContain(WORKER_REFUSAL_UNCOMMITTED_RULE);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a refused attempt without a recorded task digest fails closed, so a replacement or
// an interrupted checkpoint never reuses the former task's refusal. Not redundant: it covers the
// three missing-identity cases in one stored-loop shape.
test("a refused attempt without a recorded task digest fails closed", async () => {
  const cases = [
    {
      name: "replacement after a digest-free stop",
      patch: {
        task: "Replacement task.",
        taskText: "Replacement task.",
        taskSource: { kind: "inline", name: null, at: "2026-12-18T00:00:00.000Z" },
      },
    },
    { name: "interrupted refusal", patch: {} },
    { name: "null task identity", patch: { task: null, taskText: null, taskSource: null } },
  ];
  for (const entry of cases) {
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
    const manifest = storedManifest(
      prepared,
      [1],
      { fallbackWorkerModel: "p/m2" },
      { refusedWorkerModels: ["p/m1"] },
    );
    const loop = {
      ...queuedLoop(paths, prepared.id, item, 10),
      status: "queued",
      decisionAnswer: "resume",
      attempts: 1,
      stepsUsed: 1,
      remainingSteps: 9,
      workTree: recordedWorkTree(prepared, 1),
      task: "Work 1",
      pid: null,
      startTime: null,
      ...entry.patch,
    };
    await createBatchStore(runsRoot, manifest, [loop]);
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
            result: { role: "worker", status: "error", refusedModel: "p/m1" },
          },
          { type: "action", action: { action: "abort", reason: "worker model refused" } },
          { type: "gate" },
        ],
        exitCode: 1,
      }),
    );
    await acquireClaim(runsRoot, prepared.repoKey, 1, {
      batchId: prepared.id,
      repo: prepared.repo,
      pid: process.pid,
    });
    const child = childDouble({ exitCode: 0, steps: 1 });
    let seen = null;
    try {
      await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          reconcileLoop: async ({ loop: current }) => {
            seen = current;
            return current.workerRefusalEditsKept === true
              ? {
                  status: "resume",
                  reason: null,
                  pr: null,
                  uncommitted: true,
                  uncommittedSource: "worker-refusal",
                }
              : {
                  status: "needs-owner",
                  reason: "the work tree holds uncommitted changes",
                  pr: null,
                };
          },
          notifier: noNotify,
          spawn: child.spawn,
          installSignal: false,
        },
      });
      expect(seen.workerRefusalEditsKept).not.toBe(true);
      expect(child.calls).toHaveLength(0);
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: a thrown claim read at final admission restores the former checkpoint and starts no
// child. Not redundant: the attempt count has already advanced when the read runs.
test("a thrown claim read at final admission restores the checkpoint", async () => {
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
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { refusedWorkerModels: ["p/m1"] },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "queued",
    decision: "stored-decision",
    decisionAnswer: "resume",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: null,
    startTime: null,
  };
  loop.workerRefusalTaskDigest = taskIdentityDigest(loop);
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const child = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => ({
          status: "resume",
          reason: null,
          pr: null,
          uncommitted: true,
          uncommittedSource: "worker-refusal",
        }),
        readClaim: async () => {
          throw new Error("injected claim read error");
        },
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(child.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "needs-owner" });
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "needs-owner",
      attempts: 1,
      stepsUsed: 1,
      remainingSteps: 9,
      workerRefusalEditsKept: true,
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a foreign claim acquired after the kept-edits check starts no child at the final
// admission read. Not redundant: it changes the claim after the earlier check passed.
test("a foreign claim acquired after the kept-edits check starts no child", async () => {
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
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { refusedWorkerModels: ["p/m1"] },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "queued",
    decision: "stored-decision",
    decisionAnswer: "resume",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: null,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => ({
          status: "resume",
          reason: null,
          pr: null,
          uncommitted: true,
          uncommittedSource: "worker-refusal",
        }),
        beforeKeptEditsAdmission: async () => {
          await releaseClaim(runsRoot, prepared.repoKey, 1, { batchId: prepared.id });
          await acquireClaim(runsRoot, prepared.repoKey, 1, {
            batchId: "another-batch",
            repo: prepared.repo,
            pid: process.pid,
          });
        },
        notifier: noNotify,
        spawn: fallback.spawn,
        installSignal: false,
      },
    });
    expect(fallback.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "needs-owner" });
    expect((await readLoop(runsRoot, prepared.id, 1)).reason).toContain("claim");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies a no-route abort continues its loop on the fallback and records no refused
// model. With no other cause, the fresh queued item keeps the primary model.
test("a no-route abort continues with the fallback and a queued item keeps the primary model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    workerEffort: "high",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerNoRoute: true,
    abort: "no route to the worker model",
    pr: 42,
  });
  const resumed = childDouble({ exitCode: 0, steps: 2, pr: 42 });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) => {
    if (options.cwd.endsWith("issue-1")) {
      return failed.calls.length === 0 ? failed.spawn(options) : resumed.spawn(options);
    }
    return second.spawn(options);
  };
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => ({ status: "resume", reason: null, pr: 42 }),
        notifier: noNotify,
        spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(0);
    expect(stderr.mock.calls.join("")).toContain(
      "issue 1: worker no-route failure; fallback worker model p/m2 selected, continuation not yet admitted",
    );
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(resumed.calls[0].args, "--continue-from")).toBe(
      valueAfter(failed.calls[0].args, "--transcript"),
    );
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", fallbackWorkerUsed: true });
    expect(summary.loops[1]).toMatchObject({ status: "succeeded" });
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.refusedWorkerModels ?? []).toEqual([]);
  } finally {
    stderr.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: verifies issue #2543: a quota abort starts no fallback worker model, unlike a
// no-route abort.
test("a quota abort starts no fallback worker model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerQuota: true,
    abort: "quota stop",
    pr: 42,
  });
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => ({ status: "resume", reason: null, pr: 42 }),
        notifier: noNotify,
        spawn: failed.spawn,
        installSignal: false,
      },
    });
    expect(failed.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies a no-route fallback that another loop refused before the final store read
// does not start, restores the checkpoint, and leaves the loop failed with the abort outcome.
test("a no-route fallback that another loop refuses does not start", async () => {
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
    workerNoRoute: true,
    abort: "no route to the worker model",
    pr: 42,
  });
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => {
          await updateManifest(runsRoot, prepared.id, (value) => ({
            ...value,
            refusedWorkerModels: ["p/m2"],
          }));
          return { status: "resume", reason: null, pr: 42 };
        },
        notifier: noNotify,
        spawn: failed.spawn,
        installSignal: false,
      },
    });
    expect(failed.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.attempts).toBe(1);
    expect(loop.fallbackWorkerUsed).toBeUndefined();
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toEqual(["p/m2"]);
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies a refusedModel fallback that another loop refused before the final store
// read does not start, and the loop keeps the worker-model-refused failure.
test("a refusedModel fallback that another loop refuses does not start", async () => {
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
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
    pr: 42,
  });
  try {
    const { summary } = await runBatch({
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
          return { status: "resume", reason: null, pr: 42 };
        },
        notifier: noNotify,
        spawn: failed.spawn,
        installSignal: false,
      },
    });
    expect(failed.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed" });
    expect(summary.loops[0].reason).toContain("worker-model-refused");
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.attempts).toBe(1);
    expect(loop.fallbackWorkerUsed).toBeUndefined();
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toEqual([
      "p/m1",
      "p/m2",
    ]);
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies a pending stop request keeps its stopped outcome when the selected
// fallback is also refused, and no child starts.
test("a pending stop wins over a fallback that another loop refuses", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerNoRoute: true,
    abort: "no route to the worker model",
    pr: 42,
  });
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => {
          await updateManifest(runsRoot, prepared.id, (value) => ({
            ...value,
            refusedWorkerModels: ["p/m2"],
          }));
          await createControlRequest({
            paths,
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
          return { status: "resume", reason: null, pr: 42 };
        },
        notifier: noNotify,
        spawn: failed.spawn,
        installSignal: false,
      },
    });
    expect(failed.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "stopped" });
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("stopped");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies a no-route abort without a usable fallback keeps its failed result with the
// abort reason and still launches a queued item with the primary model.
test("a no-route abort without a fallback keeps the failed loop and launches a queued item", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failed = childDouble({
    exitCode: 1,
    steps: 2,
    workerOkTurn: true,
    workerNoRoute: true,
    abort: "no route to the worker model",
  });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) =>
    options.cwd.endsWith("issue-1") ? failed.spawn(options) : second.spawn(options);
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m1");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.refusedWorkerModels ?? []).toEqual([]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies batch resume continues a no-route loop with the fallback and records no
// refused model.
test("batch resume continues a no-route loop with the fallback", async () => {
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
          result: { role: "worker", status: "error", transient: "no-route" },
        },
        { type: "action", action: { action: "abort", reason: "no route" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  try {
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: fallback.spawn, installSignal: false },
    });
    expect(fallback.calls).toHaveLength(1);
    expect(valueAfter(fallback.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(fallback.calls[0].args, "--continue-from")).toBe(loop.transcript);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded" });
    const updated = await readManifest(runsRoot, prepared.id);
    expect(updated.refusedWorkerModels ?? []).toEqual([]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies that after the first worker refusal in a batch, each queued item starts
// with the fallback worker model instead of the refused model.
test("a queued item starts with the fallback worker model after the first refusal", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    workerEffort: "high",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const resumed = childDouble({ exitCode: 0 });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) => {
    if (options.cwd.endsWith("issue-1")) {
      return refused.calls.length === 0 ? refused.spawn(options) : resumed.spawn(options);
    }
    return second.spawn(options);
  };
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(second.calls[0].args, "--worker-effort")).toBe("high");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", fallbackWorkerUsed: true });
    expect(summary.loops[1]).toMatchObject({ status: "succeeded" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies acceptance of issue #2402 — a queued item never starts with a refused worker
// model when no fallback is set, and the affected failed loop names the refused model.
test("a queued item is skipped when the worker model is refused and no fallback is set", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(child.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed" });
    expect(summary.loops[0].reason).toContain("p/m1");
    expect(summary.loops[0].fallbackWorkerUsed).toBeUndefined();
    expect(summary.loops[1]).toMatchObject({
      status: "skipped",
      skipReason: "worker-model-unavailable",
    });
    expect(summary.loops[1].reason).toContain("p/m1");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.refusedWorkerModels).toEqual(["p/m1"]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies that when the fallback worker model is refused too, the fallback loop keeps
// its failed result and queued items are skipped naming the unavailable fallback model.
test("a refused fallback worker model fails its loop and skips queued items", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const fallbackRefused = childDouble({
    hold: true,
    exitCode: 1,
    workerRefusalModel: "p/m2",
    abort: "fallback refused",
  });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) => {
    if (options.cwd.endsWith("issue-1")) {
      return refused.calls.length === 0 ? refused.spawn(options) : fallbackRefused.spawn(options);
    }
    return second.spawn(options);
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    await waitForLaunch(fallbackRefused);
    await waitForRunningChild(runsRoot, prepared.id, 1);
    expect(second.calls).toHaveLength(0);
    fallbackRefused.pending[0].resolve({ exitCode: 1 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(1);
    expect(second.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({
      status: "failed",
      fallbackWorkerUsed: true,
      fallbackWorkerModel: "p/m2",
    });
    expect(summary.loops[0].reason).toContain("p/m2");
    expect(summary.loops[1]).toMatchObject({
      status: "skipped",
      skipReason: "worker-model-unavailable",
    });
    expect(summary.loops[1].reason).toContain("p/m2");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.refusedWorkerModels).toEqual(["p/m1", "p/m2"]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a recorded refused exit that also reports a main work tree change stops as
// needs-owner before the fallback, with or without a usable fallback, and the manifest holds the
// refused model. Not redundant: no other test builds this state before the stop is recorded.
test("a recorded refused exit with a main work tree change stops before the fallback", async () => {
  for (const fallbackWorkerModel of ["p/m2", undefined]) {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      ...(fallbackWorkerModel === undefined ? {} : { fallbackWorkerModel }),
    });
    const { runsRoot } = await storedRefusedMainWorkTree(prepared);
    const child = childDouble();
    try {
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: pushedGitReads(),
          notifier: noNotify,
          spawn: child.spawn,
          installSignal: false,
        },
      });
      expect(child.calls).toHaveLength(0);
      expect(resumed.summary.loops[0]).toMatchObject({
        status: "needs-owner",
        reason: "main-work-tree-changed",
      });
      expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toEqual(["p/m1"]);
    } finally {
      await cleanupRepo(repo);
    }
  }
});

// Usefulness: the owner resume of a refused main work tree change continues the same transcript
// with the fallback model and the remaining steps, never with the refused model. Not redundant:
// no other test resumes this combined stop.
test("the owner resume of a refused main work tree change continues with the fallback", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const { runsRoot, loop } = await storedRefusedMainWorkTree(prepared);
  const stopped = childDouble();
  try {
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: pushedGitReads(),
        notifier: noNotify,
        spawn: stopped.spawn,
        installSignal: false,
      },
    });
    const pending = await readLoop(runsRoot, prepared.id, 1);
    expect(pending.status).toBe("needs-owner");
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: pending.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const fallback = childDouble({ exitCode: 0, steps: 2 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: pushedGitReads(),
        notifier: noNotify,
        spawn: fallback.spawn,
        installSignal: false,
      },
    });
    expect(fallback.calls).toHaveLength(1);
    expect(valueAfter(fallback.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(fallback.calls[0].args, "--continue-from")).toBe(loop.transcript);
    expect(valueAfter(fallback.calls[0].args, "--max-steps")).toBe("9");
    expect(resumed.summary.loops[0]).toMatchObject({
      status: "succeeded",
      fallbackWorkerUsed: true,
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: the owner resume of a refused main work tree change with no usable fallback fails
// with the reason that names the refused model and starts no child. Not redundant: no other test
// covers the resumed stop without a fallback.
test("the owner resume of a refused main work tree change without a fallback fails", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const { runsRoot } = await storedRefusedMainWorkTree(prepared);
  const stopped = childDouble();
  try {
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: pushedGitReads(),
        notifier: noNotify,
        spawn: stopped.spawn,
        installSignal: false,
      },
    });
    const pending = await readLoop(runsRoot, prepared.id, 1);
    expect(pending.status).toBe("needs-owner");
    await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: pending.decision,
      option: "resume",
    });
    const child = childDouble({ exitCode: 0 });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: pushedGitReads(),
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(child.calls).toHaveLength(0);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "failed" });
    expect(resumed.summary.loops[0].reason).toContain("worker-model-refused: p/m1");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a fallback that another loop refuses while the decision is pending, or before the
// final store read, starts no child with either model. Not redundant: no other test covers a late
// refusal of the fallback on the resumed owner path.
test("a fallback refused after the owner decision starts no child", async () => {
  for (const late of [false, true]) {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      fallbackWorkerModel: "p/m2",
    });
    const { runsRoot } = await storedRefusedMainWorkTree(prepared);
    const stopped = childDouble();
    try {
      await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: pushedGitReads(),
          notifier: noNotify,
          spawn: stopped.spawn,
          installSignal: false,
        },
      });
      const pending = await readLoop(runsRoot, prepared.id, 1);
      expect(pending.status).toBe("needs-owner");
      if (!late) {
        await updateManifest(runsRoot, prepared.id, (value) => ({
          ...value,
          refusedWorkerModels: [...(value.refusedWorkerModels ?? []), "p/m2"],
        }));
      }
      await answerDecision({
        runsRoot,
        batchId: prepared.id,
        decisionId: pending.decision,
        option: "resume",
      });
      const child = childDouble({ exitCode: 0 });
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          git: pushedGitReads(),
          reconcileLoop: late
            ? async () => {
                await updateManifest(runsRoot, prepared.id, (value) => ({
                  ...value,
                  refusedWorkerModels: [...(value.refusedWorkerModels ?? []), "p/m2"],
                }));
                return { status: "resume", reason: null, pr: null, requireCi: null };
              }
            : fakeGitDeps.reconcileLoop,
          notifier: noNotify,
          spawn: child.spawn,
          installSignal: false,
        },
      });
      expect(child.calls).toHaveLength(0);
      expect(resumed.summary.loops[0]).toMatchObject({ status: "failed" });
      expect(resumed.summary.loops[0].reason).toContain("worker-model-refused");
      expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toEqual([
        "p/m1",
        "p/m2",
      ]);
    } finally {
      await cleanupRepo(repo);
    }
  }
});

// Usefulness: a repeated resume of the unchanged pending state rewrites no durable store file,
// decision files included. Not redundant: the decisions test covers only an unanswered decision,
// and this state also holds a refused worker record.
test("a repeated resume of the unchanged pending state writes nothing", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const { runsRoot } = await storedRefusedMainWorkTree(prepared, { refused: ["p/m1"] });
  const child = childDouble();
  const resume = () =>
    runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: pushedGitReads(),
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
  try {
    await resume();
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("needs-owner");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toEqual(["p/m1"]);
    const before = await storeSnapshot(runsRoot, prepared.id);
    await resume();
    expect(await storeSnapshot(runsRoot, prepared.id)).toEqual(before);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: verifies the active fallback worker model survives batch resume, so a queued item
// starts with the fallback model after the refusal recorded in the manifest.
test("batch resume keeps the active fallback worker model for a queued item", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    workerEffort: "high",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    createdAt: new Date().toISOString(),
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: [1, 2],
    items: [item1, item2],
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
      fallbackWorkerModel: "p/m2",
    },
    refusedWorkerModels: ["p/m1"],
  };
  const done = {
    ...queuedLoop(paths, prepared.id, item1, 10),
    status: "succeeded",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    cleanup: { removed: false, reason: "test" },
  };
  const queued = queuedLoop(paths, prepared.id, item2, 10);
  const child = childDouble({ exitCode: 0 });
  try {
    await createBatchStore(runsRoot, manifest, [done, queued]);
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(resumed.exitCode).toBe(0);
    expect(child.calls).toHaveLength(1);
    expect(valueAfter(child.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(child.calls[0].args, "--worker-effort")).toBe("high");
    expect(resumed.summary.loops.find((loop) => loop.issue === 2)).toMatchObject({
      status: "succeeded",
    });
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toEqual(["p/m1"]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies a review-only item runs no worker and still launches when the worker model
// was refused, while a queued work-first item would skip.
test("a review-only item still launches when the worker model is refused", async () => {
  const repo = await batchRepo();
  const items = [
    { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
    { kind: "issue", number: 2, key: 2, mode: "review-only", task: null },
  ];
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    items,
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const reviewOnly = childDouble({ exitCode: 0 });
  const spawn = (options) =>
    options.cwd.endsWith("issue-1") ? refused.spawn(options) : reviewOnly.spawn(options);
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(refused.calls).toHaveLength(1);
    expect(reviewOnly.calls).toHaveLength(1);
    expect(reviewOnly.calls[0].args).toContain("--mode");
    expect(valueAfter(reviewOnly.calls[0].args, "--mode")).toBe("review-only");
    expect(summary.loops.find((loop) => loop.issue === 1)).toMatchObject({ status: "failed" });
    expect(summary.loops.find((loop) => loop.issue === 2)).toMatchObject({ status: "succeeded" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies blocker 1 — a worker model refusal recorded while launch preparation is
// still awaiting ends the queued item as skipped without spawning the refused model, and releases
// its claim and slot.
test("a late worker model refusal before spawn skips the queued item without starting it", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 2,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    hold: true,
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const second = childDouble({ exitCode: 0 });
  let markPreparing;
  const preparing = new Promise((resolve) => {
    markPreparing = resolve;
  });
  const spawn = (options) =>
    options.cwd.endsWith("issue-1") ? refused.spawn(options) : second.spawn(options);
  const createWorkTree = async ({ workTree, branch }) => {
    if (workTree.endsWith("issue-2")) {
      markPreparing();
      await waitForManifestRefusal(runsRoot, prepared.id, "p/m1");
    }
    return { path: workTree, canonicalPath: workTree, dev: "1", ino: "1", branch };
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        createWorkTree,
        notifier: noNotify,
        spawn,
        installSignal: false,
      },
    });
    await waitForLaunch(refused);
    await preparing;
    refused.pending[0].resolve({ exitCode: 1 });
    const { summary } = await run;
    expect(second.calls).toHaveLength(0);
    expect(summary.loops.find((loop) => loop.issue === 2)).toMatchObject({
      status: "skipped",
      skipReason: "worker-model-unavailable",
    });
    expect(summary.loops.find((loop) => loop.issue === 2).reason).toContain("p/m1");
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 2);
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies blocker 1 — a model refused during launch preparation takes the usable
// fallback worker model in the synchronous admission step before spawning.
test("a late worker model refusal before spawn uses the usable fallback model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 2,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    hold: true,
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const firstFallback = childDouble({ exitCode: 0 });
  const second = childDouble({ exitCode: 0 });
  let firstCalls = 0;
  let markPreparing;
  const preparing = new Promise((resolve) => {
    markPreparing = resolve;
  });
  const spawn = (options) => {
    if (options.cwd.endsWith("issue-1")) {
      firstCalls += 1;
      return firstCalls === 1 ? refused.spawn(options) : firstFallback.spawn(options);
    }
    return second.spawn(options);
  };
  const createWorkTree = async ({ workTree, branch }) => {
    if (workTree.endsWith("issue-2")) {
      markPreparing();
      await waitForManifestRefusal(runsRoot, prepared.id, "p/m1");
    }
    return { path: workTree, canonicalPath: workTree, dev: "1", ino: "1", branch };
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        createWorkTree,
        notifier: noNotify,
        spawn,
        installSignal: false,
      },
    });
    await waitForLaunch(refused);
    await preparing;
    refused.pending[0].resolve({ exitCode: 1 });
    await run;
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(firstFallback.calls).toHaveLength(1);
    expect(valueAfter(firstFallback.calls[0].args, "--worker-model")).toBe("p/m2");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies blocker 2 — a refused variant model matches the launched base model for a
// queued item, and the launched worker model is recorded as refused when the message omits the
// provider.
test("a refused variant model skips a queued item with the same base model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/old#high",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/old",
    abort: "worker model refused",
  });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) =>
    options.cwd.endsWith("issue-1") ? refused.spawn(options) : second.spawn(options);
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(second.calls).toHaveLength(0);
    const skipped = summary.loops.find((loop) => loop.issue === 2);
    expect(skipped).toMatchObject({ status: "skipped", skipReason: "worker-model-unavailable" });
    expect(skipped.reason).toContain("p/old#high");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.refusedWorkerModels).toContain("p/old#high");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies blocker 2 — a retirement message that omits the provider still records the
// worker model the loop was launched with as refused.
test("a refused worker model with no provider records the launched model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "opencode-go/old",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    workerRefusalModel: "old",
    abort: "worker model refused",
  });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) =>
    options.cwd.endsWith("issue-1") ? refused.spawn(options) : second.spawn(options);
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(second.calls).toHaveLength(0);
    const skipped = summary.loops.find((loop) => loop.issue === 2);
    expect(skipped).toMatchObject({ status: "skipped", skipReason: "worker-model-unavailable" });
    expect(skipped.reason).toContain("opencode-go/old");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.refusedWorkerModels).toContain("opencode-go/old");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a worker refusal on the CLI default model records null as its own refused entry,
// so a queued item with the same default model is skipped instead of launched.
test("a CLI-default worker refusal skips a queued item with the default model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    workerRefusalModel: "opencode-go/default-model",
    abort: "worker model refused",
  });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) =>
    refused.calls.length === 0 ? refused.spawn(options) : second.spawn(options);
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(second.calls).toHaveLength(0);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.refusedWorkerModels).toEqual([null]);
    const skipped = summary.loops.find((loop) => loop.issue === 2);
    expect(skipped).toMatchObject({ status: "skipped", skipReason: "worker-model-unavailable" });
    expect(skipped.reason).toContain("null");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a refusal stored by another supervisor while launch preparation awaits is reread
// before the spawn, so the fresh item skips with normal cleanup and keeps its kept work tree.
test("a refusal stored by another supervisor during launch preparation skips the fresh item", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ exitCode: 0 });
  let cleanupCalls = 0;
  const createWorkTree = async ({ workTree, branch }) => {
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      refusedWorkerModels: ["p/m1"],
    }));
    return { path: workTree, canonicalPath: workTree, dev: "1", ino: "1", branch };
  };
  const cleanupLoop = async () => {
    cleanupCalls += 1;
    return { removed: false, reason: "the work tree is not clean" };
  };
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        createWorkTree,
        cleanupLoop,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(child.calls).toHaveLength(0);
    expect(cleanupCalls).toBe(1);
    const skipped = summary.loops.find((loop) => loop.issue === 1);
    expect(skipped).toMatchObject({ status: "skipped", skipReason: "worker-model-unavailable" });
    expect(skipped.reason).toContain("p/m1");
    expect(skipped.workTree).not.toBeNull();
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2616 keeps the late-refusal cleanup line bounded without `work tree kept`, and
// keeps the whole reason, with a leftover path past the warning bound, in the skipped checkpoint.
test("a late refusal skip bounds its line and records the whole reason", async () => {
  const leftover = `leftover directory ${"held/".repeat(80)}tree: Git no longer lists the work tree`;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const reason of [
      `the work tree is not clean ${"x".repeat(400)}`,
      `${leftover}: a real file remains; git worktree remove failed: simulated`,
    ]) {
      const prepared = await waitPrepared([1]);
      prepared.roles = { ...prepared.roles, worker: { ...prepared.roles.worker, model: "p/m1" } };
      const runsRoot = join(prepared.workTreeRoot, "runs");
      errorSpy.mockClear();
      await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          createWorkTree: async (request) => {
            await updateManifest(runsRoot, prepared.id, (value) => ({
              ...value,
              refusedWorkerModels: ["p/m1"],
            }));
            return fakeGitDeps.createWorkTree(request);
          },
          cleanupLoop: async () => ({ removed: false, reason }),
          notifier: noNotify,
          spawn: childDouble({ exitCode: 0 }).spawn,
          installSignal: false,
        },
      });
      const line = errorSpy.mock.calls
        .map(([text]) => String(text))
        .find((text) => text.includes("skipped work tree not removed: "));
      expect(line.length).toBeLessThan(340);
      expect(line).toContain(reason.slice(0, 60));
      expect(line).not.toContain("work tree kept");
      expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
        status: "skipped",
        skipReason: "worker-model-unavailable",
        cleanup: { removed: false, reason },
      });
    }
  } finally {
    errorSpy.mockRestore();
  }
});

// Usefulness: the skip is stored before the cleanup removes the work tree. Not redundant: the other late refusals check only the end state.
test("a late refusal records its skip before the work tree cleanup", async () => {
  const prepared = await waitPrepared([1]);
  prepared.roles = { ...prepared.roles, worker: { ...prepared.roles.worker, model: "p/m1" } };
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ exitCode: 0 });
  let atCleanup = null;
  await runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      createWorkTree: async (request) => {
        await updateManifest(runsRoot, prepared.id, (value) => ({
          ...value,
          refusedWorkerModels: ["p/m1"],
        }));
        return fakeGitDeps.createWorkTree(request);
      },
      cleanupLoop: async () => {
        atCleanup = await readLoop(runsRoot, prepared.id, 1);
        return { removed: true, reason: null };
      },
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
    },
  });
  expect(child.calls).toHaveLength(0);
  expect(atCleanup).toMatchObject({ status: "skipped", skipReason: "worker-model-unavailable" });
  expect(atCleanup.workTree).not.toBeNull();
  expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
    status: "skipped",
    workTree: null,
    cleanup: { removed: true },
  });
});

// Usefulness: issue #2616 stores the late-refusal cleanup reason, so a secret environment value in
// a guard reason or a thrown error must be redacted in the checkpoint and the summary.
test("a late refusal skip redacts its stored cleanup reason", async () => {
  const secret = "dummy-late-refusal-secret-2616";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", secret);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const cleanupLoop of [
      async () => ({ removed: false, reason: `the work tree list read failed: ${secret}` }),
      async () => {
        throw new Error(`the cleanup failed: ${secret}`);
      },
    ]) {
      const prepared = await waitPrepared([1]);
      prepared.roles = { ...prepared.roles, worker: { ...prepared.roles.worker, model: "p/m1" } };
      const runsRoot = join(prepared.workTreeRoot, "runs");
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          createWorkTree: async (request) => {
            await updateManifest(runsRoot, prepared.id, (value) => ({
              ...value,
              refusedWorkerModels: ["p/m1"],
            }));
            return fakeGitDeps.createWorkTree(request);
          },
          cleanupLoop,
          notifier: noNotify,
          spawn: childDouble({ exitCode: 0 }).spawn,
          installSignal: false,
        },
      });
      for (const { cleanup } of [await readLoop(runsRoot, prepared.id, 1), summary.loops[0]]) {
        expect(cleanup.removed).toBe(false);
        expect(cleanup.reason).toContain("[redacted:AGENT_LOOP_DUMMY_TOKEN]");
        expect(cleanup.reason).not.toContain(secret);
      }
    }
  } finally {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  }
});

// Usefulness: issue #2616 forbids a success line that says `work tree kept` for a leftover.
test("a success with a leftover directory does not report a kept work tree", async () => {
  const prepared = await waitPrepared([1]);
  const reason = "leftover directory held: Git no longer lists the work tree";
  const written = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        cleanupLoop: async () => ({ removed: false, reason }),
        notifier: noNotify,
        spawn: childDouble({ exitCode: 0, steps: 1 }).spawn,
        installSignal: false,
      },
    });
    const output = written.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(output).toContain(`issue 1: succeeded (work tree not removed: ${reason})`);
    expect(output).not.toContain("work tree kept");
  } finally {
    written.mockRestore();
  }
});

// Usefulness: a late refusal that skips an older queued record without a report field keeps the
// report absent and computes no report for the item that never started a child.
test("a late refusal skip keeps an older queued record's report absent", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const manifest = storedManifest(prepared, [1]);
  const loop = queuedLoop(paths, prepared.id, item, 10);
  delete loop.report;
  await createBatchStore(runsRoot, manifest, [loop]);
  const child = childDouble({ exitCode: 0 });
  const createWorkTree = async ({ workTree, branch }) => {
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      refusedWorkerModels: ["p/m1"],
    }));
    return { path: workTree, canonicalPath: workTree, dev: "1", ino: "1", branch };
  };
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        createWorkTree,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(child.calls).toHaveLength(0);
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(summary.loops[0]).toMatchObject({
      status: "skipped",
      skipReason: "worker-model-unavailable",
    });
    expect(stored).toMatchObject({ status: "skipped", skipReason: "worker-model-unavailable" });
    expect("report" in stored).toBe(false);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a restart before the fallback attempt count write leaves equal loop and transcript
// counts, so the orderly resume path launches the worker fallback once.
test("a restart before the fallback attempt count write launches the fallback", async () => {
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
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { refusedWorkerModels: ["p/m1"] },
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  try {
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: fallback.spawn, installSignal: false },
    });
    expect(fallback.calls).toHaveLength(1);
    expect(valueAfter(fallback.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(fallback.calls[0].args, "--continue-from")).toBe(loop.transcript);
    expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded" });
    expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(2);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a refusal that its transcript does not account for starts no fallback and never
// resumes, so unproven ownership keeps its owner outcome. Not redundant: the accounted case is the
// only one that keeps edits.
test("an unaccounted worker refusal starts no fallback", async () => {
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
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { refusedWorkerModels: ["p/m1"] },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "running",
    attempts: 2,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: 2 ** 30,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: fallback.spawn, installSignal: false },
    });
    expect(fallback.calls).toHaveLength(0);
    // The recorded unaccounted refusal ends failed/aborted today, and this change keeps it.
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
    expect((await readLoop(runsRoot, prepared.id, 1)).workerRefusalEditsKept).not.toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an earlier loop record without attempt fields and a retirement message without the
// provider records the configured transcript model, so the queued item that uses it is skipped.
test("a legacy loop record records the configured refused model from its transcript", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "opencode-go/old",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item1 = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const item2 = { kind: "issue", number: 2, key: 2, mode: "work-first", task: null };
  const manifest = storedManifest(prepared, [1, 2]);
  const loop = {
    ...queuedLoop(paths, prepared.id, item1, 10),
    status: "running",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
  };
  const queued = queuedLoop(paths, prepared.id, item2, 10);
  await createBatchStore(runsRoot, manifest, [loop, queued]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "opencode", model: "opencode-go/old", effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: { role: "worker", status: "error", refusedModel: "old" },
        },
        { type: "action", action: { action: "abort", reason: "retired" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  const second = childDouble({ exitCode: 0 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: second.spawn, installSignal: false },
    });
    expect(second.calls).toHaveLength(0);
    const failed = summary.loops.find((entry) => entry.issue === 1);
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed.reason).toContain("opencode-go/old");
    const skipped = summary.loops.find((entry) => entry.issue === 2);
    expect(skipped).toMatchObject({ status: "skipped", skipReason: "worker-model-unavailable" });
    expect(skipped.reason).toContain("opencode-go/old");
    const updated = await readManifest(runsRoot, prepared.id);
    expect(updated.refusedWorkerModels).toEqual(["opencode-go/old"]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resumed loop whose own last worker turn was ok is not skipped or moved to the
// fallback by another loop's refusal of its transcript model.
test("a resumed loop with an ok worker turn keeps its transcript model after another refusal", async () => {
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
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { refusedWorkerModels: ["p/m1"] },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "interrupted",
    reason: "interrupted",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
  };
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "ok" },
        },
        { type: "gate" },
      ],
      exitCode: 130,
    }),
  );
  const child = childDouble({ exitCode: 0, steps: 1 });
  try {
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(1);
    expect(valueAfter(child.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resumed loop with uncommitted work is not skipped or cleaned by the refusal guard
// when another loop recorded a refusal of its transcript model.
test("a resumed loop with uncommitted work is not touched by the refusal guard", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const manifest = storedManifest(prepared, [1], {}, { refusedWorkerModels: ["p/m1"] });
  const workTree = recordedWorkTree(prepared, 1);
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "interrupted",
    reason: "interrupted",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree,
    task: "Work 1",
  };
  await createBatchStore(runsRoot, manifest, [loop]);
  await mkdir(workTree.path, { recursive: true });
  await writeFile(join(workTree.path, "draft.txt"), "uncommitted edit\n");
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
          result: { role: "worker", status: "ok" },
        },
        { type: "gate" },
      ],
      exitCode: 130,
    }),
  );
  const child = childDouble({ exitCode: 0, steps: 1 });
  let removedByGuard = false;
  try {
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        removeWorkTree: async () => {
          removedByGuard = true;
          return { removed: true, reason: null };
        },
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    expect(child.calls).toHaveLength(1);
    expect(valueAfter(child.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(removedByGuard).toBe(false);
    expect(await readFile(join(workTree.path, "draft.txt"), "utf8")).toBe("uncommitted edit\n");
    expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: batch set-task on a kept work tree after a fallback worker turn launches the next
// attempt with the fallback worker model and selection taken from the loop transcript.
test("batch set-task after a successful fallback worker turn launches with the fallback model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    noCopyLocalFiles: true,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const refused = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const fallbackTurn = childDouble({ hold: true, exitCode: 0, workerOkTurn: true });
  const replaced = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) => {
    if (refused.calls.length === 0) return refused.spawn(options);
    if (fallbackTurn.calls.length === 0) return fallbackTurn.spawn(options);
    return replaced.spawn(options);
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    await waitForLaunch(fallbackTurn);
    expect(valueAfter(fallbackTurn.calls[0].args, "--worker-model")).toBe("p/m2");
    const created = await createControlRequest({
      paths,
      batchId: prepared.id,
      record: {
        kind: "set-task",
        batchId: prepared.id,
        item: 1,
        task: "Continue with the replacement task.",
        source: { kind: "inline", name: null, at: new Date().toISOString() },
        createdAt: new Date().toISOString(),
      },
    });
    expect(created.created).toBe(true);
    const { summary } = await run;
    expect(replaced.calls).toHaveLength(1);
    expect(replaced.calls[0].args).toContain("--no-copy-local-files");
    expect(valueAfter(replaced.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(replaced.calls[0].args, "--continue-from")).toBe(
      valueAfter(fallbackTurn.calls[0].args, "--transcript"),
    );
    expect(summary.loops[0]).toMatchObject({ status: "succeeded" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: batch set-task on a kept work tree after a fallback reviewer turn launches the next
// attempt with the reviewer selection taken from the loop transcript.
test("batch set-task after a fallback reviewer turn keeps the transcript reviewer selection", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const refused = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "review refused" });
  const fallbackTurn = childDouble({ hold: true, exitCode: 0, workerOkTurn: true });
  const replaced = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) => {
    if (refused.calls.length === 0) return refused.spawn(options);
    if (fallbackTurn.calls.length === 0) return fallbackTurn.spawn(options);
    return replaced.spawn(options);
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    await waitForLaunch(fallbackTurn);
    expect(valueAfter(fallbackTurn.calls[0].args, "--reviewer")).toBe("claude");
    const created = await createControlRequest({
      paths,
      batchId: prepared.id,
      record: {
        kind: "set-task",
        batchId: prepared.id,
        item: 1,
        task: "Continue with the replacement task.",
        source: { kind: "inline", name: null, at: new Date().toISOString() },
        createdAt: new Date().toISOString(),
      },
    });
    expect(created.created).toBe(true);
    const { summary } = await run;
    expect(replaced.calls).toHaveLength(1);
    expect(valueAfter(replaced.calls[0].args, "--reviewer")).toBe("claude");
    expect(valueAfter(replaced.calls[0].args, "--reviewer-model")).toBe("claude-sonnet-5-5");
    expect(valueAfter(replaced.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies blocker 3 — a reviewer fallback then a worker fallback keeps both selected
// models on the next attempt even when each child ends before the previous finish saves the
// fallback state.
test("reviewer fallback then worker fallback keeps both selections", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "review refused" });
  const second = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const third = childDouble({ exitCode: 0, steps: 3 });
  const spawn = (options) => {
    if (first.calls.length === 0) return first.spawn(options);
    if (second.calls.length === 0) return second.spawn(options);
    return third.spawn(options);
  };
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(third.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--reviewer")).toBe("claude");
    expect(valueAfter(second.calls[0].args, "--reviewer-model")).toBe("claude-sonnet-5-5");
    expect(valueAfter(third.calls[0].args, "--reviewer")).toBe("claude");
    expect(valueAfter(third.calls[0].args, "--reviewer-model")).toBe("claude-sonnet-5-5");
    expect(valueAfter(third.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      fallbackUsed: true,
      fallbackWorkerUsed: true,
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies blocker 3 — a worker fallback then a reviewer fallback keeps both selected
// models on the next attempt in the reverse order.
test("worker fallback then reviewer fallback keeps both selections", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const second = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "review refused" });
  const third = childDouble({ exitCode: 0, steps: 3 });
  const spawn = (options) => {
    if (first.calls.length === 0) return first.spawn(options);
    if (second.calls.length === 0) return second.spawn(options);
    return third.spawn(options);
  };
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(third.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(third.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(third.calls[0].args, "--reviewer")).toBe("claude");
    expect(valueAfter(third.calls[0].args, "--reviewer-model")).toBe("claude-sonnet-5-5");
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      fallbackUsed: true,
      fallbackWorkerUsed: true,
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: after batch resume the next attempt keeps the reviewer selection from the
// interrupted checkpoint and the worker selection from its transcript.
test("batch resume keeps both fallback selections for the next attempt", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const fallbackReviewer = {
    kind: "claude",
    model: "claude-sonnet-5-5",
    effort: null,
  };
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    createdAt: new Date().toISOString(),
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: [1],
    items: [item],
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
      fallbackReviewer,
      fallbackWorkerModel: "p/m2",
    },
    refusedWorkerModels: ["p/m1"],
  };
  const workTreePath = join(prepared.workTreeRoot, "issue-1");
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "interrupted",
    reason: "interrupted",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: {
      path: workTreePath,
      canonicalPath: workTreePath,
      dev: "1",
      ino: "1",
      branch: `batch/${prepared.id}/1`,
    },
    attemptReviewer: fallbackReviewer,
    fallbackUsed: true,
    fallbackReviewer,
  };
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const child = childDouble({ exitCode: 0 });
  try {
    await createBatchStore(runsRoot, manifest, [loop]);
    await writeFile(
      loop.transcript,
      JSON.stringify({
        roles: {
          orchestrator: { kind: "codex", model: null, effort: null, sessionId: null },
          worker: { kind: "opencode", model: "p/m1", effort: null, sessionId: null },
          reviewer: { kind: "agy", model: null, effort: null, sessionId: null },
        },
        events: [
          { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
          {
            type: "result",
            role: "worker",
            stepsUsed: 1,
            result: { role: "worker", status: "error", refusedModel: "p/m1" },
          },
          { type: "action", action: { action: "abort", reason: "worker model refused" } },
          { type: "gate" },
        ],
        exitCode: 1,
      }),
    );
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(1);
    expect(valueAfter(child.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(valueAfter(child.calls[0].args, "--reviewer")).toBe("claude");
    expect(valueAfter(child.calls[0].args, "--reviewer-model")).toBe("claude-sonnet-5-5");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies the fast settle order from the CI failure — a fallback child that ends
// before its running checkpoint is written cannot free the slot for a queued item whose model was
// refused.
test("a fast fallback child keeps the slot and queued items skip the refused model", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    loops: 1,
    worker: "opencode",
    workerModel: "p/m1",
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const fallbackRefused = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m2",
    abort: "fallback refused",
  });
  const second = childDouble({ exitCode: 0 });
  const spawn = (options) => {
    if (options.cwd.endsWith("issue-1")) {
      return refused.calls.length === 0 ? refused.spawn(options) : fallbackRefused.spawn(options);
    }
    return second.spawn(options);
  };
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(second.calls).toHaveLength(0);
    expect(summary.loops.find((loop) => loop.issue === 2)).toMatchObject({
      status: "skipped",
      skipReason: "worker-model-unavailable",
    });
    expect(summary.loops.find((loop) => loop.issue === 2).reason).toContain("p/m2");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an exit 0 loop reports the runtime pull request in the summary and in batch status.
test("an exit 0 loop records the pull request its runtime declared", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ pr: 42 }).spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", pr: 42 });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({ status: "succeeded", pr: 42 });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: after a batch ends, the summary and batch status name both pull requests of two
// succeeded loops and a file beyond the truncated first page that they both change.
test("a batch reports a common file beyond the first 100 files", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const left = Array.from({ length: 205 }, (_, index) =>
    index === 150 ? "src/handler.mjs" : `left/f${index}.mjs`,
  );
  const right = Array.from({ length: 205 }, (_, index) =>
    index === 150 ? "src/handler.mjs" : `right/f${index}.mjs`,
  );
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({
        files: new Map([
          [11, left],
          [12, right],
        ]),
      }),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/handler.mjs"] }]);
    expect(summary.overlapIncomplete).toEqual([]);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/handler.mjs"] }]);
    expect(status.overlapIncomplete).toEqual([]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a batch whose succeeded loops hold only undeclared pull requests lists both numbers
// and their common file in the summary and in batch status, so a refused declaration never hides
// an overlap.
test("a batch reports an overlap of two undeclared pull requests", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ undeclared: 11 });
  const second = childDouble({ undeclared: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/handler.mjs", "left/only.mjs"]],
    [12, ["src/handler.mjs", "right/only.mjs"]],
  ]);
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/handler.mjs"] }]);
    expect(summary.overlapIncomplete).toEqual([]);
    expect(summary.loops.map((entry) => entry.prUndeclared)).toEqual([11, 12]);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/handler.mjs"] }]);
    expect(status.overlapIncomplete).toEqual([]);
    expect(status.loops.map((entry) => entry.prUndeclared)).toEqual([11, 12]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a batch whose pull requests share no file reports no group in the summary or in
// batch status, so an absent overlap never reads as one.
test("a batch with no common file reports no group", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({
        files: new Map([
          [11, ["README.md"]],
          [12, ["src/handler.mjs"]],
        ]),
      }),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(summary.overlapGroups).toEqual([]);
    expect(summary.overlapIncomplete).toEqual([]);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.overlapGroups).toEqual([]);
    expect(status.overlapIncomplete).toEqual([]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a failed file-list read logs a warning, names the pull request incomplete, and
// leaves the batch completed, so an unreadable pull request never fails the work of other loops.
test("a failed file-list read logs a warning and does not fail the batch", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({
        files: new Map([
          [11, ["src/handler.mjs"]],
          [12, ["src/handler.mjs"]],
        ]),
        unreadableFiles: new Set([12]),
        closingReferences: new Map([
          [11, [1]],
          [12, [2]],
        ]),
      }),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(summary.status).toBe("completed");
    expect(summary.overlapGroups).toEqual([]);
    expect(summary.overlapIncomplete).toEqual([12]);
    const lines = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("warn") && line.includes("12"))).toBe(true);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.completion).toEqual({ status: "completed", complete: true });
    expect(status.overlapIncomplete).toEqual([12]);
  } finally {
    errorSpy.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: a file list shorter than the changed-file count is reported incomplete, so a
// truncated list never reads as no overlap.
test("a file list shorter than the changed-file count is reported incomplete", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({
        files: new Map([
          [11, ["src/handler.mjs"]],
          [12, ["src/handler.mjs"]],
        ]),
        mismatchedFiles: new Set([12]),
      }),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(summary.overlapGroups).toEqual([]);
    expect(summary.overlapIncomplete).toEqual([12]);
    const lines = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("warn") && line.includes("incomplete"))).toBe(true);
  } finally {
    errorSpy.mockRestore();
    await cleanupRepo();
  }
});

// Usefulness: a stop during the overlap read keeps the interrupted batch and exit 130, and the
// resume then reports the overlap, so a stop never records a completed batch without its report.
test("a stop during the overlap read keeps the interrupt result and the resume reports it", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/handler.mjs"]],
    [12, ["src/handler.mjs"]],
  ]);
  const inner = fakeGh({ files });
  const reached = deferred();
  const gate = deferred();
  const blockedGh = async (args, cwd) => {
    if (args[0] === "api" && typeof args[1] === "string" && args[1].includes("/pulls/11/files")) {
      reached.resolve();
      await gate.promise;
    }
    return inner(args, cwd);
  };
  const controller = new AbortController();
  const notifications = [];
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: blockedGh,
      deps: {
        ...fakeGitDeps,
        notifier: async (event) => {
          notifications.push(event.kind);
        },
        spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await reached.promise;
    controller.abort();
    gate.resolve();
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(notifications).not.toContain("batch-completed");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("interrupted");
    expect(manifest.overlapGroups).toBeUndefined();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([
      { pulls: [11, 12], paths: ["src/handler.mjs"] },
    ]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a cancel of the original command after another resume completed the batch leaves the
// completed manifest and its stored failed-read report in place, and still exits 130.
test("a cancel never moves a batch another process completed", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/handler.mjs"]],
    [12, ["src/handler.mjs"]],
  ]);
  const inner = fakeGh({ files });
  const reached = deferred();
  const gate = deferred();
  const blockedGh = async (args, cwd) => {
    if (args[0] === "api" && typeof args[1] === "string" && args[1].includes("/pulls/11/files")) {
      reached.resolve();
      await gate.promise;
    }
    return inner(args, cwd);
  };
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: blockedGh,
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await reached.promise;
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      status: "completed",
      overlapGroups: [],
      overlapIncomplete: [11, 12],
    }));
    controller.abort();
    gate.resolve();
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(130);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("completed");
    expect(manifest.overlapGroups).toEqual([]);
    expect(manifest.overlapIncomplete).toEqual([11, 12]);
    expect(summary.status).toBe("completed");
    expect(summary.overlapGroups).toEqual([]);
    expect(summary.overlapIncomplete).toEqual([11, 12]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resume keeps a stored failed-read report, so a later successful read never replaces
// a report that another process already saved.
test("a resume keeps a stored failed-read report", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/handler.mjs"]],
    [12, ["src/handler.mjs"]],
  ]);
  const inner = fakeGh({ files });
  const reached = deferred();
  const gate = deferred();
  const blockedGh = async (args, cwd) => {
    if (args[0] === "api" && typeof args[1] === "string" && args[1].includes("/pulls/11/files")) {
      reached.resolve();
      await gate.promise;
    }
    return inner(args, cwd);
  };
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: blockedGh,
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await reached.promise;
    controller.abort();
    gate.resolve();
    await run;
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      overlapGroups: [],
      overlapIncomplete: [11, 12],
    }));
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([]);
    expect(resumed.summary.overlapIncomplete).toEqual([11, 12]);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.overlapGroups).toEqual([]);
    expect(manifest.overlapIncomplete).toEqual([11, 12]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a failed loop reports the runtime pull request in the summary and in batch status.
test("a failed loop records the pull request its runtime declared", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ exitCode: 1, pr: 42 }).spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "exit-1", pr: 42 });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({ status: "failed", reason: "exit-1", pr: 42 });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an exit 0 loop with no declaration keeps pr null in the summary and in batch status.
test("an exit 0 loop without a declaration records no pull request", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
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
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", pr: null });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({ status: "succeeded", pr: null });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a malformed declared pull request stops a failed loop needs-owner, not failed.
test("a failed loop with an unreadable declaration stops needs-owner", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ exitCode: 1, pr: "unreadable" }).spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({ status: "needs-owner", pr: null });
    expect(summary.loops[0].reason).toContain("unreadable pull request");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a cancel exit records the runtime pull request in the summary and in batch status.
test("an interrupted loop records the pull request its runtime declared", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ pr: 42, hold: true });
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
    const { summary } = await run;
    expect(summary.loops[0]).toMatchObject({ status: "interrupted", pr: 42 });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({ status: "interrupted", pr: 42 });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a two-link continuation chain ends once and reports its single declared pull request.
test("a two-link continuation chain reports the declared pull request once", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ steps: 1, hold: true });
  const second = childDouble({ steps: 1, hold: true });
  const third = childDouble({ steps: 1, pr: 42 });
  try {
    const firstController = new AbortController();
    const firstRun = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
        signal: firstController.signal,
      },
    });
    await waitForLaunch(first);
    firstController.abort();
    await firstRun;

    const secondController = new AbortController();
    const secondRun = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: second.spawn,
        installSignal: false,
        signal: secondController.signal,
      },
    });
    await waitForLaunch(second);
    expect(second.calls[0].args).toContain("--continue-from");
    secondController.abort();
    await secondRun;

    const final = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: third.spawn,
        installSignal: false,
      },
    });
    expect(third.calls).toHaveLength(1);
    expect(third.calls[0].args).toContain("--continue-from");
    const data = JSON.parse(await readFile(third.calls[0].transcript, "utf8"));
    expect(data.events.filter((event) => event.type === "continued")).toHaveLength(2);
    expect(data.events.filter((event) => event.type === "pr-declared")).toHaveLength(1);
    expect(final.summary.loops[0]).toMatchObject({ status: "succeeded", pr: 42 });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({ status: "succeeded", pr: 42 });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an exit 0 loop reports the runtime's undeclared pull request beside its finish report.
test("an exit 0 loop records the pull request its runtime left undeclared", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({
          undeclared: 42,
          summary: {
            changed: "a",
            verified: "b",
            deferred: "c",
            notDone: "d",
            open: "CI is pending at finish",
          },
        }).spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      pr: null,
      prUndeclared: 42,
    });
    expect(summary.loops[0].report.summary.open).toBe("CI is pending at finish");
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({
      status: "succeeded",
      pr: null,
      prUndeclared: 42,
    });
    expect(status.loops[0].report.summary.open).toBe("CI is pending at finish");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a declared pull request wins over one that an earlier turn left undeclared.
test("a declared pull request wins over an undeclared one", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ undeclared: 41, pr: 42 }).spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", pr: 42, prUndeclared: null });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a malformed undeclared record fails closed and records no pull request.
test("a malformed undeclared pull request records no number", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ undeclared: "42" }).spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", pr: null, prUndeclared: null });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a continued transcript reads only the undeclared pull request of its last attempt.
test("a continued transcript records its last attempt's undeclared pull request", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ steps: 1, undeclared: 41, hold: true });
  const second = childDouble({ steps: 1, undeclared: 42 });
  try {
    const firstController = new AbortController();
    const firstRun = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
        signal: firstController.signal,
      },
    });
    await waitForLaunch(first);
    firstController.abort();
    await firstRun;

    const final = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: second.spawn,
        installSignal: false,
      },
    });
    expect(final.summary.loops[0]).toMatchObject({
      status: "succeeded",
      pr: null,
      prUndeclared: 42,
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a review-only loop records no undeclared pull request, so its finish report stands alone.
test("a review-only loop records no undeclared pull request", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    items: [{ kind: "issue", number: 1, key: 1, mode: "review-only", task: null }],
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble({ undeclared: 42 }).spawn,
        installSignal: false,
      },
    });
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      pr: null,
      prUndeclared: null,
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a pull request item keeps its frozen number and gains no undeclared number.
test("a pull request item loop entry keeps its frozen number", () => {
  const entry = loopEntry({
    issue: "pr-5",
    kind: "pr",
    mode: "review-first",
    number: 5,
    status: "succeeded",
    pr: 5,
    prUndeclared: null,
  });
  expect(entry).toMatchObject({ pr: 5, prUndeclared: null });
});

// Usefulness: a resumed succeeded loop with an undeclared pull request adds no checkpoint write.
test("a no-op resume of an undeclared loop writes nothing", async () => {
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
        spawn: childDouble({ undeclared: 42 }).spawn,
        installSignal: false,
      },
    });
    const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
    const before = await stat(checkpoint, { bigint: true });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    expect(resumed.exitCode).toBe(0);
    expect(resumed.summary.loops[0]).toMatchObject({ prUndeclared: 42 });
    expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an exit 4 loop names its undeclared pull request and the next action in status.
test("batch status names the undeclared pull request of an exit 4 loop", async () => {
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
        spawn: childDouble({ exitCode: 4, undeclared: 42 }).spawn,
        installSignal: false,
      },
    });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "pr-head-unresolved",
      pr: null,
      prUndeclared: 42,
    });
    expect(status.loops[0].nextAction).toContain("pull request 42");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: batch status carries the decision options, the recommendation, and completion.
test("batch status shows decision details and completion", async () => {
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
      reason: "the owner must resolve the state",
      pid: null,
      startTime: null,
    }));
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.completion).toEqual({ status: "waiting", complete: false });
    expect(status.loops[0].decision.options).toEqual(["resume", "abandon"]);
    expect(status.loops[0].decision.recommended).toBe("resume");
    expect(status.loops[0].decision.state).toBe("pending");
  } finally {
    await cleanupRepo();
  }
});

// One Git-backed preparation serves every default-root case. Each case takes the shared
// repository, base, and settings, and derives only its own batch id and default root.
let sharedDefault;
async function defaultRootCase(overrides = {}) {
  if (!sharedDefault) {
    const repo = await batchRepo();
    sharedDefault = await preparedFor(repo, [1], { workTreeRoot: undefined });
  }
  const id = newBatchId();
  const prepared = {
    ...sharedDefault,
    id,
    issues: [1],
    workTreeRoot: join(dirname(sharedDefault.repo), `${basename(sharedDefault.repo)}-batch-${id}`),
    ...overrides,
  };
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-root-runs-"));
  roots.push(runsRoot);
  return { prepared, runsRoot };
}

const linkType = process.platform === "win32" ? "junction" : "dir";

// Usefulness: a completed batch leaves no empty default root beside the repository (issue #2022).
test("a completed batch removes the empty default work-tree root", async () => {
  const { prepared, runsRoot } = await defaultRootCase();
  await mkdir(prepared.workTreeRoot, { recursive: true });
  try {
    const { exitCode, summary } = await runBatch({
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
    expect(exitCode).toBe(0);
    expect(summary.status).toBe("completed");
    await expect(stat(prepared.workTreeRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the same root removal runs when the batch reaches failed, not only completed.
test("a failed batch removes the empty default work-tree root", async () => {
  const { prepared, runsRoot } = await defaultRootCase();
  await mkdir(prepared.workTreeRoot, { recursive: true });
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        createWorkTree: async () => {
          throw new Error("the base branch is gone");
        },
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    expect(exitCode).toBe(1);
    expect(summary.status).toBe("failed");
    await expect(stat(prepared.workTreeRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the removal is a no-op while a kept loop work tree holds the default root.
test("a kept loop work tree keeps the default work-tree root", async () => {
  const { prepared, runsRoot } = await defaultRootCase();
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        createWorkTree: async ({ workTree, branch }) => {
          await mkdir(workTree, { recursive: true });
          await writeFile(join(workTree, "kept.txt"), "kept\n");
          return { path: workTree, canonicalPath: workTree, dev: "1", ino: "1", branch };
        },
        cleanupLoop: async () => ({ removed: false, reason: "the work tree is not clean" }),
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    expect(summary.status).toBe("completed");
    expect((await stat(join(prepared.workTreeRoot, "issue-1", "kept.txt"))).isFile()).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a root the user passed is never removed, empty or holding an entry.
test("a root passed with --work-tree-root stays empty or holding an entry", async () => {
  const userEmpty = await mkdtemp(join(tmpdir(), "batch-user-root-"));
  const userHolds = await mkdtemp(join(tmpdir(), "batch-user-root-"));
  roots.push(userEmpty, userHolds);
  await writeFile(join(userHolds, "owner-file.txt"), "kept\n");
  const empty = await defaultRootCase({ workTreeRoot: userEmpty });
  const holds = await defaultRootCase({ workTreeRoot: userHolds });
  try {
    const statuses = [];
    for (const { prepared, runsRoot } of [empty, holds]) {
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
      statuses.push(summary.status);
    }
    expect(statuses).toEqual(["completed", "completed"]);
    expect((await stat(userEmpty)).isDirectory()).toBe(true);
    expect((await stat(join(userHolds, "owner-file.txt"))).isFile()).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resume of a batch that was already completed changes no file system state
// (issue #2022 review). The removal belongs to the transition into completed or failed.
test("a no-op resume keeps an empty default work-tree root", async () => {
  const { prepared, runsRoot } = await defaultRootCase();
  await mkdir(prepared.workTreeRoot, { recursive: true });
  try {
    const deps = {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: childDouble().spawn,
      installSignal: false,
    };
    const first = await runBatch({ prepared, runsRoot, gh: fakeGh(), deps });
    expect(first.summary.status).toBe("completed");
    await mkdir(prepared.workTreeRoot, { recursive: true });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps,
    });
    expect(resumed.summary.status).toBe("completed");
    expect((await stat(prepared.workTreeRoot)).isDirectory()).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a link at the derived default path is not proof that the batch used the default
// root (issue #2022 review). A user root that it links to is never deleted.
test("a link from the default path to a --work-tree-root directory keeps that directory", async () => {
  const userRoot = await mkdtemp(join(tmpdir(), "batch-user-root-"));
  roots.push(userRoot);
  const { prepared, runsRoot } = await defaultRootCase({ workTreeRoot: userRoot });
  const derived = join(dirname(prepared.repo), `${basename(prepared.repo)}-batch-${prepared.id}`);
  await symlink(userRoot, derived, linkType);
  roots.push(derived);
  try {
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
    expect((await stat(userRoot)).isDirectory()).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the lstat guard applies to the derived default path itself, so a link there is
// never removed and its target is never followed (issue #2022 review).
test("a link at the derived default root is never removed or followed", async () => {
  const { prepared, runsRoot } = await defaultRootCase();
  const target = await mkdtemp(join(tmpdir(), "batch-link-target-"));
  roots.push(target);
  await symlink(target, prepared.workTreeRoot, linkType);
  roots.push(prepared.workTreeRoot);
  try {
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
    expect((await lstat(prepared.workTreeRoot)).isSymbolicLink()).toBe(true);
    expect((await stat(target)).isDirectory()).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

const summaryOf = (notDone) => ({
  changed: "a",
  verified: "b",
  deferred: "none",
  notDone,
  open: "none",
});

// Runs issues 1 and 2, one child double each, and returns the summary and the status read.
async function runTwo(options, gh = fakeGh()) {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const children = options.map((option) => childDouble(option));
  const spawn = (call) => {
    const next = children.find((child) => child.calls.length === 0) ?? children[0];
    return next.spawn(call);
  };
  try {
    const run = await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    return { summary: run.summary, status: await readBatchStatus({ runsRoot, id: prepared.id }) };
  } finally {
    await cleanupRepo();
  }
}

// Usefulness: issue #2049 — a succeeded loop whose own finish summary reports the item not done is
// named partial in the summary and in batch status, and the batch does not read as fully
// delivered. Not redundant: no other test covers the partial marker of a loop entry.
test("a succeeded loop whose finish summary reports the item not done is marked partial", async () => {
  const notDone = "the issue is not fixed and the pull request does not close it";
  const { summary, status } = await runTwo(
    [
      { pr: 11, summary: summaryOf(notDone) },
      { pr: 12, summary: summaryOf("none") },
    ],
    fakeGh({
      closingReferences: new Map([
        [11, [1]],
        [12, [2]],
      ]),
    }),
  );

  expect(summary.status).toBe("completed");
  expect(summary.loops[0]).toMatchObject({
    status: "succeeded",
    partial: true,
    partialReasons: ["not-done"],
  });
  expect(summary.loops[1].partial).toBeUndefined();
  expect(status.loops[0]).toMatchObject({
    status: "succeeded",
    partial: true,
    partialReasons: ["not-done"],
  });
  expect(status.loops[1].partial).toBeUndefined();
  expect(status.completion).toEqual({ status: "completed", complete: false });
});

// Usefulness: issue #2049 — a batch whose loops all report notDone none shows no marker and keeps
// its completion flag. Not redundant: it guards against marking every succeeded loop.
test("a batch whose loops all report notDone none shows no partial marker", async () => {
  const { summary, status } = await runTwo(
    [
      { pr: 11, summary: summaryOf("none") },
      { pr: 12, summary: summaryOf("none") },
    ],
    fakeGh({
      closingReferences: new Map([
        [11, [1]],
        [12, [2]],
      ]),
    }),
  );

  expect(summary.loops.map((loop) => loop.partial)).toEqual([undefined, undefined]);
  expect(status.loops.map((loop) => loop.partial)).toEqual([undefined, undefined]);
  expect(status.completion).toEqual({ status: "completed", complete: true });
});

// Usefulness: issue #2049 — a succeeded issue loop whose pull request closes another issue is
// named partial, apart from the loop whose pull request closes its own issue. Not redundant: it
// covers the closing-reference read that the report alone cannot give.
test("a succeeded loop whose pull request does not close its issue is marked partial", async () => {
  const { summary, status } = await runTwo(
    [
      { pr: 11, summary: summaryOf("none") },
      { pr: 12, summary: summaryOf("none") },
    ],
    fakeGh({
      closingReferences: new Map([
        [11, [99]],
        [12, [2]],
      ]),
    }),
  );

  expect(summary.status).toBe("completed");
  expect(summary.loops[0]).toMatchObject({
    status: "succeeded",
    partial: true,
    partialReasons: ["pull-request-does-not-close-issue"],
  });
  expect(summary.loops[1].partial).toBeUndefined();
  expect(status.loops[0].partial).toBe(true);
  expect(status.completion).toEqual({ status: "completed", complete: false });
});

// Usefulness: issue #2049 review — an issue loop that succeeds with no pull request holds no
// delivery evidence, so it is marked partial. Not redundant: the earlier cases all hold a
// pull request.
test("a succeeded issue loop with no pull request is marked partial", async () => {
  const { summary, status } = await runTwo(
    [{ summary: summaryOf("none") }, { pr: 12, summary: summaryOf("none") }],
    fakeGh({ closingReferences: new Map([[12, [2]]]) }),
  );

  expect(summary.loops[0]).toMatchObject({
    status: "succeeded",
    partial: true,
    partialReasons: ["no-pull-request"],
  });
  expect(summary.loops[1].partial).toBeUndefined();
  expect(status.completion).toEqual({ status: "completed", complete: false });
});

// Usefulness: issue #2049 review — an unreadable closing-reference read never reads as fully
// delivered, and it logs the warning that the ADR promises. Not redundant: the earlier partial
// cases all hold readable evidence.
test("an unreadable closing-reference read marks the loop partial and warns", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { summary, status } = await runTwo(
      [
        { pr: 11, summary: summaryOf("none") },
        { pr: 12, summary: summaryOf("none") },
      ],
      fakeGh({ unreadableClosures: new Set([11]), closingReferences: new Map([[12, [2]]]) }),
    );

    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      partial: true,
      partialReasons: ["closing-reference-unread"],
    });
    expect(summary.loops[1].partial).toBeUndefined();
    expect(status.completion).toEqual({ status: "completed", complete: false });
    const lines = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(
      lines.some(
        (line) =>
          line.includes("warn") &&
          line.includes("closing-reference read") &&
          line.includes("pull request 11"),
      ),
    ).toBe(true);
  } finally {
    errorSpy.mockRestore();
  }
});

// Usefulness: issue #2049 review — a reply with no closing reference list is unreadable, so it
// warns and never reads as delivered. Not redundant: it covers the malformed reply apart from the
// failed call.
test("a reply without a closing reference list marks the loop partial and warns", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { summary } = await runTwo(
      [
        { pr: 11, summary: summaryOf("none") },
        { pr: 12, summary: summaryOf("none") },
      ],
      fakeGh({ malformedClosures: new Set([11]), closingReferences: new Map([[12, [2]]]) }),
    );

    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      partial: true,
      partialReasons: ["closing-reference-unread"],
    });
    const lines = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(
      lines.some(
        (line) =>
          line.includes("warn") &&
          line.includes("closing-reference read") &&
          line.includes("no closing reference list"),
      ),
    ).toBe(true);
  } finally {
    errorSpy.mockRestore();
  }
});

// Usefulness: issue #2049 review — a commit message that closes the issue is the same delivery
// evidence that the eligibility check reads, so the loop is not marked partial. Not redundant: it
// covers evidence outside the closing reference list.
test("a commit message that closes the issue counts as delivery evidence", async () => {
  const { summary, status } = await runTwo(
    [
      { pr: 11, summary: summaryOf("none") },
      { pr: 12, summary: summaryOf("none") },
    ],
    fakeGh({
      closingReferences: new Map([
        [11, []],
        [12, []],
      ]),
      closureCommits: new Map([
        [11, ["Fix the parser\n\nFixes #1"]],
        [12, ["Refs #2"]],
      ]),
    }),
  );

  expect(summary.loops[0].partial).toBeUndefined();
  expect(summary.loops[1]).toMatchObject({
    status: "succeeded",
    partial: true,
    partialReasons: ["pull-request-does-not-close-issue"],
  });
  expect(status.completion).toEqual({ status: "completed", complete: false });
});

// Usefulness: issue #2049 review — a body keyword counts on a pull request whose base is not the
// default branch, as it does for the eligibility check. Not redundant: it covers the body evidence
// apart from the commit evidence.
test("a body keyword on a non-default base counts as delivery evidence", async () => {
  const { summary } = await runTwo(
    [
      { pr: 11, summary: summaryOf("none") },
      { pr: 12, summary: summaryOf("none") },
    ],
    fakeGh({
      closingReferences: new Map([
        [11, []],
        [12, []],
      ]),
      closureBody: new Map([
        [11, "This fixes #1."],
        [12, "This touches #2."],
      ]),
      closureBase: new Map([
        [11, "release"],
        [12, "release"],
      ]),
    }),
  );

  expect(summary.loops[0].partial).toBeUndefined();
  expect(summary.loops[1]).toMatchObject({
    status: "succeeded",
    partial: true,
    partialReasons: ["pull-request-does-not-close-issue"],
  });
});

// Usefulness: issue #2049 review — a legacy issue checkpoint without a kind still gets the closing
// read, as the rest of the batch code treats a missing kind as an issue item. Not redundant: it
// covers the legacy checkpoint shape.
test("a legacy issue checkpoint without a kind still reads the closing reference", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ steps: 1, hold: true });
  const second = childDouble({ steps: 1, pr: 11, summary: summaryOf("none") });
  const closingCalls = [];
  try {
    const controller = new AbortController();
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await waitForLaunch(first);
    controller.abort();
    await run;
    await updateLoop(runsRoot, prepared.id, 1, (loop) => {
      const next = { ...loop };
      delete next.kind;
      return next;
    });

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ closingReferences: new Map([[11, [1]]]), closingCalls }),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: second.spawn, installSignal: false },
    });

    expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded", pr: 11 });
    expect(resumed.summary.loops[0].partial).toBeUndefined();
    expect(closingCalls).toContain(11);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2049 review — a closing reference that names another repository is no
// delivery evidence for the local issue. Not redundant: the local and cross-repository references
// differ only by their repository identity.
test("a cross-repository closing reference does not mark the loop delivered", async () => {
  const { summary, status } = await runTwo(
    [
      { pr: 11, summary: summaryOf("none") },
      { pr: 12, summary: summaryOf("none") },
    ],
    fakeGh({
      closingReferences: new Map([
        [11, [{ number: 1, repository: { nameWithOwner: "other/repo" } }]],
        [12, [2]],
      ]),
    }),
  );

  expect(summary.loops[0]).toMatchObject({
    status: "succeeded",
    partial: true,
    partialReasons: ["pull-request-does-not-close-issue"],
  });
  expect(summary.loops[1].partial).toBeUndefined();
  expect(status.completion).toEqual({ status: "completed", complete: false });
});

// Usefulness: issue #2049 review — a closing reference whose repository identity is missing is
// unverified delivery, so the loop is partial and the read warns. Not redundant: it covers the
// unreadable identity apart from a failed call.
test("a closing reference with no readable repository marks the loop partial and warns", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { summary } = await runTwo(
      [
        { pr: 11, summary: summaryOf("none") },
        { pr: 12, summary: summaryOf("none") },
      ],
      fakeGh({
        closingReferences: new Map([
          [11, [{ number: 1 }]],
          [12, [2]],
        ]),
      }),
    );

    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      partial: true,
      partialReasons: ["closing-reference-unread"],
    });
    expect(summary.loops[1].partial).toBeUndefined();
    const lines = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(
      lines.some(
        (line) =>
          line.includes("warn") &&
          line.includes("closing-reference read") &&
          line.includes("repository"),
      ),
    ).toBe(true);
  } finally {
    errorSpy.mockRestore();
  }
});

// Usefulness: issue #2049 review — a same-repository reference with a managed-user style owner and
// another case marks the loop delivered. Not redundant: it covers an owner name that a character
// rule would reject.
test("a same-repository reference with a managed-user owner marks the loop delivered", async () => {
  const { summary } = await runTwo(
    [
      { pr: 11, summary: summaryOf("none") },
      { pr: 12, summary: summaryOf("none") },
    ],
    fakeGh({
      repositoryIdentity: { nameWithOwner: "mona-cat_octo/current", defaultBranch: "main" },
      closingReferences: new Map([
        [11, [{ number: 1, repository: { nameWithOwner: "MONA-CAT_OCTO/CURRENT" } }]],
        [12, [{ number: 2, repository: { nameWithOwner: "mona-cat_octo/current" } }]],
      ]),
    }),
  );

  expect(summary.loops.map((loop) => loop.partial)).toEqual([undefined, undefined]);
});

// Usefulness: issue #2049 review — a malformed reference identity is not closing evidence, and it
// is not unreadable either: the loop is partial for a non-closing pull request with no warning.
test("a malformed reference repository is not closing evidence", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { summary } = await runTwo(
      [
        { pr: 11, summary: summaryOf("none") },
        { pr: 12, summary: summaryOf("none") },
      ],
      fakeGh({
        closingReferences: new Map([
          [11, [{ number: 1, repository: { nameWithOwner: "example/current " } }]],
          [12, [2]],
        ]),
      }),
    );

    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      partial: true,
      partialReasons: ["pull-request-does-not-close-issue"],
    });
    expect(summary.loops[1].partial).toBeUndefined();
    const lines = errorSpy.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("closing-reference read"))).toBe(false);
  } finally {
    errorSpy.mockRestore();
  }
});

// Usefulness: an opted-in batch stores the per-group trial result and batch status shows it.
// Issue #2812: the completed manifest keeps `notPassed` of the second group. The print-form
// tests start from a stored manifest, so they skip that write.
test("a batch with trial merge on stores the group result in the summary and status", async () => {
  const prepared = await waitPrepared([1, 2, 3, 4], { trialMerge: true, testCmd: "pnpm test" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  // The work tree name binds each issue to its pull request, in any spawn order.
  const children = new Map(
    [1, 2, 3, 4].map((issue) => [`issue-${issue}`, childDouble({ pr: issue + 10 })]),
  );
  const spawn = (options) => children.get(basename(options.cwd)).spawn(options);
  const files = new Map([
    [11, ["src/handler.mjs"]],
    [12, ["src/handler.mjs"]],
    [13, ["src/other.mjs"]],
    [14, ["src/other.mjs"]],
  ]);
  const trial = [
    {
      pulls: [11, 12],
      paths: ["src/handler.mjs"],
      trialMerge: {
        merges: [
          { pr: 11, head: "head-11", conflicts: [] },
          { pr: 12, head: "head-12", conflicts: [] },
        ],
        tests: "passed",
      },
    },
    {
      pulls: [13, 14],
      paths: ["src/other.mjs"],
      trialMerge: {
        merges: [
          { pr: 13, head: "head-13", conflicts: [] },
          { pr: 14, head: "head-14", conflicts: [] },
        ],
        tests: "failed",
        notPassed: { command: "test", status: "fail", exitCode: 3, tail: "one check failed\n" },
      },
    },
  ];
  const calls = [];
  // The real trial merge step runs. These two runners answer in process. Only the second group
  // has a test command that does not pass.
  let fetched;
  const gitRunner = async (_file, args) => {
    if (args[0] === "fetch") fetched = args.at(-1).split("/")[2];
    const listed = args[0] === "worktree" && args[1] === "list";
    return {
      exitCode: 0,
      stdout: listed ? `worktree ${prepared.repo}\n` : `head-${fetched}`,
      stderr: "",
    };
  };
  const runTestCmd = async ({ onStart }) => {
    onStart();
    return fetched === "14"
      ? { status: "fail", exitCode: 3, tail: "one check failed\n" }
      : { status: "pass", exitCode: 0, tail: "" };
  };
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        gitRunner,
        runTestCmd,
        trialMergeGroupsOf: async (options) => {
          calls.push(options);
          return trialMergeGroupsOf(options);
        },
      },
    });
    const stored = JSON.parse(await readFile(batchPaths(runsRoot).manifest(prepared.id), "utf8"));
    expect(stored.status).toBe("completed");
    expect(stored.trialMergeGroups[1].trialMerge.notPassed).toStrictEqual({
      command: "test",
      status: "fail",
      exitCode: 3,
      tail: "one check failed\n",
    });
    expect(summary.trialMergeGroups).toEqual(trial);
    expect(calls).toHaveLength(1);
    expect(calls[0].groups).toEqual([
      { pulls: [11, 12], paths: ["src/handler.mjs"] },
      { pulls: [13, 14], paths: ["src/other.mjs"] },
    ]);
    expect(calls[0].testCmd).toBe("pnpm test");
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.trialMergeGroups).toEqual(trial);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2158 requires one all-pull-request group even when no path is shared.
test("trial merge all merges every pull request in one group without a shared path", async () => {
  const prepared = await waitPrepared([1, 2], { trialMergeAll: true, testCmd: "pnpm test" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/one.mjs"]],
    [12, ["src/two.mjs"]],
  ]);
  const calls = [];
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        trialMergeGroupsOf: async (options) => {
          calls.push(options);
          return options.groups.map((group) => ({
            ...group,
            trialMerge: { merges: [], tests: "passed" },
          }));
        },
      },
    });
    expect(summary.overlapGroups).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0].groups).toEqual([{ pulls: [11, 12], paths: [], allPulls: true }]);
    expect(summary.trialMergeGroups).toEqual([
      {
        pulls: [11, 12],
        paths: [],
        allPulls: true,
        trialMerge: { merges: [], tests: "passed" },
      },
    ]);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.trialMergeGroups).toEqual(summary.trialMergeGroups);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2158 requires the all group to replace the overlap trial, and the overlap
// report still to appear.
test("trial merge all replaces the overlap groups and still reports them", async () => {
  const prepared = await waitPrepared([1, 2], { trialMergeAll: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const calls = [];
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        trialMergeGroupsOf: async (options) => {
          calls.push(options);
          return options.groups;
        },
      },
    });
    expect(summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].groups).toEqual([{ pulls: [11, 12], paths: [], allPulls: true }]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2158 keeps plain --trial-merge to the overlap group only.
test("plain trial merge with an overlap group merges only that group", async () => {
  const prepared = await waitPrepared([1, 2, 3], { trialMerge: true, testCmd: "pnpm test" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const children = [childDouble({ pr: 11 }), childDouble({ pr: 12 }), childDouble({ pr: 13 })];
  let next = 0;
  const spawn = (options) => children[next++].spawn(options);
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
    [13, ["src/other.mjs"]],
  ]);
  const calls = [];
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        trialMergeGroupsOf: async (options) => {
          calls.push(options);
          return options.groups;
        },
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].groups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2300 keeps a failed loop's open pull request in the overlap report and names
// the skipped trial group, so a batch with one succeeded and one failed head never reads as no
// overlap and never merges the failed head.
test("a failed loop's open pull request groups with a succeeded loop and skips its trial", async () => {
  const prepared = await waitPrepared([1, 2], { trialMerge: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ exitCode: 1, pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        trialMergeGroupsOf: async () => {
          throw new Error("the trial merge must not run with one succeeded head");
        },
      },
    });
    expect(summary.status).toBe("failed");
    expect(summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(summary.trialMergeSkippedGroups).toEqual([
      { pulls: [11, 12], reason: "fewer than two succeeded loop pull requests" },
    ]);
    expect(summary.trialMergeNotRun).toBe(
      "no overlap group holds two succeeded loop pull requests",
    );
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.trialMergeSkippedGroups).toEqual(summary.trialMergeSkippedGroups);
    expect(status.trialMergeNotRun).toBe(summary.trialMergeNotRun);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2158 makes an empty overlap report say that no trial merge ran and why.
test("plain trial merge without an overlap group states that no trial merge ran", async () => {
  const prepared = await waitPrepared([1, 2], { trialMerge: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/one.mjs"]],
    [12, ["src/two.mjs"]],
  ]);
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        trialMergeGroupsOf: async () => {
          throw new Error("the trial merge must not run without a group");
        },
      },
    });
    expect(summary.overlapGroups).toEqual([]);
    expect(summary.trialMergeGroups).toBeUndefined();
    expect(summary.trialMergeNotRun).toBe("no overlap group");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.trialMergeNotRun).toBeUndefined();
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.trialMergeNotRun).toBe("no overlap group");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2158 makes the all-pull-request mode say that it did not run under two heads.
test("trial merge all with fewer than two pull requests states that it did not run", async () => {
  const prepared = await waitPrepared([1], { trialMergeAll: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ pr: 11 });
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files: new Map([[11, ["src/one.mjs"]]]) }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        trialMergeGroupsOf: async () => {
          throw new Error("the trial merge must not run with one pull request");
        },
      },
    });
    expect(summary.trialMergeGroups).toBeUndefined();
    expect(summary.trialMergeNotRun).toBe("fewer than two succeeded loops hold a pull request");
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.trialMergeNotRun).toBe("fewer than two succeeded loops hold a pull request");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2158 requires the stored all-pull-request setting to survive a resume.
test("a stored trial merge all setting survives the resume", async () => {
  const prepared = await waitPrepared([1, 2], { trialMergeAll: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/one.mjs"]],
    [12, ["src/two.mjs"]],
  ]);
  const reached = deferred();
  const gate = deferred();
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
        trialMergeGroupsOf: async () => {
          reached.resolve();
          await gate.promise;
          return [];
        },
      },
    });
    await reached.promise;
    controller.abort();
    gate.resolve();
    await run;
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("interrupted");
    expect(manifest.settings.trialMergeAll).toBe(true);
    const resumed = await runBatch({
      prepared: { ...prepared, trialMergeAll: false, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        trialMergeGroupsOf: async (options) =>
          options.groups.map((group) => ({
            ...group,
            trialMerge: { merges: [], tests: "skipped" },
          })),
      },
    });
    expect(resumed.summary.trialMergeGroups).toEqual([
      {
        pulls: [11, 12],
        paths: [],
        allPulls: true,
        trialMerge: { merges: [], tests: "skipped" },
      },
    ]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2158 requires the no-trial-merge statement on the preflight-skip path too,
// for both flags, and that path writes no batch state for batch status to read.
test("a preflight skip of every item states that no trial merge ran for both flags", async () => {
  const cases = [
    [{ trialMerge: true }, "no overlap group"],
    [{ trialMergeAll: true }, "fewer than two succeeded loops hold a pull request"],
  ];
  const item = {
    kind: "pr",
    number: 7,
    key: "pr-7",
    mode: "review-only",
    task: null,
  };
  for (const [settings, reason] of cases) {
    const prepared = await waitPrepared([], {
      ...settings,
      items: [item],
      loops: 1,
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    try {
      const { exitCode, summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh({ closed: new Set([1]) }),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          spawn: childDouble().spawn,
          installSignal: false,
          trialMergeGroupsOf: async () => {
            throw new Error("the trial merge must not run");
          },
        },
      });
      expect(exitCode).toBe(0);
      expect(summary.status).toBe("completed");
      expect(summary.loops[0].status).toBe("skipped");
      expect(summary.trialMergeGroups).toBeUndefined();
      expect(summary.trialMergeNotRun).toBe(reason);
      expect(await readManifest(runsRoot, prepared.id)).toBeNull();
      await expect(readBatchStatus({ runsRoot, id: prepared.id })).rejects.toThrow("No batch");
    } finally {
      await cleanupRepo();
    }
  }
});

// Usefulness: an interrupt during preflight uses the neutral reason, not a claim about the trial.
test("an interrupt during preflight reports the neutral cancel reason", async () => {
  const prepared = await waitPrepared([1], { trialMergeAll: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const controller = new AbortController();
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        signal: controller.signal,
        freezeItems: async () => {
          controller.abort();
          return [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
        },
      },
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(summary.trialMergeGroups).toBeUndefined();
    expect(summary.trialMergeNotRun).toBe(
      "the batch was canceled before a trial merge result was recorded",
    );
    expect(summary.trialMergeNotRun).not.toContain("had not started");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a cancel during the trial uses the neutral reason and claims no discard or start.
test("a cancel during the trial reports the neutral cancel reason", async () => {
  const prepared = await waitPrepared([1, 2], { trialMerge: true, testCmd: "pnpm test" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const controller = new AbortController();
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
        trialMergeGroupsOf: async (options) => {
          controller.abort();
          return options.groups.map((group) => ({
            ...group,
            canceled: true,
            trialMerge: { merges: [], tests: "skipped" },
          }));
        },
      },
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(summary.trialMergeGroups).toBeUndefined();
    expect(summary.trialMergeNotRun).toBe(
      "the batch was canceled before a trial merge result was recorded",
    );
    expect(summary.trialMergeNotRun).not.toContain("discarded");
    expect(summary.trialMergeNotRun).not.toContain("had not started");
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.trialMergeNotRun).toBe(summary.trialMergeNotRun);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an interrupt during the overlap lookup must use the neutral cancel reason.
test("an interrupt during the overlap lookup reports the neutral cancel reason", async () => {
  const prepared = await waitPrepared([1, 2], { trialMerge: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const baseGh = fakeGh({ files });
  const controller = new AbortController();
  const gh = async (args) => {
    if (args[0] === "api" && String(args[1] ?? "").includes("/pulls/11/files")) {
      controller.abort();
    }
    return baseGh(args);
  };
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
        trialMergeGroupsOf: async () => {
          throw new Error("the trial merge must not run after an overlap cancel");
        },
      },
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(summary.trialMergeGroups).toBeUndefined();
    expect(summary.trialMergeNotRun).toBe(
      "the batch was canceled before a trial merge result was recorded",
    );
    expect(summary.trialMergeNotRun).not.toContain("discarded");
    expect(summary.trialMergeNotRun).not.toContain("had not started");
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.trialMergeNotRun).toBe(summary.trialMergeNotRun);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: issue #2158 requires a batch stored without the trialMergeNotRun field to show the
// reason in status and resume.
test("a stored batch without the trialMergeNotRun field shows the reason in status and resume", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    createdAt: new Date().toISOString(),
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: [1],
    items: [{ key: 1, kind: "issue", number: 1, mode: "work-first", task: null }],
    skipped: [],
    status: "completed",
    completionNotified: true,
    overlapGroups: [],
    overlapIncomplete: [],
    settings: { loops: 1, maxSteps: 10, trialMerge: true },
  };
  const stored = {
    issue: 1,
    key: 1,
    kind: "issue",
    number: 1,
    mode: "work-first",
    status: "succeeded",
    skipReason: null,
    reason: null,
    attempts: 1,
    branch: `batch/${prepared.id}/1`,
    workTree: null,
    transcript: null,
    log: null,
    pid: null,
    startTime: null,
    stepsUsed: 1,
    remainingSteps: 9,
    pr: 11,
    prUndeclared: null,
    cleanup: { removed: false, reason: "test" },
    decision: null,
    blockingIssues: [],
    report: null,
  };
  try {
    await createBatchStore(runsRoot, manifest, [stored]);
    expect(manifest.trialMergeNotRun).toBeUndefined();
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.trialMergeNotRun).toBe("no overlap group");
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    expect(resumed.exitCode).toBe(0);
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.trialMergeGroups).toBeUndefined();
    expect(resumed.summary.trialMergeNotRun).toBe("no overlap group");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a default batch runs no trial merge, so the opt-in step stays off.
test("a batch without trial merge runs no trial and stores no field", async () => {
  const prepared = await waitPrepared([1, 2]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/handler.mjs"]],
    [12, ["src/handler.mjs"]],
  ]);
  let calls = 0;
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        trialMergeGroupsOf: async () => {
          calls += 1;
          throw new Error("the trial merge must not run");
        },
      },
    });
    expect(calls).toBe(0);
    expect(summary.trialMergeGroups).toBeUndefined();
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.trialMergeGroups).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a cancel during the trial drops both reports, and the resume computes them again.
test("a stop during the trial keeps the interrupt result and the resume reports it", async () => {
  const prepared = await waitPrepared([1, 2], { trialMerge: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/handler.mjs"]],
    [12, ["src/handler.mjs"]],
  ]);
  const trial = [
    {
      pulls: [11, 12],
      paths: ["src/handler.mjs"],
      trialMerge: {
        merges: [
          { pr: 11, head: "head-11", conflicts: [] },
          { pr: 12, head: "head-12", conflicts: [] },
        ],
        tests: "skipped",
      },
    },
  ];
  const reached = deferred();
  const gate = deferred();
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
        trialMergeGroupsOf: async () => {
          reached.resolve();
          await gate.promise;
          return trial;
        },
      },
    });
    await reached.promise;
    controller.abort();
    gate.resolve();
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("interrupted");
    expect(manifest.overlapGroups).toBeUndefined();
    expect(manifest.trialMergeGroups).toBeUndefined();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        trialMergeGroupsOf: async () => trial,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([
      { pulls: [11, 12], paths: ["src/handler.mjs"] },
    ]);
    expect(resumed.summary.trialMergeGroups).toEqual(trial);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a setup retry that delivers a second pull request reaches the trial merge as a
// normal completion does. Not redundant: no other test completes a failed batch through a setup
// retry with --trial-merge-all.
test("a setup retry runs the trial merge all after it delivers the second pull request", async () => {
  const prepared = await waitPrepared([1, 2], {
    trialMergeAll: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  let retryPhase = false;
  const spawn = (options) =>
    String(options.cwd).endsWith("issue-1") ? first.spawn(options) : second.spawn(options);
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-2")) {
      return { exitCode: 1, isCanceled: false };
    }
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialCalls = [];
  const trialMergeGroupsOf = async (options) => {
    trialCalls.push(options.groups);
    return options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  };
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(firstRun.summary.loops.find((loop) => loop.issue === 2)).toMatchObject({
      status: "failed",
      reason: "setup-failed",
      attempts: 0,
    });
    expect(firstRun.summary.overlapGroups).toEqual([]);
    expect(trialCalls).toHaveLength(0);

    retryPhase = true;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(trialCalls).toEqual([[{ pulls: [11, 12], paths: [], allPulls: true }]]);
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(resumed.summary.trialMergeGroups).toEqual([
      {
        pulls: [11, 12],
        paths: [],
        allPulls: true,
        trialMerge: { merges: [], tests: "skipped" },
      },
    ]);
    expect((await readManifest(runsRoot, prepared.id)).overlapGroups).toEqual([
      { pulls: [11, 12], paths: ["src/shared.mjs"] },
    ]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resume that starts a retry but does not change the trial group never reruns an
// identical stored trial. Not redundant: the changed-group test covers the opposite branch.
test("a setup retry never reruns an identical trial merge group", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMergeAll: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const third = childDouble({ pr: 13 });
  const spawn = (options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-1")) return first.spawn(options);
    if (cwd.endsWith("issue-2")) return second.spawn(options);
    return third.spawn(options);
  };
  const execBounded = async (file, args, options) =>
    String(options.cwd).endsWith("issue-3")
      ? { exitCode: 1, isCanceled: false }
      : { exitCode: 0, isCanceled: false };
  const files = new Map([
    [11, ["src/one.mjs"]],
    [12, ["src/two.mjs"]],
  ]);
  const trialCalls = [];
  const trialMergeGroupsOf = async (options) => {
    trialCalls.push(options.groups);
    return options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  };
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(trialCalls).toEqual([[{ pulls: [11, 12], paths: [], allPulls: true }]]);
    const storedTrial = firstRun.summary.trialMergeGroups;
    expect(storedTrial).toHaveLength(1);

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(trialCalls).toHaveLength(1);
    expect(resumed.summary.status).toBe("failed");
    expect(resumed.summary.trialMergeGroups).toEqual(storedTrial);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a successful retry under --trial-merge rereads the overlap with the new pull request
// and runs the trial for the changed group, even when the stored report was empty. Not redundant:
// the existing retry trial test uses --trial-merge-all, which ignores the stored report.
test("a setup retry under trial merge considers the delivered pull request", async () => {
  const prepared = await waitPrepared([1, 2], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  let retryPhase = false;
  const spawn = (options) =>
    String(options.cwd).endsWith("issue-1") ? first.spawn(options) : second.spawn(options);
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-2")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialCalls = [];
  const trialMergeGroupsOf = async (options) => {
    trialCalls.push(options.groups);
    return options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  };
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(firstRun.summary.overlapGroups).toEqual([]);
    expect(trialCalls).toHaveLength(0);

    retryPhase = true;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(trialCalls).toEqual([[{ pulls: [11, 12], paths: ["src/shared.mjs"] }]]);
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(resumed.summary.trialMergeGroups).toEqual([
      {
        pulls: [11, 12],
        paths: ["src/shared.mjs"],
        trialMerge: { merges: [], tests: "skipped" },
      },
    ]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resume that starts a retry but delivers no pull request never runs a trial, even
// when an earlier trial result was not stored. Not redundant: the changed-group test covers the
// opposite branch.
test("a retry that delivers no pull request never reruns a stored trial group", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMergeAll: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const third = childDouble({ pr: 13 });
  const spawn = (options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-1")) return first.spawn(options);
    if (cwd.endsWith("issue-2")) return second.spawn(options);
    return third.spawn(options);
  };
  const execBounded = async (file, args, options) =>
    String(options.cwd).endsWith("issue-3")
      ? { exitCode: 1, isCanceled: false }
      : { exitCode: 0, isCanceled: false };
  const files = new Map([
    [11, ["src/one.mjs"]],
    [12, ["src/two.mjs"]],
  ]);
  const trialCalls = [];
  const trialMergeGroupsOf = async (options) => {
    trialCalls.push(options.groups);
    return options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  };
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(trialCalls).toHaveLength(1);
    await updateManifest(runsRoot, prepared.id, (value) => {
      const rest = { ...value };
      delete rest.trialMergeGroups;
      return rest;
    });

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(trialCalls).toHaveLength(1);
    expect(resumed.summary.status).toBe("failed");
    expect(resumed.summary.trialMergeGroups).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a cancel during the trial that follows a retried success keeps the cleared
// completion state, so the next resume recomputes the overlap and trial and stores both. Not
// redundant: it covers the interrupted clear-then-recompute path.
test("a cancel during the post-retry trial is recomputed by the next resume", async () => {
  const prepared = await waitPrepared([1, 2], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  let retryPhase = false;
  const spawn = (options) =>
    String(options.cwd).endsWith("issue-1") ? first.spawn(options) : second.spawn(options);
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-2")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const retryTrial = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf: async () => [],
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(firstRun.summary.overlapGroups).toEqual([]);

    retryPhase = true;
    const reached = deferred();
    const gate = deferred();
    const controller = new AbortController();
    const running = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
        execBounded,
        trialMergeGroupsOf: async () => {
          reached.resolve();
          await gate.promise;
          return [];
        },
      },
    });
    await reached.promise;
    controller.abort();
    gate.resolve();
    const interrupted = await running;
    expect(interrupted.summary.status).toBe("interrupted");

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf: retryTrial,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(resumed.summary.trialMergeGroups).toEqual([
      {
        pulls: [11, 12],
        paths: ["src/shared.mjs"],
        trialMerge: { merges: [], tests: "skipped" },
      },
    ]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a crash after the retry clears the manifest but before the loop success is
// recorded leaves the clear marker, and the next resume records the success and stores a fresh
// report and trial that include the new pull request. Not redundant: it covers the write order
// between the clear and the success checkpoint.
test("a crash between the retry clear and the loop success recomputes on resume", async () => {
  const prepared = await waitPrepared([1, 2], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  let retryPhase = false;
  const spawn = (options) =>
    String(options.cwd).endsWith("issue-1") ? first.spawn(options) : second.spawn(options);
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-2")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialMergeGroupsOf = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  const cleared = [];
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(firstRun.summary.overlapGroups).toEqual([]);

    retryPhase = true;
    await expect(
      runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh({ files }),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          spawn,
          installSignal: false,
          execBounded,
          trialMergeGroupsOf,
          afterRetryCompletionClear: async () => {
            const during = await readManifest(runsRoot, prepared.id);
            cleared.push({
              status: (await readLoop(runsRoot, prepared.id, 2)).status,
              cleared: during.completionCleared,
              overlap: during.overlapGroups,
            });
            throw new Error("simulated crash after the retry clear");
          },
        },
      }),
    ).rejects.toThrow("simulated crash after the retry clear");
    expect(cleared).toHaveLength(1);
    expect(cleared[0].status).not.toBe("succeeded");
    expect(cleared[0].cleared).toBe(true);
    expect(cleared[0].overlap).toBeUndefined();
    const crashed = await readManifest(runsRoot, prepared.id);
    expect(crashed.completionCleared).toBe(true);
    expect(crashed.overlapGroups).toBeUndefined();
    expect(crashed.trialMergeGroups).toBeUndefined();
    expect((await readLoop(runsRoot, prepared.id, 2)).status).not.toBe("succeeded");
    // A real crash ends the process, so the recorded PID no longer names a live owner.
    await updateLoop(runsRoot, prepared.id, 2, (loop) => ({
      ...loop,
      pid: null,
      startTime: null,
    }));

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(resumed.summary.trialMergeGroups).toEqual([
      {
        pulls: [11, 12],
        paths: ["src/shared.mjs"],
        trialMerge: { merges: [], tests: "skipped" },
      },
    ]);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(manifest.trialMergeGroups).toHaveLength(1);
    expect(manifest.completionCleared).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a retry success advances the completion epoch even when the report was already
// cleared, so a finalizer that read the cleared epoch cannot save over the next success. Not
// redundant: it covers the second retry success on one cleared manifest.
test("a retry success advances the epoch on an already cleared manifest", async () => {
  const prepared = await waitPrepared([1, 2], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  let retryPhase = false;
  const spawn = (options) =>
    String(options.cwd).endsWith("issue-1") ? first.spawn(options) : second.spawn(options);
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-2")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialMergeGroupsOf = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");

    // The state after one retry success cleared the report. A second retry success must still
    // advance the epoch.
    await updateManifest(runsRoot, prepared.id, (value) => {
      const next = {
        ...value,
        status: "running",
        completionCleared: true,
        completionEpoch: 1,
      };
      delete next.overlapGroups;
      delete next.overlapIncomplete;
      delete next.trialMergeGroups;
      return next;
    });

    retryPhase = true;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.completionEpoch).toBe(2);
    expect(manifest.completionCleared).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a failed start sends its notification, and the retry that later completes sends its
// own notification in the new epoch. Not redundant: it covers the sequential start-then-resume
// notification state.
test("a retry after a failed start notifies in the new epoch", async () => {
  const prepared = await waitPrepared([1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ pr: 11 });
  let retryPhase = false;
  const execBounded = async () =>
    retryPhase ? { exitCode: 0, isCanceled: false } : { exitCode: 1, isCanceled: false };
  const firstNotes = [];
  const retryNotes = [];
  try {
    const first = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: async (event) => {
          firstNotes.push(event.kind);
          return { spawned: false, ok: true };
        },
        spawn: child.spawn,
        installSignal: false,
        execBounded,
      },
    });
    expect(first.summary.status).toBe("failed");
    expect(firstNotes).toEqual(["batch-completed"]);
    expect((await readManifest(runsRoot, prepared.id)).completionNotified).toBe(true);

    retryPhase = true;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: async (event) => {
          retryNotes.push(event.kind);
          return { spawned: false, ok: true };
        },
        spawn: child.spawn,
        installSignal: false,
        execBounded,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(retryNotes).toEqual(["batch-completed"]);
    expect((await readManifest(runsRoot, prepared.id)).completionNotified).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a retry that succeeds after an older finalizer wrote failed resets the terminal
// status and completes with a fresh report and trial. Not redundant: it covers the terminal
// status written while the retry child runs.
test("a retry completes after an older finalizer writes failed", async () => {
  const prepared = await waitPrepared([1, 2], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12, hold: true });
  let retryPhase = false;
  const spawn = (options) =>
    String(options.cwd).endsWith("issue-1") ? first.spawn(options) : second.spawn(options);
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-2")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialMergeGroupsOf = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");

    retryPhase = true;
    const running = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    await waitForLaunch(second);
    // An older finalizer records failed while the retry child is still running.
    await updateManifest(runsRoot, prepared.id, (value) => ({ ...value, status: "failed" }));
    second.pending[0].resolve({ exitCode: 0 });
    const resumed = await running;

    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(resumed.summary.trialMergeGroups).toHaveLength(1);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("completed");
    expect(manifest.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(manifest.trialMergeGroups).toHaveLength(1);
    expect(manifest.completionCleared).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: only the loop retried from setup-failed clears the completion state, so an ordinary
// loop success in the same batch keeps the stored report and trial. Not redundant: it covers a
// retried loop that fails again beside an ordinary loop that succeeds.
test("an ordinary success does not clear the state for another loop's retry", async () => {
  const prepared = await waitPrepared([1, 2], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    String(options.cwd).endsWith("issue-1") ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialMergeGroupsOf = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded: async () => ({ exitCode: 0, isCanceled: false }),
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("completed");
    const storedOverlap = firstRun.summary.overlapGroups;
    const storedTrial = firstRun.summary.trialMergeGroups;
    expect(storedOverlap).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(storedTrial).toHaveLength(1);

    // The state an interruption leaves: one loop failed setup before the ordinary loop launched.
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      status: "failed",
      reason: "setup-failed",
      attempts: 0,
      pr: null,
      prUndeclared: null,
      setupDone: false,
      pid: null,
      startTime: null,
    }));
    await updateLoop(runsRoot, prepared.id, 2, (loop) => ({
      ...loop,
      status: "queued",
      reason: null,
      attempts: 0,
      pr: null,
      prUndeclared: null,
      setupDone: false,
      pid: null,
      startTime: null,
      cleanup: null,
    }));
    await updateManifest(runsRoot, prepared.id, (value) => ({ ...value, status: "failed" }));

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true, loops: 1 },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded: async (file, args, options) =>
          String(options.cwd).endsWith("issue-1")
            ? { exitCode: 1, isCanceled: false }
            : { exitCode: 0, isCanceled: false },
        trialMergeGroupsOf,
      },
    });
    expect(resumed.summary.status).toBe("failed");
    expect((await readLoop(runsRoot, prepared.id, 2)).status).toBe("succeeded");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.completionEpoch).toBeUndefined();
    expect(manifest.overlapGroups).toEqual(storedOverlap);
    expect(manifest.trialMergeGroups).toEqual(storedTrial);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a no-PR retry that succeeds after an older finalizer wrote failed resets the
// terminal status, keeps the stored report and trial, and sends one notification. Not redundant:
// it covers a retry success without a pull request.
test("a no-PR retry completes after an older finalizer writes failed", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const third = childDouble({ hold: true });
  let retryPhase = false;
  const spawn = (options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-1")) return first.spawn(options);
    if (cwd.endsWith("issue-2")) return second.spawn(options);
    return third.spawn(options);
  };
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-3")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialCalls = [];
  const trialMergeGroupsOf = async (options) => {
    trialCalls.push(options.groups);
    return options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  };
  const notes = [];
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(trialCalls).toHaveLength(1);
    const storedOverlap = firstRun.summary.overlapGroups;
    const storedTrial = firstRun.summary.trialMergeGroups;
    expect(storedOverlap).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(storedTrial).toHaveLength(1);

    retryPhase = true;
    const running = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: async (event) => {
          notes.push(event.kind);
          return { spawned: false, ok: true };
        },
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    await waitForLaunch(third);
    await updateManifest(runsRoot, prepared.id, (value) => ({ ...value, status: "failed" }));
    third.pending[0].resolve({ exitCode: 0 });
    const resumed = await running;

    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual(storedOverlap);
    expect(resumed.summary.trialMergeGroups).toEqual(storedTrial);
    expect(trialCalls).toHaveLength(1);
    expect(notes).toEqual(["batch-completed"]);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("completed");
    expect(manifest.overlapGroups).toEqual(storedOverlap);
    expect(manifest.trialMergeGroups).toEqual(storedTrial);
    expect(manifest.completionEpoch).toBe(1);
    expect(manifest.completionNotified).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a no-PR retry success with no concurrent finalizer still completes with the stored
// report and trial, one notification, and no trial rerun. Not redundant: it covers the sequential
// no-PR retry notification.
test("a no-PR retry succeeds with one notification and no trial rerun", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const third = childDouble();
  let retryPhase = false;
  const spawn = (options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-1")) return first.spawn(options);
    if (cwd.endsWith("issue-2")) return second.spawn(options);
    return third.spawn(options);
  };
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-3")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialCalls = [];
  const trialMergeGroupsOf = async (options) => {
    trialCalls.push(options.groups);
    return options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  };
  const notes = [];
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(trialCalls).toHaveLength(1);
    const storedOverlap = firstRun.summary.overlapGroups;
    const storedTrial = firstRun.summary.trialMergeGroups;

    retryPhase = true;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: async (event) => {
          notes.push(event.kind);
          return { spawned: false, ok: true };
        },
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });

    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual(storedOverlap);
    expect(resumed.summary.trialMergeGroups).toEqual(storedTrial);
    expect(trialCalls).toHaveLength(1);
    expect(notes).toEqual(["batch-completed"]);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("completed");
    expect(manifest.completionEpoch).toBe(1);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a retry that ends needs-owner corrects a terminal status written while it ran, and
// a later resume keeps waiting. Not redundant: it covers the non-success retry outcome.
test("a needs-owner retry corrects a terminal status written while it ran", async () => {
  const prepared = await waitPrepared([1, 2, 3], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const third = childDouble({ exitCode: 4, pr: 13, hold: true });
  let retryPhase = false;
  const spawn = (options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-1")) return first.spawn(options);
    if (cwd.endsWith("issue-2")) return second.spawn(options);
    return third.spawn(options);
  };
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-3")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
      },
    });
    expect(firstRun.summary.status).toBe("failed");

    retryPhase = true;
    const running = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
      },
    });
    await waitForLaunch(third);
    await updateManifest(runsRoot, prepared.id, (value) => ({ ...value, status: "failed" }));
    third.pending[0].resolve({ exitCode: 4 });
    const resumed = await running;
    expect(resumed.summary.status).toBe("waiting");
    expect(resumed.exitCode).toBe(1);
    expect((await readLoop(runsRoot, prepared.id, 3)).status).toBe("needs-owner");

    const later = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(later.summary.status).toBe("waiting");
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("waiting");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a retry that fails after launch keeps the failed state beside a terminal status
// written while it ran. Not redundant: it covers the failure retry outcome.
test("a retry that fails after launch reports the failed state", async () => {
  const prepared = await waitPrepared([1, 2, 3], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const third = childDouble({ exitCode: 1, hold: true });
  let retryPhase = false;
  const spawn = (options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-1")) return first.spawn(options);
    if (cwd.endsWith("issue-2")) return second.spawn(options);
    return third.spawn(options);
  };
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-3")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false, execBounded },
    });
    expect(firstRun.summary.status).toBe("failed");

    retryPhase = true;
    const running = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false, execBounded },
    });
    await waitForLaunch(third);
    await updateManifest(runsRoot, prepared.id, (value) => ({ ...value, status: "failed" }));
    third.pending[0].resolve({ exitCode: 1 });
    const resumed = await running;
    expect(resumed.summary.status).toBe("failed");
    expect(resumed.exitCode).toBe(1);
    expect((await readLoop(runsRoot, prepared.id, 3)).status).toBe("failed");

    const later = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(later.summary.status).toBe("failed");
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("failed");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a no-PR retry reuses a trial stored after the resume began, so the identical group
// never runs twice. Not redundant: it covers the persisted trial at decision time.
test("a no-PR retry reuses a trial stored after the resume began", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const third = childDouble();
  let retryPhase = false;
  const spawn = (options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-1")) return first.spawn(options);
    if (cwd.endsWith("issue-2")) return second.spawn(options);
    return third.spawn(options);
  };
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && cwd.endsWith("issue-3")) return { exitCode: 1, isCanceled: false };
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const trialCalls = [];
  const trialMergeGroupsOf = async (options) => {
    trialCalls.push(options.groups);
    return options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  };
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.status).toBe("failed");
    expect(trialCalls).toHaveLength(1);
    const storedOverlap = firstRun.summary.overlapGroups;
    const storedTrial = firstRun.summary.trialMergeGroups;
    // The resume starts before the original finalizer's terminal status is visible, but the trial
    // result is already persisted when the retry completion decides.
    await updateManifest(runsRoot, prepared.id, (value) => ({ ...value, status: "running" }));

    retryPhase = true;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });

    expect(resumed.summary.status).toBe("completed");
    expect(trialCalls).toHaveLength(1);
    expect(resumed.summary.overlapGroups).toEqual(storedOverlap);
    expect(resumed.summary.trialMergeGroups).toEqual(storedTrial);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.overlapGroups).toEqual(storedOverlap);
    expect(manifest.trialMergeGroups).toEqual(storedTrial);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a head update removes the last overlap, so the recomputed completion stores an
// empty report and no trial. Not redundant: it covers a changed existing pull request.
test("a retried head change clears an old trial with the new empty report", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const third = childDouble({ pr: 13 });
  let retryPhase = false;
  let issue3Setups = 0;
  const spawn = (options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-1")) return first.spawn(options);
    if (cwd.endsWith("issue-2")) return second.spawn(options);
    return third.spawn(options);
  };
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (cwd.endsWith("issue-3")) {
      issue3Setups += 1;
      if (issue3Setups === 1) return { exitCode: 1, isCanceled: false };
      retryPhase = true;
      files.set(11, ["src/eleven.mjs"]);
      files.set(12, ["src/twelve.mjs"]);
      files.set(13, ["src/thirteen.mjs"]);
    }
    return { exitCode: 0, isCanceled: false };
  };
  const inner = fakeGh({ files });
  const gh = async (args, cwd) => {
    if (
      retryPhase &&
      args[0] === "pr" &&
      args[1] === "view" &&
      args[2] === "11" &&
      args.some((arg) => arg.startsWith("headRefOid"))
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({ headRefOid: "head-11-new", baseRefOid: "base-11" }),
        stderr: "",
      };
    }
    return inner(args, cwd);
  };
  const trialMergeGroupsOf = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.overlapGroups).toEqual([
      { pulls: [11, 12], paths: ["src/shared.mjs"] },
    ]);
    expect(firstRun.summary.trialMergeGroups).toHaveLength(1);

    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([]);
    expect(resumed.summary.trialMergeGroups).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: two retries add a separate overlap group, so the whole current set is recomputed and
// both groups are trialed together. Not redundant: it covers more than one retry.
test("two retries recompute every trial group", async () => {
  const prepared = await waitPrepared([1, 2, 3, 4], {
    trialMerge: true,
    setupCmd: "install the deps",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const children = [
    childDouble({ pr: 11 }),
    childDouble({ pr: 12 }),
    childDouble({ pr: 13 }),
    childDouble({ pr: 14 }),
  ];
  let retryPhase = false;
  const spawn = (options) => {
    const cwd = String(options.cwd);
    const match = /issue-(\d+)$/.exec(cwd);
    const index = Number(match?.[1] ?? 1) - 1;
    return children[index].spawn(options);
  };
  const execBounded = async (file, args, options) => {
    const cwd = String(options.cwd);
    if (!retryPhase && (cwd.endsWith("issue-3") || cwd.endsWith("issue-4"))) {
      return { exitCode: 1, isCanceled: false };
    }
    return { exitCode: 0, isCanceled: false };
  };
  const files = new Map([
    [11, ["src/a.mjs"]],
    [12, ["src/a.mjs"]],
    [13, ["src/b.mjs"]],
    [14, ["src/b.mjs"]],
  ]);
  const trialCalls = [];
  const trialMergeGroupsOf = async (options) => {
    trialCalls.push(options.groups);
    return options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  };
  try {
    const firstRun = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(firstRun.summary.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/a.mjs"] }]);

    retryPhase = true;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        execBounded,
        trialMergeGroupsOf,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    expect(resumed.summary.overlapGroups).toEqual([
      { pulls: [11, 12], paths: ["src/a.mjs"] },
      { pulls: [13, 14], paths: ["src/b.mjs"] },
    ]);
    expect(trialCalls.at(-1)).toEqual([
      { pulls: [11, 12], paths: ["src/a.mjs"] },
      { pulls: [13, 14], paths: ["src/b.mjs"] },
    ]);
    expect(resumed.summary.trialMergeGroups).toHaveLength(2);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a pull request metadata timeout on a batch without a retry keeps the completion,
// leaving the report incomplete and running no trial. Not redundant: it covers the no-retry
// timeout path that must stay untouched.
test("a PR metadata timeout on a batch without a retry keeps the completion", async () => {
  const prepared = await waitPrepared([1, 2], { trialMerge: true });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ pr: 11 });
  const second = childDouble({ pr: 12 });
  const spawn = (options) =>
    first.calls.length === 0 ? first.spawn(options) : second.spawn(options);
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
  ]);
  const inner = fakeGh({ files });
  const gh = async (args, cwd) => {
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args[2] === "12" &&
      args.some((arg) => arg.startsWith("changedFiles"))
    ) {
      const error = new Error("the pull request metadata read timed out");
      error.code = "ETIMEDOUT";
      throw error;
    }
    return inner(args, cwd);
  };
  const trialCalls = [];
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        trialMergeGroupsOf: async (options) => {
          trialCalls.push(options.groups);
          return [];
        },
      },
    });
    expect(summary.status).toBe("completed");
    expect(summary.overlapIncomplete).toEqual([12]);
    expect(trialCalls).toHaveLength(0);
    expect((await readManifest(runsRoot, prepared.id)).trialMergeGroups).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Requirement: the second interrupt of a batch aborts the forced cancel of its setup command.
test.each(["first launch", "setup retry"])(
  "a second SIGINT forces the cancel of the setup command of a %s",
  async (path) => {
    const prepared = await waitPrepared([1], { setupCmd: "install the deps" });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const started = deferred();
    const release = deferred();
    let hold = false;
    const execBounded = async (_file, _args, options) => {
      if (hold) {
        started.resolve(options.signal);
        await release.promise;
      }
      return { exitCode: 1, isCanceled: false };
    };
    const deps = { ...fakeGitDeps, notifier: noNotify, spawn: childDouble().spawn, execBounded };
    const before = new Set(getEventListeners(process, "SIGINT"));
    let run;
    try {
      const retry = path === "setup retry";
      if (retry) {
        const quiet = { ...deps, installSignal: false };
        await runBatch({ prepared, runsRoot, gh: fakeGh(), deps: quiet });
      }
      hold = true;
      const resume = retry ? { ...prepared, resume: true } : prepared;
      run = runBatch({ prepared: resume, runsRoot, gh: fakeGh(), deps });
      const signal = await started.promise;
      process.emit("SIGINT");
      expect(signal.aborted).toBe(true);
      expect(forceCancelSignal(signal)?.aborted).toBe(false);
      process.emit("SIGINT");
      expect(forceCancelSignal(signal)?.aborted).toBe(true);
      release.resolve();
      await run;
    } finally {
      release.resolve();
      await Promise.allSettled([run]);
      for (const listener of getEventListeners(process, "SIGINT")) {
        if (!before.has(listener)) process.removeListener("SIGINT", listener);
      }
      await cleanupRepo();
    }
  },
);

// Requirement: clean worker-refusal fallback resume checks claim ownership; covers later resume paths (issue #2683).
test.each([
  ["foreign", "another-batch", "the claim is held by another batch", false],
  ["missing", null, "the claim is not held by this batch", false],
  ["own", "self", null, false],
  ["own claim that changes at admission", "self", "the claim is not held by this batch", true],
])(
  "a clean worker-refusal fallback resume with %s claim",
  async (_name, claimOwner, reason, changeAtAdmission) => {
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
    const manifest = storedManifest(
      prepared,
      [1],
      { fallbackWorkerModel: "p/m2" },
      { refusedWorkerModels: ["p/m1"] },
    );
    const loop = {
      ...queuedLoop(paths, prepared.id, item, 10),
      status: "running",
      attempts: 1,
      stepsUsed: 1,
      remainingSteps: 9,
      workTree: recordedWorkTree(prepared, 1),
      task: "Work 1",
      pid: null,
      startTime: null,
    };
    await createBatchStore(runsRoot, manifest, [loop]);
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
            result: { role: "worker", status: "error", refusedModel: "p/m1" },
          },
          { type: "action", action: { action: "abort", reason: "worker model refused" } },
          { type: "gate" },
        ],
        exitCode: 1,
      }),
    );
    if (claimOwner !== null) {
      await acquireClaim(runsRoot, prepared.repoKey, 1, {
        batchId: claimOwner === "self" ? prepared.id : claimOwner,
        repo: prepared.repo,
        pid: process.pid,
      });
    }
    const fallback = childDouble({ exitCode: 0, steps: 1 });
    try {
      const { summary } = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          reconcileLoop: async () => ({ status: "resume", reason: null, pr: null }),
          ...(changeAtAdmission
            ? {
                beforeKeptEditsAdmission: async () => {
                  const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
                  const current = JSON.parse(await readFile(claim, "utf8"));
                  await writeFile(claim, JSON.stringify({ ...current, batchId: "another-batch" }));
                },
              }
            : {}),
          notifier: noNotify,
          spawn: fallback.spawn,
          installSignal: false,
        },
      });
      if (reason === null) {
        expect(fallback.calls).toHaveLength(1);
        expect(valueAfter(fallback.calls[0].args, "--worker-model")).toBe("p/m2");
        expect(summary.loops[0]).toMatchObject({ status: "succeeded" });
      } else {
        expect(fallback.calls).toHaveLength(0);
        expect(summary.loops[0]).toMatchObject({ status: "needs-owner", reason });
        expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(1);
      }
    } finally {
      await cleanupRepo(repo);
    }
  },
);

// Requirement: live clean worker-refusal fallback checks claim; covers live finish path (issue #2683).
test.each([
  ["foreign", "another-batch", "the claim is held by another batch"],
  ["missing", null, "the claim is not held by this batch"],
])(
  "a live clean worker-refusal fallback with %s claim stops",
  async (_name, claimOwner, reason) => {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      noCopyLocalFiles: true,
      worker: "opencode",
      workerModel: "p/m1",
      workerEffort: "high",
      fallbackWorkerModel: "p/m2",
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const refused = childDouble({
      exitCode: 1,
      steps: 2,
      workerOkTurn: true,
      workerRefusalModel: "p/m1",
      abort: "worker model refused",
      pr: 42,
    });
    const resumed = childDouble({ exitCode: 0, steps: 2, pr: 42 });
    const spawn = (options) =>
      refused.calls.length === 0 ? refused.spawn(options) : resumed.spawn(options);
    try {
      const { summary } = await runBatch({
        prepared,
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          reconcileLoop: async () => {
            const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
            if (claimOwner === null) {
              await rm(claim, { force: true });
            } else {
              const current = JSON.parse(await readFile(claim, "utf8"));
              await writeFile(claim, JSON.stringify({ ...current, batchId: claimOwner }));
            }
            return { status: "resume", reason: null, pr: null };
          },
          notifier: noNotify,
          spawn,
          installSignal: false,
        },
      });
      expect(refused.calls).toHaveLength(1);
      expect(resumed.calls).toHaveLength(0);
      expect(summary.loops[0]).toMatchObject({ status: "needs-owner", reason });
      expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(1);
    } finally {
      await cleanupRepo(repo);
    }
  },
);

// Requirement: held stop keeps reviewer fallback continuation for resume; covers reviewer-refusal path (issue #2683).
test("a held stop after a reviewer refusal resumes with the fallback reviewer", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const session = "11111111-2222-4333-8444-555555555555";
  const roles = {
    orchestrator: { kind: "claude", sessionId: session },
    worker: { kind: "codex" },
    reviewer: { kind: "codex" },
  };
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
    roles,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1 });
  let spawnCount = 0;
  const spawn = (options) => (spawnCount++ === 0 ? refused.spawn(options) : resumed.spawn(options));
  try {
    const first = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        readProcessCommands: async () => {
          throw new Error("the process table read failed");
        },
      },
    });
    expect(refused.calls).toHaveLength(1);
    expect(resumed.calls).toHaveLength(0);
    expect(first.summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "the held session check could not run",
      attempts: 1,
    });
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    expect((await stat(claim)).isFile()).toBe(true);

    const checkpoint = batchPaths(runsRoot).loop(prepared.id, 1);
    const before = await stat(checkpoint, { bigint: true });
    const pending = childDouble();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: pending.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(pending.calls).toHaveLength(0);
    expect((await stat(checkpoint, { bigint: true })).mtimeNs).toBe(before.mtimeNs);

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
        notifier: noNotify,
        spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--reviewer")).toBe("claude");
    expect(second.summary.loops[0]).toMatchObject({
      status: "succeeded",
      fallbackUsed: true,
      attempts: 2,
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: a reviewer fallback record without an attempt keeps main resume behavior.
test("a reviewer fallback record without an attempt resumes with the fallback reviewer", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const session = "11111111-2222-4333-8444-555555555555";
  const roles = {
    orchestrator: { kind: "claude", sessionId: session },
    worker: { kind: "codex" },
    reviewer: { kind: "codex" },
  };
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
    roles,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1 });
  let spawnCount = 0;
  const spawn = (options) => (spawnCount++ === 0 ? refused.spawn(options) : resumed.spawn(options));
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        readProcessCommands: async () => {
          throw new Error("the process table read failed");
        },
      },
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    const built = stopped.stoppedContinuation;
    const mainRecord = { taskDigest: built.taskDigest, reviewerFallback: true };
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      stoppedContinuation: mainRecord,
    }));
    const marked = await readLoop(runsRoot, prepared.id, 1);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: marked.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const second = await runBatch({
      prepared: { ...prepared, resume: true },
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
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--reviewer")).toBe("claude");
    expect(second.summary.loops[0]).toMatchObject({
      status: "succeeded",
      fallbackUsed: true,
      attempts: 2,
    });
    expect(built).toEqual(mainRecord);
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: a replaced task after a held reviewer-refusal stop runs the new task without the earlier reviewer fallback (issue #2683, issue #2706).
test("a task replacement after a held reviewer-refusal stop does not use the reviewer fallback", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const session = "11111111-2222-4333-8444-555555555555";
  const roles = {
    orchestrator: { kind: "claude", sessionId: session },
    worker: { kind: "codex" },
    reviewer: { kind: "codex" },
  };
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
    roles,
  });
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: refused.spawn,
        installSignal: false,
        readProcessCommands: async () => {
          throw new Error("the process table read failed");
        },
      },
    });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped.stoppedContinuation).toMatchObject({ reviewerFallback: true });
    const changed = await applyTaskControl({
      runsRoot,
      manifest: await readManifest(runsRoot, prepared.id),
      item: 1,
      request: { task: "New task", source: { kind: "inline" } },
      initial: stopped,
      relaunch: true,
    });
    expect(changed).toBe(true);
    const next = childDouble({ exitCode: 0, steps: 1 });
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(1);
    expect(next.calls.map((call) => valueAfter(call.args, "--reviewer"))).not.toContain("claude");
    expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(next.calls[0].args, "--continue-from")).toBe(stopped.transcript);
    expect(next.calls[0].maxSteps).toBe(String(stopped.remainingSteps));
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: a cancel during held-session scan keeps reviewer fallback continuation (issue #2683).
test("a cancel during held-session scan keeps a reviewer fallback continuation", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const session = "11111111-2222-4333-8444-555555555555";
  const roles = {
    orchestrator: { kind: "claude", sessionId: session },
    worker: { kind: "codex" },
    reviewer: { kind: "codex" },
  };
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
    roles,
  });
  const resumed = childDouble({ exitCode: 0, steps: 1 });
  let spawnCount = 0;
  const spawn = (options) => (spawnCount++ === 0 ? refused.spawn(options) : resumed.spawn(options));
  const controller = new AbortController();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        signal: controller.signal,
        readProcessCommands: async () => {
          controller.abort();
          return [];
        },
      },
    });
    expect(refused.calls).toHaveLength(1);
    const loop = await readLoop(runsRoot, prepared.id, 1);
    expect(loop.attempts).toBe(1);
    expect(loop.status).not.toBe("failed");
    expect(loop.status).not.toBe("needs-owner");

    const second = await runBatch({
      prepared: { ...prepared, resume: true },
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
    expect(resumed.calls).toHaveLength(1);
    expect(valueAfter(resumed.calls[0].args, "--reviewer")).toBe("claude");
    expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(2);
    expect(second.summary.loops[0]).toMatchObject({ status: "succeeded" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: a task replaced while a fallback resume reconciles runs the new task without the earlier reviewer fallback (issue #2683, issue #2706).
test("a set-task during reconciliation does not pass the reviewer fallback to the new task", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
  });
  const controller = new AbortController();
  const base = { ...fakeGitDeps, notifier: noNotify, installSignal: false };
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...base,
        spawn: refused.spawn,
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
      },
    });
    expect(refused.calls).toHaveLength(1);
    const replaced = await readLoop(runsRoot, prepared.id, 1);
    expect(replaced).toMatchObject({ taskText: "New task", attempts: 1 });
    // The write from the earlier snapshot is present, so the digest check decides the result.
    expect(replaced.stoppedContinuation).toMatchObject({ reviewerFallback: true });

    const next = childDouble({ exitCode: 0, steps: 1 });
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...base, spawn: next.spawn, readProcessCommands: async () => [] },
    });
    expect(next.calls).toHaveLength(1);
    expect(next.calls.map((call) => valueAfter(call.args, "--reviewer"))).not.toContain("claude");
    expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(next.calls[0].args, "--continue-from")).toBe(replaced.transcript);
    expect(next.calls[0].maxSteps).toBe(String(replaced.remainingSteps));
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      attempts: 2,
      workTree: replaced.workTree.path,
      branch: replaced.branch,
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// Requirement: a replaced task starts after a former task abort of each cause.
// Usefulness: each cause takes a separate branch. Not redundant: no other test covers all four.
test.each([
  ["worker model refusal", { role: "worker", status: "error", refusedModel: "p/m1" }, "p/m2"],
  ["no-route failure", { role: "worker", status: "error", transient: "no-route" }, "p/m2"],
  ["quota stop", { role: "worker", status: "error", quotaExhausted: true }, "p/m1"],
  ["plain abort", { role: "worker", status: "ok" }, "p/m1"],
])("a replaced task starts after a former %s", async (cause, result, expectedModel) => {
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
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const newSource = { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "New task",
    taskText: "New task",
    taskSource: newSource,
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1], { fallbackWorkerModel: "p/m2" });
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "opencode", model: "p/m1", effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        { type: "result", role: "worker", stepsUsed: 1, result },
        { type: "action", action: { action: "abort", reason: `former ${cause}` } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(next.calls[0].args, "--continue-from")).toBe(loop.transcript);
    expect(next.calls[0].maxSteps).toBe("9");
    expect(valueAfter(next.calls[0].args, "--worker-model")).toBe(expectedModel);
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: replacement proof accepts the attempt digest or the stored replacement mark.
// Usefulness: either recorded proof starts the new task. Not redundant: no test covers each alone.
test.each([
  ["recorded attempt digest", "digest"],
  ["stored replacement mark", "mark"],
])("a %s starts the replaced task after a former abort", async (_name, proof) => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const newSource = { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const newTask = { task: "New task", taskText: "New task", taskSource: newSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    ...newTask,
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    ...(proof === "digest"
      ? { taskReplacementStopped: false, workerRefusalTaskDigest: taskIdentityDigest(oldTask) }
      : {
          taskReplacementStopped: true,
          workerRefusalTaskDigest: taskIdentityDigest(newTask),
        }),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1]);
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "claude", model: null, effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        { type: "result", role: "worker", stepsUsed: 1, result: { role: "worker", status: "ok" } },
        { type: "action", action: { action: "abort", reason: "former stop" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a legacy checkpoint with no replacement proof keeps the former abort failure.
// Usefulness: a missing digest and mark must fail closed. Not redundant: the proof test covers both valid proofs.
test("a legacy checkpoint with no replacement proof keeps the former abort failure", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1]);
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "claude", model: null, effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        { type: "result", role: "worker", stepsUsed: 1, result: { role: "worker", status: "ok" } },
        { type: "action", action: { action: "abort", reason: "former stop" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a replaced task with no remaining steps keeps the step budget failure.
// Usefulness: budget exhaustion fails before the new task starts. Not redundant: no replacement abort test has zero steps left.
test("a replaced task with no remaining steps fails with step-budget-exhausted", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 10,
    remainingSteps: 0,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1]);
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "claude", model: null, effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        { type: "result", role: "worker", stepsUsed: 10, result: { role: "worker", status: "ok" } },
        { type: "action", action: { action: "abort", reason: "former stop" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "step-budget-exhausted" });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a second interrupt before the new task starts still runs the new task on resume.
// Usefulness: the replacement proof survives a stop before the spawn. Not redundant: no other test resumes twice.
test("a second interrupt before the new task starts still runs the new task", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1]);
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "claude", model: null, effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        { type: "result", role: "worker", stepsUsed: 1, result: { role: "worker", status: "ok" } },
        { type: "action", action: { action: "abort", reason: "former stop" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const controller = new AbortController();
  const idle = childDouble();
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        signal: controller.signal,
        reconcileLoop: async () => {
          controller.abort();
          return { status: "resume", reason: null, pr: null };
        },
        notifier: noNotify,
        spawn: idle.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(idle.calls).toHaveLength(0);
    expect((await readLoop(runsRoot, prepared.id, 1)).taskReplacementStopped).toBe(true);
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a live abort of a replaced task runs the new task through the shared rule.
// Usefulness: finishChild shares the replaced task rule with batch resume. Not redundant: the other cases use stored checkpoints.
test("a live abort of a replaced task runs the new task", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ exitCode: 1, steps: 1, abort: "plain stop", hold: true });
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
    await applyTaskControl({
      runsRoot,
      manifest: await readManifest(runsRoot, prepared.id),
      item: 1,
      request: {
        task: "Live new task",
        source: { kind: "inline", name: null, at: new Date().toISOString() },
      },
      initial: await readLoop(runsRoot, prepared.id, 1),
      relaunch: true,
    });
    first.pending[0].resolve({ exitCode: 1 });
    const { summary } = await run;
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--task")).toBe("Live new task");
    expect(valueAfter(second.calls[0].args, "--continue-from")).toBe(
      valueAfter(first.calls[0].args, "--transcript"),
    );
    expect(second.calls[0].maxSteps).toBe("9");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    expect((await readLoop(runsRoot, prepared.id, 1)).taskReplacementStopped).toBe(false);
  } finally {
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo();
  }
});

// Requirement: a new task selects the fallback reviewer once on its own refusal.
// Usefulness: a stored fallback does not act before that refusal. Not redundant: the stored fallback has the former task digest.
test("a new task selects the fallback reviewer on its own refusal", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const oldDigest = taskIdentityDigest(oldTask);
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: oldDigest,
    stoppedContinuation: { taskDigest: oldDigest, reviewerFallback: true },
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1]);
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: {
        orchestrator: { kind: "codex", model: null, effort: null },
        worker: { kind: "claude", model: null, effort: null },
        reviewer: { kind: "agy", model: null, effort: null },
      },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: { role: "worker", status: "ok" },
        },
        { type: "action", action: { action: "run_reviewer" }, stepsUsed: 1 },
        {
          type: "result",
          role: "reviewer",
          stepsUsed: 2,
          result: { role: "reviewer", status: "error", refusal: "provider-safety" },
        },
        { type: "action", action: { action: "abort", reason: "the provider refused the review" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
  });
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) =>
    refused.calls.length === 0 ? refused.spawn(options) : fallback.spawn(options);
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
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
    expect(refused.calls).toHaveLength(1);
    expect(fallback.calls).toHaveLength(1);
    expect(valueAfter(refused.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(refused.calls[0].args, "--reviewer")).not.toBe("claude");
    expect(valueAfter(fallback.calls[0].args, "--reviewer")).toBe("claude");
    expect(valueAfter(fallback.calls[0].args, "--task")).toBe("New task");
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      attempts: 3,
      fallbackUsed: true,
    });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a replaced task keeps exit 2 and abort-free exit 1 failures.
// Usefulness: only a proven abort earns the replacement exception. Not redundant: no test covers these exits with proof.
test.each([
  ["exit 2", 2],
  ["exit 1 without an abort action", 1],
])("a replaced task keeps a former %s failure", async (_name, exitCode) => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1]);
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "claude", model: null, effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        { type: "result", role: "worker", stepsUsed: 1, result: { role: "worker", status: "ok" } },
        { type: "gate" },
      ],
      exitCode,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: `exit-${exitCode}` });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a live replaced task keeps an exit 2 failure.
// Usefulness: the live finish path keeps terminal exit handling. Not redundant: the resume case uses a stored checkpoint.
test("a live replaced task keeps an exit 2 failure", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ exitCode: 2, steps: 1, hold: true });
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
    await applyTaskControl({
      runsRoot,
      manifest: await readManifest(runsRoot, prepared.id),
      item: 1,
      request: {
        task: "Live new task",
        source: { kind: "inline", name: null, at: new Date().toISOString() },
      },
      initial: await readLoop(runsRoot, prepared.id, 1),
      relaunch: true,
    });
    first.pending[0].resolve({ exitCode: 2 });
    const { summary } = await run;
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "exit-2" });
  } finally {
    for (const gate of first.pending) gate.resolve({ exitCode: 2 });
    await run.catch(() => {});
    await cleanupRepo();
  }
});

// Requirement: a replaced task starts on the usable worker fallback after a former refusal.
// Usefulness: the recorded refusal moves the replacement to the fallback model. Not redundant: no other test combines proof and worker fallback.
test("a replaced task starts on the usable worker fallback after a former refusal", async () => {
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
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1], { fallbackWorkerModel: "p/m2" });
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--worker-model")).toBe("p/m2");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toContain("p/m1");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    const started = await readLoop(runsRoot, prepared.id, 1);
    expect(started.taskReplacementStopped).toBe(false);
    expect(started.workerRefusalTaskDigest).toBe(taskIdentityDigest(started));
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a replaced task keeps the worker refusal failure when no fallback model is usable.
// Usefulness: no permitted model runs the replacement task. Not redundant: the usable fallback case has another outcome.
test.each([
  ["no configured fallback", undefined, []],
  ["a refused fallback", "p/m2", ["p/m2"]],
])(
  "a replaced task keeps the worker refusal failure with %s",
  async (_name, fallbackWorkerModel, refusedInitial) => {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      ...(fallbackWorkerModel === undefined ? {} : { fallbackWorkerModel }),
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const paths = batchPaths(runsRoot);
    const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
    const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
    const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
    const loop = {
      ...queuedLoop(paths, prepared.id, item, 10),
      task: "New task",
      taskText: "New task",
      taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
      status: "queued",
      attempts: 1,
      stepsUsed: 1,
      remainingSteps: 9,
      workTree: recordedWorkTree(prepared, 1),
      taskReplacementStopped: true,
      workerRefusalTaskDigest: taskIdentityDigest(oldTask),
      pid: null,
      startTime: null,
    };
    const manifest = storedManifest(
      prepared,
      [1],
      fallbackWorkerModel === undefined ? {} : { fallbackWorkerModel },
      refusedInitial.length === 0 ? {} : { refusedWorkerModels: refusedInitial },
    );
    await createBatchStore(runsRoot, manifest, [loop]);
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
            result: { role: "worker", status: "error", refusedModel: "p/m1" },
          },
          { type: "action", action: { action: "abort", reason: "worker model refused" } },
          { type: "gate" },
        ],
        exitCode: 1,
      }),
    );
    await acquireClaim(runsRoot, prepared.repoKey, 1, {
      batchId: prepared.id,
      repo: prepared.repo,
      pid: process.pid,
    });
    const next = childDouble({ exitCode: 0, steps: 1 });
    try {
      const { summary } = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          spawn: next.spawn,
          installSignal: false,
          readProcessCommands: async () => [],
        },
      });
      expect(next.calls).toHaveLength(0);
      expect(summary.loops[0]).toMatchObject({
        status: "failed",
        reason: "worker-model-refused: p/m1",
      });
    } finally {
      await cleanupRepo();
    }
  },
);

// Requirement: a set-task during fallback reconciliation starts the replacement on the primary reviewer.
// Usefulness: a reserved fallback does not act before the new task refusal. Not redundant: no test covers same-run reservation.
test("a set-task during fallback reconciliation starts the replacement on the primary reviewer", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
  });
  const replacementRefused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
  });
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  const spawn = (options) => {
    if (refused.calls.length === 0) return refused.spawn(options);
    if (replacementRefused.calls.length === 0) return replacementRefused.spawn(options);
    return fallback.spawn(options);
  };
  let replaced = false;
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        reconcileLoop: async () => {
          if (!replaced) {
            replaced = true;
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
          }
          return { status: "resume", reason: null, pr: null };
        },
      },
    });
    expect(refused.calls).toHaveLength(1);
    expect(replacementRefused.calls).toHaveLength(1);
    expect(valueAfter(replacementRefused.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(replacementRefused.calls[0].args, "--reviewer")).not.toBe("claude");
    expect(fallback.calls).toHaveLength(1);
    expect(valueAfter(fallback.calls[0].args, "--reviewer")).toBe("claude");
    expect(summary.loops[0]).toMatchObject({
      status: "succeeded",
      attempts: 3,
      fallbackUsed: true,
    });
    expect((await readLoop(runsRoot, prepared.id, 1)).taskReplacementStopped).toBe(false);
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a replacement continues the fallback reviewer that ran for the former task.
// Usefulness: the transcript keeps that reviewer and blocks another fallback. Not redundant: no test covers this limit.
test("a replacement continues a fallback reviewer that ran for the former task", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    fallbackReviewer: "claude",
    fallbackReviewerModel: "claude-sonnet-5-5",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    fallbackUsed: true,
    fallbackReviewer: prepared.fallbackReviewer,
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1], {
    fallbackReviewer: prepared.fallbackReviewer,
  });
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: {
        orchestrator: { kind: "codex", model: null, effort: null },
        worker: { kind: "claude", model: null, effort: null },
        reviewer: { kind: "claude", model: "claude-sonnet-5-5", effort: null },
      },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: { role: "worker", status: "ok" },
        },
        { type: "action", action: { action: "run_reviewer" }, stepsUsed: 1 },
        {
          type: "result",
          role: "reviewer",
          stepsUsed: 2,
          result: { role: "reviewer", status: "error", refusal: "provider-safety" },
        },
        { type: "action", action: { action: "abort", reason: "the provider refused the review" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const refused = childDouble({
    exitCode: 1,
    steps: 1,
    reviewerRefusal: true,
    abort: "the provider refused the review",
  });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: refused.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(refused.calls).toHaveLength(1);
    expect(valueAfter(refused.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(refused.calls[0].args, "--reviewer")).toBe("claude");
    expect(summary.loops[0]).toMatchObject({
      status: "failed",
      reason: "aborted",
      attempts: 2,
      fallbackUsed: true,
    });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an old main work tree answer does not answer a replacement stop.
// Usefulness: a proven replacement needs its own stop answer. Not redundant: the kept-answer case covers a different task digest.
test("an old main work tree answer does not answer a replacement stop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const run = (child, { resume = true } = {}) =>
    runBatch({
      prepared: { ...prepared, resume },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        git: pushedGitReads(),
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
  try {
    const first = childDouble({
      exitCode: 1,
      steps: 3,
      abort: "The main work tree changed.",
      mainWorkTreeChanged: [".mcp.json"],
    });
    await run(first, { resume: false });
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({ status: "needs-owner", reason: "main-work-tree-changed" });
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const oldDigest = taskIdentityDigest(stopped);
    await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
      ...loop,
      task: "Replacement task",
      taskText: "Replacement task",
      taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
      taskReplacementStopped: true,
      workerRefusalTaskDigest: oldDigest,
      decisionAnswer: "resume",
    }));
    const fresh = childDouble({ exitCode: 0, steps: 1 });
    const { summary } = await run(fresh);
    expect(fresh.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({
      status: "needs-owner",
      reason: "main-work-tree-changed",
    });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: an answered replacement stop survives a held stop before the new task spawns.
// Usefulness: the replacement proof keeps the accepted main work tree answer. Not redundant: no other test resumes an answered replacement twice.
test("an answered replacement stop runs the new task after a held stop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const session = "11111111-2222-4333-8444-555555555555";
  const roles = {
    orchestrator: { kind: "claude", sessionId: session },
    worker: { kind: "codex" },
    reviewer: { kind: "codex" },
  };
  const run = (
    child,
    { resume = true, git = pushedGitReads(), readProcessCommands, ...deps } = {},
  ) =>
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
        readProcessCommands: readProcessCommands ?? (async () => []),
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
    const first = childDouble({
      exitCode: 1,
      steps: 3,
      abort: "The main work tree changed.",
      mainWorkTreeChanged: [".mcp.json"],
      roles,
    });
    await run(first, { resume: false });
    const original = await readLoop(runsRoot, prepared.id, 1);
    expect(original).toMatchObject({ status: "needs-owner", reason: "main-work-tree-changed" });
    await applyTaskControl({
      runsRoot,
      manifest: await readManifest(runsRoot, prepared.id),
      item: 1,
      request: {
        task: "New task",
        source: { kind: "inline", name: null, at: new Date().toISOString() },
      },
      initial: original,
      relaunch: true,
    });
    const stopped = childDouble();
    await run(stopped);
    expect(stopped.calls).toHaveLength(0);
    const fresh = await readLoop(runsRoot, prepared.id, 1);
    expect(fresh).toMatchObject({ status: "needs-owner", reason: "main-work-tree-changed" });
    await answer();
    const held = childDouble();
    await run(held, {
      readProcessCommands: async () => [{ pid: 4242, command: `claude --resume ${session}` }],
    });
    expect(held.calls).toHaveLength(0);
    const heldLoop = await readLoop(runsRoot, prepared.id, 1);
    expect(heldLoop).toMatchObject({
      status: "needs-owner",
      reason: "process 4242 holds a role session of this loop",
    });
    expect(heldLoop.taskReplacementStopped).toBe(true);
    await answer();
    const next = childDouble({ exitCode: 0, steps: 1 });
    const { summary } = await run(next);
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    expect((await readLoop(runsRoot, prepared.id, 1)).taskReplacementStopped).toBe(false);
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a replacement after no-route uses the transcript model when its fallback is refused at admission.
// Usefulness: a late fallback refusal still starts on a permitted model. Not redundant: non-replacement keeps the failure.
test("a replacement after a no-route fallback refusal starts on the transcript model", async () => {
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
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1], { fallbackWorkerModel: "p/m2" });
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", transient: "no-route" },
        },
        { type: "action", action: { action: "abort", reason: "no route to the worker model" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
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
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(next.calls[0].args, "--worker-model")).toBe("p/m1");
    expect((await readManifest(runsRoot, prepared.id)).refusedWorkerModels).toContain("p/m2");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a live finish replacement after no-route uses the transcript model when its fallback is refused at admission.
// Usefulness: the live finish path shares the replacement model rule. Not redundant: the resume path has a separate setup.
test("a live finish replacement after a no-route fallback refusal starts on the transcript model", async () => {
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
    await applyTaskControl({
      runsRoot,
      manifest: await readManifest(runsRoot, prepared.id),
      item: 1,
      request: {
        task: "Live new task",
        source: { kind: "inline", name: null, at: new Date().toISOString() },
      },
      initial: await readLoop(runsRoot, prepared.id, 1),
      relaunch: true,
    });
    first.pending[0].resolve({ exitCode: 1 });
    const { summary } = await run;
    expect(second.calls).toHaveLength(1);
    expect(valueAfter(second.calls[0].args, "--task")).toBe("Live new task");
    expect(valueAfter(second.calls[0].args, "--worker-model")).toBe("p/m1");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  } finally {
    for (const gate of first.pending) gate.resolve({ exitCode: 1 });
    await run.catch(() => {});
    await cleanupRepo();
  }
});

// Requirement: a replacement after an owner answer on no-route uses the usable fallback.
// Usefulness: the stop stays first and the replacement model rule runs after the answer. Not redundant: non-replacement keeps main.
test("a replacement after an owner answer on no-route uses the usable fallback", async () => {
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
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1], { fallbackWorkerModel: "p/m2" });
  await createBatchStore(runsRoot, manifest, [loop]);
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
            transient: "no-route",
            mainWorkTreeChanged: [".mcp.json"],
          },
        },
        { type: "action", action: { action: "abort", reason: "no route to the worker model" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const base = {
    ...fakeGitDeps,
    git: pushedGitReads(),
    notifier: noNotify,
    installSignal: false,
    readProcessCommands: async () => [],
  };
  try {
    const stopped = childDouble();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...base, spawn: stopped.spawn },
    });
    expect(stopped.calls).toHaveLength(0);
    const pending = await readLoop(runsRoot, prepared.id, 1);
    expect(pending).toMatchObject({ status: "needs-owner", reason: "main-work-tree-changed" });
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: pending.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const controller = new AbortController();
    const idle = childDouble();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...base,
        signal: controller.signal,
        reconcileLoop: async () => {
          controller.abort();
          return { status: "resume", reason: null, pr: null };
        },
        spawn: idle.spawn,
      },
    });
    expect(idle.calls).toHaveLength(0);
    const next = childDouble({ exitCode: 0, steps: 1 });
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...base, spawn: next.spawn },
    });
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
    expect(valueAfter(next.calls[0].args, "--worker-model")).toBe("p/m2");
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  } finally {
    await cleanupRepo();
  }
});

// Requirement: a replacement chooses its worker model for each remaining class result.
// Usefulness: the worker model table covers fallback, transcript, and failure outcomes. Not redundant: the point cases use other entry paths.
test.each([
  [
    "worker refusal fallback refused at admission",
    { role: "worker", status: "error", refusedModel: "p/m1" },
    "p/m2",
    [],
    ["p/m2"],
    null,
    "worker-model-refused: p/m1",
  ],
  [
    "no-route with no fallback",
    { role: "worker", status: "error", transient: "no-route" },
    undefined,
    [],
    [],
    "p/m1",
    null,
  ],
  [
    "no-route with a refused transcript model",
    { role: "worker", status: "error", transient: "no-route" },
    "p/m2",
    [],
    ["p/m2", "p/m1"],
    null,
    "aborted",
  ],
  [
    "no-route with no fallback and a refused transcript model",
    { role: "worker", status: "error", transient: "no-route" },
    undefined,
    ["p/m1"],
    [],
    null,
    "aborted",
  ],
  [
    "another cause with a refused transcript model",
    { role: "worker", status: "ok" },
    "p/m2",
    ["p/m1"],
    [],
    null,
    "aborted",
  ],
])(
  "a replacement result for %s",
  async (
    _name,
    result,
    fallbackWorkerModel,
    initialRefused,
    reconcileRefused,
    expectedModel,
    failure,
  ) => {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      ...(fallbackWorkerModel === undefined ? {} : { fallbackWorkerModel }),
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const paths = batchPaths(runsRoot);
    const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
    const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
    const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
    const loop = {
      ...queuedLoop(paths, prepared.id, item, 10),
      task: "New task",
      taskText: "New task",
      taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
      status: "queued",
      attempts: 1,
      stepsUsed: 1,
      remainingSteps: 9,
      workTree: recordedWorkTree(prepared, 1),
      taskReplacementStopped: true,
      workerRefusalTaskDigest: taskIdentityDigest(oldTask),
      pid: null,
      startTime: null,
    };
    const manifest = storedManifest(
      prepared,
      [1],
      fallbackWorkerModel === undefined ? {} : { fallbackWorkerModel },
      initialRefused.length === 0 ? {} : { refusedWorkerModels: initialRefused },
    );
    await createBatchStore(runsRoot, manifest, [loop]);
    await writeFile(
      loop.transcript,
      JSON.stringify({
        roles: { worker: { kind: "opencode", model: "p/m1", effort: null } },
        events: [
          { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
          { type: "result", role: "worker", stepsUsed: 1, result },
          { type: "action", action: { action: "abort", reason: "former stop" } },
          { type: "gate" },
        ],
        exitCode: 1,
      }),
    );
    await acquireClaim(runsRoot, prepared.repoKey, 1, {
      batchId: prepared.id,
      repo: prepared.repo,
      pid: process.pid,
    });
    const next = childDouble({ exitCode: 0, steps: 1 });
    try {
      const { summary } = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          reconcileLoop: async () => {
            if (reconcileRefused.length > 0) {
              await updateManifest(runsRoot, prepared.id, (value) => ({
                ...value,
                refusedWorkerModels: [...(value.refusedWorkerModels ?? []), ...reconcileRefused],
              }));
            }
            return { status: "resume", reason: null, pr: null };
          },
          notifier: noNotify,
          spawn: next.spawn,
          installSignal: false,
          readProcessCommands: async () => [],
        },
      });
      if (expectedModel === null) {
        expect(next.calls).toHaveLength(0);
        expect(summary.loops[0]).toMatchObject({ status: "failed", reason: failure });
      } else {
        expect(next.calls).toHaveLength(1);
        expect(valueAfter(next.calls[0].args, "--worker-model")).toBe(expectedModel);
        expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
      }
    } finally {
      await cleanupRepo();
    }
  },
);

// Requirement: a review-only replacement launches despite a refused worker model.
// Usefulness: review-only runs no worker turn. Not redundant: no existing test covers this refusal at resume and admission.
test.each([
  ["no refused worker model", [], []],
  ["a recorded refusal", ["p/m1"], []],
  ["a refusal at admission", [], ["p/m1"]],
])(
  "a review-only replacement launches with %s",
  async (_name, initialRefused, reconcileRefused) => {
    const repo = await batchRepo();
    const prepared = await preparedFor(repo, [1], {
      loops: 1,
      worker: "opencode",
      workerModel: "p/m1",
      fallbackWorkerModel: "p/m2",
    });
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const paths = batchPaths(runsRoot);
    const item = { kind: "issue", number: 1, key: 1, mode: "review-only", task: null };
    const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
    const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
    const loop = {
      ...queuedLoop(paths, prepared.id, item, 10),
      mode: "review-only",
      task: "New task",
      taskText: "New task",
      taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
      status: "queued",
      attempts: 1,
      stepsUsed: 1,
      remainingSteps: 9,
      workTree: recordedWorkTree(prepared, 1),
      taskReplacementStopped: true,
      workerRefusalTaskDigest: taskIdentityDigest(oldTask),
      pid: null,
      startTime: null,
    };
    const manifest = storedManifest(
      prepared,
      [1],
      { fallbackWorkerModel: "p/m2" },
      initialRefused.length === 0 ? {} : { refusedWorkerModels: initialRefused },
    );
    await createBatchStore(runsRoot, manifest, [loop]);
    await writeFile(
      loop.transcript,
      JSON.stringify({
        roles: { worker: { kind: "opencode", model: "p/m1", effort: null } },
        events: [
          { type: "action", action: { action: "run_reviewer" }, stepsUsed: 0 },
          {
            type: "result",
            role: "reviewer",
            stepsUsed: 1,
            result: { role: "reviewer", status: "error", refusal: "provider-safety" },
          },
          {
            type: "action",
            action: { action: "abort", reason: "the provider refused the review" },
          },
          { type: "gate" },
        ],
        exitCode: 1,
      }),
    );
    await acquireClaim(runsRoot, prepared.repoKey, 1, {
      batchId: prepared.id,
      repo: prepared.repo,
      pid: process.pid,
    });
    const lines = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const next = childDouble({ exitCode: 0, steps: 1 });
    try {
      const { summary } = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          reconcileLoop: async () => {
            if (reconcileRefused.length > 0) {
              await updateManifest(runsRoot, prepared.id, (value) => ({
                ...value,
                refusedWorkerModels: [...(value.refusedWorkerModels ?? []), ...reconcileRefused],
              }));
            }
            return { status: "resume", reason: null, pr: null };
          },
          notifier: noNotify,
          spawn: next.spawn,
          installSignal: false,
          readProcessCommands: async () => [],
        },
      });
      expect(next.calls).toHaveLength(1);
      expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
      expect(valueAfter(next.calls[0].args, "--worker-model")).toBe("p/m1");
      expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
      expect(lines.some((line) => line.includes("continuing with the"))).toBe(false);
    } finally {
      spy.mockRestore();
      await cleanupRepo();
    }
  },
);

// Requirement: a replacement fallback launch reports its admitted fallback worker model.
// Usefulness: the progress line names the final model after admission. Not redundant: no test checks replacement progress output.
test("a replacement fallback launch reports the admitted fallback worker model", async () => {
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
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1], { fallbackWorkerModel: "p/m2" });
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const lines = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(1);
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    expect(
      lines.some(
        (line) =>
          line.includes("issue 1:") &&
          line.includes("continuing with the fallback worker model p/m2"),
      ),
    ).toBe(true);
  } finally {
    spy.mockRestore();
    await cleanupRepo();
  }
});

// Requirement: a replacement with a late fallback refusal reports the admitted model.
// Usefulness: the line names p/m1 or the CLI default label. Not redundant: the fallback progress case names p/m2.
test.each([
  ["admitted p/m1", "p/m1", "p/m1"],
  ["the CLI default label", null, "the CLI default (null)"],
])("a replacement with a late fallback refusal reports %s", async (_name, model, label) => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    loops: 1,
    worker: "opencode",
    workerModel: model,
    fallbackWorkerModel: "p/m2",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
  const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    task: "New task",
    taskText: "New task",
    taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
    status: "queued",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    taskReplacementStopped: true,
    workerRefusalTaskDigest: taskIdentityDigest(oldTask),
    pid: null,
    startTime: null,
  };
  const manifest = storedManifest(prepared, [1], { fallbackWorkerModel: "p/m2" });
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      roles: { worker: { kind: "opencode", model, effort: null } },
      events: [
        { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
        {
          type: "result",
          role: "worker",
          stepsUsed: 1,
          result: { role: "worker", status: "error", transient: "no-route" },
        },
        { type: "action", action: { action: "abort", reason: "no route to the worker model" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const lines = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  const next = childDouble({ exitCode: 0, steps: 1 });
  try {
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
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
        spawn: next.spawn,
        installSignal: false,
        readProcessCommands: async () => [],
      },
    });
    expect(next.calls).toHaveLength(1);
    expect(valueAfter(next.calls[0].args, "--worker-model")).toBe(model);
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    expect(
      lines.some(
        (line) =>
          line.includes("issue 1:") && line.includes("continuing with the worker model " + label),
      ),
    ).toBe(true);
    expect(
      lines.some(
        (line) =>
          line.includes("issue 1:") &&
          line.includes("continuing with the") &&
          line.includes("worker model p/m2"),
      ),
    ).toBe(false);
  } finally {
    spy.mockRestore();
    await cleanupRepo();
  }
});

// Requirement: a replacement with a declared pull request keeps its result with and without a worker refusal.
// Usefulness: declared PR loops follow the same model rule. Not redundant: no new replacement test sets a declared pull request.
test.each([
  ["with a refused worker model", ["p/m1"], false],
  ["without a refused worker model", [], true],
])(
  "a replacement with a declared pull request launches %s",
  async (_name, initialRefused, launches) => {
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
    const oldSource = { kind: "inline", name: null, at: "2026-12-26T00:00:00.000Z" };
    const oldTask = { task: "Old task", taskText: "Old task", taskSource: oldSource };
    const loop = {
      ...queuedLoop(paths, prepared.id, item, 10),
      task: "New task",
      taskText: "New task",
      taskSource: { kind: "inline", name: null, at: "2026-12-27T00:00:00.000Z" },
      status: "queued",
      attempts: 1,
      stepsUsed: 1,
      remainingSteps: 9,
      workTree: recordedWorkTree(prepared, 1),
      pr: 42,
      taskReplacementStopped: true,
      workerRefusalTaskDigest: taskIdentityDigest(oldTask),
      pid: null,
      startTime: null,
    };
    const manifest = storedManifest(
      prepared,
      [1],
      { fallbackWorkerModel: "p/m2" },
      initialRefused.length === 0 ? {} : { refusedWorkerModels: initialRefused },
    );
    await createBatchStore(runsRoot, manifest, [loop]);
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
            result: { role: "worker", status: "ok" },
          },
          { type: "pr-declared", pr: 42 },
          { type: "action", action: { action: "abort", reason: "former stop" } },
          { type: "gate" },
        ],
        exitCode: 1,
      }),
    );
    await acquireClaim(runsRoot, prepared.repoKey, 1, {
      batchId: prepared.id,
      repo: prepared.repo,
      pid: process.pid,
    });
    const next = childDouble({ exitCode: 0, steps: 1, pr: 42 });
    try {
      const { summary } = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          reconcileLoop: async () => ({ status: "resume", reason: null, pr: 42 }),
          notifier: noNotify,
          spawn: next.spawn,
          installSignal: false,
          readProcessCommands: async () => [],
        },
      });
      if (launches) {
        expect(next.calls).toHaveLength(1);
        expect(valueAfter(next.calls[0].args, "--task")).toBe("New task");
        expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2, pr: 42 });
      } else {
        expect(next.calls).toHaveLength(0);
        expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "aborted" });
      }
    } finally {
      await cleanupRepo();
    }
  },
);

// Requirement: a cancel during admission claim read keeps worker-refusal fallback continuation (issue #2683).
test.each([
  ["owned claim", "owned"],
  ["thrown claim read", "throw"],
])("a cancel during admission claim read with %s keeps continuation", async (_name, mode) => {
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
  const manifest = storedManifest(
    prepared,
    [1],
    { fallbackWorkerModel: "p/m2" },
    { refusedWorkerModels: ["p/m1"] },
  );
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "running",
    attempts: 1,
    stepsUsed: 1,
    remainingSteps: 9,
    workTree: recordedWorkTree(prepared, 1),
    task: "Work 1",
    pid: null,
    startTime: null,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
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
          result: { role: "worker", status: "error", refusedModel: "p/m1" },
        },
        { type: "action", action: { action: "abort", reason: "worker model refused" } },
        { type: "gate" },
      ],
      exitCode: 1,
    }),
  );
  await acquireClaim(runsRoot, prepared.repoKey, 1, {
    batchId: prepared.id,
    repo: prepared.repo,
    pid: process.pid,
  });
  const fallback = childDouble({ exitCode: 0, steps: 1 });
  const controller = new AbortController();
  let armed = false;
  try {
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop: async () => ({ status: "resume", reason: null, pr: null }),
        beforeKeptEditsAdmission: async () => {
          armed = true;
        },
        readClaim: async (...args) => {
          if (armed) {
            armed = false;
            controller.abort();
            if (mode === "throw") throw new Error("claim read failed");
          }
          return readClaim(...args);
        },
        notifier: noNotify,
        spawn: fallback.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    const current = await readLoop(runsRoot, prepared.id, 1);
    expect(fallback.calls).toHaveLength(0);
    expect(current.attempts).toBe(1);
    expect(current.status).not.toBe("needs-owner");
    expect((await stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).isFile()).toBe(true);
  } finally {
    await cleanupRepo(repo);
  }
});
