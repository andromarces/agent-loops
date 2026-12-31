import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, vi } from "vite-plus/test";
import { runBatchMain } from "../../src/batch/cli.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import {
  applyStopControl,
  applyTaskControl,
  createControlRequest,
  readControlRequest,
  removeControlRequest,
  withControlGate,
} from "../../src/batch/controls.mjs";
import {
  createDecision,
  answerDecision,
  readDecision,
  resumeAdviceOf,
} from "../../src/batch/decisions.mjs";
import { queuedLoop } from "../../src/batch/loop-records.mjs";
import { readTranscript } from "../../src/batch/steps.mjs";
import {
  acquireClaim,
  batchPaths,
  createBatchStore,
  readLoop,
  readManifest,
  readStoreText,
  releaseClaim,
  updateLoop,
} from "../../src/batch/store.mjs";
import { releaseOwnedLock, tryStateLock } from "../../src/lib/state-lock.mjs";
import { createLoopWorkTree, git } from "../../src/batch/git.mjs";
import { reconcileLoop } from "../../src/batch/reconcile.mjs";
import { staleClaimRule } from "../../src/batch/launch.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { setLogsToStderr } from "../../src/lib/log.mjs";
import { pollUntil } from "../wait-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";
import {
  batchRepo,
  childDouble,
  cleanupRepo,
  deferred,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
  pushLoop,
  waitForLaunch,
  waitForRunningChild,
  waitForStatus,
} from "./supervisor-helpers.mjs";

// The store read retry is exercised by failing one real read. Every other file system call stays
// the real one.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readFile: vi.fn(async (...args) => await actual.readFile(...args)),
  };
});

async function runQuiet(argv, options) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runBatchMain(argv, options);
    return {
      code,
      out: log.mock.calls.map((call) => call.join(" ")).join("\n"),
      err: error.mock.calls.map((call) => call.join(" ")).join("\n"),
    };
  } finally {
    log.mockRestore();
    error.mockRestore();
    setLogsToStderr(false);
  }
}

// Hides untracked files from the shared repository status read and returns a restore for finally.
async function hideUntracked(workTree) {
  const previous = await git(["config", "--get", "status.showUntrackedFiles"], workTree);
  await git(["config", "status.showUntrackedFiles", "no"], workTree);
  return async () => {
    if (previous.exitCode === 0) {
      await git(["config", "status.showUntrackedFiles", previous.stdout], workTree);
    } else {
      await git(["config", "--unset-all", "status.showUntrackedFiles"], workTree);
    }
  };
}

async function withRunsRoot(runsRoot, fn) {
  const previous = process.env.AGENT_LOOP_RUNS_ROOT;
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOOP_RUNS_ROOT;
    else process.env.AGENT_LOOP_RUNS_ROOT = previous;
  }
}

const taskOf = (call) => call.args[call.args.indexOf("--task") + 1];
const byIssue = (child, issue) => child.calls.filter((call) => call.cwd.endsWith(`issue-${issue}`));

class DeadlineError extends Error {}

// One deadline for a changed case. It starts at the trigger, and every later read checks it before
// it starts. A timeout names the phase and the last checkpoint status that the case observed.
function createDeadline(budget, label) {
  const end = performance.now() + budget;
  const state = { phase: "trigger", last: null };
  const message = () =>
    `the ${label} case passed its ${budget} ms deadline in the ${state.phase} phase (last status ${state.last?.status ?? "missing"})`;
  async function wait(promise, phase) {
    state.phase = phase;
    // A late rejection stays handled when the deadline abandons the wait. Attach it before the
    // deadline check so a check that throws cannot leave this promise unhandled.
    promise.catch(() => {});
    if (performance.now() >= end) throw new DeadlineError(message());
    let timer;
    try {
      const result = await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new DeadlineError(message())), end - performance.now());
        }),
      ]);
      if (performance.now() >= end) throw new DeadlineError(message());
      return result;
    } catch (error) {
      if (performance.now() >= end) throw new DeadlineError(message());
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  function readNow(read) {
    return Promise.resolve().then(() => {
      if (performance.now() >= end) throw new DeadlineError(message());
      return read();
    });
  }
  return {
    note(loop) {
      state.last = loop;
    },
    wait,
    read(phase, read) {
      state.phase = phase;
      if (performance.now() >= end) return Promise.reject(new DeadlineError(message()));
      return wait(readNow(read), phase);
    },
    async poll(phase, read, ready) {
      for (;;) {
        state.phase = phase;
        if (performance.now() >= end) throw new DeadlineError(message());
        const value = await wait(readNow(read), phase);
        state.last = value;
        if (ready(value)) return value;
        const remaining = end - performance.now();
        if (remaining <= 0) throw new DeadlineError(message());
        await delay(Math.min(25, remaining));
      }
    },
  };
}

async function captureError(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

// Usefulness: a stop ends only the named running loop, records the reason and kept claim, and the
// other loop still reaches its own success. Not redundant: no other test stops one loop of two.
test("batch stop stops one running loop and leaves the other running", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 2 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    await waitForLaunch(child, 1);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1"]),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain('"status": "requested"');
    const stopped = await waitForStatus(runsRoot, prepared.id, 1, "stopped");
    expect(stopped.reason).toBe("stopped by owner");
    expect(stopped.claimState).toBe("kept");
    expect((await readLoop(runsRoot, prepared.id, 2)).status).toBe("running");
    expect((await stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).isFile()).toBe(true);
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(0);
    expect(summary.status).toBe("completed");
    expect(summary.loops.find((loop) => loop.issue === 1)).toMatchObject({
      status: "stopped",
      reason: "stopped by owner",
      claimState: "kept",
    });
    expect(summary.loops.find((loop) => loop.issue === 2).status).toBe("succeeded");
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: --release-claim removes the local claim of the stopped loop while the work tree and
// branch stay recorded. Not redundant: the default keep path is a different claim outcome.
test("batch stop can release the claim of the stopped loop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(0);
    const stopped = await waitForStatus(runsRoot, prepared.id, 1, "stopped");
    expect(stopped.claimState).toBe("released");
    expect(stopped.workTree.path).toBe(join(prepared.workTreeRoot, "issue-1"));
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: stopping a queued loop marks it stopped so it never launches when a slot frees.
// Not redundant: the running stop case does not cover the no-child queue path.
test("batch stop marks a queued loop stopped before it launches", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "2"]),
    );
    expect(result.code).toBe(0);
    const queuedStop = await waitForStatus(runsRoot, prepared.id, 2, "stopped");
    expect(queuedStop.reason).toBe("stopped by owner");
    child.pending[0].resolve({ exitCode: 0 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(0);
    expect(summary.loops.find((loop) => loop.issue === 2)).toMatchObject({
      status: "stopped",
      reason: "stopped by owner",
    });
    expect(byIssue(child, 2)).toHaveLength(0);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a queued loop's task text can be replaced before launch, and batch status shows the
// source. Not redundant: it covers the no-child control path and the stored source field.
test("batch set-task replaces a queued task text and status shows the source", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet([
        "set-task",
        "--batch",
        prepared.id,
        "--item",
        "2",
        "--task",
        "Work on the replacement text.",
      ]),
    );
    expect(result.code).toBe(0);
    await pollUntil(async () => {
      const loop = await readLoop(runsRoot, prepared.id, 2);
      return loop?.taskText === "Work on the replacement text." ? loop : undefined;
    }, 10_000);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    const queued = status.loops.find((loop) => loop.issue === 2);
    expect(queued.taskText).toBe("Work on the replacement text.");
    expect(queued.taskSource).toMatchObject({ kind: "inline", name: null });
    expect(typeof queued.taskSource.at).toBe("string");
    child.pending[0].resolve({ exitCode: 0 });
    await waitForLaunch(child, 1);
    expect(taskOf(child.calls[1])).toBe("Work on the replacement text.");
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: replacing a running loop's task stops only that child and relaunches it with the new
// text, while the other loop keeps running. Not redundant: it covers the live-child path.
test("batch set-task replaces a running task and leaves the other loop running", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 2 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    await waitForLaunch(child, 1);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet([
        "set-task",
        "--batch",
        prepared.id,
        "--item",
        "1",
        "--task",
        "Work on the running replacement.",
      ]),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain('"status": "requested"');
    const relaunch = await pollUntil(() => byIssue(child, 1)[1], 10_000);
    expect(taskOf(relaunch)).toBe("Work on the running replacement.");
    expect(byIssue(child, 2)).toHaveLength(1);
    expect((await readLoop(runsRoot, prepared.id, 2)).status).toBe("running");
    expect(byIssue(child, 2)[0].gate === null).toBe(false);
    child.pending[1].resolve({ exitCode: 0 });
    child.pending[2].resolve({ exitCode: 0 });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a task replaced during the first attempt, before the loop's first push, resumes on
// the next launch with the replacement text. Not redundant: it covers the set-task path with an
// attempt, no pull request, and an absent remote branch.
test("a set-task replacement before the first push resumes the loop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        createWorkTree: createLoopWorkTree,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet([
        "set-task",
        "--batch",
        prepared.id,
        "--item",
        "1",
        "--task",
        "Replacement before the first push.",
      ]),
    );
    expect(result.code).toBe(0);
    const relaunch = await waitForLaunch(child, 1);
    expect(taskOf(relaunch)).toBe("Replacement before the first push.");
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      attempts: 2,
      pr: null,
      status: "running",
    });
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(0);
    expect(summary.loops[0]).toMatchObject({ status: "succeeded", attempts: 2, pr: null });
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Requirement: a relaunch inside batch start checks the held session and fails closed on unread roles (issue #2683). Other tests enter through batch resume.
test.each([
  ["a live holder", false, "process 4242 holds a role session of this loop"],
  ["an unreadable transcript", true, "the held session check could not run"],
])("%s stops the relaunch of a replaced task before its attempt", async (_, unreadable, reason) => {
  const session = "11111111-2222-4333-8444-555555555555";
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({
    hold: true,
    roles: {
      orchestrator: { kind: "codex" },
      worker: { kind: "claude", sessionId: session },
      reviewer: { kind: "codex" },
    },
  });
  let broken = false;
  const deps = {
    ...fakeGitDeps,
    createWorkTree: createLoopWorkTree,
    notifier: noNotify,
    installSignal: false,
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...deps,
        spawn: child.spawn,
        // The relaunch reads the transcript directly after this reconciliation.
        reconcileLoop: async (input) => {
          const decision = await reconcileLoop(input);
          broken = unreadable;
          return decision;
        },
        readTranscript: async (file) => {
          if (broken) throw new Error("the read failed");
          return readFile(file, "utf8");
        },
        readProcessCommands: async () => [{ pid: 4242, command: `claude --resume ${session}` }],
      },
    });
    await waitForLaunch(child, 0);
    const replaced = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "The replacement."]),
    );
    expect(replaced.code).toBe(0);
    await run;
    expect(child.calls).toHaveLength(1);
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped).toMatchObject({ status: "needs-owner", reason, attempts: 1 });
    expect((await stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).isFile()).toBe(true);
    const { decision } = await readDecision(runsRoot, prepared.id, stopped.decision);
    if (unreadable) {
      expect(resumeAdviceOf(reason, stopped, { evidence: decision.evidence }).step).toContain(
        stopped.transcript,
      );
    }

    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: stopped.decision,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    const resumed = childDouble();
    await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...deps, reconcileLoop, spawn: resumed.spawn, readProcessCommands: async () => [] },
    });
    expect(resumed.calls).toHaveLength(1);
    expect(taskOf(resumed.calls[0])).toBe("The replacement.");
    expect((await readLoop(runsRoot, prepared.id, 1)).attempts).toBe(2);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a set-task replacement that stops a worker turn with uncommitted edits relaunches
