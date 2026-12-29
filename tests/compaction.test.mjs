import { afterEach, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory, so each case runs the real snapshot code without starting a git process.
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

import { runChild } from "../src/child-turn.mjs";
import { runLoop } from "../src/runtime.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { cleanRepoGit, createCleanRepoDir } from "./git-helpers.mjs";
import { gateRoles, SUMMARY } from "./run-fixtures.mjs";

const report = (extra = {}) =>
  `\`\`\`agent-loop-report\n${JSON.stringify({ conclusion: "done", why: "ok", blockers: "none", ...extra })}\n\`\`\``;
const WORKER_REPORT = report();
const REVIEWER_REPORT = report({ checks: "none", verdict: "accept" });
const WORKER_FULL = "You are the implementation agent (worker)";
const REVIEWER_FULL = "Review scope, in addition to the task below:";
const DELTA_LINE = "The first-turn rules still hold.";
const TASK = "Task A";

let repo;
afterEach(async () => {
  gitDouble.answer = null;
  if (repo) await removePath(repo);
  repo = null;
});

async function newRepo() {
  repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
  return repo;
}

async function runChildTurn(agent, role, roleName, events = []) {
  return runChild({
    agents: { fake: agent },
    role,
    roleName,
    prompt: "do the work",
    cwd: repo,
    task: TASK,
    onEvent: (event) => events.push(event),
  });
}

// Usefulness: a compacted worker turn sends full rules and init task next, then a delta, with no preamble turn.
test("a compacted worker turn refills the next turn, with no preamble turn", async () => {
  await newRepo();
  const prompts = [];
  const agent = {
    async run(state, prompt) {
      prompts.push(prompt);
      if (prompts.length === 1) state.conversationCompacted = true;
      return WORKER_REPORT;
    },
  };
  const role = { kind: "fake", sessionId: "s1", taskSentTo: "s1" };
  const events = [];
  const first = await runChildTurn(agent, role, "worker", events);
  expect(first.status).toBe("ok");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(DELTA_LINE);
  expect(role.pendingFullRules).toBe(true);
  expect(role.taskSentTo).toBeUndefined();
  expect(role.conversationReplaced).toBeUndefined();
  expect(
    events.filter((event) => event.type === "invocation" && event.role === "worker")[0],
  ).toMatchObject({ conversationCompacted: true });

  const second = await runChildTurn(agent, role, "worker", events);
  expect(second.status).toBe("ok");
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain(WORKER_FULL);
  expect(prompts[1]).toContain("Init task:");
  expect(prompts[1]).toContain(TASK);

  await runChildTurn(agent, role, "worker", events);
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain(DELTA_LINE);
  expect(prompts[2]).not.toContain(WORKER_FULL);
  expect(prompts[2]).not.toContain(TASK);
});

// Usefulness: compaction makes the next reviewer turn carry the full rules and init task, with no task-only turn, and the verdict stands.
test("a compacted reviewer turn refills the next turn and keeps its verdict", async () => {
  await newRepo();
  const prompts = [];
  const agent = {
    async run(state, prompt) {
      prompts.push(prompt);
      if (prompts.length === 1) state.conversationCompacted = true;
      return REVIEWER_REPORT;
    },
  };
  const role = { kind: "fake", sessionId: "s1", taskSentTo: "s1" };
  const first = await runChildTurn(agent, role, "reviewer");
  expect(first.status).toBe("ok");
  expect(first.verdict).toBe("accept");
  expect(prompts).toHaveLength(1);
  expect(role.conversationReplaced).toBeUndefined();
  expect(role.taskSentTo).toBeUndefined();

  const second = await runChildTurn(agent, role, "reviewer");
  expect(second.status).toBe("ok");
  expect(second.verdict).toBe("accept");
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain(REVIEWER_FULL);
  expect(prompts[1]).toContain("Init task:");
  expect(prompts[1]).toContain(TASK);

  await runChildTurn(agent, role, "reviewer");
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain(DELTA_LINE);
  expect(prompts[2]).not.toContain(REVIEWER_FULL);
  expect(prompts[2]).not.toContain(TASK);
});

// Usefulness: a compaction inside a full-rule turn keeps the full rules and task pending, because the summary can drop them.
test("a compaction inside a full-rules turn keeps the next turn full with the task", async () => {
  await newRepo();
  const prompts = [];
  const agent = {
    async run(state, prompt) {
      prompts.push(prompt);
      state.sessionId ??= "s1";
      if (prompts.length === 1) state.conversationCompacted = true;
      return WORKER_REPORT;
    },
  };
  const role = { kind: "fake", sessionId: null };
  expect((await runChildTurn(agent, role, "worker")).status).toBe("ok");
  expect(prompts[0]).toContain(WORKER_FULL);
  expect(prompts[0]).toContain("Init task:");
  expect(role.pendingFullRules).toBe(true);
  expect((await runChildTurn(agent, role, "worker")).status).toBe("ok");
  expect(prompts[1]).toContain(WORKER_FULL);
  expect(prompts[1]).toContain("Init task:");
  expect((await runChildTurn(agent, role, "worker")).status).toBe("ok");
  expect(prompts[2]).toContain(DELTA_LINE);
  expect(prompts[2]).not.toContain(WORKER_FULL);
});

// Usefulness: a compaction in a failed turn still sets the full rules and task for the next turn.
test("a compaction in a failed turn sets the next turn full with the task", async () => {
  await newRepo();
  const prompts = [];
  const agent = {
    async run(state, prompt) {
      prompts.push(prompt);
      if (prompts.length === 1) {
        state.conversationCompacted = true;
        throw new Error("failed after compaction");
      }
      return WORKER_REPORT;
    },
  };
  const role = { kind: "fake", sessionId: "s1", taskSentTo: "s1" };
  const failed = await runChildTurn(agent, role, "worker");
  expect(failed.status).toBe("error");
  expect(role.pendingFullRules).toBe(true);
  expect(role.taskSentTo).toBeUndefined();
  expect(role.conversationReplaced).toBeUndefined();
  expect((await runChildTurn(agent, role, "worker")).status).toBe("ok");
  expect(prompts[1]).toContain(WORKER_FULL);
  expect(prompts[1]).toContain("Init task:");
  expect(prompts[1]).toContain(TASK);
});

const INSTRUCTIONS_MARKER = "You are the orchestrator in an automated multi-agent coding loop.";

const finishAction = JSON.stringify({ action: "finish", summary: SUMMARY });

// Usefulness: a compacted headless orchestrator receives its instructions and task again with a compaction sentence, then no repeat.
test("a compacted orchestrator turn refills the next prompt, with no repeat after it", async () => {
  await newRepo();
  const prompts = [];
  const replier = (state, prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) {
      state.conversationCompacted = true;
      return JSON.stringify({ action: "run_worker", prompt: "work" });
    }
    if (prompts.length === 2) return JSON.stringify({ action: "run_worker", prompt: "work more" });
    return finishAction;
  };
  const orch = scripted([replier, replier, replier]);
  const worker = scripted([WORKER_REPORT, WORKER_REPORT]);
  const result = await runLoop({
    task: TASK,
    cwd: repo,
    maxSteps: 3,
    timeout: 11,
    roles: gateRoles(),
    agents: { orch, work: worker, rev: scripted([]) },
  });
  expect(result.exitCode).toBe(0);
  expect(prompts).toHaveLength(3);
  expect(prompts[1]).toContain(INSTRUCTIONS_MARKER);
  expect(prompts[1]).toContain(TASK);
  expect(prompts[1]).toContain("The conversation was compacted.");
  expect(prompts[1]).not.toContain("earlier turns are lost");
  expect(prompts[2]).not.toContain(INSTRUCTIONS_MARKER);
});

