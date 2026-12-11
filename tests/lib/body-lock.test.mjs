import { appendFileSync, existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";
import { bodyLockFile, holdBodyLock } from "../../src/lib/body-lock.mjs";
import { bodyLockLogFile } from "../../src/lib/body-lock-log.mjs";
import { setLogsToStderr } from "../../src/lib/log.mjs";
import { releaseOwnedLock } from "../../src/lib/state-lock.mjs";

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
  setLogsToStderr(false);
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

// Captures every stderr channel the library can use, so an assertion holds whichever one writes.
function captureStderr() {
  const lines = [];
  const record = (chunk) => lines.push(String(chunk));
  vi.spyOn(console, "error").mockImplementation(record);
  vi.spyOn(console, "warn").mockImplementation(record);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    record(chunk);
    return true;
  });
  return { text: () => lines.join("") };
}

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

async function readEvents(_root, repo, number) {
  const text = await readFile(bodyLockLogFile(bodyLockFile(repo, number)), "utf8");
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// Usefulness: acceptance (#2268) — a later clash is traceable only when each acquisition and
// release leaves one line with the time, event, repository, number, pid, start time, and nonce.
// In process: the real writer appends to the per-body log under the temporary body-lock root.
test("acquired, releasing, and released write one JSON line each with the holder fields", async () => {
  const ctx = await setup();
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  });
  await lock.release();
  const events = await readEvents(ctx.root, "owner/repo", 7);
  expect(events.map((event) => event.event)).toEqual(["acquired", "releasing", "released"]);
  const [acquired, releasing, released] = events;
  for (const event of events) {
    expect(event.repo).toBe("owner/repo");
    expect(event.number).toBe(7);
    expect(event.pid).toBe(process.pid);
    expect(typeof event.time).toBe("string");
    expect(Number.isNaN(Date.parse(event.time))).toBe(false);
    expect(typeof event.startTime).toBe("string");
    expect(event.removerPid).toBeNull();
    expect(event.reason).toBeNull();
  }
  expect(typeof acquired.nonce).toBe("string");
  expect(releasing.nonce).toBe(acquired.nonce);
  expect(released.nonce).toBe(acquired.nonce);
}, 30_000);

// Usefulness: acceptance (#2268) — a release that another owner has already taken over must say
// so, so a later clash is not misread as a normal release.
// In process: the lock file is replaced with another live owner's record before the release.
test("a release refused because another owner holds the lock writes its line", async () => {
  const ctx = await setup();
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  });
  await writeFile(
    bodyLockFile("owner/repo", 7),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: "other" }),
    "utf8",
  );
  await lock.release();
  const events = await readEvents(ctx.root, "owner/repo", 7);
  expect(events.map((event) => event.event)).toEqual(["acquired", "release-refused"]);
  expect(events[1].nonce).toBe(events[0].nonce);
  expect(JSON.parse(await readFile(bodyLockFile("owner/repo", 7), "utf8")).nonce).toBe("other");
}, 30_000);

// Usefulness: acceptance (#2268) — a stale-owner reclaim must leave a line with the removed
// owner's identity and the remover's pid before the lock file is unlinked.
// In process: the stale lock names a pid that no process can hold.
test("a stale-owner-removing line precedes the acquisition and names both processes", async () => {
  const ctx = await setup();
  const stalePid = await deadPid();
  await writeFile(
    bodyLockFile("owner/repo", 7),
    JSON.stringify({
      pid: stalePid,
      startedAt: new Date().toISOString(),
      nonce: "stale-nonce",
    }),
    "utf8",
  );
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  });
  await lock.release();
  const events = await readEvents(ctx.root, "owner/repo", 7);
  expect(events.map((event) => event.event)).toEqual([
    "stale-owner-removing",
    "acquired",
    "releasing",
    "released",
  ]);
  expect(events[0]).toMatchObject({
    repo: "owner/repo",
    number: 7,
    pid: stalePid,
    nonce: "stale-nonce",
    removerPid: process.pid,
  });
}, 30_000);

// Usefulness: acceptance (#2268) — a wait that reaches its bound with no lock must leave a line,
// so an edit that never ran is not confused with one that ran and released.
// In process: one live holder and a short second wait.
test("a wait bound with no lock writes its line", async () => {
  const ctx = await setup();
  const first = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  });
  expect(
    await holdBodyLock({ repo: "owner/repo", number: 7, waitSeconds: 0.05, signal: signal() }),
  ).toBeNull();
  await first.release();
  const events = await readEvents(ctx.root, "owner/repo", 7);
  const bound = events.find((event) => event.event === "wait-bound-reached");
  expect(bound).toMatchObject({ repo: "owner/repo", number: 7, nonce: null });
  expect(typeof bound.startTime).toBe("string");
}, 30_000);

