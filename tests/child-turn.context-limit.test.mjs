import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

// The turn directory removal is answered in this process, so no removal child starts per turn.
vi.mock("../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const { turnTmpdirRemovalDouble } = await import("./turn-tmpdir-removal-helpers.mjs");
  return { ...actual, execBounded: turnTmpdirRemovalDouble(actual.execBounded) };
});

import { defaultAgents } from "../src/agents/index.mjs";
import { runChild } from "../src/child-turn.mjs";
import { removePath } from "./fs-helpers.mjs";
import { CLEAN_REPO_HEAD, cleanRepoGit, createCleanRepoDir } from "./git-helpers.mjs";

const REPORT =
  "```agent-loop-report\n" +
  JSON.stringify({ conclusion: "worker one", why: "ok", blockers: "none", deferred: "later" }) +
  "\n```";

/** Records each call before it sets a session id or replays the reply. */
function recordingAgent(replies) {
  let count = 0;
  return {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push({ sessionId: state.sessionId, prompt });
      state.sessionId ??= `sess-${++count}`;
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

// Usefulness: verifies every invocation event and turn log line carries promptBytes and contextTokens.
test("invocation events and the turn log line carry promptBytes and contextTokens", async () => {
  const agent = recordingAgent([
    (state) => {
      state.usage = { totalCostUsd: 0.1 };
      state.contextTokens = 42;
      return REPORT;
    },
  ]);
  const events = [];
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await runChild({
      agents: { fake: agent },
      role: { kind: "fake", sessionId: null },
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      onEvent: (event) => events.push(event),
    });
    expect(result.status).toBe("ok");
    const bytes = Buffer.byteLength(agent.recorded[0].prompt, "utf8");
    const invocation = events.find((event) => event.type === "invocation");
    expect(invocation.promptBytes).toBe(bytes);
    expect(invocation.contextTokens).toBe(42);
    expect(invocation.usage).toEqual({ totalCostUsd: 0.1 });
    const lines = log.mock.calls.map((call) => call.join(" "));
    expect(lines.some((line) => line.includes(`promptBytes=${bytes}`))).toBe(true);
    expect(lines.some((line) => line.includes("contextTokens=42"))).toBe(true);
  } finally {
    log.mockRestore();
  }
});

// Usefulness: verifies an adapter with no context count records null on the invocation event.
test("an invocation event records contextTokens null when the adapter names none", async () => {
  const agent = recordingAgent([REPORT]);
  const events = [];
  await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    onEvent: (event) => events.push(event),
  });
  expect(events.find((event) => event.type === "invocation").contextTokens).toBeNull();
});

const LIMIT_ONE = 1;
const previousReport = { conclusion: "done", blockers: "none", deferred: "later" };

// Usefulness: verifies the configured bound starts a fresh session with the task and checkpoint.
test("a prompt over the configured bound starts a fresh session with a checkpoint", async () => {
  const agent = recordingAgent([REPORT, REPORT]);
  const role = { kind: "fake", sessionId: null, taskSentTo: null, sessionPromptBytes: 0 };
  const first = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "first",
    task: "Do the task.",
    cwd: repo,
    maxSteps: 10,
    lastReport: previousReport,
    sessionPromptBytes: LIMIT_ONE,
    timeout: 17,
  });
  expect(first.status).toBe("ok");
  expect(role.sessionId).toBe("sess-1");
  const firstBytes = Buffer.byteLength(agent.recorded[0].prompt, "utf8");
  expect(role.sessionPromptBytes).toBe(firstBytes);

  const second = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "second",
    task: "Do the task.",
    cwd: repo,
    maxSteps: 10,
    lastReport: previousReport,
    sessionPromptBytes: LIMIT_ONE,
    timeout: 17,
  });
  expect(second.status).toBe("ok");
  expect(agent.recorded).toHaveLength(2);
  expect(agent.recorded[1].sessionId).toBeNull();
  expect(role.sessionId).toBe("sess-2");
  const prompt = agent.recorded[1].prompt;
  const secondBytes = Buffer.byteLength(prompt, "utf8");
  expect(role.sessionPromptBytes).toBe(secondBytes);
  expect(prompt).toContain("Do the task.");
  expect(prompt).toContain("This turn has a time limit of 17 seconds.");
  expect(prompt).toContain("The configured session prompt-byte bound started this fresh session.");
  expect(prompt).not.toContain("The previous session reached its context limit.");
  expect(prompt).toContain(
    '"lastReport":{"conclusion":"done","blockers":"none","deferred":"later"}',
  );
  expect(prompt).toContain('"stepsUsed":0');
  expect(prompt).toContain('"maxSteps":10');
  expect(prompt).toContain(`"workTree":{"head":"${CLEAN_REPO_HEAD}","clean":true}`);
});

