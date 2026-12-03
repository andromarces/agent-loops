// Trial-merges each batch overlap group in a detached work tree
// (adr/0191-trial-merge-and-test-each-batch-overlap-group.md). It pushes nothing.
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { logInfo, logWarn } from "../lib/log.mjs";
import { canonicalPath, samePath } from "../lib/canonical-path.mjs";
import { git, pathIdentity } from "./git.mjs";
import { runSetup } from "./worker.mjs";

const MERGE_IDENTITY = ["-c", "user.name=agent-loop", "-c", "user.email=agent-loop@localhost"];
const DEFAULT_TIMEOUT_SECONDS = 600;

/** The pull request of one loop, declared first, else undeclared, or null. */
function pullRequestOf(loop) {
  if (Number.isInteger(loop.pr)) return loop.pr;
  return Number.isInteger(loop.prUndeclared) ? loop.prUndeclared : null;
}

/** The pull requests of a group in the order of the manifest loops, without repeats. */
function mergeOrderOf(group, loops) {
  const wanted = new Set(group.pulls);
  const order = [];
  for (const loop of loops) {
    if (loop.status !== "succeeded") continue;
    const pr = pullRequestOf(loop);
    if (pr !== null && wanted.has(pr) && !order.includes(pr)) order.push(pr);
  }
  return order;
}

/** The unmerged paths of a stopped merge, read from the index. */
async function conflictedPaths(workTree) {
  const result = await git(["diff", "--name-only", "--diff-filter=U", "-z"], workTree);
  return result.exitCode === 0 ? result.stdout.split("\0").filter(Boolean) : [];
}

/** The failure text of one Git result. */
function gitError(noun, result) {
  return "git " + noun + " failed: " + (result.stderr || "exit " + result.exitCode);
}

/**
 * Merges the group heads in manifest order. Returns the merge entries and whether every head
 * merged cleanly. A conflict aborts its merge and continues with the next head.
 */
async function mergeHeads({ workTree, order, signal, label }) {
  const merges = [];
  let clean = true;
  for (const pr of order) {
    if (signal?.aborted) {
      clean = false;
      break;
    }
    const ref = "refs/pull/" + pr + "/head";
    const fetched = await git(["fetch", "--no-tags", "origin", ref], workTree, { signal });
    if (fetched.exitCode !== 0) {
      const error = gitError("fetch", fetched);
      merges.push({ pr, head: null, conflicts: [], error });
      clean = false;
      logWarn("trial merge " + label + ": pull request " + pr + ": " + error);
      continue;
    }
    const headRead = await git(["rev-parse", "FETCH_HEAD"], workTree, { signal });
    if (headRead.exitCode !== 0) {
      const error = gitError("rev-parse", headRead);
      merges.push({ pr, head: null, conflicts: [], error });
      clean = false;
      logWarn("trial merge " + label + ": pull request " + pr + ": " + error);
      continue;
    }
    const head = headRead.stdout;
    const merged = await git([...MERGE_IDENTITY, "merge", "--no-ff", "--no-edit", head], workTree, {
      signal,
    });
    if (merged.exitCode === 0) {
      merges.push({ pr, head, conflicts: [] });
      continue;
    }
    const conflicts = await conflictedPaths(workTree);
    await git(["merge", "--abort"], workTree);
    clean = false;
    if (conflicts.length > 0) {
      merges.push({ pr, head, conflicts });
      logWarn(
        "trial merge " + label + ": pull request " + pr + " conflicts in " + conflicts.join(", "),
      );
      continue;
    }
    const error = gitError("merge", merged);
    merges.push({ pr, head, conflicts: [], error });
    logWarn("trial merge " + label + ": pull request " + pr + ": " + error);
  }
  return { merges, clean };
}

