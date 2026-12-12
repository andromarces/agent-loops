import { errorLine } from "../error-message.mjs";
import { reportedEntryNames } from "./entry-report.mjs";
import { gitRead, readBranch, stripLf } from "../git-read.mjs";
import { logWarn } from "../log.mjs";
import { snapshot } from "../snapshot.mjs";
import { withTimeBound } from "../time-bound.mjs";
import { mainWorkTreePath } from "../work-tree-layout.mjs";

// Whole-read bound, including main work tree resolution and content hashing.
const READ_BOUND_MS = 10_000;

/**
 * Reads the tracked and untracked, unignored state of the main work tree that a linked `cwd` belongs
 * to. The result holds the HEAD commit, the checked-out branch, and a map of path to status and
 * content hash. With `since`, a changed HEAD or branch adds the paths of the endpoint diff and
 * reads the overlap paths of the full commit range. A fast-forward to the remote default branch that
 * keeps every dirty, untracked, and unignored entry identical adds `fastForward`.
 * The result is null when `cwd` is the main work tree, the layout has none, or the read fails or
 * passes its bound. A failed read warns, and an absent result then proves nothing.
 * @param {string} cwd
 * @param {{ deadlineMs?: number, since?: object | null }} [options]
 * @returns {Promise<object | null>}
 */
export async function readMainWorkTree(cwd, { deadlineMs = READ_BOUND_MS, since = null } = {}) {
  try {
    return await withTimeBound(
      deadlineMs,
      `the main work tree read took over ${deadlineMs} ms`,
      async ({ signal, stopped }) => {
        const main = await Promise.race([mainWorkTreePath(cwd, { signal }), stopped]);
        if (main === null) return null;
        // The read takes no optional Git lock, so it never writes the main work tree index.
        const bound = { signal, timeoutMs: deadlineMs };
        const [snap, branch] = await Promise.all([
          Promise.race([snapshot(main, { ...bound, env: { GIT_OPTIONAL_LOCKS: "0" } }), stopped]),
          Promise.race([
            readBranch(gitRead, main, {
              ...bound,
              detached: null,
              allowExit: [0, 1],
              env: { GIT_OPTIONAL_LOCKS: "0" },
              stripFinalNewline: false,
              strip: stripLf,
            }),
            stopped,
          ]),
        ]);
        // root lets the turn watch the work tree that the before read resolved.
        const entries = new Map();
        const entrySources = new Map();
        for (const entry of snap.workTree) {
          entries.set(entry.path, stateOf(entry, snap.index));
          if (entry.from) entrySources.set(entry.path, entry.from);
        }
        const state = { root: main, entries, entrySources, head: snap.head, branch };
        if (since && (since.head !== state.head || since.branch !== state.branch)) {
          // The endpoint diff keeps the watch filter and the fallback report separate from the
          // wider overlap read that only disqualifies a fast-forward.
          state.commitPaths = await Promise.race([
            readEndpointPaths(main, since.head, state.head, bound),
            stopped,
          ]);
          state.overlapPaths = await readOverlapPaths(main, since.head, state.head, bound, stopped);
          // A missing overlap read fails closed but keeps the endpoint paths above.
          state.fastForward =
            state.overlapPaths === null
              ? null
              : await readFastForwardWithinDeadline(main, since, state, bound, stopped);
        }
        return state;
      },
    );
  } catch (err) {
    logWarn(`worker: the main work tree state read failed: ${errorLine(err)}`);
    return null;
  }
}

/**
 * One comparable entry state. It covers the working-tree status, content hash, and mode, the index
 * records (staged blob, mode, and stage), a local rename source, and whether the end state is
 * reliable enough to compare.
 */
const stateOf = (entry, index) =>
  `${isComparable(entry) ? "1" : "0"}${JSON.stringify([
    entry.status,
    entry.hash,
    entry.mode,
    entry.from ?? null,
    index?.get(entry.path) ?? [],
  ])}`;

/**
 * True when the entry's end state is reliable enough to compare. A content hash proves the working
 * bytes. A deletion accounts for the absent bytes. A dirty submodule, and any other entry with no
 * content hash, stays incomparable.
 */