// Usefulness: verifies the configured bound keeps a session below the bound and sums prompts.
test("a prompt within the configured bound keeps the session and sums its bytes", async () => {
  const agent = recordingAgent([REPORT, REPORT]);
  const role = { kind: "fake", sessionId: "kept", taskSentTo: "kept", sessionPromptBytes: 0 };
  await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "first",
    cwd: repo,
    sessionPromptBytes: 1000000,
  });
  const firstBytes = Buffer.byteLength(agent.recorded[0].prompt, "utf8");
  await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "second",
    cwd: repo,
    sessionPromptBytes: 1000000,
  });
  expect(agent.recorded[1].sessionId).toBe("kept");
  const secondBytes = Buffer.byteLength(agent.recorded[1].prompt, "utf8");
  expect(role.sessionPromptBytes).toBe(firstBytes + secondBytes);
  expect(agent.recorded[1].prompt).not.toContain("Context checkpoint");
});

// Usefulness: verifies a context-limit error reruns once in a fresh session with task and checkpoint.
test("a context-limit error reruns once in a fresh session with task and checkpoint", async () => {
  const agent = recordingAgent([
    () => {
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    },
    REPORT,
  ]);
  const role = {
    kind: "fake",
    sessionId: "old",
    sessionUnconfirmed: true,
    taskSentTo: "old",
    sessionPromptBytes: 50,
  };
  const events = [];
  const result = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "retry me",
    task: "Do the task.",
    cwd: repo,
    stepsUsed: 4,
    maxSteps: 9,
    lastReport: previousReport,
    timeout: 19,
    onEvent: (event) => events.push(event),
  });
  expect(result.status).toBe("ok");
  expect(result.report.conclusion).toBe("worker one");
  expect(agent.recorded).toHaveLength(2);
  expect(agent.recorded[0].sessionId).toBe("old");
  expect(agent.recorded[1].sessionId).toBeNull();
  const rerunPrompt = agent.recorded[1].prompt;
  expect(rerunPrompt).toContain("Do the task.");
  expect(rerunPrompt).toContain("This turn has a time limit of 19 seconds.");
  expect(rerunPrompt).toContain("The previous session reached its context limit.");
  expect(rerunPrompt).not.toContain(
    "The configured session prompt-byte bound started this fresh session.",
  );
  expect(rerunPrompt).toContain(
    '"lastReport":{"conclusion":"done","blockers":"none","deferred":"later"}',
  );
  expect(rerunPrompt).toContain('"stepsUsed":4');
  expect(rerunPrompt).toContain('"maxSteps":9');
  expect(rerunPrompt).toContain(`"workTree":{"head":"${CLEAN_REPO_HEAD}","clean":true}`);
  expect(role.sessionId).toBe("sess-1");
  expect(role.sessionPromptBytes).toBe(Buffer.byteLength(rerunPrompt, "utf8"));
  const invocations = events.filter((event) => event.type === "invocation");
  expect(invocations).toHaveLength(2);
  expect(invocations.map((event) => event.stepsUsed)).toEqual([4, 4]);
});

// Usefulness: verifies a second context-limit error on the rerun fails the turn without a loop.
test("a second context-limit error fails the turn without another rerun", async () => {
  const limit = () => {
    throw Object.assign(new Error("still over limit"), { errorKind: "context-limit" });
  };
  const agent = recordingAgent([limit, limit, limit]);
  const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
  const result = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "retry me",
    task: "Do the task.",
    cwd: repo,
    stepsUsed: 4,
    maxSteps: 9,
  });
  expect(result.status).toBe("error");
  expect(result.errorKind).toBe("context-limit");
  expect(agent.recorded).toHaveLength(2);
});

