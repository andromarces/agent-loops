import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  hookOutsideSlotEntries,
  readHookEvidence,
} from "../../../src/lib/evidence/hook-outside-slot.mjs";
import { removePath } from "../../fs-helpers.mjs";
import { createTempRepo } from "../../git-helpers.mjs";

// One repository, one bare remote, and one linked work tree for every case. Each case gets its own
// trace2 directory and slot log, so the shared setup stays immutable and a case reads only its own
// turn evidence. The repository itself accumulates commits; no case asserts on its history.
let root;
let repo;
let other;
let turn = 0;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "hook-evidence-"));
  repo = await createTempRepo();
  await mkdir(join(repo, ".git", "hooks"), { recursive: true });
  for (const hook of ["pre-commit", "pre-push"]) {
    const file = join(repo, ".git", "hooks", hook);
    await writeFile(file, "#!/bin/sh\nexit 0\n");
    if (process.platform !== "win32") await chmod(file, 0o755);
  }
  const remote = join(root, "remote");
  await execa("git", ["init", "--bare", remote], { cwd: root });
  await execa("git", ["remote", "add", "origin", remote], { cwd: repo });
  await execa("git", ["push", "-u", "origin", "HEAD"], { cwd: repo });
  other = join(root, "other");
  await execa("git", ["worktree", "add", "-b", "other", other], { cwd: repo });
});
afterAll(async () => {
  await removePath(root);
  await removePath(repo);
});

// A fresh turn directory. Git writes one trace2 file per process into `trace2Dir`, and the wrapper
// appends its intervals to `slotLog`.
async function beginTurn({ withTrace2 = true } = {}) {
  const dir = join(root, `turn-${++turn}`);
  const trace2Dir = join(dir, "trace2");
  await mkdir(trace2Dir, { recursive: true });
  if (!withTrace2) await rm(trace2Dir, { recursive: true, force: true });
  return { trace2Dir, slotLog: join(dir, "intervals.log") };
}

const trace2Env = (trace2Dir) => {
  const env = { ...process.env, GIT_TRACE2_EVENT: `${trace2Dir}/` };
  delete env.GIT_TRACE2_EVENT_BRIEF;
  return env;
};

const runGit = (cwd, args, trace2Dir) => execa("git", args, { cwd, env: trace2Env(trace2Dir) });

const evidence = (turnDir) =>
  readHookEvidence({
    trace2Dir: turnDir.trace2Dir,
    slotLogPath: turnDir.slotLog,
    deadlineMs: Date.now() + 10_000,
  });

async function entries(turnDir) {
  const read = await evidence(turnDir);
  expect(read).not.toBeNull();
  return hookOutsideSlotEntries(read);
}

const commit = (turnDir, message) =>
  runGit(repo, ["commit", "--allow-empty", "-m", message], turnDir.trace2Dir);

// Usefulness: acceptance (#2184) — an unwrapped hooked commit is named, so the runtime reports the
// hook that ran outside the slot. No other test reads the turn's trace2 hook events.
test("an unwrapped hooked commit is reported", async () => {
  const current = await beginTurn();
  await commit(current, "unwrapped");
  expect(await entries(current)).toEqual(["pre-commit"]);
});

// Usefulness: acceptance (#2184) — the same hooked commit inside a recorded slot interval is not
// reported, so the field never flags a hook that a wrapper held a slot for.
test("a wrapped hooked commit is not reported", async () => {
  const current = await beginTurn();
  await commit(current, "wrapped");
  const now = Date.now();
  await writeFile(
    current.slotLog,
    `${JSON.stringify({ start: now - 60_000, end: now + 60_000 })}\n`,
  );
  expect(await entries(current)).toEqual([]);
});

// Usefulness: acceptance (#2184) — a push with nothing to send still runs the pre-push hook, and the
// trace2 event sees it, which a push record would not show.
test("an up-to-date push whose hook ran is reported", async () => {
  await execa("git", ["push", "origin", "HEAD"], { cwd: repo });
  const current = await beginTurn();
  await runGit(repo, ["push", "origin", "HEAD"], current.trace2Dir);
  expect(await entries(current)).toEqual(["pre-push"]);
});

// Usefulness: acceptance (#2184) — a push from a second work tree writes its own trace2 directory,
// so this turn's evidence never attributes another work tree's push to it.
test("a push from another work tree does not appear in this turn", async () => {
  const current = await beginTurn();
  await commit(current, "this turn");
  const otherTrace2 = join(root, "other-trace2");
  await mkdir(otherTrace2, { recursive: true });
  await runGit(other, ["push", "origin", "other"], otherTrace2);
  expect(await entries(current)).toEqual(["pre-commit"]);
});

// Usefulness: acceptance (#2184) — a follow-up turn that runs no hook carries no field, because its
// trace2 directory holds no hook event of an earlier turn.
test("a clean follow-up turn carries no field", async () => {
  const current = await beginTurn();
  await runGit(repo, ["status", "--porcelain"], current.trace2Dir);
  expect(await entries(current)).toEqual([]);
});

// Usefulness: acceptance (#2184) — a slot log that cannot be read omits the field instead of
// reading as zero intervals, so a locked file never makes a false advisory (ADR 0207).
test("an unreadable slot log omits the evidence", async () => {
  const current = await beginTurn();
  await commit(current, "unreadable log");
  await mkdir(current.slotLog, { recursive: true });
  expect(await evidence(current)).toBeNull();
});

// Usefulness: acceptance (#2184) — a malformed slot log is a parse failure and omits the field, so a
// partial write never turns into a coverage interval.
test("a malformed slot log omits the evidence", async () => {
  const current = await beginTurn();
  await commit(current, "malformed log");
  await writeFile(current.slotLog, "not a record\n");
  expect(await evidence(current)).toBeNull();
});

// Usefulness: acceptance (#2184) — a missing trace2 directory omits the field when hook files were
// expected, so an unavailable read never reports a clean turn.
test("a missing trace2 directory omits the evidence", async () => {
  const current = await beginTurn({ withTrace2: false });
  expect(await evidence(current)).toBeNull();
});

// Usefulness: ADR 0207 — a hook event without a parseable time omits the field and logs a warning,
// so a Git build or a record that loses the time can never read as a clean turn.
test("a hook event without a time omits the evidence", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const current = await beginTurn();
  const start = {
    event: "child_start",
    sid: "s",
    child_id: 0,
    child_class: "hook",
    hook_name: "pre-commit",
  };
  const exit = { event: "child_exit", sid: "s", child_id: 0, time: "2026-12-08T00:00:01.000000Z" };
  await writeFile(
    join(current.trace2Dir, "event"),
    `${JSON.stringify(start)}\n${JSON.stringify(exit)}\n`,
  );
  expect(await evidence(current)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

// Usefulness: acceptance (#2184) — two uncovered runs of one hook give one entry with a count, so a
// repeated bypass stays visible without a duplicate entry.
test("repeated uncovered hook runs carry a count", async () => {
  const current = await beginTurn();
  await commit(current, "first");
  await commit(current, "second");
  expect(await entries(current)).toEqual(["pre-commit x2"]);
});
