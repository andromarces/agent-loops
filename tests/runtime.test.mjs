import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory for the tests that switch it on (see `cleanRepoGit` in
// git-helpers.mjs). Every other test, and every other command, reaches the real `execa`.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer && command === "git"
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

vi.mock("../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, exec: vi.fn(actual.exec) };
});

// Answers the main work tree evidence of each worker turn from `mainTree.turns`, when a test sets
// it, so that test needs no linked work tree. With `turns` null, the mock calls the real reads.
const mainTree = vi.hoisted(() => ({ turns: null, turn: {} }));
vi.mock("../src/lib/evidence/main-work-tree-change.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    readMainWorkTree: async (cwd, options = {}) => {
      if (mainTree.turns === null) return real.readMainWorkTree(cwd, options);
      if (!options.since) return { root: cwd };
      mainTree.turn = mainTree.turns.shift() ?? {};
      return { root: cwd, fastForward: mainTree.turn.fastForward ?? null };
    },
    diffMainWorkTree: (before, after) =>
      mainTree.turns === null
        ? real.diffMainWorkTree(before, after)
        : (mainTree.turn.changed ?? []),
    diffMainWorkTreeInTurn: (before, after, candidates, options) =>
      mainTree.turns === null
        ? real.diffMainWorkTreeInTurn(before, after, candidates, options)
        : (mainTree.turn.inTurn ?? []),
  };
});
vi.mock("../src/lib/evidence/main-work-tree-watch.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    startMainWorkTreeWatch: async (root, options) =>
      mainTree.turns === null
        ? real.startMainWorkTreeWatch(root, options)
        : { take: async () => ({ failed: false, candidates: [] }), stop: async () => {} },
  };
});

import { ExecError, exec } from "../src/lib/exec.mjs";
import { runClaude } from "../src/agents/claude.mjs";
import { runAgy } from "../src/agents/agy.mjs";
import { MutationError, reviewedState, snapshot } from "../src/lib/snapshot.mjs";
import { runChild } from "../src/child-turn.mjs";
import { runLoop } from "../src/runtime.mjs";
import { workerPrompt } from "../src/prompts/worker.mjs";
import { setVerbose } from "../src/lib/log.mjs";
import { sha256 } from "../src/lib/hash.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import {
  cleanRepoGit,
  createCleanRepoDir,
  createLinkedWorkTree,
  createTempRepo,
  gitAbortingPostTurn,
} from "./git-helpers.mjs";

afterEach(() => {
  gitDouble.answer = null;
  mainTree.turns = null;
});

// A parsed closing block, so a case that asserts its own turns takes no repair turn.
const CHILD_REPORT = "Conclusion: done\nWhy: ok\nBlockers: none";

// A directory with a `.git` directory, with `git` answered from memory. A case that does not
// assert a Git result starts no `git` process. The caller removes the directory with `removePath`.
async function cleanRepo() {
  gitDouble.answer = cleanRepoGit;
  return createCleanRepoDir();
}

// 1. Usefulness: verifies orchestrator dispatches worker first.
test("orchestrator dispatches worker first", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const workerReplies = [CHILD_REPORT];
    const orchAdapter = scripted(orchReplies);
    const workerAdapter = scripted(workerReplies);
    const reviewerAdapter = scripted([]);

    const result = await runLoop({
      task: "Task 1",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    expect(workerAdapter.recorded.length).toBe(1);
    expect(workerAdapter.recorded[0].prompt).toContain("start work");
    expect(reviewerAdapter.recorded.length).toBe(0);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: acceptance #2484: the headless path passes the run's --timeout into the first
// worker prompt, so a batch loop's worker knows its turn limit.
test("a headless worker prompt states the run timeout", async () => {
  const repo = await cleanRepo();
  try {
    const finish = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      finish,
    ]);
    const workerAdapter = scripted([CHILD_REPORT]);

    await runLoop({
      task: "Task 2484",
      cwd: repo,
      maxSteps: 5,
      timeout: 42,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });

    expect(workerAdapter.recorded[0].prompt).toContain("This turn has a time limit of 42 seconds.");
  } finally {
    await removePath(repo);
  }
});

// Usefulness: #826. The headless worker, like a role worker, gets the run task once, on its first
// turn, so the two paths keep one prompt contract.
test("a headless worker sees the run task on its first turn only", async () => {
  const repo = await cleanRepo();
  try {
    const finish = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({ action: "run_worker", prompt: "keep going" }),
      finish,
    ]);
    const workerAdapter = scripted(["one", "two"]);

    await runLoop({
      task: "Task 826",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });

    const [first, second] = workerAdapter.recorded.map((call) => call.prompt);
    expect(first).toContain("Init task:\nTask 826");
    expect(second).not.toContain("Task 826");
  } finally {
    await removePath(repo);
  }
});

// Usefulness: the first worker turn of a resumed attempt states the uncommitted edits when the
// worker starts a new session. Not redundant: it pins the new-session delivery of the worker note.
test("a new worker session receives the uncommitted-edits note", async () => {
  const repo = await cleanRepo();
  try {
    const note =
      "The work tree holds uncommitted edits from a turn under the replaced task. Check them against this task before you build on them.";
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const workerAdapter = scripted(["worker did task"]);
    await runLoop({
      task: "Task replacement",
      workerNote: note,
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });
    expect(workerAdapter.recorded[0].prompt).toContain(note);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: a retained worker session suppresses the init task, so the worker note is the only
// place the warning can reach the first worker turn. Not redundant: it pins the retained path.
test("a retained worker session receives the uncommitted-edits note", async () => {
  const repo = await cleanRepo();
  try {
    const note =
      "The work tree holds uncommitted edits from a turn under the replaced task. Check them against this task before you build on them.";
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const workerAdapter = scripted(["worker did task"]);
    await runLoop({
      task: "Task replacement",
      workerNote: note,
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: "retained-worker", taskSentTo: "retained-worker" },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });
    const prompt = workerAdapter.recorded[0].prompt;
    expect(prompt).toContain(note);
    expect(prompt).not.toContain("Init task:\nTask replacement");
  } finally {
    await removePath(repo);
  }
});

// Usefulness: acceptance #1494 on the headless path. The first worker turn carries the work tree
// edit rule, so a headless worker edits its run work tree and maps a path from another checkout.
test("a headless worker preamble limits every edit to the run work tree", async () => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const workerAdapter = scripted(["worker did task"]);

    await runLoop({
      task: "Task 1494",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });

    const prompt = workerAdapter.recorded[0].prompt.replace(/\s+/g, " ");
    expect(prompt).toContain("Edit, create, and delete files only under the run work tree.");
    expect(prompt).toContain(
      "Before an edit with an absolute path, check that the path starts with the work tree root.",
    );
    expect(prompt).toContain(
      "A path that a tool returns for another checkout maps to the same relative path in the run work tree.",
    );
  } finally {
    await removePath(repo);
  }
});

