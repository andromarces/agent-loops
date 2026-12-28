import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { execBounded } from "../../src/lib/exec.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { overlapReportOf } from "../../src/role/overlap.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";

// Passes through, so only a test that sets an implementation replaces a Git read.
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, execBounded: vi.fn(real.execBounded) };
});

const dirs = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await removePath(dir);
});

/**
 * A temp repository and one linked work tree per name, each branched from the repository's
 * head after `seed`. Returns the base branch name and the work tree paths.
 */
async function repoWithWorkTrees(names, seed = null) {
  const repo = await createTempRepo();
  dirs.push(repo);
  if (seed) await seed(repo);
  const base = (
    await execa("git", ["symbolic-ref", "--short", "HEAD"], { cwd: repo })
  ).stdout.trim();
  const root = await mkdtemp(join(tmpdir(), "role-overlap-trees-"));
  dirs.push(root);
  const trees = [];
  for (const name of names) {
    const path = join(root, name);
    await execa("git", ["worktree", "add", "-b", name, path, base], { cwd: repo });
    trees.push(path);
  }
  return { repo, base, trees };
}

async function commitFile(tree, path, content) {
  await mkdir(dirname(join(tree, path)), { recursive: true });
  await writeFile(join(tree, path), content);
  await execa("git", ["add", "--", path], { cwd: tree });
  await execa("git", ["commit", "-m", `change ${path}`], { cwd: tree });
}

/** Commits a gitlink at `sub` that points at a new commit object, without a checked-out submodule. */
async function commitGitlink(tree, message) {
  const head = (await execa("git", ["rev-parse", "HEAD"], { cwd: tree })).stdout.trim();
  const treeSha = (await execa("git", ["rev-parse", "HEAD^{tree}"], { cwd: tree })).stdout.trim();
  const target = (
    await execa("git", ["commit-tree", treeSha, "-p", head, "-m", message], { cwd: tree })
  ).stdout.trim();
  await execa("git", ["update-index", "--add", "--cacheinfo", `160000,${target},sub`], {
    cwd: tree,
  });
  await execa("git", ["commit", "-m", message], { cwd: tree });
}

/** Runs `overlap` in-process and returns its envelope with the captured warnings. */
async function runOverlap(cwds, base = null) {
  const args = parseRoleArgs([
    "overlap",
    ...cwds.flatMap((cwd) => ["--cwd", cwd]),
    ...(base === null ? [] : ["--base", base]),
  ]);
  const warnings = [];
  const result = await executeRoleCommand(args, { warn: (message) => warnings.push(message) });
  return { args, warnings, ...result };
}

// Usefulness: two run heads that change a common file are one group with that path, so the parent
// sees the combined-validation need without a merge.
test("a shared path forms one group with that path", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await commitFile(trees[0], "shared.txt", "a\n");
  await commitFile(trees[1], "shared.txt", "b\n");

  const { args, warnings, exitCode, payload } = await runOverlap(trees, base);

  expect(exitCode).toBe(0);
  expect(payload).toEqual({
    status: "ok",
    groups: [{ cwds: args.cwds, paths: ["shared.txt"] }],
    unknown: [],
  });
  expect(warnings).toEqual([]);
});

// Usefulness: run heads with no common file report no group, so a proved no-overlap stays distinct
// from an unreadable one.
test("no shared file reports no group", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await commitFile(trees[0], "left.txt", "a\n");
  await commitFile(trees[1], "right.txt", "b\n");

  const { exitCode, payload } = await runOverlap(trees, base);

  expect(exitCode).toBe(0);
  expect(payload).toEqual({ status: "ok", groups: [], unknown: [] });
});

// Usefulness: a work tree whose changed-file read fails is reported as unknown with a warning that
// names it, while the readable pair still reports its group, so a failure never reads as no overlap.
test("a failed changed-file read reports that work tree as unknown", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await commitFile(trees[0], "shared.txt", "a\n");
  await commitFile(trees[1], "shared.txt", "b\n");
  const root = await mkdtemp(join(tmpdir(), "role-overlap-missing-"));
  dirs.push(root);
  const missing = join(root, "not-a-repo");

  const { args, warnings, exitCode, payload } = await runOverlap([...trees, missing], base);

  expect(exitCode).toBe(0);
  expect(payload).toEqual({
    status: "ok",
    groups: [{ cwds: args.cwds.slice(0, 2), paths: ["shared.txt"] }],
    unknown: [args.cwds[2]],
  });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(args.cwds[2]);
  expect(payload.unknown).not.toEqual([]);
});

