import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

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
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createCleanRepoDir, untrackedFilesGit } from "./git-helpers.mjs";

const REPORT = "Conclusion: done\nWhy: ok\nBlockers: none";
const BODY_MARKER = "Run the whole edit of a shared issue";

let repo;
beforeAll(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = untrackedFilesGit;
});
afterAll(async () => {
  gitDouble.answer = null;
  await removePath(repo);
});

async function workerPrompts(runOptions) {
  const agent = scripted([REPORT, REPORT]);
  const role = { kind: "fake", sessionId: null };
  for (let turn = 0; turn < 2; turn++) {
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      ...runOptions,
    });
    expect(result.status).toBe("ok");
  }
  return agent.recorded.map((entry) => entry.prompt);
}

// The resumed turn sends the ADR 0256 delta, which holds no body-edit rule in any run.
function expectDelta(prompt) {
  expect(prompt).not.toContain(BODY_MARKER);
  expect(prompt).not.toContain("body-diff");
  expect(prompt).toContain("The first-turn rules still hold.");
}

// Usefulness: issue #2335 — a run with no PR and no issue task gets no body-edit rules on its first turn.
test("runChild omits body-edit rules with no PR and no issue task", async () => {
  const [first, resumed] = await workerPrompts({});
  expect(first).not.toContain(BODY_MARKER);
  expect(first).not.toContain("body-diff");
  expect(first).not.toContain("node -e");
  expect(first).toContain("Push only with `git push -u origin <branch>`");
  expectDelta(resumed);
});

// Usefulness: issue #2335 — a PR run, a hash issue task, and an issue URL task each render body-edit rules on the first turn.
test("runChild renders body-edit rules for a PR or an issue task on the first turn", async () => {
  const runs = [
    { pr: 42 },
    { task: "Fix the bug #1234" },
    { task: "Fix https://github.com/owner/repo/issues/1234" },
  ];
  for (const runOptions of runs) {
    const [first, resumed] = await workerPrompts(runOptions);
    expect(first).toContain(BODY_MARKER);
    expect(first).toContain("body-diff");
    expect(first).not.toContain("node -e");
    expectDelta(resumed);
  }
});