// Usefulness: a compaction during a repair turn makes the next prompt carry the instructions again.
test("a compaction in an orchestrator repair turn carries the instructions on the next repair prompt", async () => {
  await newRepo();
  const prompts = [];
  const orch = {
    async run(state, prompt) {
      prompts.push(prompt);
      if (prompts.length === 1) {
        state.conversationCompacted = true;
        return "not json";
      }
      return finishAction;
    },
  };
  const result = await runLoop({
    task: TASK,
    cwd: repo,
    maxSteps: 1,
    timeout: 11,
    roles: gateRoles(),
    agents: { orch, work: scripted([]), rev: scripted([]) },
  });
  expect(result.exitCode).toBe(0);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain(INSTRUCTIONS_MARKER);
  expect(prompts[1]).toContain("The conversation was compacted.");
  expect(prompts[1]).not.toContain("earlier turns are lost");
});

// Usefulness: a continuation whose first prompt is the instructions adds the compaction sentence with no second copy.
test("an orchestrator continuation with a compaction mark adds no second instructions copy", async () => {
  await newRepo();
  const prompts = [];
  const orch = scripted([
    (state, prompt) => {
      prompts.push(prompt);
      return finishAction;
    },
  ]);
  const roles = gateRoles();
  roles.orchestrator.sessionId = "orch-session";
  roles.orchestrator.compactedInstructionsPending = true;
  const result = await runLoop({
    task: TASK,
    cwd: repo,
    maxSteps: 1,
    timeout: 11,
    roles,
    agents: { orch, work: scripted([]), rev: scripted([]) },
  });
  expect(result.exitCode).toBe(0);
  expect(prompts).toHaveLength(1);
  expect(prompts[0].split(INSTRUCTIONS_MARKER)).toHaveLength(2);
  expect(prompts[0]).toContain("The conversation was compacted.");
  expect(prompts[0]).not.toContain("earlier turns are lost");
  expect(roles.orchestrator.compactedInstructionsPending).toBeUndefined();
});

