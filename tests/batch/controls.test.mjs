import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { runBatchMain } from "../../src/batch/cli.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import { batchPaths, readLoop } from "../../src/batch/store.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { setLogsToStderr } from "../../src/lib/log.mjs";
import { pollUntil } from "../wait-helpers.mjs";
import {
  batchRepo,
  childDouble,
  cleanupRepo,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
  waitForLaunch,
  waitForStatus,
} from "./supervisor-helpers.mjs";

async function runQuiet(argv) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runBatchMain(argv);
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
    expect(stopped.claim).toBe("kept");
    expect((await readLoop(runsRoot, prepared.id, 2)).status).toBe("running");
    expect((await stat(batchPaths(runsRoot).claim(prepared.repoKey, 1))).isFile()).toBe(true);
    child.pending[1].resolve({ exitCode: 0 });
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(0);
    expect(summary.status).toBe("completed");
    expect(summary.loops.find((loop) => loop.issue === 1)).toMatchObject({
      status: "stopped",
      reason: "stopped by owner",
      claim: "kept",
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
    expect(stopped.claim).toBe("released");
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
    expect((await readLoop(runsRoot, prepared.id, 2)).status).toBe("stopped");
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