// Usefulness: acceptance (#2268) — the log order must match the lock order: releasing is written
// while the lock is held, and released only after the lock file is gone.
// In process: the recorder checks the lock file at each event instead of reading times.
test("releasing is written while held and released only after removal", async () => {
  await setup();
  const seen = [];
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
    recordEvent: (event) => {
      seen.push({ event, held: existsSync(bodyLockFile("owner/repo", 7)) });
    },
  });
  await lock.release();
  expect(seen).toEqual([
    { event: "acquired", held: true },
    { event: "releasing", held: true },
    { event: "released", held: false },
  ]);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(false);
}, 30_000);

// Usefulness: acceptance (#2268) — a removal that throws must log release-failed and never
// released, so a lock that stayed in place is not reported as freed.
// In process: the injected release invokes the pre-removal hook, then throws EBUSY.
test("a failed removal writes release-failed after releasing and never released", async () => {
  await setup();
  const events = [];
  const recordEvent = (event, fields) => events.push({ event, reason: fields.reason ?? null });
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
    recordEvent,
    releaseLock: async (_file, _nonce, { beforeRemove }) => {
      await beforeRemove();
      throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
    },
  });
  await expect(lock.release()).rejects.toThrow(/EBUSY/);
  expect(events).toEqual([
    { event: "acquired", reason: null },
    { event: "releasing", reason: null },
    { event: "release-failed", reason: "remove-error" },
  ]);
  expect(existsSync(bodyLockFile("owner/repo", 7))).toBe(true);
  // A waiter cannot acquire while the failed removal left the lock in place.
  expect(
    await holdBodyLock({ repo: "owner/repo", number: 7, waitSeconds: 0, signal: signal() }),
  ).toBeNull();
  expect(events.filter((entry) => entry.event === "acquired")).toHaveLength(1);
}, 30_000);

// Usefulness: acceptance (#2268) — an owner record that cannot be read must log release-failed
// with reason owner-unreadable, never released, so a lock that stays is not reported as freed.
// In process: the lock path becomes a directory, so the owner read fails on every platform.
test("an unreadable owner record writes release-failed with owner-unreadable", async () => {
  await setup();
  const events = [];
  const lockFile = bodyLockFile("owner/repo", 7);
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
    recordEvent: (event, fields) => events.push({ event, reason: fields.reason ?? null }),
  });
  await rm(lockFile);
  await mkdir(lockFile);
  await lock.release();
  expect(events).toEqual([
    { event: "acquired", reason: null },
    { event: "release-failed", reason: "owner-unreadable" },
  ]);
  expect(existsSync(lockFile)).toBe(true);
}, 30_000);

// Usefulness: acceptance (#2273) — a release whose guarded re-read cannot confirm the removal
// must warn about the unconfirmed removal and never report a release. Not redundant: the existing
// release test reads only the event log, which stays unchanged.
test("an unconfirmed removal warns and never reports a release", async () => {
  await setup();
  const lockFile = bodyLockFile("owner/repo", 7);
  const stderr = captureStderr();
  setLogsToStderr(true);
  let helperResult;
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
    // Changing the owner text after the nonce check makes the guarded re-read differ.
    recordEvent: (event) => {
      if (event === "releasing") appendFileSync(lockFile, "\n");
    },
    releaseLock: async (file, nonce, options) => {
      helperResult = await releaseOwnedLock(file, nonce, options);
      return helperResult;
    },
  });
  await lock.release();
  expect(helperResult).toBe(true);
  expect(existsSync(lockFile)).toBe(true);
  const text = stderr.text();
  expect(text).toMatch(
    /body lock for owner\/repo#7 was not released: the guarded re-read did not confirm the removal/,
  );
  expect(text).not.toMatch(/info: body lock for owner\/repo#7 released/);
}, 30_000);

// Usefulness: acceptance (#2273) — a release whose owner record cannot be read must warn about the
// unreadable owner and never name another owner. Not redundant: the existing owner-unreadable test
// reads only the event log, which stays unchanged.
test("an unreadable owner record names the unreadable owner and not another owner", async () => {
  await setup();
  const lockFile = bodyLockFile("owner/repo", 7);
  const stderr = captureStderr();
  setLogsToStderr(true);
  let helperResult;
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
    releaseLock: async (file, nonce, options) => {
      helperResult = await releaseOwnedLock(file, nonce, options);
      return helperResult;
    },
  });
  await rm(lockFile);
  await mkdir(lockFile);
  await lock.release();
  expect(helperResult).toBe(false);
  const text = stderr.text();
  expect(text).toMatch(
    /body lock for owner\/repo#7 was not released: its owner record could not be read/,
  );
  expect(text).not.toContain("another owner");
  expect(text).not.toMatch(/info: body lock for owner\/repo#7 released/);
}, 30_000);

