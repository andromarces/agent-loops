import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { workerPrompt } from "../src/prompts/worker.mjs";

// The prompt of a later worker turn: the task text and the repeated rules, with no preamble.
const LATER_TURN_PROMPT = workerPrompt("do the work", false);
// A parsed closing block, so these cases assert the turn itself and take no repair turn.
const WORKER_REPORT = "Conclusion: worker done\nWhy: ok\nBlockers: none";

// Answers `git` from memory for the tests that switch it on (see
// `cleanRepoGit` in git-helpers.mjs); every other test reaches the real `execa`.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

// `tmpdirRead.hook` runs inside each post-turn temporary directory read.
const tmpdirRead = vi.hoisted(() => ({ hook: null }));
vi.mock("../src/lib/evidence/tmpdir-entries.mjs", async (importOriginal) => {
  const real = await importOriginal();
  const hooked =
    (read) =>
    (...args) => {
      tmpdirRead.hook?.();
      return read(...args);
    };
  return {
    ...real,
    appearedInWorkerTmpdir: hooked(real.appearedInWorkerTmpdir),
    appearedInInheritedTmpdir: hooked(real.appearedInInheritedTmpdir),
  };
});

import { runChild } from "../src/child-turn.mjs";
import { reviewedState, snapshot } from "../src/lib/snapshot.mjs";
import { gateFromTranscript } from "../src/lib/gate.mjs";
import { runLoop } from "../src/runtime.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import {
  cleanRepoGit,
  createCleanRepoDir,
  createTempRepo,
  gitAbortingPostTurn,
  untrackedFilesGit,
} from "./git-helpers.mjs";
import { prGateGh } from "./gh-doubles.mjs";
import { sha256 } from "../src/lib/hash.mjs";
import { gateRoles, REVIEW_ACCEPT, REVIEW_REJECT, SUMMARY } from "./run-fixtures.mjs";

// Every case starts with a fresh double, also after a case that fails before its cleanup.
afterEach(() => {
  gitDouble.answer = null;
  tmpdirRead.hook = null;
});

// Usefulness: verifies a worker turn that ran in a replacement conversation is followed by one
// preamble-only turn in that conversation, in the same step, and never reruns the task, so its
// edits are not repeated (issue #396, ADR 0016).
test("a replaced worker conversation receives the preamble without a task rerun", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const finish = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const orch = scripted([
      JSON.stringify({ action: "run_worker", prompt: "do the work" }),
      finish,
    ]);
    const calls = [];
    const events = [];
    const worker = {
      async run(state, prompt) {
        calls.push({ sessionId: state.sessionId, prompt });
        if (calls.length === 1) {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
        } else {
          delete state.conversationReplaced;
        }
        return WORKER_REPORT;
      },
    };

    const roles = {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: "gone" },
      reviewer: { kind: "rev", sessionId: null },
    };
    const result = await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 1,
      timeout: 11,
      roles,
      agents: { orch, work: worker, rev: scripted([]) },
      onEvent: (event) => events.push(event),
    });

    expect(result.exitCode).toBe(0);
    expect(calls.map((call) => call.sessionId)).toEqual(["gone", "replacement"]);
    expect(calls[0].prompt).toBe(
      workerPrompt("do the work", false, null, {}, null, { timeout: 11 }),
    );
    expect(calls[0].prompt).toContain("This turn has a time limit of 11 seconds.");
    expect(calls[1].prompt).toContain("You are the implementation agent (worker)");
    expect(calls[1].prompt).toContain("This turn has a time limit of 11 seconds.");
    expect(calls[1].prompt).not.toContain("do the work");
    expect(roles.worker.conversationReplaced).toBeUndefined();
    expect(events.filter((e) => e.type === "invocation" && e.role === "worker")).toMatchObject([
      { status: "ok", stepsUsed: 1 },
      { status: "ok", stepsUsed: 1 },
    ]);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a failed preamble turn never fails the worker turn that already ran, so a
// completed turn and its edits still reach the orchestrator (issue #396).
test("a failed preamble turn keeps the worker result", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const finish = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const orch = scripted([
      JSON.stringify({ action: "run_worker", prompt: "do the work" }),
      finish,
    ]);
    let calls = 0;
    const worker = {
      async run(state) {
        calls += 1;
        if (calls === 2) {
          throw new Error("preamble turn failed");
        }
        state.sessionId = "replacement";
        state.conversationReplaced = true;
        return WORKER_REPORT;
      },
    };

    const result = await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 1,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: "gone" },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch, work: worker, rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
    expect(calls).toBe(2);
    expect(orch.recorded.at(-1).prompt).toContain("worker done");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

const ORCHESTRATOR_FINISH = JSON.stringify({
  action: "finish",
  summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
});

// Usefulness: verifies #2561: a quota stop in the task-only turn of a replaced reviewer
// conversation reaches the headless result event and the orchestrator quota rule.
test("a quota stop in the reviewer task turn reaches the headless orchestrator", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const orch = scripted([
      JSON.stringify({ action: "run_reviewer", prompt: "review the work" }),
      ORCHESTRATOR_FINISH,
    ]);
    let calls = 0;
    const reviewer = {
      async run(state) {
        calls += 1;
        if (calls === 2) {
          throw Object.assign(new Error("quota"), { quotaExhausted: true });
        }
        state.sessionId = "replacement";
        state.conversationReplaced = true;
        return REVIEW_ACCEPT;
      },
    };
    const events = [];

    await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 1,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: "gone", taskSentTo: "gone" },
      },
      agents: { orch, work: scripted([]), rev: reviewer },
      onEvent: (event) => events.push(event),
    });

    expect(calls).toBe(2);
    expect(events.find((event) => event.type === "result").result).toMatchObject({
      status: "error",
      error: "the task turn in the new conversation failed: quota",
      quotaExhausted: true,
    });
    expect(orch.recorded[1].prompt).toContain("A quota stop ended this turn");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies #2589: the headless result event of a timed-out task-only turn reports
// `timedOut` and keeps the error text that names the failed turn.
test("a timed-out reviewer task turn reports timedOut to the headless result event", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    let calls = 0;
    const reviewer = {
      async run(state) {
        calls += 1;
        if (calls === 2) {
          throw Object.assign(new Error("turn failed"), { timedOut: true });
        }
        state.sessionId = "replacement";
        state.conversationReplaced = true;
        return REVIEW_ACCEPT;
      },
    };
    const events = [];

    await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 1,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: "gone", taskSentTo: "gone" },
      },
      agents: {
        orch: scripted([
          JSON.stringify({ action: "run_reviewer", prompt: "review the work" }),
          ORCHESTRATOR_FINISH,
        ]),
        work: scripted([]),
        rev: reviewer,
      },
      onEvent: (event) => events.push(event),
    });

    expect(events.find((event) => event.type === "result").result).toMatchObject({
      status: "error",
      timedOut: true,
      error: "the task turn in the new conversation failed: turn failed",
    });
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a replaced orchestrator conversation on a later turn reruns that read-only
// turn once with the initial instructions, uses the rerun decision, and clears the mark, because the
// new conversation never received the instructions (issue #396, ADR 0016).
test("a replaced orchestrator conversation reruns the turn with its instructions", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const calls = [];
    const orch = {
      async run(state, prompt) {
        calls.push({ sessionId: state.sessionId, prompt });
        if (calls.length === 1) {
          state.sessionId = "orch-old";
          return JSON.stringify({ action: "run_worker", prompt: "do the work" });
        }
        if (calls.length === 2) {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return JSON.stringify({ action: "abort", reason: "decided without the instructions" });
        }
        return ORCHESTRATOR_FINISH;
      },
    };
    const roles = {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    };

    const result = await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 2,
      roles,
      agents: { orch, work: scripted(["worker done"]), rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls[1].prompt).toContain("Role execution result");
    expect(calls[1].prompt).not.toContain("You are the orchestrator");
    expect(calls[2].sessionId).toBe("replacement");
    expect(calls[2].prompt).toContain("You are the orchestrator");
    expect(calls[2].prompt).toContain("Role execution result");
    expect(roles.orchestrator.conversationReplaced).toBeUndefined();
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies ADR 0430: an orchestrator session found missing before the prompt was sent
// reruns the turn once in a new conversation with the instructions, and one mark alone ends the run.
// Not redundant: the case above covers a conversation that a sent prompt replaced.
test.each([
  ["a missing session and an unsent prompt", { sessionMissing: true, promptNotSent: true }, 3],
  ["an unsent prompt only", { promptNotSent: true }, 2],
  ["a missing session only", { sessionMissing: true }, 2],
])("an orchestrator turn that fails with %s", async (_name, marks, turns) => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const calls = [];
    const orch = {
      async run(state, prompt) {
        calls.push({ sessionId: state.sessionId, prompt });
        if (calls.length === 1) {
          state.sessionId = "orch-old";
          return JSON.stringify({ action: "run_worker", prompt: "do the work" });
        }
        if (calls.length === 2) throw Object.assign(new Error("gone"), marks);
        state.sessionId = "orch-new";
        return ORCHESTRATOR_FINISH;
      },
    };
    const roles = {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    };

    const run = runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 2,
      roles,
      agents: { orch, work: scripted(["worker done"]), rev: scripted([]) },
    });

    if (turns === 2) {
      await expect(run).rejects.toThrow("gone");
      expect(calls).toHaveLength(2);
      return;
    }
    expect((await run).exitCode).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls[2].sessionId).toBeNull();
    expect(calls[2].prompt).toContain("You are the orchestrator");
    expect(calls[2].prompt).toContain("Role execution result");
    expect(roles.orchestrator.sessionId).toBe("orch-new");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies ADR 0430: a failed rerun keeps the id the CLI reported and marks that
