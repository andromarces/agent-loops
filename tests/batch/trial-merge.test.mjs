import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, expect, test, vi } from "vite-plus/test";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import {
  removeTrialWorkTree,
  trialMergeGroupsOf,
  trialMergeNotRunOf,
  trialMergePlanOf,
  trialMergeSkippedGroupsOf,
} from "../../src/batch/trial-merge.mjs";
import { resumeBatch } from "../../src/batch/cli.mjs";
import { compactBatchStatus, compactSummary, readBatchStatus } from "../../src/batch/status.mjs";
import { batchPaths } from "../../src/batch/store.mjs";
import { childDouble, fakeGh, fakeGitDeps, noNotify } from "./supervisor-helpers.mjs";

const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(1)"';
const NOISY_FAIL =
  "node -e \"process.stdout.write('x'.repeat(20000)+'\\nlast line '+process.env.AGENT_LOOP_DUMMY_TOKEN);process.exitCode=3\"";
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
    // Issue #2662: a canceled listing is no answer, also with exit 0 and output. No other case cancels.
    [
      async () => ({ exitCode: 0, stdout: "worktree /repo\n", stderr: "", isCanceled: true }),
      "git worktree list failed: canceled",
    ],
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

// Removes a temporary folder through `removeTrialWorkTree` with a failing Git removal. Git, the
// listing, and `rm` are injected, so no process starts. `listings` answers each list read in turn,
// and its last entry repeats. The `listed` reply names the folder through a linked parent, and the
// `canonical` reply names the recorded canonical path. `gone` selects a folder that no longer
// resolves: `alias` passes a path that never resolves, and `link` a root link without a target.
async function failedTrialRemoval({ listings, keepFolder = false, gone, stderr = "simulated" }) {
  const base = await workTreeRoot();
  const root = join(base, "real");
  const alias = join(base, "alias");
  await mkdir(root);
  await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
  const canonical = join(await realpath(root), "trial-merge-case");
  let workTree = join(root, "trial-merge-case");
  if (gone === "alias") workTree = join(base, "SHORTN~1", "trial-merge-case");
  else if (gone === "link") {
    workTree = join(alias, "trial-merge-case");
    await removePath(root);
  } else await mkdir(workTree);
  const main = `worktree ${base}\n`;
  const replies = {
    main,
    listed: `${main}worktree ${join(alias, "trial-merge-case")}\n`,
    canonical: `${main}worktree ${canonical}\n`,
  };
  let reads = 0;
  const { error } = await removeTrialWorkTree(
    base,
    workTree,
    {
      gitRunner: async (_command, args) =>
        args[1] === "remove"
          ? { exitCode: 255, stdout: "", stderr }
          : { exitCode: 0, stdout: "", stderr: "" },
      listWorkTrees: async () => {
        const reply = listings[Math.min(reads++, listings.length - 1)];
        return reply in replies
          ? { exitCode: 0, stdout: replies[reply], stderr: "" }
          : { exitCode: 1, stdout: "", stderr: reply };
      },
      ...(keepFolder ? { rm: async () => {} } : {}),
    },
    canonical,
  );
  return { error, workTree };
}

// Usefulness: issue #2616 requires the trial cleanup error to say that Git still lists a work tree
// whose folder is gone, also through a linked parent, and not to say that the folder remains.
test("a trial work tree that Git still lists is named in the cleanup error", async () => {
  const { error, workTree } = await failedTrialRemoval({ listings: ["listed"] });
  expect(error).toBe(
    `Git still lists the temporary work tree ${workTree} after cleanup; git worktree remove failed: simulated`,
  );
});

// Usefulness: issue #2616 requires the trial cleanup error to name a folder that Git no longer
// lists as a leftover directory with its path and the Git error.
test("a trial folder that Git no longer lists is named as a leftover", async () => {
  const { error, workTree } = await failedTrialRemoval({ listings: ["main"], keepFolder: true });
  expect(error).toBe(
    `leftover directory ${workTree}: Git no longer lists the temporary work tree; git worktree remove failed: simulated`,
  );
});

