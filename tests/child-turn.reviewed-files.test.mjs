import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, vi } from "vite-plus/test";
import { runChild } from "../src/child-turn.mjs";
import {
  removeReviewedRecord,
  reviewedRecordPath,
  writeReviewedRecord,
} from "../src/lib/session-record.mjs";
import { createBarrierTest } from "./barrier-helpers.mjs";
import { removePath, symlinkOrSkip } from "./fs-helpers.mjs";
import { createTempRepo } from "./git-helpers.mjs";

vi.mock("../src/lib/session-record.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    removeReviewedRecord: vi.fn(real.removeReviewedRecord),
    writeReviewedRecord: vi.fn(real.writeReviewedRecord),
  };
});

// `rm` and `open` can be made to fail for one path, as a directory that denies the change does.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, rm: vi.fn(real.rm), open: vi.fn(real.open) };
});

const realFs = await vi.importActual("node:fs/promises");
const realRecords = await vi.importActual("../src/lib/session-record.mjs");
const test = createBarrierTest();
const dirs = [];
const recordsRoot = process.env.AGENT_LOOP_SESSION_RECORDS_ROOT;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(rm).mockImplementation(realFs.rm);
  vi.mocked(open).mockImplementation(realFs.open);
  if (recordsRoot === undefined) delete process.env.AGENT_LOOP_SESSION_RECORDS_ROOT;
  else process.env.AGENT_LOOP_SESSION_RECORDS_ROOT = recordsRoot;
  // The record of one test must not reach the next one, which reuses the session id.
  await rm(reviewedRecordPath("fake", "sess-1"), { force: true, recursive: true });
  await rm(reviewedRecordPath("fake", "sess-2"), { force: true });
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
  const harness = { prompts, role, next: null, freshId: "sess-1" };
  const agent = {
    async run(state, prompt) {
      prompts.push(prompt);
      state.sessionId ??= harness.freshId;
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
const held = (id = "sess-1") => existsSync(reviewedRecordPath("fake", id));
const writes = () => vi.mocked(writeReviewedRecord).mock.calls.length;
const removes = () => vi.mocked(removeReviewedRecord).mock.calls.length;

const record = () => reviewedRecordPath("fake", "sess-1");

// Makes each call of `call` on the record fail, and each other call run.
function deny(call, real) {
  vi.mocked(call).mockImplementation((path, ...rest) =>
    path === record()
      ? Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }))
      : real(path, ...rest),
  );
}

function errorLines() {
  const lines = [];
  vi.spyOn(console, "error").mockImplementation((line) => lines.push(String(line)));
  return lines;
}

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

// A reviewer with one completed turn in `repo`, so a later turn has a session and can remove its record.
async function reviewedRepo() {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  return { repo, reviewer };
}

// A broken config fails each Git read, the work tree root read included.
const breakGit = (repo) => writeFile(join(repo, ".git", "config"), "[broken\n", { flag: "a" });

async function subdirectory(tree) {
  await mkdir(join(tree, "sub"));
  return { tree, cwd: join(tree, "sub") };
}

// Usefulness: requirement #2722 record location: with no Git root, the guard still covers the whole work tree.
test.each([
  ["a subdirectory", (repo) => subdirectory(repo)],
  [
    "a subdirectory of a linked work tree",
    async (repo) => {
      const tree = `${repo}-linked`;
      dirs.push(tree);
      await execa("git", ["worktree", "add", "-q", "--detach", tree], { cwd: repo });
      return subdirectory(tree);
    },
  ],
  [
    "a link to a subdirectory",
    async (repo, ctx) => {
      const { tree, cwd } = await subdirectory(repo);
      const link = `${repo}-link`;
      dirs.push(link);
      await symlinkOrSkip(ctx, cwd, link, process.platform === "win32" ? "junction" : "dir");
      return { tree, cwd: link };
    },
  ],
  [
    "a directory with no `.git` entry",
    async () => {
      const tree = await mkdtemp(join(tmpdir(), "no-git-"));
      dirs.push(tree);
      return { tree, cwd: tree };
    },
  ],
])("a failed Git read keeps an in-tree record when --cwd is %s", async (_name, setUp, ctx) => {
  const { repo, reviewer } = await reviewedRepo();
  const { tree, cwd } = await setUp(repo, ctx);
  process.env.AGENT_LOOP_SESSION_RECORDS_ROOT = join(tree, "records");
  await mkdir(dirname(record()), { recursive: true });
  await writeFile(record(), "kept");
  await breakGit(repo);

  await expect(reviewer.turn({ cwd })).rejects.toThrow();

  expect(await readFile(record(), "utf8")).toBe("kept");
});

