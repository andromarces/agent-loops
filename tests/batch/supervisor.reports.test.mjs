import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { readDecision } from "../../src/batch/decisions.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import {
  batchPaths,
  createBatchStore,
  readLoop,
  readManifest,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
import { queuedLoop } from "../../src/batch/loop-records.mjs";
import { createControlRequest } from "../../src/batch/controls.mjs";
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
  waitForStatus,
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

// Usefulness: attempt 2 starts with no report, so a running loop never shows attempt 1's abort.
// Not redundant: no other test reads the checkpoint between an interrupted end and the next end.
test("a relaunch after a stop shows no report while the new attempt runs", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ hold: true });
  const firstRun = new AbortController();
  const run = runBatch({
    prepared,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: first.spawn,
      installSignal: false,
      signal: firstRun.signal,
    },
  });
  await waitForLaunch(first);
  firstRun.abort();
  const { summary } = await run;
  expect(summary.loops[0].status).toBe("interrupted");
  expect(summary.loops[0].report.state).toBe("read");
  const second = childDouble({ hold: true });
  const secondRun = new AbortController();
  const resumed = runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: second.spawn,
      installSignal: false,
      signal: secondRun.signal,
    },
  });
  await waitForLaunch(second);
  const running = await readLoop(runsRoot, prepared.id, 1);
  expect(running.status).toBe("running");
  expect(running.attempts).toBe(2);
  expect(running.report ?? null).toBeNull();
  secondRun.abort();
  await resumed;
});

// Usefulness: a needs-owner write during a running attempt clears the earlier attempt's report.
// Not redundant: no other test writes needs-owner while the checkpoint holds an older report.
test("a needs-owner write during a running attempt shows no earlier report", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ hold: true });
  const controller = new AbortController();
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
  expect(summary.loops[0].report.state).toBe("read");
  await updateLoop(runsRoot, prepared.id, 1, (loop) => ({
    ...loop,
    status: "running",
    attempts: 2,
    pid: process.pid,
    startTime: null,
  }));
  const resumed = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      spawn: childDouble().spawn,
      installSignal: false,
      processStartTime: async () => null,
    },
  });
  expect(resumed.summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "unverified-process-identity",
  });
  expect(resumed.summary.loops[0].report.state).toBe("missing");
  expect((await readLoop(runsRoot, prepared.id, 1)).report ?? null).toBeNull();
});

// A stored running loop whose recorded child is dead, with a readable transcript and one attempt.
async function runningDeadChildBatch() {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const item = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const manifest = {
    id: prepared.id,
    repo: prepared.repo,
    repoKey: prepared.repoKey,
    base: prepared.base,
    workTreeRoot: prepared.workTreeRoot,
    issues: [1],
    items: [item],
    status: "running",
    settings: { loops: 1, maxSteps: 10 },
  };
  const loop = {
    ...queuedLoop(paths, prepared.id, item, 10),
    status: "running",
    attempts: 1,
    pid: 999999,
    startTime: null,
    stepsUsed: 1,
    remainingSteps: 9,
  };
  await createBatchStore(runsRoot, manifest, [loop]);
  await writeFile(
    loop.transcript,
    JSON.stringify({
      events: [
        { type: "action", action: { action: "abort", reason: "The child failed." } },
        { type: "gate" },
      ],
      exitCode: 1,
      error: "The child failed.",
      warnings: [],
    }),
  );
  return { prepared, runsRoot, paths };
}

function stopRequest(batchId) {
  return {
    kind: "stop",
    batchId,
    item: 1,
    reason: "probe",
    keepClaim: true,
    createdAt: new Date().toISOString(),
  };
}

function setTaskRequest(batchId) {
  return {
    kind: "set-task",
    batchId,
    item: 1,
    task: "new task",
    source: { kind: "inline", name: null, at: new Date().toISOString() },
    createdAt: new Date().toISOString(),
  };
}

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

// Usefulness: a pre-spawn spawn failure keeps the former missing report, not a new attempt report.
test("a pre-spawn spawn failure keeps the former missing report", async () => {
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
  expect(report.state).toBe("missing");
  expect(report.transcriptRead.ok).toBe(false);
  expect(report.error).toBeNull();
  expect(report.warnings).toBeNull();
  expect(report.warningsOverflow).toBeNull();
});