// Usefulness: issue #2616 requires a failed listing after a failed removal to keep both errors and
// the unknown state, and a trial with nothing left to report no error.
test("a failed listing after a failed trial removal keeps both errors", async () => {
  const { error, workTree } = await failedTrialRemoval({ listings: ["listing failed"] });
  expect(error).toBe(
    `the registration state of the temporary work tree ${workTree} is not known: git worktree list failed: listing failed; git worktree remove failed: simulated`,
  );
  const gone = await failedTrialRemoval({ listings: ["listing failed", "main"] });
  expect(gone.error).toBe(null);
});

// Usefulness: issue #2616 gives a trial with nothing left no cleanup error, also when its work tree
// root was a link whose target is gone.
test("a failed trial removal below a link without a target has no error", async () => {
  const { error } = await failedTrialRemoval({ listings: ["main"], gone: "link" });
  expect(error).toBe(null);
});

// Usefulness: issue #2616 requires a retained registration to be found by the canonical path
// recorded at creation when the folder path no longer resolves.
test("a trial work tree with an unresolvable alias is listed by its canonical path", async () => {
  const { error, workTree } = await failedTrialRemoval({ listings: ["canonical"], gone: "alias" });
  expect(error).toBe(
    `Git still lists the temporary work tree ${workTree} after cleanup; git worktree remove failed: simulated`,
  );
});

