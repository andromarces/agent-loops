// The files that differ from the state that a reviewer session last reviewed (ADR 0416). The list
// follows the changes that Git reports, so a clean filter or a sparse checkout can hide a change of
// a clean tracked file.

import { createHash } from "node:crypto";
import { lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import { readProp, readableErrorText } from "./error-message.mjs";
import { gitRead } from "./git-read.mjs";
import { isFullSha } from "./git-sha.mjs";
import { isJsonObject } from "./json.mjs";
import { logWarn } from "./log.mjs";
import { redactAndClean } from "./redact.mjs";
import { sha256File, workTreeRoot } from "./snapshot.mjs";

const MAX_CHANGED_FILES = 100;

// The hash that `snapshot` takes of the bytes on disk.
const RAW = /^[0-9a-f]{64}$/;

// The forms of a state at the object id length of the repository, 40 or 64.
const formats = (length) => {
  const id = `[0-9a-f]{${length}}`;
  return {
    work: new RegExp(`^\\d{6} ${id}$`),
    // A stage-0 index entry reads as `work`. An unmerged path holds `mode id stage` records.
    index: new RegExp(`^\\d{6} ${id}( [1-3](,\\d{6} ${id} [1-3])*)?$`),
  };
};

const matches = (pattern, value) =>
  value === null || (typeof value === "string" && pattern.test(value));

// The baseline comes from a record file, so it is untrusted.
const isBaseline = (value, length) => {
  const { work, index } = formats(length);
  return (
    isJsonObject(value) &&
    typeof value.kind === "string" &&
    typeof value.sessionId === "string" &&
    typeof value.root === "string" &&
    isFullSha(value.head) &&
    value.head.length === length &&
    Array.isArray(value.files) &&
    value.files.every(
      (file) =>
        Array.isArray(file) &&
        typeof file[0] === "string" &&
        matches(work, file[1]) &&
        matches(index, file[2]) &&
        matches(RAW, file[3]) &&
        typeof file[4] === "boolean",
    )
  );
};

// The mark names moved entries by position in the record.
const isMoved = (value, count) =>
  value === undefined ||
  (Array.isArray(value) && value.every((i) => Number.isInteger(i) && i >= 0 && i < count));

const indexState = (records) => {
  if (records === undefined) return null;
  if (records.length === 1 && records[0].endsWith(" 0")) return records[0].slice(0, -2);
  return records.join(",");
};

// The C quoting that `hash-object --stdin-paths` reads, so a path with a line break stays one line.
const quotePath = (path) =>
  `"${path.replace(/[\\"]|\p{Cc}/gu, (character) => {
    if (character === "\\" || character === '"') return `\\${character}`;
    const code = character.codePointAt(0);
    return code < 0x80 ? `\\${code.toString(8).padStart(3, "0")}` : character;
  })}"`;

const blobId = (text, length) =>
  createHash(length === 64 ? "sha256" : "sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex");

// The NUL-separated `:oldMode newMode oldId newId status`, path pairs of a raw diff.
function rawDiff(stdout) {
  const tokens = stdout.split("\0");
  const entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [oldMode, newMode, oldId] = tokens[i].slice(1).split(" ");
    entries.push({ path: tokens[i + 1], oldMode, newMode, oldId });
  }
  return entries;
}

