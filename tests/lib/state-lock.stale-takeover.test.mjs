import { existsSync, readFileSync } from "node:fs";
import { readdir, rm, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { releaseOwnedLock, tryStateLock, withStateLock } from "../../src/lib/state-lock.mjs";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";

// The stale-lock race needs a second process to act between the owner read and
// the removal, which real timing cannot reproduce on demand. `readFile` and
// `link` are wrapped so the interleaving runs right after the contender reads
// the lock. The mock applies to the whole module, so the real-filesystem cases
// stay in runstate.test.mjs (#363).
const realFs = await vi.importActual("node:fs/promises");

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal()),
  readFile: vi.fn(async (...args) => await realFs.readFile(...args)),
  link: vi.fn(async (...args) => await realFs.link(...args)),
  rm: vi.fn(async (...args) => await realFs.rm(...args)),
}));

const { readFile, link } = await import("node:fs/promises");

let dirs = [];

const tempDir = () => trackedTempDir("runstate-takeover-", dirs);

afterEach(async () => {
  vi.mocked(readFile)
    .mockReset()
    .mockImplementation(async (...a) => await realFs.readFile(...a));
  vi.mocked(link)
    .mockReset()
    .mockImplementation(async (...a) => await realFs.link(...a));
  vi.mocked(rm)
    .mockReset()
    .mockImplementation(async (...a) => await realFs.rm(...a));
  for (const dir of dirs) {
    await removePath(dir);
  }
  dirs = [];
});

const LIVE_OWNER = JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z" });

async function staleOwner() {
  return JSON.stringify({ pid: await deadPid(), startedAt: "old" });
}

/**
 * Runs `interleave` once, right after the first read of `lockFile` returns. Reads of
 * other files (the /proc stamp read of the first lock creation on Linux) pass through.
 */
function afterLockRead(lockFile, interleave) {
  let done = false;
  vi.mocked(readFile).mockImplementation(async (file, ...rest) => {
    const text = await realFs.readFile(file, ...rest);
    if (!done && file === lockFile) {
      done = true;
      await interleave();
    }
    return text;
  });
}

/** Makes the next read of `file` fail with `code`; other reads pass through. */
function failNextRead(file, code, message) {
  let done = false;
  vi.mocked(readFile).mockImplementation(async (path, ...rest) => {
    if (!done && path === file) {
      done = true;
      throw Object.assign(new Error(message), { code });
    }
    return await realFs.readFile(path, ...rest);
  });
}

/** Ages a file far past the grace window, so an unparseable lock counts as stale. */
async function ageFile(file) {
  await utimes(file, new Date(0), new Date(0));
}

/**
 * Learns, by watching the hard links a takeover attempts, the path of the first
 * claim it takes that is not already `planted` (a list of `[path, text]`). The
 * claim name is keyed by the stale content, so the same stale lock always yields
 * the same path. Leaves the directory empty.
 */
async function learnNextClaim(lockFile, stale, planted, { aged = false } = {}) {
  const attempted = [];
  vi.mocked(link).mockImplementation(async (from, to) => {
    attempted.push(to);
    return await realFs.link(from, to);
  });
  await writeFile(lockFile, stale, "utf8");
  if (aged) {
    await ageFile(lockFile);
  }
  for (const [path, text] of planted) {
    await writeFile(path, text, "utf8");
  }
  await withStateLock(lockFile, async () => "ran").catch(() => {});
  vi.mocked(link).mockImplementation(async (...a) => await realFs.link(...a));
  for (const name of await readdir(dirname(lockFile))) {
    await rm(join(dirname(lockFile), name), { force: true });
  }
  return attempted.find((to) => to !== lockFile && !planted.some(([path]) => path === to));
}

/** Writes `stale` as the lock, guarded by `length` dead claims, and returns the first claim path. */
async function writeDeadClaims(lockFile, stale, length) {
  const planted = [];
  for (let i = 0; i < length; i += 1) {
    planted.push([await learnNextClaim(lockFile, stale, planted), await staleOwner()]);
  }
  await writeFile(lockFile, stale, "utf8");
  for (const [path, text] of planted) {
    await writeFile(path, text, "utf8");
  }
  return planted[0][0];
}