// the loop with the new task and keeps the edits. Not redundant: it covers the dirty work tree
// that the clean clause refused.
test("a set-task replacement during a dirty worker turn resumes with the edits", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const workTree = join(prepared.workTreeRoot, "issue-1");
  const edited = join(workTree, "worker-edit.txt");
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        createWorkTree: createLoopWorkTree,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    await waitForLaunch(child, 0);
    await writeFile(edited, "edit from the stopped turn\n");
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet([
        "set-task",
        "--batch",
        prepared.id,
        "--item",
        "1",
        "--task",
        "Replacement after a dirty turn.",
      ]),
    );
    expect(result.code).toBe(0);
    const relaunch = await waitForLaunch(child, 1);
    expect(taskOf(relaunch)).toBe("Replacement after a dirty turn.");
    expect(relaunch.args).toContain("--worker-note");
    expect(relaunch.args[relaunch.args.indexOf("--worker-note") + 1]).toContain(
      "uncommitted edits from a turn under the replaced task",
    );
    expect(await readFile(edited, "utf8")).toBe("edit from the stopped turn\n");
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      attempts: 2,
      pr: null,
      status: "running",
      decision: null,
      taskReplacementStopped: false,
    });
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a pushed branch whose only edits are untracked gets the warning even when the
// repository hides untracked files from the plain status read. Not redundant: the absent-branch
// case already reports untracked files.
test("a pushed branch with hidden untracked edits still gets the warning", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const workTree = join(prepared.workTreeRoot, "issue-1");
  const edited = join(workTree, "hidden-worker-edit.txt");
  let restoreConfig = null;
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        createWorkTree: createLoopWorkTree,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    await waitForLaunch(child, 0);
    await pushLoop(prepared, 1);
    restoreConfig = await hideUntracked(workTree);
    await writeFile(edited, "edit from the stopped turn\n");
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet([
        "set-task",
        "--batch",
        prepared.id,
        "--item",
        "1",
        "--task",
        "Replacement after a hidden dirty turn.",
      ]),
    );
    expect(result.code).toBe(0);
    const relaunch = await waitForLaunch(child, 1);
    expect(relaunch.args).toContain("--worker-note");
    expect(relaunch.args[relaunch.args.indexOf("--worker-note") + 1]).toContain(
      "uncommitted edits from a turn under the replaced task",
    );
    expect(await readFile(edited, "utf8")).toBe("edit from the stopped turn\n");
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    if (restoreConfig !== null) await restoreConfig();
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: an issue loop with an open matching pull request gets the warning on a pushed
// branch even when the only edits are untracked and the plain status read hides them. Not
// redundant: it covers the open-pull-request resume path.
test("an issue loop with an open pull request gets the note", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const workTree = join(prepared.workTreeRoot, "issue-1");
  const edited = join(workTree, "open-pr-edit.txt");
  const pulls = [];
  let restoreConfig = null;
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ pulls }),
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        createWorkTree: createLoopWorkTree,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    await waitForLaunch(child, 0);
    const baseCommit = (await git(["rev-parse", "HEAD"], workTree)).stdout;
    pulls.push({
      number: 5,
      state: "OPEN",
      headRefOid: baseCommit,
      isCrossRepository: false,
      baseRefName: prepared.base,
      mergeCommit: null,
    });
    await pushLoop(prepared, 1);
    restoreConfig = await hideUntracked(workTree);
    await writeFile(edited, "edit from the stopped turn\n");
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet([
        "set-task",
        "--batch",
        prepared.id,
        "--item",
        "1",
        "--task",
        "Replacement after an open PR turn.",
      ]),
    );
    expect(result.code).toBe(0);
    const relaunch = await waitForLaunch(child, 1);
    expect(relaunch.args).toContain("--worker-note");
    expect(relaunch.args[relaunch.args.indexOf("--worker-note") + 1]).toContain(
      "uncommitted edits from a turn under the replaced task",
    );
    expect(relaunch.args[relaunch.args.indexOf("--pr") + 1]).toBe("5");
    expect(await readFile(edited, "utf8")).toBe("edit from the stopped turn\n");
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    if (restoreConfig !== null) await restoreConfig();
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a pull request batch item gets the note on a resume even when the only edits are
// untracked and the plain status read hides them. Not redundant: it covers the pull request item
// path through the shared warning.
test("a pull request batch item gets the note on resume", async () => {
  const repo = await batchRepo();
  const item = {
    kind: "pr",
    number: 7,
    key: "pr-7",
    mode: "review-first",
    task: null,
    head: null,
    headRefName: "feature",
  };
  const prepared = await preparedFor(repo, ["pr-7"], { items: [item] });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const workTree = await createLoopWorkTree({
    repo: prepared.repo,
    base: prepared.base,
    workTree: join(prepared.workTreeRoot, "pr-7"),
    branch: "feature",
  });
  const baseCommit = workTree.base;
  await git(["push", "-u", "origin", "feature"], workTree.path);
  const restoreConfig = await hideUntracked(workTree.path);
  await writeFile(join(workTree.path, "pr-edit.txt"), "edit from the stopped turn\n");
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: ["pr-7"],
    items: [{ ...item, head: baseCommit }],
    status: "running",
    createdAt: new Date().toISOString(),
    settings: { loops: 1, maxSteps: 10 },
  };
  const loop = {
    ...queuedLoop(paths, prepared.id, manifest.items[0], 10),
    status: "queued",
    attempts: 1,
    taskReplacementStopped: true,
    taskText: "Replacement PR task.",
    task: "Replacement PR task.",
    workTree,
    pr: 7,
    head: baseCommit,
    headRefName: "feature",
  };
  const gh = async (args) => {
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.includes("state,headRefOid,headRefName,isCrossRepository")
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({
          state: "OPEN",
          headRefOid: baseCommit,
          headRefName: "feature",
          isCrossRepository: false,
        }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: "[]", stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({ state: "OPEN", closedByPullRequestsReferences: [] }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  try {
    await createBatchStore(runsRoot, manifest, [loop]);
    await acquireClaim(runsRoot, prepared.repoKey, "pr-7", {
      batchId: prepared.id,
      repo: prepared.repo,
      workTree: prepared.workTreeRoot,
      pid: process.pid,
    });
    await writeFile(
      paths.transcript(prepared.id, "pr-7"),
      JSON.stringify({
        events: [
          { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
          { type: "result", role: "worker", stepsUsed: 1 },
          { type: "pr-declared", pr: 7 },
          { type: "gate" },
        ],
        exitCode: 130,
      }),
    );
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        createWorkTree: createLoopWorkTree,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    const launched = await waitForLaunch(child, 0);
    expect(launched.args).toContain("--worker-note");
    expect(launched.args[launched.args.indexOf("--worker-note") + 1]).toContain(
      "uncommitted edits from a turn under the replaced task",
    );
    expect(launched.args[launched.args.indexOf("--pr") + 1]).toBe("7");
    const { exitCode } = await resumed;
    expect(exitCode).toBe(0);
  } finally {
    await restoreConfig();
    await cleanupRepo(repo);
  }
});

// Usefulness: a review-only pull request item stopped by a task replacement resumes and launches
// without the worker note, because review-only runs no worker turn.
test("a review-only pull request item resumes without the note", async () => {
  const repo = await batchRepo();
  const item = {
    kind: "pr",
    number: 8,
    key: "pr-8",
    mode: "review-only",
    task: null,
    head: null,
    headRefName: "review-feature",
  };
  const prepared = await preparedFor(repo, ["pr-8"], { items: [item] });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const workTree = await createLoopWorkTree({
    repo: prepared.repo,
    base: prepared.base,
    workTree: join(prepared.workTreeRoot, "pr-8"),
    branch: "review-feature",
  });
  const baseCommit = workTree.base;
  const restoreConfig = await hideUntracked(workTree.path);
  await writeFile(join(workTree.path, "review-output.txt"), "setup output\n");
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: ["pr-8"],
    items: [{ ...item, head: baseCommit }],
    status: "running",
    createdAt: new Date().toISOString(),
    settings: { loops: 1, maxSteps: 10 },
  };
  const loop = {
    ...queuedLoop(paths, prepared.id, manifest.items[0], 10),
    status: "queued",
    attempts: 1,
    taskReplacementStopped: true,
    taskText: "Replacement review task.",
    task: "Replacement review task.",
    workTree,
    pr: 8,
    head: baseCommit,
    headRefName: "review-feature",
  };
  const gh = async (args) => {
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.includes("state,headRefOid,headRefName,isCrossRepository")
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({
          state: "OPEN",
          headRefOid: baseCommit,
          headRefName: "review-feature",
          isCrossRepository: false,
        }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: "[]", stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({ state: "OPEN", closedByPullRequestsReferences: [] }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  try {
    await createBatchStore(runsRoot, manifest, [loop]);
    await acquireClaim(runsRoot, prepared.repoKey, "pr-8", {
      batchId: prepared.id,
      repo: prepared.repo,
      workTree: prepared.workTreeRoot,
      pid: process.pid,
    });
    await writeFile(
      paths.transcript(prepared.id, "pr-8"),
      JSON.stringify({
        events: [
          { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
          { type: "result", role: "worker", stepsUsed: 1 },
          { type: "gate" },
        ],
        exitCode: 130,
      }),
    );
    const child = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        createWorkTree: createLoopWorkTree,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
      },
    });
    const launched = await waitForLaunch(child, 0);
    expect(launched.args).not.toContain("--worker-note");
    expect(launched.args[launched.args.indexOf("--mode") + 1]).toBe("review-only");
    const { exitCode } = await resumed;
    expect(exitCode).toBe(0);
  } finally {
    await restoreConfig();
    await cleanupRepo(repo);
  }
});

// Usefulness: a fresh batch resume after the supervisor stopped with a queued dirty replaced loop
// keeps the edits and passes the uncommitted-edits note to the new attempt. Not redundant: the
// original supervisor relaunch is a different path.
test("a fresh batch resume keeps the note for a dirty replaced loop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  const workTree = join(prepared.workTreeRoot, "issue-1");
  const edited = join(workTree, "worker-edit.txt");
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        createWorkTree: createLoopWorkTree,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
        afterTaskReplacementQueued: async () => {
          controller.abort();
        },
      },
    });
    await waitForLaunch(child, 0);
    await writeFile(edited, "edit from the stopped turn\n");
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet([
        "set-task",
        "--batch",
        prepared.id,
        "--item",
        "1",
        "--task",
        "Replacement after a dirty turn.",
      ]),
    );
    expect(result.code).toBe(0);
    await run;
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("queued");
    const resumedChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        reconcileLoop,
        createWorkTree: createLoopWorkTree,
        notifier: noNotify,
        spawn: resumedChild.spawn,
        installSignal: false,
      },
    });
    const relaunch = await waitForLaunch(resumedChild, 0);
    expect(relaunch.args[relaunch.args.indexOf("--task") + 1]).toBe(
      "Replacement after a dirty turn.",
    );
    expect(relaunch.args).toContain("--worker-note");
    expect(relaunch.args[relaunch.args.indexOf("--worker-note") + 1]).toContain(
      "uncommitted edits from a turn under the replaced task",
    );
    expect(await readFile(edited, "utf8")).toBe("edit from the stopped turn\n");
    const { exitCode } = await resumed;
    expect(exitCode).toBe(0);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a replaced task text survives an interrupted batch and a resume uses it instead of
// the frozen start text. Not redundant: it covers the persistence requirement.
test("a replaced task text persists across batch resume", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 1 });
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
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet([
        "set-task",
        "--batch",
        prepared.id,
        "--item",
        "2",
        "--task",
        "Persisted replacement task.",
      ]),
    );
    expect(result.code).toBe(0);
    await pollUntil(async () => {
      const loop = await readLoop(runsRoot, prepared.id, 2);
      return loop?.taskText === "Persisted replacement task." ? loop : undefined;
    }, 10_000);
    controller.abort();
    await run;
    expect((await readLoop(runsRoot, prepared.id, 2)).taskText).toBe("Persisted replacement task.");
    const resumedChild = childDouble();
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
    const launched = byIssue(resumedChild, 2);
    expect(launched).toHaveLength(1);
    expect(taskOf(launched[0])).toBe("Persisted replacement task.");
    expect(resumed.exitCode).toBe(0);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a task file replacement records the file source and its base name, without a
// machine-specific path. Not redundant: it covers the file source kind beside the inline case.
test("batch set-task records the source of a task file", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const taskFile = join(prepared.workTreeRoot, "replacement-task.txt");
  const child = childDouble({ hold: true });
  try {
    await writeFile(taskFile, "Work on the file replacement.");
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "2", "--task-file", taskFile]),
    );
    expect(result.code).toBe(0);
    await pollUntil(async () => {
      const loop = await readLoop(runsRoot, prepared.id, 2);
      return loop?.taskSource?.name === "replacement-task.txt" ? loop : undefined;
    }, 10_000);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    const queued = status.loops.find((loop) => loop.issue === 2);
    expect(queued.taskSource).toMatchObject({ kind: "file", name: "replacement-task.txt" });
    expect(queued.taskSource.at).not.toContain(prepared.workTreeRoot);
    child.pending[0].resolve({ exitCode: 0 });
    await waitForLaunch(child, 1);
    expect(taskOf(child.calls[1])).toBe("Work on the file replacement.");
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: the stop and set-task flags refuse a conflicting or missing value before any write.
// Not redundant: the command surface has its own refusals.
test("batch stop and set-task refuse conflicting or missing flags", async () => {
  const runsRoot = join(await batchRepo().then((repo) => repo.main), "runs");
  expect(
    (
      await withRunsRoot(runsRoot, () =>
        runQuiet(["stop", "--batch", "b", "--item", "1", "--keep-claim", "--release-claim"]),
      )
    ).code,
  ).toBe(2);
  expect((await withRunsRoot(runsRoot, () => runQuiet(["stop", "--batch", "b"]))).code).toBe(2);
  expect(
    (await withRunsRoot(runsRoot, () => runQuiet(["set-task", "--batch", "b", "--item", "1"])))
      .code,
  ).toBe(2);
  expect(
    (
      await withRunsRoot(runsRoot, () =>
        runQuiet(["set-task", "--batch", "b", "--item", "1", "--task", "a", "--task-file", "f"]),
      )
    ).code,
  ).toBe(2);
  expect(
    (
      await withRunsRoot(runsRoot, () =>
        runQuiet(["set-task", "--batch", "b", "--item", "1", "--task", "   "]),
      )
    ).code,
  ).toBe(2);
});

