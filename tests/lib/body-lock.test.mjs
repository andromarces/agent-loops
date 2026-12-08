import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";
import { bodyLockFile, holdBodyLock } from "../../src/lib/body-lock.mjs";

// Counts the acquisition passes of a call, so a test can assert that no pass starts at the bound.
const lockAttempts = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/lib/state-lock.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    tryStateLock: (...args) => {
      lockAttempts.count++;
      return real.tryStateLock(...args);
    },
  };
});

const ROOT_ENV = "AGENT_LOOP_BODY_LOCKS_ROOT";
const dirs = [];
// Captured after the file isolation has unset an inherited root pin, so the restore never
// reinstates it (issue #1022).
let savedEnv;
beforeEach(() => {
  savedEnv = process.env[ROOT_ENV];
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (savedEnv === undefined) delete process.env[ROOT_ENV];
  else process.env[ROOT_ENV] = savedEnv;
  for (const dir of dirs.splice(0)) {
    await removePath(dir);
  }
});

async function setup() {
  const cwd = await trackedTempDir("body-lock-", dirs);
  const root = join(cwd, "locks");
  await mkdir(root, { recursive: true });
  process.env[ROOT_ENV] = root;
  return { cwd, root };
}

const signal = () => new AbortController().signal;

// Usefulness: acceptance (#2185) — two concurrent loops that each add a line to one shared body
// keep both lines, because neither reads between the other's read and its write.
// In process: the edits are async calls, and the delay between read and write is what the lock
// must cover.
test("two concurrent edits of one body keep both added lines", async () => {
  const ctx = await setup();
  const body = join(ctx.cwd, "body.md");
  await writeFile(body, "# Tracker\n", "utf8");
  const edit = async (line) => {
    const lock = await holdBodyLock({
      repo: "owner/repo",
      number: 7,
      waitSeconds: 10,
      signal: signal(),
    });
    try {
      const text = await readFile(body, "utf8");
      // The window that a stale write needs: without the lock, both edits read the same text.
      await delay(50);
      await writeFile(body, text + line + "\n", "utf8");
    } finally {
      await lock.release();
    }
  };
  await Promise.all([edit("- a"), edit("- b")]);
  const final = await readFile(body, "utf8");
  expect(final).toContain("- a");
  expect(final).toContain("- b");
  expect(final.split("\n").filter(Boolean)).toHaveLength(3);
}, 30_000);

// Usefulness: acceptance (#2185) — GitHub owner and repository names are case-insensitive, so two
// loops that spell one repository differently must still take one lock and keep both lines.
// In process: the two edits run as async calls with a delay between read and write.
test("repository spellings that differ only in case take one lock", async () => {
  const ctx = await setup();
  const body = join(ctx.cwd, "body.md");
  await writeFile(body, "# Tracker\n", "utf8");
  const edit = async (repo, line) => {
    const lock = await holdBodyLock({ repo, number: 7, waitSeconds: 10, signal: signal() });
    try {
      const text = await readFile(body, "utf8");
      await delay(50);
      await writeFile(body, text + line + "\n", "utf8");
    } finally {
      await lock.release();
    }
  };
  await Promise.all([
    edit("andromarces/agent-loops", "- a"),
    edit("Andromarces/Agent-Loops", "- b"),
  ]);
  const final = await readFile(body, "utf8");
  expect(final).toContain("- a");
  expect(final).toContain("- b");
  expect(final.split("\n").filter(Boolean)).toHaveLength(3);
}, 30_000);

// Usefulness: acceptance (#2185) — two work trees that pass the same relative root value must take
// one lock, so a relative override cannot resolve against each working directory.
// In process: the same relative value is read under two working directories.
test("one relative root override resolves to one lock across working directories", async () => {
  const ctx = await setup();
  const first = join(ctx.cwd, "first");
  const second = join(ctx.cwd, "second");
  await mkdir(first, { recursive: true });
  await mkdir(second, { recursive: true });
  process.env[ROOT_ENV] = "shared-body-locks";
  const before = process.cwd();
  try {
    process.chdir(first);
    const fromFirst = bodyLockFile("owner/repo", 7);
    process.chdir(second);
    const fromSecond = bodyLockFile("owner/repo", 7);
    expect(fromSecond).toBe(fromFirst);
    expect(isAbsolute(fromSecond)).toBe(true);
  } finally {
    process.chdir(before);
  }
});

// Usefulness: acceptance (#2185) — a call never starts an acquisition attempt at or after the wait
// bound, so the bound does not reach the lock table again after it has passed.
// In process: the attempt counter is the whole outcome.
test("no acquisition attempt starts at or after the wait bound", async () => {
  await setup();
  const start = Date.now();
  // The first read sets the deadline; every later read is at it, so the call is already at the bound.
  vi.spyOn(Date, "now")
    .mockReturnValueOnce(start)
    .mockReturnValue(start + 1000);
  lockAttempts.count = 0;
  expect(
    await holdBodyLock({ repo: "owner/repo", number: 7, waitSeconds: 1, signal: signal() }),
  ).toBeNull();
  expect(lockAttempts.count).toBe(0);
}, 30_000);

// Usefulness: acceptance (#2185) — a holder that lost its lock must not delete the lock that a new
// owner retook, or two writers would then hold one body.
// In process: the lock content after the old holder releases is the whole outcome.
test("an old holder's release keeps a lock that another owner retook", async () => {
  await setup();
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  });
  await writeFile(
    bodyLockFile("owner/repo", 7),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: "retaken" }),
    "utf8",
  );
  await lock.release();
  expect(JSON.parse(await readFile(bodyLockFile("owner/repo", 7), "utf8")).nonce).toBe("retaken");
}, 30_000);

// Usefulness: acceptance (#2185) — a body lock held by a live owner makes a second call wait, and
// the wait bound ends it with no lock, so a stuck holder never blocks a turn forever.
// In process: the held lock file is the whole outcome, so no command process starts.
test("a held body lock is not taken and the wait bound gives up", async () => {
  await setup();
  const first = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  });
  expect(
    await holdBodyLock({ repo: "owner/repo", number: 7, waitSeconds: 0.05, signal: signal() }),
  ).toBeNull();
  const other = await holdBodyLock({
    repo: "owner/repo",
    number: 8,
    waitSeconds: 0,
    signal: signal(),
  });
  expect(other).not.toBeNull();
  await other.release();
  await first.release();
}, 30_000);

// Usefulness: acceptance (#2185) — a lock left by a process that no longer exists is reclaimed, so
// a crashed loop cannot block every later loop of the batch.
// In process: the lock content after the acquisition is the whole outcome.
test("a body lock left by a dead process is reclaimed", async () => {
  await setup();
  await writeFile(
    bodyLockFile("owner/repo", 7),
    JSON.stringify({ pid: await deadPid(), startedAt: new Date().toISOString(), nonce: "n" }),
    "utf8",
  );
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  });
  expect(lock).not.toBeNull();
  expect(JSON.parse(await readFile(bodyLockFile("owner/repo", 7), "utf8")).pid).toBe(process.pid);
  await lock.release();
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
}, 30_000);