// Usefulness: the trial cleanup error reaches stored batch state and JSON output, so secret values
// in it must be redacted.
test("a trial cleanup error redacts secret environment values", async () => {
  const secret = "dummy-trial-secret-2616";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", secret);
  try {
    const { error } = await failedTrialRemoval({
      listings: ["listed"],
      stderr: `fatal: ${secret}`,
    });
    expect(error).not.toContain(secret);
    expect(error).toContain("fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]");
  } finally {
    vi.unstubAllEnvs();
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

/**
 * Stores a completed batch with `trialMergeGroups` and returns its printed forms: the summary of a
 * resume, and the compact and full `batch status`.
 */
async function printedForms({ repo, base, root, trialMergeGroups }) {
  const runsRoot = join(root, "runs");
  const id = "20261229-000000-0000002a";
  const paths = batchPaths(runsRoot);
  await mkdir(join(paths.batchDir(id), "loops"), { recursive: true });
  const manifest = {
    id,
    repo,
    base,
    workTreeRoot: root,
    createdAt: "2026-12-29T00:00:00.000Z",
    issues: [1, 2],
    items: [1, 2].map((key) => ({ key, kind: "issue", number: key, mode: "work-first" })),
    skipped: [],
    status: "completed",
    settings: {
      loops: 1,
      maxSteps: 1,
      taskTemplate: "Work {issue}",
      trialMerge: true,
      roles: {
        orchestrator: { kind: "codex" },
        worker: { kind: "claude" },
        reviewer: { kind: "agy" },
      },
    },
    overlapGroups: trialMergeGroups.map(({ pulls, paths: shared }) => ({ pulls, paths: shared })),
    trialMergeGroups,
  };
  await writeFile(join(paths.batchDir(id), "batch.json"), JSON.stringify(manifest));
  for (const [issue, pr] of [
    [1, 11],
    [2, 12],
  ]) {
    await writeFile(paths.loop(id, issue), JSON.stringify({ issue, status: "succeeded", pr }));
  }
  const { summary } = await resumeBatch({
    runsRoot,
    id,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: childDouble().spawn, installSignal: false },
  });
  const view = await readBatchStatus({ runsRoot, id, gh: fakeGh() });
  return {
    summary: compactSummary(summary),
    compact: compactBatchStatus(view),
    full: view,
  };
}

// Usefulness: issue #2793 requires the exit code and output of a failing test command in the entry
// and in each printed form. The real runner redacts and bounds the tail.
test("a failing test command stores its exit code and a bounded, redacted tail", async () => {
  const secret = "synthetic-2793-output-value";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", secret);
  try {
    const { main, base } = await trialRepo();
    const root = await workTreeRoot();
    const result = await trialMergeGroupsOf({
      groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
      loops: [loop(11), loop(12)],
      repo: main,
      base,
      workTreeRoot: root,
      testCmd: NOISY_FAIL,
      testCmdTimeout: 60,
    });
    const { tests, notPassed } = result[0].trialMerge;
    expect(tests).toBe("failed");
    expect(notPassed).toMatchObject({ command: "test", status: "fail", exitCode: 3 });
    expect(notPassed.tail.length).toBeLessThanOrEqual(8 * 1024);
    expect(notPassed.tail).toContain("last line [redacted:AGENT_LOOP_DUMMY_TOKEN]");
    const forms = await printedForms({ repo: main, base, root, trialMergeGroups: result });
    const bounded = {
      ...notPassed,
      tail: notPassed.tail.slice(-2000),
      tailTotal: notPassed.tail.length,
    };
    for (const [form, printed] of Object.entries(forms)) {
      expect(printed.trialMergeGroups?.[0].trialMerge, form).toMatchObject({
        tests: "failed",
        notPassed: form === "compact" ? bounded : notPassed,
      });
      expect(JSON.stringify(printed), form).not.toContain(secret);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: issue #2793 separates a test command whose process never started, here a failed
// spawn in the real runner, from a test failure.
test("a test command that cannot be spawned reports not-run", async () => {
  const { main, base } = await trialRepo();
  const root = await workTreeRoot();
  const result = await trialMergeGroupsOf({
    groups: [{ pulls: [11, 12], paths: ["common.txt"] }],
    loops: [loop(11), loop(12)],
    repo: main,
    base,
    workTreeRoot: root,
    // No shell takes a NUL character, so the spawn fails.
    testCmd: "true\0",
    testCmdTimeout: 60,
  });
  const { merges: _merges, ...outcome } = result[0].trialMerge;
  expect(outcome).toStrictEqual({
    tests: "not-run",
    notPassed: { command: "test", status: "error", exitCode: null, tail: "" },
  });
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

// Usefulness: an invalid slot setting refuses the test run, and a command that did not run does not
// read as a test failure (issue #2793).
test("an invalid test slot setting reports not-run", async () => {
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
    const { merges: _merges, ...outcome } = result[0].trialMerge;
    expect(outcome).toStrictEqual({
      tests: "not-run",
      notPassed: { command: "test", status: "error", exitCode: null, tail: "" },
    });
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
// head after it.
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

// Usefulness: a completed conflict whose abort did not time out still tries the next head, so the
// stop does not reach every conflict.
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

// Issue #2662: a canceled `worktree add` fails the group. The timed-out case sets no cancel.
test.each([0, 1, undefined])("a canceled work tree add with exit %s fails", async (exitCode) => {
  const result = await fakeTrialMerge([11, 12], (line) =>
    line.startsWith("worktree add") ? { exitCode, isCanceled: true } : {},
  );

  expect(result.error).toBe("git worktree add failed: canceled");
  expect(result.merges).toEqual([]);
});

// Issue #2662: a canceled head fetch merges nothing for that head. No other test cancels it.
test.each([0, 1, undefined])("a canceled head fetch with exit %s fails", async (exitCode) => {
  const result = await fakeTrialMerge([11, 12], (line) =>
    line.startsWith("fetch") && line.endsWith("refs/pull/11/head")
      ? { exitCode, isCanceled: true }
      : {},
  );

  expect(result.merges).toEqual([
    { pr: 11, head: null, conflicts: [], error: "git fetch failed: canceled" },
    { pr: 12, head: "head-12", conflicts: [] },
  ]);
});

// Issue #2662: a canceled `FETCH_HEAD` read gives no head and no `exit 0` text. No duplicate.
test.each([
  [0, "the work tree read failed: git rev-parse FETCH_HEAD was canceled"],
  [1, "git rev-parse failed: canceled"],
  [undefined, "the work tree read failed: git rev-parse FETCH_HEAD was canceled"],
])("a canceled head read with exit %s gives no head", async (exitCode, error) => {
  const late = (line) => (line.startsWith("rev-parse") ? { exitCode, isCanceled: true } : {});
  const result = await fakeTrialMerge([11], late);

  expect(result.merges).toEqual([{ pr: 11, head: null, conflicts: [], error }]);
  expect(result.commands.filter((line) => line.includes("--no-ff"))).toEqual([]);
});

// Issue #2662: a canceled merge is neither clean nor a conflict. The timed-out case differs.
test.each([0, 1, undefined])("a canceled merge with exit %s stops the group", async (exitCode) => {
  const result = await fakeTrialMerge([11, 12], onMerge(11, { exitCode, isCanceled: true }));

  expect(result.merges).toEqual([
    { pr: 11, head: "head-11", conflicts: [], error: "git merge failed: canceled" },
    {
      pr: 12,
      head: null,
      conflicts: [],
      error: "not merged because the merge of pull request 11 was canceled",
    },
  ]);
  expect(result.commands).toContain("merge --abort");
  expect(result.commands.filter((line) => line.startsWith("diff"))).toEqual([]);
});

// Issue #2662: a trial merge entry error holds no trimmed secret. No other test reads one there.
test("a trial merge error holds no secret that ends in a line break", async () => {
  const secret = "synthetic-2662-merge-value";
  vi.stubEnv("AGENT_LOOP_DUMMY_TOKEN", `${secret}\n`);
  try {
    const result = await fakeTrialMerge([11], (line) =>
      line.startsWith("fetch") ? { exitCode: 128, stderr: `fatal: ${secret}` } : {},
    );
    const { error } = result.merges[0];

    expect(error.includes(secret)).toBe(false);
    expect(error === "git fetch failed: fatal: [redacted:AGENT_LOOP_DUMMY_TOKEN]").toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: issue #2793 calls only a started test command failed, and stores each field of a
// command that did not pass. Doubles give each status without a process or a slot wait.
test("the trial result maps each command status to tests and the command that did not pass", async () => {
  const ran = (status, more) => ({ started: true, status, ...more });
  const refused = (status) => ({ status });
  const notPassed = (command, status, exitCode = null, tail = "output") => ({
    command,
    status,
    exitCode,
    tail,
  });
  const cases = [
    { runs: [ran("pass", { exitCode: 0 })], expected: { tests: "passed" } },
    {
      setup: true,
      runs: [ran("pass", { exitCode: 0 }), ran("pass", { exitCode: 0 })],
      expected: { tests: "passed" },
    },
    {
      runs: [ran("timed-out")],
      expected: { tests: "failed", notPassed: notPassed("test", "timed-out") },
    },
    {
      // A signal ended the started command.
      runs: [ran("error")],
      expected: { tests: "failed", notPassed: notPassed("test", "error") },
    },
    {
      runs: [refused("slot-timeout")],
      expected: { tests: "not-run", notPassed: notPassed("test", "slot-timeout") },
    },
    {
      runs: [refused("error")],
      expected: { tests: "not-run", notPassed: notPassed("test", "error") },
    },
    {
      runs: [{ started: true, throws: true }],
      expected: { tests: "failed", notPassed: notPassed("test", "error", null, "") },
    },
    {
      runs: [{ throws: true }],
      expected: { tests: "not-run", notPassed: notPassed("test", "error", null, "") },
    },
    {
      setup: true,
      runs: [ran("fail", { exitCode: 2 })],
      expected: { tests: "not-run", notPassed: notPassed("setup", "fail", 2) },
    },
    {
      setup: true,
      runs: [ran("timed-out")],
      expected: { tests: "not-run", notPassed: notPassed("setup", "timed-out") },
    },
    {
      setup: true,
      runs: [{ started: true, throws: true }],
      expected: { tests: "not-run", notPassed: notPassed("setup", "error", null, "") },
    },
  ];
  const root = await workTreeRoot();
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const { setup: withSetup, runs, expected } of cases) {
      const pending = [...runs];
      const runTestCmd = vi.fn(async ({ onStart }) => {
        const { started, throws, ...result } = pending.shift();
        if (started) onStart();
        if (throws) throw new Error("simulated snapshot failure");
        return { exitCode: null, tail: "output", ...result };
      });
      const [group] = await trialMergeGroupsOf({
        groups: [{ pulls: [11, 12], paths: [] }],
        loops: [loop(11), loop(12)],
        repo: "repo",
        base: "main",
        workTreeRoot: root,
        setupCmd: withSetup ? "setup" : null,
        testCmd: "test",
        deps: { runTestCmd, gitRunner: fakeGit(() => ({})).runner },
      });
      const { merges: _merges, ...outcome } = group.trialMerge;
      const label = JSON.stringify(runs);
      expect(outcome, label).toStrictEqual(expected);
      expect(runTestCmd, label).toHaveBeenCalledTimes(runs.length);
    }
  } finally {
    warnings.mockRestore();
  }
});
