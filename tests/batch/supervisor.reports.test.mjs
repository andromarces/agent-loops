import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { readDecision } from "../../src/batch/decisions.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import {
  batchPaths,
  readLoop,
  readManifest,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
import { newBatchId, runBatch } from "../../src/batch/supervisor.mjs";
import { removePath } from "../fs-helpers.mjs";
import {
  SUMMARY,
  childDouble,
  cleanupRepo,
  deferred,
  fakeGh,
  fakeGitDeps,
  noNotify,
  roots,
  waitForLaunch,
  waitPrepared,
} from "./supervisor-helpers.mjs";

// Usefulness: an exit 4 loop keeps its finish summary and warnings on the normal path.
test("an exit 4 loop keeps its report on the normal path", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({
    exitCode: 4,
    pr: 42,
    summary: SUMMARY,
    warnings: ["delete by hand: old branch"],
  });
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
      },
    });
    expect(summary.loops[0].report).toMatchObject({
      state: "read",
      summary: SUMMARY,
      warnings: ["delete by hand: old branch"],
      transcriptRead: { ok: true },
    });
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an exit 4 loop keeps its finish summary and warnings on recovery.
test("an exit 4 loop keeps its report on recovery", async () => {
  const prepared = await waitPrepared([1]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({
    steps: 3,
    hold: true,
    pr: 42,
    summary: SUMMARY,
    warnings: ["delete by hand: old branch"],
  });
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
    expect(resumed.summary.loops[0].report).toMatchObject({
      state: "read",
      summary: SUMMARY,
      warnings: ["delete by hand: old branch"],
      transcriptRead: { ok: true },
    });
  } finally {
    await cleanupRepo();
  }
});

// A prepared batch for the report cases: no Git process starts.
async function preparedReportLoop() {
  const root = await mkdtemp(join(tmpdir(), "batch-report-root-"));
  roots.push(root);
  return {
    id: newBatchId(),
    repo: "/repo",
    repoKey: "report-key",
    base: "main",
    workTreeRoot: root,
    issues: [1],
    loops: 1,
    maxSteps: 10,
    setupCmd: null,
    setupTimeout: 600,
    taskTemplate: "Work {issue}",
    testCmd: null,
    testCmdTimeout: null,
    timeout: 3600,
    reviewerSandbox: null,
    roles: {
      orchestrator: { kind: "codex", model: null, effort: null },
      worker: { kind: "claude", model: null, effort: null },
      reviewer: { kind: "agy", model: null, effort: null },
    },
  };
}

// Usefulness: start, status, and an idle resume show the same stored loop report without a transcript read.
test("start, status, and resume show the same stored loop report", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const summary = {
    changed: "the change",
    verified: "the checks",
    deferred: "nothing",
    notDone: "nothing",
    open: "none",
    notes: "a later check",
  };
  const child = childDouble({ summary });
  const deps = {
    ...fakeGitDeps,
    notifier: noNotify,
    spawn: child.spawn,
    installSignal: false,
  };
  const started = await runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps,
  });
  expect(started.summary.loops[0].report.state).toBe("read");
  expect(started.summary.loops[0].report.summary).toEqual(summary);
  await removePath(child.calls[0].transcript);
  const status = await readBatchStatus({ runsRoot, id: prepared.id });
  expect(status.loops[0].report).toEqual(started.summary.loops[0].report);
  const resumed = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: { ...deps, spawn: childDouble().spawn },
  });
  expect(resumed.summary.loops[0].report).toEqual(started.summary.loops[0].report);
});

// Usefulness: a failed loop report names the error, the fatal turn test, and the run warnings.
test("a failed loop report carries the error, failed turn test, and warnings", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const failedTurnTest = { command: "pnpm test", status: "fail", exitCode: 1 };
  const warning = "turn temporary directory not removed, delete it by hand: /tmp/al-x";
  const child = childDouble({
    exitCode: 1,
    error: "the child failed",
    failedTurnTest,
    warnings: [warning],
  });
  const { exitCode, summary } = await runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
  });
  expect(exitCode).toBe(1);
  const report = summary.loops[0].report;
  expect(report.state).toBe("read");
  expect(report.summary).toBeNull();
  expect(report.error).toBe("the child failed");
  expect(report.failedTurnTest).toEqual(failedTurnTest);
  expect(report.warnings).toContain(warning);
});

