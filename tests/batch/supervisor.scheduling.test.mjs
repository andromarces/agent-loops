import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { createLoopWorkTree, git } from "../../src/batch/git.mjs";
import { createControlRequest } from "../../src/batch/controls.mjs";
import {
  batchPaths,
  readLoop,
  readManifest,
  updateLoop,
  writeBatchTaskFile,
} from "../../src/batch/store.mjs";
import { parseBatchArgs, prepareBatch } from "../../src/batch/args.mjs";
import { newBatchId } from "../../src/batch/loop-records.mjs";
import { utf8Bytes } from "../../src/lib/limits.mjs";
import { resumeBatch } from "../../src/batch/cli.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { childArguments } from "../../src/batch/worker.mjs";
import {
  BODY,
  batchRepo,
  childDouble,
  cleanupRepo,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
  waitForLaunch,
  waitPrepared,
} from "./supervisor-helpers.mjs";

// Lets one case cancel during the final readLoop of flushControl.
const flushReadHook = vi.hoisted(() => ({ current: null }));
vi.mock("../../src/batch/store.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readLoop: async (...args) => {
      const result = await actual.readLoop(...args);
      await flushReadHook.current?.(...args);
      return result;
    },
  };
});

/** The complete arguments of a fresh default launch of an issue loop with these stored paths. */
function defaultArgs(loop, task) {
  return [
    "--orchestrator",
    "codex",
    "--worker",
    "claude",
    "--reviewer",
    "agy",
    "--cwd",
    loop.workTree.path,
    "--task",
    task,
    "--max-steps",
    "10",
    "--transcript",
    loop.transcript,
    "--require-accept",
    "--timeout",
    "3600",
    "--report-format",
    "json",
  ];
}

// Usefulness: a real spawn failure fails the loop with its code and no started line.
test("a real spawn failure fails the loop with its code and no started line", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const missing = join(prepared.workTreeRoot, "missing-cwd");
  const lines = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        installSignal: false,
        createWorkTree: async ({ branch }) => ({
          path: missing,
          canonicalPath: missing,
          dev: "1",
          ino: "1",
          branch,
        }),
      },
    });
    expect(exitCode).toBe(1);
    const reason = summary.loops[0].reason;
    expect(summary.loops[0].status).toBe("failed");
    expect(reason).toMatch(/^child-error: .*ENOENT/);
    expect(reason).toContain("spawn");
    expect(reason).not.toContain("\n");
    expect(reason).not.toContain("--orchestrator");
    expect(lines.some((line) => line.includes("started (pid"))).toBe(false);
    const claim = batchPaths(join(prepared.workTreeRoot, "runs")).claim(prepared.repoKey, 1);
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    spy.mockRestore();
    await cleanupRepo(repo);
  }
});

// Usefulness: issue #2591 starts no loop on a work tree whose base commit read timed out.
test("a timed-out base commit read fails the loop and spawns no child", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const child = childDouble();
  const runner = async (command, args) => {
    if (args[0] === "worktree") await mkdir(args.at(-2));
    const timedOut = args[0] === "rev-parse";
    return { exitCode: 0, stdout: "a".repeat(40), stderr: "", timedOut };
  };
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        createWorkTree: (options) => createLoopWorkTree(options, { runner }),
      },
    });
    expect(exitCode).toBe(1);
    expect(summary.loops[0].status).toBe("failed");
    expect(summary.loops[0].reason).toMatch(
      /^work-tree-failed: .*git rev-parse --verify HEAD timed out/,
    );
    expect(child.calls).toHaveLength(0);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: three issues get three work trees, three branches, and one child each, and a fresh