// Usefulness: verifies a reviewer context-limit error reruns in a fresh session with task and checkpoint.
test("a reviewer context-limit error reruns once in a fresh session with task and checkpoint", async () => {
  const agent = recordingAgent([
    () => {
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    },
    "```agent-loop-report\n" +
      JSON.stringify({
        conclusion: "reviewer ok",
        why: "ok",
        blockers: "none",
        checks: "none",
        verdict: "accept",
      }) +
      "\n```",
  ]);
  const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
  const result = await runChild({
    agents: { fake: agent },
    role,
    roleName: "reviewer",
    prompt: "review",
    task: "Review the change.",
    cwd: repo,
    stepsUsed: 5,
    maxSteps: 9,
    lastReport: previousReport,
  });
  expect(result.status).toBe("ok");
  expect(result.report.conclusion).toBe("reviewer ok");
  expect(agent.recorded).toHaveLength(2);
  expect(agent.recorded[1].sessionId).toBeNull();
  const prompt = agent.recorded[1].prompt;
  expect(prompt).toContain("Review the change.");
  expect(prompt).toContain("Context checkpoint, supplied by the runtime:");
  expect(prompt).toContain(
    '"lastReport":{"conclusion":"done","blockers":"none","deferred":"later"}',
  );
  expect(prompt).toContain('"stepsUsed":5');
  expect(prompt).toContain('"maxSteps":9');
});

// Usefulness: verifies a reviewer change before a context-limit rerun halts the turn.
test("a reviewer change before a context-limit rerun halts the turn with no rerun", async () => {
  const file = join(repo, "tracked.txt");
  await writeFile(file, "old\n");
  let mutated = false;
  gitDouble.answer = (command, args, options) => {
    if (
      JSON.stringify(args) === '["status","--porcelain=v1","-z","--untracked-files=all"]' &&
      mutated
    ) {
      return { exitCode: 0, stdout: " M tracked.txt\0", stderr: "" };
    }
    return cleanRepoGit(command, args, options);
  };
  try {
    const agent = recordingAgent([
      async () => {
        mutated = true;
        await writeFile(file, "new\n");
        throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
      },
      "```agent-loop-report\n" +
        JSON.stringify({
          conclusion: "reviewer ok",
          why: "ok",
          blockers: "none",
          checks: "none",
          verdict: "accept",
        }) +
        "\n```",
    ]);
    const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
    const caught = await runChild({
      agents: { fake: agent },
      role,
      roleName: "reviewer",
      prompt: "review",
      task: "Review the change.",
      cwd: repo,
    }).catch((err) => err);
    expect(caught.name).toBe("MutationError");
    expect(caught.message).toContain("tracked.txt");
    expect(agent.recorded).toHaveLength(1);
  } finally {
    gitDouble.answer = cleanRepoGit;
    await rm(file, { force: true });
  }
});

// Usefulness: verifies a missing-session rerun plus a context-limit error costs two invocations.
test("a missing-session rerun followed by a context-limit error fails the turn", async () => {
  const missing = () => {
    throw Object.assign(new Error("missing session"), { sessionMissing: true });
  };
  const limit = () => {
    throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
  };
  const agent = recordingAgent([missing, limit, REPORT]);
  const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
  const result = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    task: "Do the task.",
    cwd: repo,
  });
  expect(result.status).toBe("error");
  expect(result.errorKind).toBe("context-limit");
  expect(agent.recorded).toHaveLength(2);
});

// Usefulness: verifies a canceled context-limit rerun keeps its replaced-conversation mark.
test("a canceled context-limit rerun keeps the replaced-conversation mark", async () => {
  const limit = () => {
    throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
  };
  const canceled = (state) => {
    state.sessionId = "new-sess";
    throw Object.assign(new Error("canceled"), { isCanceled: true });
  };
  const agent = recordingAgent([limit, canceled]);
  const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
  const caught = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    task: "Do the task.",
    cwd: repo,
  }).catch((err) => err);
  expect(caught.isCanceled).toBe(true);
  expect(role.sessionId).toBe("new-sess");
  expect(role.conversationReplaced).toBe(true);
});

// Usefulness: verifies a canceled child replacement keeps only the new session bytes.
test("a canceled child replacement stores only the new session bytes", async () => {
  const agent = recordingAgent([
    (state) => {
      state.sessionId = "new-sess";
      state.conversationReplaced = true;
      throw Object.assign(new Error("canceled"), { isCanceled: true });
    },
  ]);
  const role = {
    kind: "fake",
    sessionId: "old",
    taskSentTo: "old",
    sessionPromptBytes: 5000,
  };
  await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    task: "Do the task.",
    cwd: repo,
  }).catch(() => {});
  expect(role.sessionId).toBe("new-sess");
  expect(role.conversationReplaced).toBe(true);
  expect(role.sessionPromptBytes).toBe(Buffer.byteLength(agent.recorded[0].prompt, "utf8"));
});