// Usefulness: when both orchestrator marks exist, the replacement text wins and clears both after delivery.
test("a replaced orchestrator conversation wins over a compaction mark", async () => {
  await newRepo();
  const prompts = [];
  const orch = scripted([
    (state, prompt) => {
      prompts.push(prompt);
      return finishAction;
    },
  ]);
  const roles = gateRoles();
  roles.orchestrator.sessionId = "orch-session";
  roles.orchestrator.conversationReplaced = true;
  roles.orchestrator.compactedInstructionsPending = true;
  const result = await runLoop({
    task: TASK,
    cwd: repo,
    maxSteps: 1,
    timeout: 11,
    roles,
    agents: { orch, work: scripted([]), rev: scripted([]) },
  });
  expect(result.exitCode).toBe(0);
  expect(prompts[0]).toContain(INSTRUCTIONS_MARKER);
  expect(prompts[0]).not.toContain("The conversation was compacted.");
  expect(roles.orchestrator.conversationReplaced).toBeUndefined();
  expect(roles.orchestrator.compactedInstructionsPending).toBeUndefined();
});
// Usefulness: the session prompt-byte bound measures the full prompt that a pending-rules turn sends, not the delta.
test.each(["worker", "reviewer"])(
  "the session prompt-byte bound measures the full %s prompt after a compaction",
  async (roleName) => {
    await newRepo();
    const report = roleName === "worker" ? WORKER_REPORT : REVIEWER_REPORT;
    const deltas = [];
    const measure = {
      async run(state, prompt) {
        deltas.push(prompt);
        state.sessionId ??= "s1";
        return report;
      },
    };
    const measured = await runChild({
      agents: { fake: measure },
      role: { kind: "fake", sessionId: "s1" },
      roleName,
      prompt: "do the work",
      cwd: repo,
      task: TASK,
    });
    expect(measured.status).toBe("ok");
    const limit = Buffer.byteLength(deltas[0], "utf8") + 200;
    const seen = [];
    const agent = {
      async run(state, prompt) {
        seen.push({ sessionId: state.sessionId, prompt });
        state.sessionId ??= "fresh";
        return report;
      },
    };
    const role = { kind: "fake", sessionId: "s1", pendingFullRules: true };
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName,
      prompt: "do the work",
      cwd: repo,
      task: TASK,
      sessionPromptBytes: limit,
    });
    expect(result.status).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0].sessionId).toBeNull();
    expect(seen[0].prompt).toContain(roleName === "worker" ? WORKER_FULL : REVIEWER_FULL);
    expect(seen[0].prompt).toContain("Init task:");
    expect(Buffer.byteLength(seen[0].prompt, "utf8")).toBeGreaterThan(limit);
  },
);

// Usefulness: a canceled full refresh turn after a compaction keeps the session and sets no replacement mark.
test.each(["worker", "reviewer"])(
  "a canceled full %s turn after a compaction sets no replacement mark",
  async (roleName) => {
    await newRepo();
    const controller = new AbortController();
    const role = { kind: "fake", sessionId: "s1", pendingFullRules: true };
    const agent = {
      async run() {
        controller.abort();
        throw Object.assign(new Error("canceled"), { isCanceled: true });
      },
    };
    const caught = await runChild({
      agents: { fake: agent },
      role,
      roleName,
      prompt: "do the work",
      cwd: repo,
      task: TASK,
      signal: controller.signal,
    }).catch((err) => err);
    expect(caught.isCanceled).toBe(true);
    expect(role.sessionId).toBe("s1");
    expect(role.pendingFullRules).toBe(true);
    expect(role.conversationReplaced).toBeUndefined();
    expect(role.taskSentTo).toBe("s1");
  },
);

