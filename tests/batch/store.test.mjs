import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";

// The write and removal spies show what a claim path attempts. The mock applies to the whole
// module, and every other file system call stays the real one.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readFile: vi.fn(async (...args) => await actual.readFile(...args)),
    writeFile: vi.fn(async (...args) => await actual.writeFile(...args)),
    rm: vi.fn(async (...args) => await actual.rm(...args)),
  };
});
import {
  acquireClaim,
  batchPaths,
  createBatchStore,
  listBatches,
  readLoop,
  readManifest,
  readStoreText,
  releaseClaim,
  releaseOwnClaim,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
import { removePath } from "../fs-helpers.mjs";

const REPO = "C:\\work\\repo";
const REPO_KEY = "abcabcabcabc";

async function tempRoot() {
  return mkdtemp(join(tmpdir(), "batch-store-"));
}

function manifest(id, issues = [1, 2]) {
  return {
    id,
    repo: REPO,
    createdAt: "2026-11-09T00:00:00.000Z",
    base: "main",
    workTreeRoot: "C:\\work\\repo-batch",
    issues,
    status: "running",
    settings: { loops: 1, maxSteps: 10 },
  };
}

function loop(issue) {
  return {
    issue,
    status: "queued",
    reason: null,
    attempts: 0,
    stepsUsed: 0,
    remainingSteps: 10,
    branch: `batch/x/${issue}`,
    workTree: null,
    transcript: null,
    log: null,
    pid: null,
    startTime: null,
    pr: null,
    cleanup: null,
  };
}

// Usefulness: a claim is an exclusive file that exactly one contender wins.
test("two claim acquisitions for one issue produce exactly one winner", async () => {
  const root = await tempRoot();
  try {
    const base = { batchId: "b1", issue: 7, repo: REPO, workTree: null, pid: process.pid };
    const [a, b] = await Promise.all([
      acquireClaim(root, REPO_KEY, 7, { ...base, batchId: "b1" }),
      acquireClaim(root, REPO_KEY, 7, { ...base, batchId: "b2" }),
    ]);
    expect([a.acquired, b.acquired].filter(Boolean)).toHaveLength(1);
    const winner = a.acquired ? a : b;
    const text = await readFile(batchPaths(root).claim(REPO_KEY, 7), "utf8");
    expect(JSON.parse(text).batchId).toBe(winner.record.batchId);
  } finally {
    await removePath(root);
  }
});

// Usefulness: an unparseable claim counts as held, so a partial write never frees the issue.
test("an unparseable claim counts as held", async () => {
  const root = await tempRoot();
  try {
    const file = batchPaths(root).claim(REPO_KEY, 7);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "{");
    const result = await acquireClaim(root, REPO_KEY, 7, { batchId: "b1", pid: 1 });
    expect(result.acquired).toBe(false);
    expect(result.held).toBe(true);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a dead owner's claim is taken over only when the caller proves it may, after
// re-reading the same content under the claim lock.
test("a stale claim is replaced only when the caller allows it", async () => {
  const root = await tempRoot();
  try {
    const file = batchPaths(root).claim(REPO_KEY, 8);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ batchId: "old", issue: 8, repo: REPO, pid: 2 ** 30, startTime: null }),
    );
    const refused = await acquireClaim(root, REPO_KEY, 8, { batchId: "new", pid: process.pid });
    expect(refused).toMatchObject({ acquired: false, stale: true, owner: "old" });
    const taken = await acquireClaim(
      root,
      REPO_KEY,
      8,
      { batchId: "new", pid: process.pid },
      {
        onStale: async (record) => record.batchId === "old",
      },
    );
    expect(taken.acquired).toBe(true);
  } finally {
    await removePath(root);
  }
});

