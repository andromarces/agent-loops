import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { execa } from "execa";
import {
  diffMainWorkTree,
  readMainWorkTree,
} from "../../../src/lib/evidence/main-work-tree-change.mjs";
import { removePath } from "../../fs-helpers.mjs";
import { copyLinkedWorkTree, createLinkedWorkTree } from "../../git-helpers.mjs";

// Arms one remote default ref move or one classification fault.
const race = vi.hoisted(() => ({
  arm: false,
  calls: 0,
  ref: null,
  sha: null,
  fault: null,
}));

// Releases the slow cancellation of a stalled read.
const hold = vi.hoisted(() => {
  let release;
  let gate;
  const open = () => {
    gate = new Promise((resolve) => {
      release = resolve;
    });
  };
  open();
  return {
    wait: () => gate,
    release: () => release(),
    reset: open,
  };
});

vi.mock("../../../src/lib/git-read.mjs", async (importOriginal) => {
  const real = await importOriginal();
  const readsDefaultRef = (args) =>
    args[0] === "symbolic-ref" && args[2] === "refs/remotes/origin/HEAD";
  return {
    ...real,
    gitRead: async (cwd, args, options) => {
      if (race.arm && readsDefaultRef(args) && ++race.calls === 2) {
        execFileSync("git", ["update-ref", race.ref, race.sha], { cwd });
      }
      if (race.fault === "throw" && readsDefaultRef(args)) {
        throw new Error("read failed");
      }
      if (race.fault === "slow-cancel" && args[0] === "merge-base") {
        return new Promise((_, reject) => {
          const finish = () => reject(options.signal.reason ?? new Error("aborted"));
          if (options.signal?.aborted) hold.wait().then(finish);
          else
            options.signal?.addEventListener("abort", () => hold.wait().then(finish), {
              once: true,
            });
        });
      }
      if (race.fault === "malformed" && readsDefaultRef(args)) {
        return { exitCode: 0, stdout: "not-a-ref\n", stderr: "" };
      }
      if (race.fault === "range" && args[0] === "log") {
        throw new Error("range read failed");
      }
      return real.gitRead(cwd, args, options);
    },
  };
});

let tree;
let template;