// Usefulness: a dropped session after a compacting invocation discards that invocation's settlement.
test("a compaction mark is not reapplied after a context-limit rerun drops the session", async () => {
  await newRepo();
  const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
  const agent = {
    async run(state) {
      state.conversationCompacted = true;
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    },
  };
  const report = {
    get conclusion() {
      throw Object.assign(new Error("canceled"), { isCanceled: true });
    },
  };
  const caught = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    task: TASK,
    lastReport: report,
  }).catch((err) => err);
  expect(caught.isCanceled).toBe(true);
  expect(role.sessionId).toBeNull();
  expect(role.pendingFullRules).toBeUndefined();
  expect(role.taskSentTo).toBeUndefined();
  expect(role.conversationReplaced).toBeUndefined();
});

// Usefulness: a missing-session rerun discards the compacting invocation's failed settlement.
test("a compaction mark is not reapplied after a missing-session rerun drops the session", async () => {
  await newRepo();
  const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
  const seen = [];
  const agent = {
    async run(state) {
      seen.push(state.sessionId);
      if (seen.length === 1) {
        state.conversationCompacted = true;
        throw Object.assign(new Error("missing"), { sessionMissing: true });
      }
      throw Object.assign(new Error("canceled"), { isCanceled: true });
    },
  };
  const caught = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    task: TASK,
  }).catch((err) => err);
  expect(caught.isCanceled).toBe(true);
  expect(seen).toEqual(["old", null]);
  expect(role.pendingFullRules).toBeUndefined();
  expect(role.taskSentTo).toBeUndefined();
});

// Usefulness: the byte-bound restore brings back the earlier pending compaction mark with the session.
test("a failed byte-bound restart restores the earlier compaction mark with its session", async () => {
  await newRepo();
  const role = { kind: "fake", sessionId: "old", pendingFullRules: true };
  const report = {
    get conclusion() {
      throw Object.assign(new Error("canceled"), { isCanceled: true });
    },
  };
  const agent = {
    async run() {
      throw new Error("must not run");
    },
  };
  const caught = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    task: TASK,
    sessionPromptBytes: 1,
    lastReport: report,
  }).catch((err) => err);
  expect(caught.isCanceled).toBe(true);
  expect(role.sessionId).toBe("old");
  expect(role.pendingFullRules).toBe(true);
  expect(role.taskSentTo).toBeUndefined();
});
const freshFailures = ["cancel", "plain failure", "timeout"];
const dropPaths = ["byte-bound", "missing-session", "context-limit"];
const freshCases = ["worker", "reviewer"].flatMap((roleName) =>
  dropPaths.flatMap((dropPath) => freshFailures.map((failure) => [roleName, dropPath, failure])),
);

// Usefulness: a compacting fresh session after a drop never takes a replacement mark, and the next turn is full with the task.
test.each(freshCases)(
  "a fresh %s %s turn that compacts and ends in %s keeps no replacement mark",
  async (roleName, dropPath, failure) => {
    await newRepo();
    const role = {
      kind: "fake",
      sessionId: "old",
      taskSentTo: "old",
      conversationReplaced: true,
    };
    const calls = [];
    const agent = {
      async run(state, prompt) {
        calls.push({ sessionId: state.sessionId, prompt });
        if (dropPath === "missing-session" && calls.length === 1) {
          throw Object.assign(new Error("missing"), { sessionMissing: true });
        }
        if (dropPath === "context-limit" && calls.length === 1) {
          throw Object.assign(new Error("limit"), { errorKind: "context-limit" });
        }
        state.sessionId = "fresh";
        state.conversationCompacted = true;
        if (failure === "cancel") {
          throw Object.assign(new Error("canceled"), { isCanceled: true });
        }
        if (failure === "timeout") {
          throw Object.assign(new Error("timed out"), { timedOut: true });
        }
        throw new Error("plain failure");
      },
    };
    const options = {
      agents: { fake: agent },
      role,
      roleName,
      prompt: "do the work",
      cwd: repo,
      task: TASK,
    };
    if (dropPath === "byte-bound") options.sessionPromptBytes = 1;
    const outcome = await runChild(options).then(
      (result) => ({ thrown: false, result }),
      (error) => ({ thrown: true, error }),
    );
    if (failure === "cancel") {
      expect(outcome.thrown).toBe(true);
      expect(outcome.error.isCanceled).toBe(true);
    } else {
      expect(outcome.thrown).toBe(false);
      expect(outcome.result.status).toBe("error");
    }
    expect(calls.at(-1).sessionId).toBeNull();
    expect(role.sessionId).toBe("fresh");
    expect(role.pendingFullRules).toBe(true);
    expect(role.taskSentTo).toBeUndefined();
    expect(role.conversationReplaced).toBeUndefined();

    const nextPrompts = [];
    const nextAgent = {
      async run(state, prompt) {
        nextPrompts.push(prompt);
        return roleName === "worker" ? WORKER_REPORT : REVIEWER_REPORT;
      },
    };
    const next = await runChild({
      agents: { fake: nextAgent },
      role,
      roleName,
      prompt: "next work",
      cwd: repo,
      task: TASK,
    });
    expect(next.status).toBe("ok");
    expect(nextPrompts).toHaveLength(1);
    expect(nextPrompts[0]).toContain(roleName === "worker" ? WORKER_FULL : REVIEWER_FULL);
    expect(nextPrompts[0]).toContain("Init task:");
    expect(nextPrompts[0]).toContain(TASK);
    expect(nextPrompts[0]).not.toContain("No task this turn");
    expect(nextPrompts[0]).not.toContain("No review this turn");
  },
);

