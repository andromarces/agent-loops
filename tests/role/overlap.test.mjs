import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, expect, test } from "vite-plus/test";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";

const dirs = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await removePath(dir);
});

/**
 * A temp repository and one linked work tree per name, each branched from the repository's
 * initial head. Returns the base branch name and the work tree paths.
 */
async function repoWithWorkTrees(names) {
  const repo = await createTempRepo();
  dirs.push(repo);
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
  await writeFile(join(tree, path), content);
  await execa("git", ["add", "--", path], { cwd: tree });
  await execa("git", ["commit", "-m", `change ${path}`], { cwd: tree });
}

/** Runs `overlap` in-process and returns its envelope with the captured warnings. */
async function runOverlap(cwds, base) {
  const args = parseRoleArgs(["overlap", ...cwds.flatMap((cwd) => ["--cwd", cwd]), "--base", base]);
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