// Usefulness: a stop at the setup boundary writes only the control file while the supervisor is
// live; the supervisor stops the loop and releases its claim before any child starts.
test("batch stop at the setup boundary releases the claim and starts no child", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1, setupCmd: "hold-setup" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  let beginSetup;
  const setupStarted = new Promise((resolve) => (beginSetup = resolve));
  let releaseSetup;
  const setupGate = new Promise((resolve) => (releaseSetup = resolve));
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
        execBounded: async () => {
          beginSetup();
          await setupGate;
          return { exitCode: 0 };
        },
      },
    });
    await setupStarted;
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain('"status": "requested"');
    releaseSetup();
    const stopped = await waitForStatus(runsRoot, prepared.id, 1, "stopped");
    expect(stopped.claimState).toBe("released");
    expect(child.calls).toHaveLength(0);
    await expect(stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    releaseSetup();
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: replacing a task on a child stopped before its first transcript write follows the
// ADR 0106 unverified-steps guard instead of relaunching with the full budget.
test("batch set-task stops an unreadable-step child as needs-owner", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  let releaseChild;
  let run;
  let setTask;
  const childGate = new Promise((resolve) => (releaseChild = resolve));
  const spawn = async () => {
    return {
      pid: process.pid,
      startTime: null,
      done: childGate,
      kill: () => releaseChild({ exitCode: 130 }),
      hardKill: () => releaseChild({ exitCode: 130 }),
      close: () => {},
    };
  };
  try {
    run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    // A deadline timeout may abandon the run wait; keep a late rejection handled.
    run.catch(() => {});
    const running = await waitForRunningChild(runsRoot, prepared.id, 1);
    expect(running.pid).not.toBeNull();
    const deadline = createDeadline(10_000, "set-task needs-owner");
    deadline.note(running);
    setTask = withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "new task"]),
    );
    setTask.catch(() => {});
    const result = await deadline.wait(setTask, "set-task command");
    expect(result.code).toBe(0);
    const finalLoop = await deadline.poll(
      "needs-owner status",
      () => readLoop(runsRoot, prepared.id, 1),
      (loop) => loop?.status === "needs-owner",
    );
    expect(finalLoop.reason).toBe("unverified-steps");
    expect(finalLoop.taskText).toBe("new task");
    const { exitCode } = await deadline.wait(run, "run settlement");
    expect(exitCode).toBe(1);
  } finally {
    releaseChild?.({ exitCode: 130 });
    await setTask?.catch(() => {});
    await run?.catch(() => {});
    await cleanupRepo(repo);
  }
});

// Usefulness: an exhausted step budget after a replacement fails the loop and releases its claim.
test("batch set-task with an exhausted budget releases the claim", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1, maxSteps: 10 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ steps: 10, hold: true });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "new task"]),
    );
    expect(result.code).toBe(0);
    const finalLoop = await waitForStatus(runsRoot, prepared.id, 1, "failed");
    expect(finalLoop.reason).toBe("step-budget-exhausted");
    await pollUntil(async () => {
      try {
        await stat(batchPaths(runsRoot).claim(prepared.repoKey, 1));
        return undefined;
      } catch {
        return true;
      }
    }, 5000);
    const { exitCode } = await run;
    expect(exitCode).toBe(1);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a stop keeps the pull request declared during the stopped attempt and stores the
