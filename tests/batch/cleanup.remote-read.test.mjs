import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { cleanupLoop } from "../../src/batch/cleanup.mjs";
import { createLoopWorkTree } from "../../src/batch/git.mjs";
import { acquireClaim } from "../../src/batch/store.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";

const SECRET = "user:secret";
const TOKEN = "token=secret";
const remoteRead = vi.hoisted(() => ({ stderr: "" }));

// The stub keeps the remote base read failing with the current credential-bearing URL, while every
// other Git call of the cleanup checks stays real.
vi.mock("../../src/batch/git.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    fetchRemoteBranch: async () => null,
    git: async (args, cwd, options) => {
      if (args[0] === "ls-remote") {
        return { exitCode: 128, stdout: "", stderr: remoteRead.stderr, timedOut: false };
      }
      return real.git(args, cwd, options);
    },
  };
});

const REPO_KEY = "abcabcabcabc";
let repo;
let workTree;
let recorded;
let runsRoot;

beforeAll(async () => {
  const main = await createTempRepo();
  const base = (await execa("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: main })).stdout;
  const remote = await mkdtemp(join(tmpdir(), "batch-remote-read-"));
  await execa("git", ["init", "--bare"], { cwd: remote });
  await execa("git", ["remote", "add", "origin", remote], { cwd: main });
  await execa("git", ["push", "-u", "origin", base], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: main });
  const root = await mkdtemp(join(tmpdir(), "batch-remote-read-root-"));
  workTree = join(root, "issue-7");
  recorded = await createLoopWorkTree({
    repo: main,
    base,
    workTree,
    branch: "batch/b1/remote-read",
  });
  await execa("git", ["commit", "--allow-empty", "-m", "work on the issue"], { cwd: workTree });
  runsRoot = await mkdtemp(join(tmpdir(), "batch-remote-read-runs-"));
  await acquireClaim(runsRoot, REPO_KEY, 7, {
    batchId: "b1",
    repo: main,
    workTree,
    pid: process.pid,
    startTime: null,
  });
  repo = { main, remote, base, root };
});

afterAll(async () => {
  if (repo) {
    await removePath(repo.root);
    await removePath(repo.remote);
    await removePath(repo.main);
  }
  if (runsRoot) await removePath(runsRoot);
});

function runCleanup() {
  return cleanupLoop({
    manifest: {
      id: "b1",
      repo: repo.main,
      repoKey: REPO_KEY,
      base: repo.base,
      workTreeRoot: repo.root,
      issues: [7],
      settings: { loops: 1, maxSteps: 10 },
    },
    loop: {
      issue: 7,
      status: "succeeded",
      pr: 5,
      workTree: recorded,
      branch: "batch/b1/remote-read",
    },
    runsRoot,
    gh: null,
  });
}

// Usefulness: a failed remote read whose stderr holds a URL with userinfo and a query token keeps
// neither secret in the reason.
test("a remote read error masks a credential-bearing URL", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://${SECRET}@example.test/repo?${TOKEN}': The requested URL returned error: 403`;
  const result = await runCleanup();
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("the remote read failed:");
  expect(result.reason).toContain("<remote>");
  expect(result.reason).not.toContain(SECRET);
  expect(result.reason).not.toContain(TOKEN);
  expect(result.reason).not.toContain("example.test");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});

// Usefulness: a quoted URL whose path holds an apostrophe is masked through its closing apostrophe,
// so a query credential after the apostrophe is removed and the detail after the quote remains.
test("a remote read error masks a quoted URL with an apostrophe in its path", async () => {
  remoteRead.stderr = `fatal: unable to access 'https://${SECRET}@example.test/repo's-path?${TOKEN}': The requested URL returned error: 404`;
  const result = await runCleanup();
  expect(result.removed).toBe(false);
  expect(result.reason).toContain("the remote read failed:");
  expect(result.reason).toContain("<remote>");
  expect(result.reason).not.toContain(SECRET);
  expect(result.reason).not.toContain(TOKEN);
  expect(result.reason).not.toContain("example.test");
  expect(result.reason).toContain("The requested URL returned error: 404");
  expect((await stat(workTree)).isDirectory()).toBe(true);
});