// Usefulness: the stale removal re-checks the claim text, so a claim rewritten after the stale
// read is not deleted. Not redundant: it covers the read-to-remove race.
test("a claim that changes between the stale read and the removal stays", async () => {
  const root = await tempRoot();
  try {
    const file = batchPaths(root).claim(REPO_KEY, 11);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ batchId: "old", issue: 11, repo: REPO, pid: 2 ** 30, startTime: null }),
    );
    let first = true;
    const onStale = async () => {
      if (!first) return false;
      first = false;
      await writeFile(
        file,
        JSON.stringify({
          batchId: "newer",
          issue: 11,
          repo: REPO,
          pid: process.pid,
          startTime: null,
        }),
      );
      return true;
    };
    const result = await acquireClaim(
      root,
      REPO_KEY,
      11,
      { batchId: "new", pid: process.pid },
      { onStale },
    );
    expect(result.acquired).toBe(false);
    expect(JSON.parse(await readFile(file, "utf8")).batchId).toBe("newer");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a retry against an existing claim takes the read path and writes no claim file or
// temporary file. Not redundant: final bytes and mtime cannot show a transient temp write.
test("a retry of an existing claim writes nothing", async () => {
  const root = await tempRoot();
  try {
    const taken = await acquireClaim(root, REPO_KEY, 12, { batchId: "b1", pid: process.pid });
    expect(taken.acquired).toBe(true);
    const before = await readdir(batchPaths(root).claimDir(REPO_KEY));
    vi.mocked(writeFile).mockClear();
    const retry = await acquireClaim(root, REPO_KEY, 12, { batchId: "b2", pid: process.pid });
    expect(retry.acquired).toBe(false);
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
    expect(await readdir(batchPaths(root).claimDir(REPO_KEY))).toEqual(before);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a claim released between the pre-read snapshot and the held result is acquired,
// because the held result re-reads the same text first. Not redundant: it covers that race.
test("a release between the claim snapshot and the held result lets the acquisition win", async () => {
  const root = await tempRoot();
  try {
    const file = batchPaths(root).claim(REPO_KEY, 13);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ batchId: "old", issue: 13, repo: REPO, pid: 2 ** 30, startTime: null }),
    );
    const result = await acquireClaim(
      root,
      REPO_KEY,
      13,
      { batchId: "new", pid: process.pid },
      {
        onStale: async () => {
          await rm(file, { force: true });
          return false;
        },
      },
    );
    expect(result.acquired).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8")).batchId).toBe("new");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a reap in the last counted attempt must not end the acquisition when a rival
// acquires and releases; the uncounted fast path leaves both attempts of the acquisition loop.
test("a rival release after a reap leaves the challenger able to acquire", async () => {
  const root = await tempRoot();
  try {
    const file = batchPaths(root).claim(REPO_KEY, 14);
    await mkdir(join(file, ".."), { recursive: true });
    const dead = (batchId) =>
      JSON.stringify({ batchId, issue: 14, repo: REPO, pid: 2 ** 30, startTime: null });
    await writeFile(file, dead("old1"));
    let calls = 0;
    const result = await acquireClaim(
      root,
      REPO_KEY,
      14,
      { batchId: "new", pid: process.pid },
      {
        onStale: async () => {
          calls += 1;
          if (calls === 1) {
            await writeFile(file, dead("old2"));
            return false;
          }
          await acquireClaim(
            root,
            REPO_KEY,
            14,
            { batchId: "rival", pid: process.pid },
            { onStale: async () => true },
          );
          await releaseClaim(root, REPO_KEY, 14, { batchId: "rival" });
          return true;
        },
      },
    );
    expect(result.acquired).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8")).batchId).toBe("new");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a failed reap must propagate instead of letting the loop acquire a replacement.
// Not redundant: it fails if the fast path performs the removal and swallows its error.
test("a failed reap in the fast path propagates and acquires no replacement", async () => {
  const root = await tempRoot();
  try {
    const file = batchPaths(root).claim(REPO_KEY, 15);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ batchId: "old", issue: 15, repo: REPO, pid: 2 ** 30, startTime: null }),
    );
    const real = await vi.importActual("node:fs/promises");
    vi.mocked(rm).mockImplementation(async (target, options) => {
      if (target !== file) return await real.rm(target, options);
      await real.rm(target, options);
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    });
    try {
      await expect(
        acquireClaim(
          root,
          REPO_KEY,
          15,
          { batchId: "new", pid: process.pid },
          { onStale: async () => true },
        ),
      ).rejects.toMatchObject({ code: "EBUSY" });
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.mocked(rm).mockImplementation(async (...args) => await real.rm(...args));
    }
  } finally {
    await removePath(root);
  }
});

// Usefulness: releasing a claim that is not there is a no-op that writes nothing.
test("a no-op claim release writes nothing", async () => {
  const root = await tempRoot();
  try {
    const wrote = await releaseClaim(root, REPO_KEY, 9, { batchId: "b1" });
    expect(wrote).toBe(false);
    await expect(readdir(batchPaths(root).claims)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await removePath(root);
  }
});

// Usefulness: a claim of another batch is never released by this one.
test("a claim of another batch is kept", async () => {
  const root = await tempRoot();
  try {
    await acquireClaim(root, REPO_KEY, 10, { batchId: "b1", pid: process.pid });
    expect(await releaseClaim(root, REPO_KEY, 10, { batchId: "b2" })).toBe(false);
    expect((await readdir(batchPaths(root).claims)).length).toBeGreaterThan(0);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a status read sees the manifest and the loops with no write.
test("a batch store writes the manifest and one queued loop per issue", async () => {
  const root = await tempRoot();
  try {
    await createBatchStore(root, manifest("b1"), [loop(1), loop(2)]);
    const read = await readManifest(root, "b1");
    expect(read.issues).toEqual([1, 2]);
    expect((await readLoop(root, "b1", 1)).status).toBe("queued");
    expect((await listBatches(root)).map((entry) => entry.id)).toEqual(["b1"]);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a no-op checkpoint update leaves the file byte- and mtime-identical.
test("a checkpoint update with no change writes nothing", async () => {
  const root = await tempRoot();
  try {
    await createBatchStore(root, manifest("b1"), [loop(1)]);
    const file = batchPaths(root).loop("b1", 1);
    const before = await stat(file, { bigint: true });
    const wrote = await updateLoop(root, "b1", 1, () => undefined);
    const after = await stat(file, { bigint: true });
    expect(wrote).toBe(false);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(after.size).toBe(before.size);
    // A missing checkpoint names the item kind (issue #2832).
    await expect(updateLoop(root, "b1", "pr-5", () => undefined)).rejects.toThrow(
      "No loop checkpoint for pull request 5.",
    );
  } finally {
    await removePath(root);
  }
});

// Usefulness: recording a kept-edits flag that the checkpoint already holds writes nothing, so a
// repeated recovery is not a store write. Not redundant: it names the flag the refusal path sets.
test("a repeated kept-edits flag writes nothing", async () => {
  const root = await tempRoot();
  try {
    const kept = { ...loop(1), report: null, workerRefusalEditsKept: true };
    await createBatchStore(root, manifest("b1"), [kept]);
    const file = batchPaths(root).loop("b1", 1);
    const before = await stat(file, { bigint: true });
    const wrote = await updateLoop(root, "b1", 1, (value) => ({
      ...value,
      workerRefusalEditsKept: true,
    }));
    const after = await stat(file, { bigint: true });
    expect(wrote).toBe(false);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(after.size).toBe(before.size);
  } finally {
    await removePath(root);
  }
});

// Usefulness: the manifest is written only when a field changes.
test("a manifest update with no change writes nothing", async () => {
  const root = await tempRoot();
  try {
    await createBatchStore(root, manifest("b1"), [loop(1)]);
    const file = batchPaths(root).manifest("b1");
    const before = await stat(file, { bigint: true });
    expect(await updateManifest(root, "b1", (value) => value)).toBe(false);
    const after = await stat(file, { bigint: true });
    expect(after.mtimeNs).toBe(before.mtimeNs);
  } finally {
    await removePath(root);
  }
});

// Requirement: a claim lock message names the item kind (issue #2832).
// Usefulness: the busy error and the stale warning reach a person. Not redundant: no other case
// reads the name of the claim lock.
test.each([
  [7, "Issue claim", "issue claim"],
  ["pr-5", "Pull request claim", "pull request claim"],
  ["task-b", "Task claim", "task claim"],
])("the claim lock of item %s is named for its kind", async (item, label, noun) => {
  const root = await tempRoot();
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await acquireClaim(root, REPO_KEY, item, { batchId: "b1", pid: process.pid });
    const lock = `${batchPaths(root).claim(REPO_KEY, item)}.lock`;
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: "then" }));
    await expect(releaseOwnClaim(root, REPO_KEY, item, "b1")).rejects.toThrow(
      `${label} is locked by a live process (pid ${process.pid}, started then).`,
    );
    await writeFile(lock, JSON.stringify({ pid: 2 ** 30 }));
    expect(await releaseOwnClaim(root, REPO_KEY, item, "b1")).toBe(true);
    expect(warn.mock.calls.flat().join("\n")).toContain(`removing stale ${noun} lock (dead pid`);
  } finally {
    warn.mockRestore();
    await removePath(root);
  }
});

// Usefulness: the claims directory is a sibling of the batch directories, so a list skips it.
test("the batch list skips the claims directory", async () => {
  const root = await tempRoot();
  try {
    await createBatchStore(root, manifest("b1"), [loop(1)]);
    await acquireClaim(root, REPO_KEY, 1, { batchId: "b1", pid: process.pid });
    const ids = (await listBatches(root)).map((entry) => entry.id);
    expect(ids).toEqual(["b1"]);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a removal tombstone is not a batch, so the batch list skips it (ADR 0205).
test("the batch list skips a removal tombstone", async () => {
  const root = await tempRoot();
  try {
    await createBatchStore(root, manifest("b1"), [loop(1)]);
    const tombstone = join(batchPaths(root).root, ".remove-b1");
    await mkdir(tombstone, { recursive: true });
    await writeFile(join(tombstone, "batch.json"), `${JSON.stringify(manifest("b1"), null, 2)}\n`);
    const ids = (await listBatches(root)).map((entry) => entry.id);
    expect(ids).toEqual(["b1"]);
  } finally {
    await removePath(root);
  }
}); // Usefulness: a failed update does not poison the in-process chain and leaves no unhandled
// rejection for the next update.
test("a failed checkpoint update does not break the next update", async () => {
  const root = await tempRoot();
  try {
    await createBatchStore(root, manifest("b1"), [loop(1)]);
    await expect(
      updateLoop(root, "b1", 1, () => {
        throw new Error("writer failed");
      }),
    ).rejects.toThrow("writer failed");
    const wrote = await updateLoop(root, "b1", 1, (value) => ({
      ...value,
      attempts: value.attempts + 1,
    }));
    expect(wrote).toBe(true);
    expect((await readLoop(root, "b1", 1)).attempts).toBe(1);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a one-time sharing failure on a store read is retried, so a control or checkpoint
// read survives it. Not redundant: the other cases cover writes and removals only.
test("a one-time EPERM on a store read returns the content", async () => {
  const root = await tempRoot();
  try {
    const file = join(root, "control.json");
    await writeFile(file, '{"kind":"stop"}');
    const real = await vi.importActual("node:fs/promises");
    let failed = false;
    vi.mocked(readFile).mockImplementation(async (target, ...args) => {
      if (!failed && target === file) {
        failed = true;
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      }
      return await real.readFile(target, ...args);
    });
    try {
      expect(await readStoreText(file)).toBe('{"kind":"stop"}');
      expect(failed).toBe(true);
    } finally {
      vi.mocked(readFile).mockImplementation(async (...args) => await real.readFile(...args));
    }
  } finally {
    await removePath(root);
  }
});

// Usefulness: a sharing failure that lasts past the retry schedule is rethrown, never read as a
// missing file, so the batch ends with the error instead of skipping the request.
test("a persistent EPERM on a store read is rethrown", async () => {
  const real = await vi.importActual("node:fs/promises");
  vi.mocked(readFile).mockImplementation(async () => {
    throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
  });
  try {
    await expect(readStoreText("C:\\work\\repo\\control.json")).rejects.toMatchObject({
      code: "EPERM",
    });
  } finally {
    vi.mocked(readFile).mockImplementation(async (...args) => await real.readFile(...args));
  }
});

// Usefulness: a missing store file reads as null on one attempt, so ENOENT costs no retry wait.
test("a missing store file reads as null with one attempt", async () => {
  const root = await tempRoot();
  try {
    vi.mocked(readFile).mockClear();
    expect(await readStoreText(join(root, "absent.json"))).toBeNull();
    expect(vi.mocked(readFile)).toHaveBeenCalledTimes(1);
  } finally {
    await removePath(root);
  }
});