// ADR 0115 report; a queued stop ends no attempt and stores no report.
test("a stop preserves the transcript pull request and stores a final report", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true, pr: 42 });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    await withRunsRoot(runsRoot, () => runQuiet(["stop", "--batch", prepared.id, "--item", "2"]));
    const queued = await waitForStatus(runsRoot, prepared.id, 2, "stopped");
    expect(queued.report ?? null).toBeNull();
    await withRunsRoot(runsRoot, () => runQuiet(["stop", "--batch", prepared.id, "--item", "1"]));
    const stopped = await waitForStatus(runsRoot, prepared.id, 1, "stopped");
    expect(stopped.pr).toBe(42);
    expect(stopped.report.state).toBe("read");
    child.pending[0].resolve({ exitCode: 0 });
    await run;
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a supervisor-applied stop of a queued loop ends no attempt, so it stores no report
// even when the transcript would build one. Not redundant: the running stop test stores its report.
test("a supervisor-applied stop of a queued loop stores no report", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true, pr: 42 });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    await writeFile(
      batchPaths(runsRoot).transcript(prepared.id, 2),
      JSON.stringify({
        events: [
          {
            type: "action",
            action: {
              action: "finish",
              summary: {
                changed: "old",
                verified: "old",
                deferred: "old",
                notDone: "old",
                open: "old",
              },
            },
          },
          { type: "gate" },
        ],
        exitCode: 0,
      }),
    );
    await withRunsRoot(runsRoot, () => runQuiet(["stop", "--batch", prepared.id, "--item", "2"]));
    const queued = await waitForStatus(runsRoot, prepared.id, 2, "stopped");
    expect(queued.attempts).toBe(0);
    expect(queued.report ?? null).toBeNull();
    child.pending[0].resolve({ exitCode: 0 });
    await run;
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: stop help is a successful help request, not a missing-flag refusal.
test("batch stop and set-task help print usage and exit 0", async () => {
  for (const argv of [
    ["stop", "--help"],
    ["stop", "-h"],
    ["set-task", "--help"],
    ["set-task", "-h"],
  ]) {
    const result = await runQuiet(argv);
    expect(result.code).toBe(0);
    expect(result.out).toContain("agent-loop batch");
  }
});
// Usefulness: a blank replacement is refused against an existing batch, not only because the
// batch id is unknown. Not redundant: it pins the blank check after the batch exists.
test("batch set-task refuses a blank text against an existing batch", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "   "]),
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("blank");
    child.pending[0].resolve({ exitCode: 0 });
    await run;
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});
// Usefulness: a failed claim release leaves the stopped checkpoint unwritten, and a successful
// release writes claimState only after the claim is gone. Not redundant: it pins the write order.
test("a stop releases the claim before it records the released state", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-order-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const loop = queuedLoop(paths, "b1", manifest.items[0], 5);
  const claim = paths.claim("rk", 1);
  const request = {
    kind: "stop",
    batchId: "b1",
    item: 1,
    reason: null,
    keepClaim: false,
    createdAt: new Date().toISOString(),
  };
  try {
    await createBatchStore(root, manifest, [loop]);
    await mkdir(dirname(claim), { recursive: true });
    await writeFile(claim, JSON.stringify({ batchId: "b1", issue: 1, pid: process.pid }));
    await expect(
      applyStopControl({
        runsRoot: root,
        manifest,
        item: 1,
        request,
        initial: loop,
        release: async () => {
          throw new Error("release failed");
        },
      }),
    ).rejects.toThrow("release failed");
    expect((await readLoop(root, "b1", 1)).claimState).toBeNull();
    expect((await stat(claim)).isFile()).toBe(true);
    await applyStopControl({
      runsRoot: root,
      manifest,
      item: 1,
      request,
      initial: loop,
      release: async () => {
        await rm(claim, { force: true });
      },
    });
    expect((await readLoop(root, "b1", 1)).claimState).toBe("released");
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: with no supervisor lease, a control command applies the change directly and removes
// its request. Not redundant: the live-batch tests never take the offline branch.
test("batch stop applies directly when no supervisor is live", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const loop = queuedLoop(paths, "b1", manifest.items[0], 5);
  try {
    await createBatchStore(root, manifest, [loop]);
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain('"status": "stopped"');
    const stored = await readLoop(root, "b1", 1);
    expect(stored.status).toBe("stopped");
    expect(stored.claimState).toBe("released");
    await expect(stat(paths.control("b1", 1))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: a stop that arrives after the child spawn but before handle registration takes the
// normal cancel -> exit -> transcript settlement path, so the checkpoint stays running and the
// claim stays present until the child exits; the transcript PR is then preserved.
test("a stop during the spawn window waits for the child and preserves its PR", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const killSeen = deferred();
  let releaseChild;
  const childGate = new Promise((resolve) => (releaseChild = resolve));
  const spawn = async ({ args }) => {
    const transcript = args[args.indexOf("--transcript") + 1];
    await writeFile(
      transcript,
      JSON.stringify({
        events: [{ type: "pr-declared", pr: 42 }, { type: "gate" }],
        exitCode: 130,
      }),
    );
    await createControlRequest({
      paths,
      batchId: prepared.id,
      record: {
        kind: "stop",
        batchId: prepared.id,
        item: 1,
        reason: null,
        keepClaim: false,
        createdAt: new Date().toISOString(),
      },
    });
    return {
      pid: process.pid,
      startTime: null,
      done: childGate,
      kill: () => killSeen.resolve(),
      hardKill: () => killSeen.resolve(),
      close: () => {},
    };
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    await killSeen.promise;
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("running");
    expect((await stat(paths.claim(prepared.repoKey, 1))).isFile()).toBe(true);
    releaseChild({ exitCode: 130 });
    const stopped = await waitForStatus(runsRoot, prepared.id, 1, "stopped");
    expect(stopped.pr).toBe(42);
    expect(stopped.report.state).toBe("read");
    await expect(stat(paths.claim(prepared.repoKey, 1))).rejects.toMatchObject({ code: "ENOENT" });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    releaseChild({ exitCode: 130 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a set-task that arrives during the spawn window still charges the child's steps and
// continues with the remaining budget and the same transcript instead of a full-budget launch.
test("a set-task during the spawn window keeps the remaining budget and transcript", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1, maxSteps: 10 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const follower = childDouble({ hold: true });
  const killSeen = deferred();
  let releaseChild;
  const childGate = new Promise((resolve) => (releaseChild = resolve));
  let first = true;
  const spawn = async (options) => {
    if (!first) return follower.spawn(options);
    first = false;
    const transcript = options.args[options.args.indexOf("--transcript") + 1];
    await writeFile(
      transcript,
      JSON.stringify({
        events: [
          { type: "action", action: { action: "run_worker" }, stepsUsed: 0 },
          { type: "result", role: "worker", stepsUsed: 3 },
          { type: "gate" },
        ],
        exitCode: 130,
      }),
    );
    await createControlRequest({
      paths,
      batchId: prepared.id,
      record: {
        kind: "set-task",
        batchId: prepared.id,
        item: 1,
        task: "Spawn-window replacement.",
        source: { kind: "inline", name: null, at: new Date().toISOString() },
        createdAt: new Date().toISOString(),
      },
    });
    return {
      pid: process.pid,
      startTime: null,
      done: childGate,
      kill: () => killSeen.resolve(),
      hardKill: () => killSeen.resolve(),
      close: () => {},
    };
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    await killSeen.promise;
    releaseChild({ exitCode: 130 });
    await waitForLaunch(follower, 0);
    const args = follower.calls[0].args;
    expect(args[args.indexOf("--max-steps") + 1]).toBe("7");
    expect(args[args.indexOf("--task") + 1]).toBe("Spawn-window replacement.");
    expect(args).toContain("--continue-from");
    follower.pending[0].resolve({ exitCode: 0 });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
  } finally {
    releaseChild({ exitCode: 130 });
    for (const gate of follower.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});
// Usefulness: an offline set-task that waits on the control gate refuses a loop that became
// terminal while waiting, and leaves the succeeded checkpoint untouched.
test("an offline set-task refuses a loop that succeeded while it waited", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-stale-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const loop = queuedLoop(paths, "b1", manifest.items[0], 5);
  const release = await tryStateLock(paths.controlsGate("b1"), {
    label: "Batch control",
    noun: "batch control",
  });
  try {
    expect(release).not.toBeNull();
    await createBatchStore(root, manifest, [loop]);
    const pending = withRunsRoot(root, () =>
      runQuiet(["set-task", "--batch", "b1", "--item", "1", "--task", "replacement"]),
    );
    await pollUntil(async () => {
      try {
        await stat(paths.control("b1", 1));
        return true;
      } catch {
        return undefined;
      }
    }, 5000);
    await updateLoop(root, "b1", 1, (current) => ({
      ...current,
      status: "succeeded",
      reason: null,
      pid: null,
      startTime: null,
    }));
    await release();
    const result = await pending;
    expect(result.code).toBe(2);
    expect(result.err).toContain("already ended");
    const stored = await readLoop(root, "b1", 1);
    expect(stored.status).toBe("succeeded");
    expect(stored.taskText).toBeNull();
    await expect(stat(paths.control("b1", 1))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await release?.();
    await removePath(root);
  }
});

// Usefulness: an offline stop of a stale running checkpoint reads the PR declared in its readable
// transcript and stores it with the final report. Not redundant: live settlement already does.
test("an offline stop preserves a PR declared in a stale transcript", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-pr-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const base = queuedLoop(paths, "b1", manifest.items[0], 5);
  const loop = { ...base, status: "running", attempts: 1, pid: 424242, startTime: null };
  try {
    await createBatchStore(root, manifest, [loop]);
    await writeFile(
      paths.transcript("b1", 1),
      JSON.stringify({
        events: [{ type: "pr-declared", pr: 42 }, { type: "gate" }],
        exitCode: 130,
      }),
    );
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1"]),
    );
    expect(result.code).toBe(0);
    const stored = await readLoop(root, "b1", 1);
    expect(stored.status).toBe("stopped");
    expect(stored.pr).toBe(42);
    expect(stored.report.state).toBe("read");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a temporary unreadable transcript never erases the stored report of the stopped
// attempt, and the stop names the read failure. Not redundant: the offline PR case reads a
// readable transcript.
test("an offline stop with an unreadable transcript keeps the stored report", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-unread-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const base = queuedLoop(paths, "b1", manifest.items[0], 5);
  const stored = {
    state: "read",
    summary: {
      changed: "a",
      verified: "b",
      deferred: "c",
      notDone: "d",
      open: "e",
      notes: null,
    },
    error: null,
    failedTurnTest: null,
    warnings: [],
    warningsOverflow: 0,
    transcriptRead: { ok: true },
  };
  const loop = {
    ...base,
    status: "running",
    attempts: 1,
    pid: 424242,
    startTime: null,
    report: stored,
  };
  try {
    await createBatchStore(root, manifest, [loop]);
    await writeFile(paths.transcript("b1", 1), "{not json");
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1"]),
    );
    expect(result.code).toBe(0);
    expect(result.err).toContain("could not be read");
    const stopped = await readLoop(root, "b1", 1);
    expect(stopped.status).toBe("stopped");
    expect(stopped.report).toEqual(stored);
  } finally {
    await removePath(root);
  }
});

// Usefulness: the offline stop reads the transcript once for both the report and the declared
// pull request. Not redundant: the CLI cases cannot count the reads.
test("an offline stop reads the transcript once", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-read-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const base = queuedLoop(paths, "b1", manifest.items[0], 5);
  const loop = { ...base, status: "running", attempts: 1, pid: 424242, startTime: null };
  try {
    await createBatchStore(root, manifest, [loop]);
    await writeFile(
      paths.transcript("b1", 1),
      JSON.stringify({
        events: [{ type: "pr-declared", pr: 42 }, { type: "gate" }],
        exitCode: 130,
      }),
    );
    let reads = 0;
    await applyStopControl({
      runsRoot: root,
      manifest,
      item: 1,
      request: { kind: "stop", keepClaim: true },
      initial: loop,
      readTranscriptFile: async (file) => {
        reads += 1;
        return readTranscript(file);
      },
    });
    expect(reads).toBe(1);
    const stopped = await readLoop(root, "b1", 1);
    expect(stopped.status).toBe("stopped");
    expect(stopped.pr).toBe(42);
    expect(stopped.report.state).toBe("read");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a requeued loop starts its new attempt with no report of the attempt that ended
// before the replacement. Not redundant: no other test reads the checkpoint after a replacement.
test("an offline task replacement requeues the loop without the earlier report", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-task-report-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const base = queuedLoop(paths, "b1", manifest.items[0], 5);
  const loop = {
    ...base,
    status: "running",
    attempts: 1,
    pid: null,
    startTime: null,
    report: {
      state: "read",
      summary: {
        changed: "a",
        verified: "b",
        deferred: "c",
        notDone: "d",
        open: "e",
        notes: null,
      },
      error: null,
      failedTurnTest: null,
      warnings: [],
      warningsOverflow: 0,
      transcriptRead: { ok: true },
    },
  };
  try {
    await createBatchStore(root, manifest, [loop]);
    const result = await withRunsRoot(root, () =>
      runQuiet(["set-task", "--batch", "b1", "--item", "1", "--task", "a new task"]),
    );
    expect(result.code).toBe(0);
    const requeued = await readLoop(root, "b1", 1);
    expect(requeued.status).toBe("queued");
    expect(requeued.taskText).toBe("a new task");
    expect(requeued.report ?? null).toBeNull();
  } finally {
    await removePath(root);
  }
});

// Usefulness: an offline stop of a requeued loop ends no attempt, so it stores no report and
// reads no transcript for one. Not redundant: the running offline stop reads and stores its report.
test("an offline stop after a task replacement stores no report", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-requeue-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const base = queuedLoop(paths, "b1", manifest.items[0], 5);
  const loop = { ...base, status: "running", attempts: 1, pid: null, startTime: null };
  try {
    await createBatchStore(root, manifest, [loop]);
    await writeFile(
      paths.transcript("b1", 1),
      JSON.stringify({
        events: [
          {
            type: "action",
            action: {
              action: "finish",
              summary: {
                changed: "a",
                verified: "b",
                deferred: "c",
                notDone: "d",
                open: "e",
              },
            },
          },
          { type: "gate" },
        ],
        exitCode: 0,
      }),
    );
    const set = await withRunsRoot(root, () =>
      runQuiet(["set-task", "--batch", "b1", "--item", "1", "--task", "a new task"]),
    );
    expect(set.code).toBe(0);
    expect((await readLoop(root, "b1", 1)).status).toBe("queued");
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1"]),
    );
    expect(result.code).toBe(0);
    const stopped = await readLoop(root, "b1", 1);
    expect(stopped.status).toBe("stopped");
    expect(stopped.attempts).toBe(1);
    expect(stopped.report ?? null).toBeNull();
  } finally {
    await removePath(root);
  }
});

// Usefulness: an offline stop of a running checkpoint with no recorded child reads no transcript
// and stores no report. Not redundant: the recorded-child stop reads once and stores its report.
test("an offline stop of a running checkpoint with no recorded child stores no report", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-pidless-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const base = queuedLoop(paths, "b1", manifest.items[0], 5);
  const loop = { ...base, status: "running", attempts: 1, pid: null, startTime: null };
  try {
    await createBatchStore(root, manifest, [loop]);
    await writeFile(
      paths.transcript("b1", 1),
      JSON.stringify({
        events: [
          {
            type: "action",
            action: {
              action: "finish",
              summary: {
                changed: "a",
                verified: "b",
                deferred: "c",
                notDone: "d",
                open: "e",
              },
            },
          },
          { type: "gate" },
        ],
        exitCode: 0,
      }),
    );
    let reads = 0;
    await applyStopControl({
      runsRoot: root,
      manifest,
      item: 1,
      request: { kind: "stop", keepClaim: true },
      initial: loop,
      readTranscriptFile: async (file) => {
        reads += 1;
        return readTranscript(file);
      },
    });
    expect(reads).toBe(0);
    const stopped = await readLoop(root, "b1", 1);
    expect(stopped.status).toBe("stopped");
    expect(stopped.report ?? null).toBeNull();
  } finally {
    await removePath(root);
  }
});

// Usefulness: an offline stop of a loop with no running attempt reads no transcript for a report.
// Not redundant: the running offline stop test asserts one read.
test("an offline stop of a queued loop reads no transcript", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-queued-read-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
  };
  const base = queuedLoop(paths, "b1", manifest.items[0], 5);
  const loop = { ...base, status: "queued", attempts: 1 };
  try {
    await createBatchStore(root, manifest, [loop]);
    await writeFile(
      paths.transcript("b1", 1),
      JSON.stringify({
        events: [
          {
            type: "action",
            action: {
              action: "finish",
              summary: {
                changed: "a",
                verified: "b",
                deferred: "c",
                notDone: "d",
                open: "e",
              },
            },
          },
          { type: "gate" },
        ],
        exitCode: 0,
      }),
    );
    let reads = 0;
    await applyStopControl({
      runsRoot: root,
      manifest,
      item: 1,
      request: { kind: "stop", keepClaim: true },
      initial: loop,
      readTranscriptFile: async (file) => {
        reads += 1;
        return readTranscript(file);
      },
    });
    expect(reads).toBe(0);
    expect((await readLoop(root, "b1", 1)).report ?? null).toBeNull();
  } finally {
    await removePath(root);
  }
});

// Usefulness: a start canceled during preflight creates no batch store or supervisor lease.
test("a preflight cancel creates no batch or supervisors directory", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const controller = new AbortController();
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        signal: controller.signal,
        freezeItems: async (items) => {
          controller.abort();
          return items;
        },
      },
    });
    expect(exitCode).toBe(130);
    await expect(stat(batchPaths(runsRoot).batchDir(prepared.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(batchPaths(runsRoot).supervisors(prepared.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await cleanupRepo(repo);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: an all-skipped start creates no batch store or supervisor lease.
test("an all-skipped start creates no batch or supervisors directory", async () => {
  const repo = await batchRepo();
  const head = "a".repeat(40);
  const items = [{ kind: "pr", number: 7, key: "pr-7", mode: "review-first", task: null, head }];
  const prepared = await preparedFor(repo, ["pr-7"], { items });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const gh = async (args) => {
    if (
      args[0] === "pr" &&
      args[1] === "view" &&
      args.includes("state,headRefOid,headRefName,isCrossRepository")
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({
          state: "CLOSED",
          headRefOid: head,
          headRefName: "feature",
          isCrossRepository: false,
        }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        freezeItems: async (frozen) => frozen,
      },
    });
    expect(exitCode).toBe(0);
    await expect(stat(batchPaths(runsRoot).batchDir(prepared.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(batchPaths(runsRoot).supervisors(prepared.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await cleanupRepo(repo);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a late child-double cancel after the transcript is removed resolves the gate instead
// of raising an unhandled JSON parse. Not redundant: this is the observed Windows shard error.
test("a late child double cancel tolerates a removed transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-helper-late-"));
  const transcript = join(dir, "transcript.json");
  const child = childDouble({ hold: true });
  try {
    const handle = await child.spawn({
      args: ["--transcript", transcript],
      cwd: dir,
      logPath: join(dir, "log"),
    });
    await rm(transcript, { force: true });
    handle.hardKill();
    expect(await handle.done).toEqual({ exitCode: 130 });
  } finally {
    await removePath(dir);
  }
});

// Usefulness: a corrupt transcript rejects the child-double stop instead of reading as a clean
// cancellation. Not redundant: the late-teardown case tolerates only ENOENT.
test("a corrupt child-double transcript rejects its stop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "batch-helper-corrupt-"));
  const transcript = join(dir, "transcript.json");
  const child = childDouble({ hold: true });
  try {
    const handle = await child.spawn({
      args: ["--transcript", transcript],
      cwd: dir,
      logPath: join(dir, "log"),
    });
    await writeFile(transcript, "{not json");
    await expect(handle.stop()).rejects.toThrow(SyntaxError);
    expect(handle.done).toBeInstanceOf(Promise);
    const outcome = await Promise.race([
      handle.done.then(() => "resolved"),
      Promise.resolve("pending"),
    ]);
    expect(outcome).toBe("pending");
  } finally {
    await removePath(dir);
  }
});
// Usefulness: a second resume leaves a control for a loop whose ownership lock another live
// process holds. Not redundant: this is the concurrent-resume ownership boundary.
test("a resume leaves a control for a loop locked by another live process", async () => {
  const { spawn } = await import("node:child_process");
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
    status: "running",
    createdAt: new Date().toISOString(),
    settings: { loops: 1, maxSteps: 10 },
  };
  const loop = queuedLoop(paths, prepared.id, manifest.items[0], 10);
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const lockFile = join(paths.batchDir(prepared.id), "loops", "issue-1.resume.lock");
  try {
    await createBatchStore(runsRoot, manifest, [loop]);
    await acquireClaim(runsRoot, prepared.repoKey, 1, {
      batchId: prepared.id,
      repo: prepared.repo,
      workTree: prepared.workTreeRoot,
      pid: process.pid,
    });
    await createControlRequest({
      paths,
      batchId: prepared.id,
      record: {
        kind: "stop",
        batchId: prepared.id,
        item: 1,
        reason: null,
        keepClaim: true,
        createdAt: new Date().toISOString(),
      },
    });
    await mkdir(dirname(lockFile), { recursive: true });
    await writeFile(
      lockFile,
      JSON.stringify({ pid: other.pid, startedAt: new Date().toISOString(), startTime: null }),
    );
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("queued");
    expect((await stat(paths.claim(prepared.repoKey, 1))).isFile()).toBe(true);
    const control = await readControlRequest({ paths, batchId: prepared.id, item: 1 });
    expect(control?.ok).toBe(true);
    expect(resumed.summary.status).toBe("paused");
  } finally {
    other.kill();
    await rm(lockFile, { force: true });
    await cleanupRepo(repo);
  }
});

// Usefulness: an offline stop applies the queued-item fallback to a never-launched PR item.
test("an offline stop covers a never-launched queued PR item", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-pr-stop-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: ["pr-7"],
    items: [{ kind: "pr", number: 7, key: "pr-7", mode: "review-first", task: null }],
    settings: { maxSteps: 5 },
  };
  try {
    await createBatchStore(root, manifest, []);
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "pr-7", "--release-claim"]),
    );
    expect(result.code).toBe(0);
    const stored = await readLoop(root, "b1", "pr-7");
    expect(stored.status).toBe("stopped");
    expect(stored.claimState).toBe("released");
    await expect(stat(paths.control("b1", "pr-7"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: an offline set-task applies the queued-item fallback to a never-launched PR item.
test("an offline set-task covers a never-launched queued PR item", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-offline-pr-task-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repoKey: "rk",
    issues: ["pr-7"],
    items: [{ kind: "pr", number: 7, key: "pr-7", mode: "review-first", task: null }],
    settings: { maxSteps: 5 },
  };
  try {
    await createBatchStore(root, manifest, []);
    const result = await withRunsRoot(root, () =>
      runQuiet(["set-task", "--batch", "b1", "--item", "pr-7", "--task", "queued PR task"]),
    );
    expect(result.code).toBe(0);
    const stored = await readLoop(root, "b1", "pr-7");
    expect(stored.status).toBe("queued");
    expect(stored.taskText).toBe("queued PR task");
    await expect(stat(paths.control("b1", "pr-7"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: an idle resume waiting on an unanswered decision creates no supervisor directory.
test("an idle resume waiting on an unanswered decision creates no supervisors directory", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
    status: "running",
    createdAt: new Date().toISOString(),
    settings: { loops: 1, maxSteps: 10 },
  };
  const decisionId = `${prepared.id}-issue-1-0-abcdef12`;
  const loop = {
    ...queuedLoop(paths, prepared.id, manifest.items[0], 10),
    status: "needs-owner",
    reason: "test decision",
    decision: decisionId,
    pid: null,
    startTime: null,
  };
  try {
    await createBatchStore(runsRoot, manifest, [loop]);
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decisionId,
      issue: 1,
      attempt: 0,
      reason: "test decision",
    });
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    expect(resumed.summary.status).toBe("waiting");
    await expect(stat(paths.supervisors(prepared.id))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a concurrent resume overlapping an initial start's spawn window leaves the stop
// control and claim for the starting supervisor, and the post-stop control-file check waits for
// the run to settle. Not redundant: this is the start-side lock and the cleanup ordering.
test("a resume leaves a start-side spawn stop for the starting supervisor", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const spawnEntered = deferred();
  const releaseSpawn = deferred();
  let releaseChild;
  const childGate = new Promise((resolve) => (releaseChild = resolve));
  const spawn = async ({ args }) => {
    const transcript = args[args.indexOf("--transcript") + 1];
    spawnEntered.resolve();
    await releaseSpawn.promise;
    await writeFile(
      transcript,
      JSON.stringify({
        events: [{ type: "pr-declared", pr: 42 }, { type: "gate" }],
        exitCode: 130,
      }),
    );
    return {
      pid: process.pid,
      startTime: null,
      done: childGate,
      kill: () => releaseChild({ exitCode: 130 }),
      hardKill: () => releaseChild({ exitCode: 130 }),
      close: () => {},
    };
  };
  const secondSpawn = childDouble();
  const releaseControlRemoval = deferred();
  let firstRun;
  let secondRun;
  let stopRequest;
  try {
    firstRun = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        removeControlRequest: async (args) => {
          await releaseControlRemoval.promise;
          return removeControlRequest(args);
        },
      },
    });
    // A deadline timeout may abandon the run wait; keep a late rejection handled.
    firstRun.catch(() => {});
    await spawnEntered.promise;
    const request = {
      kind: "stop",
      batchId: prepared.id,
      item: 1,
      reason: null,
      keepClaim: false,
      createdAt: new Date().toISOString(),
    };
    const deadline = createDeadline(10_000, "start-side stop");
    stopRequest = createControlRequest({ paths, batchId: prepared.id, record: request });
    stopRequest.catch(() => {});
    await deadline.wait(stopRequest, "stop request");
    secondRun = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: secondSpawn.spawn,
        installSignal: false,
      },
    });
    secondRun.catch(() => {});
    const second = await deadline.wait(secondRun, "resume run");
    expect(second.summary.status).toBe("paused");
    const running = await deadline.read("running checkpoint read", () =>
      readLoop(runsRoot, prepared.id, 1),
    );
    deadline.note(running);
    expect(running.status).toBe("running");
    expect(
      (
        await deadline.read("claim presence check", () => stat(paths.claim(prepared.repoKey, 1)))
      ).isFile(),
    ).toBe(true);
    const control = await deadline.read("control request read", () =>
      readControlRequest({ paths, batchId: prepared.id, item: 1 }),
    );
    expect(control?.ok).toBe(true);
    expect(secondSpawn.calls).toHaveLength(0);
    releaseSpawn.resolve();
    const stopped = await deadline.poll(
      "stopped status",
      () => readLoop(runsRoot, prepared.id, 1),
      (loop) => loop?.status === "stopped",
    );
    expect(stopped.pr).toBe(42);
    const claimError = await captureError(
      deadline.read("claim removal check", () => stat(paths.claim(prepared.repoKey, 1))),
    );
    if (claimError instanceof DeadlineError) throw claimError;
    expect(claimError).toMatchObject({ code: "ENOENT" });
    releaseControlRemoval.resolve();
    const first = await deadline.wait(firstRun, "run settlement");
    expect(first.summary.status).toBe("completed");
    const controlError = await captureError(
      deadline.read("control file check", () => stat(paths.control(prepared.id, 1))),
    );
    if (controlError instanceof DeadlineError) throw controlError;
    expect(controlError).toMatchObject({ code: "ENOENT" });
  } finally {
    releaseSpawn.resolve();
    releaseControlRemoval.resolve();
    releaseChild({ exitCode: 130 });
    await stopRequest?.catch(() => {});
    await firstRun?.catch(() => {});
    await secondRun?.catch(() => {});
    await cleanupRepo(repo);
  }
});

// Usefulness: a replaced loop becomes schedulable only after its lock is released, so a sibling
// finishing during settlement cannot strand it as queued/paused. Not redundant: this is the
// settlement ordering the lock must protect.
test("a replaced loop relaunches after a sibling finishes during settlement", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 2 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const hookEntered = deferred();
  const hookRelease = deferred();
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
        afterTaskReplacementQueued: async (issue) => {
          if (issue !== 1) return;
          hookEntered.resolve();
          await hookRelease.promise;
        },
      },
    });
    await waitForLaunch(child, 0);
    await waitForLaunch(child, 1);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "replacement"]),
    );
    expect(result.code).toBe(0);
    await hookEntered.promise;
    child.pending[1].resolve({ exitCode: 0 });
    await waitForStatus(runsRoot, prepared.id, 2, "succeeded");
    expect(byIssue(child, 1)).toHaveLength(1);
    hookRelease.resolve();
    const relaunch = await pollUntil(() => byIssue(child, 1)[1], 10_000);
    expect(taskOf(relaunch)).toBe("replacement");
    child.pending[2].resolve({ exitCode: 0 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(0);
    expect(summary.status).toBe("completed");
    expect(summary.loops.map((loop) => loop.status)).toEqual(["succeeded", "succeeded"]);
  } finally {
    hookRelease.resolve();
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a one-time EPERM removing the control file is retried, and the replacement relaunches
// to completion while a sibling runs. Not redundant: this is the Windows cleanup recovery path.
test("a one-time control-file EPERM recovers the replacement", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 2 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const child = childDouble({ hold: true });
  let failed = false;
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
        removeControlRequest: async (args) => {
          if (!failed) {
            failed = true;
            throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
          }
          return removeControlRequest(args);
        },
      },
    });
    await waitForLaunch(child, 0);
    await waitForLaunch(child, 1);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "replacement"]),
    );
    expect(result.code).toBe(0);
    const relaunch = await pollUntil(() => byIssue(child, 1)[1], 10_000);
    expect(taskOf(relaunch)).toBe("replacement");
    child.pending[2].resolve({ exitCode: 0 });
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(0);
    expect(summary.status).toBe("completed");
    await expect(stat(paths.control(prepared.id, 1))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a one-time EPERM on the control request read is retried, so the request is applied
// and the batch finishes. Not redundant: the other EPERM cases cover removals, not reads.
test("a one-time control-read EPERM applies the request", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: [1],
    items: [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }],
    status: "running",
    createdAt: new Date().toISOString(),
    settings: { loops: 1, maxSteps: 10 },
  };
  const loop = queuedLoop(paths, prepared.id, manifest.items[0], 10);
  const controlFile = paths.control(prepared.id, 1);
  const real = await vi.importActual("node:fs/promises");
  let failed = false;
  try {
    await createBatchStore(runsRoot, manifest, [loop]);
    await createControlRequest({
      paths,
      batchId: prepared.id,
      record: {
        kind: "stop",
        batchId: prepared.id,
        item: 1,
        reason: null,
        keepClaim: true,
        createdAt: new Date().toISOString(),
      },
    });
    vi.mocked(readFile).mockImplementation(async (target, ...args) => {
      if (!failed && String(target) === controlFile) {
        failed = true;
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      }
      return await real.readFile(target, ...args);
    });
    const run = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, installSignal: false },
    });
    expect(failed).toBe(true);
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("stopped");
    await expect(stat(controlFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(run.summary.loops.map((entry) => entry.status)).toEqual(["stopped"]);
  } finally {
    vi.mocked(readFile).mockImplementation(async (...args) => await real.readFile(...args));
    await cleanupRepo(repo);
  }
});

