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

// The body-edit rule block in a full prompt, between the PR-body rule and the closing-issues rule.
function fullBlock(prompt) {
  const start = prompt.indexOf("\n- " + BODY_MARKER);
  const end = prompt.indexOf("\n- After you set or edit a pull request body");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return prompt.slice(start, end);
}

// The body-edit rule bullets in a carrying delta, from the first bullet to the first-turn line.
function deltaBullets(prompt) {
  const start = prompt.indexOf("\n- " + BODY_MARKER);
  const end = prompt.indexOf("\n\nThe first-turn rules still hold.");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return prompt.slice(start, end);
}

async function runWorkerTurns(agent, role, turns) {
  const results = [];
  for (const turn of turns) {
    results.push(
      await runChild({
        agents: { fake: agent },
        role,
        roleName: "worker",
        prompt: "go",
        cwd: repo,
        ...turn,
      }),
    );
  }
  return results;
}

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

// An ordinary resumed turn sends the ADR 0256 delta without body-edit rules.
// The rule block between the temporary-directory rule and the first-turn line.
function deltaBlock(prompt) {
  const start = prompt.indexOf("The temporary directory that");
  const end = prompt.indexOf("The first-turn rules still hold.");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return prompt.slice(start, end);
}
function expectDelta(prompt) {
  expect(prompt).not.toContain(BODY_MARKER);
  expect(prompt).not.toContain("--replace <first file> <edited file>");
  expect(prompt).toContain("The first-turn rules still hold.");
}

// Usefulness: issue #2335 — a run with no PR and no issue task gets no body-edit rules on its first turn.
test("runChild omits body-edit rules with no PR and no issue task", async () => {
  const [first, resumed] = await workerPrompts({});
  expect(first).not.toContain(BODY_MARKER);
  expect(first).not.toContain("--replace <first file> <edited file>");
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
    expect(fullBlock(first)).toContain(BODY_MARKER);
    expect(fullBlock(first)).toContain("--replace <first file> <edited file>");
    expect(first).not.toContain("node -e");
    expectDelta(resumed);
  }
});

// Usefulness: a session whose first turn had the gate closed carries the rules on the resumed turn after the gate opens; that turn ends ok, so later resumed turns in that session carry none.
test("runChild sends body-edit rules on the resumed turn after the gate opens", async () => {
  const agent = scripted([REPORT, REPORT, REPORT]);
  const role = { kind: "fake", sessionId: null };
  const [first, second, third] = await runWorkerTurns(agent, role, [{}, { pr: 42 }, { pr: 42 }]);
  for (const result of [first, second, third]) expect(result.status).toBe("ok");
  const [p1, p2, p3] = agent.recorded.map((e) => e.prompt);
  expect(p1).not.toContain(BODY_MARKER);
  expect(role.bodyEditRulesPending).toBeUndefined();
  const block = deltaBlock(p2);
  expect(block).toContain(BODY_MARKER);
  expect(block).toContain("--replace <first file> <edited file>");
  expect(deltaBlock(p3)).not.toContain(BODY_MARKER);
  expect(deltaBlock(p3)).not.toContain("--replace <first file> <edited file>");
  expect(new Set(agent.recorded.map((e) => e.sessionId)).size).toBe(1);
  // The delta grows by the shared rule block and the closing-issues rule: its bullets equal the
  // same bullets in a full gate-open prompt rendered with the host default command paths.
  const fullAgent = scripted([REPORT]);
  const fullRole = { kind: "fake", sessionId: null };
  const fullResult = await runChild({
    agents: { fake: fullAgent },
    role: fullRole,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    pr: 42,
  });
  expect(fullResult.status).toBe("ok");
  const fullPrompt = fullAgent.recorded[0].prompt;
  const closingStart = fullPrompt.indexOf("\n- After you set or edit a pull request body");
  const closingEnd = fullPrompt.indexOf("\n- Link an issue only", closingStart);
  expect(closingStart).toBeGreaterThan(-1);
  expect(closingEnd).toBeGreaterThan(closingStart);
  expect(deltaBullets(p2)).toBe(fullBlock(fullPrompt) + fullPrompt.slice(closingStart, closingEnd));
  expect(block).toContain("closingIssuesReferences");
});

// Usefulness: a session whose first turn had the gate open carries no rules in a resumed delta while the gate stays open, because the full turn removed the mark.
test("runChild carries no body-edit rules in a delta after a gate-open first turn while the gate stays open", async () => {
  const agent = scripted([REPORT, REPORT]);
  const role = { kind: "fake", sessionId: null };
  await runWorkerTurns(agent, role, [{ pr: 42 }, { pr: 42 }]);
  expect(agent.recorded[0].prompt).toContain(BODY_MARKER);
  expect(deltaBlock(agent.recorded[1].prompt)).not.toContain(BODY_MARKER);
  expect(role.bodyEditRulesPending).toBeUndefined();
});