// conversation for the instructions. Not redundant: the cases above end no rerun in a failure.
test("a failed rerun of a missing orchestrator session keeps the replacement mark", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    let calls = 0;
    const orch = {
      async run(state) {
        calls += 1;
        if (calls === 1) {
          state.sessionId = "orch-old";
          return JSON.stringify({ action: "run_worker", prompt: "do the work" });
        }
        if (calls === 2) {
          throw Object.assign(new Error("gone"), { sessionMissing: true, promptNotSent: true });
        }
        state.sessionId = "orch-new";
        throw new Error("rerun failed");
      },
    };
    const roles = {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    };

    await expect(
      runLoop({
        task: "Task",
        cwd: repo,
        maxSteps: 2,
        roles,
        agents: { orch, work: scripted(["worker done"]), rev: scripted([]) },
      }),
    ).rejects.toThrow("rerun failed");
    expect(calls).toBe(3);
    expect(roles.orchestrator).toMatchObject({
      sessionId: "orch-new",
      conversationReplaced: true,
    });
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a replaced orchestrator conversation on the turn that already carries the
// initial instructions needs no rerun and only clears the mark (issue #396).
test("a replaced orchestrator conversation on its first turn is not rerun", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const calls = [];
    const orch = {
      async run(state, prompt) {
        calls.push(prompt);
        state.sessionId = "replacement";
        if (calls.length === 1) {
          state.conversationReplaced = true;
        }
        return calls.length === 1
          ? JSON.stringify({ action: "run_worker", prompt: "do the work" })
          : ORCHESTRATOR_FINISH;
      },
    };
    const roles = {
      orchestrator: { kind: "orch", sessionId: "gone" },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    };

    const result = await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 2,
      roles,
      agents: { orch, work: scripted(["worker done"]), rev: scripted([]) },
    });

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("You are the orchestrator");
    expect(calls[1]).not.toContain("You are the orchestrator");
    expect(roles.orchestrator.conversationReplaced).toBeUndefined();
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a worker or reviewer replacement mark never outlives a turn that fails after
// the adapter succeeded, here an event handler that throws, so no later turn reads a stale mark
// (issue #396, ADR 0016).
test.each([
  ["worker", "run_worker"],
  ["reviewer", "run_reviewer"],
])(
  "a %s turn that fails after the adapter succeeded clears the replacement mark",
  async (name, action) => {
    const repo = await createCleanRepoDir();
    // The turn reads `git` from memory (`cleanRepoGit`), so no snapshot process runs.
    gitDouble.answer = cleanRepoGit;
    try {
      const orch = scripted([JSON.stringify({ action, prompt: "go" }), ORCHESTRATOR_FINISH]);
      const child = {
        async run(state) {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return "done";
        },
      };
      const roles = {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: "gone" },
        reviewer: { kind: "rev", sessionId: "gone" },
      };

      await runLoop({
        task: "Task",
        cwd: repo,
        maxSteps: 2,
        roles,
        agents: {
          orch,
          work: name === "worker" ? child : scripted([]),
          rev: name === "reviewer" ? child : scripted([]),
        },
        onEvent: (event) => {
          if (event.type === "invocation" && event.role === name) {
            throw new Error("event handler failed");
          }
        },
      });

      expect(roles[name].conversationReplaced).toBeUndefined();
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies a resume that fails because the CLI has no such session clears the id and
// reruns the turn once as a first turn with the worker preamble, inside the one charged step
// (issue #360, ADR 0016).
test("a missing worker session reruns the turn as a first turn in the same step", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const finish = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const orch = scripted([
      JSON.stringify({ action: "run_worker", prompt: "do the work" }),
      finish,
    ]);
    const calls = [];
    const events = [];
    const worker = {
      async run(state, prompt) {
        calls.push({ sessionId: state.sessionId, prompt });
        if (state.sessionId === "gone") {
          throw Object.assign(new Error("No conversation found"), { sessionMissing: true });
        }
        state.sessionId = "fresh";
        return WORKER_REPORT;
      },
    };

    const result = await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 1,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: "gone" },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch, work: worker, rev: scripted([]) },
      onEvent: (event) => events.push(event),
    });

    expect(result.exitCode).toBe(0);
    expect(calls.map((call) => call.sessionId)).toEqual(["gone", null]);
    expect(calls[0].prompt).toBe(LATER_TURN_PROMPT);
    expect(calls[1].prompt).toContain("You are the implementation agent (worker)");
    expect(calls[1].prompt).toContain("do the work");
    expect(events.filter((e) => e.type === "invocation" && e.role === "worker")).toMatchObject([
      { status: "error", stepsUsed: 1 },
      { status: "ok", stepsUsed: 1 },
    ]);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

