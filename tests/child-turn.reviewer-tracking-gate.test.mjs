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
import { REVIEW_ACCEPT } from "./run-fixtures.mjs";

const TRACKING_MARKER =
  "When the init task names where a check that needs a live run or another OS must be tracked";

let repo;
beforeAll(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = untrackedFilesGit;
});
afterAll(async () => {
  gitDouble.answer = null;
  await removePath(repo);
});

// Usefulness: issue #2721 keeps the reviewer tracking gate on a resumed turn from the init task.
test("runChild passes the init task issue test to a resumed reviewer turn", async () => {
  const agent = scripted([REVIEW_ACCEPT, REVIEW_ACCEPT]);
  const role = { kind: "fake", sessionId: null };
  for (let turn = 0; turn < 2; turn++) {
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName: "reviewer",
      prompt: "review it",
      cwd: repo,
      task: "Verification gaps: add an item to owner/repo#710.",
    });
    expect(result.status).toBe("ok");
    expect(agent.recorded[turn].prompt, String(turn)).toContain(TRACKING_MARKER);
  }
  expect(agent.recorded[1].prompt).not.toContain("owner/repo#710");
});

// Usefulness: issue #2721 omits the reviewer tracking gate when the init task names no issue.
test("runChild omits the reviewer tracking gate when the init task names no issue", async () => {
  const agent = scripted([REVIEW_ACCEPT, REVIEW_ACCEPT]);
  const role = { kind: "fake", sessionId: null };
  for (let turn = 0; turn < 2; turn++) {
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName: "reviewer",
      prompt: "review it",
      cwd: repo,
      task: "Implement the task.",
    });
    expect(result.status).toBe("ok");
    expect(agent.recorded[turn].prompt, String(turn)).not.toContain(TRACKING_MARKER);
  }
});

// Usefulness: issue #2721 keeps the tracking gate for a title task on the resumed reviewer turn.
test("runChild keeps the tracking gate for a Verification checklist title on a resumed turn", async () => {
  const agent = scripted([REVIEW_ACCEPT, REVIEW_ACCEPT]);
  const role = { kind: "fake", sessionId: null };
  for (let turn = 0; turn < 2; turn++) {
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName: "reviewer",
      prompt: "review it",
      cwd: repo,
      task: "Verification checklist: Windows",
    });
    expect(result.status).toBe("ok");
    expect(agent.recorded[turn].prompt, String(turn)).toContain(TRACKING_MARKER);
  }
});

// Usefulness: issue #2721 omits the tracking gate for a free-text task that names no issue.
test("runChild omits the tracking gate for a task with issue-free text", async () => {
  const agent = scripted([REVIEW_ACCEPT, REVIEW_ACCEPT]);
  const role = { kind: "fake", sessionId: null };
  for (let turn = 0; turn < 2; turn++) {
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName: "reviewer",
      prompt: "review it",
      cwd: repo,
      task: "fix the issue with login",
    });
    expect(result.status).toBe("ok");
    expect(agent.recorded[turn].prompt, String(turn)).not.toContain(TRACKING_MARKER);
  }
});

// Usefulness: issue #2721 passes the init task issue test to the task-only reviewer turn after replacement.
test("runChild keeps the tracking gate on the task-only reviewer turn after replacement", async () => {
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
        return REVIEW_ACCEPT;
      }
      return "OK";
    },
  };
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: "gone", taskSentTo: "gone" },
    roleName: "reviewer",
    prompt: "review it",
    cwd: repo,
    task: "Track the gap in issue 710.",
  });
  expect(result.status).toBe("ok");
  expect(calls[1]).toContain("No review this turn");
  expect(calls[1]).toContain(TRACKING_MARKER);
});
