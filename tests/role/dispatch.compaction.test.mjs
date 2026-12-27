import { afterEach, expect, vi } from "vite-plus/test";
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
