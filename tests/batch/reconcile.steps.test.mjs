import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { resumeAdviceOf } from "../../src/batch/decisions.mjs";
import { createLoopWorkTree } from "../../src/batch/git.mjs";
import { reconcileLoop } from "../../src/batch/reconcile.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { deadPid } from "../process-helpers.mjs";

// The steps are Git commands, so only a real repository proves them. One repository serves every
// case, and each case has its own branch.
const repo = {};
const run = async (cwd, ...args) => (await execa("git", args, { cwd })).stdout.trim();
const commit = async (cwd, message) => {
  await run(cwd, "commit", "--allow-empty", "-m", message);
  return run(cwd, "rev-parse", "HEAD");
};
// A commit that only origin holds, on top of `parent`, at `ref`.
const originCommit = async (parent, ref) => {
  const tree = await run(repo.origin, "rev-parse", `${parent}^{tree}`);
  const identity = ["-c", "user.name=Other", "-c", "user.email=other@example.com"];
  const sha = await run(repo.origin, ...identity, "commit-tree", tree, "-p", parent, "-m", ref);
  await run(repo.origin, "update-ref", ref, sha);
  return sha;
};

beforeAll(async () => {
  repo.main = await createTempRepo();
  repo.origin = await mkdtemp(join(tmpdir(), "batch-steps-origin-"));
  repo.root = await mkdtemp(join(tmpdir(), "batch-steps-trees-"));
  await run(repo.origin, "init", "--bare");
  await run(repo.main, "remote", "add", "origin", repo.origin);
  await run(repo.main, "config", "user.name", "Tester");
  await run(repo.main, "config", "user.email", "test@example.com");
  repo.base = await run(repo.main, "rev-parse", "--abbrev-ref", "HEAD");
  await commit(repo.main, "second base commit");
  await run(repo.main, "push", "-u", "origin", repo.base);
}, 60_000);

afterAll(async () => {
  for (const path of [repo.root, repo.origin, repo.main]) await removePath(path);
});

// The loop of one new work tree on its own branch.
async function loopOn(name, extra = {}) {
  const workTree = await createLoopWorkTree({
    repo: repo.main,
    base: repo.base,
    workTree: join(repo.root, name),
    branch: name,
  });
  return { issue: 1, pr: null, attempts: 1, branch: name, workTree, ...extra };
}

async function pushedCommit(loop) {
  const head = await commit(loop.workTree.path, "pushed work");
  await run(loop.workTree.path, "push", "-u", "origin", loop.workTree.branch);
  return head;
}

// `pulls`, `issue`, and `view` are the GitHub replies of one case.
const ghDouble =
  ({ pulls = async () => [], issue = "OPEN", view = null } = {}) =>
  async (args) => {
    let reply = { state: issue, closedByPullRequestsReferences: [] };
    if (args[0] === "pr") reply = args[1] === "view" ? await view() : await pulls();
    return { status: 0, stdout: JSON.stringify(reply), stderr: "" };
  };

const reconcile = (loop, gh, data) =>
  reconcileLoop({ loop, repo: repo.main, base: repo.base, gh, transcript: data ?? null });