// Usefulness: a resumed loop with one completed transcript segment and a failed spawn keeps its
// former report, because the failed launch never started an attempt to report.
test("a failed spawn on a resumed loop keeps the former report", async () => {
  const prepared = await preparedReportLoop();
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
    const former = await readLoop(runsRoot, prepared.id, 1);
    expect(former.status).toBe("interrupted");
    expect(former.report.state).toBe("read");
    const spawn = async () => {
      throw new Error("the spawn failed");
    };
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    expect(summary.loops[0].status).toBe("failed");
    expect(summary.loops[0].report).toEqual(former.report);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a failed spawn on an older record without a report field keeps the report absent
// and never builds a report for the attempt that did not start.
test("a failed spawn keeps an absent report absent on an older record", async () => {
  const prepared = await preparedReportLoop();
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
    await updateLoop(runsRoot, prepared.id, 1, (loop) => {
      const next = { ...loop };
      delete next.report;
      return next;
    });
    const spawn = async () => {
      throw new Error("the spawn failed");
    };
    const { summary } = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    const stored = await readLoop(runsRoot, prepared.id, 1);
    expect(summary.loops[0].status).toBe("failed");
    expect("report" in stored).toBe(false);
    expect(summary.loops[0].report.state).toBe("missing");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a skipped loop with no attempt stores no report, and the summary reads it as missing.
test("a skipped loop with no attempt stores no report", async () => {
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
  expect(report.state).toBe("missing");
  expect(report.warnings).toBeNull();
  expect(report.warningsOverflow).toBeNull();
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

// Usefulness: live-child stop reads once and stores its report read or unread. Not redundant: offline and recovery stops have read tests.
test("a live-child stop reads the transcript once and stores its report", async () => {
  for (const unreadable of [false, true]) {
    const prepared = await preparedReportLoop();
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const child = childDouble({ hold: true, steps: 2, pr: 42, abort: "The child failed." });
    let reads = 0;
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
          readTranscript: async (file) => {
            reads += 1;
            if (unreadable) {
              const error = new Error("synthetic read failure");
              error.code = "EACCES";
              throw error;
            }
            const text = await readFile(file, "utf8");
            await removePath(file);
            return text;
          },
        },
      });
      await waitForLaunch(child);
      const created = await createControlRequest({
        paths: batchPaths(runsRoot),
        batchId: prepared.id,
        record: stopRequest(prepared.id),
      });
      expect(created.created).toBe(true);
      const stopped = await waitForStatus(runsRoot, prepared.id, 1, "stopped");
      await run;
      expect(reads).toBe(1);
      expect(stopped.report.state).toBe(unreadable ? "unread" : "read");
    } finally {
      await removePath(prepared.workTreeRoot);
    }
  }
});

// Usefulness: live task replacement with unreadable steps stores the ended attempt report unread or read. Not redundant: other needs-owner tests cover other reasons.
test("a live task replacement with unreadable steps stores the ended report", async () => {
  for (const unreadable of [true, false]) {
    const prepared = await preparedReportLoop();
    const runsRoot = join(prepared.workTreeRoot, "runs");
    const child = childDouble({ hold: true });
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
          readTranscript: async () => {
            if (unreadable) {
              const error = new Error("synthetic read failure");
              error.code = "EACCES";
              throw error;
            }
            return JSON.stringify({
              events: [{ type: "result", role: "worker", stepsUsed: null }, { type: "gate" }],
              exitCode: 130,
              error: "The child failed.",
            });
          },
        },
      });
      await waitForLaunch(child);
      const created = await createControlRequest({
        paths: batchPaths(runsRoot),
        batchId: prepared.id,
        record: setTaskRequest(prepared.id),
      });
      expect(created.created).toBe(true);
      const finalLoop = await waitForStatus(runsRoot, prepared.id, 1, "needs-owner");
      await run;
      expect(finalLoop.reason).toBe("unverified-steps");
      expect(finalLoop.taskText).toBe("new task");
      expect(finalLoop.report?.state ?? null).toBe(unreadable ? "unread" : "read");
      if (!unreadable) expect(finalLoop.report.error).toBe("The child failed.");
    } finally {
      await removePath(prepared.workTreeRoot);
    }
  }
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