// Usefulness: a replacement seen by the compacting call remains replacement evidence.
test("a replacement seen by a compacting call stays evidence", async () => {
  await newRepo();
  const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
  const agent = {
    async run(state) {
      state.sessionId = "fresh";
      state.conversationCompacted = true;
      state.conversationReplaced = true;
      throw Object.assign(new Error("canceled"), { isCanceled: true });
    },
  };
  const caught = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    task: TASK,
  }).catch((err) => err);
  expect(caught.isCanceled).toBe(true);
  expect(role.sessionId).toBe("fresh");
  expect(role.pendingFullRules).toBe(true);
  expect(role.taskSentTo).toBeUndefined();
  expect(role.conversationReplaced).toBe(true);
});

const DISPATCH_WORK = JSON.stringify({ action: "run_worker", prompt: "work" });
const HELD_LINE = /^- Apply the rule sent earlier in this conversation for each of these fields:/m;
const NULL_REPORT_RULE = "gets one run_worker turn of the same role";

// Runs one headless loop whose orchestrator CLI has a compaction signal. `compactedTurn` is the
// orchestrator turn that compacts.
async function orchestratorRun({ replies, compactedTurn, workerReplies }) {
  await newRepo();
  const orch = scripted(
    replies.map((reply, index) =>
      index + 1 === compactedTurn
        ? (state) => {
            state.conversationCompacted = true;
            return reply;
          }
        : reply,
    ),
  );
  await runLoop({
    task: TASK,
    cwd: repo,
    maxSteps: 5,
    roles: { ...gateRoles(), orchestrator: { kind: "claude", sessionId: null } },
    agents: { claude: orch, work: scripted(workerReplies), rev: scripted([]) },
  });
  return orch.recorded.map((call) => call.prompt);
}

// Usefulness: verifies #2720: a compaction drops the delivered rules, the rule of the compacted
// turn included. The rerendered prompt states it again in full.
test("a compacted orchestrator conversation receives the full rule again", async () => {
  const quotaStop = () => {
    throw Object.assign(new Error("quota"), { quotaExhausted: true });
  };
  const prompts = await orchestratorRun({
    replies: [DISPATCH_WORK, DISPATCH_WORK, DISPATCH_WORK, finishAction],
    compactedTurn: 2,
    workerReplies: [quotaStop, quotaStop, quotaStop],
  });

  expect(prompts[2]).toContain("The conversation was compacted.");
  expect(prompts[2]).toContain("A quota stop ended this turn");
  expect(prompts[2]).not.toMatch(HELD_LINE);
  expect(prompts[3]).toMatch(HELD_LINE);
});

// Usefulness: verifies #2720: the report follow-up rule arrives with the null report. It reaches the
// follow-up result after a compaction, and no later result.
test("the report follow-up rule covers the follow-up result after a compaction", async () => {
  const prompts = await orchestratorRun({
    replies: [DISPATCH_WORK, DISPATCH_WORK, DISPATCH_WORK, finishAction],
    compactedTurn: 2,
    workerReplies: ["no record", WORKER_REPORT, WORKER_REPORT],
  });

  expect(prompts[0]).not.toContain(NULL_REPORT_RULE);
  expect(prompts[1]).toContain(NULL_REPORT_RULE);
  expect(prompts[2]).toContain(NULL_REPORT_RULE);
  expect(prompts[3]).not.toContain(NULL_REPORT_RULE);
  expect(prompts[3]).not.toMatch(HELD_LINE);
});
