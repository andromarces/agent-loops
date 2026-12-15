import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

// Answers `git` from memory (`untrackedFilesGit` in git-helpers.mjs), so each case runs the real
// snapshot code without starting a git process.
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

const record = (value) => `\`\`\`agent-loop-report\n${JSON.stringify(value)}\n\`\`\``;

const ACCEPT = record({
  conclusion: "done",
  why: "tests pass",
  blockers: "none",
  checks: "node --test",
  verdict: "accept",
});

let repo;
beforeAll(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = untrackedFilesGit;
});
afterAll(async () => {
  gitDouble.answer = null;
  await removePath(repo);
});

// Usefulness: verifies a json reviewer turn validates the record once and stores the report and the
// verdict on the result, without a Markdown parse.
test("a json reviewer turn stores the validated record and verdict", async () => {
  const agent = scripted([ACCEPT]);
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "reviewer",
    prompt: "review",
    cwd: repo,
    reportFormat: "json",
  });

  expect(agent.recorded).toHaveLength(1);
  expect(result.status).toBe("ok");
  expect(result.response).toBe(ACCEPT);
  expect(result.report).toMatchObject({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: "node --test",
  });
  expect(result.verdict).toBe("accept");
  expect(result.reportRepairOutcome).toBeUndefined();
});

// Usefulness: verifies a json null report takes no repair turn, keeps the original response, and
// carries the not-run outcome and raw text (ADR 0190 decision 8).
test("a json null report takes no repair turn", async () => {
  const invalid = "No record here.";
  const agent = scripted([invalid, ACCEPT]);
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "reviewer",
    prompt: "review",
    cwd: repo,
    reportFormat: "json",
  });

  expect(agent.recorded).toHaveLength(1);
  expect(result.status).toBe("ok");
  expect(result.response).toBe(invalid);
  expect(result.report).toBeNull();
  expect(result.reportRepairOutcome).toBe("not-run");
});

// Usefulness: verifies a json worker turn gets the record prompt instead of the Markdown label
// rules, so the child is never told to write the legacy block.
test("a json worker prompt states the tagged record", async () => {
  const agent = scripted([record({ conclusion: "done", why: "ok", blockers: "none" })]);
  await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    reportFormat: "json",
  });

  expect(agent.recorded[0].prompt).toContain("agent-loop-report");
  expect(agent.recorded[0].prompt).not.toContain("Conclusion: one or two sentences.");
});

// Usefulness: verifies a turn with no stored format defaults to json, so a Markdown reply parses to a null record with no repair turn.
test("a turn with no format defaults to the json record", async () => {
  const agent = scripted(["Conclusion: done\nWhy: ok\nBlockers: none"]);
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
  });
  expect(agent.recorded[0].prompt).toContain("agent-loop-report");
  expect(agent.recorded).toHaveLength(1);
  expect(result.report).toBeNull();
  expect(result.reportRepairOutcome).toBe("not-run");
});

// Usefulness: verifies a json child turn routes the record values through the outside-text check,
// so a pointer above the record is named without the Markdown parser (ADR 0190, decision 9).
test("a json worker turn names a record value that points outside", async () => {
  const response = `The failure above shows the cause.\n\n${record({
    conclusion: "done",
    why: "the failure described above.",
    blockers: "none",
  })}`;
  const result = await runChild({
    agents: { fake: scripted([response]) },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    task: "Do the task.",
    reportFormat: "json",
  });

  expect(result.reportOutsideBlockLabels).toEqual(["Why"]);
});

// Usefulness: verifies a json child turn compares the report against a task tagged record, so a
// copied task value is named without the Markdown fold (ADR 0190, decision 9).
test("a json worker turn names a value copied from a task record", async () => {
  const task = record({
    conclusion: "the task conclusion",
    why: "the task reason",
    blockers: "none",
  });
  const response = record({
    conclusion: "the task conclusion",
    why: "a new reason",
    blockers: "none",
  });
  const result = await runChild({
    agents: { fake: scripted([response]) },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    task,
    reportFormat: "json",
  });

  expect(result.reportCopiedTaskLabels).toEqual(["Conclusion"]);
});

// Usefulness: verifies an indented tagged record is no record through the child turn, so the turn
// fails closed without a repair (ADR 0190, decisions 1 and 8).
test("a json turn refuses an indented tagged record", async () => {
  const response = `   ${record({ conclusion: "done", why: "ok", blockers: "none" })}`;
  const agent = scripted([response]);
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    reportFormat: "json",
  });

  expect(agent.recorded).toHaveLength(1);
  expect(result.report).toBeNull();
  expect(result.reportRepairOutcome).toBe("not-run");
});

// Usefulness: verifies an unreadable outside verdict line refuses a json reviewer record in the
// child turn (ADR 0190, decision 4).
test("a json reviewer turn refuses an unreadable outside verdict", async () => {
  const agent = scripted([`**Verdict:**\n${ACCEPT}`]);
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "reviewer",
    prompt: "review",
    cwd: repo,
    reportFormat: "json",
  });

  expect(agent.recorded).toHaveLength(1);
  expect(result.report).toBeNull();
  expect(result.verdict).toBeNull();
});
