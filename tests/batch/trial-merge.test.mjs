import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { afterAll, expect, test } from "vite-plus/test";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { trialMergeGroupsOf } from "../../src/batch/trial-merge.mjs";

const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(1)"';

// One repository and bare remote for the file. Each case gets a fresh work-tree root.
let setup;
const roots = [];

async function trialRepo() {
  if (setup) return setup;
  const main = await createTempRepo();
  const base = (await execa("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: main })).stdout;
  const remote = await mkdtemp(join(tmpdir(), "trial-merge-remote-"));
  await execa("git", ["init", "--bare", "-q"], { cwd: remote });
  await execa("git", ["remote", "add", "origin", remote], { cwd: main });
  await execa("git", ["push", "-q", "-u", "origin", base], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: main });
  await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`], {
    cwd: main,
  });
  const heads = new Map();
  const commit = async (number, files) => {
    await execa("git", ["checkout", "-q", "-B", `pr-${number}`, base], { cwd: main });
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(main, path)), { recursive: true });
      await writeFile(join(main, path), text);
    }
    await execa("git", ["add", "-A"], { cwd: main });
    await execa(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-q",
        "-m",
        `pr ${number}`,
      ],
      { cwd: main },
    );
    await execa("git", ["push", "-q", "origin", `HEAD:refs/pull/${number}/head`], { cwd: main });
    heads.set(number, (await execa("git", ["rev-parse", "HEAD"], { cwd: main })).stdout);
    await execa("git", ["checkout", "-q", base], { cwd: main });
  };
  await commit(11, { "common.txt": "same\n", "left.txt": "left\n" });
  await commit(12, { "common.txt": "same\n", "right.txt": "right\n" });
  await commit(13, { "shared.txt": "left\n" });
  await commit(14, { "shared.txt": "right\n" });
  setup = { main, base, remote, heads };
  return setup;
}

async function workTreeRoot() {
  const root = await mkdtemp(join(tmpdir(), "trial-merge-root-"));
  roots.push(root);
  return root;
}

const loop = (pr) => ({ status: "succeeded", pr });

function conflictGroup() {
  return [{ pulls: [13, 14], paths: ["shared.txt"] }];
}

afterAll(async () => {
  for (const root of roots.splice(0)) await removePath(root);
  if (setup) await removePath(setup.remote);
  if (setup) await removePath(setup.main);
  setup = undefined;
});

// Usefulness: a clean group merges every head and reports the test outcome and no conflict.
test("a clean group reports an empty conflict list for each head and passed tests", async () => {
  const { main, base, heads, remote } = await trialRepo();
  const root = await workTreeRoot();
  const before = (await execa("git", ["ls-remote", "origin"], { cwd: main })).stdout;
  const branchesBefore = (await execa("git", ["branch", "--format=%(refname)"], { cwd: main }))
    .stdout;
  const groups = [{ pulls: [11, 12], paths: ["common.txt"] }];
  const result = await trialMergeGroupsOf({
    groups,
    loops: [loop(11), loop(12)],
    repo: main,
    base,
    workTreeRoot: root,
    testCmd: PASS,
    testCmdTimeout: 60,
  });
  expect(result).toEqual([
    {
      pulls: [11, 12],
      paths: ["common.txt"],
      trialMerge: {
        merges: [
          { pr: 11, head: heads.get(11), conflicts: [] },
          { pr: 12, head: heads.get(12), conflicts: [] },
        ],
        tests: "passed",
      },
    },
  ]);
  const after = (await execa("git", ["ls-remote", "origin"], { cwd: main })).stdout;
  expect(after).toBe(before);
  expect(await readdir(root)).toEqual([]);
  expect(
    (await execa("git", ["worktree", "list", "--porcelain"], { cwd: main })).stdout,
  ).not.toContain(root);
  const branchesAfter = (await execa("git", ["branch", "--format=%(refname)"], { cwd: main }))
    .stdout;
  expect(branchesAfter).toBe(branchesBefore);
  expect(remote).toBeDefined();
});

// Usefulness: a conflicted head reports its conflicted paths and skips the test run.
test("a conflicted head lists its paths and skips the tests", async () => {
  const { main, base, heads } = await trialRepo();
  const root = await workTreeRoot();
  const result = await trialMergeGroupsOf({
    groups: conflictGroup(),
    loops: [loop(13), loop(14)],
    repo: main,
    base,
    workTreeRoot: root,
    testCmd: PASS,
    testCmdTimeout: 60,
  });
  expect(result[0].trialMerge.tests).toBe("skipped");
  expect(result[0].trialMerge.merges).toEqual([
    { pr: 13, head: heads.get(13), conflicts: [] },
    { pr: 14, head: heads.get(14), conflicts: ["shared.txt"] },
  ]);
  expect(await readdir(root)).toEqual([]);
});

// Usefulness: a group with a failing test command reports failed instead of passed.
test("a failing test command reports failed", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const result = await trialMergeGroupsOf({
    groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
    loops: [loop(11), loop(12)],
    repo: main,
    base,
    workTreeRoot: root,
    testCmd: FAIL,
    testCmdTimeout: 60,
  });
  expect(result[0].trialMerge.tests).toBe("failed");
});

// Usefulness: an absent test command reports skipped so a clean merge never reads as tested.
test("no test command reports skipped", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const result = await trialMergeGroupsOf({
    groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
    loops: [loop(11), loop(12)],
    repo: main,
    base,
    workTreeRoot: root,
    testCmd: null,
    testCmdTimeout: null,
  });
  expect(result[0].trialMerge.tests).toBe("skipped");
});
