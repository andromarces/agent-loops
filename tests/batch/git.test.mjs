import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { execa } from "execa";
import {
  branchCheckedOutElsewhere,
  commitsAhead,
  createLoopWorkTree,
  createPrWorkTree,
  fetchRemoteBranch,
  findRegisteredWorkTrees,
  git,
  gitOrThrow,
  identityEqual,
  isAncestor,
  isUnbornHeadRead,
  isWorkTreeCleanAndPushed,
  pathIdentity,
  planPrWorkTree,
  readRegisteredWorkTrees,
  removeDirectoryTree,
  removeDirectoryWithoutLinks,
  removeWorkTree,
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
// The shared seed and its commits, so a test that captures a warning can copy the seed itself.
let seedRepo;
let mainHead;
let headA;
let headB;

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
    const result = await git(args, cwd);
    if (result.exitCode === 0 && args[0] === "fetch") {
      await execa("git", ["fetch", "origin", "refs/heads/main"], { cwd: repo });
      observed.movedTo = (
        await execa("git", ["rev-parse", "FETCH_HEAD"], { cwd: repo })
      ).stdout.trim();
    }
    return result;
  };
}

/** A Git runner that fails the temporary-ref delete, and optionally the head read. */
function failingDelete(observed, { failRead = false } = {}) {
  return async (args, cwd) => {
    if (args.includes("update-ref")) {
      observed.ref = args[args.length - 1];
      return { exitCode: 1, stdout: "", stderr: "fatal: cannot lock packed-refs" };
    }
    if (failRead && args[0] === "rev-parse") {
      return { exitCode: 1, stdout: "", stderr: "fatal: injected read failure" };
    }
    return git(args, cwd);
  };
}

/** Runs one call while capturing console error lines, which carry the warnings. */
async function withWarnings(fn) {
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    return { result: await fn(), lines };
  } finally {
    spy.mockRestore();
  }
}

/** The one warning that names `ref` and its exit code, or undefined. */
function warningFor(lines, ref) {
  return lines.find((line) => line.includes("warn") && line.includes(ref));
}