// Usefulness: a waiting command outlasts a live holder whose store read retries, so the gate
// wait covers the longest hold instead of a fixed attempt count. Not redundant: it is the only
// case where the holder releases only after the former attempt limit.
test("a control gate wait outlasts a holder whose store reads retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-gate-"));
  const paths = batchPaths(root);
  const file = join(root, "held-record.json");
  const real = await vi.importActual("node:fs/promises");
  let releaseRequested = false;
  let holder;
  await writeFile(file, '{"held":true}');
  const release = await tryStateLock(paths.controlsGate("b1"), {
    label: "Batch control",
    noun: "batch control",
  });
  try {
    expect(release).not.toBeNull();
    vi.mocked(readFile).mockImplementation(async (target, ...args) => {
      if (String(target) === file && !releaseRequested) {
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      }
      return await real.readFile(target, ...args);
    });
    holder = (async () => {
      // The read retries until the waiting command passes the former limit.
      for (;;) {
        try {
          await readStoreText(file);
          break;
        } catch {
          // Keep the holder inside a retrying read.
        }
      }
      await release();
    })();
    holder.catch(() => {});
    let now = 0;
    let attempts = 0;
    const waiter = withControlGate({ paths, batchId: "b1" }, async () => "done", {
      monotonic: () => now,
      wait: async (ms) => {
        now += ms;
        attempts += 1;
        if (attempts > 50 && now > 1000) releaseRequested = true;
      },
    });
    await expect(waiter).resolves.toBe("done");
    await holder;
    expect(attempts).toBeGreaterThan(50);
    expect(now).toBeGreaterThan(1000);
  } finally {
    releaseRequested = true;
    vi.mocked(readFile).mockImplementation(async (...args) => await real.readFile(...args));
    await release().catch(() => {});
    await holder?.catch(() => {});
    await removePath(root);
  }
});

// Usefulness: a holder that never releases still ends the wait with the same busy error at the
// exact elapsed bound, so the longer wait does not hang a command. Not redundant: it pins the
// error and the deadline instead of a successful takeover.
test("a control gate wait ends exactly at the elapsed bound with the busy error", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-gate-bound-"));
  const paths = batchPaths(root);
  const release = await tryStateLock(paths.controlsGate("b1"), {
    label: "Batch control",
    noun: "batch control",
  });
  try {
    expect(release).not.toBeNull();
    let now = 0;
    const error = await withControlGate({ paths, batchId: "b1" }, async () => "done", {
      monotonic: () => now,
      wait: async (ms) => {
        now += ms;
      },
    }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Batch control is locked by another live process.");
    expect(error.lockBusy).toBe(true);
    // The clock moves only through the wait, so the last poll ends exactly on the bound.
    expect(now).toBe(30_000);
  } finally {
    await release();
    await removePath(root);
  }
});

// Usefulness: a SIGINT during the gate wait ends a batch start promptly with the same busy error
// and no lease. Not redundant: it is the only case that passes the run signal into the wait.
test("a batch start ends the control gate wait on abort", { timeout: 8000 }, async () => {
  // The waits end 1000 ms before the case bound, which leaves that time to settle an aborted start.
  const end = performance.now() + 7000;
  const deadline = createDeadline(6000, "control gate abort");
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const release = await tryStateLock(paths.controlsGate(prepared.id), {
    label: "Batch control",
    noun: "batch control",
  });
  const controller = new AbortController();
  // The held gate makes each attempt of the start read the lock file. The second read follows one
  // whole gate wait.
  const gateFile = paths.controlsGate(prepared.id);
  const atGate = deferred();
  const real = await vi.importActual("node:fs/promises");
  let gateReads = 0;
  let run;
  try {
    expect(release).not.toBeNull();
    vi.mocked(readFile).mockImplementation(async (target, ...args) => {
      if (String(target) === gateFile && ++gateReads === 2) atGate.resolve("at the gate");
      return await real.readFile(target, ...args);
    });
    run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        installSignal: false,
        signal: controller.signal,
      },
    });
    run.catch(() => {});
    const reached = await deadline.wait(
      Promise.race([
        atGate.promise,
        run.then(({ summary }) => `ended before the gate with summary status ${summary.status}`),
      ]),
      "gate wait",
    );
    expect(reached).toBe("at the gate");
    controller.abort();
    const error = await deadline.wait(captureError(run), "abort");
    expect(error?.message).toBe("Batch control is locked by another live process.");
    expect(error?.lockBusy).toBe(true);
    await expect(readdir(paths.supervisors(prepared.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } catch (failure) {
    if (!(failure instanceof DeadlineError)) throw failure;
    controller.abort();
    let timer;
    const settled = await Promise.race([
      run.then(
        ({ exitCode, summary }) => `summary status ${summary.status}, exit code ${exitCode}`,
        (error) => `rejected with ${error.message}`,
      ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(0, end - performance.now()), "did not settle");
      }),
    ]);
    clearTimeout(timer);
    throw new DeadlineError(
      failure.message.replace("last status missing", `after the cleanup abort: ${settled}`),
    );
  } finally {
    controller.abort();
    vi.mocked(readFile).mockImplementation(async (...args) => await real.readFile(...args));
    await release();
    await cleanupRepo(repo);
  }
});

// Usefulness: a one-time EPERM removing the per-loop lock file is retried, and the replacement
// relaunches to completion. Not redundant: this is the lock cleanup recovery path.
test("a one-time lock-file EPERM recovers the replacement", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], { loops: 2 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const child = childDouble({ hold: true });
  let failed = false;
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
        unlinkLoopLock: async (release) => {
          if (!failed) {
            failed = true;
            throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
          }
          return release();
        },
      },
    });
    await waitForLaunch(child, 0);
    await waitForLaunch(child, 1);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "replacement"]),
    );
    expect(result.code).toBe(0);
    const relaunch = await pollUntil(() => byIssue(child, 1)[1], 10_000);
    expect(taskOf(relaunch)).toBe("replacement");
    child.pending[2].resolve({ exitCode: 0 });
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(0);
    expect(summary.status).toBe("completed");
    await expect(
      stat(join(paths.batchDir(prepared.id), "loops", "issue-1.resume.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a persistent cleanup failure leaves the replacement queued and finishes the batch
// unfinished instead of reporting completed with exit 0.
test("a persistent cleanup EPERM does not finish the batch completed", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const child = childDouble({ hold: true });
  const persistent = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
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
        removeControlRequest: persistent,
        unlinkLoopLock: persistent,
      },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "replacement"]),
    );
    expect(result.code).toBe(0);
    const { exitCode, summary } = await run;
    expect(exitCode).not.toBe(0);
    expect(summary.status).not.toBe("completed");
    expect(summary.status).toBe("paused");
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("queued");
    expect((await stat(paths.control(prepared.id, 1))).isFile()).toBe(true);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a persistent control-file unlink failure alone blocks the relaunch even when the
// lock unlink succeeds, leaving the item queued, its control file on disk, and the batch paused.
test("a persistent control-file EPERM prevents the replacement relaunch", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const child = childDouble({ hold: true });
  const persistent = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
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
        removeControlRequest: persistent,
      },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "replacement"]),
    );
    expect(result.code).toBe(0);
    const { exitCode, summary } = await run;
    expect(exitCode).not.toBe(0);
    expect(summary.status).toBe("paused");
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("queued");
    expect(byIssue(child, 1)).toHaveLength(1);
    expect((await stat(paths.control(prepared.id, 1))).isFile()).toBe(true);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a persistent lock unlink after a stop --release-claim does not finish completed at