const throwingSessionMissing = new Error("worker failed");
Object.defineProperty(throwingSessionMissing, "sessionMissing", {
  get() {
    throw new Error("sessionMissing getter");
  },
});
// Usefulness: acceptance (#490) — the resume fallback reruns the turn as a first turn only for a
// thrown value whose `sessionMissing` reads truthy. A value without it, including `null`,
// `undefined`, and primitives, surfaces as the worker error. A throwing getter surfaces the
// worker's own error with no rerun, and never replaces it with the getter error.
test.each([
  ["null", null, false],
  ["undefined", undefined, false],
  ["a string", "worker failed", false],
  ["a number", 42, false],
  ["a plain object without sessionMissing", { message: "worker failed" }, false],
  ["a plain object with sessionMissing false", { sessionMissing: false }, false],
  [
    "a plain object with sessionMissing true",
    { message: "worker failed", sessionMissing: true },
    true,
  ],
  ["an Error without sessionMissing", new Error("worker failed"), false],
  [
    "an Error with sessionMissing true",
    Object.assign(new Error("worker failed"), { sessionMissing: true }),
    true,
  ],
  ["a throwing sessionMissing getter", throwingSessionMissing, false],
])("resume fallback for a worker that throws %s", async (_name, thrown, reruns) => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    let workerCalls = 0;
    const orch = scripted([
      JSON.stringify({ action: "run_worker", prompt: "do it" }),
      JSON.stringify({ action: "abort", reason: "worker failed" }),
    ]);

    await runLoop({
      task: "Task 490",
      cwd: repo,
      maxSteps: 1,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: "resumed" },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: {
        orch,
        work: {
          async run(state) {
            workerCalls += 1;
            if (workerCalls === 1) {
              throw thrown;
            }
            state.sessionId = "fresh";
            return WORKER_REPORT;
          },
        },
        rev: scripted([]),
      },
    });

    expect(workerCalls).toBe(reruns ? 2 : 1);
    if (!reruns) {
      const lastOrchestratorPrompt = orch.recorded.at(-1).prompt;
      expect(lastOrchestratorPrompt).not.toContain("sessionMissing getter");
      if (thrown === throwingSessionMissing) {
        expect(lastOrchestratorPrompt).toContain("worker failed");
      }
    }
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a continued run resets the completion gate conservatively
// (#362). The earlier run's worker turn is unknown here, so --require-accept
// treats the tree as changed and unreviewed: a finish with no reviewer turn in
// this run is refused, and a reviewer accept on the current state allows it.
test("a continued --require-accept run needs a reviewer accept before finish", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const orchReplies = [
      JSON.stringify({ action: "finish", summary: SUMMARY }),
      JSON.stringify({ action: "run_reviewer", prompt: "review" }),
      JSON.stringify({ action: "finish", summary: SUMMARY }),
    ];
    const reviewerAdapter = scripted([REVIEW_ACCEPT]);
    const orchAdapter = scripted(orchReplies);
    const roles = gateRoles();
    roles.orchestrator.sessionId = "earlier-orch";

    const result = await runLoop({
      task: "Task 362",
      cwd: repo,
      maxSteps: 5,
      requireAccept: true,
      continued: true,
      roles,
      agents: { orch: orchAdapter, work: scripted([]), rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    expect(reviewerAdapter.recorded.length).toBe(1);
    expect(orchAdapter.recorded[0].sessionId).toBe("earlier-orch");
    expect(orchAdapter.recorded[0].prompt).toMatch(/continues an earlier run/i);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies the gate state a headless run ends with restores on a continued run
// whose tree is unchanged (#393): the earlier reviewer accept still satisfies --require-accept,
// so the finish needs no new reviewer turn. Distinct from the reset test above, which has no
// earlier gate to restore.
// The tree is unchanged, so `cleanRepoGit` answers every read and no `git` process runs.
test("a continued --require-accept run restores the earlier accept on an unchanged tree", async () => {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  try {
    const events = [];
    const first = await runLoop({
      task: "Task 393",
      cwd: repo,
      maxSteps: 5,
      requireAccept: true,
      roles: gateRoles(),
      agents: {
        orch: scripted([
          JSON.stringify({ action: "run_worker", prompt: "work" }),
          JSON.stringify({ action: "run_reviewer", prompt: "review" }),
          JSON.stringify({ action: "finish", summary: SUMMARY }),
        ]),
        work: scripted(["worked"]),
        rev: scripted([REVIEW_ACCEPT]),
      },
      onEvent: (event) => events.push(event),
    });
    expect(first.exitCode).toBe(0);

    const reviewer = scripted([]);
    const second = await runLoop({
      task: "Task 393",
      cwd: repo,
      maxSteps: 5,
      requireAccept: true,
      continued: true,
      earlierGate: gateFromTranscript({ events: [...events, { type: "gate", ...first.gate }] }),
      roles: gateRoles(),
      agents: {
        orch: scripted([JSON.stringify({ action: "finish", summary: SUMMARY })]),
        work: scripted([]),
        rev: reviewer,
      },
    });
    expect(second.exitCode).toBe(0);
    expect(reviewer.recorded.length).toBe(0);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a changed tree keeps the reset (#393): the earlier accept describes a
// state that no longer exists, so the finish is refused until a reviewer turn runs.
// Real Git: only a real changed work tree can show that the earlier accept no longer applies.
test("a continued --require-accept run resets the gate when the tree changed", async () => {
  const repo = await createTempRepo();
  try {
    const events = [];
    const first = await runLoop({
      task: "Task 393",
      cwd: repo,
      maxSteps: 5,
      requireAccept: true,
      roles: gateRoles(),
      agents: {
        orch: scripted([
          JSON.stringify({ action: "run_worker", prompt: "work" }),
          JSON.stringify({ action: "run_reviewer", prompt: "review" }),
          JSON.stringify({ action: "finish", summary: SUMMARY }),
        ]),
        work: scripted(["worked"]),
        rev: scripted([REVIEW_ACCEPT]),
      },
      onEvent: (event) => events.push(event),
    });
    expect(first.exitCode).toBe(0);
    await writeFile(join(repo, "edited-between-runs.txt"), "new\n");

    const reviewer = scripted([REVIEW_ACCEPT]);
    const second = await runLoop({
      task: "Task 393",
      cwd: repo,
      maxSteps: 5,
      requireAccept: true,
      continued: true,
      earlierGate: gateFromTranscript({ events: [...events, { type: "gate", ...first.gate }] }),
      roles: gateRoles(),
      agents: {
        orch: scripted([
          JSON.stringify({ action: "finish", summary: SUMMARY }),
          JSON.stringify({ action: "run_reviewer", prompt: "review" }),
          JSON.stringify({ action: "finish", summary: SUMMARY }),
        ]),
        work: scripted([]),
        rev: reviewer,
      },
    });
    expect(second.exitCode).toBe(0);
    expect(reviewer.recorded.length).toBe(1);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies a gate record whose `clean` is not a boolean never restores (#393 review):
// the --require-ci gate reads `clean` for truthiness, so a string would pass a gate that needs a
// clean reviewed tree. The reset makes the finish need a reviewer turn from this run.
test("a continued run resets when the earlier gate record holds an invalid clean value", async () => {
  const repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  try {
    const state = reviewedState(await snapshot(repo));
    const reviewer = scripted([REVIEW_ACCEPT]);
    const result = await runLoop({
      task: "PR work: address issue 43 through PR 42.",
      cwd: repo,
      maxSteps: 5,
      requireCi: 42,
      continued: true,
      earlierGate: {
        workerRan: true,
        reviewerRan: true,
        reviewerTurnDispatched: true,
        acceptedSinceWorker: true,
        lastReviewed: { ...state, clean: "yes" },
      },
      gh: prGateGh(state.head),
      roles: gateRoles(),
      agents: {
        orch: scripted([
          JSON.stringify({ action: "finish", summary: SUMMARY }),
          JSON.stringify({ action: "run_reviewer", prompt: "review" }),
          JSON.stringify({ action: "finish", summary: SUMMARY }),
        ]),
        work: scripted([]),
        rev: reviewer,
      },
    });
    expect(result.exitCode).toBe(0);
    expect(reviewer.recorded.length).toBe(1);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a restored gate takes `clean` from the current work tree, not from the
// record (#393 review): a record that claims a clean review of a dirty tree must still fail the
// --require-ci clean-tree check.
// `untrackedFilesGit` reports the written file, so the dirty tree is real and no `git` process runs.
test("a restored gate reads cleanliness from the current tree, not the record", async () => {
  const repo = await createCleanRepoDir();
  gitDouble.answer = untrackedFilesGit;
  try {
    await writeFile(join(repo, "dirty.txt"), "dirty\n");
    const state = reviewedState(await snapshot(repo));
    expect(state.clean).toBe(false);
    const result = await runLoop({
      task: "PR work: address issue 43 through PR 42.",
      cwd: repo,
      maxSteps: 5,
      requireCi: 42,
      continued: true,
      earlierGate: {
        workerRan: true,
        reviewerRan: true,
        reviewerTurnDispatched: true,
        acceptedSinceWorker: true,
        lastReviewed: { ...state, clean: true },
      },
      gh: prGateGh(state.head),
      roles: gateRoles(),
      agents: {
        orch: scripted([
          JSON.stringify({ action: "finish", summary: SUMMARY }),
          JSON.stringify({ action: "finish", summary: SUMMARY }),
        ]),
        work: scripted([]),
        rev: scripted([]),
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.reason).toContain("the reviewed work tree is not clean");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a failure that is not a missing session is not retried, and a failed rerun
// is reported once with the cleared id, so the loop cannot retry without bound.
test("only a missing session reruns, and the rerun happens once", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const finish = JSON.stringify({
      action: "finish",
      summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
    });
    const orch = scripted([JSON.stringify({ action: "run_worker", prompt: "p" }), finish]);
    let missingCalls = 0;
    const worker = {
      async run() {
        missingCalls += 1;
        throw Object.assign(new Error("still missing"), { sessionMissing: true });
      },
    };
    const role = { kind: "work", sessionId: "gone" };

    await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 2,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: role,
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch, work: worker, rev: scripted([]) },
    });

    expect(missingCalls).toBe(2);
    expect(role.sessionId).toBeNull();

    let plainCalls = 0;
    const plain = {
      async run() {
        plainCalls += 1;
        throw new Error("boom");
      },
    };
    await runLoop({
      task: "Task",
      cwd: repo,
      maxSteps: 2,
      roles: {
        orchestrator: { kind: "orch", sessionId: null },
        worker: { kind: "work", sessionId: "keep" },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: {
        orch: scripted([JSON.stringify({ action: "run_worker", prompt: "p" }), finish]),
        work: plain,
        rev: scripted([]),
      },
    });
    expect(plainCalls).toBe(1);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies the same finish passes on a run that is not continued, so
// the reset above comes from `continued` and not from the gate itself.
test("a fresh --require-accept run with no worker turn finishes after a review", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const result = await runLoop({
      task: "Task 362",
      cwd: repo,
      maxSteps: 5,
      requireAccept: true,
      roles: gateRoles(),
      agents: {
        orch: scripted([
          JSON.stringify({ action: "run_reviewer", prompt: "review" }),
          JSON.stringify({ action: "finish", summary: SUMMARY }),
        ]),
        work: scripted([]),
        rev: scripted([REVIEW_REJECT]),
      },
    });
    expect(result.exitCode).toBe(0);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

const FINISH_REPLY = JSON.stringify({
  action: "finish",
  summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
});

// Usefulness: verifies requirements "a denied shell call shows in the result of the turn" and "the flag follows read-only turns too" (issue #713, ADR 0035): a worker or reviewer denial reaches the next orchestrator prompt, a later turn without a denial drops it, and an orchestrator turn keeps no flag on its own state.
test("headless result prompts carry shellDenied for the turn that had it and no later turn", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const orchAdapter = scripted([
      JSON.stringify({ action: "run_worker", prompt: "start work" }),
      JSON.stringify({ action: "run_reviewer", prompt: "inspect" }),
      JSON.stringify({ action: "run_worker", prompt: "more work" }),
      (state) => {
        state.shellDenied = true;
        return FINISH_REPLY;
      },
    ]);
    const workerAdapter = scripted([
      (state) => {
        state.shellDenied = true;
        return "worker did task";
      },
      "worker did more",
    ]);
    const reviewerAdapter = scripted([
      (state) => {
        state.shellDenied = true;
        return "reviewer inspected";
      },
    ]);
    const orchestrator = { kind: "orch", sessionId: null };

    const result = await runLoop({
      task: "Task 713",
      cwd: repo,
      maxSteps: 5,
      roles: {
        orchestrator,
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: { orch: orchAdapter, work: workerAdapter, rev: reviewerAdapter },
    });

    expect(result.exitCode).toBe(0);
    const [, afterWorker, afterReviewer, afterSecondWorker] = orchAdapter.recorded.map(
      (call) => call.prompt,
    );
    expect(afterWorker).toContain('"shellDenied":true');
    expect(afterReviewer).toContain('"shellDenied":true');
    expect(afterSecondWorker).not.toContain("shellDenied");
    expect(orchestrator).not.toHaveProperty("shellDenied");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

const RESUMED_REVIEW_RULE =
  "This turn continues an earlier review session, and the work tree can differ from what earlier turns saw. Read again from disk each file that you assess. Rely on no file view, diff, or test result from an earlier turn. Run the covering tests again, or name them as not run in Checks.";

// The text of a resumed reviewer turn on a tree that did not change since the last review (#2722).
const UNCHANGED_REVIEW_RULE =
  "This turn continues an earlier review session. No file changed since your last review.\n\nRead again from disk each assessed file that your session no longer holds. Rely on no diff or test result from an earlier turn. Run the covering tests again, or name them as not run in Checks.";

const jsonReport = (verdict) => {
  const value = { conclusion: "done", why: "ok", blockers: "none" };
  if (verdict !== undefined) value.verdict = verdict;
  return `\`\`\`agent-loop-report\n${JSON.stringify(value)}\n\`\`\``;
};

const promptFor = (roleName, reportFormat) =>
  reportFormat === "json"
    ? jsonReport(roleName === "reviewer" ? "accept" : undefined)
    : roleName === "reviewer"
      ? "Conclusion: done\nWhy: ok\nBlockers: none\nChecks: none\nVerdict: accept"
      : "Conclusion: done\nWhy: ok\nBlockers: none";

const fullRuleMarker = (roleName) =>
  roleName === "worker"
    ? "You are the implementation agent (worker)"
    : "Review scope, in addition to the task below:";

// Usefulness: verifies a first turn carries the full rule set and a resumed turn carries a delta for both roles and both report formats.
test.each([
  ["worker", "json"],
  ["reviewer", "json"],
])(
  "a %s %s turn renders full rules first and a delta on resume",
  async (roleName, reportFormat) => {
    gitDouble.answer = cleanRepoGit;
    const repo = await createCleanRepoDir();
    try {
      const calls = [];
      const agent = {
        async run(state, prompt) {
          calls.push(prompt);
          state.sessionId = state.sessionId ?? "sess-1";
          return promptFor(roleName, reportFormat);
        },
      };
      const role = { kind: "fake", sessionId: null };
      const first = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "do the work",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(first.status).toBe("ok");
      const second = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "continue the work",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(second.status).toBe("ok");
      expect(calls[0]).toContain(fullRuleMarker(roleName));
      expect(calls[0]).not.toContain("The first-turn rules still hold.");
      expect(calls[1]).toContain("continue the work");
      expect(calls[1]).toContain("The first-turn rules still hold.");
      expect(calls[1]).not.toContain(fullRuleMarker(roleName));
      if (reportFormat === "json") {
        expect(calls[1]).toContain("```agent-loop-report");
      } else {
        expect(calls[1]).toContain("Conclusion: one or two sentences.");
      }
      if (roleName === "reviewer") {
        expect(calls[0]).not.toContain(RESUMED_REVIEW_RULE);
        expect(calls[0]).not.toContain(UNCHANGED_REVIEW_RULE);
        expect(calls[1]).toContain(UNCHANGED_REVIEW_RULE);
        expect(calls[1]).not.toContain(RESUMED_REVIEW_RULE);
      }
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies a replaced conversation receives the full rule set again, with the init task, for both roles and both report formats.
test.each([
  ["worker", "json"],
  ["reviewer", "json"],
])("a replaced %s %s conversation receives the full rule set", async (roleName, reportFormat) => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const calls = [];
    let turn = 0;
    const agent = {
      async run(state, prompt) {
        calls.push({ prompt, sessionId: state.sessionId });
        turn += 1;
        if (turn === 1) {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
        }
        return promptFor(roleName, reportFormat);
      },
    };
    const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName,
      prompt: "do the work",
      cwd: repo,
      task: "Task A",
      reportFormat,
    });
    expect(result.status).toBe("ok");
    const fullPrompts = calls.filter((call) => call.prompt.includes(fullRuleMarker(roleName)));
    expect(fullPrompts.length).toBeGreaterThanOrEqual(1);
    expect(fullPrompts.some((call) => call.prompt.includes("Task A"))).toBe(true);
    if (roleName === "reviewer") {
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(calls.at(-1).prompt).toContain("Task A");
    }
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies the next reviewer turn after a replaced conversation receives the full rule set, not a delta, for both report formats.
test.each([["markdown"], ["json"]])(
  "the next reviewer %s turn after a replaced conversation gets full rules",
  async (reportFormat) => {
    gitDouble.answer = cleanRepoGit;
    const repo = await createCleanRepoDir();
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push(prompt);
          turn += 1;
          if (turn === 1) {
            state.sessionId = "replacement";
            state.conversationReplaced = true;
          }
          return promptFor("reviewer", reportFormat);
        },
      };
      const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
      const first = await runChild({
        agents: { fake: agent },
        role,
        roleName: "reviewer",
        prompt: "review the work",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(first.status).toBe("ok");
      expect(role.conversationReplaced).toBe(true);
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName: "reviewer",
        prompt: "review again",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(next.status).toBe("ok");
      expect(calls.at(-1)).toContain(fullRuleMarker("reviewer"));
      expect(calls.at(-1)).toContain(RESUMED_REVIEW_RULE);
      expect(calls.at(-1)).not.toContain("The first-turn rules still hold.");
      expect(calls.at(-1)).not.toContain("Task A");
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies a missing session reruns the turn once as a full first turn for both roles and both report formats.
test.each([
  ["worker", "json"],
  ["reviewer", "json"],
])("a missing %s %s session reruns as a full first turn", async (roleName, reportFormat) => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const calls = [];
    let turn = 0;
    const agent = {
      async run(state, prompt) {
        calls.push(prompt);
        turn += 1;
        if (turn === 1) {
          throw Object.assign(new Error("No conversation found"), { sessionMissing: true });
        }
        state.sessionId = "fresh";
        return promptFor(roleName, reportFormat);
      },
    };
    const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName,
      prompt: "do the work",
      cwd: repo,
      task: "Task A",
      reportFormat,
      timeout: 13,
    });
    expect(result.status).toBe("ok");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain(fullRuleMarker(roleName));
    expect(calls[1]).toContain("Task A");
    expect(calls[1]).not.toContain("The first-turn rules still hold.");
    if (roleName === "worker") {
      expect(calls[1]).toContain("This turn has a time limit of 13 seconds.");
    } else {
      expect(calls[1]).not.toContain("time limit");
    }
    if (roleName === "reviewer") {
      expect(calls[1]).not.toContain(RESUMED_REVIEW_RULE);
    }
    const next = await runChild({
      agents: { fake: agent },
      role,
      roleName,
      prompt: "continue after rerun",
      cwd: repo,
      task: "Task A",
      reportFormat,
      timeout: 13,
    });
    expect(next.status).toBe("ok");
    expect(calls[2]).toContain("The first-turn rules still hold.");
    expect(calls[2]).not.toContain(fullRuleMarker(roleName));
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});

// Usefulness: verifies a failed preamble turn keeps the mark for a full worker retry in either report format.
test.each(["markdown", "json"])(
  "a failed preamble turn keeps the mark for a full worker %s retry",
  async (reportFormat) => {
    gitDouble.answer = cleanRepoGit;
    const repo = await createCleanRepoDir();
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push(prompt);
          turn += 1;
          if (turn === 1) {
            state.sessionId = "replacement";
            state.conversationReplaced = true;
            return promptFor("worker", reportFormat);
          }
          if (turn === 2) {
            throw new Error("preamble failed");
          }
          state.sessionId = "replacement";
          return promptFor("worker", reportFormat);
        },
      };
      const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
      const first = await runChild({
        agents: { fake: agent },
        role,
        roleName: "worker",
        prompt: "do the work",
        cwd: repo,
        task: "Task A",
        reportFormat,
        timeout: 23,
      });
      expect(first.status).toBe("ok");
      expect(role.conversationReplaced).toBe(true);
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName: "worker",
        prompt: "do the next work",
        cwd: repo,
        task: "Task A",
        reportFormat,
        timeout: 23,
      });
      expect(next.status).toBe("ok");
      expect(calls[2]).toContain("You are the implementation agent (worker)");
      expect(calls[2]).toContain("This turn has a time limit of 23 seconds.");
      expect(calls[2]).not.toContain("The first-turn rules still hold.");
      expect(role.conversationReplaced).toBeUndefined();
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies a failed preamble turn does not count the init task as sent, so the full retry carries it.
test.each(["markdown", "json"])(
  "a failed preamble turn does not count the init task as sent in %s",
  async (reportFormat) => {
    gitDouble.answer = cleanRepoGit;
    const repo = await createCleanRepoDir();
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push(prompt);
          turn += 1;
          if (turn === 1) {
            state.sessionId = "replacement";
            state.conversationReplaced = true;
            return promptFor("worker", reportFormat);
          }
          if (turn === 2) {
            throw new Error("preamble failed");
          }
          return promptFor("worker", reportFormat);
        },
      };
      const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
      await runChild({
        agents: { fake: agent },
        role,
        roleName: "worker",
        prompt: "do the work",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(role.taskSentTo).toBe("gone");
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName: "worker",
        prompt: "do the next work",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(next.status).toBe("ok");
      expect(calls[2]).toContain("Task A");
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies a failed worker preamble with an aborted signal counts the task delivered and keeps full rules.
test.each(["markdown", "json"])(
  "a failed worker preamble with a late cancel counts the task delivered in %s",
  async (reportFormat) => {
    const repo = await createCleanRepoDir();
    const controller = new AbortController();
    gitDouble.answer = cleanRepoGit;
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push(prompt);
          turn += 1;
          if (turn === 1) {
            state.sessionId = "replacement";
            state.conversationReplaced = true;
            return promptFor("worker", reportFormat);
          }
          if (turn === 2) {
            controller.abort();
            throw new Error("preamble failed");
          }
          return promptFor("worker", reportFormat);
        },
      };
      const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
      const first = await runChild({
        agents: { fake: agent },
        role,
        roleName: "worker",
        prompt: "do the work",
        cwd: repo,
        signal: controller.signal,
        task: "Task A",
        reportFormat,
      }).catch((err) => ({ thrown: err }));
      expect(first.thrown?.isCanceled).toBe(true);
      expect(role).toMatchObject({
        sessionId: "replacement",
        pendingFullRules: true,
        taskSentTo: "replacement",
        conversationReplaced: true,
      });
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName: "worker",
        prompt: "do the next work",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(next.status).toBe("ok");
      expect(calls.join("\n").match(/Task A/g)).toHaveLength(1);
      expect(calls[2]).toContain(fullRuleMarker("worker"));
      expect(calls[2]).not.toContain("The first-turn rules still hold.");
      expect(calls[2]).not.toContain("Task A");
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);
// Usefulness: verifies a reviewer replacement keeps the next review on the full rule set in a json run, with no repair turn.
test("a reviewer replacement in a json run keeps the next review full", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const calls = [];
    let turn = 0;
    const agent = {
      async run(state, prompt) {
        delete state.conversationReplaced;
        calls.push(prompt);
        turn += 1;
        if (turn === 1) {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return jsonReport();
        }
        if (turn === 2) return "OK";
        return jsonReport("accept");
      },
    };
    const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
    const first = await runChild({
      agents: { fake: agent },
      role,
      roleName: "reviewer",
      prompt: "review the work",
      cwd: repo,
      task: "Task A",
    });
    expect(first.status).toBe("ok");
    expect(calls[1]).toContain("No review this turn");
    const next = await runChild({
      agents: { fake: agent },
      role,
      roleName: "reviewer",
      prompt: "review again",
      cwd: repo,
      task: "Task A",
    });
    expect(next.status).toBe("ok");
    expect(calls[2]).toContain(fullRuleMarker("reviewer"));
    expect(calls[2]).toContain(RESUMED_REVIEW_RULE);
    expect(calls[2]).not.toContain("The first-turn rules still hold.");
    expect(calls[2]).not.toContain("Task A");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});
// Usefulness: verifies a failed worker preamble keeps the next worker turn on the full rule set with the task in a json run, with no repair turn.
test("a failed worker preamble in a json run keeps the next worker turn full with the task", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    const calls = [];
    let turn = 0;
    const agent = {
      async run(state, prompt) {
        delete state.conversationReplaced;
        calls.push(prompt);
        turn += 1;
        if (turn === 1) {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return jsonReport();
        }
        if (turn === 2) throw new Error("preamble failed");
        return jsonReport();
      },
    };
    const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
    const first = await runChild({
      agents: { fake: agent },
      role,
      roleName: "worker",
      prompt: "do the work",
      cwd: repo,
      task: "Task A",
    });
    expect(first.status).toBe("ok");
    expect(calls[1]).toContain("Task A");
    const next = await runChild({
      agents: { fake: agent },
      role,
      roleName: "worker",
      prompt: "do the next work",
      cwd: repo,
      task: "Task A",
    });
    expect(next.status).toBe("ok");
    expect(calls[2]).toContain("You are the implementation agent (worker)");
    expect(calls[2]).toContain("Task A");
    expect(calls[2]).not.toContain("The first-turn rules still hold.");
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});
// Usefulness: verifies a canceled preamble in a new conversation keeps the task pending for that conversation in a json run.
test("a canceled preamble in a new conversation keeps the task pending in a json run", async () => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  const controller = new AbortController();
  try {
    const calls = [];
    let turn = 0;
    const agent = {
      async run(state, prompt) {
        delete state.conversationReplaced;
        calls.push(prompt);
        turn += 1;
        if (turn === 1) {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return jsonReport();
        }
        if (turn === 2) {
          controller.abort();
          throw Object.assign(new Error("preamble canceled"), { isCanceled: true });
        }
        return jsonReport();
      },
    };
    const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
    const first = await runChild({
      agents: { fake: agent },
      role,
      roleName: "worker",
      prompt: "do the work",
      cwd: repo,
      signal: controller.signal,
      task: "Task A",
    }).catch((err) => ({ thrown: err }));
    expect(first.thrown?.isCanceled).toBe(true);
    expect(role).toMatchObject({
      sessionId: "replacement",
      pendingFullRules: true,
      taskSentTo: "replacement",
    });
    const next = await runChild({
      agents: { fake: agent },
      role,
      roleName: "worker",
      prompt: "do the next work",
      cwd: repo,
      task: "Task A",
    });
    expect(next.status).toBe("ok");
    expect(calls[2]).toContain(fullRuleMarker("worker"));
    expect(calls[2]).not.toContain("The first-turn rules still hold.");
    const later = await runChild({
      agents: { fake: agent },
      role,
      roleName: "worker",
      prompt: "do the third work",
      cwd: repo,
      task: "Task A",
    });
    expect(later.status).toBe("ok");
    expect(calls[3]).toContain("The first-turn rules still hold.");
    expect(calls[3]).not.toContain(fullRuleMarker("worker"));
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
});
// Usefulness: verifies a failed full recovery dispatch for each role keeps the full rule set and init task pending in both formats.
test.each([
  ["worker", "json"],
  ["reviewer", "json"],
])(
  "a failed full recovery dispatch keeps %s %s full rules and task pending",
  async (roleName, reportFormat) => {
    gitDouble.answer = cleanRepoGit;
    const repo = await createCleanRepoDir();
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push(prompt);
          turn += 1;
          if (turn === 1) {
            state.sessionId = "replacement";
            state.conversationReplaced = true;
            return promptFor(roleName, reportFormat);
          }
          if (turn === 2) throw new Error("replacement follow-up failed");
          if (turn === 3) throw new Error("provider failed before processing");
          return promptFor(roleName, reportFormat);
        },
      };
      const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
      await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "do the work",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      const recovery = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "recover the full rules",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(recovery.status).toBe("error");
      expect(role.taskSentTo).toBe("gone");
      expect(calls[2]).toContain(fullRuleMarker(roleName));
      expect(calls[2]).toContain("Task A");
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "try once more",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(next.status).toBe("ok");
      expect(calls[3]).toContain(fullRuleMarker(roleName));
      expect(calls[3]).toContain("Task A");
      expect(calls[3]).not.toContain("The first-turn rules still hold.");
      const later = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "continue after recovery",
        cwd: repo,
        task: "Task A",
        reportFormat,
      });
      expect(later.status).toBe("ok");
      expect(calls[4]).toContain("The first-turn rules still hold.");
      expect(calls[4]).not.toContain(fullRuleMarker(roleName));
      expect(calls[4]).not.toContain("Task A");
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies a failed full dispatch keeps pending rules and the task, while a canceled full dispatch keeps pending rules only.
test.each([
  ["worker", "missing-session rerun", "fail"],
  ["worker", "missing-session rerun", "cancel"],
  ["reviewer", "missing-session rerun", "fail"],
  ["reviewer", "missing-session rerun", "cancel"],
  ["worker", "plain first turn", "fail"],
  ["worker", "plain first turn", "cancel"],
  ["reviewer", "plain first turn", "fail"],
  ["reviewer", "plain first turn", "cancel"],
])(
  "a %s %s that saves a new ID then %s keeps full rules pending",
  async (roleName, scenario, mode) => {
    gitDouble.answer = cleanRepoGit;
    const repo = await createCleanRepoDir();
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push({ prompt, sessionId: state.sessionId });
          turn += 1;
          const throwFailure = () => {
            if (mode === "cancel") {
              throw Object.assign(new Error("canceled."), { isCanceled: true });
            }
            throw new Error("provider failed");
          };
          if (scenario === "missing-session rerun") {
            if (turn === 1) {
              throw Object.assign(new Error("No conversation found"), { sessionMissing: true });
            }
            if (turn === 2) {
              state.sessionId = "saved-new";
              throwFailure();
            }
            return promptFor(roleName, "markdown");
          }
          if (turn === 1) {
            state.sessionId = "saved-new";
            throwFailure();
          }
          return promptFor(roleName, "markdown");
        },
      };
      const role =
        scenario === "missing-session rerun"
          ? { kind: "fake", sessionId: "gone", taskSentTo: "gone" }
          : { kind: "fake", sessionId: null };
      const first = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "do the work",
        cwd: repo,
        task: "Task A",
        reportFormat: "markdown",
      }).catch((err) => ({ thrown: err }));
      if (mode === "cancel") {
        expect(first.thrown?.isCanceled).toBe(true);
      } else {
        expect(first.status).toBe("error");
      }
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "continue after failure",
        cwd: repo,
        task: "Task A",
        reportFormat: "markdown",
      });
      expect(next.status).toBe("ok");
      const nextPrompt = calls.at(-1).prompt;
      expect(nextPrompt).toContain(fullRuleMarker(roleName));
      expect(nextPrompt).not.toContain("The first-turn rules still hold.");
      if (roleName === "reviewer") expect(nextPrompt).toContain(RESUMED_REVIEW_RULE);
      if (mode === "fail") expect(nextPrompt).toContain("Task A");
      else expect(nextPrompt).not.toContain("Task A");
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies an adapter cancel with a saved prompt clears pending rules, sends one task copy, and uses a delta next.
test.each(["worker", "reviewer"])(
  "a canceled %s full turn with a saved-prompt signal sends a delta and one task copy",
  async (roleName) => {
    gitDouble.answer = cleanRepoGit;
    const repo = await createCleanRepoDir();
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push(prompt);
          turn += 1;
          if (turn === 1) {
            state.sessionId = "saved";
            state.failedTurnSavedPrompt = true;
            throw Object.assign(new Error("canceled."), { isCanceled: true });
          }
          return promptFor(roleName, "markdown");
        },
      };
      const role = { kind: "fake", sessionId: null };
      const first = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "do the work",
        cwd: repo,
        task: "Task A",
        reportFormat: "markdown",
      }).catch((err) => ({ thrown: err }));
      expect(first.thrown?.isCanceled).toBe(true);
      expect(role).toMatchObject({
        sessionId: "saved",
        pendingFullRules: false,
        taskSentTo: "saved",
      });
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "continue after cancel",
        cwd: repo,
        task: "Task A",
        reportFormat: "markdown",
      });
      expect(next.status).toBe("ok");
      expect(calls.join("\n").match(/Task A/g)).toHaveLength(1);
      expect(calls[1]).toContain("The first-turn rules still hold.");
      expect(calls[1]).not.toContain(fullRuleMarker(roleName));
      expect(calls[1]).not.toContain("Task A");
      if (roleName === "reviewer") expect(calls[1]).toContain(RESUMED_REVIEW_RULE);
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies a saved-prompt failure ended by a later cancel clears pending rules and sends one task copy with a delta next.
test.each(["worker", "reviewer"])(
  "a saved-prompt %s failure that returns as a cancel sends a delta and one task copy",
  async (roleName) => {
    const repo = await createCleanRepoDir();
    const controller = new AbortController();
    const post = gitAbortingPostTurn(controller);
    gitDouble.answer = post.git;
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push(prompt);
          turn += 1;
          if (turn === 1) {
            state.sessionId = "saved";
            state.failedTurnSavedPrompt = true;
            post.arm();
            throw new Error("provider failed");
          }
          return promptFor(roleName, "markdown");
        },
      };
      const role = { kind: "fake", sessionId: null };
      const first = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "do the work",
        cwd: repo,
        signal: controller.signal,
        task: "Task A",
        reportFormat: "markdown",
      }).catch((err) => ({ thrown: err }));
      expect(first.thrown?.isCanceled).toBe(true);
      expect(post.fired).toBe(true);
      expect(role).toMatchObject({
        sessionId: "saved",
        pendingFullRules: false,
        taskSentTo: "saved",
      });
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "continue after cancel",
        cwd: repo,
        task: "Task A",
        reportFormat: "markdown",
      });
      expect(next.status).toBe("ok");
      expect(calls.join("\n").match(/Task A/g)).toHaveLength(1);
      expect(calls[1]).toContain("The first-turn rules still hold.");
      expect(calls[1]).not.toContain(fullRuleMarker(roleName));
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// Usefulness: verifies a failed turn canceled during failed evidence counts the task delivered and keeps pending rules.
test.each(["worker", "reviewer"])(
  "a failed %s turn canceled during failed evidence counts the task delivered and keeps pending rules",
  async (roleName) => {
    const repo = await createCleanRepoDir();
    const controller = new AbortController();
    const post = gitAbortingPostTurn(controller);
    gitDouble.answer = post.git;
    try {
      const calls = [];
      let turn = 0;
      const agent = {
        async run(state, prompt) {
          delete state.conversationReplaced;
          calls.push(prompt);
          turn += 1;
          if (turn === 1) {
            state.sessionId = "codex-session";
            post.arm();
            throw new Error("provider failed");
          }
          return promptFor(roleName, "markdown");
        },
      };
      const role = { kind: "fake", sessionId: null };
      const first = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "do the work",
        cwd: repo,
        signal: controller.signal,
        task: "Task A",
        reportFormat: "markdown",
      }).catch((err) => ({ thrown: err }));
      expect(first.thrown?.isCanceled).toBe(true);
      expect(post.fired).toBe(true);
      expect(role).toMatchObject({
        sessionId: "codex-session",
        pendingFullRules: true,
        taskSentTo: "codex-session",
      });
      const next = await runChild({
        agents: { fake: agent },
        role,
        roleName,
        prompt: "continue after cancel",
        cwd: repo,
        task: "Task A",
        reportFormat: "markdown",
      });
      expect(next.status).toBe("ok");
      expect(calls.join("\n").match(/Task A/g)).toHaveLength(1);
      expect(calls[1]).toContain(fullRuleMarker(roleName));
      expect(calls[1]).not.toContain("The first-turn rules still hold.");
      expect(calls[1]).not.toContain("Task A");
    } finally {
      gitDouble.answer = null;
      await removePath(repo);
    }
  },
);

// How each cancel timing ends the armed turn. `lookup` runs in the adapter lookup, before the
// adapter call, and `run` runs in the adapter call. A null lookup result refuses the turn.
const CANCEL_TIMINGS = {
  "a cancel before the adapter call": { lookup: "cancel", sent: false },
  "a cancel during the adapter call": { run: "cancel", sent: true },
  "a refusal before the adapter call and a cancel in the reads that follow": {
    lookup: "refuse",
    sent: false,
  },
};

// Cancels inside the first temporary directory read after the adapter lookup refused the turn, and
// records that the signal was live when the read started.
const cancelInReadAfterRefusal = (events, controller) => {
  tmpdirRead.hook = () => {
    if (!events.includes("refused") || controller.signal.aborted) return;
    events.push("read started with a live signal");
    controller.abort();
    events.push("canceled inside the read");
  };
};
const CANCELED_IN_READ = ["refused", "read started with a live signal", "canceled inside the read"];

const canceledError = () => Object.assign(new Error("canceled."), { isCanceled: true });

// Usefulness: verifies #2644: a canceled headless turn records the init task as sent only when its
// prompt reached the adapter call.
test.each(
  ["worker", "reviewer"].flatMap((role) =>
    Object.entries(CANCEL_TIMINGS).map(([timing, spec]) => [role, timing, spec]),
  ),
)("a headless %s turn with %s", async (roleName, _timing, { lookup, run, sent }) => {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  const controller = new AbortController();
  const prompts = [];
  const events = [];
  let armed = true;
  const adapter = {
    async run(state, prompt) {
      prompts.push(prompt);
      if (armed && run === "cancel") {
        controller.abort();
        throw canceledError();
      }
      return roleName === "worker" ? WORKER_REPORT : REVIEW_ACCEPT;
    },
  };
  const action = roleName === "worker" ? "run_worker" : "run_reviewer";
  const dispatchThenFinish = () =>
    scripted([JSON.stringify({ action, prompt: "do the work" }), ORCHESTRATOR_FINISH]);
  const agents = {
    orch: dispatchThenFinish(),
    get fake() {
      if (armed && lookup === "cancel") {
        controller.abort();
        throw canceledError();
      }
      if (armed && lookup === "refuse") {
        events.push("refused");
        return undefined;
      }
      return adapter;
    },
  };
  const roles = {
    orchestrator: { kind: "orch", sessionId: null },
    worker: { kind: "fake", sessionId: "kept", pendingFullRules: true },
    reviewer: { kind: "fake", sessionId: "kept" },
  };
  const loop = (signal) =>
    runLoop({ task: "Task A", cwd: repo, maxSteps: 1, roles, agents, signal });
  cancelInReadAfterRefusal(events, controller);
  try {
    await expect(loop(controller.signal)).rejects.toMatchObject({ isCanceled: true });
    expect(events).toEqual(lookup === "refuse" ? CANCELED_IN_READ : []);
    expect(roles[roleName].taskSentTo).toBe(sent ? "kept" : undefined);

    armed = false;
    tmpdirRead.hook = null;
    agents.orch = dispatchThenFinish();
    const calls = prompts.length;
    await loop();
    expect(prompts).toHaveLength(calls + 1);
    expect(prompts.at(-1).includes("Init task:\nTask A")).toBe(!sent);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies #2644 for the two turns that follow a replaced conversation: a refused one
// with a later cancel records no delivery to the new conversation. The reviewer cancel lands in a
// failed-turn read. A refused worker preamble turn does not fail the turn, so the worker cancel
// lands in a post-turn read of the successful path.
test.each(["worker", "reviewer"])(
  "a refused %s turn after a replaced conversation, then canceled, records no task delivery",
  async (roleName) => {
    gitDouble.answer = cleanRepoGit;
    const repo = await createCleanRepoDir();
    const controller = new AbortController();
    const events = [];
    let refuse = false;
    const adapter = {
      async run(state) {
        state.sessionId = "replacement";
        state.conversationReplaced = true;
        refuse = true;
        return roleName === "worker" ? WORKER_REPORT : REVIEW_ACCEPT;
      },
    };
    cancelInReadAfterRefusal(events, controller);
    const role = { kind: "fake", sessionId: "gone", taskSentTo: "gone" };
    try {
      await expect(
        runChild({
          agents: {
            get fake() {
              if (!refuse) return adapter;
              events.push("refused");
              return undefined;
            },
          },
          role,
          roleName,
          prompt: "do the work",
          cwd: repo,
          task: "Task A",
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ isCanceled: true });
      expect(events).toEqual(CANCELED_IN_READ);
      expect(role).toMatchObject({ sessionId: "replacement", taskSentTo: "gone" });
    } finally {
      await removePath(repo);
    }
  },
);

// An orchestrator CLI with a compaction signal, so the runtime can prove what its conversation holds.
const heldRoles = () => ({ ...gateRoles(), orchestrator: { kind: "claude", sessionId: null } });
const DISPATCH_WORK = JSON.stringify({ action: "run_worker", prompt: "do the work" });
const ABORT_REPLY = JSON.stringify({ action: "abort", reason: "stop" });
const FULL_PROMPT_LEAD = "You are the orchestrator in an automated multi-agent coding loop.";
const QUOTA_RULE_TEXT = "A quota stop ended this turn";
const HELD_QUOTA_LINE =
  /^- Apply the rule sent earlier in this conversation for each of these fields:.*\bquotaExhausted\b/m;
const quotaStop = () => {
  throw Object.assign(new Error("quota"), { quotaExhausted: true });
};

// Runs one headless loop in which each worker turn ends on a quota stop, so each result prompt
// carries the same field.
async function deliveryRun({ repo, roles, orchReplies, ...options }) {
  const orch = scripted(orchReplies);
  const work = scripted(Array(8).fill(quotaStop));
  const result = await runLoop({
    task: "Task 2720",
    cwd: repo,
    maxSteps: 5,
    roles,
    agents: { claude: orch, orch, work, rev: scripted([]) },
    // Only the CLI writes a transcript. The path states that this run saves one.
    transcript: join(dirname(repo), "run.json"),
    ...options,
  });
  return { result, prompts: orch.recorded.map((call) => call.prompt) };
}

async function inCleanRepo(body) {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  try {
    await body(repo);
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
}

// Usefulness: verifies #2720: the second result with a field names it in one line. Only a CLI whose
// compaction signal proves that the conversation holds the rule gets that line.
test.each([
  ["a compaction signal", "claude", true],
  ["no compaction signal", "orch", false],
])("a repeated result field on a CLI with %s", async (_name, kind, held) => {
  await inCleanRepo(async (repo) => {
    const roles = { ...gateRoles(), orchestrator: { kind, sessionId: null } };
    const { prompts } = await deliveryRun({
      repo,
      roles,
      orchReplies: [DISPATCH_WORK, DISPATCH_WORK, ORCHESTRATOR_FINISH],
    });

    expect(prompts[1]).toContain(QUOTA_RULE_TEXT);
    expect(prompts[1]).not.toMatch(HELD_QUOTA_LINE);
    expect(prompts[2].includes(QUOTA_RULE_TEXT)).toBe(!held);
    expect(HELD_QUOTA_LINE.test(prompts[2])).toBe(held);
  });
});

// Usefulness: verifies #2720: a turn whose compaction check could not complete leaves no proof, so
// the next result carries the full rule. A later checked turn proves that rule again.
test("an unread compaction check brings the full rule again", async () => {
  await inCleanRepo(async (repo) => {
    const { prompts } = await deliveryRun({
      repo,
      roles: heldRoles(),
      orchReplies: [
        DISPATCH_WORK,
        (state) => {
          state.compactionUnknown = true;
          return DISPATCH_WORK;
        },
        DISPATCH_WORK,
        ORCHESTRATOR_FINISH,
      ],
    });

    expect(prompts[2]).toContain(QUOTA_RULE_TEXT);
    expect(prompts[2]).not.toMatch(HELD_QUOTA_LINE);
    expect(prompts[3]).toMatch(HELD_QUOTA_LINE);
  });
});

// Usefulness: verifies #2720: the rerun in a replaced conversation carries the full rule, and the
// replacement conversation then holds it.
test("a replaced orchestrator conversation receives the full rule again", async () => {
  await inCleanRepo(async (repo) => {
    const { prompts } = await deliveryRun({
      repo,
      roles: heldRoles(),
      orchReplies: [
        DISPATCH_WORK,
        DISPATCH_WORK,
        (state) => {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return ORCHESTRATOR_FINISH;
        },
        DISPATCH_WORK,
        ORCHESTRATOR_FINISH,
      ],
    });

    expect(prompts[2]).toMatch(HELD_QUOTA_LINE);
    expect(prompts[3]).toContain(FULL_PROMPT_LEAD);
    expect(prompts[3]).toContain(QUOTA_RULE_TEXT);
    expect(prompts[3]).not.toMatch(HELD_QUOTA_LINE);
    expect(prompts[4]).toMatch(HELD_QUOTA_LINE);
  });
});

// Usefulness: verifies #2720: a continuation of a held conversation sends the current state, not the
// first prompt. The delivered-rule state survives one continuation after another.
test("a continued run sends a short prompt to a conversation that holds the instructions", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    const replies = () => [DISPATCH_WORK, ORCHESTRATOR_FINISH];
    await deliveryRun({ repo, roles, orchReplies: replies() });
    const next = { repo, roles, continued: true };
    const second = await deliveryRun({
      ...next,
      orchReplies: replies(),
      earlierDelivered: roles.orchestrator.delivered,
    });
    const third = await deliveryRun({
      ...next,
      task: "Task 2720, with a new instruction",
      maxSteps: 7,
      orchReplies: replies(),
      earlierDelivered: roles.orchestrator.delivered,
    });

    for (const { prompts } of [second, third]) {
      expect(prompts[0]).not.toContain(FULL_PROMPT_LEAD);
      expect(prompts[0]).toContain("This run continues an earlier run");
      expect(prompts[0]).toContain("Supported actions: run_worker, run_reviewer, finish, abort.");
      expect(prompts[1]).toMatch(HELD_QUOTA_LINE);
      expect(prompts[1]).not.toContain(QUOTA_RULE_TEXT);
    }
    expect(second.prompts[0]).toContain("maximum step budget of 5 steps");
    expect(second.prompts[0]).not.toContain("Task 2720");
    expect(third.prompts[0]).toContain("maximum step budget of 7 steps");
    expect(third.prompts[0]).toContain("Task 2720, with a new instruction");
  });
});

// Usefulness: joins #2720 and #2761: a stopped worker result reaches a conversation that holds the
// instructions with the short prompt. A replaced conversation gets the full prompt and the result.
test("a stopped worker result goes with the short prompt to a held conversation", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await deliveryRun({ repo, roles, orchReplies: [DISPATCH_WORK, ORCHESTRATOR_FINISH] });
    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      earlierDelivered: roles.orchestrator.delivered,
      earlierStoppedTurn: {
        result: {
          role: "worker",
          status: "ok",
          report: null,
          response: "done",
          mainWorkTreeChanged: [".mcp.json"],
        },
        taskIssueChanged: null,
        declaredPr: null,
        undeclaredPr: null,
      },
      orchReplies: [
        (state) => {
          state.sessionId = "replacement";
          state.conversationReplaced = true;
          return ORCHESTRATOR_FINISH;
        },
        ABORT_REPLY,
      ],
    });

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain(FULL_PROMPT_LEAD);
    expect(prompts[0]).toContain("This run continues an earlier run");
    expect(prompts[1]).toContain(FULL_PROMPT_LEAD);
    for (const prompt of prompts) {
      expect(prompt.split('"mainWorkTreeChanged":[".mcp.json"]')).toHaveLength(2);
    }
  });
});

// Usefulness: verifies #2720: a continuation sends the full first prompt whenever the earlier run
// cannot prove that this conversation holds the same instructions.
test.each([
  ["a transcript with no delivered state", { earlierDelivered: undefined }],
  ["changed instructions", { requireAccept: true }],
  ["another conversation", { sessionId: "other-session" }],
])("a continued run with %s sends the full prompt", async (_name, change) => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await deliveryRun({ repo, roles, orchReplies: [ORCHESTRATOR_FINISH] });
    const earlierDelivered = roles.orchestrator.delivered;
    const { sessionId, ...options } = change;
    if (sessionId) roles.orchestrator.sessionId = sessionId;

    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      earlierDelivered,
      orchReplies: [ABORT_REPLY],
      ...options,
    });

    expect(prompts[0]).toContain(FULL_PROMPT_LEAD);
  });
});

