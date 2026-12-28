import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect } from "vite-plus/test";
import { runChild } from "../src/child-turn.mjs";
import { createBarrierTest } from "./barrier-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createTempRepo } from "./git-helpers.mjs";

const test = createBarrierTest();
const dirs = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removePath(dir)));
});

const PRESENT = "Read again from disk each file that you assess.";
const NONE = "No file changed since your last review.";
const ACCEPT = `\`\`\`agent-loop-report\n${JSON.stringify({ conclusion: "done", why: "ok", blockers: "none", checks: "none", verdict: "accept" })}\n\`\`\``;

const write = (repo, path, text) => writeFile(join(repo, path), text);

async function committedRepo() {
  const repo = await createTempRepo();
  dirs.push(repo);
  await write(repo, "a.txt", "1");
  await write(repo, "b.txt", "1");
  await execa("git", ["add", "-A"], { cwd: repo });
  await execa("git", ["commit", "-qm", "files"], { cwd: repo });
  return repo;
}

// A reviewer whose next turn runs `next`, one time, in place of a plain accept.
function reviewerOn(repo, extra = {}) {
  const prompts = [];
  const role = { kind: "fake", sessionId: null };
  const harness = { prompts, role, next: null, stale: 0 };
  const agent = {
    async run(state, prompt) {
      prompts.push(prompt);
      harness.heldDuringTurn = state.reviewedBaseline;
      state.sessionId ??= "sess-1";
      const next = harness.next;
      harness.next = null;
      return next ? next(state) : ACCEPT;
    },
  };
  harness.turn = async (options = {}) => {
    const result = await runChild({
      agents: { fake: agent },
      role,
      roleName: "reviewer",
      prompt: "review",
      cwd: repo,
      onBaselineStale: async () => {
        harness.stale += 1;
      },
      ...extra,
      ...options,
    });
    return { result, prompt: prompts.at(-1) };
  };
  return harness;
}

const listedAfter = async (reviewer) => (await reviewer.turn()).prompt;

// Usefulness: acceptance #2722: the prompt names the file that changed and not the unchanged one.
test("a resumed turn names a changed file and not an unchanged one", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  expect((await reviewer.turn()).prompt).not.toContain("continues an earlier review");
  await write(repo, "a.txt", "2");

  const prompt = await listedAfter(reviewer);

  expect(prompt).toContain('Files changed since your last review:\n- "a.txt"\n\n');
  expect(prompt).not.toContain("b.txt");
  expect(prompt).not.toContain(PRESENT);
});

// Usefulness: acceptance #2722: an uncommitted edit on an earlier uncommitted state is listed.
test("a resumed turn names an uncommitted edit on an earlier uncommitted state", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await write(repo, "a.txt", "2");
  await reviewer.turn();
  await write(repo, "a.txt", "3");

  expect(await listedAfter(reviewer)).toContain('- "a.txt"');
  expect(await listedAfter(reviewer)).toContain(NONE);
});

// Usefulness: requirement #2722 state writes: only a stale baseline asks the caller to persist its drop.
test("an unchanged baseline asks for no write, and a changed one asks before the turn", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  const first = JSON.stringify(reviewer.role.reviewedBaseline);
  await reviewer.turn();
  expect(reviewer.stale).toBe(0);
  expect(JSON.stringify(reviewer.role.reviewedBaseline)).toBe(first);
  await write(repo, "a.txt", "2");

  await reviewer.turn();

  expect(reviewer.stale).toBe(1);
  expect(reviewer.heldDuringTurn).toBeUndefined();
  expect(reviewer.role.reviewedBaseline).toMatchObject({ sessionId: "sess-1", kind: "fake" });
  expect(JSON.stringify(reviewer.role.reviewedBaseline)).not.toContain('"2"');
});

const throwing = (fields) => () => {
  throw Object.assign(new Error("turn failed"), fields);
};
const BAD_TURNS = {
  failed: throwing({}),
  timedOut: throwing({ timedOut: true }),
  compacted: (state) => {
    state.conversationCompacted = true;
    return ACCEPT;
  },
  replaced: (state) => {
    state.conversationReplaced = true;
    return ACCEPT;
  },
};

// Usefulness: acceptance #2722 fallbacks: each turn that records no baseline gives the present rule next.
test.each(Object.keys(BAD_TURNS))(
  "the turn after a %s turn uses the present rule, and the turn after that lists again",
  async (name) => {
    const repo = await committedRepo();
    const reviewer = reviewerOn(repo);
    await reviewer.turn();
    reviewer.next = BAD_TURNS[name];
    await reviewer.turn();
    expect(reviewer.role.reviewedBaseline).toBeUndefined();

    expect(await listedAfter(reviewer)).toContain(PRESENT);
    expect(await listedAfter(reviewer)).toContain(NONE);
  },
);

// Usefulness: acceptance #2722 fallbacks: a canceled turn keeps no older baseline.
test("a canceled turn drops the baseline", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  const controller = new AbortController();
  reviewer.next = () => {
    controller.abort();
    return ACCEPT;
  };

  await expect(reviewer.turn({ signal: controller.signal })).rejects.toMatchObject({
    isCanceled: true,
  });

  expect(reviewer.role.reviewedBaseline).toBeUndefined();
  expect(await listedAfter(reviewer)).toContain(PRESENT);
});

// Usefulness: acceptance #2722 fallbacks: a state that is not exact records no baseline.
test("a turn on a state that is not exact drops the baseline", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  await mkdir(join(repo, "nested"));
  await execa("git", ["init", "-q"], { cwd: join(repo, "nested") });
  await write(repo, "nested/x", "1");

  expect(await listedAfter(reviewer)).toContain(PRESENT);
  expect(reviewer.role.reviewedBaseline).toBeUndefined();
  await rm(join(repo, "nested"), { recursive: true });
  expect(await listedAfter(reviewer)).toContain(PRESENT);
});

// Usefulness: requirement #2722 baseline identity: a turn with no session id records no baseline.
test("a turn with no session id records no baseline", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  reviewer.next = (state) => {
    state.sessionId = null;
    return ACCEPT;
  };

  await reviewer.turn();

  expect(reviewer.role.reviewedBaseline).toBeUndefined();
});

// Usefulness: acceptance #2722 fallbacks: more than 100 files and a missing session use the present text.
test("a long list and a missing session send no list", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  for (let i = 0; i < 101; i++) await write(repo, `f${i}`, "1");
  expect(await listedAfter(reviewer)).toContain(PRESENT);

  reviewer.next = throwing({ sessionMissing: true });
  const rerun = await listedAfter(reviewer);
  expect(rerun).not.toContain("continues an earlier review");
});

// Usefulness: acceptance #2722: a testRun of another state does not replace a test run.
test("a passing test command replaces a run only for the state it ran on", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  const covered = "Do not run those tests again.";

  const clean = await reviewer.turn({ testCmd: { command: 'node -e ""' } });
  expect(clean.prompt).toContain(covered);

  const writer = "node -e \"require('fs').appendFileSync('a.txt', 'x')\"";
  const changed = await reviewer.turn({ testCmd: { command: writer } });
  expect(changed.prompt).not.toContain(covered);
  expect(changed.prompt).toContain("Run the covering tests again");
});
