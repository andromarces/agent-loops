import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { inject, vi } from "vite-plus/test";
import { removePath } from "./fs-helpers.mjs";
import { LINKED_TEMPLATE_KEY, TEMPLATE_KEY } from "./git-template-setup.mjs";

/** The seed that every caller takes when it passes none: the pair template needs no per-case seed. */
const DEFAULT_SEED = async () => {};

/** A path as Git writes it in `.git` files and worktree metadata: absolute, with `/` separators. */
const gitPath = (path) => path.replaceAll("\\", "/");

/** Points a copied linked work tree at its copied main work tree, replacing the template paths. */
async function relocateLinkedWorkTree(main, linked) {
  const [id] = await readdir(join(main, ".git", "worktrees"));
  const gitdir = join(main, ".git", "worktrees", id);
  // A Windows file named `.git` refuses a truncating open, so the new text lands by rename.
  const put = async (path, text) => {
    const staged = `${path}.relocate`;
    await writeFile(staged, text);
    await rename(staged, path);
  };
  await put(join(linked, ".git"), `gitdir: ${gitPath(gitdir)}\n`);
  await put(join(gitdir, "gitdir"), `${gitPath(join(linked, ".git"))}\n`);
}

// One immutable repository per run, seeded by the global setup and provided to every test file.
// Each case copies it, so the copy holds its own `.git`, with no alternates file and no path to
// the template. A change in a copy therefore reaches neither the template nor another copy.
// The global teardown removes the template.
function templatePath() {
  return inject(TEMPLATE_KEY);
}

/**
 * Creates a temporary git repository with one initial commit (`init.txt`). Copies the template
 * that the global setup provides. Side effect: leaves a directory in the OS temp dir.
 * Callers must remove it with `removePath`.
 */
export async function createTempRepo() {
  const template = templatePath();
  const dir = await mkdtemp(join(tmpdir(), "runtime-test-repo-"));
  await cp(template, dir, { recursive: true });
  return dir;
}

/**
 * Creates a main work tree with one commit and a linked work tree on a new
 * branch `run`, both under one temp directory. Copies the template that the global setup
 * provides. A case with no seed copies the linked pair of the global setup and rewrites its
 * two absolute path records, so it starts no `git worktree add`; a case that seeds commits
 * after the work tree exists adds it per case, because its branch must hold the seed commit.
 * `ignore` lines go to the shared `.git/info/exclude`. `seed(main)` runs after the first
 * commit and before the linked work tree exists. `mainName` and `linkedName` name the two
 * directories. Callers remove `base` with `removePath`.
 */
export async function createLinkedWorkTree({
  ignore = [],
  seed = DEFAULT_SEED,
  mainName = "main",
  linkedName = "linked",
  linkedWorkTree = true,
} = {}) {
  const base = await mkdtemp(join(tmpdir(), "linked-test-"));
  const main = join(base, mainName);
  const linked = join(base, linkedName);
  const pair = seed === DEFAULT_SEED ? inject(LINKED_TEMPLATE_KEY) : null;
  await cp(pair?.main ?? templatePath(), main, { recursive: true });
  await writeFile(join(main, ".git", "info", "exclude"), `${ignore.join("\n")}\n`);
  await seed(main);
  // A case that answers every linked read from memory needs no Git work tree there.
  if (!linkedWorkTree) {
    await mkdir(linked);
  } else if (pair) {
    await cp(pair.linked, linked, { recursive: true });
    await relocateLinkedWorkTree(main, linked);
  } else {
    await execa("git", ["worktree", "add", linked, "-b", "run"], { cwd: main });
  }
  return { base, main, linked };
}

/**
 * Copies the main and linked work tree pair that an earlier `createLinkedWorkTree` call built, and
 * rewrites its two absolute path records, so the copy starts no `git` process. The copy holds the
 * commits of the source at copy time; a change in the copy reaches neither the source nor another
 * copy. A case that needs the same seeded repository as every other case copies one shared pair.
 * Callers remove `base` with `removePath`.
 */
export async function copyLinkedWorkTree(source) {
  const base = await mkdtemp(join(tmpdir(), "linked-test-"));
  await cp(source.base, base, { recursive: true });
  const main = join(base, "main");
  const linked = join(base, "linked");
  await relocateLinkedWorkTree(main, linked);
  return { base, main, linked };
}