// default launch passes exactly these arguments.
test("three selected issues create three work trees and one child each", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2, 3], {
    taskTemplate: "Work {issue} on {branch}",
    reportFormat: "json",
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        // An unpushed commit keeps the work tree after real cleanup, so its branch stays readable.
        createWorkTree: async (options) => {
          const tree = await createLoopWorkTree(options);
          await git(["commit", "--allow-empty", "-m", "work on the issue"], tree.path);
          return tree;
        },
      },
    });
    expect(exitCode).toBe(0);
    expect(summary.loops).toHaveLength(3);
    expect(new Set(child.calls.map((call) => call.cwd)).size).toBe(3);
    for (const call of child.calls) {
      expect(call.cwd).toContain("issue-");
      expect(call.maxSteps).toBe("10");
      expect((await stat(call.transcript)).isFile()).toBe(true);
      const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], call.cwd)).stdout;
      const issue = Number(call.cwd.split("issue-")[1]);
      expect(branch).toBe(`batch/${prepared.id}/${issue}`);
      const stored = await readLoop(runsRoot, prepared.id, issue);
      expect(call.args).toEqual(defaultArgs(stored, `Work ${issue} on ${branch}`));
    }
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: the loop limit bounds live children, and a freed slot starts the next issue.
test("the loop limit bounds live children and a freed slot starts the next issue", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2, 3], { loops: 2 });
  const child = childDouble({ hold: true });
  let live = 0;
  let peak = 0;
  const spawn = async (options) => {
    live += 1;
    peak = Math.max(peak, live);
    const spawned = await child.spawn(options);
    return {
      ...spawned,
      done: spawned.done.finally(() => {
        live -= 1;
      }),
    };
  };
  try {
    const run = runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    await waitForLaunch(child, 1);
    expect(child.calls.length).toBe(2);
    child.pending[0].resolve({ exitCode: 0 });
    await waitForLaunch(child, 2);
    expect(child.calls.length).toBe(3);
    expect(peak).toBeLessThanOrEqual(2);
    child.pending[1].resolve({ exitCode: 0 });
    child.pending[2].resolve({ exitCode: 0 });
    const { exitCode } = await run;
    expect(exitCode).toBe(0);
    expect(peak).toBe(2);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a running batch's claim makes a second batch skip the issue instead of duplicating it.
test("two batches for one issue produce one launch and one claimed skip", async () => {
  const repo = await batchRepo();
  const first = await preparedFor(repo, [1]);
  const second = await preparedFor(repo, [1]);
  const child = childDouble({ hold: true });
  try {
    const runsRoot = join(first.workTreeRoot, "runs");
    const runA = runBatch({
      prepared: first,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    await waitForLaunch(child);
    expect(child.calls).toHaveLength(1);
    const childB = childDouble();
    const runB = await runBatch({
      prepared: second,
      runsRoot,
      gh: fakeGh(),
      deps: { notifier: noNotify, spawn: childB.spawn, installSignal: false },
    });
    expect(childB.calls).toHaveLength(0);
    expect(runB.summary.loops[0]).toMatchObject({ status: "skipped", skipReason: "claimed" });
    child.pending[0].resolve({ exitCode: 0 });
    await runA;
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: failure isolation leaves a successful loop successful and does not retry the failure.
test("a failed loop does not stop or retry another loop", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2]);
  const results = [2, 0];
  let index = 0;
  const child = childDouble();
  const spawn = async (options) => {
    const result = results[index++] === 2 ? 2 : 0;
    const spawned = await child.spawn(options);
    return { ...spawned, done: Promise.resolve({ exitCode: result }) };
  };
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(summary.status).toBe("failed");
    expect(summary.loops.map((loop) => loop.status)).toEqual(["failed", "succeeded"]);
    expect(summary.loops[0].reason).toBe("exit-2");
    expect(child.calls).toHaveLength(2);
    const loops = join(prepared.workTreeRoot, "runs", "batches", prepared.id, "loops");
    expect((await stat(loops)).isDirectory()).toBe(true);
    const claim = batchPaths(join(prepared.workTreeRoot, "runs")).claim(prepared.repoKey, 1);
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: SIGINT stops launches, marks the loop of a signaled child interrupted, keeps the
// work tree and claim, and exits 130.
test("SIGINT marks the loop of a signaled child interrupted and exits 130", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: {
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await waitForLaunch(child);
    expect(child.calls).toHaveLength(1);
    controller.abort();
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(summary.loops[0].status).toBe("interrupted");
    expect((await stat(summary.loops[0].workTree)).isDirectory()).toBe(true);
    const claim = batchPaths(join(prepared.workTreeRoot, "runs")).claim(prepared.repoKey, 1);
    expect((await stat(claim)).isFile()).toBe(true);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: an issue outside the frozen set is never launched, and the manifest keeps the set.
test("the selected set is frozen at start", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2]);
  const child = childDouble();
  try {
    const runsRoot = join(prepared.workTreeRoot, "runs");
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(2);
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.issues).toEqual([1, 2]);
    expect(child.calls.some((call) => call.cwd.endsWith("issue-3"))).toBe(false);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a skip is recorded with its reason and creates no child.
test("a closed issue is skipped with its reason and no child", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1]);
  const child = childDouble();
  try {
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ closed: new Set([1]) }),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(child.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "skipped", skipReason: "closed" });
    expect(await readLoop(runsRoot, prepared.id, 1)).toMatchObject({
      status: "skipped",
      skipReason: "closed",
    });
    expect(await readFile(batchPaths(runsRoot).manifest(prepared.id), "utf8")).toContain(
      '"issues"',
    );
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a configured zero timeout reaches the child as --timeout 0, not the 3600 s default.
test("a zero timeout is passed to the child", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], { timeout: null });
  try {
    const args = childArguments({
      prepared,
      loop: { issue: 1, task: "Work", remainingSteps: 10 },
      workTree: prepared.workTreeRoot,
      transcript: "run.json",
      maxSteps: 10,
      resume: { continueFrom: null, pr: null },
    });
    const index = args.indexOf("--timeout");
    expect(index).toBeGreaterThan(-1);
    expect(args[index + 1]).toBe("0");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: a pending decision frees its only slot, so the next issue launches behind it.
test("a pending decision frees its only slot and the next issue launches", async () => {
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
    const resumeChild = childDouble();
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumeChild.spawn, installSignal: false },
    });
    expect(resumeChild.calls).toHaveLength(1);
    expect(resumeChild.calls[0].cwd).toContain("issue-2");
    expect(resumed.summary.loops[0].status).toBe("needs-owner");
    expect(resumed.summary.loops[0].decision).toBeTruthy();
    expect(resumed.summary.loops[1].status).toBe("succeeded");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: one issue launch reads the title with its eligibility call, so it starts one fewer gh.
test("one issue launch reads the title with its eligibility call", async () => {
  const prepared = await waitPrepared([1]);
  const calls = [];
  const base = fakeGh();
  const gh = (args, cwd, options) => {
    calls.push(args);
    if (
      args[0] === "issue" &&
      args[1] === "view" &&
      args.some((arg) => arg.startsWith("state,blockedBy,body"))
    ) {
      return {
        status: 0,
        stdout: JSON.stringify({
          state: "OPEN",
          blockedBy: { nodes: [] },
          body: BODY,
          title: "A title",
        }),
        stderr: "",
      };
    }
    return base(args, cwd, options);
  };
  const child = childDouble();
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh,
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    const issueViewCalls = calls.filter((args) => args[0] === "issue" && args[1] === "view");
    expect(issueViewCalls).toHaveLength(1);
    expect(issueViewCalls[0]).toContain("state,blockedBy,body,title");
    const task = child.calls[0].args[child.calls[0].args.indexOf("--task") + 1];
    expect(task).toContain("Work 1 A title on ");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a missing or blank eligibility title falls back to the issue number in the task.
test("a missing or blank issue title falls back to the issue number", async () => {
  try {
    for (const title of [undefined, "   "]) {
      const prepared = await waitPrepared([1]);
      const base = fakeGh();
      const gh = (args, cwd, options) => {
        if (
          args[0] === "issue" &&
          args[1] === "view" &&
          args.some((arg) => arg.startsWith("state,blockedBy,body"))
        ) {
          const view = { state: "OPEN", blockedBy: { nodes: [] }, body: BODY };
          if (title !== undefined) view.title = title;
          return { status: 0, stdout: JSON.stringify(view), stderr: "" };
        }
        return base(args, cwd, options);
      };
      const child = childDouble();
      const { exitCode } = await runBatch({
        prepared,
        runsRoot: join(prepared.workTreeRoot, "runs"),
        gh,
        deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
      expect(exitCode).toBe(0);
      const task = child.calls[0].args[child.calls[0].args.indexOf("--task") + 1];
      expect(task).toContain("Work 1 issue 1 on ");
    }
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: verifies a batch start stores the worker shell and browser policies and passes both
// denials to the worker child, so a resumed or continued batch can keep the stored values
// (ADR 0247, ADR 0249).
test("a --worker-no-shell --worker-no-browser start stores both policies and passes them to the worker child", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    workerNoShell: true,
    workerNoBrowser: true,
    noCopyLocalFiles: true,
  });
  const child = childDouble();
  try {
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(child.calls[0].args).toContain("--worker-no-shell");
    expect(child.calls[0].args).toContain("--worker-no-browser");
    expect(child.calls[0].args).toContain("--no-copy-local-files");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.settings.workerNoShell).toBe(true);
    expect(manifest.settings.workerNoBrowser).toBe(true);
    expect(manifest.settings.noCopyLocalFiles).toBe(true);
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.settings.noCopyLocalFiles).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: the resume command keeps the stored worker shell and browser policies and gives
// both to the relaunched child. The stored-settings mapping already held; this test covers the
// resume command path and the child it launches, which the storedBatchSettings unit test does not
// (ADR 0247, ADR 0249).
test("a resumed batch child receives the stored worker shell and browser policies", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    workerNoShell: true,
    workerNoBrowser: true,
    noCopyLocalFiles: true,
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ hold: true });
  const controller = new AbortController();
  try {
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
    expect((await readManifest(runsRoot, prepared.id)).status).toBe("interrupted");

    const resumed = childDouble();
    const { exitCode } = await resumeBatch({
      runsRoot,
      id: prepared.id,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumed.spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(resumed.calls).toHaveLength(1);
    expect(resumed.calls[0].args).toContain("--worker-no-shell");
    expect(resumed.calls[0].args).toContain("--worker-no-browser");
    expect(resumed.calls[0].args).toContain("--no-copy-local-files");
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.settings.workerNoShell).toBe(true);
    expect(manifest.settings.workerNoBrowser).toBe(true);
    expect(manifest.settings.noCopyLocalFiles).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a review-only item of a --worker-no-shell --worker-no-browser start receives no
// denial and its launch stays accepted, while a worker item of the same start receives both. The
// child-argument rule already held; this test covers a mixed start through the launcher
// (ADR 0247, ADR 0249).
test("a review-only item of a --worker-no-shell --worker-no-browser start gets no flag", async () => {
  const repo = await batchRepo();
  const items = [
    { key: 1, kind: "issue", number: 1, mode: "review-only", task: null },
    { key: 2, kind: "issue", number: 2, mode: "work-first", task: null },
  ];
  const prepared = await preparedFor(repo, [1, 2], {
    items,
    workerNoShell: true,
    workerNoBrowser: true,
    noCopyLocalFiles: true,
  });
  const child = childDouble();
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot: join(prepared.workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    const reviewOnly = child.calls.find((call) => call.cwd.endsWith("issue-1"));
    const work = child.calls.find((call) => call.cwd.endsWith("issue-2"));
    expect(reviewOnly).toBeDefined();
    expect(work).toBeDefined();
    expect(reviewOnly.args[reviewOnly.args.indexOf("--mode") + 1]).toBe("review-only");
    expect(reviewOnly.args).not.toContain("--worker-no-shell");
    expect(reviewOnly.args).not.toContain("--worker-no-browser");
    expect(work.args).toContain("--worker-no-shell");
    expect(work.args).toContain("--worker-no-browser");
    expect(reviewOnly.args).toContain("--no-copy-local-files");
    expect(work.args).toContain("--no-copy-local-files");
  } finally {
    await cleanupRepo();
  }
});

async function childTask(call) {
  const fileIndex = call.args.indexOf("--task-file");
  if (fileIndex !== -1) return await readFile(call.args[fileIndex + 1], "utf8");
  return call.args[call.args.indexOf("--task") + 1];
}

async function preparedFromItems(repo, items, id = newBatchId()) {
  const dir = await mkdtemp(join(tmpdir(), "batch-items-"));
  const file = join(dir, "items.json");
  await writeFile(file, JSON.stringify(items));
  const options = parseBatchArgs([
    "--repo",
    repo.main,
    "--base",
    repo.base,
    "--items-file",
    file,
    "--orchestrator",
    "codex",
    "--worker",
    "claude",
    "--reviewer",
    "agy",
    "--loops",
    "1",
    "--max-steps",
    "10",
  ]);
  return prepareBatch({ ...options, id }, { gh: fakeGh() });
}

// Usefulness: acceptance (ADR 0391) — a rendered task over the limit fails that loop before child.
test("a rendered task over the limit fails the loop and keeps its work tree", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    taskTemplate: `${"x".repeat(65_528)}{branch}`,
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  try {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: { notifier: noNotify, spawn: child.spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "task-too-large" });
    expect(summary.loops[0].reason).toContain("task-too-large");
    expect(child.calls).toHaveLength(0);
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(stored.status).toBe("failed");
    expect(stored.reason).toBe("task-too-large");
    expect(stored.workTree).not.toBeNull();
    expect(stored.remainingSteps).toBe(10);
    expect(stored.report.state).toBe("no-attempt");
    expect(stored.report.error).toContain("65");
    expect(stored.report.error).toContain("limit");
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — batch item task and text accept 65,536 bytes and start.
test("batch item task and text at 65,536 bytes start a child through a real start", async () => {
  const repo = await batchRepo();
  const taskText = "a".repeat(65_536);
  const id = newBatchId();
  const branch = `batch/${id}/task-t1`;
  const delivery = `Commit the change on branch ${branch}, push it with \`git push -u origin ${branch}\`, and open one pull request against the base branch whose body states the task and holds no closing keyword.`;
  const itemText = "b".repeat(65_536 - utf8Bytes(`\n\n${delivery}`));
  const expectedTextTask = `${itemText}\n\n${delivery}`;
  expect(Buffer.byteLength(expectedTextTask, "utf8")).toBe(65_536);
  const prepared = await preparedFromItems(
    repo,
    [
      { kind: "issue", number: 1, task: taskText },
      { kind: "task", id: "t1", text: itemText },
    ],
    id,
  );
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-${branch.replaceAll("/", "-")}`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(exitCode).toBe(0);
    expect(child.calls).toHaveLength(2);
    const tasks = await Promise.all(child.calls.map(childTask));
    expect(tasks).toContain(taskText);
    expect(tasks).toContain(expectedTextTask);
    for (const call of child.calls) {
      const filePath = call.args[call.args.indexOf("--task-file") + 1];
      expect(filePath.startsWith(join(runsRoot, "batches", id, "tasks"))).toBe(true);
    }
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — batch item text at 65,536 bytes parses at intake.
test("batch item text at 65,536 bytes parses at intake", async () => {
  const repo = await batchRepo();
  const dir = await mkdtemp(join(tmpdir(), "batch-items-"));
  const file = join(dir, "items.json");
  await writeFile(file, JSON.stringify([{ kind: "task", id: "t1", text: "b".repeat(65_536) }]));
  const options = parseBatchArgs([
    "--repo",
    repo.main,
    "--base",
    repo.base,
    "--items-file",
    file,
    "--orchestrator",
    "codex",
    "--worker",
    "claude",
    "--reviewer",
    "agy",
    "--loops",
    "1",
    "--max-steps",
    "10",
  ]);
  expect(options.items[0].text).toHaveLength(65_536);
});

// Usefulness: acceptance (ADR 0391) — batch item task and text over the limit refuse at intake.
test("batch item task and text at 65,537 bytes refuse before any state", async () => {
  const repo = await batchRepo();
  for (const item of [
    { kind: "issue", number: 1, task: "a".repeat(65_537) },
    { kind: "task", id: "t1", text: "b".repeat(65_537) },
  ]) {
    const dir = await mkdtemp(join(tmpdir(), "batch-items-"));
    const file = join(dir, "items.json");
    await writeFile(file, JSON.stringify([item]));
    expect(() =>
      parseBatchArgs([
        "--repo",
        repo.main,
        "--base",
        repo.base,
        "--items-file",
        file,
        "--orchestrator",
        "codex",
        "--worker",
        "claude",
        "--reviewer",
        "agy",
        "--loops",
        "1",
        "--max-steps",
        "10",
      ]),
    ).toThrow(/65537/);
  }
});

// Usefulness: acceptance (ADR 0391) — rendered 65,536-byte tasks start and 65,537 are refused.
test("rendered task limit boundary accepts 65,536 bytes and refuses 65,537 bytes", async () => {
  const repo = await batchRepo();
  const atLimit = await preparedFromItems(repo, [
    { kind: "issue", number: 1, task: "c".repeat(65_536) },
  ]);
  const child = childDouble();
  const runsRoot = join(atLimit.workTreeRoot, "runs");
  try {
    const { exitCode } = await runBatch({
      prepared: atLimit,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        createWorkTree: async ({ branch }) => {
          const path = join(atLimit.workTreeRoot, `${atLimit.id}-start`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(exitCode).toBe(0);
    expect(child.calls).toHaveLength(1);
    const task = await childTask(child.calls[0]);
    expect(task).toHaveLength(65_536);
    expect(child.calls[0].args).toContain("--task-file");
  } finally {
    await cleanupRepo(repo);
  }
  const overId = newBatchId();
  const branch = `batch/${overId}/1`;
  const overTemplate = `${"e".repeat(65_537 + "{branch}".length - branch.length)}{branch}`;
  expect(overTemplate.length).toBeLessThanOrEqual(65_536);
  const over = await preparedFromItems(
    repo,
    [{ kind: "issue", number: 1, task: overTemplate }],
    overId,
  );
  const childOver = childDouble();
  const overRoot = join(over.workTreeRoot, "runs");
  try {
    const { exitCode, summary } = await runBatch({
      prepared: over,
      runsRoot: overRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: childOver.spawn, installSignal: false },
    });
    expect(exitCode).toBe(1);
    expect(summary.loops[0]).toMatchObject({ status: "failed", reason: "task-too-large" });
    expect(childOver.calls).toHaveLength(0);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a failed task file write fails only that loop.
test("a failed task file write fails the loop through the launch failure path", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFromItems(repo, [
    { kind: "issue", number: 1, task: "t".repeat(9000) },
  ]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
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
        createWorkTree: async ({ branch }) => {
          const tasksDir = join(runsRoot, "batches", prepared.id, "tasks");
          await mkdir(join(runsRoot, "batches", prepared.id), { recursive: true });
          await writeFile(tasksDir, "blocker");
          const path = join(prepared.workTreeRoot, `${prepared.id}-blocked`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(exitCode).toBe(1);
    expect(summary.loops[0].status).toBe("failed");
    expect(summary.loops[0].reason).toContain("task-file-failed");
    expect(child.calls).toHaveLength(0);
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(stored.status).toBe("failed");
    expect(stored.reason).toContain("task-file-failed");
    expect(stored.attempts).toBe(0);
    expect(stored.workTree).not.toBeNull();
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a cancel during the task-file write charges no attempt.
test("a cancel during the task-file write starts no child and charges no attempt", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFromItems(repo, [
    { kind: "issue", number: 1, task: "t".repeat(9000) },
  ]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const controller = new AbortController();
  let writes = 0;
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
        signal: controller.signal,
        writeTaskFile: async (file, text) => {
          writes += 1;
          await writeBatchTaskFile(file, text);
          controller.abort();
        },
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-cancel`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(writes).toBe(1);
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(child.calls).toHaveLength(0);
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(stored.attempts).toBe(0);
    expect(stored.status).not.toBe("running");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a stop during the task-file write starts no child.
test("a stop during the task-file write starts no child", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFromItems(repo, [
    { kind: "issue", number: 1, task: "s".repeat(9000) },
  ]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  let writes = 0;
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        writeTaskFile: async (file, text) => {
          writes += 1;
          await writeBatchTaskFile(file, text);
          const created = await createControlRequest({
            paths: batchPaths(runsRoot),
            batchId: prepared.id,
            record: {
              kind: "stop",
              batchId: prepared.id,
              item: 1,
              reason: "stop during write",
              keepClaim: true,
              createdAt: new Date().toISOString(),
            },
          });
          expect(created.created).toBe(true);
        },
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-stop`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(writes).toBe(1);
    expect(child.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({ status: "stopped", attempts: 0 });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a set-task during the task-file write starts no stale child.
test("a set-task during the task-file write starts a child with the new task", async () => {
  const repo = await batchRepo();
  const oldTask = "o".repeat(9000);
  const newTask = "n".repeat(9000);
  const prepared = await preparedFromItems(repo, [{ kind: "issue", number: 1, task: oldTask }]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const writes = [];
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        writeTaskFile: async (file, text) => {
          writes.push(text);
          await writeBatchTaskFile(file, text);
          if (writes.length === 1) {
            const created = await createControlRequest({
              paths: batchPaths(runsRoot),
              batchId: prepared.id,
              record: {
                kind: "set-task",
                batchId: prepared.id,
                item: 1,
                task: newTask,
                source: { kind: "inline", name: null, at: new Date().toISOString() },
                createdAt: new Date().toISOString(),
              },
            });
            expect(created.created).toBe(true);
          }
        },
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-replace`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(exitCode).toBe(0);
    expect(writes).toEqual([oldTask, newTask]);
    expect(child.calls).toHaveLength(1);
    expect(await childTask(child.calls[0])).toBe(newTask);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — task item text at 65,536 bytes renders exactly through {title}.
test("batch item text at 65,536 bytes with {title} reaches the child whole", async () => {
  const repo = await batchRepo();
  const itemText = "x".repeat(65_536);
  const prepared = await preparedFromItems(repo, [
    { kind: "task", id: "t1", text: itemText, task: "{title}" },
  ]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-${branch.replaceAll("/", "-")}`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(exitCode).toBe(0);
    expect(child.calls).toHaveLength(1);
    expect(await childTask(child.calls[0])).toBe(itemText);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a 65,536-byte task template reaches the child whole.
test("a 65,536-byte task template reaches the child", async () => {
  const repo = await batchRepo();
  const template = "q".repeat(65_536);
  const prepared = await preparedFor(repo, [1], { taskTemplate: template });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-template`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(exitCode).toBe(0);
    expect(child.calls).toHaveLength(1);
    expect(await childTask(child.calls[0])).toBe(template);
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a cancel during a failed write leaves the loop queued.
test("a cancel during a failed task-file write leaves the loop resumable", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFromItems(repo, [
    { kind: "issue", number: 1, task: "t".repeat(9000) },
  ]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const controller = new AbortController();
  let writes = 0;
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
        signal: controller.signal,
        writeTaskFile: async () => {
          writes += 1;
          controller.abort();
          throw new Error("disk full");
        },
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-cancel-fail`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(writes).toBe(1);
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(child.calls).toHaveLength(0);
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(stored.status).toBe("queued");
    expect(stored.attempts).toBe(0);
    expect(stored.reason ?? "").not.toContain("task-file-failed");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a stop during a failed write ends stopped.
test("a stop during a failed task-file write ends stopped and releases the claim", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFromItems(repo, [
    { kind: "issue", number: 1, task: "s".repeat(9000) },
  ]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  let writes = 0;
  try {
    const { summary } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        writeTaskFile: async () => {
          writes += 1;
          const created = await createControlRequest({
            paths: batchPaths(runsRoot),
            batchId: prepared.id,
            record: {
              kind: "stop",
              batchId: prepared.id,
              item: 1,
              reason: "stop during failed write",
              keepClaim: false,
              createdAt: new Date().toISOString(),
            },
          });
          expect(created.created).toBe(true);
          throw new Error("disk full");
        },
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-stop-fail`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(writes).toBe(1);
    expect(child.calls).toHaveLength(0);
    expect(summary.loops[0]).toMatchObject({
      status: "stopped",
      reason: "stop during failed write",
      attempts: 0,
    });
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(stored).toMatchObject({
      status: "stopped",
      claimState: "released",
      attempts: 0,
    });
    const claim = batchPaths(runsRoot).claim(prepared.repoKey, 1);
    await expect(stat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a set-task during a failed write starts the new task.
test("a set-task during a failed task-file write starts the new short task", async () => {
  const repo = await batchRepo();
  const oldTask = "o".repeat(9000);
  const newTask = "new short task";
  const prepared = await preparedFromItems(repo, [{ kind: "issue", number: 1, task: oldTask }]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  let writes = 0;
  try {
    const { exitCode } = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        writeTaskFile: async () => {
          writes += 1;
          const created = await createControlRequest({
            paths: batchPaths(runsRoot),
            batchId: prepared.id,
            record: {
              kind: "set-task",
              batchId: prepared.id,
              item: 1,
              task: newTask,
              source: { kind: "inline", name: null, at: new Date().toISOString() },
              createdAt: new Date().toISOString(),
            },
          });
          expect(created.created).toBe(true);
          throw new Error("disk full");
        },
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-set-task-fail`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    expect(exitCode).toBe(0);
    expect(writes).toBe(1);
    expect(child.calls).toHaveLength(1);
    expect(await childTask(child.calls[0])).toBe(newTask);
    expect(child.calls[0].args).not.toContain("--task-file");
  } finally {
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a cancel during the task-too-large check leaves the loop resumable.
test("a cancel during the control read leaves an oversized task resumable", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1], {
    taskTemplate: `${"x".repeat(65_528)}{branch}`,
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const controller = new AbortController();
  let armed = false;
  flushReadHook.current = async () => {
    if (!armed) return;
    armed = false;
    flushReadHook.current = null;
    controller.abort();
  };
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
        signal: controller.signal,
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-oversized`);
          await mkdir(path, { recursive: true });
          armed = true;
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    flushReadHook.current = null;
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(child.calls).toHaveLength(0);
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(stored.status).toBe("queued");
    expect(stored.reason ?? "").not.toContain("task-too-large");

    const resumed = childDouble();
    const { summary: resumedSummary } = await resumeBatch({
      runsRoot,
      id: prepared.id,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumed.spawn, installSignal: false },
    });
    expect(resumed.calls).toHaveLength(0);
    expect(resumedSummary.loops[0]).toMatchObject({
      status: "failed",
      reason: "task-too-large",
    });
    expect((await readLoop(runsRoot, prepared.id, 1)).reason).toBe("task-too-large");
  } finally {
    flushReadHook.current = null;
    await cleanupRepo(repo);
  }
});

// Usefulness: acceptance (ADR 0391) — a cancel during the control read leaves a failed write resumable.
test("a cancel during the control read leaves a failed task-file write resumable", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFromItems(repo, [
    { kind: "issue", number: 1, task: "t".repeat(9000) },
  ]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const controller = new AbortController();
  let armed = false;
  flushReadHook.current = async () => {
    if (!armed) return;
    armed = false;
    flushReadHook.current = null;
    controller.abort();
  };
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
        signal: controller.signal,
        writeTaskFile: async () => {
          armed = true;
          throw new Error("disk full");
        },
        createWorkTree: async ({ branch }) => {
          const path = join(prepared.workTreeRoot, `${prepared.id}-failed-write`);
          await mkdir(path, { recursive: true });
          return { path, canonicalPath: path, dev: "1", ino: "1", branch };
        },
      },
    });
    flushReadHook.current = null;
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(child.calls).toHaveLength(0);
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(stored.status).toBe("queued");
    expect(stored.reason ?? "").not.toContain("task-file-failed");

    const resumed = childDouble();
    const { exitCode: resumedExit } = await resumeBatch({
      runsRoot,
      id: prepared.id,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumed.spawn, installSignal: false },
    });
    expect(resumedExit).toBe(0);
    expect(resumed.calls).toHaveLength(1);
    expect(resumed.calls[0].args).toContain("--task-file");
  } finally {
    flushReadHook.current = null;
    await cleanupRepo(repo);
  }
});

// Usefulness: verifies the batch isolation list is stored and passed to children on start and resume.
test("a batch start and resume pass the stored isolation list to every child", async () => {
  const repo = await batchRepo();
  const prepared = await preparedFor(repo, [1, 2], {
    orchestrator: "claude",
    worker: "claude",
    reviewer: "claude",
    isolateRoles: ["worker", "reviewer"],
    items: [
      { key: 1, kind: "issue", number: 1, mode: "review-only", task: null },
      { key: 2, kind: "issue", number: 2, mode: "work-first", task: null },
    ],
  });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ hold: true });
  const controller = new AbortController();
  try {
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
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.settings.isolateRoles).toEqual(["worker", "reviewer"]);
    for (const call of first.calls) {
      expect(call.args[call.args.indexOf("--isolate-roles") + 1]).toBe("worker,reviewer");
    }
    const resumed = childDouble();
    const { exitCode } = await resumeBatch({
      runsRoot,
      id: prepared.id,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: resumed.spawn, installSignal: false },
    });
    expect(exitCode).toBe(0);
    expect(resumed.calls.length).toBeGreaterThan(0);
    for (const call of resumed.calls) {
      expect(call.args[call.args.indexOf("--isolate-roles") + 1]).toBe("worker,reviewer");
    }
  } finally {
    await cleanupRepo();
  }
});