// Usefulness: verifies the checkpoint redacts a secret-named environment value from the report.
test("the checkpoint redacts a secret-named environment value from the last report", async () => {
  const secret = "/Users/private/agent-loop-secret-file";
  vi.stubEnv("AGENT_LOOP_TEST_TOKEN", secret);
  try {
    const agent = recordingAgent([
      () => {
        throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
      },
      REPORT,
    ]);
    const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
    const report = {
      conclusion: `read ${secret} and continued`,
      blockers: "none",
      deferred: "later",
    };
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName: "worker",
      prompt: "go",
      task: "Do the task.",
      cwd: repo,
      lastReport: report,
    });
    expect(result.status).toBe("ok");
    const prompt = agent.recorded[1].prompt;
    expect(prompt).not.toContain(secret);
    expect(prompt).toContain("[redacted:AGENT_LOOP_TEST_TOKEN]");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies a replaced conversation drops the old session prompt-byte sum.
test("a replaced conversation drops the old session prompt-byte sum", async () => {
  const agent = recordingAgent([
    (state) => {
      state.sessionId = "new-sess";
      state.conversationReplaced = true;
      return REPORT;
    },
    "OK",
  ]);
  const role = {
    kind: "fake",
    sessionId: "old",
    taskSentTo: "old",
    sessionPromptBytes: 10000,
  };
  const result = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    task: "Do the task.",
    cwd: repo,
  });
  expect(result.status).toBe("ok");
  expect(agent.recorded).toHaveLength(2);
  const mainBytes = Buffer.byteLength(agent.recorded[0].prompt, "utf8");
  const preambleBytes = Buffer.byteLength(agent.recorded[1].prompt, "utf8");
  expect(role.sessionPromptBytes).toBe(mainBytes + preambleBytes);
});

// Usefulness: verifies the replacement sum pushes the next dispatch above a bound.
test("a dispatch above the replacement sum starts a fresh session with a checkpoint", async () => {
  const agent = recordingAgent([
    (state) => {
      state.sessionId = "new-sess";
      state.conversationReplaced = true;
      return REPORT;
    },
    "OK",
    REPORT,
  ]);
  const role = { kind: "fake", sessionId: null, taskSentTo: null, sessionPromptBytes: 0 };
  const first = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    task: "Do the task.",
    cwd: repo,
    maxSteps: 10,
    lastReport: previousReport,
  });
  expect(first.status).toBe("ok");
  const bound = role.sessionPromptBytes;
  const second = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "next",
    task: "Do the task.",
    cwd: repo,
    maxSteps: 10,
    lastReport: previousReport,
    sessionPromptBytes: bound,
  });
  expect(second.status).toBe("ok");
  expect(agent.recorded).toHaveLength(3);
  expect(agent.recorded[2].sessionId).toBeNull();
  expect(agent.recorded[2].prompt).toContain(
    "The configured session prompt-byte bound started this fresh session.",
  );
});

// Usefulness: verifies a failed turn with no stored session id stores a zero byte sum.
test("a failed turn with no session id stores a zero prompt-byte sum", async () => {
  let call = 0;
  const agent = {
    recorded: [],
    async run(state, prompt) {
      this.recorded.push({ sessionId: state.sessionId, prompt });
      call += 1;
      if (call === 1) {
        throw Object.assign(new Error("spawn failed"), { code: "ENOENT" });
      }
      state.sessionId ??= "sess-1";
      return REPORT;
    },
  };
  const role = { kind: "fake", sessionId: null };
  const first = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "first",
    task: "Do the task.",
    cwd: repo,
  });
  expect(first.status).toBe("error");
  expect(role.sessionId).toBeNull();
  expect(role.sessionPromptBytes).toBe(0);

  const second = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "second",
    task: "Do the task.",
    cwd: repo,
  });
  expect(second.status).toBe("ok");
  expect(role.sessionPromptBytes).toBe(Buffer.byteLength(agent.recorded[1].prompt, "utf8"));
});

