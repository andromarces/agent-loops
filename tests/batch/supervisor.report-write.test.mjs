import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";

const writes = vi.hoisted(() => []);
const hooks = vi.hoisted(() => ({ beforeWrite: null }));

vi.mock("../../src/lib/atomic-write.mjs", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    writeFileAtomic: async (file, text) => {
      let before = null;
      try {
        before = await readFile(file, "utf8");
      } catch {
        // A first write has no earlier record.
      }
      writes.push({ file, before, after: text });
      if (hooks.beforeWrite !== null) await hooks.beforeWrite(file, text);
      return actual.writeFileAtomic(file, text);
    },
  };
});

const { batchPaths, readLoop } = await import("../../src/batch/store.mjs");
const { readBatchStatus } = await import("../../src/batch/status.mjs");
const { newBatchId, runBatch } = await import("../../src/batch/supervisor.mjs");
const { removePath } = await import("../fs-helpers.mjs");
const { childDouble, waitForLaunch } = await import("./supervisor-helpers.mjs");
const { createControlRequest, removeControlRequest } = await import("../../src/batch/controls.mjs");

const summary = {
  changed: "the change",
  verified: "the checks",
  deferred: "nothing",
  notDone: "nothing",
  open: "none",
};

function valueAfter(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

function fakeGh() {
  return async (args) => {
    if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
      return {
        status: 1,
        stdout: "",
        stderr: "Could not resolve to a PullRequest with the number.",
      };
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (args.includes("state,blockedBy,body,title")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            state: "OPEN",
            blockedBy: { nodes: [] },
            body: "## Problem\nMissing.\n\n## Acceptance\n\n- one check\n",
          }),
          stderr: "",
        };
      }
      if (args.some((arg) => arg.includes("blockedBy"))) {
        return { status: 0, stdout: JSON.stringify({ blockedBy: { nodes: [] } }), stderr: "" };
      }
      if (args.includes("body")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            body: "## Problem\nMissing.\n\n## Acceptance\n\n- one check\n",
          }),
          stderr: "",
        };
      }
      if (args.includes("title")) {
        return { status: 0, stdout: JSON.stringify({ title: "An issue" }), stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { status: 0, stdout: JSON.stringify([]), stderr: "" };
    }
    if (args[0] === "repo" && args[1] === "view") {
      return { status: 0, stdout: JSON.stringify({ nameWithOwner: "o/r" }), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
}

// A prepared batch for the write case: no Git process starts.
async function preparedLoop() {
  const workTreeRoot = await mkdtemp(join(tmpdir(), "batch-report-write-root-"));
  return {
    prepared: {
      id: newBatchId(),
      repo: "/repo",
      repoKey: "report-write-key",
      base: "main",
      workTreeRoot,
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
    },
    workTreeRoot,
  };
}

const gitDeps = {
  // The prepared repository is a fake path, so the ADR read is answered in process.
  reserveAdrNumbers: async () => new Map(),
  createWorkTree: async ({ workTree, branch }) => ({
    path: workTree,
    canonicalPath: workTree,
    dev: "1",
    ino: "1",
    branch,
  }),
  verifyWorkTree: async () => null,
  reconcileLoop: async () => ({ status: "resume", reason: null, pr: null, requireCi: null }),
  cleanupLoop: async () => ({ removed: false, reason: "test" }),
};

// Usefulness: report building adds no loop checkpoint write beyond the status write.
test("a loop end writes the report in the same checkpoint write as the status", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  try {
    const spawn = async ({ args }) => {
      const transcript = valueAfter(args, "--transcript");
      await writeFile(
        transcript,
        JSON.stringify({
          events: [{ type: "action", action: { action: "finish", summary } }, { type: "gate" }],
          exitCode: 0,
          error: null,
          warnings: [],
        }),
      );
      return {
        pid: process.pid,
        startTime: null,
        done: Promise.resolve({ exitCode: 0 }),
        kill: () => {},
        hardKill: () => {},
        close: () => {},
      };
    };
    await runBatch({
      prepared,
      runsRoot: join(workTreeRoot, "runs"),
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn,
        installSignal: false,
      },
    });
    const loopFile = batchPaths(join(workTreeRoot, "runs")).loop(prepared.id, 1);
    const transitions = writes
      .filter((write) => write.file === loopFile)
      .map((write) => ({
        before: write.before === null ? null : JSON.parse(write.before),
        after: JSON.parse(write.after),
      }));
    const reportWrites = transitions.filter(
      (state) => state.after.report != null && state.before?.report == null,
    );
    expect(reportWrites).toHaveLength(1);
    expect(reportWrites[0].before.status).toBe("running");
    expect(reportWrites[0].after.status).toBe("succeeded");
    expect(reportWrites[0].after.report.summary).toEqual({ ...summary, notes: null });
    expect(
      transitions.some(
        (state) =>
          JSON.stringify(state.after.report) !== JSON.stringify(state.before?.report) &&
          state.after.status === state.before?.status,
      ),
    ).toBe(false);
  } finally {
    await removePath(workTreeRoot);
  }
});