// Process: the shared pair is seeded once, with real commits, and each case copies it. The commits
// and refs that a case writes, and the reads that follow, stay real, because the change report must
// match Git.
beforeAll(async () => {
  template = await createLinkedWorkTree({
    seed: async (main) => {
      await writeFile(join(main, "init.txt"), "second\n");
      await execa("git", ["commit", "-am", "second"], { cwd: main });
      await execa("git", ["branch", "other"], { cwd: main });
      await execa("git", ["reset", "--hard", "HEAD~1"], { cwd: main });
      const branch = (await execa("git", ["symbolic-ref", "--short", "HEAD"], { cwd: main }))
        .stdout;
      const head = (await execa("git", ["rev-parse", "HEAD"], { cwd: main })).stdout;
      await execa("git", ["remote", "add", "origin", "."], { cwd: main });
      await execa("git", ["update-ref", `refs/remotes/origin/${branch}`, head], { cwd: main });
      await execa(
        "git",
        ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`],
        {
          cwd: main,
        },
      );
    },
  });
});
afterAll(async () => {
  if (template) await removePath(template.base);
});
beforeEach(async () => {
  tree = await copyLinkedWorkTree(template);
});
afterEach(async () => {
  race.arm = false;
  race.calls = 0;
  race.fault = null;
  hold.release();
  hold.reset();
  await removePath(tree.base);
});

const git = async (...args) => (await execa("git", args, { cwd: tree.main })).stdout;

/** Fast-forwards the main work tree and moves the remote default ref to its new head. */
const forwardMain = async () => {
  await writeFile(join(tree.main, "init.txt"), "forwarded\n");
  await execa("git", ["commit", "-am", "forwarded"], { cwd: tree.main });
  const head = await git("rev-parse", "HEAD");
  const ref = await git("symbolic-ref", "refs/remotes/origin/HEAD");
  await execa("git", ["update-ref", ref, head], { cwd: tree.main });
  return head;
};

// Usefulness: verifies the shared branch read keeps a null branch for a detached main work tree (#1889).
test("a detached main work tree reports a null branch", async () => {
  await execa("git", ["checkout", "--detach"], { cwd: tree.main });

  const state = await readMainWorkTree(tree.linked);

  expect(state).not.toBeNull();
  expect(state.branch).toBeNull();
});

// Usefulness: verifies a remote default ref that moves during the read keeps the path report (issue #1485).
test("a remote default ref that moves during the read keeps the change report", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  await forwardMain();
  race.ref = await git("symbolic-ref", "refs/remotes/origin/HEAD");
  race.sha = await git("rev-parse", "other");
  race.calls = 0;
  race.arm = true;

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.fastForward).toBeNull();
  expect(after.commitPaths).toEqual(["init.txt"]);
});

// Usefulness: verifies the commit range names both sides of a rename (issue #2292). The endpoint
// diff names the new path only, so a dirty entry at the old path would miss the overlap.
test("a renamed commit path reports both sides of the rename", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  await execa("git", ["mv", "init.txt", "moved.txt"], { cwd: tree.main });
  await execa("git", ["commit", "-m", "rename"], { cwd: tree.main });
  const head = await git("rev-parse", "HEAD");
  const ref = await git("symbolic-ref", "refs/remotes/origin/HEAD");
  await execa("git", ["update-ref", ref, head], { cwd: tree.main });

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.commitPaths).toEqual(["moved.txt"]);
  expect(after.overlapPaths).toEqual(["init.txt", "moved.txt"]);
});

// Usefulness: verifies the commit range keeps a path that a later commit reverts (issue #2292).
// The endpoint diff is empty, so a range read is the only source of the overlap.
test("a reverted commit path stays in the range report", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  await writeFile(join(tree.main, "init.txt"), "changed\n");
  await execa("git", ["commit", "-am", "change"], { cwd: tree.main });
  await execa("git", ["revert", "--no-edit", "HEAD"], { cwd: tree.main });
  const head = await git("rev-parse", "HEAD");
  const ref = await git("symbolic-ref", "refs/remotes/origin/HEAD");
  await execa("git", ["update-ref", ref, head], { cwd: tree.main });

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.commitPaths).toEqual([]);
  expect(after.overlapPaths).toEqual(["init.txt"]);
});

// Usefulness: verifies a range read failure still keeps the endpoint paths and blocks the
// fast-forward (issue #2292).
test("a failed overlap read keeps the endpoint paths and blocks the fast-forward", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  await forwardMain();
  race.fault = "range";

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.fastForward).toBeNull();
  expect(after.commitPaths).toEqual(["init.txt"]);
  expect(after.overlapPaths).toBeNull();
});

// Usefulness: verifies a merge's first-parent delta and the range across a revert stay in the
// overlap report (issue #2292). Only the merge introduces init.txt; the revert restores it.
test("a merge-only edit and revert stays in the overlap report", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  const branch = await git("symbolic-ref", "--short", "HEAD");
  await execa("git", ["checkout", "-b", "side"], { cwd: tree.main });
  await writeFile(join(tree.main, "side.txt"), "side\n");
  await execa("git", ["add", "side.txt"], { cwd: tree.main });
  await execa("git", ["commit", "-m", "side"], { cwd: tree.main });
  await execa("git", ["checkout", branch], { cwd: tree.main });
  await execa("git", ["merge", "--no-ff", "--no-commit", "side"], { cwd: tree.main });
  await writeFile(join(tree.main, "init.txt"), "merge edit\n");
  await execa("git", ["add", "init.txt"], { cwd: tree.main });
  await execa("git", ["commit", "-m", "merge"], { cwd: tree.main });
  const mergeHead = await git("rev-parse", "HEAD");
  const ref = await git("symbolic-ref", "refs/remotes/origin/HEAD");
  await execa("git", ["update-ref", ref, mergeHead], { cwd: tree.main });

  const afterMerge = await readMainWorkTree(tree.linked, { since: before });
  expect(afterMerge).not.toBeNull();
  expect(afterMerge.overlapPaths).toContain("init.txt");

  await execa("git", ["revert", "--no-edit", "-m", "1", "HEAD"], { cwd: tree.main });
  const head = await git("rev-parse", "HEAD");
  await execa("git", ["update-ref", ref, head], { cwd: tree.main });

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.commitPaths).toEqual([]);
  expect(after.overlapPaths).toEqual(["init.txt", "side.txt"]);
});

// Usefulness: verifies a local rename keeps its source path for overlap with the commit range
// (issue #2292). The upstream change and revert leave the endpoint tree unchanged.
test("a local rename keeps its source path for overlap", async () => {
  await execa("git", ["mv", "init.txt", "moved.txt"], { cwd: tree.main });
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  const branch = await git("symbolic-ref", "--short", "HEAD");
  const base = await git("rev-parse", "HEAD");
  const baseTree = await git("rev-parse", "HEAD^{tree}");
  const env = { ...process.env, GIT_INDEX_FILE: join(tree.base, "probe-index") };
  await execa("git", ["read-tree", base], { cwd: tree.main, env });
  const blob = (
    await execa("git", ["hash-object", "-w", "--stdin"], { cwd: tree.main, input: "changed\n" })
  ).stdout;
  await execa("git", ["update-index", "--cacheinfo", `100644,${blob},init.txt`], {
    cwd: tree.main,
    env,
  });
  const changedTree = (await execa("git", ["write-tree"], { cwd: tree.main, env })).stdout;
  const change = (
    await execa("git", ["commit-tree", changedTree, "-p", base, "-m", "change"], {
      cwd: tree.main,
    })
  ).stdout;
  const revert = (
    await execa("git", ["commit-tree", baseTree, "-p", change, "-m", "revert"], {
      cwd: tree.main,
    })
  ).stdout;
  await execa("git", ["update-ref", `refs/heads/${branch}`, revert], { cwd: tree.main });
  const ref = await git("symbolic-ref", "refs/remotes/origin/HEAD");
  await execa("git", ["update-ref", ref, revert], { cwd: tree.main });

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.overlapPaths).toEqual(["init.txt"]);
  expect(after.fastForward).toBeNull();
  expect(after.fastForwardBlockedPaths).toEqual(["moved.txt"]);
  expect(diffMainWorkTree(before, after)).toEqual(["moved.txt"]);
});

// Usefulness: verifies a merge on a side branch contributes its first-parent delta even when the
// top-level merge ignores the side branch (issue #2292).
test("a side-branch merge keeps its first-parent delta in the overlap report", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  const branch = await git("symbolic-ref", "--short", "HEAD");
  await execa("git", ["checkout", "-b", "topic"], { cwd: tree.main });
  await writeFile(join(tree.main, "topic.txt"), "topic\n");
  await execa("git", ["add", "topic.txt"], { cwd: tree.main });
  await execa("git", ["commit", "-m", "topic"], { cwd: tree.main });
  await execa("git", ["checkout", branch], { cwd: tree.main });
  await execa("git", ["checkout", "-b", "side"], { cwd: tree.main });
  await execa("git", ["merge", "--no-ff", "--no-commit", "topic"], { cwd: tree.main });
  await writeFile(join(tree.main, "evil.txt"), "evil\n");
  await execa("git", ["add", "evil.txt"], { cwd: tree.main });
  await execa("git", ["commit", "-m", "side merge"], { cwd: tree.main });
  await execa("git", ["checkout", branch], { cwd: tree.main });
  await execa("git", ["merge", "--no-ff", "-s", "ours", "-m", "ignore side", "side"], {
    cwd: tree.main,
  });
  const head = await git("rev-parse", "HEAD");
  const ref = await git("symbolic-ref", "refs/remotes/origin/HEAD");
  await execa("git", ["update-ref", ref, head], { cwd: tree.main });

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.overlapPaths).toContain("evil.txt");
});

// Usefulness: verifies a timed-out check returns at its bound without awaiting slow cleanup (issue #1485).
test("a timed-out fast-forward check returns before its slow cleanup settles", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  await forwardMain();
  race.fault = "slow-cancel";

  const started = performance.now();
  let after;
  try {
    after = await Promise.race([
      readMainWorkTree(tree.linked, { since: before, deadlineMs: 2_000 }),
      new Promise((resolve) => setTimeout(() => resolve("late"), 3_000)),
    ]);
  } finally {
    hold.release();
  }
  const elapsed = performance.now() - started;

  expect(after).not.toBe("late");
  expect(elapsed).toBeLessThan(3_000);
  expect(after).not.toBeNull();
  expect(after.fastForward).toBeNull();
  expect(after.commitPaths).toEqual(["init.txt"]);
});

// Usefulness: verifies a thrown classification read keeps the completed path report (issue #1485).
test("a fast-forward read that throws keeps the change report", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  await forwardMain();
  race.fault = "throw";

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.fastForward).toBeNull();
  expect(after.commitPaths).toEqual(["init.txt"]);
});

// Usefulness: verifies a malformed remote ref keeps the completed path report (issue #1485).
test("a malformed remote default ref keeps the change report", async () => {
  const before = await readMainWorkTree(tree.linked);
  expect(before).not.toBeNull();
  await forwardMain();
  race.fault = "malformed";

  const after = await readMainWorkTree(tree.linked, { since: before });

  expect(after).not.toBeNull();
  expect(after.fastForward).toBeNull();
  expect(after.commitPaths).toEqual(["init.txt"]);
});