/** The lock a second process creates once the stale owner was read. */
async function replaceWithLiveLock(lockFile) {
  await rm(lockFile);
  await writeFile(lockFile, LIVE_OWNER, "utf8");
}

// Usefulness: verifies a stale takeover never removes a lock that another process created after the stale owner was read. Removing it would let two processes run inside the state lock at once (#363).
test("stale removal leaves a lock that a new owner created after the read", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, await staleOwner(), "utf8");
  afterLockRead(lockFile, () => replaceWithLiveLock(lockFile));
  const fn = vi.fn(async () => "ran");

  await expect(withStateLock(lockFile, fn)).rejects.toThrow(/locked by a live process/);

  expect(fn).not.toHaveBeenCalled();
  expect(await realFs.readFile(lockFile, "utf8")).toBe(LIVE_OWNER);
  expect(await readdir(dir)).toEqual(["state.lock"]);
});

// Usefulness: verifies the stale removal still succeeds when another contender already removed the same stale lock, so the single retry acquires it (#363).
test("stale removal proceeds when another contender already removed the lock", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, await staleOwner(), "utf8");
  afterLockRead(lockFile, () => rm(lockFile));

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");

  expect(await readdir(dir)).toEqual([]);
});

// Usefulness: verifies a new owner that releases its lock while the stale removal is under way leaves no phantom lock: the contender acquires the released lock, and the lock path is never restored for an owner that is gone (#363).
test("a new owner that releases during the stale removal leaves no lock behind", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, await staleOwner(), "utf8");
  afterLockRead(lockFile, async () => {
    await replaceWithLiveLock(lockFile);
    // The new owner releases at the contender's next link, the first step after
    // the read that touches the lock path.
    vi.mocked(link).mockImplementationOnce(async (...args) => {
      await rm(lockFile, { force: true });
      return await realFs.link(...args);
    });
  });

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");

  expect(await readdir(dir)).toEqual([]);
});

/** Captures the warn lines; `onLine` runs for each one. */
function captureWarn(onLine = () => {}) {
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => {
    lines.push(line);
    onLine(line);
  });
  return {
    lines,
    spy,
    stale: () =>
      lines.filter(
        (line) =>
          line.includes("removing stale") || line.includes("removing orphaned stale-removal claim"),
      ),
  };
}

// Usefulness: #2668 — a failed content confirm prints no stale line; no other test reads it.
test.each([
  ["changed", replaceWithLiveLock],
  ["vanished", rm],
])("stale content that %s before the confirm prints no stale line", async (_how, interleave) => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, await staleOwner(), "utf8");
  afterLockRead(lockFile, () => interleave(lockFile));
  const warn = captureWarn();

  try {
    await withStateLock(lockFile, async () => "ran").catch(() => {});
    expect(warn.stale()).toEqual([]);
  } finally {
    warn.spy.mockRestore();
  }
});

// Usefulness: #2668 — a takeover prints one stale line before the unlink; no other test reads it.
test("a takeover prints the stale line once while the lock file still exists", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const pid = await deadPid();
  const stale = JSON.stringify({ pid, startedAt: "old" });
  await writeFile(lockFile, stale, "utf8");
  const atPrint = [];
  const warn = captureWarn(() =>
    atPrint.push(existsSync(lockFile) && readFileSync(lockFile, "utf8")),
  );

  try {
    await withStateLock(lockFile, async () => "ran");
    expect(warn.stale()).toEqual([
      `[agent-loop] warn: removing stale state lock (dead pid ${pid})`,
    ]);
    expect(atPrint).toEqual([stale]);
  } finally {
    warn.spy.mockRestore();
  }
});

// Usefulness: #2668 — a failed log write keeps acquisition and event; no other test fails it.
test("a stale line that fails to print keeps the acquisition and the removal event", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, await staleOwner(), "utf8");
  const onStaleRemoving = vi.fn();
  const warn = captureWarn(() => {
    throw new Error("stderr closed");
  });

  try {
    const release = await tryStateLock(lockFile, { onStaleRemoving });
    expect(release).not.toBeNull();
    expect(onStaleRemoving).toHaveBeenCalledOnce();
    await release();
  } finally {
    warn.spy.mockRestore();
  }
});