// Usefulness: the same work tree named by the os.tmpdir() spelling and by its realpath is one work
// tree, so it can never form a group with itself. The spellings can be equal on a runner that
// already gives a canonical temp path; the case then still passes and exercises the alias where
// the runner provides one (the Windows 8.3 temp path and the macOS /var path are two).
test("a duplicate work tree spelling never groups with itself", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await commitFile(trees[0], "only-a.txt", "a\n");
  await commitFile(trees[1], "only-b.txt", "b\n");

  const { exitCode, payload } = await runOverlap(
    [trees[0], realpathSync.native(trees[0]), trees[1]],
    base,
  );

  expect(exitCode).toBe(0);
  expect(payload).toEqual({ status: "ok", groups: [], unknown: [] });
});

// Usefulness: a duplicate work tree is reported once, under the first --cwd spelling, so the
// member list does not repeat a run.
test("a duplicate work tree is reported once under the first spelling", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await commitFile(trees[0], "shared.txt", "a\n");
  await commitFile(trees[1], "shared.txt", "b\n");

  const { args, exitCode, payload } = await runOverlap(
    [trees[0], realpathSync.native(trees[0]), trees[1]],
    base,
  );

  expect(exitCode).toBe(0);
  expect(payload).toEqual({
    status: "ok",
    groups: [{ cwds: [args.cwds[0], args.cwds[2]], paths: ["shared.txt"] }],
    unknown: [],
  });
});

// Usefulness: a subdirectory --cwd reports toplevel paths, and a user's diff.relative=true cannot
// narrow the list, so the paths match a toplevel --cwd.
test("a subdirectory --cwd reports toplevel paths", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await execa("git", ["config", "diff.relative", "true"], { cwd: trees[0] });
  await commitFile(trees[0], "src/shared.txt", "a\n");
  await commitFile(trees[0], "root.txt", "a\n");
  await commitFile(trees[1], "src/shared.txt", "b\n");
  await commitFile(trees[1], "root.txt", "b\n");

  const { args, exitCode, payload } = await runOverlap([join(trees[0], "src"), trees[1]], base);

  expect(exitCode).toBe(0);
  expect(payload).toEqual({
    status: "ok",
    groups: [{ cwds: args.cwds, paths: ["root.txt", "src/shared.txt"] }],
    unknown: [],
  });
});

// Usefulness: a rename in one run and an edit of the same old path in another form one group that
// holds the old path, so rename detection cannot hide the overlap.
test("a renamed shared path forms one group with the old path", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"], async (repo) => {
    await commitFile(repo, "shared.txt", "base\n");
    await execa("git", ["config", "diff.renames", "true"], { cwd: repo });
  });
  await execa("git", ["mv", "shared.txt", "renamed.txt"], { cwd: trees[0] });
  await execa("git", ["commit", "-m", "rename shared"], { cwd: trees[0] });
  await commitFile(trees[1], "shared.txt", "edited\n");

  const { args, exitCode, payload } = await runOverlap(trees, base);

  expect(exitCode).toBe(0);
  expect(payload).toEqual({
    status: "ok",
    groups: [{ cwds: args.cwds, paths: ["shared.txt"] }],
    unknown: [],
  });
});

// Usefulness: a submodule update is not dropped by diff.ignoreSubmodules=all, so two runs that
// change the same submodule form one group. The gitlink needs no checked-out submodule.
test("a submodule update forms one group under diff.ignoreSubmodules=all", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await commitGitlink(trees[0], "first submodule target");
  await commitGitlink(trees[1], "second submodule target");
  await execa("git", ["config", "diff.ignoreSubmodules", "all"], { cwd: trees[0] });

  const { args, exitCode, payload } = await runOverlap(trees, base);

  expect(exitCode).toBe(0);
  expect(payload).toEqual({
    status: "ok",
    groups: [{ cwds: args.cwds, paths: ["sub"] }],
    unknown: [],
  });
});