// Usefulness: a recovery that ends a running attempt on an unreadable transcript stores the
// unread report, so the summary never shows a missing report for a finished attempt.
test("a recovery with an unreadable transcript stores an unread report", async () => {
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
    await writeFile(loop.transcript, "{not json");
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
    expect(resumed.summary.loops[0].report.state).toBe("unread");
    expect((await readLoop(runsRoot, prepared.id, 1)).report.state).toBe("unread");
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a resume of an interrupted loop with an unavailable transcript keeps the readable
// report of the attempt that ended. Not redundant: the running recovery test stores an unread report.
test("a resume of an interrupted loop with an unavailable transcript keeps the report", async () => {
  const prepared = await preparedReportLoop();
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const first = childDouble({ hold: true });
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
  const original = await readLoop(runsRoot, prepared.id, 1);
  expect(original.status).toBe("interrupted");
  expect(original.report.state).toBe("read");
  await removePath(original.transcript);
  const resumed = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: childDouble().spawn, installSignal: false },
  });
  expect(resumed.summary.loops[0]).toMatchObject({
    status: "needs-owner",
    reason: "unverified-steps",
  });
  expect(resumed.summary.loops[0].report.state).toBe("read");
  expect((await readLoop(runsRoot, prepared.id, 1)).report.state).toBe("read");
});

// Usefulness: a pending stop accepted by the replacement supervisor ends the dead child's attempt
// and stores its readable report. Not redundant: the final pre-spawn stop stores no report.
test("a pending stop keeps the report of a dead child's attempt", async () => {
  const { prepared, runsRoot, paths } = await runningDeadChildBatch();
  const created = await createControlRequest({
    paths,
    batchId: prepared.id,
    record: stopRequest(prepared.id),
  });
  expect(created.created).toBe(true);
  const resumed = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      installSignal: false,
      processStartTime: async () => null,
    },
  });
  const stopped = await readLoop(runsRoot, prepared.id, 1);
  expect(stopped.status).toBe("stopped");
  expect(stopped.report.state).toBe("read");
  expect(stopped.report.error).toBe("The child failed.");
  expect(resumed.summary.loops[0].report.state).toBe("read");
});