// Usefulness: requirement #2722 record removal: with no Git root, a record outside the work tree is still removed.
test("a failed Git read still removes a record outside the work tree", async () => {
  const { repo, reviewer } = await reviewedRepo();
  const { cwd } = await subdirectory(repo);
  await breakGit(repo);

  await expect(reviewer.turn({ cwd })).rejects.toThrow();

  expect(held()).toBe(false);
});

// Usefulness: requirement #2722 staged entry: a stage and an unstage: an unchanged state writes and deletes nothing, and a changed one drops the record before the turn.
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

// Usefulness: requirement #2722 killed turns: a turn with a list, or with none to build, leaves no usable record.
test.each([
  ["a changed file", ["a.txt"]],
  ["more changes than a list holds", Array.from({ length: 101 }, (_, i) => `new-${i}`)],
])("a turn that is killed on %s leaves no usable baseline", async (_name, paths) => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  // The role as a transcript written before the next turn holds it.
  const stored = structuredClone(reviewer.role);
  await Promise.all(paths.map((path) => write(repo, path, "2")));
  let later;
  reviewer.next = async () => {
    await execa("git", ["checkout", "-q", "--", "."], { cwd: repo });
    await execa("git", ["clean", "-qfd", "-e", ".agent-loop"], { cwd: repo });
    const next = reviewerOn(repo);
    Object.assign(next.role, stored);
    later = (await next.turn()).prompt;
    return ACCEPT;
  };

  await reviewer.turn().catch(() => {});

  expect(later).toContain(PRESENT);
});

// Usefulness: requirement #2722 session ids: a turn with an empty list that takes a new id keeps a list for that id.
test("a resume that takes a new session id keeps the list", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  reviewer.next = (state) => {
    state.sessionId = "sess-2";
    return ACCEPT;
  };
  await reviewer.turn();
  await write(repo, "a.txt", "2");

  expect(await listedAfter(reviewer)).toContain('- "a.txt"');
});

// Usefulness: requirement #2722 failed removal: the emptied record gives no list, also after a kill.
test("a record that cannot be removed is emptied, so a killed turn leaves no usable one", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  const stored = structuredClone(reviewer.role);
  await write(repo, "a.txt", "2");
  deny(rm, realFs.rm);
  const lines = errorLines();
  let duringTurn;
  let later;
  reviewer.next = async () => {
    duringTurn = await readFile(record(), "utf8");
    await write(repo, "a.txt", "1");
    const next = reviewerOn(repo);
    Object.assign(next.role, stored);
    later = (await next.turn()).prompt;
    return ACCEPT;
  };

  await reviewer.turn().catch(() => {});

  expect(duringTurn).toBe("");
  expect(later).toContain(PRESENT);
  expect(lines.some((line) => line.includes("reviewed record delete failed"))).toBe(true);
});

// Usefulness: requirement #2722 failed removal: when the record can be neither removed nor emptied, the turn runs with one warning.
test("a record that can be neither removed nor emptied warns once and keeps the turn", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  await write(repo, "a.txt", "2");
  deny(rm, realFs.rm);
  deny(open, realFs.open);
  const lines = errorLines();
  reviewer.next = () => "no record";

  expect((await reviewer.turn()).result.status).toBe("ok");

  expect(lines.filter((line) => line.includes("reviewed record"))).toHaveLength(1);
  // The record stays, and the role names it no more.
  expect(reviewer.role.reviewedMark).toBeUndefined();
});

// Usefulness: requirement #2722 record links: no read, write, or emptying follows a symbolic link at the record path.
test("a symbolic link at the record path is never read, written, or emptied through", async (ctx) => {
  const repo = await committedRepo();
  const target = `${record()}.target`;
  const reviewer = reviewerOn(repo);
  await mkdir(dirname(record()), { recursive: true });
  await writeFile(target, "kept");
  await symlinkOrSkip(ctx, target, record());
  const lines = errorLines();

  // A first turn has no record to remove, so its write meets the link.
  await reviewer.turn();

  expect(await readFile(target, "utf8")).toBe("kept");
  expect(lines.some((line) => line.includes("reviewed record write failed"))).toBe(true);
  await rm(record(), { force: true });

  const second = reviewerOn(repo);
  await second.turn();
  await rename(record(), target);
  const stored = await readFile(target, "utf8");
  await symlink(target, record());
  await write(repo, "a.txt", "2");
  deny(rm, realFs.rm);

  expect(await listedAfter(second)).toContain(PRESENT);
  expect(await readFile(target, "utf8")).toBe(stored);
});

