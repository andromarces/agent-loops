import { chmod, lstat, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, expect, test, vi } from "vite-plus/test";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import {
  trialMergeGroupsOf,
  trialMergeNotRunOf,
  trialMergePlanOf,
  trialMergeSkippedGroupsOf,
} from "../../src/batch/trial-merge.mjs";

const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(1)"';
const LOCKED =
  "node -e \"const fs=require('fs');fs.mkdirSync('locked');fs.writeFileSync('locked/file.txt','x');fs.chmodSync('locked',0o555)\"";
const HARD_LINK =
  "node -e \"const fs=require('fs');fs.mkdirSync('locked');fs.linkSync('../outside.txt','locked/link.txt');fs.chmodSync('locked',0o555)\"";

// One repository and bare remote for the file. Each case gets a fresh work-tree root.
let setup;
const roots = [];

// The six pull request heads of the shared fixture: each adds its files in one commit on the
// base, so the pairs 13/14 and 15/16 conflict and 11/12 merge cleanly.
const PR_HEADS = [
  { number: 11, files: { "common.txt": "same\n", "left.txt": "left\n" } },
  { number: 12, files: { "common.txt": "same\n", "right.txt": "right\n" } },
  { number: 13, files: { "shared.txt": "left\n" } },
  { number: 14, files: { "shared.txt": "right\n" } },
  { number: 15, files: { " leading.txt": "left\n" } },
  { number: 16, files: { " leading.txt": "right\n" } },
];

