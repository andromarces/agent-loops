// The read-only changed-file overlap of concurrent interactive role runs
// (adr/0202-report-file-overlap-between-concurrent-interactive-role-runs.md). Each work tree head
// is compared with the merge base of the base branch that the runs share, and the groups reuse the
// batch grouping (adr/0176-report-batch-pull-requests-that-change-the-same-files.md). It merges,
// combines, tests, and writes nothing.
import { realpathSync } from "node:fs";
import { groupEntries } from "../batch/overlap.mjs";
import { gitRead as boundedGitRead } from "../lib/git-read.mjs";
import { logWarn } from "../lib/log.mjs";
import { capList } from "../lib/limits.mjs";

const GIT_TIMEOUT_MS = 120_000;
const DEFAULT_BASE_REF = "refs/remotes/origin/HEAD";

/**
 * One bounded Git read. `GIT_OPTIONAL_LOCKS=0` keeps a read from taking an optional lock, and
 * `GIT_NO_LAZY_FETCH=1` keeps a partial clone from fetching a missing object, so a read writes
 * nothing and a missing object fails instead. A timeout or a cancel throws an error that names it,
 * because the read has no answer.
 * known-limit: GIT_NO_LAZY_FETCH needs Git >= 2.45; older Git ignores it.
 */
async function gitRead(args, cwd, signal) {
  const result = await boundedGitRead(cwd, args, {
    timeoutMs: GIT_TIMEOUT_MS,
    signal,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
  });
  return {
    exitCode: result.exitCode,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? "").trim(),
  };
}

/**
 * The toplevel and canonical path identity of the work tree at `cwd`. The identity is the realpath
 * of the toplevel, so the 8.3 short path, the macOS `/var` spelling, and a subdirectory all name
 * the same work tree. Throws for a directory outside a Git work tree.
 */
async function workTreeOf(cwd, signal) {
  const top = await gitRead(["rev-parse", "--show-toplevel"], cwd, signal);
  const toplevel = top.stdout.trim();
  if (top.exitCode !== 0 || toplevel === "") throw new Error("not a Git work tree");
  return { toplevel, identity: realpathSync.native(toplevel) };
}

/**
 * The commit SHA of the base ref in one work tree. Without `--base`, the ref is the remote default
 * branch `refs/remotes/origin/HEAD`; there is no guessed fallback. A missing ref throws a message
 * that names it and suggests `--base`.
 */
async function baseCommitOf(toplevel, base, signal) {
  const ref = base ?? DEFAULT_BASE_REF;
  const commit = await gitRead(
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    toplevel,
    signal,
  );
  const sha = commit.stdout.trim();
  if (commit.exitCode !== 0 || sha === "") {
    throw new Error(
      base === null
        ? `the base ref ${DEFAULT_BASE_REF} is missing; pass --base <ref>`
        : `the base ref ${ref} is missing`,
    );
  }
  return sha;
}

/**
 * Every path that changed from the merge base of `baseSha` and `HEAD` through `HEAD`, committed
 * head only, from the work tree toplevel. The explicit options override user diff config:
 * `--no-relative` keeps a subdirectory path whole, `--no-renames` keeps both names of a rename, and
 * `--ignore-submodules=none` keeps a submodule update.
 * @returns {Promise<string[]>}
 */
export async function changedPathsOf(toplevel, { baseSha, signal } = {}) {
  const merge = await gitRead(["merge-base", baseSha, "HEAD"], toplevel, signal);
  const mergeBase = merge.stdout.trim();
  if (merge.exitCode !== 0 || mergeBase === "") {
    throw new Error("no merge base with the base ref");
  }
  const diff = await gitRead(
    [
      "diff",
      "--no-relative",
      "--no-renames",
      "--ignore-submodules=none",
      "--name-only",
      "-z",
      mergeBase,
      "HEAD",
    ],
    toplevel,
    signal,
  );
  if (diff.exitCode !== 0) {
    throw new Error(diff.stderr === "" ? "the changed-file read failed" : diff.stderr);
  }
  return [...new Set(diff.stdout.split("\0").filter((path) => path !== ""))];
}

/**
 * The groups of two or more work trees that change at least one common path, with every path that
 * at least two members change. Work trees that share an identity are one entry, named by the first
 * `--cwd` spelling. A work tree whose read fails logs one warning that names it and is reported in
 * `unknown`, never as no overlap. Every base ref resolves to one commit before any changed-file
 * read; a base that differs across work trees reports every work tree unknown. Each group is
 * `{ cwds, paths }`; the members follow the `--cwd` order and the paths are sorted.
 * @param {{ cwds: string[], base?: string | null, warn?: (message: string) => void, signal?: AbortSignal }} options
 * @returns {Promise<{ groups: Array<{ cwds: string[], paths: string[] }>, unknown: string[] }>}
 */
export async function overlapReportOf({ cwds, base = null, warn = logWarn, signal }) {
  const entries = [];
  const byIdentity = new Map();
  for (const cwd of cwds) {
    try {
      const { toplevel, identity } = await workTreeOf(cwd, signal);
      // A duplicate identity is the same work tree, so only the first spelling is reported.
      if (byIdentity.has(identity)) continue;
      const entry = { cwd, toplevel, baseSha: null, paths: null, failed: false };
      byIdentity.set(identity, entry);
      entries.push(entry);
    } catch (err) {
      warn(`work tree ${cwd}: ${err?.message ?? err}`);
      entries.push({ cwd, toplevel: null, baseSha: null, paths: null, failed: true });
    }
  }

  // Resolve every base to a commit before any changed-file read, so no read compares another base.
  for (const entry of entries) {
    if (entry.failed) continue;
    try {
      entry.baseSha = await baseCommitOf(entry.toplevel, base, signal);
    } catch (err) {
      warn(`work tree ${entry.cwd}: ${err?.message ?? err}`);
      entry.failed = true;
    }
  }
  const baseShas = [
    ...new Set(entries.filter((entry) => entry.baseSha).map((entry) => entry.baseSha)),
  ];
  if (baseShas.length > 1) {
    warn(
      `work trees: the base ref resolves to different commits (${baseShas.join(", ")}); pass --base <ref> that names one commit`,
    );
    return { groups: [], unknown: entries.map((entry) => entry.cwd) };
  }

  const groupable = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.failed) continue;
    try {
      entry.paths = await changedPathsOf(entry.toplevel, { baseSha: entry.baseSha, signal });
      groupable.push({ pr: index, paths: entry.paths, set: new Set(entry.paths) });
    } catch (err) {
      warn(`work tree ${entry.cwd}: the changed-file read failed: ${err?.message ?? err}`);
      entry.failed = true;
    }
  }
  const groups = groupEntries(groupable).map((group) => {
    const capped = capList(group.paths);
    return {
      cwds: group.pulls.map((index) => entries[index].cwd),
      paths: capped.values,
      ...(capped.count === null ? {} : { pathsCount: capped.count }),
    };
  });
  return { groups, unknown: entries.filter((entry) => entry.failed).map((entry) => entry.cwd) };
}