// Usefulness: the write that advances the attempt count clears the earlier attempt's report in the
// same write, so a status read or a crash never sees the new count with the old report. Not
// redundant: the loop-end test observes only the report write.
test("the write that advances the attempt count clears the earlier report", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  const runsRoot = join(workTreeRoot, "runs");
  const first = childDouble({ hold: true });
  const controller = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: first.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    await waitForLaunch(first);
    controller.abort();
    const started = await run;
    expect(started.summary.loops[0].report.state).toBe("read");
    const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
    const mark = writes.length;
    const second = childDouble({ hold: true });
    const secondController = new AbortController();
    const resumed = runBatch({
      prepared: { ...prepared, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: second.spawn,
        installSignal: false,
        signal: secondController.signal,
      },
    });
    await waitForLaunch(second);
    const transitions = writes
      .slice(mark)
      .filter((write) => write.file === loopFile && write.before !== null)
      .map((write) => ({ before: JSON.parse(write.before), after: JSON.parse(write.after) }));
    const advance = transitions.find((state) => state.after.attempts > state.before.attempts);
    expect(advance).toBeDefined();
    expect(advance.before.report).not.toBeNull();
    expect(advance.after.report).toBeNull();
    secondController.abort();
    await resumed;
  } finally {
    await removePath(workTreeRoot);
  }
});

// Usefulness: a cancel after the attempt-count write restores the interrupted checkpoint's report
// with the count. Not redundant: the attempt-count test checks the forward write only.
test("a cancel after the attempt-count write restores the interrupted report", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  const runsRoot = join(workTreeRoot, "runs");
  const first = childDouble({ hold: true });
  const firstController = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: first.spawn,
        installSignal: false,
        signal: firstController.signal,
      },
    });
    await waitForLaunch(first);
    firstController.abort();
    await run;
    const original = await readLoop(runsRoot, prepared.id, 1);
    expect(original.status).toBe("interrupted");
    expect(original.report.state).toBe("read");
    const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
    let canceled = false;
    const secondController = new AbortController();
    hooks.beforeWrite = async (file, text) => {
      if (canceled || file !== loopFile) return;
      if (JSON.parse(text).attempts === original.attempts + 1) {
        canceled = true;
        secondController.abort();
      }
    };
    try {
      await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...gitDeps,
          notifier: async () => ({ spawned: false }),
          spawn: childDouble().spawn,
          installSignal: false,
          signal: secondController.signal,
        },
      });
    } finally {
      hooks.beforeWrite = null;
    }
    expect(canceled).toBe(true);
    const restored = await readLoop(runsRoot, prepared.id, 1);
    expect(restored.status).toBe("interrupted");
    expect(restored.attempts).toBe(original.attempts);
    expect(restored.report).toEqual(original.report);
  } finally {
    await removePath(workTreeRoot);
  }
});

// Usefulness: pre-spawn poll cancel restores prior status, count, and report in one write. Not redundant: earlier rollback test cancels after count write.
test("a cancel in the final control poll restores the prior status, count, and report", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  const runsRoot = join(workTreeRoot, "runs");
  const first = childDouble({ hold: true });
  const firstController = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: first.spawn,
        installSignal: false,
        signal: firstController.signal,
      },
    });
    await waitForLaunch(first);
    firstController.abort();
    await run;
    const original = await readLoop(runsRoot, prepared.id, 1);
    expect(original.status).toBe("interrupted");
    expect(original.report.state).toBe("read");
    const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
    const secondController = new AbortController();
    let created = false;
    hooks.beforeWrite = async (file, text) => {
      if (created || file !== loopFile) return;
      if (JSON.parse(text).status !== "running") return;
      created = true;
      const result = await createControlRequest({
        paths: batchPaths(runsRoot),
        batchId: prepared.id,
        record: {
          kind: "stop",
          batchId: prepared.id,
          item: 99,
          reason: "probe",
          keepClaim: false,
          createdAt: new Date().toISOString(),
        },
      });
      expect(result.created).toBe(true);
    };
    let removed = false;
    const mark = writes.length;
    try {
      await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...gitDeps,
          notifier: async () => ({ spawned: false }),
          spawn: childDouble().spawn,
          installSignal: false,
          signal: secondController.signal,
          removeControlRequest: async (args) => {
            await removeControlRequest(args);
            if (!removed && args.item === 99) {
              removed = true;
              secondController.abort();
            }
          },
        },
      });
    } finally {
      hooks.beforeWrite = null;
    }
    expect(created).toBe(true);
    expect(removed).toBe(true);
    const transitions = writes
      .slice(mark)
      .filter((write) => write.file === loopFile && write.before !== null)
      .map((write) => ({ before: JSON.parse(write.before), after: JSON.parse(write.after) }));
    const rollback = transitions.find(
      (state) => state.before.status === "running" && state.after.status === "interrupted",
    );
    expect(rollback).toBeDefined();
    expect(rollback.after.attempts).toBe(original.attempts);
    expect(rollback.after.report).toEqual(original.report);
    const restored = await readLoop(runsRoot, prepared.id, 1);
    expect(restored.status).toBe("interrupted");
    expect(restored.attempts).toBe(original.attempts);
    expect(restored.report).toEqual(original.report);
  } finally {
    await removePath(workTreeRoot);
  }
});