const ORPHAN_CLAIM = `state.lock.reap.${"a".repeat(64)}`;

// Usefulness: a changed orphan claim prints no line and stays; no other test covers the orphan confirm.
test("a changed orphan claim prints no orphan line and stays", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const claimFile = join(dir, ORPHAN_CLAIM);
  await writeFile(claimFile, await staleOwner(), "utf8");
  afterLockRead(claimFile, () => replaceWithLiveLock(claimFile));
  const warn = captureWarn();

  try {
    await withStateLock(lockFile, async () => "ran");
    expect(warn.stale()).toEqual([]);
    expect(await realFs.readFile(claimFile, "utf8")).toBe(LIVE_OWNER);
    expect(await readdir(dir)).toEqual([ORPHAN_CLAIM]);
  } finally {
    warn.spy.mockRestore();
  }
});

// Usefulness: a vanished orphan claim prints no line; no other test covers the orphan removal confirm.
test("a vanished orphan claim prints no orphan line", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const claimFile = join(dir, ORPHAN_CLAIM);
  await writeFile(claimFile, await staleOwner(), "utf8");
  afterLockRead(claimFile, () => rm(claimFile));
  const warn = captureWarn();

  try {
    await withStateLock(lockFile, async () => "ran");
    expect(warn.stale()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    warn.spy.mockRestore();
  }
});

// Usefulness: a real orphan removal prints one line before unlink; no other test pins the orphan line.
test("an orphan removal prints the orphan line once while the claim exists", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const claimFile = join(dir, ORPHAN_CLAIM);
  const pid = await deadPid();
  const stale = JSON.stringify({ pid, startedAt: "old" });
  await writeFile(claimFile, stale, "utf8");
  const atPrint = [];
  const warn = captureWarn(() =>
    atPrint.push(existsSync(claimFile) && readFileSync(claimFile, "utf8")),
  );

  try {
    await withStateLock(lockFile, async () => "ran");
    expect(warn.stale()).toEqual([
      `[agent-loop] warn: removing orphaned stale-removal claim (dead pid ${pid})`,
    ]);
    expect(atPrint).toEqual([stale]);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    warn.spy.mockRestore();
  }
});

// Usefulness: a failed orphan log write still removes the claim and keeps the acquisition; no other test covers it.
test("an orphan line write that throws still removes the claim", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const claimFile = join(dir, ORPHAN_CLAIM);
  await writeFile(claimFile, await staleOwner(), "utf8");
  const warn = captureWarn(() => {
    throw new Error("stderr closed");
  });

  try {
    await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
    expect(existsSync(claimFile)).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    warn.spy.mockRestore();
  }
});

// Usefulness: verifies a failed re-read of the lock during the stale removal keeps a new owner's live lock and leaks no file: an unreadable lock is never treated as the stale one (#363).
test("a lock that cannot be re-read during stale removal is kept", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, await staleOwner(), "utf8");
  afterLockRead(lockFile, async () => {
    await replaceWithLiveLock(lockFile);
    failNextRead(lockFile, "EPERM", "EPERM: operation not permitted");
  });
  const fn = vi.fn(async () => "ran");

  await expect(withStateLock(lockFile, fn)).rejects.toThrow(/locked by a live process/);

  expect(fn).not.toHaveBeenCalled();
  expect(await realFs.readFile(lockFile, "utf8")).toBe(LIVE_OWNER);
  expect(await readdir(dir)).toEqual(["state.lock"]);
});

// Usefulness: verifies a stale-removal claim left by a crashed process (dead pid) does not block later takeovers of a stale lock (#363).
test("a dead process's stale-removal claim is taken over", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeDeadClaims(lockFile, await staleOwner(), 1);

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");

  expect(await readdir(dir)).toEqual([]);
});