// exit 0 while the ownership lock remains. Not redundant: stop has no pending requeue.
test("a persistent lock EPERM after stop finishes the batch paused", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const child = childDouble({ hold: true });
  const persistent = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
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
        unlinkLoopLock: persistent,
      },
    });
    await waitForLaunch(child, 0);
    const result = await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(0);
    const { exitCode, summary } = await run;
    expect(exitCode).not.toBe(0);
    expect(summary.status).toBe("paused");
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("stopped");
    expect(
      (await stat(join(paths.batchDir(prepared.id), "loops", "issue-1.resume.lock"))).isFile(),
    ).toBe(true);
    await expect(stat(paths.claim(prepared.repoKey, 1))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a fresh resume reaps a dead-owner lock, stays paused while EBUSY persists, and
// completes after the fault clears. Not redundant: it covers the early no-work resume path.
test("a fresh resume handles a retained dead lock before completing", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const lockFile = join(paths.batchDir(prepared.id), "loops", "issue-1.resume.lock");
  const child = childDouble({ hold: true });
  const busy = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
  };
  try {
    const first = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        unlinkLoopLock: busy,
      },
    });
    await waitForLaunch(child, 0);
    await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    const paused = await first;
    expect(paused.exitCode).toBe(1);
    expect(paused.summary.status).toBe("paused");
    await writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString(), startTime: null }),
    );
    const stillBusy = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        releaseOwnedLock: busy,
      },
    });
    expect(stillBusy.exitCode).toBe(1);
    expect(stillBusy.summary.status).toBe("paused");
    expect((await stat(lockFile)).isFile()).toBe(true);
    // The paused process exits, so its acquired lock is stale for the next fresh resume.
    await writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString(), startTime: null }),
    );
    const cleared = await runBatch({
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
    expect(cleared.exitCode).toBe(0);
    expect(cleared.summary.status).toBe("completed");
    await expect(stat(lockFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: reviewer blocker 2 (#2273) — the batch caller completes when a kept release keeps
// the helper result true, so a guarded re-read that leaves the lock does not pause the batch.
// Not redundant: no existing batch test drives the kept outcome through releaseOwnedLock.
test("a fresh resume completes when a kept release returns true", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const lockFile = join(paths.batchDir(prepared.id), "loops", "issue-1.resume.lock");
  const child = childDouble({ hold: true });
  const busy = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
  };
  try {
    const first = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        unlinkLoopLock: busy,
      },
    });
    await waitForLaunch(child, 0);
    await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    const paused = await first;
    expect(paused.exitCode).toBe(1);
    expect(paused.summary.status).toBe("paused");
    await writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString(), startTime: null }),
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
        releaseOwnedLock: (file, nonce, options) =>
          releaseOwnedLock(file, nonce, {
            ...options,
            // Changing the owner text after the nonce check makes the guarded re-read differ.
            beforeRemove: () => appendFileSync(file, "\n"),
          }),
      },
    });
    expect(resumed.exitCode).toBe(0);
    expect(resumed.summary.status).toBe("completed");
    expect((await stat(lockFile)).isFile()).toBe(true);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: reviewer blocker 2 (#2273) — the batch caller pauses when an unreadable owner record
// makes the helper result false, so the resume never reports completion over the stayed lock.
// Not redundant: no existing batch test drives the owner-unreadable outcome through releaseOwnedLock.
test("a fresh resume stays paused when the owner record is unreadable at release", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const lockFile = join(paths.batchDir(prepared.id), "loops", "issue-1.resume.lock");
  const child = childDouble({ hold: true });
  const busy = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
  };
  try {
    const first = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        unlinkLoopLock: busy,
      },
    });
    await waitForLaunch(child, 0);
    await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    const paused = await first;
    expect(paused.exitCode).toBe(1);
    expect(paused.summary.status).toBe("paused");
    await writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString(), startTime: null }),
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
        acquireResidualLock: async (file) => {
          const release = await tryStateLock(file, {
            label: "Batch loop",
            noun: "batch loop",
            createParent: false,
          });
          await rm(file, { force: true });
          await mkdir(file);
          return release;
        },
      },
    });
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.status).toBe("paused");
    expect((await stat(lockFile)).isDirectory()).toBe(true);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a fresh resume keeps a persistent control-file failure queued and paused instead of
// throwing and leaving the manifest running. Not redundant: this is the fresh-process cleanup path.
test("a fresh resume keeps a persistent control EPERM paused", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const child = childDouble({ hold: true });
  const persistent = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
  };
  try {
    const first = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        removeControlRequest: persistent,
      },
    });
    await waitForLaunch(child, 0);
    await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "1", "--task", "replacement"]),
    );
    const paused = await first;
    expect(paused.exitCode).toBe(1);
    expect(paused.summary.status).toBe("paused");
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
        removeControlRequest: persistent,
      },
    });
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.status).toBe("paused");
    expect(resumeChild.calls).toHaveLength(0);
    expect((await readLoop(runsRoot, prepared.id, 1)).status).toBe("queued");
    expect((await stat(paths.control(prepared.id, 1))).isFile()).toBe(true);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("paused");
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a fresh resume removes a terminal item's leftover control file before completed, and
// stays paused while EPERM persists. Not redundant: terminal early resume has no queued work.
test("a fresh resume removes a leftover control file before completing", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const child = childDouble({ hold: true });
  const persistent = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
  };
  try {
    const first = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        removeControlRequest: persistent,
      },
    });
    await waitForLaunch(child, 0);
    await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    const paused = await first;
    expect(paused.exitCode).toBe(1);
    expect(paused.summary.status).toBe("paused");
    expect((await stat(paths.control(prepared.id, 1))).isFile()).toBe(true);
    const stillBlocked = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        removeControlRequest: persistent,
      },
    });
    expect(stillBlocked.exitCode).toBe(1);
    expect(stillBlocked.summary.status).toBe("paused");
    expect((await stat(paths.control(prepared.id, 1))).isFile()).toBe(true);
    const cleared = await runBatch({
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
    expect(cleared.exitCode).toBe(0);
    expect(cleared.summary.status).toBe("completed");
    await expect(stat(paths.control(prepared.id, 1))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a live owner that acquires the residual lock between inspection and reaping keeps it;
// the resume reports paused instead of deleting the new owner's lock.
test("a fresh resume preserves a lock acquired by a new live owner", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const lockFile = join(paths.batchDir(prepared.id), "loops", "issue-1.resume.lock");
  const child = childDouble({ hold: true });
  const busy = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
  };
  let liveRelease = null;
  try {
    const first = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        unlinkLoopLock: busy,
      },
    });
    await waitForLaunch(child, 0);
    await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    await first;
    await writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString(), startTime: null }),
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
        beforeResidualLockReap: async (file) => {
          liveRelease = await tryStateLock(file, { label: "Batch loop", noun: "batch loop" });
        },
      },
    });
    expect(resumed.exitCode).toBe(1);
    expect(resumed.summary.status).toBe("paused");
    expect(liveRelease).not.toBeNull();
    expect((await stat(lockFile)).isFile()).toBe(true);
  } finally {
    await liveRelease?.();
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

// Usefulness: a single transient EBUSY during guarded stale-lock acquisition is retried and the
// fresh resume completes, while a persistent failure still pauses. Not redundant: acquisition has
// its own unlink, separate from releaseOwnedLock.
test("a fresh resume retries transient EBUSY during guarded lock acquisition", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const lockFile = join(paths.batchDir(prepared.id), "loops", "issue-1.resume.lock");
  const child = childDouble({ hold: true });
  const busy = async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
  };
  let failedOnce = false;
  try {
    const first = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        unlinkLoopLock: busy,
      },
    });
    await waitForLaunch(child, 0);
    await withRunsRoot(runsRoot, () =>
      runQuiet(["stop", "--batch", prepared.id, "--item", "1", "--release-claim"]),
    );
    const paused = await first;
    expect(paused.exitCode).toBe(1);
    await writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString(), startTime: null }),
    );
    const stillBlocked = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        acquireResidualLock: busy,
      },
    });
    expect(stillBlocked.exitCode).toBe(1);
    expect(stillBlocked.summary.status).toBe("paused");
    expect((await stat(lockFile)).isFile()).toBe(true);
    const cleared = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        acquireResidualLock: async (file) => {
          if (!failedOnce) {
            failedOnce = true;
            throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
          }
          return tryStateLock(file, { label: "Batch loop", noun: "batch loop" });
        },
      },
    });
    expect(cleared.exitCode).toBe(0);
    expect(cleared.summary.status).toBe("completed");
    await expect(stat(lockFile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});

const releaseManifest = (id, issues) => ({
  id,
  repoKey: "rk",
  issues,
  items: issues.map((key) => ({
    kind: "issue",
    number: key,
    key,
    mode: "work-first",
    task: null,
  })),
});

const stoppedReleaseLoop = (paths, manifest, item, overrides = {}) => ({
  ...queuedLoop(
    paths,
    manifest.id,
    manifest.items.find((entry) => entry.key === item),
    5,
  ),
  status: "stopped",
  reason: "stopped by owner",
  claimState: "kept",
  ...overrides,
});

async function writeReleaseClaim(paths, issue, { batchId, pid, repoKey = "rk" }) {
  const file = paths.claim(repoKey, issue);
  await mkdir(dirname(file), { recursive: true });
  const text = `${JSON.stringify(
    {
      batchId,
      issue,
      repo: null,
      workTree: null,
      pid,
      startTime: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    null,
    2,
  )}\n`;
  await writeFile(file, text);
  return { file, text };
}

async function releaseStoreListing(root) {
  const entries = [];
  async function walk(dir, prefix) {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      entries.push(relative);
      if ((await stat(path)).isDirectory()) await walk(path, relative);
    }
  }
  await walk(root, "");
  return entries;
}

// Usefulness: a stopped loop's kept claim blocks a later batch until the release command removes
// it, and the release writes only claimState. Not redundant: it covers the post-stop release form.
test("a kept claim of a stopped loop blocks a later batch until the release command", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-batch-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = queuedLoop(paths, "b1", manifest.items[0], 5);
  const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
  try {
    await createBatchStore(root, manifest, [loop]);
    const stopped = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--keep-claim"]),
    );
    expect(stopped.code).toBe(0);
    const kept = await readLoop(root, "b1", 1);
    expect(kept).toMatchObject({ status: "stopped", claimState: "kept" });
    expect(await readFile(claim.file, "utf8")).toBe(claim.text);
    const before = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: staleClaimRule({ runsRoot: root, batchId: "b2", issue: 1 }) },
    );
    expect(before).toMatchObject({ acquired: false, held: true, stale: true, owner: "b1" });
    expect(await readFile(claim.file, "utf8")).toBe(claim.text);
    const released = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(released.code).toBe(0);
    expect(JSON.parse(released.out)).toMatchObject({
      batchId: "b1",
      item: 1,
      kind: "stop",
      reason: "stopped by owner",
      claimState: "released",
    });
    await expect(stat(claim.file)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(paths.control("b1", 1))).rejects.toMatchObject({ code: "ENOENT" });
    const stored = await readLoop(root, "b1", 1);
    expect(stored).toEqual({ ...kept, claimState: "released" });
    const after = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: staleClaimRule({ runsRoot: root, batchId: "b2", issue: 1 }) },
    );
    expect(after.acquired).toBe(true);
    expect(after.record.batchId).toBe("b2");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a dead claim whose owner store was removed is reclaimed, and a retry on the
// recovered claim writes nothing. Not redundant: it covers the removed-store proof and the retry.
test("a dead claim of a removed owner store is reclaimed and a retry writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-claim-removed-store-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
  try {
    await createBatchStore(root, manifest, [queuedLoop(paths, "b1", manifest.items[0], 5)]);
    await rm(paths.batchDir("b1"), { recursive: true, force: true });
    const rule = staleClaimRule({ runsRoot: root, batchId: "b2", issue: 1, repo: null });
    const first = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: rule },
    );
    expect(first.acquired).toBe(true);
    const text = await readFile(claim.file, "utf8");
    const before = await stat(claim.file);
    const entries = await readdir(paths.claimDir("rk"));
    const retry = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: rule },
    );
    expect(retry.acquired).toBe(false);
    expect(await readFile(claim.file, "utf8")).toBe(text);
    expect((await stat(claim.file)).mtimeMs).toBe(before.mtimeMs);
    expect(await readdir(paths.claimDir("rk"))).toEqual(entries);
    await expect(stat(paths.loop("b2", 1))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(paths.manifest("b2"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: an owner store that still exists keeps the checkpoint rules: a stopped kept claim
// stays, and a failed checkpoint is still reclaimed. Not redundant: the absence proof must not
// widen the existing rule.
test("a dead claim stays while its owner checkpoint is not failed", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-claim-owner-checkpoint-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
  try {
    await createBatchStore(root, manifest, [stoppedReleaseLoop(paths, manifest, 1)]);
    const rule = staleClaimRule({ runsRoot: root, batchId: "b2", issue: 1, repo: null });
    const kept = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: rule },
    );
    expect(kept).toMatchObject({ acquired: false, owner: "b1" });
    expect(await readFile(claim.file, "utf8")).toBe(claim.text);
    await updateLoop(root, "b1", 1, (current) => ({ ...current, status: "failed" }));
    const reclaimed = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: rule },
    );
    expect(reclaimed.acquired).toBe(true);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a malformed or unreadable owner store is not a proven absence, so the claim stays.
// Not redundant: it separates a read failure and a parse failure from ENOENT.
test("a dead claim stays when the owner store read is not a proven absence", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-claim-owner-unreadable-"));
  const paths = batchPaths(root);
  const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
  const rule = staleClaimRule({ runsRoot: root, batchId: "b2", issue: 1, repo: null });
  try {
    await mkdir(paths.manifest("b1"), { recursive: true });
    const unreadable = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: rule },
    );
    expect(unreadable.acquired).toBe(false);
    expect(await readFile(claim.file, "utf8")).toBe(claim.text);
    await rm(paths.manifest("b1"), { recursive: true, force: true });
    await mkdir(dirname(paths.loop("b1", 1)), { recursive: true });
    await writeFile(paths.manifest("b1"), "{}\n");
    await writeFile(paths.loop("b1", 1), "{");
    const malformed = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: rule },
    );
    expect(malformed.acquired).toBe(false);
    expect(await readFile(claim.file, "utf8")).toBe(claim.text);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a live, an unparseable, and a wrong-item claim are never reclaimed, even when the