const isComparable = (entry) => entry.hash !== null || entry.status.includes("D");

/**
 * Names the old and new head when the move is a fast-forward to the remote default branch.
 * Returns null when a dirty, untracked, or unignored entry appears, disappears, or changes between
 * the reads, or when such an entry is a path touched by the fast-forward range. A detached head and
 * a branch switch return null too. A reset, a non-fast-forward move, a local commit on top, or an
 * unreadable or moving ref also returns null. A timeout or read error returns null too, so the
 * commit paths stay.
 */
async function readFastForward(main, before, after, bound) {
  try {
    return await classifyFastForward(main, before, after, bound);
  } catch {
    return null;
  }
}

/**
 * Races the fast-forward check against the read deadline. A deadline that wins returns null at
 * once, and the aborted check settles on its own with its rejection handled.
 */
function readFastForwardWithinDeadline(main, before, after, bound, stopped) {
  const classification = readFastForward(main, before, after, bound);
  // A late rejection after the deadline stays handled and never raises.
  classification.catch(() => {});
  return Promise.race([
    classification,
    stopped.then(
      () => null,
      () => null,
    ),
  ]);
}

async function classifyFastForward(main, before, after, bound) {
  if (before.branch === null || before.branch !== after.branch) return null;
  if (before.head === "unborn" || after.head === "unborn") return null;
  if (before.head === after.head) return null;
  const ancestor = await gitRead(main, ["merge-base", "--is-ancestor", before.head, after.head], {
    ...bound,
    allowExit: [0, 1],
    env: { GIT_OPTIONAL_LOCKS: "0" },
  });
  if (ancestor.exitCode !== 0) return null;
  const first = await readDefaultBranchRef(main, bound);
  if (first === null || first.name !== after.branch || first.sha !== after.head) return null;
  // A second read keeps a ref that moves during the turn from passing as the turn's result.
  const second = await readDefaultBranchRef(main, bound);
  if (second === null || second.name !== first.name || second.sha !== first.sha) return null;
  // The dirty entries are the last gate, so a path is reported only when that entry itself blocks
  // a move that passed every other guard.
  const dirty = dirtyEntryCheck(before, after, after.overlapPaths ?? []);
  if (!dirty.ok) {
    if (dirty.blocked.length > 0) after.fastForwardBlockedPaths = dirty.blocked;
    return null;
  }
  return { before: before.head, after: after.head };
}

/**
 * Checks both reads for the same dirty, untracked, and unignored entries, by working-tree state,
 * index records, and rename source. Returns the entries that block a fast-forward: an incomparable
 * entry, or an entry whose path or rename source the overlap range touched. The blocked list is
 * collected before an entry count or state mismatch, so an unrelated changed entry cannot hide an
 * incomparable path.
 * @param {object} before
 * @param {object} after
 * @param {string[]} overlapPaths
 * @returns {{ ok: boolean, blocked: string[] }}
 */
function dirtyEntryCheck(before, after, overlapPaths) {
  const touched = new Set(overlapPaths);
  const blocked = new Set();
  let ok = before.entries.size === after.entries.size;
  for (const [path, state] of before.entries) {
    if (!state.startsWith("1")) blocked.add(path);
    const from = before.entrySources.get(path) ?? null;
    if (touched.has(path) || (from !== null && touched.has(from))) blocked.add(path);
    if (after.entries.get(path) !== state) ok = false;
    if ((after.entrySources.get(path) ?? null) !== from) ok = false;
  }
  for (const [path, state] of after.entries) {
    if (!state.startsWith("1") && !before.entries.has(path)) blocked.add(path);
  }
  return { ok: ok && blocked.size === 0, blocked: [...blocked].sort() };
}

/** Reads the commit that `refs/remotes/origin/HEAD` names, or null when the ref is absent. */
async function readDefaultBranchRef(main, bound) {
  const symbolic = await gitRead(main, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], {
    ...bound,
    allowExit: [0, 1],
    env: { GIT_OPTIONAL_LOCKS: "0" },
    stripFinalNewline: false,
  });
  if (symbolic.exitCode !== 0) return null;
  const ref = stripLf(symbolic.stdout);
  const prefix = "refs/remotes/origin/";
  if (!ref.startsWith(prefix) || ref.length === prefix.length) return null;
  const sha = await gitRead(main, ["rev-parse", "--verify", "-q", ref], {
    ...bound,
    allowExit: [0, 1],
    env: { GIT_OPTIONAL_LOCKS: "0" },
  });
  if (sha.exitCode !== 0) return null;
  return { name: ref.slice(prefix.length), sha: sha.stdout.trim() };
}