// Usefulness: verifies #2720: a continuation prompt holds no instructions, so a resume that lands in
// another conversation reruns the turn in full. The replacement holds no earlier rule, also when it
// reports the same session id.
test("a continuation that the resume replaces is rerun with the full prompt", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await deliveryRun({ repo, roles, orchReplies: [DISPATCH_WORK, ORCHESTRATOR_FINISH] });

    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      earlierDelivered: roles.orchestrator.delivered,
      orchReplies: [
        (state) => {
          state.conversationReplaced = true;
          return ABORT_REPLY;
        },
        DISPATCH_WORK,
        ABORT_REPLY,
      ],
    });

    expect(prompts[0]).not.toContain(FULL_PROMPT_LEAD);
    expect(prompts[1]).toContain(FULL_PROMPT_LEAD);
    expect(prompts[2]).toContain(QUOTA_RULE_TEXT);
  });
});

// Usefulness: verifies #2720: a compaction mark from the earlier run outranks its delivery record, so
// the compacted conversation receives the full rule again.
test("a restored compaction mark drops the delivered rules", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await deliveryRun({ repo, roles, orchReplies: [DISPATCH_WORK, ORCHESTRATOR_FINISH] });
    const earlierDelivered = roles.orchestrator.delivered;
    roles.orchestrator.compactedInstructionsPending = true;

    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      earlierDelivered,
      orchReplies: [DISPATCH_WORK, ORCHESTRATOR_FINISH],
    });

    expect(prompts[1]).toContain(QUOTA_RULE_TEXT);
  });
});