// Usefulness: verifies an ordinary private absolute path is not treated as a secret.
test("the checkpoint keeps an ordinary private absolute path unchanged", async () => {
  const path = "/Users/private/agent-loop/ordinary-notes.txt";
  const agent = recordingAgent([
    () => {
      throw Object.assign(new Error("context limit"), { errorKind: "context-limit" });
    },
    REPORT,
  ]);
  const role = { kind: "fake", sessionId: "old", taskSentTo: "old" };
  const report = { conclusion: `read ${path} and continued`, blockers: "none", deferred: "later" };
  const result = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    task: "Do the task.",
    cwd: repo,
    lastReport: report,
  });
  expect(result.status).toBe("ok");
  expect(agent.recorded[1].prompt).toContain(path);
});

const bytesOf = (...prompts) => prompts.reduce((sum, p) => sum + Buffer.byteLength(p, "utf8"), 0);

const failRecordWrite = async () => {
  throw new Error("state write failed");
};

const neverRuns = {
  async run() {
    throw new Error("the adapter must not run");
  },
};

// Calls whose outcome shows that no model process started, so the runtime counts no prompt.
const UNSENT = [
  ["an unsupported agent kind", { kind: "nope" }, {}],
  [
    "a failed turn-directory record write",
    { kind: "fake" },
    { agents: { fake: { ...neverRuns, privateTmpdir: true } }, onTurnTmpdir: failRecordWrite },
  ],
  [
    "a failed turn-directory record write of the Codex adapter",
    { kind: "codex" },
    { agents: { codex: defaultAgents.codex }, onTurnTmpdir: failRecordWrite },
  ],
  [
    "a failure before the prompt start of an adapter that reads first",
    { kind: "fake" },
    { agents: { fake: { ...neverRuns, readsBeforePrompt: () => true } } },
  ],
  [
    "a model process that never started",
    { kind: "fake" },
    {
      agents: {
        fake: {
          run: () => Promise.reject(Object.assign(new Error("spawn"), { name: "ExecError" })),
        },
      },
    },
  ],
];

const runUnsent = (role, options) =>
  runChild({ agents: {}, role, roleName: "worker", prompt: "go", cwd: repo, ...options });

const keptRole = (kind) => ({
  kind,
  sessionId: "kept",
  taskSentTo: "kept",
  sessionPromptBytes: 100,
});

// Usefulness: verifies a call that shows no started model process adds no bytes to the resumed sum.
test.each(UNSENT)("%s counts no prompt bytes", async (_name, { kind }, options) => {
  const role = keptRole(kind);
  const result = await runUnsent(role, options);
  expect(result.status).toBe("error");
  expect(role.sessionPromptBytes).toBe(100);
});

// Usefulness: verifies #2818: an adapter that reads first counts nothing and marks no task when the
// record write at its prompt start fails, also when a cancel lands during the settlement.
test.each([
  ["no cancel", false],
  ["a cancel during the settlement", true],
])("a failed record write at the prompt start with %s counts nothing", async (_name, cancel) => {
  const readsFirst = {
    privateTmpdir: true,
    readsBeforePrompt: () => true,
    async run(_state, _prompt, options) {
      await options.onPromptStart();
      throw new Error("the model process must not start");
    },
  };
  const controller = new AbortController();
  let failed = false;
  const onTurnTmpdir = vi
    .fn()
    .mockResolvedValueOnce()
    .mockImplementation(async () => {
      failed = true;
      throw new Error("state write failed");
    });
  gitDouble.answer = (command, args, options) => {
    if (failed && cancel) controller.abort();
    return cleanRepoGit(command, args, options);
  };
  const role = { ...keptRole("fake"), taskSentTo: "earlier", pendingFullRules: true };

  const outcome = await runUnsent(role, {
    agents: { fake: readsFirst },
    onTurnTmpdir,
    task: "Fix the flaky test.",
    signal: controller.signal,
  }).then(
    (result) => result.error,
    (err) => err.message,
  );
  gitDouble.answer = cleanRepoGit;

  expect(outcome).toContain(cancel ? "canceled" : "state write failed");
  expect(role.sessionPromptBytes).toBe(100);
  expect(role.taskSentTo).toBe("earlier");
});