async function statOrNull(path) {
  try {
    return await lstat(path);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

/**
 * `split` tells whether a path has a staged change and also differs from the index in the work tree.
 * `removed` holds the paths whose staged change is a deletion, the source of a rename included.
 */
function statusPaths(entries) {
  const staged = new Set();
  const unstaged = new Set();
  const removed = new Set();
  for (const { path, status, from } of entries) {
    const [index, work] = status;
    if (index !== " " && index !== "?") staged.add(path);
    if (work !== " ") unstaged.add(path);
    if (index === "D") removed.add(path);
    if (from && index === "R") {
      staged.add(from);
      removed.add(from);
    }
    if (from && work === "R") unstaged.add(from);
  }
  return { split: (path) => staged.has(path) && unstaged.has(path), removed };
}

const diskMode = (stats) =>
  stats.isSymbolicLink() ? "120000" : stats.mode & 0o100 ? "100755" : "100644";

/**
 * The `[path, work, index, raw, split]` state of each dirty path of `snap`, both rename paths
 * included. `split` marks a staged version that differs from the work tree. It starts at most two
 * Git processes: one for the work tree modes, one for the blob ids.
 */
async function dirtyFiles(root, snap, git) {
  const { work: WORK } = formats(snap.head.length);
  const { split } = statusPaths(snap.workTree);
  const raw = new Map(snap.workTree.map(({ path, hash }) => [path, hash]));
  const paths = [
    ...new Set(snap.workTree.flatMap(({ path, from }) => (from ? [path, from] : [path]))),
  ].sort();
  const stats = await Promise.all(paths.map((path) => statOrNull(join(root, path))));
  const regular = paths.filter((_, i) => stats[i]?.isFile());
  // Git applies `core.filemode` and `core.symlinks` to these modes, so Windows reports the index mode.
  const modes = new Map();
  const ids = new Map();
  if (regular.length > 0) {
    const diff = await git(["diff-files", "-z", "--no-renames"]);
    for (const { path, newMode } of rawDiff(diff)) modes.set(path, newMode);
    const input = regular.map((path) => `${quotePath(path)}\n`).join("");
    const lines = (await git(["hash-object", "--stdin-paths"], { input })).split("\n");
    regular.forEach((path, i) => ids.set(path, lines[i]?.trim()));
  }
  return Promise.all(
    paths.map(async (path, i) => {
      const index = indexState(snap.index.get(path));
      let work = null;
      if (ids.has(path)) {
        const mode =
          modes.get(path) ?? (WORK.test(index ?? "") ? index.slice(0, 6) : diskMode(stats[i]));
        work = `${mode} ${ids.get(path)}`;
      } else if (stats[i]?.isSymbolicLink()) {
        const target = await readlink(join(root, path));
        work = `120000 ${blobId(target, snap.head.length)}`;
      }
      if (!matches(WORK, work)) throw new Error(`no blob id for ${path}`);
      return [path, work, index, raw.get(path) ?? null, split(path)];
    }),
  );
}

/**
 * True when the disk content of `path` equals the reviewed one. Where both states have a byte hash,
 * the bytes decide, so no filter hides a change. Without one, the blob id decides.
 */
async function sameWork(root, path, [work, , raw], current, currentRaw) {
  if (work === null || current === null) return work === current;
  if (work.slice(0, 6) !== current.slice(0, 6)) return false;
  const bytes = raw === null ? null : (currentRaw ?? (await sha256File(join(root, path))));
  return bytes === null ? work === current : bytes === raw;
}

/**
 * Compares the reviewed states with the current ones. A changed staged entry is listed, except for
 * a stage or commit of the reviewed work tree content with no separate staged version. A new staged
 * deletion is always listed. A path is named deleted only when the disk does not hold it. `moved`
 * holds positions in `baseline.files` whose session holds the work tree content as staged content.
 */
async function changesSince(baseline, moved, current, snap, git) {
  const states = (files) => new Map(files.map(([path, ...state]) => [path, state]));
  const reviewed = states(
    baseline.files.map((file, i) =>
      moved.has(i) ? [file[0], file[1], file[1], file[3], file[4]] : file,
    ),
  );
  const now = states(current.files);
  const { removed } = statusPaths(snap.workTree);
  if (baseline.head !== current.head) {
    const args = ["diff-tree", "-r", "-z", "--no-renames", baseline.head, current.head];
    for (const { path, oldMode, oldId } of rawDiff(await git(args))) {
      const state = oldMode === "000000" ? null : `${oldMode} ${oldId}`;
      if (!reviewed.has(path)) reviewed.set(path, [state, state, null, false]);
    }
  }
  const changed = [];
  const deleted = [];
  for (const path of [...new Set([...reviewed.keys(), ...now.keys()])].sort()) {
    let [work, index, raw] = now.get(path) ?? [];
    if (!now.has(path)) {
      index = indexState(snap.index.get(path));
      // A path that an ignore rule hides stays on the disk, with no index entry and no blob id.
      const stats = index === null ? await statOrNull(join(current.root, path)) : null;
      work = index ?? (stats && !stats.isDirectory() ? `${diskMode(stats)} ?` : null);
    }
    // A path with no reviewed state was clean at the reviewed head, and it is dirty now.
    const before = reviewed.get(path);
    const same =
      before !== undefined &&
      (await sameWork(current.root, path, before, work, raw)) &&
      (index === before[1] ||
        (index === work && !before[3] && !(index === null && removed.has(path))));
    if (!same) (work === null ? deleted : changed).push(path);
  }
  return changed.length + deleted.length > MAX_CHANGED_FILES ? null : { changed, deleted };
}

const warn = (what, err) => logWarn(`reviewer: ${what}: ${redactAndClean(readableErrorText(err))}`);

/**
 * Reads the state that a reviewer turn reviews, and compares it with `baseline`. `current` is null
 * when the state is not exact or a read fails. `changes` is null when no list exists, so the present
 * re-read rule applies. A canceled read throws. `read` is the `gitRead`-shaped function to call.
 * `root` is the work tree root of `cwd`, where the caller read it.
 *
 * `moved` is the list that an earlier call returned for the same baseline. The returned `moved` holds
 * the positions in `baseline.files` whose staged entry differs from the recorded one now. It is absent
 * when no entry differs.
 * @param {{ cwd: string, root?: string, snap: object, baseline?: unknown, moved?: unknown, session: { kind: string, sessionId: string | null }, signal?: AbortSignal, read?: typeof gitRead }} input
 * @returns {Promise<{ current: { root: string, head: string, files: Array<[string, string | null, string | null, string | null, boolean]> } | null, changes: { changed: string[], deleted: string[] } | null, moved?: number[] }>}
 */
export async function compareReviewedState({
  cwd,
  snap,
  baseline,
  moved,
  root: knownRoot,
  session,
  signal,
  read = gitRead,
}) {
  let root;
  const git = async (args, options) =>
    (await read(root, args, { ...options, signal, allowExit: [0] })).stdout;
  let current = null;
  let changes = null;
  let movedNow = [];
  try {
    const exact = snap.workTree.every((e) => e.hash !== null || e.status.includes("D"));
    if (exact && isFullSha(snap.head)) {
      root = knownRoot ?? (await workTreeRoot(cwd, { signal }));
      current = { root, head: snap.head, files: await dirtyFiles(root, snap, git) };
    }
  } catch (err) {
    if (readProp(err, "isCanceled")) throw err;
    warn("the reviewed state is not recorded", err);
  }
  const usable =
    current !== null &&
    isBaseline(baseline, current.head.length) &&
    isMoved(moved, baseline.files.length) &&
    baseline.kind === session.kind &&
    baseline.sessionId === session.sessionId &&
    baseline.root === current.root;
  if (usable) {
    try {
      changes = await changesSince(baseline, new Set(moved), current, snap, git);
      movedNow = baseline.files.flatMap(([path, , index], i) =>
        indexState(snap.index.get(path)) === index ? [] : [i],
      );
    } catch (err) {
      if (readProp(err, "isCanceled")) throw err;
      warn("the changed files are not listed", err);
    }
  }
  return { current, changes, ...(movedNow.length > 0 ? { moved: movedNow } : {}) };
}