// Usefulness: a stop applied in the final control poll ends no running attempt, so the stopped
// checkpoint holds no earlier report. Not redundant: the cancel-only rollback restores the report.
test("a stop in the final control poll leaves the stopped checkpoint without a report", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  const runsRoot = join(workTreeRoot, "runs");
  const first = childDouble({ hold: true });
  const firstController = new AbortController();
  try {
    const run = runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: first.spawn,
        installSignal: false,
        signal: firstController.signal,
      },
    });
    await waitForLaunch(first);
    firstController.abort();
    await run;
    const original = await readLoop(runsRoot, prepared.id, 1);
    expect(original.status).toBe("interrupted");
    expect(original.report.state).toBe("read");
    const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
    let created = false;
    hooks.beforeWrite = async (file, text) => {
      if (created || file !== loopFile) return;
      if (JSON.parse(text).status !== "running") return;
      created = true;
      const result = await createControlRequest({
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
      expect(result.created).toBe(true);
    };
    let summary;
    try {
      const resumed = await runBatch({
        prepared: { ...prepared, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...gitDeps,
          notifier: async () => ({ spawned: false }),
          spawn: childDouble().spawn,
          installSignal: false,
        },
      });
      summary = resumed.summary;
    } finally {
      hooks.beforeWrite = null;
    }
    expect(created).toBe(true);
    const stopped = await readLoop(runsRoot, prepared.id, 1);
    expect(stopped.status).toBe("stopped");
    expect(stopped.attempts).toBe(original.attempts);
    expect(stopped.report ?? null).toBeNull();
    expect(summary.loops[0].report.state).toBe("missing");
  } finally {
    await removePath(workTreeRoot);
  }
});

// Usefulness: a stop request written while the selection checkpoint is stored is read before the
// spawn, so the child starts nothing and the checkpoint keeps the stopped state with its prior
// attempt count.
test("a stop request written during the selection checkpoint prevents the spawn", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  const runsRoot = join(workTreeRoot, "runs");
  const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
  const child = childDouble({ exitCode: 0 });
  let created = false;
  hooks.beforeWrite = async (file, text) => {
    if (created || file !== loopFile) return;
    const parsed = JSON.parse(text);
    if (parsed.status !== "running" || parsed.attemptReviewer == null) return;
    created = true;
    const result = await createControlRequest({
      paths: batchPaths(runsRoot),
      batchId: prepared.id,
      record: {
        kind: "stop",
        batchId: prepared.id,
        item: 1,
        reason: "stop during selection",
        keepClaim: false,
        createdAt: new Date().toISOString(),
      },
    });
    expect(result.created).toBe(true);
  };
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: child.spawn,
        installSignal: false,
      },
    });
  } finally {
    hooks.beforeWrite = null;
  }
  expect(created).toBe(true);
  expect(child.calls).toHaveLength(0);
  const stopped = await readLoop(runsRoot, prepared.id, 1);
  expect(stopped).toMatchObject({ status: "stopped", attempts: 0 });
});

function fallbackStopHarness(prepared, runsRoot) {
  const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
  const controller = new AbortController();
  let armed = false;
  let stopped = false;
  let former = null;
  let beforeStatus = null;
  hooks.beforeWrite = async (file, text) => {
    if (file !== loopFile) return;
    const parsed = JSON.parse(text);
    if (!armed && parsed.attempts === 2 && parsed.status === "running") {
      former = JSON.parse(await readFile(file, "utf8"));
      beforeStatus = (await readBatchStatus({ runsRoot, id: prepared.id })).loops[0];
      armed = true;
      return;
    }
    if (armed && !stopped && parsed.status === "running" && parsed.log !== former.log) {
      stopped = true;
      controller.abort();
    }
  };
  return {
    controller,
    get stopped() {
      return stopped;
    },
    get former() {
      return former;
    },
    get beforeStatus() {
      return beforeStatus;
    },
    reset() {
      hooks.beforeWrite = null;
    },
  };
}