// owner store is absent. Not redundant: each refusal precedes the absence proof.
test("a live, an unparseable, or a wrong-item claim stays", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-claim-refusals-"));
  const paths = batchPaths(root);
  try {
    const live = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: process.pid });
    const liveRule = vi.fn(async () => true);
    const liveResult = await acquireClaim(
      root,
      "rk",
      1,
      { batchId: "b2", pid: process.pid },
      { onStale: liveRule },
    );
    expect(liveResult.acquired).toBe(false);
    expect(liveRule).not.toHaveBeenCalled();
    expect(await readFile(live.file, "utf8")).toBe(live.text);

    const brokenFile = paths.claim("rk", 2);
    await mkdir(dirname(brokenFile), { recursive: true });
    await writeFile(brokenFile, "{");
    const brokenRule = vi.fn(async () => true);
    const brokenResult = await acquireClaim(
      root,
      "rk",
      2,
      { batchId: "b2", pid: process.pid },
      { onStale: brokenRule },
    );
    expect(brokenResult.acquired).toBe(false);
    expect(brokenRule).not.toHaveBeenCalled();
    expect(await readFile(brokenFile, "utf8")).toBe("{");

    const wrongIssue = await writeReleaseClaim(paths, 3, {
      batchId: "b1",
      pid: await deadPid(),
    });
    const wrongIssueRecord = JSON.parse(wrongIssue.text);
    wrongIssueRecord.issue = 99;
    await writeFile(wrongIssue.file, `${JSON.stringify(wrongIssueRecord, null, 2)}\n`);
    const wrongIssueResult = await acquireClaim(
      root,
      "rk",
      3,
      { batchId: "b2", pid: process.pid },
      { onStale: staleClaimRule({ runsRoot: root, batchId: "b2", issue: 3, repo: null }) },
    );
    expect(wrongIssueResult.acquired).toBe(false);
    expect(await readFile(wrongIssue.file, "utf8")).toBe(
      `${JSON.stringify(wrongIssueRecord, null, 2)}\n`,
    );

    const wrongRepo = await writeReleaseClaim(paths, 4, {
      batchId: "b1",
      pid: await deadPid(),
    });
    const wrongRepoRecord = JSON.parse(wrongRepo.text);
    wrongRepoRecord.repo = "other/repo";
    await writeFile(wrongRepo.file, `${JSON.stringify(wrongRepoRecord, null, 2)}\n`);
    const wrongRepoResult = await acquireClaim(
      root,
      "rk",
      4,
      { batchId: "b2", pid: process.pid },
      { onStale: staleClaimRule({ runsRoot: root, batchId: "b2", issue: 4, repo: "owner/repo" }) },
    );
    expect(wrongRepoResult.acquired).toBe(false);
    expect(await readFile(wrongRepo.file, "utf8")).toBe(
      `${JSON.stringify(wrongRepoRecord, null, 2)}\n`,
    );
  } finally {
    await removePath(root);
  }
});

// Usefulness: an owner batch id that the batch id validator refuses keeps the claim, so a claim
// record cannot direct a store read outside the batches directory. Not redundant: it covers the
// invalid-id refusal that precedes every owner-store read.
test("a dead claim with an invalid owner batch id stays", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-claim-invalid-owner-"));
  const paths = batchPaths(root);
  const ids = ["", "..", "old/nested"];
  try {
    for (const [index, id] of ids.entries()) {
      const issue = index + 1;
      const claim = await writeReleaseClaim(paths, issue, { batchId: id, pid: await deadPid() });
      const result = await acquireClaim(
        root,
        "rk",
        issue,
        { batchId: "b2", pid: process.pid },
        { onStale: staleClaimRule({ runsRoot: root, batchId: "b2", issue, repo: null }) },
      );
      expect(result.acquired).toBe(false);
      expect(await readFile(claim.file, "utf8")).toBe(claim.text);
    }
  } finally {
    await removePath(root);
  }
});

// Usefulness: a witness store that still exists keeps the claim even without batch.json, as a
// stopped checkpoint, a regular file at the owner directory path, or an empty directory. Not
// redundant: it requires an absent owner directory by lstat, not a null manifest read.
test("a dead claim stays unless the owner batch directory is absent by lstat", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-claim-owner-shape-"));
  const paths = batchPaths(root);
  try {
    const stopped = await writeReleaseClaim(paths, 1, {
      batchId: "b-stopped",
      pid: await deadPid(),
    });
    await mkdir(dirname(paths.loop("b-stopped", 1)), { recursive: true });
    await writeFile(paths.loop("b-stopped", 1), JSON.stringify({ issue: 1, status: "stopped" }));

    const fileOwner = await writeReleaseClaim(paths, 2, {
      batchId: "b-file",
      pid: await deadPid(),
    });
    await writeFile(paths.batchDir("b-file"), "not a directory");

    const emptyOwner = await writeReleaseClaim(paths, 3, {
      batchId: "b-empty",
      pid: await deadPid(),
    });
    await mkdir(paths.batchDir("b-empty"), { recursive: true });

    for (const [issue, claim] of [
      [1, stopped],
      [2, fileOwner],
      [3, emptyOwner],
    ]) {
      const result = await acquireClaim(
        root,
        "rk",
        issue,
        { batchId: "b2", pid: process.pid },
        { onStale: staleClaimRule({ runsRoot: root, batchId: "b2", issue, repo: null }) },
      );
      expect(result.acquired).toBe(false);
      expect(await readFile(claim.file, "utf8")).toBe(claim.text);
    }
  } finally {
    await removePath(root);
  }
});

// Usefulness: a live claim of this batch refuses and keeps every file, while a dead or live claim
// of another batch counts as a missing claim and is left untouched. Not redundant: both sides.
test("a live claim of this batch stays refused and a claim of another batch stays untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-claims-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1, 2, 3]);
  const loops = [
    stoppedReleaseLoop(paths, manifest, 1),
    stoppedReleaseLoop(paths, manifest, 2),
    stoppedReleaseLoop(paths, manifest, 3),
  ];
  try {
    await createBatchStore(root, manifest, loops);
    const live = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: process.pid });
    const foreignDead = await writeReleaseClaim(paths, 2, {
      batchId: "b2",
      pid: await deadPid(),
    });
    const foreignLive = await writeReleaseClaim(paths, 3, { batchId: "b3", pid: process.pid });
    for (const item of [1, 2, 3]) {
      await createControlRequest({
        paths,
        batchId: "b1",
        record: {
          kind: item === 2 ? "set-task" : "stop",
          batchId: "b1",
          item,
          ...(item === 2
            ? {
                task: "replacement",
                source: { kind: "inline", name: null, at: "2026-01-01T00:00:00.000Z" },
              }
            : { reason: null, keepClaim: true }),
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      });
    }
    const checkpointOne = await readFile(paths.loop("b1", 1), "utf8");
    const requestOne = await readFile(paths.control("b1", 1), "utf8");
    const liveResult = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(liveResult.code).toBe(2);
    expect(liveResult.err).toContain("live claim");
    expect(await readFile(live.file, "utf8")).toBe(live.text);
    expect(await readFile(paths.loop("b1", 1), "utf8")).toBe(checkpointOne);
    expect(await readFile(paths.control("b1", 1), "utf8")).toBe(requestOne);
    for (const [item, foreign] of [
      [2, foreignDead],
      [3, foreignLive],
    ]) {
      const before = await readLoop(root, "b1", item);
      const result = await withRunsRoot(root, () =>
        runQuiet(["stop", "--batch", "b1", "--item", String(item), "--release-claim"]),
      );
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out).reason).toBe("stopped by owner");
      expect(await readFile(foreign.file, "utf8")).toBe(foreign.text);
      await expect(stat(paths.control("b1", item))).rejects.toMatchObject({ code: "ENOENT" });
      const after = await readLoop(root, "b1", item);
      expect(after).toEqual({ ...before, claimState: "released" });
    }
  } finally {
    await removePath(root);
  }
});