// Usefulness: recovery writes the report in the status checkpoint from the transcript it reads.
test("a recovered transcript reports its finish summary", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
  const summary = {
    changed: "recovered",
    verified: "the checks",
    deferred: "nothing",
    notDone: "nothing",
    open: "none",
    notes: null,
  };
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
      events: [{ type: "action", action: { action: "finish", summary } }, { type: "gate" }],
      exitCode: 0,
      error: null,
    }),
  );
  const resumed = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: childDouble().spawn, installSignal: false },
  });
  expect(resumed.summary.loops[0].status).toBe("succeeded");
  expect(resumed.summary.loops[0].report.state).toBe("read");
  expect(resumed.summary.loops[0].report.summary).toEqual(summary);
});

// Usefulness: a stored loop without a report reads as missing, not as no error and no warnings.
test("a stored loop without a report reads as missing", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({
    exitCode: 1,
    error: "the child failed",
  });
  await runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
  });
  await updateLoop(runsRoot, prepared.id, 1, (loop) => {
    const next = { ...loop };
    delete next.report;
    return next;
  });
  const status = await readBatchStatus({ runsRoot, id: prepared.id });
  const report = status.loops[0].report;
  expect(report.state).toBe("missing");
  expect(report.transcriptRead.ok).toBe(false);
  expect(report.error).toBeNull();
  expect(report.warnings).toBeNull();
  expect(report.warningsOverflow).toBeNull();
});

// Usefulness: a loop end with no transcript reports the unread state, not a clean loop.
test("a loop end without a transcript reports the unread state", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const spawn = async () => {
    throw new Error("the spawn failed");
  };
  const { summary } = await runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
  });
  const report = summary.loops[0].report;
  expect(summary.loops[0].status).toBe("failed");
  expect(report.state).toBe("unread");
  expect(report.transcriptRead.ok).toBe(false);
  expect(report.error).toBeNull();
  expect(report.warnings).toBeNull();
  expect(report.warningsOverflow).toBeNull();
});

// Usefulness: a skipped loop with no attempt reports the explicit no-attempt state.
test("a skipped loop with no attempt reports the no-attempt state", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const { summary } = await runBatch({
    prepared,
    runsRoot,
    gh: fakeGh({ closed: new Set([1]) }),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: childDouble().spawn, installSignal: false },
  });
  const report = summary.loops[0].report;
  expect(summary.loops[0].status).toBe("skipped");
  expect(report.state).toBe("no-attempt");
  expect(report.warnings).toEqual([]);
  expect(report.warningsOverflow).toBe(0);
});

// Usefulness: a normal child completion reads its transcript once for steps and report.
test("a normal loop end reads its transcript once", async () => {
  const prepared = await waitPrepared([601]);
  const runsRoot = join(prepared.workTreeRoot, "runs");
  let reads = 0;
  const child = childDouble();
  const result = await runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      readTranscript: async () => {
        reads += 1;
        const transcript = child.calls[0].transcript;
        const text = await readFile(transcript, "utf8");
        await removePath(transcript);
        return text;
      },
    },
  });
  expect(reads).toBe(1);
  expect(result.summary.loops[0].status).toBe("succeeded");
  expect(result.summary.loops[0].report.state).toBe("read");
});

// Usefulness: every read error stores the shared unreadable reason in the loop report.
test("a read error stores the shared unreadable reason", async () => {
  const cases = [
    ["ENOENT", "the transcript is missing"],
    ["EACCES", "the transcript is unreadable"],
    ["EISDIR", "the transcript is unreadable"],
    ["EIO", "the transcript is unreadable"],
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const prepared = await waitPrepared([701 + index]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const result = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
        readTranscript: async () => {
          const error = new Error(`${cases[index][0]}: synthetic read failure`);
          error.code = cases[index][0];
          throw error;
        },
      },
    });
    expect(result.summary.loops[0].report.transcriptRead).toMatchObject({
      ok: false,
      reason: cases[index][1],
    });
  }
});

// Usefulness: a read error on an attempted loop refuses with the origin missing text.
test("a read error on an attempted loop keeps the missing refusal", async () => {
  const cases = ["ENOENT", "EACCES", "EISDIR", "EIO"];
  for (let index = 0; index < cases.length; index += 1) {
    const issue = 711 + index;
    const prepared = await waitPrepared([issue]);
    const runsRoot = join(prepared.workTreeRoot, "runs");
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ closed: new Set([issue]) }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    const transcript = batchPaths(runsRoot).transcript(prepared.id, issue);
    await updateLoop(runsRoot, prepared.id, issue, (loop) => ({
      ...loop,
      status: "interrupted",
      reason: "interrupted",
      skipReason: null,
      attempts: 1,
      transcript,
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
        readTranscript: async () => {
          const error = new Error(`${cases[index]}: synthetic read failure`);
          error.code = cases[index];
          throw error;
        },
      },
    });
    const loop = await readLoop(runsRoot, prepared.id, issue);
    expect(loop).toMatchObject({ status: "needs-owner", reason: "unverified-steps" });
    const decision = await readDecision(runsRoot, prepared.id, loop.decision);
    expect(decision?.ok).toBe(true);
    expect(decision.decision.evidence).toBe("the transcript is missing");
  }
});

