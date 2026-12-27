import { afterEach, expect, vi } from "vite-plus/test";
import { defaultAgents } from "../../src/agents/index.mjs";
import { exec } from "../../src/lib/exec.mjs";
import { readState, statePaths, writeState } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import {
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  readRepoState,
  REPORT,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

// `cleanRepoGit` doubles every Git guard and read of this case; `tests/git-helpers.mjs` lists them.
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

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const { turnTmpdirRemovalDouble } = await import("../turn-tmpdir-removal-helpers.mjs");
  return {
    ...actual,
    exec: vi.fn(),
    execBounded: turnTmpdirRemovalDouble(actual.execBounded),
  };
});

const newRunRepo = () => newCleanRunRepo(gitDouble);
const test = createBarrierTest();

afterEach(async () => {
  gitDouble.answer = null;
  await cleanup();
});

// Usefulness: a compaction persists pending full rules and cleared task delivery across separate role dispatch processes.
test("a compaction mark survives a separate role dispatch process", async () => {
  const repo = await newRunRepo();
  const prompts = [];
  const makeWorker = (compact = false) => ({
    async run(state, prompt) {
      prompts.push(prompt);
      state.sessionId = state.sessionId ?? "sess-1";
      if (compact) state.conversationCompacted = true;
      return REPORT;
    },
  });
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: {
      fake1: makeWorker(),
      fake2: {
        async run() {
          return REPORT;
        },
      },
    },
    stdin: stdinPrompt,
  });
  expect(prompts).toHaveLength(1);

  await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: {
      fake1: makeWorker(true),
      fake2: {
        async run() {
          return REPORT;
        },
      },
    },
    stdin: stdinPrompt,
  });
  expect(prompts[1]).toContain("The first-turn rules still hold.");
  const afterCompact = await readRepoState(repo);
  expect(afterCompact.roles.worker.pendingFullRules).toBe(true);
  expect(afterCompact.roles.worker.taskSentTo).toBeUndefined();

  await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: {
      fake1: makeWorker(),
      fake2: {
        async run() {
          return REPORT;
        },
      },
    },
    stdin: stdinPrompt,
  });
  expect(prompts[2]).toContain("You are the implementation agent (worker)");
  expect(prompts[2]).toContain("Init task:");
  expect(prompts[2]).toContain("Fix the flaky test.");
  const afterFull = await readRepoState(repo);
  expect(afterFull.roles.worker.pendingFullRules).toBeUndefined();
  expect(afterFull.roles.worker.taskSentTo).toBe("sess-1");

  await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: {
      fake1: makeWorker(),
      fake2: {
        async run() {
          return REPORT;
        },
      },
    },
    stdin: stdinPrompt,
  });
  expect(prompts[3]).toContain("The first-turn rules still hold.");
  expect(prompts[3]).not.toContain("Init task:");
  expect(prompts[3]).not.toContain("You are the implementation agent (worker)");
});
// Usefulness: one Codex rollout warning holds across separate role dispatch calls and lives on the run state.
test("a codex rollout warning survives separate dispatch calls on the run state", async () => {
  const repo = await newRunRepo();
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const reviewerReport =
    "```agent-loop-report\n" +
    JSON.stringify({
      conclusion: "done",
      why: "ok",
      blockers: "none",
      checks: "none",
      verdict: "accept",
    }) +
    "\n```";
  const codexStdout = (id, text) =>
    [
      { type: "thread.started", thread_id: id },
      { type: "item.completed", item: { type: "agent_message", text } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
  try {
    vi.mocked(exec).mockImplementation(async (_command, _args, options) => {
      const input = String(options?.input ?? "");
      const isReviewer = input.includes("Review scope, in addition to the task below:");
      return {
        stdout: codexStdout(
          isReviewer ? "th-reviewer" : "th-worker",
          isReviewer ? reviewerReport : REPORT,
        ),
        stderr: "",
      };
    });
    const init = INIT_OVERRIDES.map((value) =>
      value === "fake1" || value === "fake2" ? "codex" : value,
    );
    const codexAgents = () => ({ codex: defaultAgents.codex });
    await executeRoleCommand(withRepo(dispatchArgv(init), repo), {
      agents: codexAgents(),
      stdin: stdinPrompt,
    });
    const first = await readRepoState(repo);
    expect(first.codexRolloutWarning).toBe(true);
    expect(first.roles.worker.codexRolloutWarning).toBeUndefined();
    expect(first.roles.reviewer.codexRolloutWarning).toBeUndefined();

    await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
      agents: codexAgents(),
      stdin: stdinPrompt,
    });
    const second = await readRepoState(repo);
    expect(second.codexRolloutWarning).toBe(true);
    expect(second.roles.worker.codexRolloutWarning).toBeUndefined();
    expect(second.roles.reviewer.codexRolloutWarning).toBeUndefined();
    const warnings = warn.mock.calls.filter(([line]) => String(line).includes("rollout file"));
    expect(warnings).toHaveLength(1);
  } finally {
    warn.mockRestore();
    vi.mocked(exec).mockReset();
  }
});
// Usefulness: a cleared pending full-rules mark reaches the state file when the role copy lacks the field.
test("a cleared pending full-rules mark reaches the state file", async () => {
  const repo = await newRunRepo();
  const initAgent = {
    async run(state) {
      state.sessionId = "sess-1";
      return REPORT;
    },
  };
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: {
      fake1: initAgent,
      fake2: {
        async run() {
          return REPORT;
        },
      },
    },
    stdin: stdinPrompt,
  });
  const paths = statePaths({ cwd: repo });
  const stored = await readState(paths.stateFile);
  stored.roles.worker.pendingFullRules = true;
  await writeState(paths.stateFile, stored);
  const clearing = {
    async run(state) {
      delete state.pendingFullRules;
      return REPORT;
    },
  };
  await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: {
      fake1: clearing,
      fake2: {
        async run() {
          return REPORT;
        },
      },
    },
    stdin: stdinPrompt,
  });
  const after = await readRepoState(repo);
  expect(after.roles.worker.pendingFullRules).toBeUndefined();
});

// Usefulness: the session-assigned session hook clears a stored pending full-rules mark when the role lacks it.
test("a session-assigned checkpoint clears a stored pending full-rules mark", async () => {
  const repo = await newRunRepo();
  const initAgent = {
    async run(state) {
      state.sessionId = "sess-1";
      return REPORT;
    },
  };
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    agents: {
      fake1: initAgent,
      fake2: {
        async run() {
          return REPORT;
        },
      },
    },
    stdin: stdinPrompt,
  });
  const paths = statePaths({ cwd: repo });
  const stored = await readState(paths.stateFile);
  stored.roles.worker.pendingFullRules = true;
  await writeState(paths.stateFile, stored);
  let mid = null;
  const hooking = {
    async run(state, _prompt, options) {
      delete state.pendingFullRules;
      await options.onSessionAssigned("pre-2");
      mid = await readState(paths.stateFile);
      state.sessionId = "pre-2";
      return REPORT;
    },
  };
  await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    agents: {
      fake1: hooking,
      fake2: {
        async run() {
          return REPORT;
        },
      },
    },
    stdin: stdinPrompt,
  });
  expect(mid.roles.worker.pendingFullRules).toBeUndefined();
});
