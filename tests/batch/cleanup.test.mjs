import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { cleanupLoop } from "../../src/batch/cleanup.mjs";
import { createLoopWorkTree, git } from "../../src/batch/git.mjs";
import { acquireClaim, batchPaths, releaseClaim } from "../../src/batch/store.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const REPO_KEY = "abcabcabcabc";

const roots = [];
const repositories = [];
let shared;
const trees = {};
let merged;
let mergedUndeclared;
let rewoundBase;
let remoteFailed;

async function createRepo() {
  const main = await createTempRepo();
  const base = (await git(["rev-parse", "--abbrev-ref", "HEAD"], main)).stdout;
  const remote = await mkdtemp(join(tmpdir(), "batch-remote-"));
  await execa("git", ["init", "--bare"], { cwd: remote });
  await execa("git", ["remote", "add", "origin", remote], { cwd: main });
  await execa("git", ["push", "-u", "origin", base], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: main });
  await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`], {
    cwd: main,
  });
  await execa("git", ["config", "user.name", "Tester"], { cwd: main });
  await execa("git", ["config", "user.email", "test@example.com"], { cwd: main });
  const repo = { main, remote, base };
  repositories.push(repo);
  return repo;
}

async function makeTree(
  repo,
  { name, commit = true, push = true, dirty = false, lock = false } = {},
) {
  const root = await mkdtemp(join(tmpdir(), `batch-root-${name}-`));
  roots.push(root);
  const workTree = join(root, "issue-7");
  const branch = `batch/b1/${name}`;
  const recorded = await createLoopWorkTree({
    repo: repo.main,
    base: repo.base,
    workTree,
    branch,
  });
  if (commit) {
    await execa("git", ["commit", "--allow-empty", "-m", "work on the issue"], { cwd: workTree });
  }
  if (push) await execa("git", ["push", "-u", "origin", branch], { cwd: workTree });
  if (dirty) await writeFile(join(workTree, "dirty.txt"), "uncommitted" + String.fromCharCode(10));
  if (lock) await execa("git", ["worktree", "lock", workTree], { cwd: repo.main });
  return { repo, root, workTree, branch, recorded };
}

// Every work tree of the file is built once here; each case gets its own tree and runs root, so
// the cases stay independent without a Git setup or teardown process per case.
beforeAll(async () => {
  shared = await createRepo();
  trees.pushed = await makeTree(shared, { name: "pushed" });
  trees.unpushed = await makeTree(shared, { name: "unpushed", push: false });
  trees.openPrUnpushed = await makeTree(shared, { name: "open-pr-unpushed", push: false });
  trees.localAhead = await makeTree(shared, { name: "local-ahead" });
  await execa("git", ["commit", "--allow-empty", "-m", "local work"], {
    cwd: trees.localAhead.workTree,
  });
  trees.baseHead = await makeTree(shared, { name: "base-head", commit: false, push: false });
  trees.missingBase = await makeTree(shared, { name: "missing-base", commit: false, push: false });
  trees.dirty = await makeTree(shared, { name: "dirty", dirty: true });
  trees.replaced = await makeTree(shared, { name: "replaced" });
  trees.locked = await makeTree(shared, { name: "locked", lock: true });

  // A clone whose fetch refspec covers only the base branch, as `git clone --single-branch`
  // makes, so a pushed loop branch is never in the configured refspec.
  const single = await mkdtemp(join(tmpdir(), "batch-single-"));
  roots.push(single);
  await execa("git", ["clone", "--single-branch", "--branch", shared.base, shared.remote, single]);
  await execa("git", ["config", "user.name", "Tester"], { cwd: single });
  await execa("git", ["config", "user.email", "test@example.com"], { cwd: single });
  const singleRepo = { main: single, remote: shared.remote, base: shared.base };
  trees.singlePushed = await makeTree(singleRepo, { name: "single-pushed" });
  trees.singleLocalAhead = await makeTree(singleRepo, { name: "single-local-ahead" });
  await execa("git", ["commit", "--allow-empty", "-m", "local work"], {
    cwd: trees.singleLocalAhead.workTree,
  });

  // Process-level exception: this case squash merges into the base branch and deletes a remote
  // branch, a state change that cannot be reset for another case. It uses its own repository. A
  // squash merge keeps the pull-request head on no base commit, so this case reaches prProof.
  const repo = await createRepo();
  const tree = await makeTree(repo, { name: "merged", commit: false, push: false });
  await writeFile(join(tree.workTree, "merged.txt"), "merged" + String.fromCharCode(10));
  await execa("git", ["add", "merged.txt"], { cwd: tree.workTree });
  await execa("git", ["commit", "-m", "work on the issue"], { cwd: tree.workTree });
  await execa("git", ["push", "-u", "origin", tree.branch], { cwd: tree.workTree });
  const head = (await git(["rev-parse", "HEAD"], tree.workTree)).stdout;
  await execa("git", ["merge", "--squash", tree.branch], { cwd: repo.main });
  await execa("git", ["commit", "-m", "squash merge"], { cwd: repo.main });
  const mergeCommit = (await git(["rev-parse", "HEAD"], repo.main)).stdout;
  await execa("git", ["push", "origin", repo.base], { cwd: repo.main });
  await execa("git", ["push", "origin", "--delete", tree.branch], { cwd: tree.workTree });
  merged = { ...tree, head, mergeCommit };

  // A second merged tree keeps the undeclared proof case independent of the declared one. A
  // squash merge keeps its head on no base commit, so this case also reaches prProof.
  const undeclaredRepo = await createRepo();
  const undeclaredTree = await makeTree(undeclaredRepo, {
    name: "merged-undeclared",
    commit: false,
    push: false,
  });
  const undeclaredFile = join(undeclaredTree.workTree, "undeclared.txt");
  await writeFile(undeclaredFile, "undeclared" + String.fromCharCode(10));
  await execa("git", ["add", "undeclared.txt"], { cwd: undeclaredTree.workTree });
  await execa("git", ["commit", "-m", "work on the issue"], { cwd: undeclaredTree.workTree });
  await execa("git", ["push", "-u", "origin", undeclaredTree.branch], {
    cwd: undeclaredTree.workTree,
  });
  const undeclaredHead = (await git(["rev-parse", "HEAD"], undeclaredTree.workTree)).stdout;
  await execa("git", ["merge", "--squash", undeclaredTree.branch], { cwd: undeclaredRepo.main });
  await execa("git", ["commit", "-m", "squash merge"], { cwd: undeclaredRepo.main });
  const undeclaredMergeCommit = (await git(["rev-parse", "HEAD"], undeclaredRepo.main)).stdout;
  await execa("git", ["push", "origin", undeclaredRepo.base], { cwd: undeclaredRepo.main });
  await execa("git", ["push", "origin", "--delete", undeclaredTree.branch], {
    cwd: undeclaredTree.workTree,
  });
  mergedUndeclared = {
    ...undeclaredTree,
    head: undeclaredHead,
    mergeCommit: undeclaredMergeCommit,
  };

  // Process-level exception: this case narrows the fetch refspec and rewinds the remote base
  // branch, state that cannot be reset for another case. It uses its own repository. The work
  // tree head is then on no remote ref, while the cached tracking ref still holds it.
  const rewoundRepo = await createRepo();
  await writeFile(join(rewoundRepo.main, "base.txt"), "base move" + String.fromCharCode(10));
  await execa("git", ["add", "base.txt"], { cwd: rewoundRepo.main });
  await execa("git", ["commit", "-m", "base moves on"], { cwd: rewoundRepo.main });
  await execa("git", ["push", "origin", rewoundRepo.base], { cwd: rewoundRepo.main });
  const rewound = (await git(["rev-parse", "HEAD~1"], rewoundRepo.main)).stdout;
  const rewoundTree = await makeTree(rewoundRepo, {
    name: "rewound",
    commit: false,
    push: false,
  });
  await execa(
    "git",
    ["config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other"],
    { cwd: rewoundRepo.main },
  );
  await execa("git", ["update-ref", `refs/heads/${rewoundRepo.base}`, rewound], {
    cwd: rewoundRepo.remote,
  });
  rewoundBase = rewoundTree;

  // Process-level exception: these cases point origin at a path that does not exist, so the branch
  // fetch and the base branch read both fail. Their own repository keeps that URL away from the
  // other cases.
  const offlineRepo = await createRepo();
  // Cached origin/<base> stays at the seed commit while one immutable child commit sits one ahead
  // and is never pushed. Each case creates its own work tree at the child, so a proof that wrongly
  // compares against cached origin/<base> cannot pass.
  await execa("git", ["commit", "--allow-empty", "-m", "offline child"], { cwd: offlineRepo.main });
  const offlineHead = (await git(["rev-parse", "HEAD"], offlineRepo.main)).stdout;
  await execa("git", ["update-ref", `refs/remotes/origin/${offlineRepo.base}`, offlineHead], {
    cwd: offlineRepo.main,
  });
  const offlineTrees = [];
  for (const name of [
    "offline-open",
    "offline-other-head",
    "offline-read-fails",
    "offline-no-gh",
  ]) {
    const tree = await makeTree(offlineRepo, { name, commit: false, push: false });
    offlineTrees.push({ ...tree, head: offlineHead });
  }
  await execa("git", ["update-ref", `refs/remotes/origin/${offlineRepo.base}`, "HEAD^"], {
    cwd: offlineRepo.main,
  });
  await execa("git", ["remote", "set-url", "origin", join(offlineRepo.remote, "unreachable")], {
    cwd: offlineRepo.main,
  });
  remoteFailed = offlineTrees;
}, 120_000);

afterAll(async () => {
  for (const root of roots.splice(0)) await removePath(root);
  for (const repo of repositories.splice(0)) {
    await removePath(repo.remote);
    await removePath(repo.main);
  }
});

async function fixtureFor(tree, { status = "succeeded", pr = null } = {}) {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-runs-"));
  roots.push(runsRoot);
  await acquireClaim(runsRoot, REPO_KEY, 7, {
    batchId: "b1",
    repo: tree.repo.main,
    workTree: tree.workTree,
    pid: process.pid,
    startTime: null,
  });
  const manifest = {
    id: "b1",
    repo: tree.repo.main,
    repoKey: REPO_KEY,
    base: tree.repo.base,
    workTreeRoot: tree.root,
    issues: [7],
    settings: { loops: 1, maxSteps: 10 },
  };
  const loop = {
    issue: 7,
    status,
    pr,
    workTree: tree.recorded,
    branch: tree.branch,
  };
  return {
    ...tree,
    runsRoot,
    manifest,
    loop,
    cleanup: async (overrides = {}) =>
      cleanupLoop({
        manifest: { ...manifest, ...overrides.manifest },
        loop: { ...loop, ...overrides.loop },
        runsRoot,
        gh: overrides.gh,
      }),
  };
}

// Usefulness: a pushed successful work tree is removed after every identity and reachability check.
test("a pushed successful work tree is removed", async () => {
  const fixture = await fixtureFor(trees.pushed);
  const result = await fixture.cleanup();
  expect(result).toEqual({ removed: true, reason: null });
  await expect(stat(fixture.workTree)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await releaseClaim(fixture.runsRoot, REPO_KEY, 7, { batchId: "b1" })).toBe(false);
});

// Usefulness: acceptance item 1 proves the push from the base branch when the loop pushed no branch.
test("a clean head on the base branch is removed", async () => {
  const fixture = await fixtureFor(trees.baseHead);
  const result = await fixture.cleanup();
  expect(result).toEqual({ removed: true, reason: null });
  await expect(stat(fixture.workTree)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await releaseClaim(fixture.runsRoot, REPO_KEY, 7, { batchId: "b1" })).toBe(false);
});

// Usefulness: a base branch read that fails names the remote read and not unpushed work.
test("a failed base branch read keeps the work tree and names the remote read", async () => {
  const fixture = await fixtureFor(trees.missingBase);
  const result = await fixture.cleanup({ manifest: { base: "absent-base" } });
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("the remote read failed:");
  expect(result.reason).not.toContain("unpushed");
  expect((await stat(fixture.workTree)).isDirectory()).toBe(true);
});

// Usefulness: an unpushed commit keeps the work tree for the owner.
test("an unpushed work tree is kept", async () => {
  const fixture = await fixtureFor(trees.unpushed);
  const result = await fixture.cleanup();
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("unpushed");
  expect((await stat(fixture.workTree)).isDirectory()).toBe(true);
});

// Usefulness: ADR 0210 restricts the open-PR proof to a failed base read, so a missing remote
// branch with a readable base keeps the unpushed reason even when the open PR head matches.
test("a missing remote branch with a readable base keeps the unpushed reason", async () => {
  const fixture = await fixtureFor(trees.openPrUnpushed, { pr: 5 });
  const head = (await git(["rev-parse", "HEAD"], fixture.workTree)).stdout;
  const result = await fixture.cleanup({ gh: ghOpen(head) });
  expect(result.removed).toBe(false);
  expect(result.reason).toBe("pull request 5 is not merged (unpushed)");
  expect((await stat(fixture.workTree)).isDirectory()).toBe(true);
});

// Usefulness: ADR 0210 restricts the open-PR proof to a failed base read, so a local commit ahead
// of a fetched remote branch keeps the unpushed reason even when the open PR head matches.
test("a local-ahead branch with a matching open pull request keeps the unpushed reason", async () => {
  const fixture = await fixtureFor(trees.localAhead, { pr: 5 });
  const head = (await git(["rev-parse", "HEAD"], fixture.workTree)).stdout;
  const result = await fixture.cleanup({ gh: ghOpen(head) });
  expect(result.removed).toBe(false);
  expect(result.reason).toBe("pull request 5 is not merged (unpushed)");
  expect((await stat(fixture.workTree)).isDirectory()).toBe(true);
});

// Usefulness: a clone whose fetch refspec covers only the base branch removes a clean work tree
// whose head is on the pushed remote branch and whose pull request is open.
test("a single-branch clone removes a pushed work tree with an open pull request", async () => {
  const fixture = await fixtureFor(trees.singlePushed, { pr: 5 });
  const head = (await git(["rev-parse", "HEAD"], fixture.workTree)).stdout;
  const result = await fixture.cleanup({ gh: ghOpen(head) });
  expect(result).toEqual({ removed: true, reason: null });
  await expect(stat(fixture.workTree)).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: an unpushed commit in the same clone is kept, so the fix never removes local work.
test("a single-branch clone keeps a work tree with an unpushed commit", async () => {
  const fixture = await fixtureFor(trees.singleLocalAhead, { pr: 6 });
  const pushed = (await git(["rev-parse", "HEAD~1"], fixture.workTree)).stdout;
  const result = await fixture.cleanup({ gh: ghOpen(pushed) });
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("unpushed");
  expect((await stat(fixture.workTree)).isDirectory()).toBe(true);
});

// Usefulness: a dirty work tree is never removed.
test("a dirty work tree is kept", async () => {
  const fixture = await fixtureFor(trees.dirty);
  const result = await fixture.cleanup();
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("not clean");
});

// Usefulness: a failed, interrupted, or needs-owner loop keeps its work tree. These cases return
// before any Git or file system read, so they need no repository fixture.
for (const status of ["failed", "interrupted", "needs-owner"]) {
  test(`a ${status} work tree is kept`, async () => {
    const result = await cleanupLoop({
      manifest: { id: "b1", repo: "unused", repoKey: REPO_KEY, workTreeRoot: "unused" },
      loop: { issue: 7, status, workTree: null },
      runsRoot: "unused",
    });
    expect(result.removed).toBe(false);
    expect(result.reason).toContain(status);
  });
}

// Usefulness: a directory whose device or inode no longer matches is never removed. The recorded
// identity is changed instead of relying on the file system to allocate a different inode, which
// an ext4 reuse can defeat.
test("a replaced directory is kept", async () => {
  const fixture = await fixtureFor(trees.replaced);
  const result = await fixture.cleanup({
    loop: { workTree: { ...fixture.loop.workTree, dev: "0", ino: "0" } },
  });
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("identity");
  expect((await stat(fixture.workTree)).isDirectory()).toBe(true);
});

// Usefulness: a live work tree lock keeps the tree.
test("a locked work tree is kept", async () => {
  const fixture = await fixtureFor(trees.locked);
  const result = await fixture.cleanup();
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("lock");
});

// Usefulness: the main work tree and an outside path are never touched.
test("the main work tree is never removed", async () => {
  const fixture = await fixtureFor(trees.pushed);
  const result = await fixture.cleanup({
    loop: {
      workTree: {
        ...fixture.loop.workTree,
        path: fixture.repo.main,
        canonicalPath: fixture.repo.main,
      },
    },
  });
  expect(result.removed).toBe(false);
  expect((await stat(fixture.repo.main)).isDirectory()).toBe(true);
});

// Usefulness: a merged undeclared pull request proves the push when no declaration exists.
test("a merged undeclared pull request proves a deleted remote branch", async () => {
  const fixture = await fixtureFor(mergedUndeclared, { pr: null });
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({
          state: "MERGED",
          headRefOid: mergedUndeclared.head,
          mergeCommit: { oid: mergedUndeclared.mergeCommit },
        }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const result = await fixture.cleanup({ loop: { pr: null, prUndeclared: 5 }, gh });
  expect(result).toEqual({ removed: true, reason: null });
});

// Usefulness: a cached base ref that the upstream rewound is no proof, so the work tree stays.
test("a rewound base branch keeps a head on no remote ref", async () => {
  const fixture = await fixtureFor(rewoundBase);
  const result = await fixture.cleanup();
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("unpushed");
  expect((await stat(fixture.workTree)).isDirectory()).toBe(true);
});

const ghOpen = (head) => async (args) => {
  if (args[0] === "pr" && args[1] === "view") {
    return {
      status: 0,
      stdout: JSON.stringify({ state: "OPEN", headRefOid: head, mergeCommit: null }),
      stderr: "",
    };
  }
  return { status: 1, stdout: "", stderr: "unexpected" };
};

// Requirement: a claim reason names the item kind of the loop (issue #2832).
// Usefulness: each claim reason is read by a person. Not redundant: no other case reads the reasons.
test("each claim reason names the item kind", async () => {
  const fixture = await fixtureFor(trees.unpushed);
  const claims = [
    ["is held by an unreadable record", "{"],
    ["belongs to another batch", { batchId: "b2", pid: process.pid }],
    ["is held by a live process", { batchId: "b1", pid: process.ppid }],
  ];
  for (const [item, kind] of [
    [7, "issue"],
    ["pr-5", "pull request"],
    ["task-b", "task"],
  ]) {
    for (const [state, record] of claims) {
      const text = typeof record === "string" ? record : JSON.stringify(record);
      await writeFile(batchPaths(fixture.runsRoot).claim(REPO_KEY, item), text);
      const result = await fixture.cleanup({ loop: { issue: item } });
      expect(result.reason).toBe(`the ${kind} claim ${state}`);
    }
  }
});

// Usefulness: a merged pull request proves the push when the remote branch was deleted.
test("a merged pull request proves a deleted remote branch", async () => {
  const fixture = await fixtureFor(merged, { pr: 5 });
  const claimFile = batchPaths(fixture.runsRoot).claim(REPO_KEY, 7);
  const claimText = JSON.stringify({
    batchId: "b1",
    pid: process.ppid,
    issue: 7,
    startTime: null,
  });
  const gh = async (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      // A claim that another process takes during the remote reads stays.
      await writeFile(claimFile, claimText);
      return {
        status: 0,
        stdout: JSON.stringify({
          state: "MERGED",
          headRefOid: merged.head,
          mergeCommit: { oid: merged.mergeCommit },
        }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const result = await fixture.cleanup({ gh });
  expect(result.removed).toBe(true);
  expect(await readFile(claimFile, "utf8")).toBe(claimText);
});

// Usefulness: acceptance item 1 — an open pull request whose head is the clean local head proves
// the push when the branch fetch and the base branch read both fail.
test("an open pull request proves the head when the remote read fails", async () => {
  const fixture = await fixtureFor(remoteFailed[0], { pr: 5 });
  const result = await fixture.cleanup({ gh: ghOpen(remoteFailed[0].head) });
  expect(result).toEqual({ removed: true, reason: null });
  await expect(stat(fixture.workTree)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await releaseClaim(fixture.runsRoot, REPO_KEY, 7, { batchId: "b1" })).toBe(false);
});

// Usefulness: acceptance item 2 — a failed remote read with no pull request proof keeps the work
// tree and names the failed read without calling the work unpushed. Each case has its own tree.
for (const [name, index, gh] of [
  ["a pull request head that differs", 1, ghOpen("f".repeat(40))],
  [
    "a pull request read that fails",
    2,
    async () => ({ status: 1, stdout: "", stderr: "the test pull request read failed" }),
  ],
  ["no gh", 3, null],
]) {
  test(`a failed remote read with ${name} keeps the work tree`, async () => {
    const fixture = await fixtureFor(remoteFailed[index], { pr: 5 });
    const result = await fixture.cleanup({ gh });
    expect(result.removed).toBe(false);
    expect(result.reason).toContain("the remote read failed:");
    expect(result.reason).not.toContain("unpushed");
    expect((await stat(fixture.workTree)).isDirectory()).toBe(true);
  });
}