// Usefulness: a stop picked up during recovery after the recorded child died ends that attempt and
// stores its readable report. Not redundant: the pending-stop case is read before recovery runs.
test("a recovery stop keeps the report of a dead child's attempt", async () => {
  const { prepared, runsRoot, paths } = await runningDeadChildBatch();
  let created = false;
  const resumed = await runBatch({
    prepared: { ...prepared, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      notifier: noNotify,
      installSignal: false,
      processStartTime: async () => {
        if (!created) {
          created = true;
          await createControlRequest({
            paths,
            batchId: prepared.id,
            record: stopRequest(prepared.id),
          });
        }
        return null;
      },
    },
  });
  expect(created).toBe(true);
  const stopped = await readLoop(runsRoot, prepared.id, 1);
  expect(stopped.status).toBe("stopped");
  expect(stopped.report.state).toBe("read");
  expect(stopped.report.error).toBe("The child failed.");
  expect(resumed.summary.loops[0].report.state).toBe("read");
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

// Usefulness: a finalizer that read the manifest before a retry clear cannot persist its stale
// report or failed status over the cleared state, so the later finalizer stores the fresh report.
// Not redundant: it covers a clear that lands while another finalizer is computing.
test("an older finalizer cannot win over a retry clear", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMerge: true,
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
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
    [13, ["src/shared.mjs"]],
  ]);
  const trialMergeGroupsOf = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  const deps = {
    ...fakeGitDeps,
    notifier: noNotify,
    spawn,
    installSignal: false,
    execBounded: async () => ({ exitCode: 0, isCanceled: false }),
    trialMergeGroupsOf,
  };
  const reached = deferred();
  const gate = deferred();
  let gated = false;
  const inner = fakeGh({ files });
  const gh = async (args, cwd) => {
    if (
      !gated &&
      args[0] === "pr" &&
      args[1] === "view" &&
      args[2] === "11" &&
      args.some((arg) => String(arg).startsWith("changedFiles"))
    ) {
      gated = true;
      reached.resolve();
      await gate.promise;
    }
    return inner(args, cwd);
  };
  try {
    await runBatch({ prepared, runsRoot, gh: fakeGh({ files }), deps });

    // The state an older finalizer reads: two loops succeeded, the retried loop failed, the batch
    // is not terminal, and an old report is stored.
    await updateLoop(runsRoot, prepared.id, 2, (loop) => ({
      ...loop,
      status: "failed",
      reason: "exit-1",
      pr: null,
      prUndeclared: null,
      attempts: 1,
    }));
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      status: "running",
      overlapGroups: [],
      overlapIncomplete: [],
      trialMergeGroups: undefined,
    }));

    const older = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps,
    });
    await reached.promise;
    // The retry success clears the state while the older finalizer is still reading.
    await updateLoop(runsRoot, prepared.id, 2, (loop) => ({
      ...loop,
      status: "succeeded",
      reason: null,
      pr: 12,
      prUndeclared: null,
      attempts: 1,
    }));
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
    gate.resolve();
    await older;

    const afterOlder = await readManifest(runsRoot, prepared.id);
    expect(afterOlder.status).toBe("running");
    expect(afterOlder.overlapGroups).toBeUndefined();
    expect(afterOlder.completionCleared).toBe(true);

    const newer = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps,
    });
    expect(newer.summary.status).toBe("completed");
    expect(newer.summary.overlapGroups).toEqual([
      { pulls: [11, 12, 13], paths: ["src/shared.mjs"] },
    ]);
    const final = await readManifest(runsRoot, prepared.id);
    expect(final.status).toBe("completed");
    expect(final.overlapGroups).toEqual([{ pulls: [11, 12, 13], paths: ["src/shared.mjs"] }]);
    expect(final.trialMergeGroups).toHaveLength(1);
    expect(final.completionCleared).toBeUndefined();
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a refused finalizer derives its result from the current persisted manifest and loop
// records, so it does not report a failed loop after the newer finalizer completed. Not redundant:
// it covers the newer finalizer finishing first.
test("a refused finalizer reports the current completed state", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMerge: true,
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
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
    [13, ["src/shared.mjs"]],
  ]);
  const trialMergeGroupsOf = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  const deps = {
    ...fakeGitDeps,
    notifier: noNotify,
    spawn,
    installSignal: false,
    execBounded: async () => ({ exitCode: 0, isCanceled: false }),
    trialMergeGroupsOf,
  };
  const reached = deferred();
  const gate = deferred();
  let gated = false;
  const inner = fakeGh({ files });
  const gh = async (args, cwd) => {
    if (
      !gated &&
      args[0] === "pr" &&
      args[1] === "view" &&
      args[2] === "11" &&
      args.some((arg) => String(arg).startsWith("changedFiles"))
    ) {
      gated = true;
      reached.resolve();
      await gate.promise;
    }
    return inner(args, cwd);
  };
  try {
    await runBatch({ prepared, runsRoot, gh: fakeGh({ files }), deps });

    await updateLoop(runsRoot, prepared.id, 2, (loop) => ({
      ...loop,
      status: "failed",
      reason: "exit-1",
      pr: null,
      prUndeclared: null,
      attempts: 1,
    }));
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      status: "running",
      overlapGroups: [],
      overlapIncomplete: [],
      trialMergeGroups: undefined,
    }));

    const older = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh,
      deps,
    });
    await reached.promise;
    await updateLoop(runsRoot, prepared.id, 2, (loop) => ({
      ...loop,
      status: "succeeded",
      reason: null,
      pr: 12,
      prUndeclared: null,
      attempts: 1,
    }));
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

    const newer = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps,
    });
    expect(newer.summary.status).toBe("completed");
    gate.resolve();
    const refused = await older;

    expect(refused.exitCode).toBe(0);
    expect(refused.summary.status).toBe("completed");
    expect(refused.summary.loops.map((loop) => loop.status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: an older finalizer that awaits its notification cannot mark the newer epoch as
// notified, so the newer finalizer still sends its completion notification once. Not redundant:
// it covers an epoch advance during the notification write.
test("a refused finalizer cannot suppress the newer completion notification", async () => {
  const prepared = await waitPrepared([1, 2, 3], {
    trialMerge: true,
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
  const files = new Map([
    [11, ["src/shared.mjs"]],
    [12, ["src/shared.mjs"]],
    [13, ["src/shared.mjs"]],
  ]);
  const trialMergeGroupsOf = async (options) =>
    options.groups.map((group) => ({
      ...group,
      trialMerge: { merges: [], tests: "skipped" },
    }));
  const deps = {
    ...fakeGitDeps,
    spawn,
    installSignal: false,
    execBounded: async () => ({ exitCode: 0, isCanceled: false }),
    trialMergeGroupsOf,
  };
  const notified = [];
  const reached = deferred();
  const gate = deferred();
  const notifier = async (event) => {
    notified.push(event.kind);
    if (notified.length === 1) {
      reached.resolve();
      await gate.promise;
    }
    return { spawned: false, ok: true };
  };
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: { ...deps, notifier: noNotify },
    });
    await updateManifest(runsRoot, prepared.id, (value) => {
      const next = {
        ...value,
        status: "running",
        completionEpoch: 1,
      };
      delete next.overlapGroups;
      delete next.overlapIncomplete;
      delete next.trialMergeGroups;
      delete next.completionNotified;
      return next;
    });

    const older = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: { ...deps, notifier },
    });
    await reached.promise;
    await updateManifest(runsRoot, prepared.id, (value) => {
      const next = {
        ...value,
        status: "running",
        completionCleared: true,
        completionEpoch: 2,
      };
      delete next.overlapGroups;
      delete next.overlapIncomplete;
      delete next.trialMergeGroups;
      return next;
    });
    gate.resolve();
    await older;
    expect(notified).toHaveLength(1);
    const afterOlder = await readManifest(runsRoot, prepared.id);
    expect(afterOlder.completionNotified).toBeUndefined();

    const newer = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh({ files }),
      deps: { ...deps, notifier },
    });
    expect(newer.summary.status).toBe("completed");
    expect(notified).toHaveLength(2);
    expect((await readManifest(runsRoot, prepared.id)).completionNotified).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a start finalizer refused at its notification write stops every later side effect