// Usefulness: verifies #2720: a turn that failed proves no delivery, so the next run sends the full
// prompt and the full rule.
test("a failed carrying turn leaves nothing delivered", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await expect(
      deliveryRun({
        repo,
        roles,
        orchReplies: [
          DISPATCH_WORK,
          () => {
            throw new Error("orchestrator turn failed");
          },
        ],
      }),
    ).rejects.toThrow("orchestrator turn failed");

    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      earlierDelivered: roles.orchestrator.delivered,
      orchReplies: [DISPATCH_WORK, ORCHESTRATOR_FINISH],
    });

    expect(prompts[0]).toContain(FULL_PROMPT_LEAD);
    expect(prompts[1]).toContain(QUOTA_RULE_TEXT);
  });
});

const DISPATCH_REVIEW = JSON.stringify({ action: "run_reviewer", prompt: "review it" });
const followUpRule = (role) =>
  `A ${role} result with \`report: null\` gets one run_${role} turn of the same role.`;
const REVIEWED_STATE =
  /The null-report reviewer turn returned this reviewed state: \{.*"head".*"exact":true.*"digest"/;
const NOT_AN_ACTION = "not json";
const compactedReply = (reply) => (state) => {
  state.conversationCompacted = true;
  return reply;
};
const uncheckedReply = (reply) => (state) => {
  state.compactionUnknown = true;
  return reply;
};

const WORKER_RECORD = `\`\`\`agent-loop-report\n${JSON.stringify({ conclusion: "done", why: "ok", blockers: "none" })}\n\`\`\``;

// Runs one loop whose first child turn returns `firstReply`. `orchReplies` follow that dispatch.
async function followUpRun({ repo, role = "worker", firstReply = "no record", ...rest }) {
  const { orchReplies, childReplies, otherReplies, ...options } = rest;
  const orch = scripted([role === "worker" ? DISPATCH_WORK : DISPATCH_REVIEW, ...orchReplies]);
  const followUp = role === "worker" ? WORKER_RECORD : REVIEW_ACCEPT;
  const own = childReplies ?? [firstReply, followUp, followUp];
  const child = (name) => scripted(name === role ? own : (otherReplies ?? own));
  await runLoop({
    task: "Task 2720",
    cwd: repo,
    maxSteps: 5,
    roles: heldRoles(),
    agents: { claude: orch, work: child("worker"), rev: child("reviewer") },
    requireAccept: true,
    ...options,
  });
  return orch.recorded.map((call) => call.prompt);
}

const PENDING_NOTE = (role) => `An earlier ${role} turn returned \`report: null\`.`;
const CONDITION = {
  worker:
    "- If the next run_worker turn after it asks only for that report record, the restatement rule of `report: null` applies. A turn that asks for new work stands on its own report.",
  reviewer:
    "- If the next run_reviewer turn after it asks only for that report record, the restatement and exact-snapshot rules of `report: null` apply. A turn that asks for new work stands on its own report.",
};
const OTHER_SESSION = {
  worker:
    "- The next worker turn after it ran in another child session. If that turn restated the earlier report, do not rely on that restatement.",
  reviewer:
    "- The next reviewer turn after it ran in another child session. If that turn restated the earlier report, treat the restated verdict as void.",
};
const OTHER_ROLE = { worker: "reviewer", reviewer: "worker" };
const DISPATCH = { worker: DISPATCH_WORK, reviewer: DISPATCH_REVIEW };
const RECORD = { worker: WORKER_RECORD, reviewer: REVIEW_ACCEPT };
const inSession = (sessionId, reply) => (state) => {
  state.sessionId = sessionId;
  return reply;
};

// Usefulness: verifies #2720: a null report record stays until an accepted action drops it. Each
// later prompt of that wait carries the rule, a standalone one included.
test.each([
  ["an action repair", [NOT_AN_ACTION, ABORT_REPLY], 2],
  ["a finish refusal", [ORCHESTRATOR_FINISH, ABORT_REPLY], 2],
  ["a compacted repair", [compactedReply(NOT_AN_ACTION), ABORT_REPLY], 2],
  [
    "a replaced finish refusal",
    [
      ORCHESTRATOR_FINISH,
      (state) => {
        state.sessionId = "replacement";
        state.conversationReplaced = true;
        return ABORT_REPLY;
      },
      ABORT_REPLY,
    ],
    3,
  ],
  [
    "a context-limit restart of a finish refusal",
    [
      ORCHESTRATOR_FINISH,
      () => {
        throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
      },
      ABORT_REPLY,
    ],
    3,
  ],
])("a pending report follow-up reaches %s", async (_name, orchReplies, index) => {
  await inCleanRepo(async (repo) => {
    const prompts = await followUpRun({ repo, orchReplies });

    expect(prompts[index]).toContain(followUpRule("worker"));
  });
});

// Usefulness: verifies #2720: the follow-up comparison needs the earlier reviewed state, which a
// prompt without the earlier result does not hold.
test("a pending reviewer follow-up carries the earlier reviewed state", async () => {
  await inCleanRepo(async (repo) => {
    const prompts = await followUpRun({
      repo,
      role: "reviewer",
      orchReplies: [NOT_AN_ACTION, ABORT_REPLY],
    });

    expect(prompts[2]).toContain(followUpRule("reviewer"));
    expect(prompts[2]).toMatch(REVIEWED_STATE);
  });
});

// Usefulness: verifies #2720: an accepted action after the follow-up result drops the record.
test("a handled report follow-up leaves later prompts without the rule", async () => {
  await inCleanRepo(async (repo) => {
    const prompts = await followUpRun({
      repo,
      orchReplies: [DISPATCH_WORK, DISPATCH_WORK, NOT_AN_ACTION, ABORT_REPLY],
    });

    expect(prompts[4]).not.toContain(followUpRule("worker"));
  });
});

// Usefulness: verifies #2720: only the null report rule moved from the first prompt to a result,
// so a label rule starts no pending follow-up.
test("an outside-block label leaves no pending follow-up", async () => {
  await inCleanRepo(async (repo) => {
    const record = JSON.stringify({
      conclusion: "done",
      why: "the failure described above.",
      blockers: "none",
    });
    const prompts = await followUpRun({
      repo,
      firstReply: `The failure above shows the cause.\n\n\`\`\`agent-loop-report\n${record}\n\`\`\``,
      orchReplies: [ORCHESTRATOR_FINISH, ABORT_REPLY],
    });

    expect(prompts[1]).toContain("adds `reportOutsideBlockLabels`");
    expect(prompts[2]).not.toContain(PENDING_NOTE("worker"));
  });
});

// Usefulness: verifies #2720: a follow-up is bound to the task and the child session of its result.
// Another task or a new child session drops it.
test.each([
  ["another task", { task: sha256("Task 1"), sessionId: "w-1" }],
  ["a new child session", { task: sha256("Task 2720"), sessionId: "w-0" }],
])("a report follow-up of %s is dropped", async (_name, followUp) => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    Object.assign(roles.worker, { sessionId: "w-1", followUp });
    roles.reviewer.followUp = null;

    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      orchReplies: [NOT_AN_ACTION, ABORT_REPLY],
    });

    expect(prompts.join("\n")).not.toContain(followUpRule("worker"));
    expect(roles.worker.followUp).toBeNull();
  });
});

