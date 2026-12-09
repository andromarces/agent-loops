import { cp, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { execa } from "execa";
import {
  branchCheckedOutElsewhere,
  createPrWorkTree,
  gitOrThrow,
  identityEqual,
  pathIdentity,
  planPrWorkTree,
  removeDirectoryTree,
  removeDirectoryWithoutLinks,
} from "../../src/batch/git.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

// Usefulness: a refusal that discovers a real file changes nothing, including a link beside it.
test("a refused remainder removal keeps every entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-git-"));
  try {
    const target = join(root, "tree");
    await mkdir(join(target, "nested"), { recursive: true });
    await symlink(
      root,
      join(target, "nested", "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await writeFile(join(target, "nested", "real.txt"), "kept\n");
    const identity = await pathIdentity(target);
    const result = await removeDirectoryWithoutLinks(target, identity);
    expect(result.removed).toBe(false);
    expect(result.reason).toContain("real file");
    expect((await pathIdentity(join(target, "nested", "link")))?.dev).toBeDefined();
    expect(await pathIdentity(join(target, "nested", "real.txt"))).not.toBe(null);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a store removal deletes real files and nested folders, and unlinks a link without
// following it, so a store link cannot delete an outside directory (ADR 0205).
test("a store removal deletes files and never follows a link", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-git-store-"));
  try {
    const target = join(root, "tree");
    const outside = join(root, "outside");
    await mkdir(join(target, "logs"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(target, "batch.json"), "{}\n");
    await writeFile(join(target, "logs", "issue-1.1.log"), "log\n");
    await writeFile(join(outside, "keep.txt"), "kept\n");
    await symlink(
      outside,
      join(target, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const identity = await pathIdentity(target);
    const result = await removeDirectoryTree(target, identity);
    expect(result.removed).toBe(true);
    expect(await pathIdentity(target)).toBe(null);
    expect(await pathIdentity(join(outside, "keep.txt"))).not.toBe(null);
  } finally {
    await removePath(root);
  }
});

// Usefulness: device and inode compare as bigint values beyond the safe integer range.
test("device and inode compare without losing precision", () => {
  expect(
    identityEqual(
      { dev: 9007199254740993n, ino: 9007199254740995n },
      { dev: "9007199254740993", ino: "9007199254740995" },
    ),
  ).toBe(true);
  expect(
    identityEqual(
      { dev: 9007199254740993n, ino: 9007199254740995n },
      { dev: "9007199254740992", ino: "9007199254740995" },
    ),
  ).toBe(false);
});

const scenarioDirs = [];
const scenarios = {};

async function copySeed(seed) {
  const repo = await mkdtemp(join(tmpdir(), "batch-pr-repo-"));
  scenarioDirs.push(repo);
  await cp(seed, repo, { recursive: true });
  return repo;
}

async function scenarioRepo(seed, run) {
  const repo = await copySeed(seed);
  const root = await mkdtemp(join(tmpdir(), "batch-pr-work-"));
  scenarioDirs.push(root);
  return run(repo, root);
}

async function codeOf(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.message ?? String(err);
  }
}

/** Every ref of the repository and its commit, so a leftover temporary ref changes the text. */
async function refSnapshot(repo) {
  const listed = await execa("git", ["for-each-ref", "--format=%(refname) %(objectname)"], {
    cwd: repo,
  });
  return listed.stdout;
}

/** A Git runner that runs a competing fetch after a fetch and before the next Git read. */
function interleavedFetch(repo, observed) {
  return async (args, cwd) => {
    const stdout = await gitOrThrow(args, cwd);
    if (args[0] === "fetch") {
      await execa("git", ["fetch", "origin", "refs/heads/main"], { cwd: repo });
      observed.movedTo = (
        await execa("git", ["rev-parse", "FETCH_HEAD"], { cwd: repo })
      ).stdout.trim();
    }
    return stdout;
  };
}

// One shared setup builds the seed repository and runs every Git scenario once. Each scenario has
// its own copy and branch, and the tests below only assert on the recorded result.
beforeAll(async () => {
  const seed = await createTempRepo();
  const remote = await mkdtemp(join(tmpdir(), "batch-pr-remote-"));
  scenarioDirs.push(seed, remote);
  await execa("git", ["init", "--bare"], { cwd: remote });
  await execa("git", ["remote", "add", "origin", remote], { cwd: seed });
  const mainHead = (await execa("git", ["rev-parse", "HEAD"], { cwd: seed })).stdout.trim();
  await execa("git", ["push", "-u", "origin", "HEAD:refs/heads/main"], { cwd: seed });
  await execa("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: remote });
  await execa("git", ["checkout", "-b", "feature-a"], { cwd: seed });
  await writeFile(join(seed, "feature.txt"), "one\n");
  await execa("git", ["add", "feature.txt"], { cwd: seed });
  await execa("git", ["commit", "-m", "feature one"], { cwd: seed });
  const headA = (await execa("git", ["rev-parse", "HEAD"], { cwd: seed })).stdout.trim();
  await execa("git", ["push", "-u", "origin", "feature-a"], { cwd: seed });
  await execa("git", ["branch", "feature-ff", mainHead], { cwd: seed });
  const other = await mkdtemp(join(tmpdir(), "batch-pr-other-"));
  scenarioDirs.push(other);
  await execa("git", ["clone", remote, other]);
  await execa("git", ["config", "user.name", "Tester"], { cwd: other });
  await execa("git", ["config", "user.email", "test@example.com"], { cwd: other });
  await execa("git", ["checkout", "-b", "feature-b"], { cwd: other });
  await writeFile(join(other, "remote-only.txt"), "remote\n");
  await execa("git", ["add", "remote-only.txt"], { cwd: other });
  await execa("git", ["commit", "-m", "remote only"], { cwd: other });
  const headB = (await execa("git", ["rev-parse", "HEAD"], { cwd: other })).stdout.trim();
  await execa("git", ["push", "origin", "feature-b"], { cwd: other });
  for (const [number, sha] of [
    [1, headA],
    [2, headB],
    [3, headA],
    [4, headA],
    [5, headA],
  ]) {
    await execa("git", ["update-ref", `refs/pull/${number}/head`, sha], { cwd: remote });
  }

  scenarios.diverged = await scenarioRepo(seed, async (repo, root) => {
    await execa("git", ["checkout", "-b", "feature-div", mainHead], { cwd: repo });
    await writeFile(join(repo, "local.txt"), "unpushed\n");
    await execa("git", ["add", "local.txt"], { cwd: repo });
    await execa("git", ["commit", "-m", "local only"], { cwd: repo });
    const local = (await execa("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
    await execa("git", ["checkout", "feature-a"], { cwd: repo });
    const code = await codeOf(() =>
      createPrWorkTree({
        repo,
        workTree: join(root, "pr-1"),
        branch: "feature-div",
        head: headA,
        number: 1,
      }),
    );
    const after = (await execa("git", ["rev-parse", "feature-div"], { cwd: repo })).stdout.trim();
    return { code, local, after };
  });

  scenarios.fetched = await scenarioRepo(seed, async (repo, root) => {
    const present = await execa("git", ["cat-file", "-e", headB], { cwd: repo }).then(
      () => true,
      () => false,
    );
    const tree = await createPrWorkTree({
      repo,
      workTree: join(root, "pr-2"),
      branch: "feature-b",
      head: headB,
      number: 2,
    });
    const checkedOut = (
      await execa("git", ["rev-parse", "HEAD"], { cwd: tree.path })
    ).stdout.trim();
    const branch = (
      await execa("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: tree.path })
    ).stdout.trim();
    return { present, checkedOut, branch, head: headB };
  });

  scenarios.moved = await scenarioRepo(seed, async (repo, root) => ({
    code: await codeOf(() =>
      createPrWorkTree({
        repo,
        workTree: join(root, "pr-3"),
        branch: "feature-a",
        head: mainHead,
        number: 3,
      }),
    ),
  }));

  scenarios.fastForward = await scenarioRepo(seed, async (repo, root) => {
    const tree = await createPrWorkTree({
      repo,
      workTree: join(root, "pr-5"),
      branch: "feature-ff",
      head: headA,
      number: 5,
    });
    return {
      head: (await execa("git", ["rev-parse", "HEAD"], { cwd: tree.path })).stdout.trim(),
      expected: headA,
    };
  });

  scenarios.checkedOut = await scenarioRepo(seed, async (repo, root) => ({
    code: await codeOf(() =>
      createPrWorkTree({
        repo,
        workTree: join(root, "pr-1"),
        branch: "feature-a",
        head: headA,
        number: 1,
      }),
    ),
  }));

  scenarios.pushed = await scenarioRepo(seed, async (repo, root) => {
    const tree = await createPrWorkTree({
      repo,
      workTree: join(root, "pr-4"),
      branch: "feature-push",
      head: headA,
      number: 4,
    });
    await writeFile(join(tree.path, "correction.txt"), "corrected\n");
    await execa("git", ["add", "correction.txt"], { cwd: tree.path });
    await execa("git", ["commit", "-m", "correction"], { cwd: tree.path });
    const corrected = (await execa("git", ["rev-parse", "HEAD"], { cwd: tree.path })).stdout.trim();
    await execa("git", ["push", "-u", "origin", "feature-push"], { cwd: tree.path });
    const remoteHead = (
      await execa("git", ["rev-parse", "refs/heads/feature-push"], { cwd: remote })
    ).stdout.trim();
    return { corrected, remoteHead };
  });

  scenarios.concurrentFetch = await scenarioRepo(seed, async (repo) => {
    const observed = { movedTo: null };
    let plan = null;
    let code = null;
    try {
      plan = await planPrWorkTree({
        repo,
        branch: "feature-b",
        head: headB,
        number: 2,
        run: interleavedFetch(repo, observed),
      });
    } catch (err) {
      code = err?.code ?? err?.message ?? String(err);
    }
    return { plan, code, expected: headB, mainHead, movedTo: observed.movedTo };
  });

  scenarios.tempRefSuccess = await scenarioRepo(seed, async (repo) => {
    const before = await refSnapshot(repo);
    const code = await codeOf(() =>
      planPrWorkTree({ repo, branch: "feature-b", head: headB, number: 2 }),
    );
    return { before, after: await refSnapshot(repo), code };
  });

  scenarios.tempRefSkip = await scenarioRepo(seed, async (repo) => {
    const before = await refSnapshot(repo);
    const code = await codeOf(() =>
      planPrWorkTree({ repo, branch: "feature-a", head: mainHead, number: 3 }),
    );
    return { before, after: await refSnapshot(repo), code };
  });

  scenarios.tempRefFailedFetch = await scenarioRepo(seed, async (repo) => {
    const before = await refSnapshot(repo);
    const code = await codeOf(() =>
      planPrWorkTree({ repo, branch: "feature-a", head: headA, number: 999 }),
    );
    return { before, after: await refSnapshot(repo), code };
  });
}, 120_000);

afterAll(async () => {
  for (const dir of scenarioDirs.splice(0)) await removePath(dir);
});

// Usefulness: a local branch with commits the frozen head lacks is skipped, never reset.
test("a PR work tree refuses a local branch with unpushed commits", () => {
  expect(scenarios.diverged.code).toBe("pr-branch-diverged");
  expect(scenarios.diverged.after).toBe(scenarios.diverged.local);
});

// Usefulness: a same-repository PR head absent locally is fetched and gets its named branch.
test("a PR work tree fetches the head commit", () => {
  expect(scenarios.fetched.present).toBe(false);
  expect(scenarios.fetched.branch).toBe("feature-b");
  expect(scenarios.fetched.checkedOut).toBe(scenarios.fetched.head);
});

// Usefulness: a head that changed between the freeze and the fetch never reaches a review.
test("a PR work tree refuses a head that moved since the freeze", () => {
  expect(scenarios.moved.code).toBe("pr-head-moved");
});

// Usefulness: a fetch that moves FETCH_HEAD between the pull request fetch and the head read does
// not change the head the plan compares. Not redundant: every other scenario reads the head with
// no interleaved fetch in the same work tree.
test("a concurrent fetch does not change the compared pull request head", () => {
  expect(scenarios.concurrentFetch.movedTo).toBe(scenarios.concurrentFetch.mainHead);
  expect(scenarios.concurrentFetch.code).toBe(null);
  expect(scenarios.concurrentFetch.plan.fetched).toBe(scenarios.concurrentFetch.expected);
});

// Usefulness: the temporary ref of a plan is removed after a success, after a skip, and after a
// failed fetch. Not redundant: no other test inspects the refs of the main work tree after a plan.
test("a pull request plan leaves no temporary ref", () => {
  for (const outcome of [
    scenarios.tempRefSuccess,
    scenarios.tempRefSkip,
    scenarios.tempRefFailedFetch,
  ]) {
    expect(outcome.after).toBe(outcome.before);
  }
  expect(scenarios.tempRefSuccess.code).toBe(null);
  expect(scenarios.tempRefSkip.code).toBe("pr-head-moved");
  expect(scenarios.tempRefFailedFetch.code).not.toBe(null);
});

// Usefulness: the named PR branch fast-forwards to the frozen head without a reset.
test("a PR work tree fast-forwards a branch behind the frozen head", () => {
  expect(scenarios.fastForward.head).toBe(scenarios.fastForward.expected);
});

// Usefulness: a branch checked out in another work tree is skipped, not stolen.
test("a PR work tree refuses a branch checked out elsewhere", () => {
  expect(scenarios.checkedOut.code).toBe("pr-branch-checked-out");
});

// Usefulness: the worker's documented named push reaches the PR head branch.
test("a PR work tree pushes a correction with the named push", () => {
  expect(scenarios.pushed.remoteHead).toBe(scenarios.pushed.corrected);
});

// Usefulness: the kept work tree of the same loop is its own checkout, including a Windows short
// path. Not redundant: no other test covers a resume planner reading its own checkout.
test("a kept PR work tree is its own checkout under a Windows short path", async () => {
  const own = "C:\\work\\runneradmin\\issue-pr-5";
  const entries = [{ branch: "refs/heads/feature", path: "C:\\work\\RUNNER~1\\issue-pr-5" }];
  const canonical = async (path) => (path.includes("RUNNER~1") ? own : path);
  expect(await branchCheckedOutElsewhere(entries, "feature", own, { canonical })).toBe(false);
});

// Usefulness: a checkout of the same branch in another work tree is still foreign, including a
// macOS /var path that canonicalizes to /private/var. Not redundant: it guards the own-checkout
// exception from widening to another loop.
test("another work tree checkout stays foreign under a macOS canonical path", async () => {
  const own = "/private/var/folders/x/issue-pr-5";
  const entries = [
    { branch: "refs/heads/feature", path: "/var/folders/x/issue-pr-5" },
    { branch: "refs/heads/feature", path: "/private/var/folders/y/issue-pr-5" },
  ];
  const canonical = async (path) => (path.startsWith("/var/") ? "/private" + path : path);
  expect(await branchCheckedOutElsewhere(entries, "feature", own, { canonical })).toBe(true);
});