// A clean repo at `CLEAN_REPO_HEAD`, answered from memory for a test that routes
// `execa` through a double. The real snapshot code still runs over these answers,
// and only the `git` processes are gone. Each reply holds the bytes `git` prints,
// and `answer` applies the `stripFinalNewline` option as execa does. Only the exact
// argument arrays that the code under test sends are answered, compared element by
// element. Any other `git` call, including a changed flag, flag order, or two
// arguments joined into one element, throws. A `cwd` that does not exist fails
// as execa does with `reject: false`: no exit code, `code: "ENOENT"`, empty output.
// `cleanRepoGit` answers the Git guards and reads from memory: `assertGitWorkTree` and `snapshot`
// (`src/lib/snapshot.mjs`), `locateLocalFiles` (`src/lib/local-files.mjs`), `readSharedGit`
// (`src/lib/evidence/shared-git.mjs`), `readMainWorkTree` (`src/lib/evidence/main-work-tree-change.mjs`),
// `readLockfiles` (`src/lib/evidence/lockfile-change.mjs`), `resolveWorkerPr` (`src/lib/worker-pr.mjs`),
// and `readWorkTreePr` (`src/lib/work-tree-pr.mjs`).
// These cases assert no Git result.
export const CLEAN_REPO_HEAD = "1111111111111111111111111111111111111111";
export const CLEAN_REPO_BRANCH = "main";

export function cleanRepoGit(command, args, options) {
  assert.equal(command, "git");
  if (!existsSync(options.cwd)) {
    return { exitCode: undefined, failed: true, code: "ENOENT", stdout: "", stderr: "" };
  }
  // execa strips one final newline from stdout unless `stripFinalNewline` is false.
  const answer = (stdout) => ({
    exitCode: 0,
    stdout: options?.stripFinalNewline === false ? stdout : stdout.replace(/\r?\n$/, ""),
    stderr: "",
  });
  switch (JSON.stringify(args)) {
    case '["rev-parse","--is-inside-work-tree"]':
      return answer("true\n");
    // The directory holds a `.git` directory, which is the common Git directory.
    case '["rev-parse","--git-common-dir"]':
      return answer(".git\n");
    case '["rev-parse","--show-toplevel"]':
      return answer(`${options.cwd}\n`);
    case '["rev-parse","--verify","-q","HEAD"]':
      return answer(`${CLEAN_REPO_HEAD}\n`);
    case '["symbolic-ref","--short","-q","HEAD"]':
      return answer(`${CLEAN_REPO_BRANCH}\n`);
    case '["status","--porcelain=v1","-z","--untracked-files=all"]':
    case '["ls-files","--stage","-z"]':
    case '["ls-files","-z","--cached","--others","--exclude-standard"]':
    case '["config","-z","--list","--show-scope"]':
      return answer("");
    // No branch remote is set and no `origin` remote exists, as in a repository with no remote.
    case '["config","--get","branch.main.remote"]':
      return { exitCode: 1, stdout: "", stderr: "" };
    case '["remote","get-url","origin"]':
      return { exitCode: 2, stdout: "", stderr: "" };
    // No remote is configured, so `git remote` lists nothing and exits 0.
    case '["remote"]':
      return answer("");
    // The directory is the only work tree, on branch `main`, in the `--porcelain -z`
    // format: NUL-ended `worktree`, `HEAD`, and `branch` fields, then an empty field.
    // The init copy of local files has no main work tree to copy from.
    case '["worktree","list","--porcelain","-z"]':
      return answer(`worktree ${options.cwd}\0HEAD ${CLEAN_REPO_HEAD}\0branch refs/heads/main\0\0`);
    // The hook-outside-slot evidence reads no entry in a clean repository, so it reports no hook.
    case '["reflog","show","HEAD","--date=unix","--format=%gD%x1f%gs"]':
    case '["for-each-ref","--format=%(refname)","refs/remotes/"]':
      return answer("");
    default:
      throw new Error(`unexpected git call: ${JSON.stringify(args)}`);
  }
}

/**
 * A temporary directory that holds a `.git` directory, for a test that routes `git` through
 * `cleanRepoGit`. The directory is not a repository: only the double answers for it, so the test
 * starts no `git` process. The caller removes it with `removePath`.
 */
export async function createCleanRepoDir() {
  const dir = await mkdtemp(join(tmpdir(), "clean-repo-"));
  await mkdir(join(dir, ".git"));
  return dir;
}

/**
 * A linked work tree whose main checkout holds an ignored `.env` with `KEY=<secret>`. The tree's
 * `base` is appended to `bases`, so the caller's `afterEach` removes it.
 */
export async function createLinkedWithEnv(secret, bases) {
  const tree = await createLinkedWorkTree({ ignore: [".env"] });
  bases.push(tree.base);
  await writeFile(join(tree.main, ".env"), `KEY=${secret}\n`);
  return tree;
}

