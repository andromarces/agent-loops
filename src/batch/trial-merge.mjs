// Trial-merges each batch overlap group in a detached work tree
// (adr/0191-trial-merge-and-test-each-batch-overlap-group.md). It pushes nothing.
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { logInfo, logWarn } from "../lib/log.mjs";
import { canonicalPath, samePath } from "../lib/canonical-path.mjs";
import { runTestCmd } from "../lib/test-cmd.mjs";
import { workTreeReadFailure } from "../lib/git-read.mjs";
import { git, gitFailureDetail, isFailedRead, pathIdentity } from "./git.mjs";

const MERGE_IDENTITY = ["-c", "user.name=agent-loop", "-c", "user.email=agent-loop@localhost"];
const DEFAULT_TIMEOUT_SECONDS = 600;
const SKIPPED_GROUP_REASON = "fewer than two succeeded loop pull requests";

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

/**
 * The groups the trial-merge step runs. With `all`, one group holds every succeeded loop pull
 * request in manifest order, with `allPulls: true`, whether or not paths overlap. Otherwise each
 * overlap group runs on its succeeded loop pull requests only, and a group with fewer than two
 * succeeded heads runs no trial. `notRun` names the reason no group runs, or null.
 * `skippedGroups` lists each left-out group with its reason.
 * @param {{ groups: Array<{ pulls: number[], paths: string[] }>, loops: Array<object>,
 *   all?: boolean }} options
 * @returns {{ groups: Array<object>, notRun: string | null,
 *   skippedGroups: Array<{ pulls: number[], reason: string }> }}
 */
export function trialMergePlanOf({ groups, loops, all = false }) {
  if (!all) {
    if (groups.length === 0) {
      return { groups: [], notRun: "no overlap group", skippedGroups: [] };
    }
    const runnable = [];
    const skippedGroups = [];
    for (const group of groups) {
      const pulls = mergeOrderOf(group, loops);
      if (pulls.length < 2) {
        skippedGroups.push({ pulls: group.pulls, reason: SKIPPED_GROUP_REASON });
      } else {
        runnable.push({ ...group, pulls });
      }
    }
    return {
      groups: runnable,
      notRun:
        runnable.length === 0 ? "no overlap group holds two succeeded loop pull requests" : null,
      skippedGroups,
    };
  }
  const pulls = [];
  for (const loop of loops) {
    if (loop.status !== "succeeded") continue;
    const pr = pullRequestOf(loop);
    if (Number.isInteger(pr) && !pulls.includes(pr)) pulls.push(pr);
  }
  if (pulls.length < 2) {
    return {
      groups: [],
      notRun: "fewer than two succeeded loops hold a pull request",
      skippedGroups: [],
    };
  }
  return {
    groups: [{ pulls, paths: [], allPulls: true }],
    notRun: null,
    skippedGroups: [],
  };
}

/**
 * The stored overlap groups that a plain `--trial-merge` leaves out because fewer than two of
 * their pull requests belong to succeeded loops, with the reason. Empty for `--trial-merge-all`,
 * for no trial merge, and before the batch ends.
 * @param {{ settings?: object, status?: string, overlapGroups?: Array<object>,
 *   loops?: Array<object> }} state
 * @returns {Array<{ pulls: number[], reason: string }>}
 */
export function trialMergeSkippedGroupsOf({
  settings = {},
  status,
  overlapGroups = [],
  loops = [],
}) {
  if (settings?.trialMergeAll === true || settings?.trialMerge !== true) return [];
  if (!TRIAL_MERGE_ENDED.has(status)) return [];
  const skipped = [];
  for (const group of overlapGroups) {
    if (mergeOrderOf(group, loops).length < 2) {
      skipped.push({ pulls: group.pulls, reason: SKIPPED_GROUP_REASON });
    }
  }
  return skipped;
}

// A batch in one of these states has ended, so a requested trial merge either ran or did not.
const TRIAL_MERGE_ENDED = new Set(["completed", "failed", "interrupted"]);

/**
 * The reason a batch that requested a trial merge has no result to show, or null. It reads the
 * stored setting, the stored result, the overlap report, and the succeeded loops, so a batch
 * written before this field existed and every exit path read the same rule.
 * @param {{ settings?: object, status?: string, trialMergeGroups?: Array<object>,
 *   overlapGroups?: Array<object>, loops?: Array<object> }} state
 * @returns {string | null}
 */
export function trialMergeNotRunOf({
  settings = {},
  status,
  trialMergeGroups,
  overlapGroups = [],
  loops = [],
}) {
  const all = settings?.trialMergeAll === true;
  if (!all && settings?.trialMerge !== true) return null;
  if (!TRIAL_MERGE_ENDED.has(status)) return null;
  if (Array.isArray(trialMergeGroups) && trialMergeGroups.length > 0) return null;
  if (status === "interrupted") {
    return "the batch was canceled before a trial merge result was recorded";
  }
  const plan = trialMergePlanOf({ groups: overlapGroups, loops, all });
  return plan.notRun ?? "the trial merge did not run";
}