// Usefulness: a stop before a reviewer fallback child starts restores the whole former checkpoint
// and leaves the batch status loop entry unchanged.
test("a stop before a reviewer fallback starts restores the former checkpoint", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  prepared.fallbackReviewer = { kind: "claude", model: null, effort: null };
  const runsRoot = join(workTreeRoot, "runs");
  const first = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "refused" });
  const second = childDouble({ exitCode: 0 });
  const harness = fallbackStopHarness(prepared, runsRoot);
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: (options) =>
          first.calls.length === 0 ? first.spawn(options) : second.spawn(options),
        installSignal: false,
        signal: harness.controller.signal,
      },
    });
    expect(harness.stopped).toBe(true);
    expect(second.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toEqual(harness.former);
    expect((await readBatchStatus({ runsRoot, id: prepared.id })).loops[0]).toEqual(
      harness.beforeStatus,
    );
  } finally {
    harness.reset();
    await removePath(workTreeRoot);
  }
});

// Usefulness: a stop before a worker fallback child starts restores the whole former checkpoint
// and leaves the batch status loop entry unchanged.
test("a stop before a worker fallback starts restores the former checkpoint", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  prepared.roles = {
    ...prepared.roles,
    worker: { kind: "opencode", model: "p/m1", effort: null },
  };
  prepared.fallbackWorkerModel = "p/m2";
  const runsRoot = join(workTreeRoot, "runs");
  const first = childDouble({
    exitCode: 1,
    workerRefusalModel: "p/m1",
    abort: "worker model refused",
  });
  const second = childDouble({ exitCode: 0 });
  const harness = fallbackStopHarness(prepared, runsRoot);
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: (options) =>
          first.calls.length === 0 ? first.spawn(options) : second.spawn(options),
        installSignal: false,
        signal: harness.controller.signal,
      },
    });
    expect(harness.stopped).toBe(true);
    expect(second.calls).toHaveLength(0);
    expect(await readLoop(runsRoot, prepared.id, 1)).toEqual(harness.former);
    expect((await readBatchStatus({ runsRoot, id: prepared.id })).loops[0]).toEqual(
      harness.beforeStatus,
    );
  } finally {
    harness.reset();
    await removePath(workTreeRoot);
  }
});

// Requirement: a task replaced in the final control poll never gets the earlier continuation back;
// other tests replace the task after the stop (issue #2683).
test("a set-task in the final control poll drops the reviewer fallback continuation", async () => {
  const { prepared, workTreeRoot } = await preparedLoop();
  prepared.fallbackReviewer = { kind: "claude", model: null, effort: null };
  const runsRoot = join(workTreeRoot, "runs");
  const loopFile = batchPaths(runsRoot).loop(prepared.id, 1);
  const first = childDouble({ exitCode: 1, reviewerRefusal: true, abort: "refused" });
  const second = childDouble({ exitCode: 0 });
  const mark = writes.length;
  let formerLog = null;
  let created = false;
  hooks.beforeWrite = async (file, text) => {
    if (created || file !== loopFile) return;
    const next = JSON.parse(text);
    if (next.attempts !== 2 || next.status !== "running") return;
    // The first write of attempt 2 sets the count. The next one is the selection checkpoint.
    if (formerLog === null) {
      formerLog = next.log;
      return;
    }
    if (next.log === formerLog) return;
    created = true;
    const at = new Date().toISOString();
    const result = await createControlRequest({
      paths: batchPaths(runsRoot),
      batchId: prepared.id,
      record: {
        kind: "set-task",
        batchId: prepared.id,
        item: 1,
        task: "The replacement task.",
        source: { kind: "inline", name: null, at },
        createdAt: at,
      },
    });
    expect(result.created).toBe(true);
  };
  try {
    await runBatch({
      prepared,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...gitDeps,
        notifier: async () => ({ spawned: false }),
        spawn: (options) =>
          first.calls.length === 0 ? first.spawn(options) : second.spawn(options),
        installSignal: false,
      },
    });
  } finally {
    hooks.beforeWrite = null;
  }
  try {
    expect(created).toBe(true);
    const states = writes
      .slice(mark)
      .filter((write) => write.file === loopFile)
      .map((write) => JSON.parse(write.after));
    // The continuation was stored before the replacement, so its absence later is a real clear.
    expect(states.some((state) => state.stoppedContinuation?.reviewerFallback === true)).toBe(true);
    const replaced = states.filter((state) => state.taskText === "The replacement task.");
    expect(replaced.length).toBeGreaterThan(0);
    for (const state of replaced) expect(state.stoppedContinuation ?? null).toBeNull();
    // Only the replacement task can start a child, and it uses the primary reviewer.
    expect(second.calls).toHaveLength(1);
    for (const call of second.calls) expect(valueAfter(call.args, "--reviewer")).toBe("agy");
  } finally {
    await removePath(workTreeRoot);
  }
});
