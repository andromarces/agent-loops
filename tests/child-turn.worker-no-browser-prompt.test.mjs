import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory, so each case runs the real child-turn code without starting a git process.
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
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createCleanRepoDir, untrackedFilesGit } from "./git-helpers.mjs";

const REPORT = "Conclusion: done\nWhy: ok\nBlockers: none";
const RULE_MARKER = "start a local browser with no account";

let repo;
beforeAll(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = untrackedFilesGit;
});
afterAll(async () => {
  gitDouble.answer = null;
  await removePath(repo);
});

// A worker adapter whose first call reports a replacement conversation, so the runtime sends the preamble turn.
function replacingAgent() {
  let calls = 0;
  const prompts = [];
  return {
    prompts,
    async run(state, prompt) {
      calls += 1;
      prompts.push(prompt);
      state.sessionId = state.sessionId ?? "fake-session";
      if (calls === 1) state.conversationReplaced = true;
      return calls === 1 ? REPORT : "OK";
    },
  };
}

// Usefulness: issue #2676; a --worker-no-browser run omits the local browser rule at the first-turn call site.
test("runChild omits the local browser rule on a --worker-no-browser first worker turn", async () => {
  const agent = scripted([REPORT]);
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    workerNoBrowser: true,
  });
  expect(result.status).toBe("ok");
  expect(agent.recorded[0].prompt).not.toContain(RULE_MARKER);
});

// Usefulness: issue #2676; an ordinary first worker turn renders the local browser rule at the first-turn call site.
test("runChild renders the local browser rule on an ordinary first worker turn", async () => {
  const agent = scripted([REPORT]);
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
  });
  expect(result.status).toBe("ok");
  expect(agent.recorded[0].prompt).toContain(RULE_MARKER);
});

// Usefulness: issue #2676; a --worker-no-browser run omits the local browser rule from the preamble turn too.
test("runChild omits the local browser rule on a --worker-no-browser preamble turn", async () => {
  const agent = replacingAgent();
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    workerNoBrowser: true,
  });
  expect(result.status).toBe("ok");
  expect(agent.prompts).toHaveLength(2);
  expect(agent.prompts[1]).toContain("No task this turn.");
  expect(agent.prompts[1]).not.toContain(RULE_MARKER);
});

// Usefulness: issue #2676; an ordinary run renders the local browser rule in the preamble turn at its call site.
test("runChild renders the local browser rule on an ordinary preamble turn", async () => {
  const agent = replacingAgent();
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
  });
  expect(result.status).toBe("ok");
  expect(agent.prompts).toHaveLength(2);
  expect(agent.prompts[1]).toContain("No task this turn.");
  expect(agent.prompts[1]).toContain(RULE_MARKER);
});