/** The unmerged paths of a stopped merge, read from the index, or the error of a failed read. */
async function conflictedPaths(workTree, runner) {
  const result = await git(["diff", "--name-only", "--diff-filter=U", "-z"], workTree, {
    raw: true,
    runner,
  });
  return isFailedRead(result)
    ? { paths: [], error: gitError("diff", result) }
    : { paths: result.stdout.split("\0").filter(Boolean), error: null };
}

/** The failure text of one Git result. */
function gitError(noun, result) {
  return "git " + noun + " failed: " + gitFailureDetail(result);
}

/**
 * Merges the group heads in manifest order. Returns the merge entries and whether every head merged
 * cleanly. A conflict runs `merge --abort` and continues with the next head, unless that abort
 * timed out. A failed or timed-out fetch or head read records an error for that head and merges
 * nothing for it. A timed-out merge is not a conflict: it is recorded as an error, as is a failed
 * read of the conflicted paths, and `merge --abort` runs after each. The abort does not undo a
 * merge that committed. After a timed-out merge or merge abort, which can leave a commit, a lock,
 * or a half-merged index, each later head records an error and is not merged.
 */
async function mergeHeads({ workTree, order, signal, label, runner, headRunner }) {
  const merges = [];
  let clean = true;
  let blocked = null;
  for (const pr of order) {
    if (signal?.aborted) {
      clean = false;
      break;
    }
    if (blocked !== null) {
      merges.push({ pr, head: null, conflicts: [], error: blocked });
      logWarn("trial merge " + label + ": pull request " + pr + ": " + blocked);
      continue;
    }
    const ref = "refs/pull/" + pr + "/head";
    const fetched = await git(["fetch", "--no-tags", "--refmap=", "origin", ref], workTree, {
      signal,
      runner,
    });
    if (isFailedRead(fetched)) {
      const error = gitError("fetch", fetched);
      merges.push({ pr, head: null, conflicts: [], error });
      clean = false;
      logWarn("trial merge " + label + ": pull request " + pr + ": " + error);
      continue;
    }
    const headArgs = ["rev-parse", "FETCH_HEAD"];
    const headRead = await git(headArgs, workTree, { signal, runner: headRunner });
    if (isFailedRead(headRead)) {
      const error =
        Number.isInteger(headRead.exitCode) && headRead.exitCode !== 0
          ? gitError("rev-parse", headRead)
          : workTreeReadFailure(headArgs, headRead);
      merges.push({ pr, head: null, conflicts: [], error });
      clean = false;
      logWarn("trial merge " + label + ": pull request " + pr + ": " + error);
      continue;
    }
    const head = headRead.stdout;
    const merged = await git([...MERGE_IDENTITY, "merge", "--no-ff", "--no-edit", head], workTree, {
      signal,
      runner,
    });
    if (!isFailedRead(merged)) {
      merges.push({ pr, head, conflicts: [] });
      continue;
    }
    // The index of a timed-out merge does not prove a conflict, so it is not read.
    const unmerged = merged.timedOut
      ? { paths: [], error: null }
      : await conflictedPaths(workTree, runner);
    const aborted = await git(["merge", "--abort"], workTree, { runner });
    clean = false;
    if (merged.timedOut || aborted.timedOut) {
      const step = merged.timedOut ? "merge" : "merge abort";
      blocked = "not merged because the " + step + " of pull request " + pr + " timed out";
    }
    const conflicts = unmerged.paths;
    if (conflicts.length > 0) {
      merges.push({ pr, head, conflicts });
      logWarn(
        "trial merge " + label + ": pull request " + pr + " conflicts in " + conflicts.join(", "),
      );
      continue;
    }
    const error = unmerged.error ?? gitError("merge", merged);
    merges.push({ pr, head, conflicts: [], error });
    logWarn("trial merge " + label + ": pull request " + pr + ": " + error);
  }
  return { merges, clean };
}

/**
 * Runs the optional setup command, then the test command, through the test-slot runner.
 * Returns passed, failed, or skipped. No test command runs no setup.
 */
async function runTests(options) {
  const { workTree, setupCmd, setupTimeout, testCmd, testCmdTimeout, signal, label } = options;
  if (testCmd === null || testCmd === undefined) return "skipped";
  const run = options.deps?.runTestCmd ?? runTestCmd;
  try {
    if (setupCmd) {
      const setup = await run({
        command: setupCmd,
        timeoutSeconds: setupTimeout ?? DEFAULT_TIMEOUT_SECONDS,
        cwd: workTree,
        signal,
      });
      if (setup.status !== "pass") {
        if (signal?.aborted) return "skipped";
        logWarn("trial merge " + label + ": the setup command " + setup.status);
        return "failed";
      }
    }
    const test = await run({
      command: testCmd,
      timeoutSeconds: testCmdTimeout ?? DEFAULT_TIMEOUT_SECONDS,
      cwd: workTree,
      signal,
    });
    if (test.status !== "pass") {
      if (signal?.aborted) return "skipped";
      logWarn("trial merge " + label + ": the test command " + test.status);
      return "failed";
    }
    return "passed";
  } catch (err) {
    if (signal?.aborted) return "skipped";
    logWarn("trial merge " + label + ": the test command failed: " + (err?.message ?? err));
    return "failed";
  }
}

