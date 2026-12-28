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
const ROLE_LINE =
  "Verify by reading, and report each check that needs a shell as not run in `checks`.";
const TEST_SLOT_MARKER = "Run a targeted test file through the test slot wrapper";
const BODY_LOCK_MARKER = "Run the whole edit of a shared issue";
const TMPDIR_MARKER = "The temporary directory that `TMPDIR`, `TEMP`, or `TMP` names";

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

// Usefulness: issue #2721 omits shell rules from a --worker-no-shell first turn and keeps the content rules.
test("runChild omits shell rules on a --worker-no-shell first worker turn", async () => {
  const agent = scripted([REPORT]);
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    task: "Fix issue #1234.",
    pr: 42,
    workerNoShell: true,
  });
  expect(result.status).toBe("ok");
  const prompt = agent.recorded[0].prompt;
  expect(prompt).toContain(ROLE_LINE);
  expect(prompt).toContain("Read line ranges, not whole files.");
  expect(prompt).not.toContain(TEST_SLOT_MARKER);
  expect(prompt).not.toContain(BODY_LOCK_MARKER);
  expect(prompt).not.toContain("closingIssuesReferences");
  expect(prompt).toContain("Before an edit that is not append-only of the issue");
  expect(prompt).toContain("Check that only the target lines differ before the write.");
  expect(prompt).toContain("Name a durable path outside the private turn directory");
});

// Usefulness: issue #2721 passes workerNoShell to the preamble-only call after a replacement conversation.
test("runChild omits shell rules on a --worker-no-shell preamble turn", async () => {
  const agent = replacingAgent();
  const result = await runChild({
    agents: { fake: agent },
    role: { kind: "fake", sessionId: null },
    roleName: "worker",
    prompt: "go",
    cwd: repo,
    workerNoShell: true,
  });
  expect(result.status).toBe("ok");
  expect(agent.prompts).toHaveLength(2);
  expect(agent.prompts[1]).toContain("No task this turn.");
  expect(agent.prompts[1]).toContain(ROLE_LINE);
  expect(agent.prompts[1]).not.toContain(TEST_SLOT_MARKER);
});

// Usefulness: issue #2721 omits the shell and TMPDIR rules from a --worker-no-shell resumed turn.
test("runChild omits shell and TMPDIR rules on a --worker-no-shell resumed turn", async () => {
  const agent = scripted([REPORT, REPORT]);
  const role = { kind: "fake", sessionId: null };
  for (const turn of [0, 1]) {
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      workerNoShell: true,
    });
    expect(result.status).toBe("ok");
    const prompt = agent.recorded[turn].prompt;
    expect(prompt, String(turn)).not.toContain(TEST_SLOT_MARKER);
    expect(prompt, String(turn)).not.toContain(BODY_LOCK_MARKER);
    if (turn === 1) {
      expect(prompt).toContain("Read line ranges, not whole files.");
      expect(prompt).not.toContain(TMPDIR_MARKER);
      expect(prompt).not.toContain("Send long command output to a temporary or scratch file");
    }
  }
});