// Usefulness: acceptance #1533 on the headless path. The rendered first worker turn keeps the
// commit and push hook output. It reports the result in Checks, because the plumbing that lost it
// was a filter on the push command.
test("a headless worker preamble keeps and reports the hook output", async () => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const workerAdapter = scripted(["worker did task"]);

    await runLoop({
      task: "Task 1533",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });

    const prompt = workerAdapter.recorded[0].prompt.replace(/\s+/g, " ");
    expect(prompt).toContain(
      "Write the output of `git commit` or `git push` into a file, then print the exit code and the failing and summary lines.",
    );
    expect(prompt).toContain(
      "Do not pipe `git commit` or `git push` through a filter that cuts the hook output or hides its exit code.",
    );
    expect(prompt).toContain("Report the hook result in Checks.");
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies requirement "a refused action charges no step and ends no run" (#1034). With
// a budget of one step, a run_worker that holds an unknown key is repaired and the repaired dispatch
// still runs, so the refusal charged nothing.
test("a refused run_worker charges no step and the repaired action runs", async () => {
  const repo = await cleanRepo();
  try {
    const events = [];
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "start work", promt: "typo" }),
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const workerAdapter = scripted([CHILD_REPORT]);

    const result = await runLoop({
      task: "Task 1034",
      cwd: repo,
      maxSteps: 1,
      onEvent: (event) => events.push(event),
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
    expect(workerAdapter.recorded.length).toBe(1);
    expect(events.filter((event) => event.type === "action")[0].stepsUsed).toBe(0);
  } finally {
    await removePath(repo);
  }
});

// Repeated worker timeouts (ADR 0288). Each case runs in process with the fake Git reader
// and the timeout error the adapter throws at the turn limit.
const WORKER_TIMEOUT_FINISH = JSON.stringify({
  action: "finish",
  summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
});
const workAction = (prompt) => JSON.stringify({ action: "run_worker", prompt });
const reviewAction = (prompt) => JSON.stringify({ action: "run_reviewer", prompt });
const TIMEOUT_NOTE =
  "The work tree can hold uncommitted edits from the timed-out turns. Read `git status` and `git diff` first, and keep and finish them.";
const timeoutError = () => {
  throw new ExecError("timeout", { timedOut: true });
};

/** A worker adapter that records the role state before each turn and runs scripted replies. */
function trackingWorker(replies) {
  const calls = [];
  return {
    calls,
    async run(state, prompt) {
      calls.push({
        sessionId: state.sessionId,
        model: state.model,
        prompt,
        state: { ...state },
      });
      state.sessionId ??= "worker-session";
      if (calls.length === 1) {
        state.resolvedModel = "primary";
        state.sessionUnconfirmed = true;
        state.conversationReplaced = true;
        state.pendingFullRules = true;
        state.bodyEditRulesPending = true;
        state.sessionPromptBytes = 12;
        state.lastReport = { conclusion: "old", why: "old", blockers: "none" };
        state.lastReportAt = "2026-01-01T00:00:00.000Z";
      }
      const reply = replies[calls.length - 1];
      if (typeof reply === "function") return reply(state, prompt);
      return reply;
    },
  };
}

async function runTimeoutCase({
  workerReplies,
  orchestratorReplies,
  fallbackWorkerModel = null,
  maxSteps = 8,
  workerNote = null,
  reviewer = scripted([CHILD_REPORT]),
  reviewerRole = {},
  cwd,
  cleanup,
}) {
  const reports = [];
  const events = [];
  const modelChanges = [];
  const worker = trackingWorker(workerReplies);
  const orchestrator = scripted(orchestratorReplies);
  const roles = {
    orchestrator: { kind: "orch", model: null, effort: null, sessionId: null },
    worker: { kind: "work", model: "primary", effort: "high", sessionId: null },
    reviewer: { kind: "rev", model: null, effort: null, sessionId: null, ...reviewerRole },
  };
  try {
    const result = await runLoop({
      task: "Task 2435",
      cwd,
      maxSteps,
      timeout: 10,
      copyLocalFiles: false,
      fallbackWorkerModel,
      workerNote,
      onModelChange: (role, from, to, at) => modelChanges.push({ role, from, to, at }),
      onWorkerTimeouts: (report) => reports.push(report),
      onEvent: (event) => events.push(event),
      roles,
      agents: {
        orch: orchestrator,
        work: worker,
        rev: reviewer,
      },
    });
    return { result, roles, worker, orchestrator, reports, events, modelChanges };
  } finally {
    await cleanup?.();
  }
}

// Usefulness: a single timed-out worker turn changes no model or session and sends no report, so
// only a repeated timeout selects the action.
test("one worker timeout keeps the model and session and sends no report", async () => {
  const repo = await cleanRepo();
  const state = await runTimeoutCase({
    cwd: repo,
    fallbackWorkerModel: "fallback",
    workerReplies: [timeoutError, CHILD_REPORT],
    orchestratorReplies: [workAction("one"), workAction("two"), WORKER_TIMEOUT_FINISH],
  });
  try {
    expect(state.result.exitCode).toBe(0);
    expect(state.reports).toEqual([]);
    expect(state.modelChanges).toEqual([]);
    expect(state.roles.worker.model).toBe("primary");
    expect(state.worker.calls).toHaveLength(2);
    expect(state.worker.calls[1].sessionId).toBe("worker-session");
    expect(state.worker.calls[1].model).toBe("primary");
    expect(state.worker.calls[1].prompt).not.toContain(TIMEOUT_NOTE);
    expect(state.orchestrator.recorded[1].prompt).not.toContain(
      "next worker turn is a new session on another model",
    );
  } finally {
    await removePath(repo);
  }
});

// Usefulness: two timed-out worker turns in a row switch the worker model and start a new worker
// session with the init task and the uncommitted-edits note.
test("two worker timeouts switch the model and start a new worker session", async () => {
  const repo = await cleanRepo();
  const state = await runTimeoutCase({
    cwd: repo,
    fallbackWorkerModel: "fallback",
    workerReplies: [timeoutError, timeoutError, CHILD_REPORT],
    orchestratorReplies: [
      workAction("one"),
      workAction("two"),
      workAction("three"),
      WORKER_TIMEOUT_FINISH,
    ],
  });
  try {
    expect(state.result.exitCode).toBe(0);
    expect(state.worker.calls).toHaveLength(3);
    expect(state.worker.calls[0]).toMatchObject({ sessionId: null, model: "primary" });
    expect(state.worker.calls[1]).toMatchObject({
      sessionId: "worker-session",
      model: "primary",
    });
    expect(state.worker.calls[2]).toMatchObject({ sessionId: null, model: "fallback" });
    expect(state.worker.calls[2].state).toMatchObject({
      sessionId: null,
      model: "fallback",
      timeoutWorkerNotePending: true,
    });
    expect(state.roles.worker.timeoutWorkerNotePending).toBeUndefined();
    for (const key of [
      "sessionUnconfirmed",
      "conversationReplaced",
      "taskSentTo",
      "resolvedModel",
      "lastReport",
      "lastReportAt",
    ]) {
      expect(state.worker.calls[2].state[key], key).toBeUndefined();
    }
    expect(state.worker.calls[2].prompt).toContain("Init task:\nTask 2435");
    expect(state.worker.calls[2].prompt).toContain(TIMEOUT_NOTE);
    expect(state.roles.worker.model).toBe("fallback");
    expect(state.reports).toEqual([{ count: 2, fallbackWorkerModel: "fallback" }]);
    expect(state.modelChanges).toEqual([
      { role: "worker", from: "primary", to: "fallback", at: expect.any(String) },
    ]);
    const resultEvents = state.events.filter(
      (event) => event.type === "result" && event.role === "worker",
    );
    expect(resultEvents.map((event) => event.result.timedOut)).toEqual([true, true, undefined]);
    expect(state.orchestrator.recorded[1].prompt).not.toContain(
      "next worker turn is a new session on another model",
    );
    expect(state.orchestrator.recorded[2].prompt).toContain(
      "next worker turn is a new session on another model, so its prompt must be self-contained",
    );
    expect(state.orchestrator.recorded[2].prompt).not.toContain('"timedOut"');
    expect(state.orchestrator.recorded[3].prompt).not.toContain(
      "next worker turn is a new session on another model",
    );
  } finally {
    await removePath(repo);
  }
});

// Usefulness: the switch awaits the model-change write before it reports the streak, and the
// role record carries the pending timeout note and a zero prompt-byte sum at the write.
test("the timeout switch awaits the model change write before reporting", async () => {
  const repo = await cleanRepo();
  const order = [];
  const reports = [];
  let written = null;
  const worker = trackingWorker([timeoutError, timeoutError, CHILD_REPORT]);
  const orchestrator = scripted([
    workAction("one"),
    workAction("two"),
    workAction("three"),
    WORKER_TIMEOUT_FINISH,
  ]);
  const roles = {
    orchestrator: { kind: "orch", model: null, effort: null, sessionId: null },
    worker: { kind: "work", model: "primary", effort: "high", sessionId: null },
    reviewer: { kind: "rev", model: null, effort: null, sessionId: null },
  };
  try {
    const result = await runLoop({
      task: "Task 2435",
      cwd: repo,
      maxSteps: 8,
      timeout: 10,
      copyLocalFiles: false,
      fallbackWorkerModel: "fallback",
      onEvent: (event) => {
        if (event.type === "result" && event.role === "worker") {
          order.push("result-" + event.stepsUsed);
        }
      },
      onModelChange: async (role, from, to) => {
        order.push("change-start");
        written = {
          role,
          from,
          to,
          model: roles.worker.model,
          sessionId: roles.worker.sessionId,
          sessionPromptBytes: roles.worker.sessionPromptBytes,
          timeoutWorkerNotePending: roles.worker.timeoutWorkerNotePending,
        };
        await Promise.resolve();
        order.push("change-done");
      },
      onWorkerTimeouts: (report) => {
        order.push("report");
        reports.push(report);
      },
      roles,
      agents: {
        orch: orchestrator,
        work: worker,
        rev: scripted([CHILD_REPORT]),
      },
    });
    expect(result.exitCode).toBe(0);
    expect(order.slice(0, 5)).toEqual([
      "result-1",
      "result-2",
      "change-start",
      "change-done",
      "report",
    ]);
    expect(reports).toEqual([{ count: 2, fallbackWorkerModel: "fallback" }]);
    expect(written).toEqual({
      role: "worker",
      from: "primary",
      to: "fallback",
      model: "fallback",
      sessionId: null,
      sessionPromptBytes: 0,
      timeoutWorkerNotePending: true,
    });
  } finally {
    await removePath(repo);
  }
});

// Usefulness: a consumed worker note is not replayed on the new worker session after the switch,
// while turn 3 receives only the timeout note.
test("a consumed worker note is not replayed on the new worker session", async () => {
  const repo = await cleanRepo();
  const operatorNote = "The operator note belongs to the first worker turn.";
  const state = await runTimeoutCase({
    cwd: repo,
    fallbackWorkerModel: "fallback",
    workerNote: operatorNote,
    workerReplies: [timeoutError, timeoutError, CHILD_REPORT],
    orchestratorReplies: [
      workAction("one"),
      workAction("two"),
      workAction("three"),
      WORKER_TIMEOUT_FINISH,
    ],
  });
  try {
    expect(state.result.exitCode).toBe(0);
    expect(state.worker.calls[0].prompt).toContain(operatorNote);
    expect(state.worker.calls[1].prompt).not.toContain(operatorNote);
    expect(state.worker.calls[2].prompt).not.toContain(operatorNote);
    expect(state.worker.calls[2].prompt).toContain(TIMEOUT_NOTE);
    expect(state.worker.calls[2].prompt.split(TIMEOUT_NOTE)).toHaveLength(2);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: a pending timeout note joins a pending operator note on the first worker turn and
// clears only after that worker turn returns.
test("a pending timeout note joins a pending operator note once", async () => {
  const repo = await cleanRepo();
  const operatorNote = "The operator note belongs to this first worker turn.";
  try {
    const worker = trackingWorker([CHILD_REPORT, CHILD_REPORT]);
    const orchestrator = scripted([workAction("one"), workAction("two"), WORKER_TIMEOUT_FINISH]);
    const roles = {
      orchestrator: { kind: "orch", model: null, effort: null, sessionId: null },
      worker: {
        kind: "work",
        model: "fallback",
        effort: "high",
        sessionId: null,
        timeoutWorkerNotePending: true,
      },
      reviewer: { kind: "rev", model: null, effort: null, sessionId: null },
    };
    const result = await runLoop({
      task: "Task 2435",
      cwd: repo,
      maxSteps: 8,
      timeout: 10,
      copyLocalFiles: false,
      workerNote: operatorNote,
      roles,
      agents: {
        orch: orchestrator,
        work: worker,
        rev: scripted([CHILD_REPORT]),
      },
    });
    expect(result.exitCode).toBe(0);
    expect(worker.calls[0].prompt).toContain(operatorNote);
    expect(worker.calls[0].prompt).toContain(TIMEOUT_NOTE);
    expect(worker.calls[0].prompt.split(TIMEOUT_NOTE)).toHaveLength(2);
    expect(worker.calls[1].prompt).not.toContain(operatorNote);
    expect(worker.calls[1].prompt).not.toContain(TIMEOUT_NOTE);
    expect(roles.worker.timeoutWorkerNotePending).toBeUndefined();
  } finally {
    await removePath(repo);
  }
});

// Usefulness: two timed-out worker turns without the fallback flag change no model or session and
// report the unchanged model, so a headless run without the flag keeps its model.
test("two worker timeouts without a fallback change no model or session", async () => {
  const repo = await cleanRepo();
  const state = await runTimeoutCase({
    cwd: repo,
    workerReplies: [timeoutError, timeoutError],
    orchestratorReplies: [workAction("one"), workAction("two"), WORKER_TIMEOUT_FINISH],
  });
  try {
    expect(state.result.exitCode).toBe(0);
    expect(state.worker.calls).toHaveLength(2);
    expect(state.roles.worker.model).toBe("primary");
    expect(state.roles.worker.sessionId).toBe("worker-session");
    expect(state.reports).toEqual([{ count: 2, fallbackWorkerModel: null }]);
    expect(state.modelChanges).toEqual([]);
    expect(state.orchestrator.recorded[2].prompt).not.toContain(
      "next worker turn is a new session on another model",
    );
  } finally {
    await removePath(repo);
  }
});

// Usefulness: a third timeout without a fallback reports the count 3, so the owner sees each
// repeated timeout in the same streak.
test("a third consecutive timeout reports count three without a switch", async () => {
  const repo = await cleanRepo();
  const state = await runTimeoutCase({
    cwd: repo,
    workerReplies: [timeoutError, timeoutError, timeoutError],
    orchestratorReplies: [
      workAction("one"),
      workAction("two"),
      workAction("three"),
      WORKER_TIMEOUT_FINISH,
    ],
  });
  try {
    expect(state.result.exitCode).toBe(0);
    expect(state.reports).toEqual([
      { count: 2, fallbackWorkerModel: null },
      { count: 3, fallbackWorkerModel: null },
    ]);
    expect(state.roles.worker.model).toBe("primary");
    expect(state.roles.worker.sessionId).toBe("worker-session");
    expect(state.worker.calls[2].sessionId).toBe("worker-session");
    expect(state.worker.calls[2].prompt).not.toContain(TIMEOUT_NOTE);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: a worker switch resets the count, so the next timeout after the new session is
// count one and sends no report.
test("the timeout count starts again from zero after a switch", async () => {
  const repo = await cleanRepo();
  const state = await runTimeoutCase({
    cwd: repo,
    fallbackWorkerModel: "fallback",
    workerReplies: [timeoutError, timeoutError, timeoutError],
    orchestratorReplies: [
      workAction("one"),
      workAction("two"),
      workAction("three"),
      WORKER_TIMEOUT_FINISH,
    ],
  });
  try {
    expect(state.result.exitCode).toBe(0);
    expect(state.reports).toEqual([{ count: 2, fallbackWorkerModel: "fallback" }]);
    expect(state.modelChanges).toHaveLength(1);
    expect(state.roles.worker.model).toBe("fallback");
    expect(state.worker.calls[2]).toMatchObject({ sessionId: null, model: "fallback" });
  } finally {
    await removePath(repo);
  }
});

// Usefulness: an ok turn and another error each reset the timeout count, so two separated
// timeouts never select the fallback.
test("an ok turn or another error between two timeouts resets the count", async () => {
  for (const middle of [
    CHILD_REPORT,
    () => {
      throw Object.assign(new Error("provider unavailable"), { transient: "capacity" });
    },
  ]) {
    const repo = await cleanRepo();
    const state = await runTimeoutCase({
      cwd: repo,
      fallbackWorkerModel: "fallback",
      workerReplies: [timeoutError, middle, timeoutError],
      orchestratorReplies: [
        workAction("one"),
        workAction("two"),
        workAction("three"),
        WORKER_TIMEOUT_FINISH,
      ],
    });
    try {
      expect(state.result.exitCode).toBe(0);
      expect(state.reports).toEqual([]);
      expect(state.modelChanges).toEqual([]);
      expect(state.roles.worker.model).toBe("primary");
      expect(state.worker.calls[2].sessionId).toBe("worker-session");
      expect(state.worker.calls[2].prompt).not.toContain(TIMEOUT_NOTE);
    } finally {
      await removePath(repo);
    }
  }
});

// Usefulness: a reviewer turn between two worker timeouts neither counts nor resets, so the
// second worker timeout still switches the model.
test("a reviewer turn between two timeouts does not reset the count", async () => {
  const repo = await cleanRepo();
  const state = await runTimeoutCase({
    cwd: repo,
    fallbackWorkerModel: "fallback",
    workerReplies: [timeoutError, timeoutError, CHILD_REPORT],
    orchestratorReplies: [
      workAction("one"),
      reviewAction("inspect"),
      workAction("two"),
      workAction("three"),
      WORKER_TIMEOUT_FINISH,
    ],
  });
  try {
    expect(state.result.exitCode).toBe(0);
    expect(state.reports).toEqual([{ count: 2, fallbackWorkerModel: "fallback" }]);
    expect(state.modelChanges).toHaveLength(1);
    expect(state.roles.worker.model).toBe("fallback");
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies #2589: a timed-out task-only reviewer turn reports `timedOut` and, as the
// only turn between two worker timeouts, does not count toward the worker model switch.
test("a timed-out reviewer task turn between two timeouts does not count", async () => {
  const repo = await cleanRepo();
  const replacedReview = (state) => {
    state.sessionId = "replacement";
    state.conversationReplaced = true;
    return CHILD_REPORT;
  };
  const state = await runTimeoutCase({
    cwd: repo,
    fallbackWorkerModel: "fallback",
    workerReplies: [timeoutError, timeoutError, CHILD_REPORT],
    reviewer: scripted([replacedReview, timeoutError]),
    reviewerRole: { sessionId: "gone", taskSentTo: "gone" },
    orchestratorReplies: [
      workAction("one"),
      reviewAction("inspect"),
      workAction("two"),
      workAction("three"),
      WORKER_TIMEOUT_FINISH,
    ],
  });
  try {
    const review = state.events.find(
      (event) => event.type === "result" && event.role === "reviewer",
    );
    expect(review.result).toMatchObject({
      status: "error",
      timedOut: true,
      error: "the task turn in the new conversation failed: timeout",
    });
    expect(state.worker.calls.map(({ model, sessionId }) => ({ model, sessionId }))).toEqual([
      { model: "primary", sessionId: null },
      { model: "primary", sessionId: "worker-session" },
      { model: "fallback", sessionId: null },
    ]);
    expect(state.reports).toEqual([{ count: 2, fallbackWorkerModel: "fallback" }]);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: a timeout result that also reports a main work tree change leaves the owner stop
// first, so no model or session switch happens.
test("a main work tree change on the timed-out result prevents the switch", async () => {
  const tree = await createLinkedWorkTree();
  try {
    let turns = 0;
    const worker = {
      calls: 0,
      async run(state) {
        worker.calls += 1;
        state.sessionId ??= "worker-session";
        turns += 1;
        if (turns === 2) {
          await writeFile(join(tree.main, "init.txt"), "changed by the timed-out turn\n");
        }
        throw timeoutError();
      },
    };
    const reports = [];
    const modelChanges = [];
    const roles = {
      orchestrator: { kind: "orch", model: null, effort: null, sessionId: null },
      worker: { kind: "work", model: "primary", effort: "high", sessionId: null },
      reviewer: { kind: "rev", model: null, effort: null, sessionId: null },
    };
    const orchestrator = scripted([workAction("one"), workAction("two"), WORKER_TIMEOUT_FINISH]);
    const result = await runLoop({
      task: "Task 2435",
      cwd: tree.linked,
      maxSteps: 6,
      timeout: 10,
      copyLocalFiles: false,
      fallbackWorkerModel: "fallback",
      onModelChange: (role, from, to, at) => modelChanges.push({ role, from, to, at }),
      onWorkerTimeouts: (report) => reports.push(report),
      roles,
      agents: { orch: orchestrator, work: worker, rev: scripted([]) },
    });
    expect(result.exitCode).toBe(1);
    expect(worker.calls).toBe(2);
    expect(roles.worker.model).toBe("primary");
    expect(roles.worker.sessionId).toBe("worker-session");
    expect(modelChanges).toEqual([]);
    expect(reports).toEqual([{ count: 2, fallbackWorkerModel: null }]);
    // The runtime stops the run, so no result prompt can name a model switch (ADR 0405).
    expect(orchestrator.recorded).toHaveLength(2);
  } finally {
    await removePath(tree.base);
  }
});

// Usefulness: no step remains after the second timeout, so the step limit stops the run before a
// new session can start and the model stays the same.
test("no remaining step prevents the switch after repeated timeouts", async () => {
  const repo = await cleanRepo();
  const state = await runTimeoutCase({
    cwd: repo,
    fallbackWorkerModel: "fallback",
    maxSteps: 2,
    workerReplies: [timeoutError, timeoutError],
    orchestratorReplies: [workAction("one"), workAction("two"), workAction("three")],
  });
  try {
    expect(state.result.exitCode).toBe(2);
    expect(state.worker.calls).toHaveLength(2);
    expect(state.roles.worker.model).toBe("primary");
    expect(state.roles.worker.sessionId).toBe("worker-session");
    expect(state.modelChanges).toEqual([]);
    expect(state.reports).toEqual([{ count: 2, fallbackWorkerModel: null }]);
  } finally {
    await removePath(repo);
  }
});

// 2. Usefulness: verifies orchestrator dispatches reviewer first.
// Usefulness: verifies issue #2543: the headless transcript result event keeps quotaExhausted.
test("the headless result event keeps quotaExhausted", async () => {
  const repo = await cleanRepo();
  const state = await runTimeoutCase({
    cwd: repo,
    workerReplies: [
      () => {
        throw Object.assign(new Error("quota"), { quotaExhausted: true });
      },
    ],
    orchestratorReplies: [workAction("one"), WORKER_TIMEOUT_FINISH],
  });
  try {
    const event = state.events.find((entry) => entry.type === "result");
    expect(event.result).toMatchObject({ status: "error", quotaExhausted: true });
    expect(state.orchestrator.recorded[1].prompt).toContain("quota stop");
  } finally {
    await removePath(repo);
  }
});

test("orchestrator dispatches reviewer first", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_reviewer", prompt: "inspect repo" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const reviewerReplies = [CHILD_REPORT];
    const orchAdapter = scripted(orchReplies);
    const workerAdapter = scripted([]);
    const reviewerAdapter = scripted(reviewerReplies);

    const result = await runLoop({
      task: "Task 2",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    expect(reviewerAdapter.recorded.length).toBe(1);
    expect(reviewerAdapter.recorded[0].prompt).toContain("inspect repo");
    expect(workerAdapter.recorded.length).toBe(0);
  } finally {
    await removePath(repo);
  }
});

// 2b. Usefulness: verifies the headless reviewer result prompt carries the
// runtime reviewed state, so the headless parent sees the same identity the
// interactive envelope records (issue #217).
test("headless reviewer result carries the runtime reviewed state", async () => {
  const repo = await createTempRepo();
  try {
    const expected = reviewedState(await snapshot(repo));
    const orchReplies = [
      JSON.stringify({ action: "run_reviewer", prompt: "inspect repo" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const orchAdapter = scripted(orchReplies);
    const reviewerAdapter = scripted(["reviewer inspected"]);

    const result = await runLoop({
      task: "Task 2b",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: scripted([]), rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    const resultPromptText = orchAdapter.recorded[1].prompt;
    expect(resultPromptText).toContain(`"head":"${expected.head}"`);
    expect(resultPromptText).toContain(`"digest":"${expected.digest}"`);
    expect(resultPromptText).toContain('"clean":true');
    expect(resultPromptText).toContain('"exact":true');
  } finally {
    await removePath(repo);
  }
});

// 3. Usefulness: verifies reviewer findings go back to the worker with verbatim follow-up prompt.
test("reviewer findings go back to worker", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_reviewer", prompt: "first review" }),
      JSON.stringify({ action: "run_worker", prompt: "fix issues" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const reviewerReplies = ["found issue 1"];
    const workerReplies = ["fixed issue 1"];
    const orchAdapter = scripted(orchReplies);
    const workerAdapter = scripted(workerReplies);
    const reviewerAdapter = scripted(reviewerReplies);

    const result = await runLoop({
      task: "Task 3",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    expect(orchAdapter.recorded[1].prompt).toContain("found issue 1");
    // Worker first turn wraps instructions
    expect(workerAdapter.recorded[0].prompt).toContain("fix issues");
  } finally {
    await removePath(repo);
  }
});

// 4. Usefulness: verifies reviewer reassesses without a worker turn (two run_reviewer).
test("reviewer reassesses without worker turn", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_reviewer", prompt: "rev 1" }),
      JSON.stringify({ action: "run_reviewer", prompt: "rev 2" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const reviewerReplies = [CHILD_REPORT, CHILD_REPORT];
    const orchAdapter = scripted(orchReplies);
    const workerAdapter = scripted([]);
    const reviewerAdapter = scripted(reviewerReplies);

    const result = await runLoop({
      task: "Task 4",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    expect(reviewerAdapter.recorded.length).toBe(2);
    expect(workerAdapter.recorded.length).toBe(0);
  } finally {
    await removePath(repo);
  }
});

// 5. Usefulness: verifies two consecutive worker turns.
//
// `git` is answered from memory, not spawned: a real repo cost this test the 15 s
// limit on a loaded Windows runner (issue #492). The behavior under test is the
// two worker turns and the verbatim second prompt, not the snapshot code.
test("two consecutive worker turns", async () => {
  const cwd = tmpdir();
  gitDouble.answer = cleanRepoGit;
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_worker", prompt: "work 1" }),
      JSON.stringify({ action: "run_worker", prompt: "work 2" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const workerReplies = [CHILD_REPORT, CHILD_REPORT];
    const orchAdapter = scripted(orchReplies);
    const workerAdapter = scripted(workerReplies);
    const reviewerAdapter = scripted([]);

    const result = await runLoop({
      task: "Task 5",
      cwd,
      // The init copy of local files has no `git` answers in the double.
      copyLocalFiles: false,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    expect(workerAdapter.recorded.length).toBe(2);
    // On second turn, the prompt is the task text and the repeated rules, with no preamble
    expect(workerAdapter.recorded[1].prompt).toBe(workerPrompt("work 2", false));
  } finally {
    gitDouble.answer = null;
  }
});

// 6. Usefulness: verifies finish returns exit 0 and summary object.
test("finish returns exit 0 and summary object", async () => {
  const repo = await cleanRepo();
  try {
    const summaryObj = {
      changed: "all",
      verified: "tests",
      deferred: "none",
      notDone: "none",
      open: "none",
    };
    const orchReplies = [JSON.stringify({ action: "finish", summary: summaryObj })];
    const orchAdapter = scripted(orchReplies);

    const result = await runLoop({
      task: "Task 6",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: scripted([]), rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
    expect(result.summary).toEqual(summaryObj);
  } finally {
    await removePath(repo);
  }
});

// 7. Usefulness: verifies finish after rejecting findings with no worker turn.
test("finish after rejecting finding without worker turn", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_reviewer", prompt: "review" }),
      JSON.stringify({
        action: "finish",
        summary: {
          changed: "none",
          verified: "passed",
          deferred: "none",
          notDone: "none",
          open: "none",
        },
      }),
    ];
    const workerAdapter = scripted([]);
    const reviewerAdapter = scripted(["stale finding"]);

    const result = await runLoop({
      task: "Task 7",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: scripted(orchReplies), work: workerAdapter, rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    expect(workerAdapter.recorded.length).toBe(0);
  } finally {
    await removePath(repo);
  }
});

// 8. Usefulness: verifies abort returns exit 1 and reason.
test("abort returns exit 1 and reason", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [JSON.stringify({ action: "abort", reason: "spec contradiction" })];
    const result = await runLoop({
      task: "Task 8",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: scripted(orchReplies), work: scripted([]), rev: scripted([]) },
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe("spec contradiction");
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies acceptance "a first-turn orchestrator abort whose reason names plan mode
// retries the orchestrator turn once, and a test covers it" (issue #1996). The plan-mode rule is
// advisory prompt text, so the abort is a retryable runtime fault, and the retry must not charge a
// step nor end the loop.
test("a first-turn Claude abort whose reason names plan mode retries the orchestrator turn", async () => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted([
      JSON.stringify({
        action: "abort",
        reason: "Plan mode is on for this session, so rerun the loop without plan mode.",
      }),
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const workerAdapter = scripted([CHILD_REPORT]);

    const result = await runLoop({
      task: "Task 1996",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "claude", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { claude: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
    expect(orchAdapter.recorded.length).toBe(3);
    expect(workerAdapter.recorded.length).toBe(1);
    expect(orchAdapter.recorded[1].prompt).toMatch(/plan mode is never a reason to abort/i);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies the retry keys on the first orchestrator turn, not charged steps (issue
// #1996 review). A review-only finish refused before any child turn leaves stepsUsed at 0, so a
// plan-mode abort on the second orchestrator turn must end the loop instead of retrying.
test("a plan-mode abort after a refused review-only finish is not retried", async () => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted([
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
      JSON.stringify({ action: "abort", reason: "Plan mode blocks this turn." }),
    ]);

    const result = await runLoop({
      task: "Task 1996",
      cwd: repo,
      maxSteps: 5,
      mode: "review-only",
      roles: {
        orchestrator: { kind: "claude", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { claude: orchAdapter, work: scripted([]), rev: scripted([]) },
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe("Plan mode blocks this turn.");
    expect(orchAdapter.recorded.length).toBe(2);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies acceptance "a second such abort, and an abort with any other reason, end the
// loop as before, and a test covers it" (issue #1996). The retry covers only a Claude
// orchestrator, so a plan-mode abort of another kind stays terminal too.
test.each([
  {
    name: "a second plan-mode abort",
    kind: "claude",
    replies: [
      JSON.stringify({ action: "abort", reason: "Plan mode blocks this turn." }),
      JSON.stringify({ action: "abort", reason: "Plan mode still blocks this turn." }),
    ],
    calls: 2,
    reason: "Plan mode still blocks this turn.",
  },
  {
    name: "an abort with another reason",
    kind: "claude",
    replies: [JSON.stringify({ action: "abort", reason: "spec contradiction" })],
    calls: 1,
    reason: "spec contradiction",
  },
  {
    name: "a plan-mode abort on a non-Claude orchestrator",
    kind: "codex",
    replies: [JSON.stringify({ action: "abort", reason: "Plan mode blocks this turn." })],
    calls: 1,
    reason: "Plan mode blocks this turn.",
  },
])("$name ends the loop", async ({ kind, replies, calls, reason }) => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted(replies);
    const result = await runLoop({
      task: "Task 1996",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind, sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { [kind]: orchAdapter, work: scripted([]), rev: scripted([]) },
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe(reason);
    expect(orchAdapter.recorded.length).toBe(calls);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies requirement "a headless worker turn whose adapter returns no string response
// fails" (issue #1496). The result event carries `status: "error"`.
// The error names the missing string response, and the run never reads the turn as `ok` with a null
// report.
test.each([
  { name: "missing", reply: async () => undefined, got: "undefined" },
  { name: "non-string", reply: async () => ({ ok: true }), got: "object" },
])("a headless worker turn fails on a $name response", async ({ reply, got }) => {
  const repo = await cleanRepo();
  try {
    const events = [];
    const result = await runLoop({
      task: "Check the worker adapter contract.",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: {
        orch: scripted([
          JSON.stringify({ action: "run_worker", prompt: "edit the file" }),
          JSON.stringify({ action: "abort", reason: "stop" }),
        ]),
        work: scripted([reply]),
        rev: scripted([]),
      },
      onEvent: (event) => events.push(event),
    });

    const workerResult = events.find((event) => event.type === "result" && event.role === "worker");
    expect(workerResult.result.status).toBe("error");
    expect(workerResult.result.error).toContain("no string response");
    expect(workerResult.result.error).toContain(got);
    expect(result.exitCode).toBe(1);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies a review-only headless run refuses a run_worker action,
// because that mode dispatches no worker, the same hard guard the interactive
// path applies to --role worker. The check is observable: the run ends on exit 1,
// the emitted events carry the refusal, no worker turn runs, and the
// orchestrator is not asked again (issue #337).
test("a review-only run refuses a run_worker action", async () => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "edit the file" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const workerAdapter = scripted(["worker did task"]);
    const events = [];

    const result = await runLoop({
      task: "Review only.",
      cwd: repo,
      maxSteps: 5,
      mode: "review-only",
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
      onEvent: (event) => events.push(event),
    });

    expect(result.exitCode).toBe(1);
    // The refused action is recorded, then the refusal, then the run ends.
    expect(events.map((event) => event.type)).toEqual(["invocation", "action", "refusal"]);
    const refusal = events.find((event) => event.type === "refusal");
    expect(refusal.reason).toContain("mode review-only rejects a run_worker action");
    // No worker turn ran, so no step was charged and the run did not recover by
    // asking the orchestrator again.
    expect(workerAdapter.recorded.length).toBe(0);
    expect(orchAdapter.recorded.length).toBe(1);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies a run with no --mode still dispatches the worker, so the
// review-only refusal reaches only the runs that asked for it (issue #337).
test("a run with no mode still dispatches the worker", async () => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "edit the file" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const workerAdapter = scripted([CHILD_REPORT]);

    const result = await runLoop({
      task: "Implement.",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
    expect(workerAdapter.recorded.length).toBe(1);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies a review-only headless run refuses a finish until a
// reviewer turn has completed, the parity the interactive path gets for free
// because its init dispatch is itself the reviewer turn. The check is
// observable: the first finish is refused with the missing report named, the
// refusal prompt tells the orchestrator what to do, and the run then finishes
// once the reviewer has run (issue #337).
test("a review-only run refuses a finish with no reviewer report", async () => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted([
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
      JSON.stringify({ action: "run_reviewer", prompt: "inspect the repo" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ]);
    const reviewerAdapter = scripted([
      "Conclusion: done\nWhy: read the code\nBlockers: none\nVerdict: reject",
    ]);
    const events = [];

    const result = await runLoop({
      task: "Review only.",
      cwd: repo,
      maxSteps: 5,
      mode: "review-only",
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: scripted([]), rev: reviewerAdapter },
      onEvent: (event) => events.push(event),
    });

    // The first finish was refused, the reviewer ran, and the second finished.
    expect(result.exitCode).toBe(0);
    expect(reviewerAdapter.recorded.length).toBe(1);
    expect(events.filter((event) => event.type === "refusal").length).toBe(1);
    // The refusal reached the orchestrator and named the missing report.
    const refusalPrompt = orchAdapter.recorded[1].prompt;
    expect(refusalPrompt).toContain("Finish refused");
    expect(refusalPrompt).toContain("no reviewer turn has run");
    expect(refusalPrompt).toContain("run_reviewer");
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies every orchestrator turn prompt of a review-only headless
// run carries the no-remote-write rule without the wait-checks status-read
// sentence that run never permits: the repair turn, the finish refusal, and
// the result turn each stand alone, because a resumed session can open a new
// conversation without the initial prompt, which the agy fallback does (issue #422, #2387).
test("every orchestrator turn prompt carries the remote-write rule", async () => {
  const repo = await cleanRepo();
  try {
    const finish = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const orchAdapter = scripted([
      "not json",
      finish,
      JSON.stringify({ action: "run_reviewer", prompt: "inspect the repo" }),
      finish,
    ]);

    const result = await runLoop({
      task: "Review only.",
      cwd: repo,
      maxSteps: 5,
      mode: "review-only",
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: {
        orch: orchAdapter,
        work: scripted([]),
        rev: scripted(["Conclusion: done\nWhy: read\nBlockers: none\nVerdict: accept"]),
      },
    });

    expect(result.exitCode).toBe(0);
    // Initial, repair, refusal, and result prompts.
    const prompts = orchAdapter.recorded.map((call) => call.prompt);
    expect(prompts).toHaveLength(4);
    expect(prompts[1]).toContain("validation error");
    expect(prompts[2]).toContain("Finish refused");
    expect(prompts[3]).toContain("Role execution result");
    for (const prompt of prompts) {
      const rule = prompt
        .split("\n")
        .find((line) => line.startsWith("You must NOT write to GitHub"));
      expect(rule).toContain("You must NOT write to GitHub or any remote");
      expect(rule).not.toContain("agent-loop role wait-checks stays allowed");
      expect(rule).not.toContain("A status read changes nothing");
    }
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies the reviewer-report refusal ends a review-only run that
// keeps finishing without one, by the same repeated-refusal rule every other
// finish gate uses: a second refusal with no child turn in between ends the run
// on exit 1 (issue #337).
test("a review-only run ends on a repeated finish with no reviewer report", async () => {
  const repo = await cleanRepo();
  try {
    const finish = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const orchAdapter = scripted([finish, finish]);
    const events = [];

    const result = await runLoop({
      task: "Review only.",
      cwd: repo,
      maxSteps: 5,
      mode: "review-only",
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: scripted([]), rev: scripted([]) },
      onEvent: (event) => events.push(event),
    });

    // No reviewer turn ran, so the second refusal had no child turn to clear the
    // prior-refusal flag and the run ended on exit 1.
    expect(result.exitCode).toBe(1);
    expect(events.filter((event) => event.type === "refusal").length).toBe(2);
    expect(orchAdapter.recorded.length).toBe(2);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies the reviewer-report refusal reaches only a review-only
// run, so a run with no --mode keeps finishing with no reviewer turn, and so
// does a work-first run (issue #337).
test("a run with no mode and a work-first run still finish with no reviewer turn", async () => {
  const repo = await cleanRepo();
  try {
    for (const mode of [undefined, "work-first"]) {
      const orchAdapter = scripted([
        JSON.stringify({
          action: "finish",
          summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
        }),
      ]);

      const result = await runLoop({
        task: "Implement.",
        cwd: repo,
        maxSteps: 5,
        ...(mode === undefined ? {} : { mode }),
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: orchAdapter, work: scripted([]), rev: scripted([]) },
      });

      expect(result.exitCode).toBe(0);
    }
  } finally {
    await removePath(repo);
  }
});

// 9. Usefulness: verifies step limit enforcement (exit 2).
test("step limit reached refuses further child dispatch and returns exit 2", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_worker", prompt: "step 1" }),
      JSON.stringify({ action: "run_worker", prompt: "step 2" }),
      JSON.stringify({ action: "run_worker", prompt: "step 3" }),
    ];
    const workerAdapter = scripted([CHILD_REPORT, CHILD_REPORT, CHILD_REPORT]);

    const result = await runLoop({
      task: "Task 9",
      cwd: repo,
      maxSteps: 2,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: scripted(orchReplies), work: workerAdapter, rev: scripted([]) },
    });

    expect(result.exitCode).toBe(2);
    expect(workerAdapter.recorded.length).toBe(2);
  } finally {
    await removePath(repo);
  }
});

// 10. Usefulness: verifies last step allows finish for exit 0.
test("finish on stepsRemaining 0 returns exit 0", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_worker", prompt: "only step" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const workerAdapter = scripted(["done"]);

    const result = await runLoop({
      task: "Task 10",
      cwd: repo,
      maxSteps: 1,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: scripted(orchReplies), work: workerAdapter, rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
  } finally {
    await removePath(repo);
  }
});

// 11. Usefulness: verifies separate session IDs across 3 roles on same kind.
test("separate session IDs preserved per role", async () => {
  const repo = await cleanRepo();
  try {
    let idGen = 0;
    const multiAgent = {
      async run(state) {
        if (!state.sessionId) {
          state.sessionId = `sess-${++idGen}`;
        }
        return JSON.stringify({
          action: "finish",
          summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
        });
      },
    };

    const roles = {
      orchestrator: { kind: "common", sessionId: null },
      worker: { kind: "common", sessionId: null },
      reviewer: { kind: "common", sessionId: null },
    };

    await runLoop({
      task: "Task 11",
      cwd: repo,
      maxSteps: 5,
      roles,
      agents: { common: multiAgent },
    });

    expect(roles.orchestrator.sessionId).toBe("sess-1");
  } finally {
    await removePath(repo);
  }
});

// 12. Usefulness: verifies child failure surfaces as error status and run continues.
test("child adapter failure surfaces to orchestrator", async () => {
  const repo = await cleanRepo();
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_worker", prompt: "fail please" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const workerAdapter = scripted([
      () => {
        throw new Error("worker crashed");
      },
    ]);
    const orchAdapter = scripted(orchReplies);

    const result = await runLoop({
      task: "Task 12",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
    expect(orchAdapter.recorded[1].prompt).toContain('"status":"error"');
    expect(orchAdapter.recorded[1].prompt).toContain("worker crashed");
  } finally {
    await removePath(repo);
  }
});

// 13. Usefulness: verifies child timeout surfaces as timeout message in error result.
//
// `git` is answered from memory, not spawned: a repo and the snapshots around the
// turns cost about ten `git` processes, and a loaded Windows runner outlasted the
// test limit on them (issue #430). The behavior under test is the timeout message,
// and the snapshot code has its own tests on real repos.
test("child timeout surfaces with timeout message", async () => {
  const cwd = tmpdir();
  gitDouble.answer = cleanRepoGit;
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_reviewer", prompt: "hang please" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const reviewerAdapter = scripted([
      () => {
        throw new ExecError("timeout", { timedOut: true });
      },
    ]);
    const orchAdapter = scripted(orchReplies);

    const result = await runLoop({
      task: "Task 13",
      cwd,
      // The init copy of local files has no `git` answers in the double.
      copyLocalFiles: false,
      maxSteps: 5,
      timeout: 10,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: scripted([]), rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    expect(orchAdapter.recorded[1].prompt).toContain("reviewer timed out after 10 seconds");
  } finally {
    gitDouble.answer = null;
  }
});

// 14. Usefulness: verifies orchestrator failure is fatal.
test("orchestrator failure throws fatal error", async () => {
  const repo = await cleanRepo();
  try {
    const orchAdapter = scripted([
      () => {
        throw new Error("orchestrator fatal error");
      },
    ]);

    await expect(
      runLoop({
        task: "Task 14",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: orchAdapter, work: scripted([]), rev: scripted([]) },
      }),
    ).rejects.toThrow("orchestrator fatal error");
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies an orchestrator turn error whose `message` getter throws still
// reaches the caller as the original error. A getter that throws inside the catch
// block would replace it with the getter error (issue #475).
test("orchestrator error with a throwing message getter stays the run result", async () => {
  const repo = await cleanRepo();
  try {
    const hostile = new Error("hidden");
    Object.defineProperty(hostile, "message", {
      get() {
        throw new Error("message getter");
      },
    });

    await expect(
      runLoop({
        task: "Task 475",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: {
          orch: scripted([
            () => {
              throw hostile;
            },
          ]),
          work: scripted([]),
          rev: scripted([]),
        },
      }),
    ).rejects.toBe(hostile);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies an orchestrator turn error whose `message` is an object with its
// own `toString` key still reaches the caller as the original error. A plain string
// conversion of the serialized message throws inside the catch block (issue #475
// review).
test("orchestrator error with a non-string toString-key message stays the run result", async () => {
  const repo = await cleanRepo();
  try {
    const hostile = Object.assign(new Error("hidden"), { message: { toString: 1 } });

    await expect(
      runLoop({
        task: "Task 475",
        cwd: repo,
        maxSteps: 5,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: {
          orch: scripted([
            () => {
              throw hostile;
            },
          ]),
          work: scripted([]),
          rev: scripted([]),
        },
      }),
    ).rejects.toBe(hostile);
  } finally {
    await removePath(repo);
  }
});

// 15. Usefulness: verifies cancel signal aborts loop.
test("cancel signal stops loop", async () => {
  const repo = await cleanRepo();
  const controller = new AbortController();
  try {
    const orchReplies = [JSON.stringify({ action: "run_worker", prompt: "wait signal" })];
    const workerAdapter = scripted([
      async () => {
        controller.abort();
        throw new ExecError("canceled", { isCanceled: true });
      },
    ]);

    await expect(
      runLoop({
        task: "Task 15",
        cwd: repo,
        maxSteps: 5,
        signal: controller.signal,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: { orch: scripted(orchReplies), work: workerAdapter, rev: scripted([]) },
      }),
    ).rejects.toMatchObject({ isCanceled: true });
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel that lands after the worker CLI exits ends the loop as canceled and
// records no ok result for that turn (#587); the cancel is not left for the next spawn to find.
test("a cancel after the worker returns ends the loop with no ok result", async () => {
  const repo = await cleanRepo();
  const controller = new AbortController();
  const events = [];
  try {
    const workerAdapter = scripted([
      async () => {
        controller.abort();
        return "Conclusion: done\nWhy: ok\nBlockers: none";
      },
    ]);

    await expect(
      runLoop({
        task: "Task late cancel",
        cwd: repo,
        maxSteps: 5,
        signal: controller.signal,
        onEvent: (event) => events.push(event),
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: {
          orch: scripted([
            JSON.stringify({ action: "run_worker", prompt: "go" }),
            JSON.stringify({
              action: "finish",
              summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
            }),
          ]),
          work: workerAdapter,
          rev: scripted([]),
        },
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(events.filter((event) => event.type === "result")).toEqual([]);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel that lands during the post-turn snapshot of a reviewer turn ends the
// loop as canceled with no ok result for that turn (#587).
test("a cancel during the reviewer post-turn snapshot ends the loop with no ok result", async () => {
  const repo = await cleanRepo();
  const controller = new AbortController();
  const post = gitAbortingPostTurn(controller);
  gitDouble.answer = post.git;
  const events = [];
  try {
    await expect(
      runLoop({
        task: "Task snapshot cancel",
        cwd: repo,
        maxSteps: 5,
        signal: controller.signal,
        onEvent: (event) => events.push(event),
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: {
          orch: scripted([
            JSON.stringify({ action: "run_reviewer", prompt: "inspect" }),
            JSON.stringify({
              action: "finish",
              summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
            }),
          ]),
          work: scripted([]),
          rev: scripted([
            () => {
              post.arm();
              return "reviewer inspected";
            },
          ]),
        },
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(events.filter((event) => event.type === "result")).toEqual([]);
    expect(post.fired).toBe(true);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel that lands during the post-turn snapshot of an orchestrator turn does
// not let the finish action it returned end the run with exit 0 (#587).
test("a cancel during the orchestrator post-turn snapshot does not finish the run", async () => {
  const repo = await cleanRepo();
  const controller = new AbortController();
  const post = gitAbortingPostTurn(controller);
  gitDouble.answer = post.git;
  try {
    await expect(
      runLoop({
        task: "Task orchestrator snapshot cancel",
        cwd: repo,
        maxSteps: 5,
        signal: controller.signal,
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: {
          orch: scripted([
            () => {
              post.arm();
              return JSON.stringify({
                action: "finish",
                summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
              });
            },
          ]),
          work: scripted([]),
          rev: scripted([]),
        },
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(post.fired).toBe(true);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel during the post-turn snapshot of a reviewer turn that ran in a replaced
// conversation keeps the id the CLI reported and the replaced mark, as ADR 0027 requires (#587).
test("a cancel during the reviewer snapshot keeps the reported id and the replaced mark", async () => {
  const repo = await cleanRepo();
  const controller = new AbortController();
  const post = gitAbortingPostTurn(controller);
  gitDouble.answer = post.git;
  const roles = {
    orchestrator: { kind: "orch", sessionId: null },
    worker: { kind: "work", sessionId: null },
    reviewer: { kind: "rev", sessionId: "earlier-conversation" },
  };
  try {
    await expect(
      runLoop({
        task: "Task replaced reviewer cancel",
        cwd: repo,
        maxSteps: 5,
        signal: controller.signal,
        roles,
        agents: {
          orch: scripted([JSON.stringify({ action: "run_reviewer", prompt: "inspect" })]),
          work: scripted([]),
          rev: scripted([
            (state) => {
              state.sessionId = "replacement-conversation";
              state.conversationReplaced = true;
              post.arm();
              return "reviewer inspected";
            },
          ]),
        },
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(roles.reviewer.sessionId).toBe("replacement-conversation");
    expect(roles.reviewer.conversationReplaced).toBe(true);
    expect(post.fired).toBe(true);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies the same for an orchestrator turn: a cancel during its post-turn snapshot keeps
// the reported id and the replaced mark of a replaced conversation (#587, ADR 0027).
test("a cancel during the orchestrator snapshot keeps the reported id and the replaced mark", async () => {
  const repo = await cleanRepo();
  const controller = new AbortController();
  const post = gitAbortingPostTurn(controller);
  gitDouble.answer = post.git;
  const roles = {
    orchestrator: { kind: "orch", sessionId: "earlier-conversation" },
    worker: { kind: "work", sessionId: null },
    reviewer: { kind: "rev", sessionId: null },
  };
  try {
    await expect(
      runLoop({
        task: "Task replaced orchestrator cancel",
        cwd: repo,
        maxSteps: 5,
        signal: controller.signal,
        roles,
        agents: {
          orch: scripted([
            (state) => {
              state.sessionId = "replacement-conversation";
              state.conversationReplaced = true;
              post.arm();
              return JSON.stringify({ action: "abort", reason: "stop" });
            },
          ]),
          work: scripted([]),
          rev: scripted([]),
        },
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(roles.orchestrator.sessionId).toBe("replacement-conversation");
    expect(roles.orchestrator.conversationReplaced).toBe(true);
    expect(post.fired).toBe(true);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel of the instruction rerun after an orchestrator conversation replacement
// keeps the reported id and the replaced mark, so the next orchestrator turn carries the instructions (#587).
test("a canceled instruction rerun keeps the replacement id and the replaced mark", async () => {
  const repo = await cleanRepo();
  const controller = new AbortController();
  const roles = {
    orchestrator: { kind: "orch", sessionId: "earlier-conversation" },
    worker: { kind: "work", sessionId: null },
    reviewer: { kind: "rev", sessionId: null },
  };
  try {
    await expect(
      runLoop({
        task: "Task canceled instruction rerun",
        cwd: repo,
        maxSteps: 5,
        signal: controller.signal,
        roles,
        agents: {
          orch: scripted([
            JSON.stringify({ action: "run_worker", prompt: "go" }),
            (state) => {
              state.sessionId = "replacement-conversation";
              state.conversationReplaced = true;
              return JSON.stringify({ action: "run_worker", prompt: "again" });
            },
            () => {
              controller.abort();
              throw new ExecError("canceled", { isCanceled: true });
            },
          ]),
          work: scripted(["Conclusion: done\nWhy: ok\nBlockers: none"]),
          rev: scripted([]),
        },
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(roles.orchestrator.sessionId).toBe("replacement-conversation");
    expect(roles.orchestrator.conversationReplaced).toBe(true);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies a cancel of the preamble-only turn of a replaced worker conversation keeps the
// replaced mark, and the next worker turn then sends the preamble with its task and clears the mark (#587).
test("a canceled preamble turn keeps the mark and the next worker turn sends the preamble", async () => {
  const repo = await cleanRepo();
  const controller = new AbortController();
  try {
    const role = { kind: "work", sessionId: "gone" };
    const calls = [];
    const worker = {
      async run(state, prompt) {
        calls.push({ sessionId: state.sessionId, prompt });
        if (calls.length === 1) {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return "worker done";
        }
        if (calls.length === 2) {
          controller.abort();
          throw new ExecError("canceled", { isCanceled: true });
        }
        return "worker done again";
      },
    };
    const agents = { work: worker };

    await expect(
      runChild({
        agents,
        role,
        roleName: "worker",
        prompt: "do the work",
        cwd: repo,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(role).toMatchObject({ sessionId: "replacement", conversationReplaced: true });

    const result = await runChild({
      agents,
      role,
      roleName: "worker",
      prompt: "next task",
      cwd: repo,
    });
    expect(result.status).toBe("ok");
    expect(calls[2].sessionId).toBe("replacement");
    expect(calls[2].prompt).toContain("You are the implementation agent (worker)");
    expect(calls[2].prompt).toContain("next task");
    expect(role.conversationReplaced).toBeUndefined();
  } finally {
    await removePath(repo);
  }
});

// 23. Usefulness: verifies issue #26 acceptance — a timed-out child produces a log line naming the role and "timed out".
test("timed-out child logs a line naming the role and timed out", async () => {
  const repo = await cleanRepo();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_reviewer", prompt: "hang please" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];
    const reviewerAdapter = scripted([
      () => {
        throw new ExecError("timeout", { timedOut: true });
      },
    ]);

    const result = await runLoop({
      task: "Task 23",
      cwd: repo,
      maxSteps: 5,
      timeout: 10,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: scripted(orchReplies), work: scripted([]), rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    const lines = errorSpy.mock.calls.map((call) => call.map(String).join(" "));
    expect(lines.some((line) => line.includes("reviewer") && line.includes("timed out"))).toBe(
      true,
    );
  } finally {
    errorSpy.mockRestore();
    await removePath(repo);
  }
});

// 24. Usefulness: verifies issue #26 acceptance — with the debug gate on, snapshot debug lines appear
// around each reviewer and orchestrator turn (reviewer/orchestrator turns are mutation-checked).
test("verbose mode logs snapshot debug lines around reviewer and orchestrator turns", async () => {
  const repo = await cleanRepo();
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  setVerbose(true);
  try {
    const orchReplies = [
      JSON.stringify({ action: "run_reviewer", prompt: "review please" }),
      JSON.stringify({
        action: "finish",
        summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
      }),
    ];

    const result = await runLoop({
      task: "Task 24",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: scripted(orchReplies), work: scripted([]), rev: scripted(["reviewed"]) },
    });

    expect(result.exitCode).toBe(0);
    const lines = logSpy.mock.calls.map((call) => call.join(" "));
    expect(lines.some((line) => line.includes("snapshot") && line.includes("reviewer"))).toBe(true);
    expect(lines.some((line) => line.includes("snapshot") && line.includes("orchestrator"))).toBe(
      true,
    );
  } finally {
    setVerbose(false);
    logSpy.mockRestore();
    await removePath(repo);
  }
});

// 25. Usefulness: verifies issue #26 review fix — a mutation event is logged exactly once (at the
// detection site), not duplicated by the orchestrator failure log.
const expectMutationLoggedOnce = async (action) => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    // Real repository and real `git`: the asserted MutationError comes from a real snapshot diff.
    const repo = await createTempRepo();
    try {
      const mutate = async () => {
        await writeFile(join(repo, "mutated.txt"), "mutated\n");
        return "done";
      };
      const orchReply =
        action === "run_reviewer"
          ? [JSON.stringify({ action: "run_reviewer", prompt: "review" })]
          : [null];
      const reviewerReply = action === "run_reviewer" ? [mutate] : [];

      await expect(
        runLoop({
          task: "Task 25",
          cwd: repo,
          maxSteps: 5,
          roles: {
            orchestrator: { kind: "orch", sessionId: null },
            worker: { kind: "work", sessionId: null },
            reviewer: { kind: "rev", sessionId: null },
          },
          agents: {
            // Orchestrator mutation case: orchestrator itself writes a file then dispatches.
            orch:
              action === "run_reviewer"
                ? scripted(orchReply)
                : scripted([
                    async () => {
                      await writeFile(join(repo, "mutated.txt"), "mutated\n");
                      return JSON.stringify({ action: "run_worker", prompt: "go" });
                    },
                  ]),
            work: scripted([]),
            rev: scripted(reviewerReply),
          },
        }),
      ).rejects.toThrow(MutationError);
    } finally {
      await removePath(repo);
    }
    const lines = errorSpy.mock.calls.map((call) => call.join(" "));
    expect(lines.filter((line) => line.includes("Mutation detected during"))).toHaveLength(1);
  } finally {
    errorSpy.mockRestore();
  }
};

// Usefulness: verifies a reviewer mutation is logged once, so a duplicate line does not hide a
// second mutation or drown the first.
test("mutation by the reviewer is logged exactly once", () =>
  expectMutationLoggedOnce("run_reviewer"));

// Usefulness: verifies an orchestrator mutation is logged once, so the shared mutation check
// reports one line per detection.
test("mutation by the orchestrator is logged exactly once", () =>
  expectMutationLoggedOnce("run_worker"));

const SURFACE_FILLER = "BOUNDED-SURFACE-FILLER-2714";
const SURFACE_BYTES = 300 * 1024;

const surfaceClaudeStdout = () =>
  JSON.stringify([
    { type: "system", subtype: "init", session_id: "s-surface" },
    {
      type: "assistant",
      session_id: "s-surface",
      message: { content: SURFACE_FILLER + "x".repeat(SURFACE_BYTES) },
    },
    {
      type: "result",
      is_error: true,
      session_id: "s-surface",
      result: "API Error: 401 authentication failed",
    },
  ]);

const surfaceAgyStdout = () =>
  JSON.stringify({
    conversation_id: "conv-surface",
    status: "ERROR",
    response: SURFACE_FILLER + "x".repeat(SURFACE_BYTES),
    error: "backend request failed",
  });

async function headlessResultPrompt(kind, adapter, failure) {
  const repo = await cleanRepo();
  try {
    vi.mocked(exec).mockRejectedValueOnce(failure);
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "run the worker" }),
      JSON.stringify({ action: "abort", reason: "stop" }),
    ]);
    const result = await runLoop({
      task: "Task bounded",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind, sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, [kind]: { run: adapter }, rev: scripted([]) },
    });
    return { result, prompt: orchAdapter.recorded[1].prompt };
  } finally {
    await removePath(repo);
  }
}

// Usefulness: verifies the headless result prompt bounds a failed Claude turn, which the adapter test alone cannot prove.
test("headless result prompt bounds a failed Claude turn with 300 KB of stdout", async () => {
  const stdout = surfaceClaudeStdout();
  const failure = new ExecError(`claude exited with code 1.\n\n${stdout}`, {
    command: "claude",
    exitCode: 1,
    stdout,
    stderr: "",
  });

  const { result, prompt } = await headlessResultPrompt("claude", runClaude, failure);

  expect(result.exitCode).toBe(1);
  expect(prompt).toContain('"status":"error"');
  expect(prompt).toContain("claude exited with code 1:");
  expect(prompt).toContain("API Error: 401 authentication failed");
  expect(prompt).not.toContain(SURFACE_FILLER);
  expect(Buffer.byteLength(prompt)).toBeLessThan(50_000);
});

// Usefulness: verifies the headless result prompt bounds a failed Antigravity turn, which the adapter test alone cannot prove.
test("headless result prompt bounds a failed Antigravity turn with 300 KB of stdout", async () => {
  const stdout = surfaceAgyStdout();
  const failure = new ExecError(`agy exited with code 1.\n\n${stdout}`, {
    command: "agy",
    exitCode: 1,
    stdout,
    stderr: "",
  });

  const { result, prompt } = await headlessResultPrompt("agy", runAgy, failure);

  expect(result.exitCode).toBe(1);
  expect(prompt).toContain('"status":"error"');
  expect(prompt).toContain("agy exited with code 1:");
  expect(prompt).toContain("backend request failed");
  expect(prompt).not.toContain(SURFACE_FILLER);
  expect(Buffer.byteLength(prompt)).toBeLessThan(50_000);
});

/** One run whose worker turns report the main work tree evidence of `turns`, in order. */
async function runMainTreeCase({
  turns,
  orchestratorReplies,
  workerReplies,
  maxSteps = 5,
  options = {},
}) {
  const repo = await cleanRepo();
  mainTree.turns = [...turns];
  const events = [];
  const orchestrator = scripted(orchestratorReplies);
  const worker = scripted(workerReplies ?? turns.map(() => CHILD_REPORT));
  const reviewer = scripted([CHILD_REPORT]);
  try {
    const result = await runLoop({
      task: "Task 2761",
      cwd: repo,
      maxSteps,
      timeout: 10,
      copyLocalFiles: false,
      onEvent: (event) => events.push(event),
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchestrator, work: worker, rev: reviewer },
      ...options,
    });
    return { result, events, orchestrator, worker, reviewer };
  } finally {
    await removePath(repo);
  }
}

/** The paths of the worker results that stop the run, in order (ADR 0405). */
const stoppedPaths = (events) =>
  events
    .filter((event) => event.type === "result" && event.mainWorkTreeStop === true)
    .map((event) => event.result.mainWorkTreeChanged);

// Requirement: after a worker envelope with a changed main work tree, the runtime takes no further
// orchestrator turn (issue #2761). So no reviewer dispatch and no finish can follow.
// Usefulness: checks that neither a scripted reviewer dispatch nor a scripted finish is reached.
test("a main work tree change ends the run before a reviewer dispatch or a finish", async () => {
  for (const next of [reviewAction("inspect"), WORKER_TIMEOUT_FINISH]) {
    const run = await runMainTreeCase({
      turns: [{ changed: [".mcp.json"] }],
      orchestratorReplies: [workAction("one"), next],
    });
    expect(run.result.exitCode).toBe(1);
    expect(run.result.reason).toContain(".mcp.json");
    expect(run.orchestrator.recorded).toHaveLength(1);
    expect(run.reviewer.recorded).toHaveLength(0);
    // The worker record is the one stop evidence, and no event follows it.
    expect(run.events.at(-1)).toMatchObject({
      type: "result",
      mainWorkTreeStop: true,
      result: { mainWorkTreeChanged: [".mcp.json"] },
    });
  }
});

// Requirement: a failed, timed-out, or record-less worker turn that carries the field stops too.
// Usefulness: not redundant, because each case reaches the stop through another result shape.
test("a failed, timed-out, or unreported worker turn with a change stops the run", async () => {
  const failure = () => {
    throw new Error("provider failed");
  };
  for (const reply of [failure, timeoutError, "no report record"]) {
    const run = await runMainTreeCase({
      turns: [{ changed: [".mcp.json"] }],
      workerReplies: [reply],
      orchestratorReplies: [workAction("one"), WORKER_TIMEOUT_FINISH],
    });
    expect(run.result.exitCode).toBe(1);
    expect(run.orchestrator.recorded).toHaveLength(1);
    expect(stoppedPaths(run.events)).toEqual([[".mcp.json"]]);
  }
});

// Requirement: the stop also wins when the changing turn used the last step of the budget.
// Usefulness: checks the exit code when the changing turn uses the last step.
test("a main work tree change on the last step stops on exit 1", async () => {
  const run = await runMainTreeCase({
    turns: [{ changed: [".mcp.json"] }],
    maxSteps: 1,
    orchestratorReplies: [workAction("one"), WORKER_TIMEOUT_FINISH],
  });
  expect(run.result.exitCode).toBe(1);
  expect(run.orchestrator.recorded).toHaveLength(1);
});

// Requirement: a fast-forward alone and an edit restored inside the turn do not stop the run.
// Usefulness: not redundant, because it guards the two report-only fields against the new stop.
test("a fast-forward or a restored edit does not stop the run", async () => {
  for (const turn of [
    { fastForward: { before: "a".repeat(40), after: "b".repeat(40) } },
    { inTurn: ["init.txt"] },
  ]) {
    const run = await runMainTreeCase({
      turns: [turn],
      orchestratorReplies: [workAction("one"), WORKER_TIMEOUT_FINISH],
    });
    expect(run.result.exitCode).toBe(0);
    expect(run.orchestrator.recorded).toHaveLength(2);
    expect(stoppedPaths(run.events)).toEqual([]);
  }
});

// Requirement: a fatal worker turn records no stop, because no worker envelope reaches the
// orchestrator there (issue #2761).
// Usefulness: not redundant, because this turn has no result event and keeps its earlier result.
test("a fatal worker turn records no main work tree stop", async () => {
  const repo = await cleanRepo();
  mainTree.turns = [{ changed: [".mcp.json"] }];
  const events = [];
  try {
    await expect(
      runLoop({
        task: "Task 2761",
        cwd: repo,
        maxSteps: 3,
        copyLocalFiles: false,
        onEvent: (event) => events.push(event),
        roles: {
          orchestrator: { kind: "orch", sessionId: null },
          worker: { kind: "work", sessionId: null },
          reviewer: { kind: "rev", sessionId: null },
        },
        agents: {
          orch: scripted([workAction("one")]),
          work: scripted([
            () => {
              throw Object.assign(new Error("snapshot failed"), { name: "SnapshotError" });
            },
          ]),
          rev: scripted([]),
        },
      }),
    ).rejects.toThrow("snapshot failed");
    const fatal = events.find((event) => event.type === "main-work-tree");
    expect(fatal).toMatchObject({ fatal: true, paths: [".mcp.json"] });
    expect(Object.keys(fatal).filter((key) => key.startsWith("mainWorkTreeStop"))).toEqual([]);
  } finally {
    await removePath(repo);
  }
});

// Requirement: a delivered result omits a pull request note of the stopped turn when this run
// lacks that number (issue #2761, ADR 0405).
// Usefulness: checks that delivery omits pull request notes for numbers the continuation does not hold.
test("a delivered stopped result names no pull request that the run does not hold", async () => {
  const run = await runMainTreeCase({
    turns: [],
    orchestratorReplies: [JSON.stringify({ action: "abort", reason: "read only" })],
    options: {
      earlierStoppedTurn: {
        result: { role: "worker", status: "ok", report: null, response: "done" },
        taskIssueChanged: null,
        declaredPr: 41,
        undeclaredPr: 42,
      },
    },
  });
  const [prompt] = run.orchestrator.recorded.map((entry) => entry.prompt ?? entry);
  expect(prompt).toContain("Role execution result:");
  expect(prompt).not.toContain("#41");
  expect(prompt).not.toContain("#42");
});

/** The stopped worker turn of an earlier run, with the fields of an error envelope. */
const stoppedTurn = (result) => ({
  result: { role: "worker", status: "error", error: "refused", ...result },
  taskIssueChanged: null,
  declaredPr: null,
  undeclaredPr: null,
});

// Requirement: a delivered refusal directs no abort and names the model of the continuation (issue
// #2761).
// Usefulness: checks the refusal lines of a stopped result that a continuation delivers.
test("a delivered stopped result states a refusal as past evidence", async () => {
  const run = await runMainTreeCase({
    turns: [],
    orchestratorReplies: [JSON.stringify({ action: "abort", reason: "read only" })],
    options: {
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", model: "p/m2", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      earlierStoppedTurn: stoppedTurn({
        refusedModel: "p/m1",
        refusal: "provider-safety",
        mainWorkTreeChanged: [".mcp.json"],
      }),
    },
  });
  const [{ prompt }] = run.orchestrator.recorded;
  expect(prompt).toContain('"refusedModel":"p/m1"');
  expect(prompt).not.toContain("abort with the");
  expect(prompt).toContain("past evidence. This continuation uses this worker model: p/m2.");
});

// Requirement: a stopped null report asks for no restatement when the continuation has another task
// (issues #2720 and #2761).
// Usefulness: joins the dropped follow-up record with the delivered result. The same task keeps the rule.
test.each([
  ["another task", "0".repeat(64), false],
  ["the same task", sha256("Task 2761"), true],
])("a stopped null report under %s", async (_name, digest, restated) => {
  const run = await runMainTreeCase({
    turns: [],
    orchestratorReplies: [JSON.stringify({ action: "abort", reason: "read only" })],
    options: {
      task: "Task 2761",
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: {
          kind: "work",
          sessionId: "work-1",
          followUp: { task: digest, sessionId: "work-1" },
        },
        reviewer: { kind: "rev", sessionId: null, followUp: null },
      },
      earlierStoppedTurn: {
        result: { role: "worker", status: "ok", report: null, response: "done" },
        taskIssueChanged: null,
        declaredPr: null,
        undeclaredPr: null,
      },
    },
  });
  const [{ prompt }] = run.orchestrator.recorded;
  expect(prompt).toContain("Role execution result:");
  expect(prompt.includes("gets one run_worker turn of the same role")).toBe(restated);
});

// Requirement: a repair that lands in another conversation still carries the undelivered stopped
// result (issue #2761).
// Usefulness: checks that the replacement conversation receives the stopped result with the repair.
test.each([
  [
    "a replaced conversation",
    (state) => {
      state.sessionId = "other-conversation";
      state.conversationReplaced = true;
      return "not an action";
    },
  ],
  [
    "a context limit",
    () => {
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    },
  ],
])("a repair after %s keeps the stopped result", async (_name, repairReply) => {
  const run = await runMainTreeCase({
    turns: [],
    orchestratorReplies: [
      "not an action",
      repairReply,
      JSON.stringify({ action: "abort", reason: "read only" }),
    ],
    options: {
      roles: {
        orchestrator: { kind: "orch", sessionId: "earlier-conversation" },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      earlierStoppedTurn: stoppedTurn({ mainWorkTreeChanged: [".mcp.json"] }),
    },
  });
  const rerun = run.orchestrator.recorded[2].prompt;
  expect(rerun).toContain("Role execution result:");
  expect(rerun).toContain('"mainWorkTreeChanged":[".mcp.json"]');
});