// Usefulness: requirement #2722 record location: a record inside the work tree is neither read nor removed.
test("a record inside the work tree is not read and not removed", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  const stored = await readFile(record(), "utf8");
  await writeFile(join(repo, ".git", "info", "exclude"), "records/\n");
  process.env.AGENT_LOOP_SESSION_RECORDS_ROOT = join(repo, "records");
  await mkdir(dirname(record()), { recursive: true });
  await writeFile(record(), stored);
  await write(repo, "a.txt", "2");

  expect(await listedAfter(reviewer)).toContain(PRESENT);
  expect(await readFile(record(), "utf8")).toBe(stored);
});

// Usefulness: requirement #2722 staged entry: a stage and an unstage are listed, and a commit of staged content writes nothing.
test("a stage and an unstage are listed, and a commit of staged content writes nothing", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await write(repo, "a.txt", "2");
  await reviewer.turn();

  for (const args of [
    ["add", "a.txt"],
    ["reset", "-q", "a.txt"],
    ["add", "a.txt"],
  ]) {
    await execa("git", args, { cwd: repo });
    expect(await listedAfter(reviewer), args[0]).toContain('- "a.txt"');
  }
  vi.mocked(writeReviewedRecord).mockClear();
  vi.mocked(removeReviewedRecord).mockClear();
  await execa("git", ["commit", "-qm", "staged"], { cwd: repo });
  expect(await listedAfter(reviewer)).toContain(NONE);

  expect([writes(), removes()]).toEqual([0, 0]);
  await write(repo, "a.txt", "3");
  expect(await listedAfter(reviewer)).toContain('- "a.txt"');
});

// Usefulness: requirement #2722 staged entry: a commit of content that was not staged at the review is listed.
test("a commit of content that was not staged at the review is listed", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await write(repo, "a.txt", "2");
  await reviewer.turn();
  await execa("git", ["commit", "-qam", "unstaged"], { cwd: repo });

  expect(await listedAfter(reviewer)).toContain('- "a.txt"');
});

// Usefulness: requirement #2722 older transcripts: a mark from before a stage and an unstage never states that no file changed.
test("an older mark after a stage and an unstage uses the present rule", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await write(repo, "a.txt", "2");
  await reviewer.turn();
  const older = structuredClone(reviewer.role);
  await execa("git", ["add", "a.txt"], { cwd: repo });
  expect(await listedAfter(reviewer)).toContain('- "a.txt"');
  await execa("git", ["reset", "-q", "a.txt"], { cwd: repo });
  const resumed = reviewerOn(repo);
  Object.assign(resumed.role, older);

  const prompt = await listedAfter(resumed);

  expect(prompt).toContain(PRESENT);
  expect(prompt).not.toContain(NONE);
});

// Usefulness: requirement #2722 killed turns: a turn after a stage leaves no usable record, so a later unstage is not missed.
test("a turn that was killed after a stage does not state that no file changed", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await write(repo, "a.txt", "2");
  await reviewer.turn();
  const stored = structuredClone(reviewer.role);
  await execa("git", ["add", "a.txt"], { cwd: repo });
  let later;
  reviewer.next = async () => {
    await execa("git", ["reset", "-q", "a.txt"], { cwd: repo });
    const next = reviewerOn(repo);
    Object.assign(next.role, stored);
    later = (await next.turn()).prompt;
    return ACCEPT;
  };

  // The unstage inside the turn trips the read-only guard, which is one way for a turn to end with no result.
  await reviewer.turn().catch(() => {});

  expect(later).toContain(PRESENT);
  expect(reviewer.prompts.at(-1)).toContain('- "a.txt"');
});

// Makes the next record write cancel the turn, after the write ran.
function cancelAtWrite() {
  const controller = new AbortController();
  vi.mocked(writeReviewedRecord).mockImplementationOnce(async (...args) => {
    controller.abort();
    await realRecords.writeReviewedRecord(...args);
  });
  return controller.signal;
}

const canceled = { isCanceled: true, message: "reviewer was canceled." };