// Usefulness: verifies #2720: the transcript write of a result carries the follow-up that the
// result sets or answers. So a kill between two writes loses neither state.
test("the result event already holds the follow-up state", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    const seen = [];
    await followUpRun({
      repo,
      roles,
      orchReplies: [DISPATCH_WORK, ABORT_REPLY],
      onEvent: (event) => {
        if (event.type === "result") seen.push(roles.worker.followUp);
      },
    });

    const pending = { task: sha256("Task 2720"), sessionId: "work-sess" };
    expect(seen).toEqual([pending, { ...pending, answered: true }]);
    expect(roles.worker.followUp).toBeNull();
  });
});

// Usefulness: verifies #2720: after a compaction or an unread check, the prompt that carries the
// follow-up result carries the reviewed state of the null report.
test.each([
  ["a compaction before the follow-up result", [compactedReply(DISPATCH_REVIEW), ABORT_REPLY], 2],
  [
    "an unread check before the follow-up result",
    [uncheckedReply(DISPATCH_REVIEW), ABORT_REPLY],
    2,
  ],
  [
    "an action repair after a compaction on the follow-up result",
    [DISPATCH_REVIEW, compactedReply(NOT_AN_ACTION), ABORT_REPLY],
    3,
  ],
])("a reviewer follow-up keeps its snapshot through %s", async (_name, orchReplies, index) => {
  await inCleanRepo(async (repo) => {
    const prompts = await followUpRun({ repo, role: "reviewer", orchReplies });

    expect(prompts[index]).toContain(followUpRule("reviewer"));
    expect(prompts[index]).toMatch(REVIEWED_STATE);
  });
});

