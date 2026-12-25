// The work-tree layout of a linked directory: the top-level path, the registered work trees,
// and the main work tree (ADR 0018, ADR 0073). It also holds the canonical-path match.
// The local-file copy, its comparison, and the work tree lock share it.
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { canonicalPath, isInside } from "./canonical-path.mjs";
import {
  gitRead,
  gitReadError,
  parseWorkTreeList,
  readCommonDir,
  readTopLevel,
  readWorkTreeList,
  WORK_TREE_READ_TIMEOUT_MS,
} from "./git-read.mjs";
import { logInfo } from "./log.mjs";

/** An `lstat` that returns null for a missing path, and throws every other error. */
export async function lstatOrNull(path, options) {
  try {
    return await lstat(path, options);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

/** True when `path` holds a control character: a line feed, a carriage return, a tab, and so on. */
// oxlint-disable-next-line no-control-regex -- The control set is the contract.
export const hasControlCharacter = (path) => /[\u0000-\u001f\u007f]/.test(path);

/**
 * Reads `git worktree list --porcelain -z` into entries, in Git's order. A failed list read throws.
 * A Git below 2.36.0 refuses `-z`, and the error then names the installed and the minimum version.
 */
export async function readWorkTrees(root, read, { signal } = {}) {
  const options = {
    timeoutMs: WORK_TREE_READ_TIMEOUT_MS,
    stripFinalNewline: false,
    ...(signal === undefined ? {} : { signal }),
  };
  const stdout = await readWorkTreeList(
    async () => {
      const result = await read(root, ["worktree", "list", "--porcelain", "-z"], options);
      if (result.exitCode !== 0) {
        throw Object.assign(new Error("git worktree failed"), { exitCode: result.exitCode });
      }
      return result.stdout;
    },
    async () => {
      const result = await read(root, ["version"], options);
      return result.exitCode === 0 ? result.stdout : "";
    },
  );
  return parseWorkTreeList(stdout);
}

/**
 * Returns `{ main }`, `{ main: null }`, or `{ refused }` with a control-character path name
 * (decision 10, ADR 0018).
 *
 * The main work tree is the first entry of `git worktree list --porcelain -z`. It is taken only
 * when three conditions hold. The entry is not marked `bare`, its path is an existing directory,
 * and its canonical path is neither the common Git directory nor inside it.
 *
 * Every other layout has none: a bare repository, a plain separate Git directory, and a
 * submodule, where Git lists the Git directory first. A Git command that fails throws, and the
 * caller copies nothing for `{ refused }`.
 */
async function findMainWorkTree(root, entries, read) {
  const first = entries[0];
  if (first === undefined || first.bare || !(await lstatOrNull(first.path))?.isDirectory()) {
    return { main: null };
  }
  const common = (await readCommonDir(root, { read })).stdout;
  const commonReal = await realpath(resolve(root, common));
  const main = await realpath(first.path);
  if (hasControlCharacter(common) || hasControlCharacter(commonReal)) {
    return { refused: "the common Git directory path" };
  }
  if (hasControlCharacter(main)) {
    return { refused: "the main work tree path" };
  }
  return { main: isInside(commonReal, main) ? null : main };
}

/**
 * Resolves the work trees of a copy or a comparison and returns `{ entries, mainReal, rootReal }`.
 * `entries` holds the registered work trees, and `mainReal` and `rootReal` are the canonical
 * paths of the main and linked work tree. Returns null when nothing can be read from or written
 * to. That holds when a path holds a control character, there is no main work tree, or `cwd` is
 * the main work tree. The reason is logged, and the `quiet` option suppresses that log line.
 */
export async function locateWorkTrees(cwd, read, { quiet = false } = {}) {
  // A path with a control character is not trusted to survive a round trip through Git's output
  // or a path comparison. The copy refuses it and copies nothing.
  const refuse = (what) => {
    if (!quiet) logInfo(`local files: ${what} holds a control character, so nothing is copied`);
    return null;
  };
  if (hasControlCharacter(cwd)) {
    return refuse("--cwd");
  }
  const top = (await readTopLevel(cwd, { read })).stdout;
  if (hasControlCharacter(top)) {
    return refuse("the work tree path");
  }
  // The operator's own `--cwd` names the work tree when Git names the same directory. A Git echo
  // of the path is therefore not what the later commands run in.
  const cwdReal = await realpath(cwd);
  const topReal = top === cwd ? cwdReal : await realpath(top);
  const root = cwdReal === topReal ? cwd : top;
  const entries = await readWorkTrees(root, read);
  if (entries.some((entry) => hasControlCharacter(entry.path))) {
    return refuse("a registered work tree path");
  }
  const found = await findMainWorkTree(root, entries, read);
  if (found.refused !== undefined) {
    return refuse(found.refused);
  }
  if (found.main === null) {
    if (!quiet) logInfo("local files: no main work tree found, so nothing is copied");
    return null;
  }
  const rootReal = root === cwd ? cwdReal : topReal;
  return found.main === rootReal ? null : { entries, mainReal: found.main, rootReal };
}

/** The entry of `entries` that names `root`, or null. */
async function findOwn(root, entries, rootReal) {
  for (const candidate of entries) {
    if (candidate.path === root || (await canonicalPath(candidate.path)) === rootReal) {
      return candidate;
    }
  }
  return null;
}

/**
 * Reads the work tree root of `cwd` and its record in `git worktree list`, which holds the lock
 * state. `own` is the entry that names the root, or null. A failed read throws.
 */
export async function readWorkTreeLayout(cwd, read, { signal } = {}) {
  const options = {
    timeoutMs: WORK_TREE_READ_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  };
  const topResult = await readTopLevel(cwd, { read, ...options });
  if (topResult.exitCode !== 0) {
    throw Object.assign(new Error("git rev-parse failed"), { exitCode: topResult.exitCode });
  }
  const root = topResult.stdout;
  if (root === "") {
    throw new Error("cwd has no work tree root");
  }
  const entries = await readWorkTrees(cwd, read, { signal });
  const rootReal = await canonicalPath(root);
  const own = await findOwn(root, entries, rootReal);
  return { root, rootReal, entries, own };
}

// Uses the `local files` message and a plain error class. A failed exit keeps its `exitCode`.
const localReadError = (reason, context) => {
  const error = gitReadError(reason, context, {
    errorClass: Error,
    prefix: "local files: ",
    detail: (result) => `: ${(result.stderr || result.code || "").trim()}`,
    exit: (result) => result.exitCode ?? "none",
  });
  return reason === "exit" ? Object.assign(error, { exitCode: context.result.exitCode }) : error;
};

export function readWorkTree(cwd, args, { signal, allowExit = [], ...options } = {}) {
  return gitRead(cwd, args, {
    timeoutMs: WORK_TREE_READ_TIMEOUT_MS,
    // `stripFinalNewline: false` (execa, `lib/io/strip-newline.js`) keeps the output
    // byte-exact. By default execa removes a final `\n` or `\r\n`, which can be part
    // of a path.
    stripFinalNewline: false,
    ...options,
    ...(signal === undefined ? {} : { signal }),
    allowExit: [0, ...allowExit],
    createError: localReadError,
  });
}

/** A `read` callback that binds `signal` to each `readWorkTree` call. */
export const signalBoundReadWorkTree = (signal) => (dir, args, options) =>
  readWorkTree(dir, args, { signal, ...options });

/**
 * Returns the canonical path of the main work tree for a linked `cwd`. The result is null when `cwd`
 * is the main work tree or the layout has none. The resolution matches the local-file copy.
 */
export async function mainWorkTreePath(cwd, { signal } = {}) {
  const located = await locateWorkTrees(cwd, signalBoundReadWorkTree(signal), { quiet: true });
  return located?.mainReal ?? null;
}