// Usefulness: verifies an unsent call of the bound's fresh session restores the earlier session and sum.
test.each(UNSENT)(
  "%s after the byte bound restores the earlier session",
  async (_name, { kind }, options) => {
    const role = keptRole(kind);
    const result = await runUnsent(role, { ...options, sessionPromptBytes: LIMIT_ONE });
    expect(result.status).toBe("error");
    expect(role).toEqual({ ...keptRole(kind), pendingFullRules: false });
  },
);

// Usefulness: verifies a failed checkpoint read after the bound restores the session, and keeps absent fields absent.
test("a failed checkpoint read after the byte bound restores the earlier session", async () => {
  const role = { kind: "fake", sessionId: "kept", conversationReplaced: true };
  await runUnsent(role, {
    agents: { fake: neverRuns },
    sessionPromptBytes: LIMIT_ONE,
    lastReport: {
      get conclusion() {
        throw new Error("checkpoint read failed");
      },
    },
  });
  expect(role).toStrictEqual({
    kind: "fake",
    sessionId: "kept",
    conversationReplaced: true,
    pendingFullRules: true,
  });
});

const landIn = (sessionId, end) => (state) => {
  state.sessionId = sessionId;
  state.conversationReplaced = true;
  if (end) throw Object.assign(new Error(end), { isCanceled: end === "canceled" });
  return REPORT;
};
const cancel = () => {
  throw Object.assign(new Error("canceled"), { isCanceled: true });
};

// Each row: the role, the replies, and the calls whose prompts the final conversation received.
const REPLACED_TURNS = [
  ["a canceled preamble turn", "worker", [landIn("new"), cancel], [0, 1]],
  ["a canceled task-only reviewer turn", "reviewer", [landIn("new"), cancel], [0, 1]],
  ["a preamble turn that lands elsewhere", "worker", [landIn("new"), landIn("third")], [1]],
  [
    "a canceled preamble turn that lands elsewhere",
    "worker",
    [landIn("new"), landIn("third", "canceled")],
    [1],
  ],
  [
    "a failed preamble turn that lands elsewhere",
    "worker",
    [landIn("new"), landIn("third", "failed")],
    [1],
  ],
];

// Usefulness: verifies the sum of a replaced conversation holds every prompt it received and no other.
test.each(REPLACED_TURNS)(
  "%s stores the prompts of the final conversation",
  async (_name, roleName, replies, received) => {
    const agent = recordingAgent([...replies]);
    const role = { kind: "fake", sessionId: "old", taskSentTo: "old", sessionPromptBytes: 10000 };
    await runChild({
      agents: { fake: agent },
      role,
      roleName,
      prompt: "go",
      task: "Do the task.",
      cwd: repo,
    }).catch(() => {});
    expect(agent.recorded).toHaveLength(2);
    expect(role.sessionPromptBytes).toBe(bytesOf(...received.map((i) => agent.recorded[i].prompt)));
  },
);

const REVIEWER_REPORT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "reviewer ok",
    why: "ok",
    blockers: "none",
    checks: "none",
    verdict: "accept",
  }) +
  "\n```";

const byteCount = (text) => Buffer.byteLength(text, "utf8");

const boundRole = (extra = {}) => ({
  kind: "fake",
  sessionId: "kept",
  taskSentTo: "kept-other",
  sessionPromptBytes: 1000,
  ...extra,
});