/** Runs the optional setup command, then the test command. Returns passed, failed, or skipped. */
async function runTests(options) {
  const { workTree, setupCmd, setupTimeout, testCmd, testCmdTimeout, signal, deps, label } =
    options;
  if (setupCmd) {
    const setupOk = await runSetup({
      command: setupCmd,
      workTree,
      timeoutSeconds: setupTimeout ?? DEFAULT_TIMEOUT_SECONDS,
      signal,
      deps,
    });
    if (!setupOk) {
      logWarn("trial merge " + label + ": the setup command failed");
      return "failed";
    }
  }
  if (testCmd === null || testCmd === undefined) return "skipped";
  const passed = await runSetup({
    command: testCmd,
    workTree,
    timeoutSeconds: testCmdTimeout ?? DEFAULT_TIMEOUT_SECONDS,
    signal,
    deps,
  });
  if (!passed) logWarn("trial merge " + label + ": the test command failed");
  return passed ? "passed" : "failed";
}

/**
 * Removes the detached work tree and its registration. A removal failure logs one warning and
 * never throws, so cleanup also runs after a cancel.
 */
async function removeTrialWorkTree(repo, workTree) {
  try {
    await git(["worktree", "remove", "--force", workTree], repo);
    await git(["worktree", "prune"], repo);
    const identity = await pathIdentity(workTree);
    const listed = (await git(["worktree", "list", "--porcelain"], repo)).stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
    const wanted = await canonicalPath(workTree);
    const registered = [];
    for (const path of listed) registered.push(await canonicalPath(path));
    if (identity !== null || registered.some((path) => samePath(path, wanted))) {
      logWarn("trial merge: the temporary work tree " + workTree + " remains after removal");
    }
  } catch (err) {
    logWarn("trial merge: the temporary work tree removal failed: " + (err?.message ?? err));
  }
}

/** Trial-merges one group and removes its work tree on every exit path. */
async function trialMergeGroup(options) {
  const { group, loops, repo, base, workTreeRoot, signal } = options;
  const label = group.pulls.join(",");
  logInfo("trial merge group " + label + ": started");
  let workTree = null;
  let merges = [];
  let tests = "skipped";
  let failure = null;
  try {
    await mkdir(workTreeRoot, { recursive: true });
    workTree = await mkdtemp(join(workTreeRoot, "trial-merge-"));
    const added = await git(["worktree", "add", "--detach", workTree, "origin/" + base], repo, {
      signal,
    });
    if (added.exitCode !== 0) {
      failure = gitError("worktree add", added);
      logWarn("trial merge group " + label + ": " + failure);
    } else {
      const order = mergeOrderOf(group, loops);
      const merged = await mergeHeads({ workTree, order, signal, label });
      merges = merged.merges;
      if (merged.clean && !signal?.aborted) {
        tests = await runTests({ ...options, workTree, label });
      }
    }
  } catch (err) {
    failure = err?.message ?? String(err);
    logWarn("trial merge group " + label + ": " + failure);
  } finally {
    if (workTree !== null) await removeTrialWorkTree(repo, workTree);
  }
  logInfo("trial merge group " + label + ": finished with tests " + tests);
  return {
    ...group,
    trialMerge: { merges, tests, ...(failure === null ? {} : { error: failure }) },
  };
}

/**
 * Trial-merges every overlap group and returns the group entries with their trialMerge result.
 * Each group gets a detached work tree on origin/base. The step writes no remote ref.
 * @param {{ groups: Array<{ pulls: number[], paths: string[] }>, loops: Array<object>, repo: string,
 *   base: string, workTreeRoot: string, setupCmd?: string | null, setupTimeout?: number | null,
 *   testCmd?: string | null, testCmdTimeout?: number | null, signal?: AbortSignal | null,
 *   deps?: object }} options
 * @returns {Promise<Array<object>>}
 */
export async function trialMergeGroupsOf(options) {
  const results = [];
  for (const group of options.groups) {
    results.push(await trialMergeGroup({ ...options, group }));
  }
  return results;
}
