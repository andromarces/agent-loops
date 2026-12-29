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

let repo;
beforeAll(async () => {
  repo = await createCleanRepoDir();
  gitDouble.answer = untrackedFilesGit;
});
afterAll(async () => {
  gitDouble.answer = null;
  await removePath(repo);
});

// Runs a first and a resumed reviewer turn for each CLI on one role record, as a
// `set-model --reviewer` switch does. Returns the prompts of each CLI.
async function reviewerPromptsFor(kinds) {
  const role = { kind: kinds[0], sessionId: null };
  const prompts = [];
  for (const kind of kinds) {
    role.kind = kind;
    role.sessionId = null;
    const agent = scripted([REVIEW_ACCEPT, REVIEW_ACCEPT]);
    for (let turn = 0; turn < 2; turn++) {
      const result = await runChild({
        agents: { [kind]: agent },
        role,
        roleName: "reviewer",
        prompt: "review it",
        cwd: repo,
      });
      expect(result.status).toBe("ok");
    }
    prompts.push(agent.recorded.map((call) => call.prompt));
  }
  return prompts;
}

// Usefulness: acceptance #2758: the runtime passes the CLI of the turn to the reviewer prompt.
// The plan-mode sentence follows a CLI switch on a first and a resumed turn.
test("runChild states the plan-mode guard only on the turns that Claude runs", async () => {
  const [codex, claude] = await reviewerPromptsFor(["codex", "claude"]);
  expect(claude[1]).toContain("This turn continues an earlier review session");
  for (const prompt of claude) expect(prompt).toContain("Plan mode only guards the reviewed files");
  for (const prompt of codex) expect(prompt).not.toContain("Plan mode");
});