// Usefulness: acceptance (#2268) — a claim cleanup that throws after the lock was removed must
// log released and not release-failed, so a removal is never hidden by later cleanup.
// In process: the injected release reports the removal, then throws the cleanup error.
test("a claim cleanup failure after removal writes released", async () => {
  await setup();
  const events = [];
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
    recordEvent: (event) => events.push(event),
    releaseLock: async (_file, _nonce, { beforeRemove, onOutcome }) => {
      await beforeRemove();
      onOutcome({ status: "removed" });
      throw new Error("claim cleanup EBUSY");
    },
  });
  await expect(lock.release()).rejects.toThrow(/claim cleanup EBUSY/);
  expect(events).toEqual(["acquired", "releasing", "released"]);
}, 30_000);

// Usefulness: reviewer blocker 1 (#2273) — a removal that reports removed and then throws must
// print the released info line before the same error propagates, so stderr matches the event log.
// Not redundant: the existing cleanup test asserts only the event log.
test("a throw after a reported removal prints released and rethrows the same error", async () => {
  await setup();
  const stderr = captureStderr();
  setLogsToStderr(true);
  const failure = new Error("claim cleanup EBUSY");
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
    releaseLock: async (_file, _nonce, { beforeRemove, onOutcome }) => {
      await beforeRemove();
      onOutcome({ status: "removed" });
      throw failure;
    },
  });
  await expect(lock.release()).rejects.toBe(failure);
  expect(stderr.text()).toMatch(/info: body lock for owner\/repo#7 released/);
}, 30_000);

// Usefulness: acceptance (#2268) — when one waiter reclaims a stale lock, a second waiter's
// acquired line must follow the stale-owner-removing line, not precede it.
// In process: two waiters start against one stale lock; the winner releases before the second runs.
test("a stale removal followed by another waiter keeps the stale line first", async () => {
  const ctx = await setup();
  await writeFile(
    bodyLockFile("owner/repo", 7),
    JSON.stringify({
      pid: await deadPid(),
      startedAt: new Date().toISOString(),
      nonce: "stale-nonce",
    }),
    "utf8",
  );
  const first = holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  }).then((lock) => ({ lock, name: "first" }));
  const second = holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
  }).then((lock) => ({ lock, name: "second" }));
  const winner = await Promise.race([first, second]);
  await winner.lock.release();
  const loser = await (winner.name === "first" ? second : first);
  await loser.lock.release();
  const events = await readEvents(ctx.root, "owner/repo", 7);
  const names = events.map((event) => event.event);
  expect(names[0]).toBe("stale-owner-removing");
  expect(names.filter((name) => name === "acquired")).toHaveLength(2);
  expect(names.filter((name) => name === "releasing")).toHaveLength(2);
  expect(names.filter((name) => name === "released")).toHaveLength(2);
  // Only the previous releasing must precede the next acquired. Its released may come later.
  const acquiredAt = names.flatMap((name, index) => (name === "acquired" ? [index] : []));
  const releasingAt = names.flatMap((name, index) => (name === "releasing" ? [index] : []));
  for (let i = 1; i < acquiredAt.length; i++) {
    expect(releasingAt[i - 1]).toBeLessThan(acquiredAt[i]);
  }
}, 30_000);

// Usefulness: acceptance (#2268) — stale-owner-removing must be written before the stale lock
// file is unlinked, so a reclaim is placed before the next acquisition.
// In process: the recorder checks that the stale lock file still exists at the event.
test("stale-owner-removing is written before the stale lock file is unlinked", async () => {
  await setup();
  const lockFile = bodyLockFile("owner/repo", 7);
  await writeFile(
    lockFile,
    JSON.stringify({
      pid: await deadPid(),
      startedAt: new Date().toISOString(),
      nonce: "stale-nonce",
    }),
    "utf8",
  );
  const seen = [];
  const lock = await holdBodyLock({
    repo: "owner/repo",
    number: 7,
    waitSeconds: 10,
    signal: signal(),
    recordEvent: (event) => {
      if (event === "stale-owner-removing") seen.push(existsSync(lockFile));
    },
  });
  await lock.release();
  expect(seen).toEqual([true]);
}, 30_000);

// Usefulness: acceptance (#2268) — a failed event write must change neither the lock result nor
// the command, so traceability never becomes a failure mode of the edit.
// In process: the log path is a directory, so every append fails; the lock still works.
test("a failed event log write leaves the lock result unchanged", async () => {
  await setup();
  await mkdir(bodyLockLogFile(bodyLockFile("owner/repo", 7)));
  const warnings = [];
  vi.spyOn(console, "error").mockImplementation((line) => warnings.push(String(line)));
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
  expect(warnings.join("\n")).toMatch(/body lock event log not written/);
}, 30_000);