// Usefulness: verifies #2720: the result of the null report states its own reviewed state, so its
// prompt takes no note.
test.each(["worker", "reviewer"])("a null %s result takes no follow-up note", async (role) => {
  await inCleanRepo(async (repo) => {
    const prompts = await followUpRun({ repo, role, orchReplies: [ABORT_REPLY] });

    expect(prompts[1]).toContain(followUpRule(role));
    expect(prompts[1]).not.toContain(PENDING_NOTE(role));
  });
});

// Usefulness: verifies #2720: a refused action does not settle the follow-up.
test("a finish refusal after a compaction on the follow-up result carries the note", async () => {
  await inCleanRepo(async (repo) => {
    const prompts = await followUpRun({
      repo,
      orchReplies: [DISPATCH_WORK, compactedReply(ORCHESTRATOR_FINISH), ABORT_REPLY],
    });

    expect(prompts[3]).toContain(PENDING_NOTE("worker"));
    expect(prompts[3]).toContain(followUpRule("worker"));
  });
});

// Usefulness: verifies #2720: the refused finish that ends the run settles nothing, so a later run
// still has the follow-up.
test("a second refused finish keeps the answered follow-up", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await followUpRun({
      repo,
      roles,
      orchReplies: [DISPATCH_WORK, ORCHESTRATOR_FINISH, ORCHESTRATOR_FINISH],
    });

    expect(roles.worker.followUp).toMatchObject({ answered: true });
  });
});