// Usefulness: after a released claim is taken by another batch, the repeated release finishes the
// checkpoint and request while keeping the second batch's claim. Not redundant: interruption path.
test("a repeated release finishes after another batch acquires the released claim", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-taken-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = stoppedReleaseLoop(paths, manifest, 1, { reason: "interrupted release" });
  try {
    await createBatchStore(root, manifest, [loop]);
    await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
    expect(await releaseClaim(root, "rk", 1, { batchId: "b1" })).toBe(true);
    const acquired = await acquireClaim(root, "rk", 1, { batchId: "b2", pid: process.pid });
    expect(acquired.acquired).toBe(true);
    const claim = paths.claim("rk", 1);
    const secondText = await readFile(claim, "utf8");
    await createControlRequest({
      paths,
      batchId: "b1",
      record: {
        kind: "stop",
        batchId: "b1",
        item: 1,
        reason: null,
        keepClaim: true,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const before = await readLoop(root, "b1", 1);
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).reason).toBe("interrupted release");
    expect(await readFile(claim, "utf8")).toBe(secondText);
    await expect(stat(paths.control("b1", 1))).rejects.toMatchObject({ code: "ENOENT" });
    const after = await readLoop(root, "b1", 1);
    expect(after).toEqual({ ...before, claimState: "released" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: a repeated release leaves bytes, mtimes, and the store listing unchanged, including
// when another batch owns the claim after the release. Not redundant: a second write is the bug.
test("a repeated release writes nothing after a release or a foreign claim", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-repeat-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = stoppedReleaseLoop(paths, manifest, 1, { reason: "owner release" });
  try {
    await createBatchStore(root, manifest, [loop]);
    const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
    const first = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(first.code).toBe(0);
    await expect(stat(claim.file)).rejects.toMatchObject({ code: "ENOENT" });
    const checkpointFile = paths.loop("b1", 1);
    const checkpointText = await readFile(checkpointFile, "utf8");
    const checkpointTime = (await stat(checkpointFile)).mtimeMs;
    const listing = await releaseStoreListing(paths.batchDir("b1"));
    const repeated = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(repeated.code).toBe(0);
    expect(JSON.parse(repeated.out).reason).toBe("owner release");
    expect(await readFile(checkpointFile, "utf8")).toBe(checkpointText);
    expect((await stat(checkpointFile)).mtimeMs).toBe(checkpointTime);
    await expect(stat(claim.file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await releaseStoreListing(paths.batchDir("b1"))).toEqual(listing);
    const acquired = await acquireClaim(root, "rk", 1, { batchId: "b2", pid: process.pid });
    expect(acquired.acquired).toBe(true);
    const foreignText = await readFile(claim.file, "utf8");
    const foreignTime = (await stat(claim.file)).mtimeMs;
    const afterForeign = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(afterForeign.code).toBe(0);
    expect(JSON.parse(afterForeign.out).reason).toBe("owner release");
    expect(await readFile(claim.file, "utf8")).toBe(foreignText);
    expect((await stat(claim.file)).mtimeMs).toBe(foreignTime);
    expect(await readFile(checkpointFile, "utf8")).toBe(checkpointText);
    expect((await stat(checkpointFile)).mtimeMs).toBe(checkpointTime);
    expect(await releaseStoreListing(paths.batchDir("b1"))).toEqual(listing);
  } finally {
    await removePath(root);
  }
});

// Usefulness: the release changes only claimState while reason, report, and timestamps stay equal;
// --reason does not replace the stored reason and the output reports it. Not redundant: field drift.
test("a stopped release changes only claimState and keeps the stored reason and report", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-fields-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const report = {
    state: "read",
    summary: {
      changed: "a file",
      verified: "one check",
      deferred: "none",
      notDone: "none",
      open: "none",
      notes: "stored note",
    },
  };
  const loop = stoppedReleaseLoop(paths, manifest, 1, {
    reason: "owner stopped early",
    report,
    finishedAt: "2026-12-18T01:02:03.000Z",
  });
  try {
    await createBatchStore(root, manifest, [loop]);
    await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
    const before = await readLoop(root, "b1", 1);
    const result = await withRunsRoot(root, () =>
      runQuiet([
        "stop",
        "--batch",
        "b1",
        "--item",
        "1",
        "--release-claim",
        "--reason",
        "a later reason",
      ]),
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).reason).toBe("owner stopped early");
    const after = await readLoop(root, "b1", 1);
    expect(after).toEqual({ ...before, claimState: "released" });
    expect(after.report).toEqual(report);
    expect(after.reason).toBe("owner stopped early");
    expect(after.finishedAt).toBe("2026-12-18T01:02:03.000Z");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a stop interrupted between its claim removal and checkpoint write leaves claimState
// kept with no claim, and the release command finishes only that state. Not redundant: no claim.
test("a release finishes the interrupted kept state when the claim is already gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-interrupted-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = stoppedReleaseLoop(paths, manifest, 1, { reason: "interrupted stop" });
  try {
    await createBatchStore(root, manifest, [loop]);
    const before = await readLoop(root, "b1", 1);
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).reason).toBe("interrupted stop");
    const after = await readLoop(root, "b1", 1);
    expect(after).toEqual({ ...before, claimState: "released" });
    await expect(stat(paths.claim("rk", 1))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(paths.control("b1", 1))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: a live supervisor lease refuses the release and writes no checkpoint, claim, or store
// entry. Not redundant: the offline path never checks a lease.
test("a live supervisor lease refuses a stopped release and writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-supervisor-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = stoppedReleaseLoop(paths, manifest, 1);
  try {
    await createBatchStore(root, manifest, [loop]);
    const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
    await mkdir(paths.supervisors("b1"), { recursive: true });
    const lease = join(paths.supervisors("b1"), `${process.pid}.test.json`);
    const leaseText = `${JSON.stringify({
      batchId: "b1",
      pid: process.pid,
      startTime: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })}\n`;
    await writeFile(lease, leaseText);
    const checkpointText = await readFile(paths.loop("b1", 1), "utf8");
    const listing = await releaseStoreListing(paths.batchDir("b1"));
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("live supervisor");
    expect(await readFile(paths.loop("b1", 1), "utf8")).toBe(checkpointText);
    expect(await readFile(claim.file, "utf8")).toBe(claim.text);
    expect(await releaseStoreListing(paths.batchDir("b1"))).toEqual(listing);
    expect(await readFile(lease, "utf8")).toBe(leaseText);
  } finally {
    await removePath(root);
  }
});

// Usefulness: another ended status still refuses --release-claim, and a stopped loop without
// --release-claim keeps its existing refusal. Not redundant: it pins the scope of the new path.
test("an ended loop of another status still refuses release-claim", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-refusal-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1, 2]);
  const succeeded = {
    ...stoppedReleaseLoop(paths, manifest, 1),
    status: "succeeded",
    reason: null,
  };
  const stopped = stoppedReleaseLoop(paths, manifest, 2);
  try {
    await createBatchStore(root, manifest, [succeeded, stopped]);
    const succeededText = await readFile(paths.loop("b1", 1), "utf8");
    const succeededResult = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(succeededResult.code).toBe(2);
    expect(succeededResult.err).toContain("already ended as succeeded");
    expect(await readFile(paths.loop("b1", 1), "utf8")).toBe(succeededText);
    const stoppedText = await readFile(paths.loop("b1", 2), "utf8");
    const stoppedResult = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "2", "--keep-claim"]),
    );
    expect(stoppedResult.code).toBe(2);
    expect(stoppedResult.err).toContain("already ended as stopped");
    expect(await readFile(paths.loop("b1", 2), "utf8")).toBe(stoppedText);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a valid leftover stop or set-task request cannot change a stopped loop and is
// consumed without a resume, even beside a failed sibling; a repeated release removes only it.
// Not redundant: it covers both request kinds, the failed sibling, and the leftover-only repeat.
test("a leftover valid control request is consumed on a stopped release", async () => {
  const requests = [
    {
      kind: "stop",
      record: {
        kind: "stop",
        batchId: "b1",
        item: 1,
        reason: "ignored reason",
        keepClaim: true,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    },
    {
      kind: "set-task",
      record: {
        kind: "set-task",
        batchId: "b1",
        item: 1,
        task: "replacement task",
        source: { kind: "inline", name: null, at: "2026-01-01T00:00:00.000Z" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    },
  ];
  for (const { kind, record } of requests) {
    const root = await mkdtemp(join(tmpdir(), `batch-control-release-${kind}-`));
    const paths = batchPaths(root);
    const manifest = releaseManifest("b1", [1, 2]);
    const stopped = stoppedReleaseLoop(paths, manifest, 1);
    const failed = {
      ...queuedLoop(paths, "b1", manifest.items[1], 5),
      status: "failed",
      reason: "worker-failed",
    };
    const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
    try {
      await createBatchStore(root, manifest, [stopped, failed]);
      await createControlRequest({ paths, batchId: "b1", record });
      const released = await withRunsRoot(root, () =>
        runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
      );
      expect(released.code).toBe(0);
      expect(JSON.parse(released.out).reason).toBe("stopped by owner");
      await expect(stat(paths.control("b1", 1))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(claim.file)).rejects.toMatchObject({ code: "ENOENT" });
      const stored = await readLoop(root, "b1", 1);
      expect(stored).toMatchObject({
        status: "stopped",
        reason: "stopped by owner",
        claimState: "released",
      });
      expect(stored.task ?? null).toBeNull();
      expect(stored.taskText ?? null).toBeNull();
      expect((await readLoop(root, "b1", 2)).status).toBe("failed");
      const checkpointFile = paths.loop("b1", 1);
      const checkpointText = await readFile(checkpointFile, "utf8");
      const checkpointTime = (await stat(checkpointFile)).mtimeMs;
      await createControlRequest({ paths, batchId: "b1", record });
      const repeated = await withRunsRoot(root, () =>
        runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
      );
      expect(repeated.code).toBe(0);
      await expect(stat(paths.control("b1", 1))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(checkpointFile, "utf8")).toBe(checkpointText);
      expect((await stat(checkpointFile)).mtimeMs).toBe(checkpointTime);
      await expect(stat(claim.file)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await readLoop(root, "b1", 2)).status).toBe("failed");
    } finally {
      await removePath(root);
    }
  }
});

// Usefulness: a malformed pending control request refuses the stopped release, names the read
// problem, and leaves the request, claim, and checkpoint unchanged. Not redundant: valid is apart.
test("a malformed pending control request refuses a stopped release", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-bad-request-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = stoppedReleaseLoop(paths, manifest, 1);
  const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
  try {
    await createBatchStore(root, manifest, [loop]);
    await mkdir(dirname(paths.control("b1", 1)), { recursive: true });
    const requestText = `${JSON.stringify({
      kind: "stop",
      batchId: "other",
      item: 1,
      reason: null,
      keepClaim: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    })}\n`;
    await writeFile(paths.control("b1", 1), requestText);
    const checkpointText = await readFile(paths.loop("b1", 1), "utf8");
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("names another batch");
    expect(result.err).toContain(paths.control("b1", 1));
    expect(await readFile(paths.control("b1", 1), "utf8")).toBe(requestText);
    expect(await readFile(paths.loop("b1", 1), "utf8")).toBe(checkpointText);
    expect(await readFile(claim.file, "utf8")).toBe(claim.text);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a store removed after the first checkpoint read and before the gate exits 2 as an
// unknown batch and stays absent. Not redundant: no other test removes the store in that window.
test("a release reports No batch when removal wins before the gate", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-removed-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = stoppedReleaseLoop(paths, manifest, 1);
  try {
    await createBatchStore(root, manifest, [loop]);
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"], {
        deps: {
          beforeReleaseGate: async () => {
            await removePath(paths.batchDir("b1"));
          },
        },
      }),
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("No batch b1.");
    await expect(stat(paths.batchDir("b1"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: a gate ENOENT while the manifest still exists passes the original error, not No
// batch, and keeps the claim and checkpoint. Not redundant: it checks the manifest read condition.
test("a gate ENOENT with the manifest still present passes through on release", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-gate-enoent-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = stoppedReleaseLoop(paths, manifest, 1);
  const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
  try {
    await createBatchStore(root, manifest, [loop]);
    const checkpointText = await readFile(paths.loop("b1", 1), "utf8");
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"], {
        deps: {
          withControlGate: async () => {
            throw Object.assign(new Error("gate parent vanished"), { code: "ENOENT" });
          },
        },
      }),
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("gate parent vanished");
    expect(result.err).not.toContain("No batch b1.");
    expect(await readFile(claim.file, "utf8")).toBe(claim.text);
    expect(await readFile(paths.loop("b1", 1), "utf8")).toBe(checkpointText);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a task replacement clears the kept-edits exception, so the new task never inherits
// it. Not redundant: the launch carry-over copy is a different transition.
test("a task replacement clears the kept-edits exception", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-task-flag-"));
  const paths = batchPaths(root);
  const manifest = {
    id: "b1",
    repo: "C:\\work\\repo",
    repoKey: "abcabcabcabc",
    items: [{ key: 1, taskText: null, taskSource: null }],
  };
  const loop = {
    ...queuedLoop(
      paths,
      "b1",
      { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
      10,
    ),
    workerRefusalEditsKept: true,
    taskReplacementStopped: false,
  };
  try {
    await createBatchStore(root, manifest, [loop]);
    const changed = await applyTaskControl({
      runsRoot: root,
      manifest,
      item: 1,
      request: { task: "A new task.", source: { kind: "inline" } },
      relaunch: true,
    });
    expect(changed).toBe(true);
    expect(await readLoop(root, "b1", 1)).toMatchObject({
      task: "A new task.",
      taskReplacementStopped: true,
      workerRefusalEditsKept: false,
    });
  } finally {
    await removePath(root);
  }
});

// Usefulness: an identical set-task request with no kept-edits flag writes no checkpoint, so the
// clear is not an unconditional field addition. Not redundant: the earlier case starts with true.
test("an identical set-task request with no kept-edits flag writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-task-noop-"));
  const paths = batchPaths(root);
  const source = { kind: "inline" };
  const manifest = {
    id: "b1",
    repo: "C:\\work\\repo",
    repoKey: "abcabcabcabc",
    items: [{ key: 1, taskText: "Same task.", taskSource: source }],
  };
  const loop = {
    ...queuedLoop(
      paths,
      "b1",
      { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
      10,
    ),
    task: "Same task.",
    taskText: "Same task.",
    taskSource: source,
  };
  try {
    await createBatchStore(root, manifest, [loop]);
    const file = paths.loop("b1", 1);
    const before = await stat(file, { bigint: true });
    const text = await readFile(file, "utf8");
    const changed = await applyTaskControl({
      runsRoot: root,
      manifest,
      item: 1,
      request: { task: "Same task.", source },
    });
    const after = await stat(file, { bigint: true });
    expect(changed).toBe(false);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(await readFile(file, "utf8")).toBe(text);
  } finally {
    await removePath(root);
  }
});

// Usefulness: an unparseable claim refuses the stopped release with the word unparseable and
// keeps the claim and checkpoint. Not redundant: a filesystem read error stays an ordinary failure.
test("an unparseable claim refuses a stopped release as unparseable", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-control-release-unparseable-"));
  const paths = batchPaths(root);
  const manifest = releaseManifest("b1", [1]);
  const loop = stoppedReleaseLoop(paths, manifest, 1);
  const claim = await writeReleaseClaim(paths, 1, { batchId: "b1", pid: await deadPid() });
  try {
    await createBatchStore(root, manifest, [loop]);
    const claimText = "{ not json\n";
    await writeFile(claim.file, claimText);
    const checkpointText = await readFile(paths.loop("b1", 1), "utf8");
    const result = await withRunsRoot(root, () =>
      runQuiet(["stop", "--batch", "b1", "--item", "1", "--release-claim"]),
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("unparseable");
    expect(result.err).not.toContain("unreadable");
    expect(await readFile(claim.file, "utf8")).toBe(claimText);
    expect(await readFile(paths.loop("b1", 1), "utf8")).toBe(checkpointText);
  } finally {
    await removePath(root);
  }
});

// Usefulness: acceptance (ADR 0391) — set-task refuses over the limit before a control request.
test("batch set-task refuses 65,537 bytes and accepts 65,536 bytes", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2, 3], { loops: 1 });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const dir = await mkdtemp(join(tmpdir(), "set-task-limit-"));
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child, 0);
    const over = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "2", "--task", "a".repeat(65_537)]),
    );
    expect(over.code).toBe(2);
    expect(over.err).toContain("--task");
    expect(over.err).toContain("65537");
    const control = await withRunsRoot(runsRoot, () =>
      readControlRequest({ paths: batchPaths(runsRoot), batchId: prepared.id, item: 2 }),
    );
    expect(control).toBeNull();
    const atLimit = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "2", "--task", "b".repeat(65_536)]),
    );
    expect(atLimit.code).toBe(0);

    const overFile = join(dir, "over.txt");
    const atFile = join(dir, "at.txt");
    await writeFile(overFile, "c".repeat(65_537));
    await writeFile(atFile, "d".repeat(65_536));
    const fileOver = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "3", "--task-file", overFile]),
    );
    expect(fileOver.code).toBe(2);
    expect(fileOver.err).toContain("--task-file");
    expect(fileOver.err).toContain("65537");
    const fileControl = await withRunsRoot(runsRoot, () =>
      readControlRequest({ paths: batchPaths(runsRoot), batchId: prepared.id, item: 3 }),
    );
    expect(fileControl).toBeNull();
    const fileAt = await withRunsRoot(runsRoot, () =>
      runQuiet(["set-task", "--batch", prepared.id, "--item", "3", "--task-file", atFile]),
    );
    expect(fileAt.code).toBe(0);

    child.pending[0].resolve({ exitCode: 0 });
    await waitForLaunch(child, 1);
    child.pending[1].resolve({ exitCode: 0 });
    await waitForLaunch(child, 2);
    child.pending[2].resolve({ exitCode: 0 });
    await run;
    const taskTextOf = async (call) => {
      const fileIndex = call.args.indexOf("--task-file");
      return fileIndex === -1
        ? call.args[call.args.indexOf("--task") + 1]
        : readFile(call.args[fileIndex + 1], "utf8");
    };
    expect(await taskTextOf(child.calls[1])).toBe("b".repeat(65_536));
    expect(await taskTextOf(child.calls[2])).toBe("d".repeat(65_536));
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await cleanupRepo(repo);
  }
});