/** The folder and registration state. A failed read reports an error and counts as remaining. */
async function trialWorkTreeState(repo, workTree, deps) {
  const runner = deps?.gitRunner;
  try {
    const identity = await pathIdentity(workTree);
    const list = deps?.listWorkTrees
      ? await deps.listWorkTrees(repo)
      : await git(["worktree", "list", "--porcelain"], repo, { runner });
    if (list.timedOut || list.exitCode !== 0 || list.stdout.trim() === "") {
      const reason = list.timedOut
        ? "git worktree list timed out"
        : list.exitCode !== 0
          ? "git worktree list failed: " + (list.stderr || "exit " + list.exitCode)
          : "git worktree list named no work tree";
      logWarn("trial merge: " + reason);
      return { remains: true, error: reason };
    }
    const listed = list.stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
    const wanted = await canonicalPath(workTree);
    for (const path of listed) {
      if (samePath(await canonicalPath(path), wanted)) {
        return { remains: true, error: null };
      }
    }
    return { remains: identity !== null, error: null };
  } catch (err) {
    const reason = "the work tree check failed: " + (err?.message ?? err);
    logWarn("trial merge: " + reason);
    return { remains: true, error: reason };
  }
}

/**
 * Adds owner write permission to directories below the trial folder. A symbolic link, a file, and
 * every path outside the trial folder stay unchanged.
 */
async function addOwnerWrite(path) {
  let found;
  try {
    found = await lstat(path);
  } catch {
    return;
  }
  if (found.isSymbolicLink() || !found.isDirectory()) return;
  try {
    await chmod(path, (found.mode & 0o777) | 0o700);
  } catch {
    // A directory that cannot change mode is still walked.
  }
  let entries;
  try {
    entries = await readdir(path);
  } catch {
    return;
  }
  for (const entry of entries) await addOwnerWrite(join(path, entry));
}

/**
 * Removes the detached work tree, its registration, and the allocated directory. A read-only
 * leftover gets owner write permission on its directories, then node removes it. A failed listing
 * fails closed. Returns a cleanup error or null.
 */
async function removeTrialWorkTree(repo, workTree, deps) {
  let cleanupError = null;
  const runner = deps?.gitRunner;
  try {
    await git(["worktree", "remove", "--force", workTree], repo, { runner });
    await git(["worktree", "prune"], repo, { runner });
  } catch (err) {
    logWarn("trial merge: the work tree removal failed: " + (err?.message ?? err));
  }
  let state = await trialWorkTreeState(repo, workTree, deps);
  if (state.error !== null) cleanupError = state.error;
  if (state.remains) {
    await addOwnerWrite(workTree);
    try {
      await rm(workTree, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
      logWarn("trial merge: the directory removal failed: " + (err?.message ?? err));
    }
    try {
      await git(["worktree", "prune"], repo, { runner });
    } catch (err) {
      logWarn("trial merge: the work tree prune failed: " + (err?.message ?? err));
    }
    state = await trialWorkTreeState(repo, workTree, deps);
    if (state.error !== null) cleanupError = state.error;
    else if (state.remains) cleanupError = "the temporary work tree remains after cleanup";
  }
  if (cleanupError !== null) {
    logWarn("trial merge: " + cleanupError);
    return { error: cleanupError };
  }
  return { error: null };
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
  let cleanupError = null;
  const runner = options.deps?.gitRunner;
  try {
    await mkdir(workTreeRoot, { recursive: true });
    workTree = await mkdtemp(join(workTreeRoot, "trial-merge-"));
    const added = await git(["worktree", "add", "--detach", workTree, "origin/" + base], repo, {
      signal,
      runner,
    });
    if (isFailedRead(added)) {
      failure = gitError("worktree add", added);
      logWarn("trial merge group " + label + ": " + failure);
    } else {
      const order = mergeOrderOf(group, loops);
      const headRunner = options.deps?.fetchHeadRunner ?? runner;
      const merged = await mergeHeads({ workTree, order, signal, label, runner, headRunner });
      merges = merged.merges;
      if (merged.clean && !signal?.aborted) {
        tests = await runTests({ ...options, workTree, label });
      }
    }
  } catch (err) {
    failure = err?.message ?? String(err);
    logWarn("trial merge group " + label + ": " + failure);
  } finally {
    if (workTree !== null) {
      cleanupError = (await removeTrialWorkTree(repo, workTree, options.deps)).error;
    }
  }
  logInfo("trial merge group " + label + ": finished with tests " + tests);
  return {
    ...group,
    ...(cleanupError === null ? {} : { cleanupError }),
    ...(signal?.aborted ? { canceled: true } : {}),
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
    if (options.signal?.aborted) break;
  }
  return results;
}