// One shared setup builds the seed repository and runs every Git scenario once. Each scenario has
// its own copy and branch, and the tests below only assert on the recorded result.
beforeAll(async () => {
  seedRepo = await createTempRepo();
  const seed = seedRepo;
  const remote = await mkdtemp(join(tmpdir(), "batch-pr-remote-"));
  scenarioDirs.push(seed, remote);
  await execa("git", ["init", "--bare"], { cwd: remote });
  await execa("git", ["remote", "add", "origin", remote], { cwd: seed });
  mainHead = (await execa("git", ["rev-parse", "HEAD"], { cwd: seed })).stdout.trim();
  await execa("git", ["push", "-u", "origin", "HEAD:refs/heads/main"], { cwd: seed });
  await execa("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: remote });
  await execa("git", ["checkout", "-b", "feature-a"], { cwd: seed });
  await writeFile(join(seed, "feature.txt"), "one\n");
  await execa("git", ["add", "feature.txt"], { cwd: seed });
  await execa("git", ["commit", "-m", "feature one"], { cwd: seed });
  headA = (await execa("git", ["rev-parse", "HEAD"], { cwd: seed })).stdout.trim();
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
  headB = (await execa("git", ["rev-parse", "HEAD"], { cwd: other })).stdout.trim();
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

  // This case has its own remote, so its tag never reaches the shared remote. The clone holds the
  // local tag release and lacks release/v1, and the pushed branch holds a commit that the clone
  // lacks, so a fetch with tag following would try to create release/v1 under release.
  scenarios.tagFollow = await scenarioRepo(seed, async (repo) => {
    const ownRemote = await mkdtemp(join(tmpdir(), "batch-pr-tag-remote-"));
    scenarioDirs.push(ownRemote);
    await execa("git", ["init", "--bare"], { cwd: ownRemote });
    await execa("git", ["remote", "set-url", "origin", ownRemote], { cwd: repo });
    await execa("git", ["commit", "--allow-empty", "-m", "remote only"], { cwd: repo });
    const head = (await execa("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
    await execa("git", ["push", "origin", "feature-a"], { cwd: repo });
    await execa("git", ["tag", "release/v1", "feature-a"], { cwd: ownRemote });
    await execa("git", ["reset", "--hard", "HEAD~1"], { cwd: repo });
    await execa("git", ["tag", "release", mainHead], { cwd: repo });
    await execa("git", ["update-ref", "-d", "refs/remotes/origin/feature-a"], {
      cwd: repo,
      reject: false,
    });
    const fetched = await fetchRemoteBranch(repo, "feature-a");
    return { head, fetched };
  });

  // The clone's fetch mapping sends every branch into refs/heads/*, and feature-a is checked out
  // in a linked work tree, so an opportunistic mapping would refuse to update it.
  scenarios.refmapFetch = await scenarioRepo(seed, async (repo, root) => {
    await execa("git", ["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"], {
      cwd: repo,
    });
    await execa("git", ["checkout", "--detach", mainHead], { cwd: repo });
    await execa("git", ["worktree", "add", join(root, "refmap-linked"), "feature-a"], {
      cwd: repo,
    });
    const head = (await execa("git", ["rev-parse", "feature-a"], { cwd: repo })).stdout.trim();
    const fetched = await fetchRemoteBranch(repo, "feature-a");
    return { head, fetched };
  });
}, 120_000);

afterAll(async () => {
  for (const dir of scenarioDirs.splice(0)) await removePath(dir);
});

// Usefulness: a failed Git read reports a whole-ms duration for a fractional one and the stderr
// bytes after execa's one final-newline strip, so a capture neither loses a fraction nor counts a
// byte that was not returned. Not redundant: no other test reads these fields. The injected run
// starts no process.
test("a failed Git read reports its whole-ms duration and its stripped stderr bytes", async () => {
  const read = await git(["status"], "work-tree", {
    runner: () =>
      Object.assign(
        Promise.resolve({
          exitCode: 1,
          stdout: "",
          stderr: "fatal: x",
          timedOut: false,
          durationMs: 61.2471,
        }),
        { pid: 4242 },
      ),
  });
  expect(read.exitCode).toBe(1);
  expect(Number.isInteger(read.durationMs)).toBe(true);
  expect(read.durationMs).toBe(61);
  expect(Number.isInteger(read.pid)).toBe(true);
  expect(read.pid).toBe(4242);
  // The Git process emitted "fatal: x\n", and execa strips the final newline before this count.
  expect(read.stderrBytesStripped).toBe(Buffer.byteLength("fatal: x"));
});

// Usefulness: a local tag that blocks a followed remote tag never fails the branch fetch.
test("a branch fetch follows no tag", () => {
  expect(scenarios.tagFollow.fetched).toBe(scenarios.tagFollow.head);
});

// Usefulness: a configured mapping into refs/heads/* never fails the fetch of a branch checked
// out in a linked work tree, and the remote-tracking head is returned.
test("a branch fetch ignores the configured fetch mapping", () => {
  expect(scenarios.refmapFetch.fetched).toBe(scenarios.refmapFetch.head);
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

// Usefulness: a delete that fails after a valid plan keeps the plan and warns the leftover ref.
// Not redundant: no other test fails the delete while the plan succeeds.
test("a failed temporary-ref delete keeps a valid plan and warns", async () => {
  const observed = {};
  const { result, lines } = await withWarnings(() =>
    scenarioRepo(seedRepo, (repo) =>
      planPrWorkTree({
        repo,
        branch: "feature-b",
        head: headB,
        number: 2,
        run: failingDelete(observed),
      }),
    ),
  );
  expect(result.fetched).toBe(headB);
  expect(observed.ref).toContain("refs/batch-pr-head/");
  const warning = warningFor(lines, observed.ref);
  expect(warning, lines.join("\n")).toBeTruthy();
  expect(warning).toContain("exit 1");
  expect(warning).not.toContain("packed-refs");
  expect(lines.filter((line) => line.includes("warn"))).toHaveLength(1);
});

// Usefulness: a delete that fails after a read error keeps the original read error. Not redundant:
// no other test combines a failed delete with a failed read.
test("a failed temporary-ref delete keeps an original read error", async () => {
  const observed = {};
  let thrown = null;
  const { lines } = await withWarnings(async () => {
    try {
      await scenarioRepo(seedRepo, (repo) =>
        planPrWorkTree({
          repo,
          branch: "feature-b",
          head: headB,
          number: 2,
          run: failingDelete(observed, { failRead: true }),
        }),
      );
    } catch (err) {
      thrown = err;
    }
  });
  expect(thrown?.message).toBe("git rev-parse failed: fatal: injected read failure");
  const warning = warningFor(lines, observed.ref);
  expect(warning, lines.join("\n")).toBeTruthy();
  expect(warning).toContain("exit 1");
  expect(lines.filter((line) => line.includes("warn"))).toHaveLength(1);
});

// Usefulness: a delete that fails after a pr-head-moved skip keeps the skip. Not redundant: no
// other test combines a failed delete with a skip.
test("a failed temporary-ref delete keeps a pr-head-moved skip", async () => {
  const observed = {};
  let code = null;
  const { lines } = await withWarnings(async () => {
    code = await codeOf(() =>
      scenarioRepo(seedRepo, (repo) =>
        planPrWorkTree({
          repo,
          branch: "feature-a",
          head: mainHead,
          number: 3,
          run: failingDelete(observed),
        }),
      ),
    );
  });
  expect(code).toBe("pr-head-moved");
  const warning = warningFor(lines, observed.ref);
  expect(warning, lines.join("\n")).toBeTruthy();
  expect(warning).toContain("exit 1");
  expect(lines.filter((line) => line.includes("warn"))).toHaveLength(1);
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

const OLD_GIT =
  "git worktree list -z needs Git 2.36.0 or later, and the installed version is 2.25.1";

/** An `execBounded` double: the list read exits with `exitCode`, and `git version` gives `version`. */
function listRunner(exitCode, version) {
  const calls = [];
  const runner = async (_file, args, options) => {
    calls.push({ args: args[0], cwd: options.cwd, timeoutMs: options.timeoutMs });
    return args[0] === "version"
      ? { exitCode: 0, stdout: `git version ${version}\n`, stderr: "" }
      : { exitCode, stdout: "", stderr: "fatal: simulated failure\n" };
  };
  return { runner, calls };
}

// Usefulness: verifies the registered work tree read names an old Git after a refused `-z`
// (#2545). Not redundant: it is the batch reader, not the layout reader.
test("a refused work tree list on an old Git names the version", async () => {
  const { runner, calls } = listRunner(129, "2.25.1");

  await expect(readRegisteredWorkTrees("/repo", { runner })).rejects.toHaveProperty(
    "message",
    OLD_GIT,
  );
  expect(calls).toEqual([
    { args: "worktree", cwd: "/repo", timeoutMs: 120_000 },
    { args: "version", cwd: "/repo", timeoutMs: 120_000 },
  ]);
});

// Usefulness: verifies every other list failure keeps its full message and wrapper text (#2545).
// Not redundant: the case above covers only the old Git.
test.each([
  [128, "2.25.1", 1],
  [129, "2.36.0", 2],
])("a work tree list exit %i on Git %s keeps the message", async (exitCode, version, count) => {
  const { runner, calls } = listRunner(exitCode, version);

  const found = await findRegisteredWorkTrees("/repo", null, {
    readRegistrations: (repo) => readRegisteredWorkTrees(repo, { runner }),
  });

  expect(found.reason).toBe(
    "the work tree list read failed: git worktree failed: fatal: simulated failure",
  );
  expect(calls).toHaveLength(count);
});

// Usefulness: issue #2591 fails a work tree creation on a timed-out base commit read, also one that
// reports exit 0 with a commit id, and keeps the nonzero-exit error and the good result.
test("a loop work tree takes its base commit only from a read that did not fail", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-loop-work-"));
  scenarioDirs.push(root);
  const commit = "a".repeat(40);
  const create = (name, read = {}) =>
    createLoopWorkTree(
      { repo: root, base: "main", workTree: join(root, name), branch: `loop-${name}` },
      {
        runner: async (command, args) => {
          const result = { exitCode: 0, stdout: commit, stderr: "", timedOut: false };
          if (args[0] === "rev-parse") return { ...result, ...read };
          await mkdir(args.at(-2));
          return result;
        },
      },
    );
  await expect(create("late", { timedOut: true })).rejects.toThrow(
    "git rev-parse --verify HEAD timed out",
  );
  await expect(create("killed", { timedOut: true, exitCode: undefined })).rejects.toThrow(
    "git rev-parse --verify HEAD timed out",
  );
  await expect(
    create("nonzero", { timedOut: true, exitCode: 128, stderr: "fatal: injected" }),
  ).rejects.toMatchObject({ message: "git rev-parse failed: fatal: injected", exitCode: 128 });
  expect((await create("good")).base).toBe(commit);
});

const GOOD = { exitCode: 0, stdout: "", stderr: "", timedOut: false };

// Usefulness: issue #2614 fails a timed-out `gitOrThrow` call that reports exit 0, and the error
// carries the timeout state beside the exit code.
test("a timed-out call of gitOrThrow throws with its timeout state", async () => {
  const run = (reply) =>
    gitOrThrow(["status"], "work-tree", { runner: async () => ({ ...GOOD, ...reply }) });

  await expect(run({ stdout: "clean", timedOut: true })).rejects.toMatchObject({
    message: "git status failed: timed out",
    exitCode: 0,
    timedOut: true,
  });
  await expect(run({ exitCode: undefined, timedOut: true })).rejects.toThrow(
    "git status failed: timed out",
  );
  await expect(
    run({ exitCode: 128, stderr: "fatal: injected", timedOut: true }),
  ).rejects.toMatchObject({ message: "git status failed: fatal: injected", timedOut: true });
  await expect(run({ stdout: "clean" })).resolves.toBe("clean");
});

const HEAD = "a".repeat(40);
const LOCAL = "b".repeat(40);

/** A `planPrWorkTree` runner that answers every command in process, with `late` replies on top. */
function planRunner(late = {}) {
  const replies = {
    head: { stdout: HEAD },
    local: { stdout: LOCAL },
    list: { stdout: "worktree /repo\0branch refs/heads/main\0\0" },
  };
  return async (args) => {
    let key = "head";
    if (args[0] === "fetch") key = "fetch";
    else if (args[0] === "worktree") key = "list";
    else if (args[0] === "merge-base") key = "ancestor";
    else if (args.includes("update-ref")) key = "delete";
    else if (args.includes("--quiet")) key = "local";
    return { ...GOOD, ...replies[key], ...late[key] };
  };
}

const plan = (late) =>
  planPrWorkTree({
    repo: "repo",
    branch: "feature",
    head: HEAD,
    number: 2,
    run: planRunner(late),
  });

// Usefulness: issue #2614 keeps a timed-out local head read from reading as a missing branch and a
// timed-out ancestor read from reading as `pr-branch-diverged`, also when either reports exit 1.
test.each([
  ["fetch", { exitCode: 0 }],
  ["head", { exitCode: 0 }],
  ["list", { exitCode: 0 }],
  ["local", { exitCode: 0 }],
  ["local", { exitCode: 1 }],
  ["ancestor", { exitCode: 0 }],
  ["ancestor", { exitCode: 1 }],
])("a timed-out pull request plan %s read throws, %o", async (key, reply) => {
  const error = await plan({ [key]: { ...reply, timedOut: true } }).catch((caught) => caught);

  expect(error.message).toMatch(/^git [a-z-]+ failed: timed out$/);
  expect(error.code).toBeUndefined();
});

// Usefulness: issue #2614 keeps exit 1 as the missing-branch and diverged answers, and throws a
// read failure for any other nonzero exit code.
test("a completed pull request plan read keeps its answer", async () => {
  await expect(plan()).resolves.toEqual({
    fetched: HEAD,
    localHead: LOCAL,
    fastForward: true,
  });
  await expect(plan({ local: { exitCode: 1, stdout: "" } })).resolves.toMatchObject({
    localHead: null,
  });
  await expect(plan({ ancestor: { exitCode: 1 } })).rejects.toHaveProperty(
    "code",
    "pr-branch-diverged",
  );
  for (const late of [
    { local: { exitCode: 128, stderr: "fatal: injected" } },
    { ancestor: { exitCode: 128, stderr: "fatal: injected" } },
  ]) {
    const error = await plan(late).catch((caught) => caught);
    expect(error.message).toMatch(/failed: fatal: injected$/);
    expect(error.code).toBeUndefined();
  }
});

// Usefulness: issue #2614 returns no remote head after a timed-out fetch or head read.
test("a timed-out branch fetch or head read gives no remote head", async () => {
  const run = (late) =>
    fetchRemoteBranch("repo", "feature", {
      runner: async (args) => ({
        ...GOOD,
        stdout: "abc123",
        timedOut: args[0] === late,
      }),
    });

  await expect(run("fetch")).resolves.toBe(null);
  await expect(run("rev-parse")).resolves.toBe(null);
  await expect(run("none")).resolves.toBe("abc123");
});

// Usefulness: issue #2614 keeps a timed-out ancestry or commit count read from reading as proof.
test("a timed-out ancestry or commit count read gives no proof", async () => {
  const runner = (timedOut) => async () => ({ ...GOOD, stdout: "0", timedOut });

  await expect(isAncestor("a", "b", "repo", { runner: runner(true) })).resolves.toBe(false);
  await expect(commitsAhead("a", "b", "repo", { runner: runner(true) })).resolves.toBe(null);
  await expect(isAncestor("a", "b", "repo", { runner: runner(false) })).resolves.toBe(true);
  await expect(commitsAhead("a", "b", "repo", { runner: runner(false) })).resolves.toBe(0);
});

// Usefulness: issues #2614 and #2616 keep the listed directory of a timed-out `worktree remove`
// that exits 0, and the reason names the timeout.
test("a timed-out work tree removal keeps the directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-git-remove-"));
  scenarioDirs.push(root);
  const identity = await pathIdentity(root);
  const remove = (timedOut) =>
    removeWorkTree("repo", root, identity, {
      runner: async () => ({ ...GOOD, timedOut }),
      readRegistrations: async () => [{ path: "repo" }, { path: root }],
    });

  await expect(remove(true)).resolves.toEqual({
    removed: false,
    reason: `Git still lists the work tree ${root}; git worktree remove failed: timed out`,
  });
  expect(await pathIdentity(root)).not.toBe(null);
  await expect(remove(false)).resolves.toEqual({ removed: true, reason: null });
});

// Usefulness: issue #2614 fails a loop work tree creation whose `worktree add` wrote the tree and
// then reported a timeout with exit 0.
test("a timed-out work tree add fails a loop work tree creation", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-loop-add-"));
  scenarioDirs.push(root);
  const workTree = join(root, "tree");

  const created = createLoopWorkTree(
    { repo: root, base: "main", workTree, branch: "loop" },
    {
      runner: async (_file, args) => {
        if (args[0] !== "worktree") return { ...GOOD, stdout: HEAD };
        await mkdir(workTree);
        return { ...GOOD, timedOut: true };
      },
    },
  );

  await expect(created).rejects.toThrow("git worktree failed: timed out");
  expect(await pathIdentity(workTree)).not.toBe(null);
});

// Usefulness: issue #2642 names the directory that stays after a `worktree remove` that exits 0, for
// each link-safe removal outcome, on one line. Not redundant: the #2616 tests cover a failed command
// with a single-line error only.
test("a successful removal names a directory that stays as a leftover", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-git-left-"));
  scenarioDirs.push(root);
  const workTree = join(root, "tree");
  await mkdir(workTree);
  await writeFile(join(workTree, "real.txt"), "kept\n");
  const identity = await pathIdentity(workTree);
  const calls = [];
  const remove = (seams = {}) =>
    removeWorkTree(root, workTree, identity, {
      runner: async (args) => {
        calls.push(args);
        return { ...GOOD };
      },
      ...seams,
    });
  const left = `leftover directory ${workTree}: Git no longer lists the work tree`;

  expect(await remove()).toEqual({ removed: false, reason: `${left}: a real file remains` });
  expect(await pathIdentity(join(workTree, "real.txt"))).not.toBe(null);
  expect(calls).toEqual([["worktree", "remove", "--force", workTree]]);

  const secret = "dummy-first-2642\ndummy-second-2642";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", secret);
  try {
    const removeDirectory = async () => {
      throw new Error(`EBUSY: ${secret}\n  held`);
    };
    const cause = "EBUSY: [redacted:AGENT_LOOP_DUMMY_TOKEN] held";
    expect(await remove({ removeDirectory })).toEqual({
      removed: false,
      reason: `${left}: ${cause}`,
    });

    const runner = async () => ({
      exitCode: 128,
      stdout: "",
      stderr: `error: ${secret}\nfatal: x`,
    });
    const failure = "git worktree remove failed: error: [redacted:AGENT_LOOP_DUMMY_TOKEN] fatal: x";
    const listed = async () => [{ path: root }];
    expect(await remove({ runner, removeDirectory, readRegistrations: listed })).toEqual({
      removed: false,
      reason: `${left}: ${cause}; ${failure}`,
    });
    const unread = async () => {
      throw new Error("fatal: a\nfatal: b");
    };
    expect(await remove({ runner, readRegistrations: unread })).toEqual({
      removed: false,
      reason: `the registration state of the work tree ${workTree} is not known: the work tree list read failed: fatal: a fatal: b; ${failure}`,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

const GIT_ERROR = "git worktree remove failed: error: failed to delete: Permission denied";

// A work tree directory whose removal command fails, with a registration read that lists only the
// main work tree unless `listed` is set. No Git process runs.
async function failedRemoval(run, { listed = false, seams = {}, identity } = {}) {
  const root = await mkdtemp(join(tmpdir(), "batch-git-held-"));
  try {
    const workTree = join(root, "tree");
    await mkdir(join(workTree, "nested"), { recursive: true });
    const remove = async () =>
      removeWorkTree(root, workTree, identity ?? (await pathIdentity(workTree)), {
        runner: async () => ({
          exitCode: 255,
          stdout: "",
          stderr: "error: failed to delete: Permission denied",
        }),
        readRegistrations: async () => [{ path: root }, ...(listed ? [{ path: workTree }] : [])],
        ...seams,
      });
    await run({ root, workTree, remove });
  } finally {
    await removePath(root);
  }
}

// Usefulness: issue #2616 requires a failed removal to say that Git still lists the work tree, and
// to delete nothing then, also when the directory holds no real file.
test("a failed removal of a listed work tree says so and deletes nothing", async () => {
  await failedRemoval(
    async ({ workTree, remove }) => {
      expect(await remove()).toEqual({
        removed: false,
        reason: `Git still lists the work tree ${workTree}; ${GIT_ERROR}`,
      });
      expect(await pathIdentity(join(workTree, "nested"))).not.toBe(null);
    },
    { listed: true },
  );
});

// Usefulness: issue #2616 requires a failed or empty registration read to report an unknown state
// with the read error, and to delete nothing.
test("a failed removal with a failed registration read reports an unknown state", async () => {
  const cases = [
    [
      async () => {
        throw new Error("simulated list failure");
      },
      "the work tree list read failed: simulated list failure",
    ],
    [async () => [], "the work tree list named no work tree"],
  ];
  for (const [readRegistrations, error] of cases) {
    await failedRemoval(
      async ({ workTree, remove }) => {
        expect(await remove()).toEqual({
          removed: false,
          reason: `the registration state of the work tree ${workTree} is not known: ${error}; ${GIT_ERROR}`,
        });
        expect(await pathIdentity(join(workTree, "nested"))).not.toBe(null);
      },
      { seams: { readRegistrations } },
    );
  }
});

// Usefulness: issue #2616 requires a directory that Git no longer lists to be named as a leftover
// with its path, and a real file in it to stay.
test("a failed removal names an unlisted directory with a real file as a leftover", async () => {
  await failedRemoval(async ({ workTree, remove }) => {
    await writeFile(join(workTree, "nested", "real.txt"), "kept\n");
    expect(await remove()).toEqual({
      removed: false,
      reason: `leftover directory ${workTree}: Git no longer lists the work tree: a real file remains; ${GIT_ERROR}`,
    });
    expect(await pathIdentity(join(workTree, "nested", "real.txt"))).not.toBe(null);
  });
});

// Usefulness: issue #2616 keeps the identity check, so a replaced leftover directory stays.
test("a failed removal keeps an unlisted directory whose identity changed", async () => {
  await failedRemoval(
    async ({ workTree, remove }) => {
      expect((await remove()).reason).toContain(
        `leftover directory ${workTree}: Git no longer lists the work tree: the directory identity changed`,
      );
      expect(await pathIdentity(join(workTree, "nested"))).not.toBe(null);
    },
    { identity: { dev: "0", ino: "0" } },
  );
});

// Usefulness: issue #2616 allows one link-safe removal of a leftover, which never follows a link.
test("a failed removal removes an unlisted directory of only directories and links", async () => {
  await failedRemoval(async ({ root, workTree, remove }) => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "kept\n");
    await symlink(
      outside,
      join(workTree, "nested", "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(await remove()).toEqual({ removed: true, reason: null });
    expect(await pathIdentity(workTree)).toBe(null);
    expect(await pathIdentity(join(outside, "keep.txt"))).not.toBe(null);
  });
});

// Usefulness: issue #2616 requires a throw of the leftover removal, such as EBUSY of a held
// directory, to become the leftover result instead of reaching the caller.
test("a throwing leftover removal becomes the leftover result", async () => {
  await failedRemoval(
    async ({ workTree, remove }) => {
      expect(await remove()).toEqual({
        removed: false,
        reason: `leftover directory ${workTree}: Git no longer lists the work tree: EBUSY: resource busy; ${GIT_ERROR}`,
      });
    },
    {
      seams: {
        removeDirectory: async () => {
          throw new Error("EBUSY: resource busy");
        },
      },
    },
  );
});

const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

// A failed removal command that has already deleted the directory, as Git on Windows can do.
const removeThenFail = (workTree) => async () => {
  await rm(workTree, { recursive: true, force: true });
  return { exitCode: 255, stdout: "", stderr: "error: failed to delete: Permission denied" };
};

// Usefulness: issue #2616 requires a failed removal to read the registration also when the
// directory is gone, and to report a listed work tree and an unknown state.
test("a failed removal with a missing directory reports what the registration says", async () => {
  const cases = [
    {
      listed: true,
      expected: (workTree) => ({
        removed: false,
        reason: `Git still lists the work tree ${workTree}, and its directory is gone; ${GIT_ERROR}`,
      }),
    },
    { listed: false, expected: () => ({ removed: true, reason: null }) },
    {
      readRegistrations: async () => {
        throw new Error("simulated list failure");
      },
      expected: (workTree) => ({
        removed: false,
        reason: `the registration state of the work tree ${workTree} is not known: the work tree list read failed: simulated list failure; ${GIT_ERROR}`,
      }),
    },
  ];
  for (const { listed, readRegistrations, expected } of cases) {
    const root = await mkdtemp(join(tmpdir(), "batch-git-gone-"));
    try {
      const workTree = join(root, "tree");
      await mkdir(workTree);
      const result = await removeWorkTree(root, workTree, await pathIdentity(workTree), {
        runner: removeThenFail(workTree),
        readRegistrations:
          readRegistrations ??
          (async () => [{ path: root }, ...(listed ? [{ path: workTree }] : [])]),
      });
      expect(result).toEqual(expected(workTree));
    } finally {
      await removePath(root);
    }
  }
});

// Usefulness: issue #2616 requires a missing folder below a short or linked parent to stay
// listed, whichever side holds the other path form.
test("a missing folder below a linked parent is still listed", async () => {
  const base = await mkdtemp(join(tmpdir(), "batch-git-alias-"));
  try {
    const real = join(base, "real");
    const alias = join(base, "alias");
    await mkdir(real);
    await symlink(real, alias, LINK_TYPE);
    for (const [given, listed] of [
      [real, alias],
      [alias, real],
    ]) {
      const workTree = join(given, "tree");
      await mkdir(workTree);
      const result = await removeWorkTree(base, workTree, await pathIdentity(workTree), {
        runner: removeThenFail(workTree),
        readRegistrations: async () => [{ path: base }, { path: join(listed, "tree") }],
      });
      expect(result.reason).toContain("Git still lists the work tree");
    }
  } finally {
    await removePath(base);
  }
});

// Removes `parent/tree` through a command that deletes `parent` and then fails. The identity holds
// the canonical path read while the folder exists, and the listing holds `listed` beside the main
// work tree.
async function removedWithParent(base, { given, listed = () => [] }) {
  const workTree = join(given, "tree");
  await mkdir(workTree, { recursive: true });
  const identity = { ...(await pathIdentity(workTree)), canonicalPath: await realpath(workTree) };
  const result = await removeWorkTree(base, workTree, identity, {
    runner: removeThenFail(given),
    readRegistrations: async () => [
      { path: base },
      ...listed(identity.canonicalPath).map((path) => ({ path })),
    ],
  });
  return { workTree, result };
}

// Usefulness: issue #2616 keeps a removal that leaves nothing removed, also when the parent of the
// work tree is gone too.
test("a failed removal with a missing parent and no registration is removed", async () => {
  const base = await mkdtemp(join(tmpdir(), "batch-git-parent-"));
  try {
    const { result } = await removedWithParent(base, { given: join(base, "parent") });
    expect(result).toEqual({ removed: true, reason: null });
  } finally {
    await removePath(base);
  }
});

// Usefulness: issue #2616 requires a registration to be found below a linked parent also when the
// folder and its parent are both gone.
test("a missing parent below a linked ancestor is still listed", async () => {
  const base = await mkdtemp(join(tmpdir(), "batch-git-ancestor-"));
  try {
    await mkdir(join(base, "real"));
    await symlink(join(base, "real"), join(base, "alias"), LINK_TYPE);
    const { workTree, result } = await removedWithParent(base, {
      given: join(base, "alias", "parent"),
      listed: (canonical) => [canonical],
    });
    expect(result.removed).toBe(false);
    expect(result.reason).toContain(
      `Git still lists the work tree ${workTree}, and its directory is gone`,
    );
  } finally {
    await removePath(base);
  }
});

// Usefulness: issue #2616 requires the recorded canonical path to find a registration when the
// recorded path no longer resolves, as a short (8.3) name of a deleted parent does not.
test("a missing directory with an unresolvable alias is listed by its canonical path", async () => {
  const base = await mkdtemp(join(tmpdir(), "batch-git-alias-gone-"));
  try {
    const workTree = join(base, "SHORTN~1", "tree");
    const canonicalPath = join(base, "long-parent-name", "tree");
    const result = await removeWorkTree(
      base,
      workTree,
      { dev: "1", ino: "1", canonicalPath },
      {
        runner: async () => ({ exitCode: 255, stdout: "", stderr: "simulated" }),
        readRegistrations: async () => [{ path: base }, { path: canonicalPath }],
      },
    );
    expect(result).toEqual({
      removed: false,
      reason: `Git still lists the work tree ${workTree}, and its directory is gone; git worktree remove failed: simulated`,
    });
  } finally {
    await removePath(base);
  }
});

// Usefulness: issue #2616 reports a confirmed absence as removed, also below a link whose target
// is gone.
test("a missing directory below a link without a target and not listed is removed", async () => {
  const base = await mkdtemp(join(tmpdir(), "batch-git-dangling-"));
  try {
    const target = join(base, "target");
    const workTree = join(base, "dangling", "tree");
    await mkdir(join(target, "tree"), { recursive: true });
    await symlink(target, join(base, "dangling"), LINK_TYPE);
    const identity = { ...(await pathIdentity(workTree)), canonicalPath: await realpath(workTree) };
    expect(
      await removeWorkTree(base, workTree, identity, {
        runner: removeThenFail(target),
        readRegistrations: async () => [{ path: base }],
      }),
    ).toEqual({ removed: true, reason: null });
  } finally {
    await removePath(base);
  }
});

// Usefulness: issue #2616 reports only a failed removal, so a successful command with a gone
// directory stays removed and reads no registration.
test("a successful removal of a gone directory reads no registration", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-git-ok-"));
  try {
    const readRegistrations = vi.fn();
    const result = await removeWorkTree(
      root,
      join(root, "tree"),
      { dev: "1", ino: "1" },
      { runner: async () => ({ exitCode: 0, stdout: "", stderr: "" }), readRegistrations },
    );
    expect(result).toEqual({ removed: true, reason: null });
    expect(readRegistrations).not.toHaveBeenCalled();
  } finally {
    await removePath(root);
  }
});

// Usefulness: the failed-removal reason reaches the checkpoint and the summary, so secret values
// in the Git error and the read error must be redacted.
test("a failed removal reason redacts secret environment values", async () => {
  const secret = "dummy-removal-secret-2616";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", secret);
  try {
    await failedRemoval(
      async ({ remove }) => {
        const { reason } = await remove();
        expect(reason).not.toContain(secret);
        expect(reason.match(/\[redacted:AGENT_LOOP_DUMMY_TOKEN\]/g)).toHaveLength(2);
      },
      {
        seams: {
          runner: async () => ({ exitCode: 255, stdout: "", stderr: `fatal: ${secret}` }),
          readRegistrations: async () => {
            throw new Error(`read ${secret}`);
          },
        },
      },
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: issue #2640 warns the leftover ref of a timed-out temporary-ref delete, also with
// exit 0, names the timeout with no stderr, and keeps the plan. The last row keeps a good delete
// silent.
test.each([
  [{ timedOut: true }, "failed delete: timed out"],
  [{ timedOut: true, exitCode: 1, stderr: "fatal: packed-refs" }, "failed delete: timed out"],
  [{}, null],
])("a pull request plan after the temporary-ref delete %o", async (reply, cause) => {
  const { result, lines } = await withWarnings(() => plan({ delete: reply }));

  expect(result).toEqual({ fetched: HEAD, localHead: LOCAL, fastForward: true });
  const warnings = lines.filter((line) => line.includes("The temporary ref refs/batch-pr-head/"));
  expect(warnings).toHaveLength(cause === null ? 0 : 1);
  if (cause !== null) expect(warnings[0]).toContain(cause);
  expect(lines.join("\n")).not.toContain("packed-refs");
});

// Issue #2662: a call that ends on its own keeps its result. No other test reads the whole result.
test("a completed Git call keeps its result and reports no cancel", async () => {
  const result = await git(["status"], "work-tree", {
    runner: async () => ({ exitCode: 0, stdout: " out \n", stderr: " note \n", durationMs: 2 }),
  });

  expect(result).toEqual({
    exitCode: 0,
    stdout: "out",
    stderr: "note",
    timedOut: false,
    isCanceled: false,
    pid: undefined,
    durationMs: 2,
    stderrBytesStripped: Buffer.byteLength(" note \n"),
  });
});

const canceled = (reply = {}) => ({ ...GOOD, isCanceled: true, ...reply });

// Issue #2662: a canceled call fails with every exit code. No other test covers each exit code.
test.each([0, 128, undefined])("a canceled call with exit %s throws as a cancel", async (code) => {
  const runner = async () => canceled({ exitCode: code, stdout: "clean" });

  await expect(git(["status"], "work-tree", { runner })).resolves.toMatchObject({
    isCanceled: true,
  });
  await expect(gitOrThrow(["status"], "work-tree", { runner })).rejects.toMatchObject({
    message: "git status failed: canceled",
    isCanceled: true,
    exitCode: code,
  });
});

// Issue #2662: the cancel text comes before stderr, and a timeout wins. No other test checks both.
test("a canceled call keeps its stderr and yields to a timeout", async () => {
  const run = (reply) =>
    gitOrThrow(["status"], "work-tree", { runner: async () => canceled(reply) });

  await expect(run({ exitCode: 128, stderr: "fatal: injected" })).rejects.toMatchObject({
    message: "git status failed: canceled: fatal: injected",
    isCanceled: true,
  });
  await expect(run({ stderr: "fatal: injected" })).rejects.toMatchObject({
    message: "git status failed: canceled",
  });
  await expect(run({ exitCode: 128, stderr: "fatal: late", timedOut: true })).rejects.toThrow(
    "git status failed: fatal: late",
  );
  await expect(run({ timedOut: true })).rejects.toThrow("git status failed: timed out");
});

// Issue #2662: a canceled read proves no pushed work tree. No other test cancels this proof.
test("a canceled read gives no clean and pushed proof", async () => {
  const workTree = { path: "work-tree", branch: "topic" };
  const proofWith = (canceledCommand) => async (args) => ({
    ...GOOD,
    stdout: args[0] === "status" ? "" : HEAD,
    isCanceled: args[0] === canceledCommand,
  });

  await expect(isWorkTreeCleanAndPushed(workTree, "repo", { runner: proofWith() })).resolves.toBe(
    true,
  );
  for (const command of ["status", "rev-parse", "ls-remote"]) {
    await expect(
      isWorkTreeCleanAndPushed(workTree, "repo", { runner: proofWith(command) }),
    ).resolves.toBe(false);
  }
});

// Issue #2662: a canceled confirmation never proves an unborn branch. No other case cancels it.
test("a canceled confirmation read is no unborn branch", async () => {
  const stdout = "# branch.oid (initial)";
  const failed = { ...GOOD, exitCode: 128 };
  const confirm = (isCanceled) => async () => ({ ...GOOD, stdout, isCanceled });

  await expect(isUnbornHeadRead(failed, "work-tree", { runner: confirm(false) })).resolves.toBe(
    true,
  );
  await expect(isUnbornHeadRead(failed, "work-tree", { runner: confirm(true) })).resolves.toBe(
    false,
  );
});

// Issue #2662: a secret as last stderr text stays out of a removal reason of `removeWorkTree`.
test.each(["\n", "\r\n", "\n\n\n"])(
  "a secret that ends in %j stays out of a work tree removal reason",
  async (ending) => {
    const secret = "synthetic-2662-stderr-value";
    vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", `${secret}${ending}`);
    try {
      const runner = (args, cwd) =>
        git(args, cwd, {
          // Execa strips one final newline, so the reply lacks the last one of the value.
          runner: async () => ({
            ...GOOD,
            exitCode: 128,
            stderr: `fatal: ${secret}${ending}`.replace(/\r?\n$/, ""),
          }),
        });
      const { reason } = await removeWorkTree(
        "repo",
        "gone-work-tree",
        { dev: "1", ino: "2" },
        { runner, readRegistrations: async () => [{ path: "gone-work-tree" }] },
      );

      expect(reason.includes(secret)).toBe(false);
      expect(reason.includes("fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

// Issue #2662: a thrown Git error holds no secret. No other test reads a `gitOrThrow` secret.
test.each([
  ["a completed", {}, "git status failed: fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]"],
  [
    "a canceled",
    { isCanceled: true },
    "git status failed: canceled: fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]",
  ],
])("%s Git error holds no secret", async (_name, reply, message) => {
  const secret = "synthetic-2662-error-value";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", `${secret}\n`);
  try {
    const runner = async () => ({ ...GOOD, exitCode: 128, stderr: `fatal: ${secret}`, ...reply });
    const error = await gitOrThrow(["status"], "work-tree", { runner }).catch((caught) => caught);

    expect(error.message.includes(secret)).toBe(false);
    expect(error.message === message).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});