// Usefulness: verifies each role measures the pending-rules full prompt with the init task, not the shorter delta.
test.each([
  ["worker", REPORT],
  ["reviewer", REVIEWER_REPORT],
])(
  "%s pending full rules over the bound starts a fresh session with the init task",
  async (roleName, reply) => {
    const prompt = roleName === "worker" ? "go" : "review";
    const task = "Do the task.";
    const options = {
      roleName,
      prompt,
      task,
      cwd: repo,
      lastReport: previousReport,
      maxSteps: 10,
    };
    // Measure the full prompt with no bound.
    const fullAgent = recordingAgent([reply]);
    await runChild({
      agents: { fake: fullAgent },
      role: boundRole({ pendingFullRules: true }),
      ...options,
    });
    expect(fullAgent.recorded[0].sessionId).toBe("kept");
    const fullBytes = byteCount(fullAgent.recorded[0].prompt);
    // Measure the resumed delta that the old check used.
    const deltaAgent = recordingAgent([reply]);
    await runChild({ agents: { fake: deltaAgent }, role: boundRole(), ...options });
    const deltaBytes = byteCount(deltaAgent.recorded[0].prompt);
    const sum = 1000;
    const bound = sum + fullBytes - 1;
    expect(sum + deltaBytes).toBeLessThanOrEqual(bound);
    // At a bound of sum plus the full prompt bytes, the kept session sends the full prompt.
    const keepAgent = recordingAgent([reply]);
    const keepRole = boundRole({ pendingFullRules: true });
    const kept = await runChild({
      agents: { fake: keepAgent },
      role: keepRole,
      ...options,
      sessionPromptBytes: sum + fullBytes,
    });
    expect(kept.status).toBe("ok");
    expect(keepAgent.recorded[0].sessionId).toBe("kept");
    expect(keepRole.sessionPromptBytes).toBe(sum + fullBytes);
    // One byte less starts a fresh session with the init task and checkpoint.
    const freshAgent = recordingAgent([reply]);
    const freshRole = boundRole({ pendingFullRules: true });
    const fresh = await runChild({
      agents: { fake: freshAgent },
      role: freshRole,
      ...options,
      sessionPromptBytes: bound,
    });
    expect(fresh.status).toBe("ok");
    expect(freshAgent.recorded[0].sessionId).toBeNull();
    expect(freshRole.sessionId).not.toBe("kept");
    const text = freshAgent.recorded[0].prompt;
    expect(text).toContain(task);
    expect(text).toContain("The configured session prompt-byte bound started this fresh session.");
    expect(text).toContain(
      '"lastReport":{"conclusion":"done","blockers":"none","deferred":"later"}',
    );
    expect(freshRole.sessionPromptBytes).toBe(byteCount(text));
  },
);

// Usefulness: verifies a normal resumed turn measures its delta, so the exact bound keeps the session and sums bytes.
test.each([
  ["worker", REPORT],
  ["reviewer", REVIEWER_REPORT],
])(
  "%s normal resumed turn keeps the session under a bound that fits the delta",
  async (roleName, reply) => {
    const prompt = roleName === "worker" ? "go" : "review";
    const task = "Do the task.";
    const options = {
      roleName,
      prompt,
      task,
      cwd: repo,
      lastReport: previousReport,
      maxSteps: 10,
    };
    // Measure the resumed delta that the turn sends with no bound.
    const deltaAgent = recordingAgent([reply]);
    await runChild({
      agents: { fake: deltaAgent },
      role: boundRole({ taskSentTo: "kept" }),
      ...options,
    });
    expect(deltaAgent.recorded[0].sessionId).toBe("kept");
    const deltaBytes = byteCount(deltaAgent.recorded[0].prompt);
    // Measure the full prompt that this resumed turn does not send.
    const fullAgent = recordingAgent([reply]);
    await runChild({
      agents: { fake: fullAgent },
      role: boundRole({ taskSentTo: "kept", pendingFullRules: true }),
      ...options,
    });
    const fullBytes = byteCount(fullAgent.recorded[0].prompt);
    expect(fullBytes).toBeGreaterThan(deltaBytes);
    const sum = 1000;
    const bound = sum + deltaBytes;
    expect(sum + fullBytes).toBeGreaterThan(bound);
    // At the exact bound the kept session resumes its delta and sums its bytes.
    const keepAgent = recordingAgent([reply]);
    const keepRole = boundRole({ taskSentTo: "kept" });
    const kept = await runChild({
      agents: { fake: keepAgent },
      role: keepRole,
      ...options,
      sessionPromptBytes: bound,
    });
    expect(kept.status).toBe("ok");
    expect(keepAgent.recorded[0].sessionId).toBe("kept");
    const sent = keepAgent.recorded[0].prompt;
    expect(sent).not.toContain("Context checkpoint");
    expect(keepRole.sessionPromptBytes).toBe(sum + byteCount(sent));
    expect(keepRole.sessionPromptBytes).toBe(bound);
    // One byte less starts a fresh session with the checkpoint.
    const freshAgent = recordingAgent([reply]);
    const freshRole = boundRole({ taskSentTo: "kept" });
    const fresh = await runChild({
      agents: { fake: freshAgent },
      role: freshRole,
      ...options,
      sessionPromptBytes: bound - 1,
    });
    expect(fresh.status).toBe("ok");
    expect(freshAgent.recorded[0].sessionId).toBeNull();
    expect(freshAgent.recorded[0].prompt).toContain(
      "The configured session prompt-byte bound started this fresh session.",
    );
  },
);
