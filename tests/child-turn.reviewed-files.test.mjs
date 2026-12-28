import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { runChild } from "../src/child-turn.mjs";
import {
  removeReviewedRecord,
  reviewedRecordPath,
  writeReviewedRecord,
} from "../src/lib/session-record.mjs";
import { createBarrierTest } from "./barrier-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createTempRepo } from "./git-helpers.mjs";

vi.mock("../src/lib/session-record.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    removeReviewedRecord: vi.fn(real.removeReviewedRecord),
    writeReviewedRecord: vi.fn(real.writeReviewedRecord),
  };
});

const test = createBarrierTest();
const dirs = [];
const recordsRoot = process.env.AGENT_LOOP_SESSION_RECORDS_ROOT;

afterEach(async () => {
  vi.restoreAllMocks();
  if (recordsRoot === undefined) delete process.env.AGENT_LOOP_SESSION_RECORDS_ROOT;
  // The record of one test must not reach the next one, which reuses the session id.
  await rm(reviewedRecordPath("fake", "sess-1"), { force: true, recursive: true });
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
  const harness = { prompts, role, next: null };
  const agent = {
    async run(state, prompt) {
      prompts.push(prompt);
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
      ...extra,
      ...options,
    });
    return { result, prompt: prompts.at(-1) };
  };
  return harness;
}

const listedAfter = async (reviewer) => (await reviewer.turn()).prompt;
const held = () => existsSync(reviewedRecordPath("fake", "sess-1"));
const writes = () => vi.mocked(writeReviewedRecord).mock.calls.length;
const removes = () => vi.mocked(removeReviewedRecord).mock.calls.length;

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

// Usefulness: requirement #2722 record writes: an unchanged state writes and deletes nothing, and a changed one drops the record before the turn.
test("an unchanged state causes no record write, and a changed one drops the record first", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  vi.mocked(writeReviewedRecord).mockClear();
  vi.mocked(removeReviewedRecord).mockClear();
  await reviewer.turn();
  expect([writes(), removes()]).toEqual([0, 0]);
  await write(repo, "a.txt", "2");
  let duringTurn;
  reviewer.next = () => {
    duringTurn = held();
    return ACCEPT;
  };

  await reviewer.turn();

  expect(duringTurn).toBe(false);
  expect([writes(), removes()]).toEqual([1, 1]);
  expect(held()).toBe(true);
  // The role keeps a digest of the record, and no path of it.
  expect(JSON.stringify(reviewer.role)).not.toContain("a.txt");
});

// Usefulness: requirement #2722 killed turns: what a turn on a changed state leaves on disk at a kill gives no list.
test("a turn that is killed on a changed state leaves no usable baseline", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  // The role as a transcript written before the next turn holds it.
  const stored = structuredClone(reviewer.role);
  await write(repo, "a.txt", "2");
  let later;
  reviewer.next = async () => {
    await write(repo, "a.txt", "1");
    const next = reviewerOn(repo);
    Object.assign(next.role, stored);
    later = (await next.turn()).prompt;
    return ACCEPT;
  };

  await reviewer.turn().catch(() => {});

  expect(later).toContain(PRESENT);
});

// Usefulness: requirement #2722 other versions: a turn that raised the prompt bytes without the record gives no list.
test("a session that another version advanced uses the present rule", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  // That version keeps the unknown mark and adds its own prompt bytes.
  reviewer.role.sessionPromptBytes += 100;

  expect(await listedAfter(reviewer)).toContain(PRESENT);
});

// Usefulness: requirement #2722 incomplete review: a null report records nothing, and neither does the turn after it.
test("a null report turn and the turn after it record no baseline", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  reviewer.next = () => "no record";
  expect((await reviewer.turn()).result.report).toBeNull();
  expect(held()).toBe(false);

  expect(await listedAfter(reviewer)).toContain(PRESENT);
  expect(held()).toBe(false);
  expect(await listedAfter(reviewer)).toContain(PRESENT);
  expect(await listedAfter(reviewer)).toContain(NONE);
});

// Usefulness: requirement #2722 record failures: a failed delete or write warns once and never fails the turn.
test("a failed record delete or write warns once and keeps the turn", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await mkdir(reviewedRecordPath("fake", "sess-1"), { recursive: true });
  await reviewer.turn();
  const lines = [];
  vi.spyOn(console, "error").mockImplementation((line) => lines.push(String(line)));

  const { result } = await reviewer.turn();

  expect(result.status).toBe("ok");
  const failed = (action) =>
    lines.filter((line) => line.includes(`reviewed record ${action} failed`)).length;
  expect([failed("delete"), failed("write")]).toEqual([1, 1]);

  // A turn that records nothing asks for the delete two times, and still warns once.
  lines.length = 0;
  reviewer.next = () => "no record";
  await reviewer.turn();
  expect([failed("delete"), failed("write")]).toEqual([1, 0]);
});

// Usefulness: requirement #2722 record location: a record directory inside the work tree takes no record, so no turn reads as a mutation.
test("a record directory inside the work tree takes no record", async () => {
  const repo = await committedRepo();
  process.env.AGENT_LOOP_SESSION_RECORDS_ROOT = join(repo, "records");
  const reviewer = reviewerOn(repo);
  await reviewer.turn();

  const { result, prompt } = await reviewer.turn();

  expect(result.status).toBe("ok");
  expect(prompt).toContain(PRESENT);
  expect(existsSync(join(repo, "records"))).toBe(false);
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
    expect(held()).toBe(false);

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

  expect(held()).toBe(false);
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
  expect(held()).toBe(false);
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

  expect(reviewer.role.reviewedMark).toBeUndefined();
  expect(held()).toBe(false);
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
  const covered = "those tests need no second run";

  const clean = await reviewer.turn({ testCmd: { command: 'node -e ""' } });
  expect(clean.prompt).toContain(covered);

  const writer = "node -e \"require('fs').appendFileSync('a.txt', 'x')\"";
  const changed = await reviewer.turn({ testCmd: { command: writer } });
  expect(changed.prompt).not.toContain(covered);
  expect(changed.prompt).toContain("Run the covering tests again");
});

// Usefulness: acceptance #2722: a command that changes only a file mode ran on another state.
test.skipIf(process.platform === "win32")(
  "a test command that changes a file mode replaces no test run",
  async () => {
    const repo = await committedRepo();
    const reviewer = reviewerOn(repo);
    await write(repo, "a.txt", "2");
    await reviewer.turn();
    const mode = "node -e \"require('fs').chmodSync('a.txt', 0o755)\"";

    const { prompt } = await reviewer.turn({ testCmd: { command: mode } });

    expect(prompt).toContain("Run the covering tests again");
    expect(prompt).not.toContain("those tests need no second run");
    await chmod(join(repo, "a.txt"), 0o644);
  },
);