async function trialRepo() {
  if (setup) return setup;
  const main = await createTempRepo();
  const [baseSha, base] = (
    await execa("git", ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"], { cwd: main })
  ).stdout.split("\n");
  const remote = await mkdtemp(join(tmpdir(), "trial-merge-remote-"));
  await execa("git", ["init", "--bare", "-q"], { cwd: remote });
  await execa("git", ["remote", "add", "origin", remote], { cwd: main });
  // One fast-import builds every head commit on the base and sets its `pr-<n>` branch. The marks
  // file is inside `.git`, so the work tree stays clean. A quoted path keeps a leading space.
  const marksPath = join(main, ".git", "trial-merge-marks");
  const stream = PR_HEADS.map(({ number, files }, index) => {
    const message = `pr ${number}\n`;
    const lines = [
      `commit refs/heads/pr-${number}`,
      `mark :${index + 1}`,
      "author test <test@example.com> 1700000000 +0000",
      "committer test <test@example.com> 1700000000 +0000",
      `data ${Buffer.byteLength(message)}`,
      message,
      `from ${baseSha}`,
    ];
    for (const [path, text] of Object.entries(files)) {
      lines.push(
        `M 100644 inline ${JSON.stringify(path)}`,
        `data ${Buffer.byteLength(text)}`,
        text,
      );
    }
    return lines.join("\n");
  }).join("\n");
  await execa("git", ["fast-import", `--export-marks=${marksPath}`], {
    cwd: main,
    input: `${stream}\n`,
  });
  const heads = new Map();
  for (const line of (await readFile(marksPath, "utf8")).trim().split("\n")) {
    const [mark, sha] = line.split(" ");
    heads.set(PR_HEADS[Number(mark.slice(1)) - 1].number, sha);
  }
  // One push serves the base branch and every pull head ref of the remote.
  await execa(
    "git",
    [
      "push",
      "-q",
      "origin",
      `${base}:refs/heads/${base}`,
      ...PR_HEADS.map(({ number }) => `pr-${number}:refs/pull/${number}/head`),
    ],
    { cwd: main },
  );
  await execa("git", ["update-ref", `refs/remotes/origin/${base}`, baseSha], { cwd: main });
  await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`], {
    cwd: main,
  });
  setup = { main, base, remote, heads };
  return setup;
}

async function workTreeRoot() {
  const root = await mkdtemp(join(tmpdir(), "trial-merge-root-"));
  roots.push(root);
  return root;
}

const loop = (pr) => ({ status: "succeeded", pr });

// Usefulness: issue #2300 keeps the trial merge to succeeded heads, so a group that holds one
// succeeded head and one failed head runs no trial and names the group and the reason.
test("a group with fewer than two succeeded heads is skipped with a reason", () => {
  const groups = [
    { pulls: [11, 12], paths: ["common.txt"] },
    { pulls: [13, 14], paths: ["shared.txt"] },
  ];
  const loops = [
    { status: "succeeded", pr: 11 },
    { status: "succeeded", pr: 12 },
    { status: "succeeded", pr: 13 },
    { status: "failed", pr: 14 },
  ];
  const plan = trialMergePlanOf({ groups, loops });
  expect(plan.groups).toEqual([{ pulls: [11, 12], paths: ["common.txt"] }]);
  expect(plan.notRun).toBeNull();
  expect(plan.skippedGroups).toEqual([
    { pulls: [13, 14], reason: "fewer than two succeeded loop pull requests" },
  ]);
  expect(
    trialMergeSkippedGroupsOf({
      settings: { trialMerge: true },
      status: "failed",
      overlapGroups: groups,
      loops,
    }),
  ).toEqual([{ pulls: [13, 14], reason: "fewer than two succeeded loop pull requests" }]);
});

// Usefulness: issue #2300 makes the no-result reason name the real cause when overlap groups exist
// but none holds two succeeded heads, so it never reads as an empty overlap.
test("overlap groups with no two succeeded heads name the reason no trial ran", () => {
  const groups = [{ pulls: [13, 14], paths: ["shared.txt"] }];
  const loops = [
    { status: "succeeded", pr: 13 },
    { status: "failed", pr: 14 },
  ];
  expect(
    trialMergeNotRunOf({
      settings: { trialMerge: true },
      status: "failed",
      overlapGroups: groups,
      loops,
    }),
  ).toBe("no overlap group holds two succeeded loop pull requests");
  expect(
    trialMergeNotRunOf({ settings: { trialMerge: true }, status: "failed", overlapGroups: [] }),
  ).toBe("no overlap group");
});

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

// Usefulness: issue #2591 marks a pull request failed when its `FETCH_HEAD` read timed out, also
// with exit 0 and a commit id, and still merges the next head.
test("a timed-out FETCH_HEAD read fails that pull request and merges the next", async () => {
  const { main, base, heads } = await trialRepo();
  const root = await workTreeRoot();
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  // The head reads run in the merge order.
  const reads = [11, 12];
  try {
    const result = await trialMergeGroupsOf({
      groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
      loops: [loop(11), loop(12)],
      repo: main,
      base,
      workTreeRoot: root,
      testCmd: PASS,
      testCmdTimeout: 60,
      deps: {
        fetchHeadRunner: async () => {
          const pr = reads.shift();
          return { exitCode: 0, stdout: heads.get(pr), stderr: "", timedOut: pr === 11 };
        },
      },
    });
    expect(result[0].trialMerge).toEqual({
      merges: [
        {
          pr: 11,
          head: null,
          conflicts: [],
          error: "the work tree read failed: git rev-parse FETCH_HEAD timed out",
        },
        { pr: 12, head: heads.get(12), conflicts: [] },
      ],
      tests: "skipped",
    });
    const warned = warnings.mock.calls.filter(([line]) => String(line).includes("warn:"));
    expect(warned).toHaveLength(1);
    expect(warned[0][0]).toContain("pull request 11");
  } finally {
    warnings.mockRestore();
  }
});

// Usefulness: a conflicted path that starts with a space keeps the space in the reported path.
test("a leading space in a conflicted path survives the read", async () => {
  const { main, base, heads } = await trialRepo();
  const root = await workTreeRoot();
  const result = await trialMergeGroupsOf({
    groups: [{ pulls: [15, 16], paths: [" leading.txt"] }],
    loops: [loop(15), loop(16)],
    repo: main,
    base,
    workTreeRoot: root,
    testCmd: PASS,
    testCmdTimeout: 60,
  });
  expect(result[0].trialMerge.tests).toBe("skipped");
  expect(result[0].trialMerge.merges).toEqual([
    { pr: 15, head: heads.get(15), conflicts: [] },
    { pr: 16, head: heads.get(16), conflicts: [" leading.txt"] },
  ]);
});

// Usefulness: a test command that leaves a read-only directory still leaves no work tree.
test("a read-only leftover is removed", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const result = await trialMergeGroupsOf({
    groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
    loops: [loop(11), loop(12)],
    repo: main,
    base,
    workTreeRoot: root,
    testCmd: LOCKED,
    testCmdTimeout: 60,
  });
  expect(result[0].trialMerge.tests).toBe("passed");
  expect(result[0].cleanupError).toBeUndefined();
  expect(await readdir(root)).toEqual([]);
  expect(
    (await execa("git", ["worktree", "list", "--porcelain"], { cwd: main })).stdout,
  ).not.toContain(root);
});

// Usefulness: a hard-linked outside file keeps its mode and content after cleanup.
test("a hard-linked outside file keeps its mode and content", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const outside = join(root, "outside.txt");
  await writeFile(outside, "outside\n");
  await chmod(outside, 0o444);
  const result = await trialMergeGroupsOf({
    groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
    loops: [loop(11), loop(12)],
    repo: main,
    base,
    workTreeRoot: root,
    testCmd: HARD_LINK,
    testCmdTimeout: 60,
  });
  expect(result[0].trialMerge.tests).toBe("passed");
  expect(result[0].cleanupError).toBeUndefined();
  expect(await readFile(outside, "utf8")).toBe("outside\n");
  // Git for Windows can clear the read-only attribute through a hard link.
  if (process.platform !== "win32") {
    expect((await lstat(outside)).mode & 0o777).toBe(0o444);
  }
  expect(await readdir(root)).toEqual(["outside.txt"]);
  expect(
    (await execa("git", ["worktree", "list", "--porcelain"], { cwd: main })).stdout,
  ).not.toContain(root);
});

// Usefulness: a failed, timed-out, or empty work-tree listing records a cleanup error.
test("a failed listing records a cleanup error", async () => {
  const { main, base } = await trialRepo();
  const cases = [
    [
      async () => ({ exitCode: 1, stdout: "", stderr: "listing failed", timedOut: false }),
      "failed",
    ],
    [async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: true }), "timed out"],
    [async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }), "named no work tree"],
  ];
  for (const [listWorkTrees, reason] of cases) {
    const root = await workTreeRoot();
    const result = await trialMergeGroupsOf({
      groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
      loops: [loop(11), loop(12)],
      repo: main,
      base,
      workTreeRoot: root,
      testCmd: PASS,
      testCmdTimeout: 60,
      deps: { listWorkTrees },
    });
    expect(result[0].trialMerge.tests).toBe("passed");
    expect(result[0].cleanupError).toContain(reason);
    expect(await readdir(root)).toEqual([]);
  }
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

// Usefulness: an absent test command reports skipped and runs no setup, as ADR 0191 states.
test("no test command reports skipped and runs no setup", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const result = await trialMergeGroupsOf({
    groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
    loops: [loop(11), loop(12)],
    repo: main,
    base,
    workTreeRoot: root,
    setupCmd: FAIL,
    setupTimeout: 60,
    testCmd: null,
    testCmdTimeout: null,
  });
  expect(result[0].trialMerge.tests).toBe("skipped");
});

// Usefulness: a missing base records the failure and leaves no folder or registration.
test("a missing base leaves no work tree behind", async () => {
  const { main } = await trialRepo();
  const root = await workTreeRoot();
  const result = await trialMergeGroupsOf({
    groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
    loops: [loop(11), loop(12)],
    repo: main,
    base: "missing-base",
    workTreeRoot: root,
    testCmd: null,
    testCmdTimeout: null,
  });
  expect(result[0].trialMerge.tests).toBe("skipped");
  expect(result[0].trialMerge.error).toContain("worktree add");
  expect(await readdir(root)).toEqual([]);
  expect(
    (await execa("git", ["worktree", "list", "--porcelain"], { cwd: main })).stdout,
  ).not.toContain(root);
});

// Usefulness: a cancel during the first of two groups removes its folder and starts no second group.
test("a cancel during the first group leaves no work tree behind", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const controller = new AbortController();
  let runs = 0;
  const result = await trialMergeGroupsOf({
    groups: [
      { pulls: [11, 12], paths: ["common.txt"] },
      { pulls: [13, 14], paths: ["shared.txt"] },
    ],
    loops: [loop(11), loop(12), loop(13), loop(14)],
    repo: main,
    base,
    workTreeRoot: root,
    testCmd: PASS,
    testCmdTimeout: 60,
    signal: controller.signal,
    deps: {
      runTestCmd: async () => {
        runs += 1;
        controller.abort();
        return { status: "canceled" };
      },
    },
  });
  expect(runs).toBe(1);
  expect(result).toHaveLength(1);
  expect(result[0].canceled).toBe(true);
  expect(result[0].trialMerge.tests).toBe("skipped");
  expect(await readdir(root)).toEqual([]);
  expect(
    (await execa("git", ["worktree", "list", "--porcelain"], { cwd: main })).stdout,
  ).not.toContain(root);
});

// Usefulness: a mapping fetch refspec creates no local branch when the trial fetches a PR head.
test("a PR fetch refspec mapping creates no local ref", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const before = (await execa("git", ["for-each-ref"], { cwd: main })).stdout;
  const previous = (await execa("git", ["config", "--get", "remote.origin.fetch"], { cwd: main }))
    .stdout;
  await execa("git", ["config", "remote.origin.fetch", "+refs/pull/*/head:refs/heads/pr/*"], {
    cwd: main,
  });
  try {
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
    const after = (await execa("git", ["for-each-ref"], { cwd: main })).stdout;
    expect(after).toBe(before);
  } finally {
    await execa("git", ["config", "remote.origin.fetch", previous], { cwd: main });
  }
});

// Usefulness: an invalid slot setting refuses the test run and the trial reports failed.
test("an invalid test slot setting reports failed", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const saved = process.env.AGENT_LOOP_TEST_SLOTS;
  process.env.AGENT_LOOP_TEST_SLOTS = "zero";
  try {
    const result = await trialMergeGroupsOf({
      groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
      loops: [loop(11), loop(12)],
      repo: main,
      base,
      workTreeRoot: root,
      testCmd: PASS,
      testCmdTimeout: 60,
    });
    expect(result[0].trialMerge.tests).toBe("failed");
  } finally {
    if (saved === undefined) delete process.env.AGENT_LOOP_TEST_SLOTS;
    else process.env.AGENT_LOOP_TEST_SLOTS = saved;
  }
});

/**
 * A `deps.gitRunner` that answers every Git command in process. `late` gives the reply fields of
 * one command. A head is `head-<pull request>`.
 */
function fakeGit(late) {
  const commands = [];
  let fetched = null;
  const runner = async (_file, args) => {
    const line = args.join(" ");
    commands.push(line);
    const reply = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    if (args[0] === "fetch") fetched = args.at(-1).split("/")[2];
    if (args[0] === "rev-parse") reply.stdout = `head-${fetched}`;
    if (args[0] === "diff") reply.stdout = "shared.txt\0";
    if (line === "worktree list --porcelain") reply.stdout = "worktree /repo\n";
    return { ...reply, ...late(line) };
  };
  return { runner, commands };
}

/** The reply of the merge of `head-<pr>`, or nothing for another command. */
const onMerge = (pr, reply) => (line) =>
  line.includes("--no-ff") && line.endsWith(` head-${pr}`) ? reply : {};

/** Runs one group of `pulls` through `fakeGit`, with no real Git process. */
async function fakeTrialMerge(pulls, late) {
  const root = await workTreeRoot();
  const { runner, commands } = fakeGit(late);
  const runTestCmd = vi.fn();
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const [group] = await trialMergeGroupsOf({
      groups: [{ pulls, paths: [] }],
      loops: pulls.map(loop),
      repo: "repo",
      base: "main",
      workTreeRoot: root,
      testCmd: PASS,
      deps: { runTestCmd, gitRunner: runner },
    });
    expect(runTestCmd).not.toHaveBeenCalled();
    expect(group.cleanupError).toBeUndefined();
    expect(await readdir(root)).toEqual([]);
    return { ...group.trialMerge, commands };
  } finally {
    warnings.mockRestore();
  }
}

// Usefulness: issue #2614 reports a timed-out `worktree add` that exits 0 as that step's failure.
test("a timed-out work tree add fails the group", async () => {
  const result = await fakeTrialMerge([11, 12], (line) =>
    line.startsWith("worktree add") ? { timedOut: true } : {},
  );

  expect(result.error).toBe("git worktree add failed: timed out");
  expect(result.merges).toEqual([]);
});

// Usefulness: issue #2614 reports a timed-out head fetch that exits 0 for that pull request only.
test("a timed-out pull request fetch fails that pull request", async () => {
  const result = await fakeTrialMerge([11, 12], (line) =>
    line.startsWith("fetch") && line.endsWith("refs/pull/11/head") ? { timedOut: true } : {},
  );

  expect(result.merges).toEqual([
    { pr: 11, head: null, conflicts: [], error: "git fetch failed: timed out" },
    { pr: 12, head: "head-12", conflicts: [] },
  ]);
});

// Usefulness: issue #2614 never lists a timed-out merge as clean (exit 0) or as a conflict
// (exit 1, with conflicted paths in the index), and merges no later head onto what it left.
test.each([0, 1])("a timed-out merge with exit %i stops the group", async (exitCode) => {
  const result = await fakeTrialMerge([11, 12], onMerge(11, { exitCode, timedOut: true }));

  expect(result.merges).toEqual([
    { pr: 11, head: "head-11", conflicts: [], error: "git merge failed: timed out" },
    {
      pr: 12,
      head: null,
      conflicts: [],
      error: "not merged because the merge of pull request 11 timed out",
    },
  ]);
  expect(result.commands).toContain("merge --abort");
  expect(result.commands.filter((line) => /(refs\/pull\/|head-)12/.test(line))).toEqual([]);
});

// Usefulness: issue #2614 keeps the conflict of a head whose abort timed out, and merges no later
// head onto the merge that the abort left.
test("a timed-out merge abort stops the group", async () => {
  const conflict = onMerge(11, { exitCode: 1 });
  const result = await fakeTrialMerge([11, 12], (line) =>
    line === "merge --abort" ? { timedOut: true } : conflict(line),
  );

  expect(result.merges).toEqual([
    { pr: 11, head: "head-11", conflicts: ["shared.txt"] },
    {
      pr: 12,
      head: null,
      conflicts: [],
      error: "not merged because the merge abort of pull request 11 timed out",
    },
  ]);
  expect(result.commands.filter((line) => /(refs\/pull\/|head-)12/.test(line))).toEqual([]);
});

// Usefulness: a completed conflict with a completed abort still tries the next head, so a
// completed conflict stops no later head.
test("a completed conflict still merges the next head", async () => {
  const result = await fakeTrialMerge([11, 12], onMerge(11, { exitCode: 1 }));

  expect(result.merges).toEqual([
    { pr: 11, head: "head-11", conflicts: ["shared.txt"] },
    { pr: 12, head: "head-12", conflicts: [] },
  ]);
});

// Usefulness: issue #2614 reports a timed-out conflicted-paths read, never an empty conflict list
// taken as an answer.
test("a timed-out conflicted paths read is that step's error", async () => {
  const conflict = onMerge(11, { exitCode: 1 });
  const result = await fakeTrialMerge([11, 12], (line) =>
    line.startsWith("diff") ? { timedOut: true } : conflict(line),
  );

  expect(result.merges[0]).toEqual({
    pr: 11,
    head: "head-11",
    conflicts: [],
    error: "git diff failed: timed out",
  });
  expect(result.commands).toContain("merge --abort");
});
