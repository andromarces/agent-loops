// The read-only changed-file overlap of concurrent interactive role runs
// (adr/0202-report-file-overlap-between-concurrent-interactive-role-runs.md). Each work tree head
// is compared with the merge base of the base branch that the runs share, and the groups reuse the
// batch grouping (adr/0176-report-batch-pull-requests-that-change-the-same-files.md). It merges,
// combines, tests, and writes nothing.
import { groupEntries } from "../batch/overlap.mjs";
import { execBounded } from "../lib/exec.mjs";
import { logWarn } from "../lib/log.mjs";

const GIT_TIMEOUT_MS = 120_000;

/** One bounded, lock-free Git read: `GIT_OPTIONAL_LOCKS=0` keeps a read from refreshing the index. */
async function gitRead(args, cwd, signal) {
  const result = await execBounded("git", args, {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
    signal,
    env: { GIT_OPTIONAL_LOCKS: "0" },
  });
  return {
    exitCode: result.exitCode,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? "").trim(),
  };
}

/**
 * The remote default branch ref of `cwd`, resolved as the batch resolves it: `origin/HEAD`, else
 * `origin/main`. A work tree with no such ref makes the read fail, so the caller reports it unknown.
 */
async function defaultBaseRef(cwd, signal) {
  const symbolic = await gitRead(
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    cwd,
    signal,
  );
  if (symbolic.exitCode !== 0) return "refs/remotes/origin/main";
  const name = symbolic.stdout.trim();
  const prefix = "origin/";
  if (!name.startsWith(prefix) || name.length === prefix.length) return "refs/remotes/origin/main";
  return `refs/remotes/origin/${name.slice(prefix.length)}`;
}

/**
 * The commit SHA that the base ref names. `base` is the optional `--base` value, used verbatim;
 * otherwise the remote default branch ref is read. Throws a message that names the missing ref.
 */
async function baseCommitOf(cwd, base, signal) {
  const ref = base ?? (await defaultBaseRef(cwd, signal));
  const commit = await gitRead(
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    cwd,
    signal,
  );
  if (commit.exitCode !== 0 || commit.stdout.trim() === "") {
    throw new Error(`the base ref ${ref} is missing`);
  }
  return { ref, sha: commit.stdout.trim() };
}

/**
 * Every path that changed from the merge base of `base` and `HEAD` through `HEAD`, committed head
 * only. Renames stay two paths, so a renamed path still meets a change to either name. Throws for a
 * missing base ref, no merge base, or a failed diff; the caller reports that work tree unknown.
 * @returns {Promise<string[]>}
 */
export async function changedPathsOf(cwd, { base = null, signal } = {}) {
  const { ref, sha } = await baseCommitOf(cwd, base, signal);
  const merge = await gitRead(["merge-base", sha, "HEAD"], cwd, signal);
  const mergeBase = merge.stdout.trim();
  if (merge.exitCode !== 0 || mergeBase === "") {
    throw new Error(`no merge base with ${ref}`);
  }
  const diff = await gitRead(
    ["diff", "--no-renames", "--name-only", "-z", mergeBase, "HEAD"],
    cwd,
    signal,
  );
  if (diff.exitCode !== 0) {
    throw new Error(diff.stderr === "" ? "the changed-file read failed" : diff.stderr);
  }
  return [...new Set(diff.stdout.split("\0").filter((path) => path !== ""))];
}

/**
 * The groups of two or more work trees that change at least one common path, with every path that
 * at least two members change. A work tree whose read fails logs one warning that names it and is
 * reported in `unknown`, never as no overlap. Each group is `{ cwds, paths }`; the members follow
 * the `--cwd` order and the paths are sorted.
 * @param {{ cwds: string[], base?: string | null, warn?: (message: string) => void, signal?: AbortSignal }} options
 * @returns {Promise<{ groups: Array<{ cwds: string[], paths: string[] }>, unknown: string[] }>}
 */
export async function overlapReportOf({ cwds, base = null, warn = logWarn, signal }) {
  const entries = [];
  const unknown = [];
  for (const [index, cwd] of cwds.entries()) {
    try {
      const paths = await changedPathsOf(cwd, { base, signal });
      entries.push({ pr: index, paths, set: new Set(paths) });
    } catch (err) {
      warn(`work tree ${cwd}: the changed-file read failed: ${err?.message ?? err}`);
      unknown.push(cwd);
    }
  }
  const groups = groupEntries(entries).map((group) => ({
    cwds: group.pulls.map((index) => cwds[index]),
    paths: group.paths,
  }));
  return { groups, unknown };
}