// Usefulness: verifies a stale lock is left in place while a live process holds the stale-removal claim, so two contenders never remove it at once (#363).
test("a live process's stale-removal claim blocks the takeover", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const stale = await staleOwner();
  const claimFile = await learnNextClaim(lockFile, stale, []);
  await writeFile(lockFile, stale, "utf8");
  await writeFile(claimFile, LIVE_OWNER, "utf8");
  const fn = vi.fn(async () => "ran");

  await expect(withStateLock(lockFile, fn)).rejects.toThrow(/locked by a live process/);

  expect(fn).not.toHaveBeenCalled();
  expect(await realFs.readFile(lockFile, "utf8")).toBe(stale);
});

// Usefulness: verifies two contenders never both act as reaper after a dead claim: the one that loses the takeover exits as busy and never removes the live lock a new owner creates (#363).
test("a dead claim that another contender took over is not taken over again", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const stale = await staleOwner();
  const claimFile = await writeDeadClaims(lockFile, stale, 1);
  let claimTaken = false;
  let lockReplaced = false;
  vi.mocked(readFile).mockImplementation(async (file, ...rest) => {
    const text = await realFs.readFile(file, ...rest);
    if (file === claimFile && !claimTaken) {
      // Another contender takes over the dead claim right after this one read it.
      claimTaken = true;
      await rm(claimFile);
      await writeFile(claimFile, LIVE_OWNER, "utf8");
    } else if (file === lockFile && claimTaken && !lockReplaced) {
      // That contender finishes: the stale lock goes and a new owner takes its place.
      lockReplaced = true;
      await replaceWithLiveLock(lockFile);
    }
    return text;
  });
  const fn = vi.fn(async () => "ran");

  await expect(withStateLock(lockFile, fn)).rejects.toThrow(/locked by a live process/);

  expect(fn).not.toHaveBeenCalled();
  expect([stale, LIVE_OWNER]).toContain(await realFs.readFile(lockFile, "utf8"));
  expect((await readdir(dir)).sort()).toEqual(["state.lock", basename(claimFile)]);
});

// Usefulness: verifies a dead claim that guards another dead claim is removed through its own claim, so a takeover still succeeds after two crashed processes (#363).
test("a chain of dead claims is removed and the lock is acquired", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeDeadClaims(lockFile, await staleOwner(), 2);

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");

  expect(await readdir(dir)).toEqual([]);
});

// Usefulness: verifies a chain of dead claims deeper than the bound fails closed and leaves the stale lock in place instead of looping (#363).
test("a chain of dead claims deeper than the bound fails closed", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeDeadClaims(lockFile, await staleOwner(), 3);
  const before = await readdir(dir);
  const fn = vi.fn(async () => "ran");

  await expect(withStateLock(lockFile, fn)).rejects.toThrow(/nested too deep/);

  expect(fn).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual(before);
});