/**
 * Builds `withContinueRepo(fn)` for a test file whose hoisted `execa` mock reads `gitDouble.answer`.
 * It runs `fn(repo, transcriptPath, errorSpy)` with a clean exit-code and error state. The repo is
 * a directory with a `.git` directory and `git` is answered from memory (`cleanRepoGit`), so the
 * test starts no `git` process. The repo is removed afterwards.
 */
export function createWithContinueRepo(gitDouble) {
  return async function withContinueRepo(fn) {
    const repo = await createCleanRepoDir();
    gitDouble.answer = cleanRepoGit;
    const origExitCode = process.exitCode;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await fn(repo, join(repo, "run.json"), errorSpy);
    } finally {
      process.exitCode = origExitCode;
      errorSpy.mockRestore();
      logSpy.mockRestore();
      gitDouble.answer = null;
      await removePath(repo);
    }
  };
}

/**
 * A `git` double that puts a cancel inside the post-turn snapshot by construction. The adapter
 * calls `arm()` as its last act, so the next `git` call is that snapshot. It aborts `controller`
 * and then answers as `cleanRepoGit`. `fired` is true once the abort ran, so a test can assert that
 * it reached the window.
 */
export function gitAbortingPostTurn(controller) {
  const window = {
    fired: false,
    armed: false,
    arm: () => {
      window.armed = true;
    },
    git: (command, args, options) => {
      if (window.armed && !window.fired) {
        window.fired = true;
        controller.abort();
      }
      return cleanRepoGit(command, args, options);
    },
  };
  return window;
}

/**
 * A `git` double that answers the named role-level reads from memory and passes every other command
 * to real `git`. A group is true when the case asserts no result from it: `sharedGit`, `lockfile`,
 * and `mainWorkTree`. The work tree snapshot and the local-file copy always stay real.
 */
// The evidence reads that every worker turn makes. A clean repository has no reflog entry in
// the turn window, so the hook-outside-slot field carries nothing.
const NO_HOOK_EVIDENCE = new Set([
  '["reflog","show","HEAD","--date=unix","--format=%gD%x1f%gs"]',
  '["for-each-ref","--format=%(refname)","refs/remotes/"]',
]);

export function roleReadsGit({ sharedGit = false, lockfile = false, mainWorkTree = false } = {}) {
  const groups = [
    [
      sharedGit,
      new Set([
        '["config","-z","--list","--show-scope"]',
        '["config","--get","branch.main.remote"]',
        '["remote","get-url","origin"]',
      ]),
    ],
    [lockfile, new Set(['["ls-files","-z","--cached","--others","--exclude-standard"]'])],
    // One work tree, so the main work tree read finds none and reads nothing from it.
    [mainWorkTree, new Set(['["worktree","list","--porcelain","-z"]'])],
  ];
  return (command, args, options) => {
    if (command !== "git") return undefined;
    const key = JSON.stringify(args);
    if (NO_HOOK_EVIDENCE.has(key)) return cleanRepoGit(command, args, options);
    for (const [enabled, answers] of groups) {
      if (enabled && answers.has(key)) return cleanRepoGit(command, args, options);
    }
    return undefined;
  };
}

// `cleanRepoGit` for a repo with no tracked files, whose `status` lists each regular
// file in the top level of the directory as untracked, read from the real work tree
// at call time. A write by the test command or an agent therefore shows up in the
// next snapshot, as it does under real `git`, and no `git` process runs. Files in
// subdirectories are not listed.
export async function untrackedFilesGit(command, args, options) {
  if (JSON.stringify(args) !== '["status","--porcelain=v1","-z","--untracked-files=all"]') {
    return cleanRepoGit(command, args, options);
  }
  const entries = await readdir(options.cwd, { withFileTypes: true });
  const stdout = entries
    .filter((entry) => entry.isFile())
    .map((entry) => `?? ${entry.name}\0`)
    .join("");
  return { exitCode: 0, stdout, stderr: "" };
}

// `cleanRepoGit` for a directory that is a work tree only while it holds a `.git`
// entry. Without one, every `git` call exits 128 with git's "not a git repository"
// message, as real `git` does for lost Git metadata, and no `git` process runs. A
// directory that is gone fails as `cleanRepoGit` reports it.
export function gitWhileDotGitExists(command, args, options) {
  if (existsSync(join(options.cwd, ".git")) || !existsSync(options.cwd)) {
    return cleanRepoGit(command, args, options);
  }
  return {
    exitCode: 128,
    stdout: "",
    stderr: "fatal: not a git repository (or any of the parent directories): .git",
  };
}