// Runs each `git` command of the step, in order, in the work tree. `merge-base` answers with its
// exit code, so it can end with 1.
async function follow(reason, loop) {
  const { step } = resumeAdviceOf(reason, loop, { base: repo.base });
  for (const [, command] of step.matchAll(/`git ([^`]+)`/g)) {
    const args = command.split(" ");
    const result = await execa("git", args, {
      cwd: loop.workTree.path,
      reject: false,
      env: { GIT_MERGE_AUTOEDIT: "no" },
    });
    if (args[0] !== "merge-base") expect(result.exitCode, `${command}: ${result.stderr}`).toBe(0);
  }
}

const branchRef = (loop) => `refs/heads/${loop.workTree.branch}`;
const openPull = (loop) => async () => [
  { number: 7, state: "OPEN", headRefOid: await run(repo.origin, "rev-parse", branchRef(loop)) },
];
const holds = (loop, sha, ref = "HEAD") =>
  execa("git", ["merge-base", "--is-ancestor", sha, ref], { cwd: loop.workTree.path });

const CASES = {
  "a head off the base commit": async () => {
    const loop = await loopOn("off-base");
    await run(loop.workTree.path, "reset", "--hard", "HEAD~1");
    const own = await commit(loop.workTree.path, "own work");
    return {
      loop,
      reason:
        "the work tree head does not descend from the base commit recorded at work-tree creation",
      after: () => holds(loop, own),
    };
  },
  "a head off the last recorded head": async () => {
    const loop = await loopOn("off-last", { pid: await deadPid(), startTime: null });
    const last = await commit(loop.workTree.path, "recorded work");
    await run(loop.workTree.path, "reset", "--hard", "HEAD~1");
    await commit(loop.workTree.path, "other work");
    await writeFile(join(loop.workTree.path, "edit.txt"), "work\n");
    const action = { action: "run_worker", prompt: "work" };
    return {
      loop,
      data: {
        cwd: loop.workTree.path,
        exitCode: 1,
        error: null,
        events: [
          { type: "result", role: "worker", result: { workTree: { head: last } }, stepsUsed: 1 },
          { type: "action", action, stepsUsed: 1 },
        ],
      },
      reason: `the work tree head does not descend from the last head ${last} that the loop recorded`,
      after: () => holds(loop, last),
    };
  },
  "a remote head ahead of an open pull request": async () => {
    const loop = await loopOn("ahead");
    const head = await pushedCommit(loop);
    const other = await originCommit(head, branchRef(loop));
    return {
      loop,
      gh: ghDouble({ pulls: openPull(loop) }),
      reason: "pull request 7 names another head",
      after: () => holds(loop, other),
    };
  },
  "a remote head ahead with no pull request": async () => {
    const loop = await loopOn("ahead-alone");
    const head = await pushedCommit(loop);
    const other = await originCommit(head, branchRef(loop));
    return {
      loop,
      reason: "the remote branch head differs from the local head",
      after: () => holds(loop, other),
    };
  },
  "a diverged remote head": async () => {
    const loop = await loopOn("diverged");
    const head = await pushedCommit(loop);
    const other = await originCommit(head, branchRef(loop));
    const own = await commit(loop.workTree.path, "local work");
    return {
      loop,
      gh: ghDouble({ pulls: openPull(loop) }),
      reason: "pull request 7 names another head",
      after: async () => {
        await holds(loop, other);
        await holds(loop, own);
      },
    };
  },
  "a merged head that lacks a local commit": async () => {
    const loop = await loopOn("merged-lacks", { pr: 7 });
    const head = await pushedCommit(loop);
    await run(repo.origin, "update-ref", "refs/pull/7/head", head);
    const extra = await commit(loop.workTree.path, "extra work");
    return {
      loop,
      gh: ghDouble({
        issue: "CLOSED",
        pulls: async () => [{ number: 7, state: "MERGED", headRefOid: head }],
      }),
      reason: "the merged pull request head lacks a local commit",
      status: "succeeded",
      after: () => holds(loop, extra, "merged-lacks-kept"),
    };
  },
  "a pull request item merged with another head": async () => {
    const loop = await loopOn("merged-moved", { kind: "pr", pr: 8 });
    const head = await pushedCommit(loop);
    const merged = await originCommit(head, "refs/pull/8/head");
    return {
      loop: { ...loop, head },
      gh: ghDouble({ view: async () => ({ state: "MERGED", headRefOid: merged }) }),
      reason: "pull request 8 is merged with another head",
      status: "succeeded",
      after: () => holds(loop, head, "merged-moved-kept"),
    };
  },
  "a detached HEAD with a new commit": async () => {
    const loop = await loopOn("detached");
    await run(loop.workTree.path, "checkout", "--detach");
    const own = await commit(loop.workTree.path, "detached work");
    return {
      loop,
      reason: "another branch is checked out in the work tree",
      after: () => holds(loop, own, branchRef(loop)),
    };
  },
  "a moved pull request head": async () => {
    const loop = await loopOn("head-moved", { kind: "pr", pr: 9 });
    const head = await pushedCommit(loop);
    const moved = await originCommit(head, branchRef(loop));
    return {
      loop: { ...loop, head },
      gh: ghDouble({
        view: async () => ({
          state: "OPEN",
          headRefName: loop.workTree.branch,
          headRefOid: await run(repo.origin, "rev-parse", branchRef(loop)),
        }),
      }),
      reason: `pull request 9 head moved: the frozen head is ${head}, the current head is ${moved}`,
      after: () => run(repo.origin, "rev-parse", `${branchRef(loop)}-kept`),
    };
  },
  "uncommitted work before a first push": async () => {
    const loop = await loopOn("uncommitted");
    await writeFile(join(loop.workTree.path, "new.txt"), "work\n");
    return {
      loop,
      reason: "the work tree holds uncommitted changes",
      after: () => run(repo.origin, "rev-parse", branchRef(loop)),
    };
  },
  "uncommitted work of a pull request item": async () => {
    const loop = await loopOn("uncommitted-pull", { kind: "pr", pr: 10 });
    const head = await pushedCommit(loop);
    await writeFile(join(loop.workTree.path, "new.txt"), "work\n");
    return {
      loop: { ...loop, head },
      gh: ghDouble({
        view: async () => ({ state: "OPEN", headRefName: loop.workTree.branch, headRefOid: head }),
      }),
      reason: "the work tree is not clean",
      after: () => run(loop.workTree.path, "rev-parse", "stash@{0}"),
    };
  },
};

// Requirement: the Git commands of each step, run as written, get past the stop and keep the work (issue #2665).
test.each(Object.keys(CASES))("the step for %s clears the stop", async (name) => {
  const { loop, data, gh = ghDouble(), reason, status = "resume", after } = await CASES[name]();
  expect((await reconcile(loop, gh, data)).reason).toBe(reason);
  await follow(reason, loop);
  expect(await reconcile(loop, gh, data)).toMatchObject({ status, reason: null });
  await after();
});

// Requirement: the step of an unreadable ancestry fetches the recorded commit, so the next read answers (issue #2665).
test("the step for an unreadable ancestry fetches the base commit", async () => {
  const loop = await loopOn("unread");
  const base = await originCommit(loop.workTree.base, "refs/heads/unread-base");
  const subject = { ...loop, workTree: { ...loop.workTree, base } };
  const unread = "the ancestry of the work tree head could not be read";
  expect((await reconcile(subject, ghDouble())).reason).toBe(unread);
  await follow(unread, subject);
  const { reason } = await reconcile(subject, ghDouble());
  expect(reason).toBe(
    "the work tree head does not descend from the base commit recorded at work-tree creation",
  );
  await follow(reason, subject);
  expect((await reconcile(subject, ghDouble())).status).toBe("resume");
});