// and reports the state the retry persisted. Not redundant: it covers the refusal point after the
// status write.
test("a start finalizer refused at its notification write reports the newer state", async () => {
  const prepared = await waitPrepared([1], { setupCmd: "install the deps" });
  const runsRoot = join(prepared.workTreeRoot, "runs");
  const child = childDouble({ pr: 11 });
  let retryPhase = false;
  const execBounded = async () =>
    retryPhase ? { exitCode: 0, isCanceled: false } : { exitCode: 1, isCanceled: false };
  const reached = deferred();
  const gate = deferred();
  const firstNotes = [];
  const notifier = async (event) => {
    firstNotes.push(event.kind);
    reached.resolve();
    await gate.promise;
    return { spawned: false, ok: true };
  };
  try {
    const start = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier,
        spawn: child.spawn,
        installSignal: false,
        execBounded,
      },
    });
    await reached.promise;
    expect(firstNotes).toEqual(["batch-completed"]);

    retryPhase = true;
    const resumed = await runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        execBounded,
      },
    });
    expect(resumed.summary.status).toBe("completed");
    gate.resolve();
    const older = await start;

    expect(older.exitCode).toBe(0);
    expect(older.summary.status).toBe("completed");
    expect(older.summary.loops.map((loop) => loop.status)).toEqual(["succeeded"]);
    expect((await readManifest(runsRoot, prepared.id)).completionNotified).toBe(true);
  } finally {
    await cleanupRepo();
  }
});

// Usefulness: a canceled finalizer cannot overwrite a completed status stored in the same epoch,
// even after the batch retried a loop. Not redundant: it covers the removed retry exception.
test("a canceled retry finalizer preserves a completed status in its epoch", async () => {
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
  const reached = deferred();
  const gate = deferred();
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh({ files }),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        installSignal: false,
        trialMergeGroupsOf: async (options) =>
          options.groups.map((group) => ({
            ...group,
            trialMerge: { merges: [], tests: "skipped" },
          })),
      },
    });

    await updateManifest(runsRoot, prepared.id, (value) => {
      const next = {
        ...value,
        status: "running",
        completionEpoch: 1,
        completionCleared: true,
        setupRetryIssues: [2],
      };
      delete next.overlapGroups;
      delete next.overlapIncomplete;
      delete next.trialMergeGroups;
      return next;
    });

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
        trialMergeGroupsOf: async (options) => {
          reached.resolve();
          await gate.promise;
          return options.groups.map((group) => ({
            ...group,
            trialMerge: { merges: [], tests: "skipped" },
          }));
        },
      },
    });
    await reached.promise;
    // A second resume completes first in the same epoch.
    await updateManifest(runsRoot, prepared.id, (value) => ({
      ...value,
      status: "completed",
      completionCleared: undefined,
      overlapGroups: [{ pulls: [11, 12], paths: ["src/shared.mjs"] }],
      overlapIncomplete: [],
      trialMergeGroups: [
        {
          pulls: [11, 12],
          paths: ["src/shared.mjs"],
          trialMerge: { merges: [], tests: "skipped" },
        },
      ],
    }));
    controller.abort();
    gate.resolve();
    await running;

    const manifest = await readManifest(runsRoot, prepared.id);
    expect(manifest.status).toBe("completed");
    expect(manifest.overlapGroups).toEqual([{ pulls: [11, 12], paths: ["src/shared.mjs"] }]);
    expect(manifest.trialMergeGroups).toHaveLength(1);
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