// Usefulness: ADR 0416: a cancel during the record save ends the turn as canceled, with no record and no mark.
test("a cancel during the record save cancels the turn", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  await write(repo, "a.txt", "2");
  const signal = cancelAtWrite();

  await expect(reviewer.turn({ signal })).rejects.toMatchObject(canceled);

  expect(held()).toBe(false);
  expect(reviewer.role.reviewedMark).toBeUndefined();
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

// Usefulness: requirement #2722 incomplete review: a null report leaves no record, and the turn after it records no baseline.
test("a null report turn and the turn after it record no baseline", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  reviewer.next = () => "no record";
  expect((await reviewer.turn()).result.report).toBeNull();
  expect(held()).toBe(false);

  expect(await listedAfter(reviewer)).toContain(PRESENT);
  // The turn after it records an answer, and no baseline.
  expect(JSON.parse(await readFile(record(), "utf8"))).toEqual({ answered: expect.any(String) });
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

  // A null report asks for the delete only.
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
  uncheckedCompaction: (state) => {
    state.compactionUnknown = true;
    return ACCEPT;
  },
  replaced: (state) => {
    state.conversationReplaced = true;
    return ACCEPT;
  },
};

// Usefulness: acceptance #2722 fallbacks: each turn that records no baseline gives the present rule next.
test.each(Object.keys(BAD_TURNS))(
  "the two turns after a %s turn use the present rule, and the turn after them lists again",
  async (name) => {
    const repo = await committedRepo();
    const reviewer = reviewerOn(repo);
    await reviewer.turn();
    reviewer.next = BAD_TURNS[name];
    await reviewer.turn();
    expect(held()).toBe(false);

    expect(await listedAfter(reviewer)).toContain(PRESENT);
    expect(await listedAfter(reviewer)).toContain(PRESENT);
    expect(await listedAfter(reviewer)).toContain(NONE);
  },
);

// Fails the next call with `mark`, so the runtime reruns the turn in a fresh session with `rerun`.
function failOnce(reviewer, mark, { before = () => {}, rerun = null } = {}) {
  reviewer.next = (state) => {
    before(state);
    reviewer.next = rerun;
    throw Object.assign(new Error("turn failed"), mark);
  };
  return {};
}

const compacting = (state) => {
  state.conversationCompacted = true;
};

// Each way the runtime starts a fresh session inside a turn. A row gives the options of that turn.
const RESTARTS = {
  "a missing session": (reviewer) => failOnce(reviewer, { sessionMissing: true }),
  "a context limit": (reviewer) => failOnce(reviewer, { errorKind: "context-limit" }),
  "a context limit after a compaction": (reviewer) =>
    failOnce(reviewer, { errorKind: "context-limit" }, { before: compacting }),
  "the prompt-byte bound": () => ({ sessionPromptBytes: 1 }),
};

// Usefulness: requirement #2722 positive proof: the first review of a runtime-fresh session records a baseline.
test.each(Object.keys(RESTARTS))(
  "after %s starts a fresh session, the next review lists the edited file",
  async (name) => {
    const repo = await committedRepo();
    const reviewer = reviewerOn(repo);
    await reviewer.turn();
    // The resumed session has no proof, so only the fresh one can record a baseline.
    delete reviewer.role.reviewedMark;
    reviewer.freshId = "sess-2";

    const { result } = await reviewer.turn(RESTARTS[name](reviewer));

    expect(result.status).toBe("ok");
    expect(reviewer.role.sessionId).toBe("sess-2");
    await write(repo, "a.txt", "2");
    expect(await listedAfter(reviewer)).toContain('- "a.txt"');
  },
);

// Usefulness: requirement #2722 positive proof: a fresh session with a null report records nothing.
test("a null report from a fresh session leaves no record, and the present rule follows", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  reviewer.freshId = "sess-2";
  failOnce(reviewer, { sessionMissing: true }, { rerun: () => "no record" });

  expect((await reviewer.turn()).result.report).toBeNull();

  expect([held(), held("sess-2")]).toEqual([false, false]);
  expect(await listedAfter(reviewer)).toContain(PRESENT);
});

// Usefulness: requirement #2722 positive proof: the dropped record goes before the fresh session runs, so a kill keeps none.
test("a fresh session on an unchanged tree starts with no record of the dropped one", async () => {
  const repo = await committedRepo();
  const reviewer = reviewerOn(repo);
  await reviewer.turn();
  reviewer.freshId = "sess-2";
  let duringTurn;
  reviewer.next = () => {
    duringTurn = held();
    return ACCEPT;
  };

  await reviewer.turn({ sessionPromptBytes: 1 });

  expect([duringTurn, held(), held("sess-2")]).toEqual([false, false, true]);
});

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
  expect(await listedAfter(reviewer)).toContain(PRESENT);
  expect(await listedAfter(reviewer)).toContain(NONE);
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
  // The turn with the long list recorded a baseline.
  expect(await listedAfter(reviewer)).toContain(NONE);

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
