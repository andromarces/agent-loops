import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory, so each snapshot read runs no Git process.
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

import { runLoop } from "../src/runtime.mjs";
import { removePath } from "./fs-helpers.mjs";
import { CLEAN_REPO_HEAD, cleanRepoGit, createCleanRepoDir } from "./git-helpers.mjs";

const FINISH = JSON.stringify({
  action: "finish",
  summary: { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" },
});

/** Records each call before it sets a session id or runs the reply. */
function recordingOrchestrator(replies) {
  let count = 0;
  return {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push({ sessionId: state.sessionId, prompt });
      state.sessionId ??= `orch-${++count}`;
      const reply = replies.shift();
      return typeof reply === "function" ? reply(state, prompt) : reply;
    },
  };
}

let repo;
beforeAll(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = cleanRepoGit;
});
afterAll(async () => {
  gitDouble.answer = null;
  await removePath(repo);
});

const WORKER_REPORT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "worker prev",
    why: "tests pass",
    blockers: "block one",
    deferred: "defer one",
  }) +
  "\n```";

// Usefulness: verifies an orchestrator context-limit error starts a fresh conversation with a checkpoint.
test("an orchestrator context-limit error restarts the conversation once with a checkpoint", async () => {
  const orchestrator = recordingOrchestrator([
    (state) => {
      state.contextTokens = 7;
      return JSON.stringify({ action: "run_worker", prompt: "work" });
    },
    () => {
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    },
    FINISH,
  ]);
  const worker = {
    async run(state) {
      state.sessionId ??= "worker-sess";
      return WORKER_REPORT;
    },
  };
  const events = [];
  const result = await runLoop({
    task: "Task 1",
    cwd: repo,
    maxSteps: 5,
    copyLocalFiles: false,
    reportFormat: "json",
    roles: {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: { orch: orchestrator, work: worker, rev: { async run() {} } },
    onEvent: (event) => events.push(event),
  });

  expect(result.exitCode).toBe(0);
  expect(orchestrator.recorded).toHaveLength(3);
  expect(orchestrator.recorded[0].sessionId).toBeNull();
  expect(orchestrator.recorded[1].sessionId).toBe("orch-1");
  expect(orchestrator.recorded[2].sessionId).toBeNull();
  const rerunPrompt = orchestrator.recorded[2].prompt;
  expect(rerunPrompt).toContain("The conversation restarted and earlier turns are lost.");
  expect(rerunPrompt).not.toContain('"lastReport"');
  expect(rerunPrompt).toContain("Its step counts and work tree state are below.");
  expect(rerunPrompt).not.toContain("Its last report");
  expect(rerunPrompt.split('"conclusion":"worker prev"')).toHaveLength(2);
  expect(rerunPrompt).toContain('"blockers":"block one"');
  expect(rerunPrompt).toContain('"deferred":"defer one"');
  expect(rerunPrompt).toContain('"stepsUsed":1');
  expect(rerunPrompt).toContain('"maxSteps":5');
  expect(rerunPrompt).toContain(`"workTree":{"head":"${CLEAN_REPO_HEAD}","clean":true}`);

  const invocations = events.filter((event) => event.type === "invocation");
  const orchInvocations = invocations.filter((event) => event.role === "orchestrator");
  expect(orchInvocations).toHaveLength(3);
  expect(orchInvocations.map((event) => event.status)).toEqual(["ok", "error", "ok"]);
  expect(orchInvocations.map((event) => event.stepsUsed)).toEqual([0, 1, 1]);
  expect(orchInvocations[0].promptBytes).toBe(
    Buffer.byteLength(orchestrator.recorded[0].prompt, "utf8"),
  );
  expect(orchInvocations[0].contextTokens).toBe(7);
  expect(orchInvocations[2].promptBytes).toBe(Buffer.byteLength(rerunPrompt, "utf8"));
  const workerInvocation = invocations.find((event) => event.role === "worker");
  expect(workerInvocation.promptBytes).toBeGreaterThan(0);
  expect(workerInvocation.contextTokens).toBeNull();
});

// Usefulness: verifies a second orchestrator context-limit error fails the run without another rerun.
test("a second orchestrator context-limit error fails the run", async () => {
  const limit = () => {
    throw Object.assign(new Error("still over limit"), { errorKind: "context-limit" });
  };
  const orchestrator = recordingOrchestrator([limit, limit, FINISH]);
  const caught = await runLoop({
    task: "Task 2",
    cwd: repo,
    maxSteps: 5,
    copyLocalFiles: false,
    reportFormat: "json",
    roles: {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: {
      orch: orchestrator,
      work: { async run() {} },
      rev: { async run() {} },
    },
  }).catch((err) => err);

  expect(caught.errorKind).toBe("context-limit");
  expect(orchestrator.recorded).toHaveLength(2);
});

// Usefulness: verifies the headless runtime passes the configured bound and last report per role.
test("the headless configured bound starts a fresh worker session with task and checkpoint", async () => {
  const orchestrator = recordingOrchestrator([
    JSON.stringify({ action: "run_worker", prompt: "one" }),
    JSON.stringify({ action: "run_worker", prompt: "two" }),
    FINISH,
  ]);
  const worker = {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push({ sessionId: state.sessionId, prompt });
      state.sessionId ??= `worker-${this.recorded.length}`;
      return WORKER_REPORT;
    },
  };
  const result = await runLoop({
    task: "Task bound",
    cwd: repo,
    maxSteps: 5,
    copyLocalFiles: false,
    reportFormat: "json",
    sessionPromptBytes: 1,
    roles: {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: { orch: orchestrator, work: worker, rev: { async run() {} } },
  });

  expect(result.exitCode).toBe(0);
  expect(worker.recorded).toHaveLength(2);
  expect(worker.recorded[0].sessionId).toBeNull();
  expect(worker.recorded[1].sessionId).toBeNull();
  const prompt = worker.recorded[1].prompt;
  expect(prompt).toContain("Task bound");
  expect(prompt).toContain("Context checkpoint");
  expect(prompt).toContain(
    '"lastReport":{"conclusion":"worker prev","blockers":"block one","deferred":"defer one"}',
  );
  expect(prompt).toContain('"stepsUsed":2');
  expect(prompt).toContain('"maxSteps":5');
  expect(prompt).toContain(`"workTree":{"head":"${CLEAN_REPO_HEAD}","clean":true}`);
});

// Usefulness: verifies a continued run seeds the orchestrator checkpoint from the earlier report.
test("a continued run seeds the orchestrator checkpoint with the earlier child report", async () => {
  const orchestrator = recordingOrchestrator([
    () => {
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    },
    FINISH,
  ]);
  const result = await runLoop({
    task: "Task continued",
    cwd: repo,
    maxSteps: 5,
    copyLocalFiles: false,
    reportFormat: "json",
    continued: true,
    earlierChildReport: {
      conclusion: "prior report",
      why: "ok",
      blockers: "none",
      checks: null,
      notes: null,
      deferred: "later",
    },
    roles: {
      orchestrator: { kind: "orch", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: {
      orch: orchestrator,
      work: { async run() {} },
      rev: { async run() {} },
    },
  });

  expect(result.exitCode).toBe(0);
  const rerun = orchestrator.recorded[1].prompt;
  expect(rerun).toContain(
    '"lastReport":{"conclusion":"prior report","blockers":"none","deferred":"later"}',
  );
});

// Usefulness: verifies an orchestrator replacement sum counts both prompts in the new session.
test("an orchestrator replacement sum counts both replacement-session prompts", async () => {
  let call = 0;
  const orchestrator = {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push(prompt);
      state.sessionId ??= "orch-session";
      call += 1;
      if (call === 1) return JSON.stringify({ action: "run_worker", prompt: "work" });
      if (call === 2) {
        state.conversationReplaced = true;
        return FINISH;
      }
      return FINISH;
    },
  };
  const worker = {
    async run(state) {
      state.sessionId ??= "worker-session";
      return WORKER_REPORT;
    },
  };
  const orchestratorRole = { kind: "orch", sessionId: null };
  const result = await runLoop({
    task: "Task replacement",
    cwd: repo,
    maxSteps: 5,
    copyLocalFiles: false,
    reportFormat: "json",
    roles: {
      orchestrator: orchestratorRole,
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: { orch: orchestrator, work: worker, rev: { async run() {} } },
  });

  expect(result.exitCode).toBe(0);
  expect(orchestrator.recorded).toHaveLength(3);
  const sum =
    Buffer.byteLength(orchestrator.recorded[1], "utf8") +
    Buffer.byteLength(orchestrator.recorded[2], "utf8");
  expect(orchestratorRole.sessionPromptBytes).toBe(sum);
});

// Usefulness: verifies a first-call orchestrator replacement starts its sum in the new session.
test("an orchestrator first-call replacement starts the sum in the new session", async () => {
  const orchestrator = {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push(prompt);
      state.sessionId ??= "orch-session";
      state.conversationReplaced = true;
      return FINISH;
    },
  };
  const orchestratorRole = { kind: "orch", sessionId: null, sessionPromptBytes: 5000 };
  const result = await runLoop({
    task: "Task first replacement",
    cwd: repo,
    maxSteps: 5,
    copyLocalFiles: false,
    reportFormat: "json",
    roles: {
      orchestrator: orchestratorRole,
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: {
      orch: orchestrator,
      work: { async run() {} },
      rev: { async run() {} },
    },
  });

  expect(result.exitCode).toBe(0);
  expect(orchestrator.recorded).toHaveLength(1);
  expect(orchestratorRole.sessionPromptBytes).toBe(
    Buffer.byteLength(orchestrator.recorded[0], "utf8"),
  );
});

// Usefulness: verifies a canceled orchestrator replacement stores only the new session bytes.
test("a canceled orchestrator replacement stores only the new session bytes", async () => {
  const controller = new AbortController();
  const orchestrator = {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push(prompt);
      state.sessionId = "replacement-session";
      state.conversationReplaced = true;
      controller.abort();
      return FINISH;
    },
  };
  const orchestratorRole = {
    kind: "orch",
    sessionId: "old",
    sessionPromptBytes: 5000,
  };
  await expect(
    runLoop({
      task: "Task canceled replacement",
      cwd: repo,
      maxSteps: 5,
      copyLocalFiles: false,
      reportFormat: "json",
      signal: controller.signal,
      roles: {
        orchestrator: orchestratorRole,
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: {
        orch: orchestrator,
        work: { async run() {} },
        rev: { async run() {} },
      },
    }),
  ).rejects.toMatchObject({ isCanceled: true });
  expect(orchestratorRole.sessionId).toBe("replacement-session");
  expect(orchestratorRole.conversationReplaced).toBe(true);
  expect(orchestratorRole.sessionPromptBytes).toBe(
    Buffer.byteLength(orchestrator.recorded[0], "utf8"),
  );
});

// Usefulness: verifies an orchestrator launch failure stores a zero prompt-byte sum.
test("an orchestrator launch failure stores a zero prompt-byte sum", async () => {
  const orchestrator = {
    async run() {
      throw Object.assign(new Error("spawn failed"), { code: "ENOENT" });
    },
  };
  const orchestratorRole = { kind: "orch", sessionId: null };
  await expect(
    runLoop({
      task: "Task launch failure",
      cwd: repo,
      maxSteps: 5,
      copyLocalFiles: false,
      reportFormat: "json",
      roles: {
        orchestrator: orchestratorRole,
        worker: { kind: "work", sessionId: null },
        reviewer: { kind: "rev", sessionId: null },
      },
      agents: {
        orch: orchestrator,
        work: { async run() {} },
        rev: { async run() {} },
      },
    }),
  ).rejects.toThrow("spawn failed");
  expect(orchestratorRole.sessionId).toBeNull();
  expect(orchestratorRole.sessionPromptBytes).toBe(0);
});

const RUN_WORKER = JSON.stringify({ action: "run_worker", prompt: "work" });

// Usefulness: verifies the headless session-id hook, which writes the transcript, sees the counted sum.
test("the headless session id hook sees the bytes of the prompt that is about to run", async () => {
  const roles = {
    orchestrator: { kind: "orch", sessionId: null },
    worker: { kind: "work", sessionId: null },
    reviewer: { kind: "rev", sessionId: null },
  };
  let prompt = null;
  const seen = [];
  await runLoop({
    task: "Task hook",
    cwd: repo,
    maxSteps: 5,
    copyLocalFiles: false,
    reportFormat: "json",
    roles,
    onSessionAssigned: async (name) => seen.push([name, roles[name].sessionPromptBytes]),
    agents: {
      orch: {
        async run(state, text, options) {
          state.sessionId = "orch-session";
          prompt = text;
          await options.onSessionAssigned(state.sessionId);
          return FINISH;
        },
      },
      work: { async run() {} },
      rev: { async run() {} },
    },
  });
  expect(seen).toEqual([["orchestrator", Buffer.byteLength(prompt, "utf8")]]);
});

// Usefulness: verifies the headless path keeps the worker session when the bound's fresh call never runs.
test("a headless worker call that sends nothing after the byte bound keeps its session", async () => {
  const worker = { kind: "nope", sessionId: "kept", sessionPromptBytes: 100 };
  await runLoop({
    task: "Task unsent",
    cwd: repo,
    maxSteps: 5,
    copyLocalFiles: false,
    reportFormat: "json",
    sessionPromptBytes: 1,
    roles: {
      orchestrator: { kind: "orch", sessionId: null },
      worker,
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: {
      orch: recordingOrchestrator([RUN_WORKER, FINISH, FINISH]),
      rev: { async run() {} },
    },
  });
  expect(worker.sessionId).toBe("kept");
  expect(worker.sessionPromptBytes).toBe(100);
});

// Usefulness: verifies #2720: the fresh conversation of a context-limit restart receives the full
// field rule. It gets no pointer to a rule of the lost conversation.
test("a context-limit restart brings the full field rule again", async () => {
  const quotaStop = () => {
    throw Object.assign(new Error("quota"), { quotaExhausted: true });
  };
  const held = /^- Apply the rule sent earlier in this conversation for each of these fields:/m;
  const orchestrator = recordingOrchestrator([
    RUN_WORKER,
    RUN_WORKER,
    () => {
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    },
    RUN_WORKER,
    FINISH,
  ]);
  await runLoop({
    task: "Task 2720",
    cwd: repo,
    maxSteps: 5,
    roles: {
      orchestrator: { kind: "claude", sessionId: null },
      worker: { kind: "work", sessionId: null },
      reviewer: { kind: "rev", sessionId: null },
    },
    agents: {
      claude: orchestrator,
      work: { run: async (state) => ((state.sessionId ??= "work-sess"), quotaStop()) },
    },
  });
  const prompts = orchestrator.recorded.map((call) => call.prompt);

  expect(prompts[2]).toMatch(held);
  expect(prompts[3]).toContain("A quota stop ended this turn");
  expect(prompts[3]).not.toMatch(held);
  expect(prompts[4]).toMatch(held);
});