/** Reads the paths that differ between two commits, or [] when either is unborn. */
async function readEndpointPaths(main, beforeHead, afterHead, bound) {
  if (beforeHead === afterHead || beforeHead === "unborn" || afterHead === "unborn") return [];
  const result = await gitRead(
    main,
    ["diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv", beforeHead, afterHead],
    {
      ...bound,
      allowExit: [0],
      env: { GIT_OPTIONAL_LOCKS: "0" },
      stripFinalNewline: false,
    },
  );
  return [...new Set(result.stdout.split("\0").filter(Boolean))].sort();
}

/**
 * Reads every path touched across the commits in a range, or null when the read fails or times out.
 * The full range walks every commit, including side-branch merges, and `--diff-merges=first-parent`
 * adds each merge's change against its first-parent tree. `--no-renames` keeps both sides of a
 * rename.
 */
async function readOverlapPaths(main, beforeHead, afterHead, bound, stopped) {
  const classification = readRangePaths(main, beforeHead, afterHead, bound);
  // A late rejection after the deadline stays handled and never raises.
  classification.catch(() => {});
  try {
    return await Promise.race([
      classification,
      stopped.then(
        () => null,
        () => null,
      ),
    ]);
  } catch {
    return null;
  }
}

/** Reads all commits of one range with each merge's first-parent delta. */
async function readRangePaths(main, beforeHead, afterHead, bound) {
  if (beforeHead === afterHead || beforeHead === "unborn" || afterHead === "unborn") return [];
  const result = await gitRead(
    main,
    [
      "log",
      "--format=",
      "--name-only",
      "-z",
      "--no-renames",
      "--diff-merges=first-parent",
      "--no-ext-diff",
      "--no-textconv",
      `${beforeHead}..${afterHead}`,
    ],
    {
      ...bound,
      allowExit: [0],
      env: { GIT_OPTIONAL_LOCKS: "0" },
      stripFinalNewline: false,
    },
  );
  return [...new Set(result.stdout.split("\0").filter(Boolean))].sort();
}

/**
 * Names the paths that differ between two `readMainWorkTree` results, by path relative to the main
 * work tree. It includes dirty entries, paths from a changed HEAD commit, and the entries that
 * blocked a fast-forward. Returns [] when either read is missing, at most 20 names, and never
 * content.
 * @param {object | null} before
 * @param {object | null} after
 * @returns {string[]}
 */
export function diffMainWorkTree(before, after) {
  if (!before || !after) return [];
  const changed = new Set([...(after.commitPaths ?? []), ...(after.fastForwardBlockedPaths ?? [])]);
  for (const [path, state] of before.entries) {
    if (after.entries.get(path) !== state) changed.add(path);
  }
  for (const path of after.entries.keys()) {
    if (!before.entries.has(path)) changed.add(path);
  }
  return reportedEntryNames(changed);
}

/**
 * Names the candidate paths whose state is the same before and after the turn, by path relative to
 * the main work tree. A filesystem watch supplied the candidates, so a restored path appears here.
 * Returns [] when either read is missing, at most 20 names, and never content. `exclude` names the
 * paths of the end-of-turn field, which stay there only.
 * @param {object | null} before
 * @param {object | null} after
 * @param {Iterable<string>} candidates
 * @param {{ exclude?: Iterable<string> }} [options]
 * @returns {string[]}
 */
export function diffMainWorkTreeInTurn(before, after, candidates, { exclude = [] } = {}) {
  if (!before || !after) return [];
  const excluded = new Set(exclude);
  const restored = new Set();
  for (const path of candidates) {
    if (excluded.has(path)) continue;
    if ((before.entries.get(path) ?? "") === (after.entries.get(path) ?? "")) restored.add(path);
  }
  return reportedEntryNames(restored);
}