// Usefulness: verifies a new owner whose pid and start time equal the stale owner's is not mistaken for the stale lock and removed, because each acquisition writes distinct content (#363).
test("a new owner with the stale owner's pid and start time survives the takeover", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  vi.useFakeTimers({ toFake: ["Date"] });
  const startedAt = new Date().toISOString();
  const stale = JSON.stringify({ pid: process.pid, startedAt });
  await writeFile(lockFile, stale, "utf8");
  // The stale owner's pid reads dead once, then belongs to a live process again.
  const kill = vi.spyOn(process, "kill");
  kill.mockImplementationOnce(() => {
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let holder;
  afterLockRead(lockFile, async () => {
    await rm(lockFile);
    holder = withStateLock(lockFile, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
  });
  const fn = vi.fn(async () => "ran");

  try {
    await expect(withStateLock(lockFile, fn)).rejects.toThrow(/locked by a live process/);

    expect(fn).not.toHaveBeenCalled();
    const held = await realFs.readFile(lockFile, "utf8");
    expect(JSON.parse(held)).toMatchObject({ pid: process.pid, startedAt });
    expect(held).not.toBe(stale);
  } finally {
    release.resolve();
    await holder;
    kill.mockRestore();
    vi.useRealTimers();
  }
});

// Usefulness: verifies a stale lock whose content is the text "null" and a stale lock with other unparseable content are guarded by different claims, so a live claim on one never blocks the takeover of the other (#363).
test("stale locks with distinct content do not share a claim", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const nullClaim = await learnNextClaim(lockFile, "null", [], { aged: true });
  await writeFile(lockFile, "unreadable", "utf8");
  await ageFile(lockFile);
  await writeFile(nullClaim, LIVE_OWNER, "utf8");

  await expect(withStateLock(lockFile, async () => "ran")).resolves.toBe("ran");
});

// Usefulness: verifies a lock that cannot be read is never taken over, because its owner cannot be identified, so the contender exits as busy and removes nothing (#452).
test("a lock that cannot be read is not taken over", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  await writeFile(lockFile, "unreadable", "utf8");
  vi.mocked(readFile).mockImplementation(async (file, ...rest) => {
    if (file === lockFile) {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return await realFs.readFile(file, ...rest);
  });
  const fn = vi.fn(async () => "ran");

  await expect(withStateLock(lockFile, fn)).rejects.toThrow(/not readable yet/);

  expect(fn).not.toHaveBeenCalled();
  expect(await realFs.readFile(lockFile, "utf8")).toBe("unreadable");
});

// Usefulness: verifies the claim name for a given stale lock never changes across versions, so a claim that an earlier version wrote is still found and honored (#446).
test("the claim file name for a stale lock is stable across versions", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const stale = JSON.stringify({ pid: 999999999, startedAt: "old" });

  const claimFile = await learnNextClaim(lockFile, stale, []);

  expect(basename(claimFile)).toBe(
    "state.lock.reap.88057746166664f02d34a2d246009f3d041890d2411f13b2ed48b9a9db7a4fdc",
  );
});

/** Fails the second read of `file` with `code`; other reads pass through. */
function failSecondRead(file, code, message) {
  let reads = 0;
  vi.mocked(readFile).mockImplementation(async (path, ...rest) => {
    if (path === file) {
      reads += 1;
      if (reads === 2) throw Object.assign(new Error(message), { code });
    }
    return await realFs.readFile(path, ...rest);
  });
}

// Usefulness: acceptance (#2268) — a transient sharing failure on the guarded re-read must keep
// the base result of true, so batch recovery and every other shared caller see no change.
// In process: the owner read succeeds and the second read of the lock fails with EBUSY.
test("a guarded re-read failure keeps releaseOwnedLock at true", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const release = await tryStateLock(lockFile, { label: "State", noun: "state" });
  expect(release).not.toBeNull();
  failSecondRead(lockFile, "EBUSY", "sharing violation");

  expect(await releaseOwnedLock(lockFile, release.nonce, { label: "State" })).toBe(true);
  expect(await readFile(lockFile, "utf8")).toContain(release.nonce);
});

// Usefulness: acceptance (#2268) — a claim cleanup that throws after the lock file was removed
// still reports the removal and keeps the base throw, so the release outcome is not lost.
// In process: the second rm, the claim cleanup, fails with EBUSY.
test("a claim cleanup failure reports the removed lock and still throws", async () => {
  const dir = await tempDir();
  const lockFile = join(dir, "state.lock");
  const release = await tryStateLock(lockFile, { label: "State", noun: "state" });
  expect(release).not.toBeNull();
  const outcomes = [];
  const claimFile = /\.reap\.[0-9a-f]{64}$/;
  vi.mocked(rm).mockImplementation(async (path, ...rest) => {
    if (typeof path === "string" && claimFile.test(path)) {
      throw Object.assign(new Error("claim cleanup EBUSY"), { code: "EBUSY" });
    }
    return await realFs.rm(path, ...rest);
  });

  await expect(
    releaseOwnedLock(lockFile, release.nonce, {
      label: "State",
      onOutcome: (outcome) => outcomes.push(outcome),
    }),
  ).rejects.toThrow(/claim cleanup EBUSY/);
  expect(outcomes).toEqual([{ status: "removed" }]);
  await expect(readFile(lockFile, "utf8")).rejects.toThrow();
});