// Usefulness: a trial result is stored only with the overlap report of the same finalizer.
test("two finalizers keep trial groups with the saved overlap groups", async () => {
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
  const reached = deferred();
  const gate = deferred();
  const trialA = [
    {
      pulls: [11, 12],
      paths: ["src/handler.mjs"],
      trialMerge: { merges: [], tests: "skipped" },
    },
  ];
  const overlapB = [{ pulls: [11, 12], paths: ["other.mjs"] }];
  const trialB = [
    {
      pulls: [11, 12],
      paths: ["other.mjs"],
      trialMerge: {
        merges: [
          { pr: 11, head: "head-11", conflicts: [] },
          { pr: 12, head: "head-12", conflicts: [] },
        ],
        tests: "passed",
      },
    },
  ];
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
        trialMergeGroupsOf: async () => {
          reached.resolve();
          await gate.promise;
          return trialA;
        },
      },
    });
    await reached.promise;
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      overlapGroups: overlapB,
      overlapIncomplete: [],
      trialMergeGroups: trialB,
    }));
    gate.resolve();
    const { summary } = await run;
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.overlapGroups).toEqual(overlapB);
    expect(manifest.trialMergeGroups).toEqual(trialB);
    expect(summary.overlapGroups).toEqual(overlapB);
    expect(summary.trialMergeGroups).toEqual(trialB);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a saved report without a trial result is never given a later finalizer's trial.
test("a saved report without a trial keeps no later trial result", async () => {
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
  const reached = deferred();
  const gate = deferred();
  const trialA = [
    {
      pulls: [11, 12],
      paths: ["src/handler.mjs"],
      trialMerge: { merges: [], tests: "skipped" },
    },
  ];
  const overlapB = [{ pulls: [11, 12], paths: ["other.mjs"] }];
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
        trialMergeGroupsOf: async () => {
          reached.resolve();
          await gate.promise;
          return trialA;
        },
      },
    });
    await reached.promise;
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      overlapGroups: overlapB,
      overlapIncomplete: [],
    }));
    gate.resolve();
    const { summary } = await run;
    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.overlapGroups).toEqual(overlapB);
    expect(manifest.trialMergeGroups).toBeUndefined();
    expect(summary.overlapGroups).toEqual(overlapB);
    expect(summary.trialMergeGroups).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a loop that fails at setup names the exit code and stderr in the JSON report, in
// batch status, and on stderr, so the owner acts without rerunning the command (issue 2164).
test("a failed setup records its cause in the report, status, and stderr", async () => {
  const prepared = { ...(await preparedReportLoop()), setupCmd: "install", setupTimeout: 600 };
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble();
  const written = [];
  const originalWrite = process.stderr.write;
  const originalError = console.error;
  process.stderr.write = (chunk, ...rest) => {
    written.push(String(chunk));
    return originalWrite.call(process.stderr, chunk, ...rest);
  };
  console.error = (...args) => {
    written.push(args.map(String).join(" "));
    return originalError.apply(console, args);
  };
  try {
    const started = await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        execBounded: async () => ({
          exitCode: 127,
          timedOut: false,
          isCanceled: false,
          stderr: "npm: not found",
        }),
      },
    });
    expect(child.calls).toHaveLength(0);
    const loop = started.summary.loops[0];
    expect(loop.status).toBe("failed");
    expect(loop.reason).toBe("setup-failed");
    expect(loop.report.state).toBe("no-attempt");
    expect(loop.report.error).toContain("exit");
    expect(loop.report.error).toContain("127");
    expect(loop.report.error).toContain("npm: not found");
    expect(written.join("")).toContain("setup-failed: exit 127");
    const status = await readBatchStatus({ runsRoot, id: prepared.id });
    expect(status.loops[0].report.error).toBe(loop.report.error);
  } finally {
    process.stderr.write = originalWrite;
    console.error = originalError;
  }
});