// Usefulness: a failed or canceled resumed turn keeps the mark, so the next resumed turn repeats the rules instead of losing them.
test("runChild keeps the body-edit mark after a failed and a canceled resumed turn", async () => {
  const controller = new AbortController();
  const agent = scripted([
    REPORT,
    () => {
      throw new Error("adapter failed");
    },
    () => {
      controller.abort();
      return REPORT;
    },
    REPORT,
    REPORT,
  ]);
  const role = { kind: "fake", sessionId: null };
  const first = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
  });
  expect(first.status).toBe("ok");
  expect(role.bodyEditRulesPending).toBe(true);
  const failed = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    pr: 42,
  });
  expect(failed.status).toBe("error");
  expect(role.bodyEditRulesPending).toBe(true);
  const canceledTurn = runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    pr: 42,
    signal: controller.signal,
  });
  await expect(canceledTurn).rejects.toThrow();
  expect(role.bodyEditRulesPending).toBe(true);
  const repeated = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    pr: 42,
  });
  expect(repeated.status).toBe("ok");
  const prompts = agent.recorded.map((e) => e.prompt);
  // prompts[1] and prompts[2] are the failed and canceled turns; prompts[3] repeats the rules.
  expect(deltaBlock(prompts[3])).toContain(BODY_MARKER);
  expect(role.bodyEditRulesPending).toBeUndefined();
  const after = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    pr: 42,
  });
  expect(after.status).toBe("ok");
  expect(deltaBlock(agent.recorded.at(-1).prompt)).not.toContain(BODY_MARKER);
});

// Usefulness: a missing-session rerun starts a new session with a full turn, so it leaves no mark for a later delta to repeat.
test("runChild leaves no body-edit mark after a missing-session rerun", async () => {
  const missing = Object.assign(new Error("no such session"), { sessionMissing: true });
  const agent = scripted([
    REPORT,
    () => {
      throw missing;
    },
    REPORT,
    REPORT,
  ]);
  const role = { kind: "fake", sessionId: null };
  const results = await runWorkerTurns(agent, role, [{}, { pr: 42 }, { pr: 42 }]);
  for (const r of results) expect(r.status).toBe("ok");
  const prompts = agent.recorded.map((e) => e.prompt);
  // prompts[1] is the failed resume; prompts[2] is the full rerun in the new session.
  expect(prompts[2]).toContain("You are the implementation agent");
  expect(prompts[2]).toContain(BODY_MARKER);
  expect(deltaBlock(prompts[3])).not.toContain(BODY_MARKER);
  expect(role.bodyEditRulesPending).toBeUndefined();
});

// Usefulness: a full turn with the gate open removes a mark left by an earlier gate-closed full turn, so the next resumed delta holds no rules.
test("runChild removes the mark on a full turn whose gate is open", async () => {
  const agent = scripted([
    () => {
      throw new Error("first turn failed");
    },
    REPORT,
    REPORT,
  ]);
  const role = { kind: "fake", sessionId: null };
  const failed = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
  });
  expect(failed.status).toBe("error");
  expect(role.bodyEditRulesPending).toBe(true);
  expect(role.sessionId).toBeTruthy();
  const full = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    pr: 42,
  });
  expect(full.status).toBe("ok");
  // The full prompt holds the rules inside their block, between the neighbor rules.
  expect(fullBlock(agent.recorded[1].prompt)).toContain(BODY_MARKER);
  expect(fullBlock(agent.recorded[1].prompt)).toContain("--replace <first file> <edited file>");
  expect(role.bodyEditRulesPending).toBeUndefined();
  const resumed = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    pr: 42,
  });
  expect(resumed.status).toBe("ok");
  expect(agent.recorded[2].prompt).not.toContain(BODY_MARKER);
  expect(agent.recorded[2].prompt).not.toContain("--replace <first file> <edited file>");
  expect(deltaBlock(agent.recorded[2].prompt)).not.toContain(BODY_MARKER);
});

// Usefulness: a first turn that fails and keeps no session id leaves no body-edit mark on the role, because the mark belongs to a session.
test("runChild leaves no body-edit mark when a first turn fails keeping no session id", async () => {
  const agent = {
    recorded: [],
    async run(_state, prompt) {
      this.recorded.push({ prompt });
      throw new Error("first turn failed");
    },
  };
  const role = { kind: "fake", sessionId: null };
  const result = await runChild({
    agents: { fake: agent },
    role,
    roleName: "worker",
    prompt: "go",
    cwd: repo,
  });
  expect(result.status).toBe("error");
  expect(agent.recorded[0].prompt).not.toContain(BODY_MARKER);
  expect(role.sessionId).toBeNull();
  expect(role.bodyEditRulesPending).toBeUndefined();
});