// Usefulness: when the base ref resolves to a different commit in each work tree, every work tree
// is unknown with a warning, so no changed-file read compares against different bases.
test("a base ref that resolves to different commits reports every work tree unknown", async () => {
  const { trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await commitFile(trees[0], "a.txt", "a\n");
  await commitFile(trees[1], "b.txt", "b\n");

  const { args, warnings, exitCode, payload } = await runOverlap(trees, "HEAD");

  expect(exitCode).toBe(0);
  expect(payload).toEqual({ status: "ok", groups: [], unknown: args.cwds });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("different commits");
});

// Usefulness: without --base, a work tree with no origin/HEAD is unknown with a warning that
// suggests --base, never a guessed branch.
test("a work tree with no origin/HEAD is unknown and suggests --base", async () => {
  const { trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  await commitFile(trees[0], "shared.txt", "a\n");
  await commitFile(trees[1], "shared.txt", "b\n");

  const { args, warnings, exitCode, payload } = await runOverlap(trees);

  expect(exitCode).toBe(0);
  expect(payload).toEqual({ status: "ok", groups: [], unknown: args.cwds });
  expect(warnings).toHaveLength(2);
  for (const warning of warnings) {
    expect(warning).toContain("origin/HEAD");
    expect(warning).toContain("--base");
  }
});

// Usefulness: overlap takes only --cwd, --base, --verbose, and --help, so a flag that belongs to a
// run, including --parent-session, is refused before any read.
test("overlap refuses a flag outside its documented set", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  const cases = [
    ["--parent-session", "parent-1"],
    ["--task", "Other task."],
    ["--transcript", "transcript.jsonl"],
    ["--pr", "12"],
    ["--require-ci", "12"],
  ];

  for (const flags of cases) {
    const args = parseRoleArgs([
      "overlap",
      "--cwd",
      trees[0],
      "--cwd",
      trees[1],
      "--base",
      base,
      ...flags,
    ]);
    const result = await executeRoleCommand(args, { warn: () => {} });
    expect(result.exitCode, flags[0]).toBe(1);
    expect(result.payload.error, flags[0]).toMatch(/overlap/);
  }
});

// Usefulness: the command refuses fewer than two work trees, because one work tree can never share
// a path with another run.
test("fewer than two work trees is a usage error", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a"]);
  const args = parseRoleArgs(["overlap", "--cwd", trees[0], "--base", base]);

  const { exitCode, payload } = await executeRoleCommand(args, { warn: () => {} });

  expect(exitCode).toBe(1);
  expect(payload.status).toBe("error");
  expect(payload.error).toContain("two or more --cwd");
});

// Usefulness: a Git read that the bound gave up on names that cause, never a missing work tree.
test.each([
  ["timedOut", "git rev-parse timed out after 120000 ms"],
  ["isCanceled", "git rev-parse was canceled"],
])("a Git read with %s reports the work trees unknown with the cause", async (flag, cause) => {
  const gaveUp = { exitCode: undefined, stdout: "", stderr: "", [flag]: true };
  vi.mocked(execBounded).mockResolvedValueOnce(gaveUp).mockResolvedValueOnce(gaveUp);
  const warnings = [];

  const report = await overlapReportOf({
    cwds: ["a", "b"],
    warn: (message) => warnings.push(message),
  });

  expect(report).toEqual({ groups: [], unknown: ["a", "b"] });
  expect(warnings).toEqual([`work tree a: ${cause}`, `work tree b: ${cause}`]);
});

// Usefulness: acceptance (ADR 0391) — a role overlap group caps shared paths at 20 with a count.
test("more than 20 shared paths are capped with pathsCount", async () => {
  const { base, trees } = await repoWithWorkTrees(["run-a", "run-b"]);
  const names = Array.from(
    { length: 21 },
    (_, index) => `shared-${String(index).padStart(2, "0")}.txt`,
  );
  for (const [index, tree] of trees.entries()) {
    for (const name of names) await writeFile(join(tree, name), `${index}\n`);
    await execa("git", ["add", "--", ...names], { cwd: tree });
    await execa("git", ["commit", "-m", "shared paths"], { cwd: tree });
  }
  const { exitCode, payload } = await runOverlap(trees, base);
  expect(exitCode).toBe(0);
  expect(payload.groups).toHaveLength(1);
  expect(payload.groups[0].paths).toHaveLength(20);
  expect(payload.groups[0].pathsCount).toBe(21);
});