// Usefulness: verifies #2720: a follow-up that ran in another child session does not answer the
// null report, also when the conversation holds the rule.
test("a follow-up after a child context-limit restart says that it ran in another session", async () => {
  await inCleanRepo(async (repo) => {
    const prompts = await followUpRun({
      repo,
      role: "reviewer",
      orchReplies: [DISPATCH_REVIEW, ABORT_REPLY],
      childReplies: [
        "no record",
        () => {
          throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
        },
        (state) => {
          state.sessionId = "other-session";
          return REVIEW_ACCEPT;
        },
      ],
    });

    expect(prompts[1]).not.toContain("another child session");
    expect(prompts[2]).toContain(OTHER_SESSION.reviewer);
    expect(prompts[2]).toContain(CONDITION.reviewer);
    expect(prompts[2]).toMatch(REVIEWED_STATE);
  });
});

// Usefulness: verifies #2720: a second null report replaces the record with its own child session
// and reviewed state.
test("a follow-up that returns a null report replaces the record", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await followUpRun({
      repo,
      role: "reviewer",
      roles,
      maxSteps: 2,
      orchReplies: [DISPATCH_REVIEW, DISPATCH_REVIEW],
      childReplies: [
        "no record",
        (state) => {
          state.sessionId = "other-session";
          return "still no record";
        },
      ],
    });

    expect(roles.reviewer.followUp).toEqual({
      task: sha256("Task 2720"),
      sessionId: "other-session",
      reviewed: expect.objectContaining({ exact: true }),
    });
  });
});

// Usefulness: verifies #2720: an answered follow-up that no accepted action settled reaches the
// continuation, also when the child role starts a new session there.
test.each([
  ["the same child session", "rev-sess"],
  ["a new child session", null],
])("a continuation with %s keeps an answered follow-up", async (_name, sessionId) => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    // The step limit refuses the third dispatch.
    await followUpRun({
      repo,
      role: "reviewer",
      roles,
      maxSteps: 2,
      orchReplies: [DISPATCH_REVIEW, DISPATCH_WORK],
    });
    roles.reviewer.sessionId = sessionId;

    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      orchReplies: [ABORT_REPLY],
    });

    expect(prompts[0]).toContain(PENDING_NOTE("reviewer"));
    expect(prompts[0]).toMatch(REVIEWED_STATE);
    expect(roles.reviewer.followUp).toBeNull();
  });
});

// Usefulness: verifies #2720: an accepted finish, abort, or later dispatch ends the record, also
// when no follow-up result answered it.
test.each([
  ["finish after the follow-up", [DISPATCH_WORK, ORCHESTRATOR_FINISH]],
  ["dispatch after the follow-up", [DISPATCH_WORK, DISPATCH_REVIEW, NOT_AN_ACTION, ABORT_REPLY]],
  ["finish with no follow-up", [ORCHESTRATOR_FINISH]],
  ["abort with no follow-up", [ABORT_REPLY]],
])("an accepted %s drops the record", async (_name, orchReplies) => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    const prompts = await followUpRun({ repo, roles, orchReplies, requireAccept: false });

    expect(roles.worker.followUp).toBeNull();
    for (const prompt of prompts.slice(4)) expect(prompt).not.toContain(PENDING_NOTE("worker"));
  });
});

// Usefulness: verifies #2720: an errored turn is the next result of its role, so the next accepted
// action drops the record.
test("a dispatch after an errored next turn drops the record", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    const prompts = await followUpRun({
      repo,
      roles,
      orchReplies: [DISPATCH_WORK, DISPATCH_WORK, NOT_AN_ACTION, ABORT_REPLY],
      childReplies: ["no record", quotaStop, WORKER_RECORD],
    });

    expect(prompts[4]).not.toContain(PENDING_NOTE("worker"));
  });
});

// Usefulness: verifies #2720: an accepted dispatch of the other role drops the record. A later turn
// of the first role is then new work, in the same child session or a new one.
test.each([
  ["reviewer", "the same", "rev-sess"],
  ["reviewer", "a new", "other-session"],
  ["worker", "the same", "work-sess"],
  ["worker", "a new", "other-session"],
])("a fresh %s turn in %s session after the other role takes no note", async (role, _n, id) => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    const prompts = await followUpRun({
      repo,
      role,
      roles,
      orchReplies: [
        DISPATCH[OTHER_ROLE[role]],
        NOT_AN_ACTION,
        compactedReply(DISPATCH[role]),
        NOT_AN_ACTION,
        ABORT_REPLY,
      ],
      childReplies: ["no record", inSession(id, RECORD[role])],
      otherReplies: [RECORD[OTHER_ROLE[role]]],
    });

    expect(prompts[4]).toContain("Role execution result:");
    for (const prompt of prompts.slice(2)) {
      expect(prompt).not.toContain("`report: null`");
      expect(prompt).not.toContain("verdict as void");
    }
    expect(roles[role].followUp).toBeNull();
  });
});

// Usefulness: verifies #2720: the runtime cannot know what a same-role turn asked for. So the note
// states facts and conditions only, also for another child session.
test.each([
  ["worker", "the same", "work-sess"],
  ["reviewer", "the same", "rev-sess"],
  ["worker", "another", "other-session"],
  ["reviewer", "another", "other-session"],
])("the note on a %s turn in %s session is conditional", async (role, which, id) => {
  await inCleanRepo(async (repo) => {
    const prompts = await followUpRun({
      repo,
      role,
      orchReplies: [compactedReply(DISPATCH[role]), ABORT_REPLY],
      childReplies: ["no record", inSession(id, RECORD[role])],
    });

    expect(prompts[2]).toContain(PENDING_NOTE(role));
    expect(prompts[2]).toContain(CONDITION[role]);
    expect(prompts[2].includes(OTHER_SESSION[role])).toBe(which === "another");
    expect(prompts[2]).not.toContain("does not answer");
  });
});

// Usefulness: verifies #2720: the transcript carries the drop, so a continuation states no note.
test.each(["worker", "reviewer"])("a continuation sees the dropped %s record", async (role) => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    // The step limit refuses the third dispatch, so no accepted ending drops the record.
    await followUpRun({
      repo,
      role,
      roles,
      maxSteps: 2,
      orchReplies: [DISPATCH[OTHER_ROLE[role]], DISPATCH[role]],
      otherReplies: [RECORD[OTHER_ROLE[role]]],
    });

    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      orchReplies: [ABORT_REPLY],
    });

    expect(prompts[0]).not.toContain(PENDING_NOTE(role));
    expect(roles[role].followUp).toBeNull();
  });
});

// Usefulness: verifies #2720: the plan-mode retry is a standalone prompt, so it states a follow-up
// that a continued run holds.
test("a pending report follow-up reaches a plan-mode retry", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    roles.worker.followUp = { task: sha256("Task 2720"), sessionId: null };
    roles.reviewer.followUp = null;
    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      orchReplies: [JSON.stringify({ action: "abort", reason: "plan mode is on" }), ABORT_REPLY],
    });

    expect(prompts[1]).toContain(followUpRule("worker"));
  });
});

// Usefulness: verifies #2720: the short continuation prompt names each child role that starts a new
// session. It claims the same sessions only when both roles keep theirs.
test.each([
  ["keep their sessions", { worker: "w-1", reviewer: "r-1" }, "with the same role sessions."],
  [
    "include a new reviewer session",
    { worker: "w-1", reviewer: null },
    "A new session starts for each of these roles, so make its prompt self-contained: reviewer.",
  ],
])("a continuation whose child roles %s says so", async (_name, sessions, sentence) => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await deliveryRun({ repo, roles, orchReplies: [ORCHESTRATOR_FINISH] });
    roles.worker.sessionId = sessions.worker;
    roles.reviewer.sessionId = sessions.reviewer;

    const { prompts } = await deliveryRun({
      repo,
      roles,
      continued: true,
      earlierDelivered: roles.orchestrator.delivered,
      orchReplies: [ABORT_REPLY],
    });

    expect(prompts[0]).not.toContain(FULL_PROMPT_LEAD);
    expect(prompts[0]).toContain(sentence);
    expect(prompts[0].includes("same role sessions")).toBe(sessions.reviewer !== null);
  });
});

// Usefulness: verifies #2720: a repair to a conversation that holds the last result does not send
// that result again.
test("a repair to a held conversation does not restate the last result", async () => {
  await inCleanRepo(async (repo) => {
    const { prompts } = await deliveryRun({
      repo,
      roles: heldRoles(),
      orchReplies: [DISPATCH_WORK, NOT_AN_ACTION, ABORT_REPLY],
    });

    expect(prompts[1]).toContain("Role execution result:");
    expect(prompts[2]).not.toContain("Role execution result:");
  });
});

// Usefulness: verifies #2720: the loop publishes a delivery record only for a run that saves a
// transcript. Only a transcript carries the record to another run.
test("a run with no transcript publishes no delivery record", async () => {
  await inCleanRepo(async (repo) => {
    const roles = heldRoles();
    await deliveryRun({ repo, roles, orchReplies: [ORCHESTRATOR_FINISH], transcript: null });

    expect(roles.orchestrator.delivered).toBeUndefined();
  });
});
