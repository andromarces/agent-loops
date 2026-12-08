import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";
import { bodyLockFile, holdBodyLock } from "../../src/lib/body-lock.mjs";

const ROOT_ENV = "AGENT_LOOP_BODY_LOCKS_ROOT";
const dirs = [];
// Captured after the file isolation has unset an inherited root pin, so the restore never
// reinstates it (issue #1022).
let savedEnv;
beforeEach(() => {
  savedEnv = process.env[ROOT_ENV];
});
afterEach(async () => {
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
