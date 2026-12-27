// Git and work-tree operations of one batch loop. Every call is a bounded Git process, and a
// work tree is created from `origin/<base>` on a deterministic branch.
import { randomUUID } from "node:crypto";
import { lstat as lstatRaw, mkdir, readdir, realpath, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalPath, samePath } from "../lib/canonical-path.mjs";
import { oneLine } from "../lib/error-message.mjs";
import {
  CONFIRM_HEAD_ARGS,
  parseConfirmedHead,
  parseWorkTreeList,
  readWorkTreeList,
  workTreeReadFailure,
} from "../lib/git-read.mjs";
import { execBounded } from "../lib/exec.mjs";
import { logWarn } from "../lib/log.mjs";
import { redactEnvSecrets } from "../lib/redact.mjs";

const GIT_TIMEOUT_MS = 120_000;
// The bound on Git's wait for the packed-refs lock during the temporary-ref delete.
const PACKED_REFS_TIMEOUT_MS = 5000;

/**
 * Runs one Git command and returns its exit code and trimmed output. `env` adds to the inherited
 * environment. A caller can pass `GIT_OPTIONAL_LOCKS=0`, so a read that writes no Git state does
 * not refresh the index. `raw` keeps stdout untrimmed for a NUL-delimited list. `isCanceled` marks a
 * call that `signal` ended, which can report exit 0.
 */
export async function git(
  args,
  cwd,
  { signal = null, env, raw = false, runner = execBounded } = {},
) {
  const run = runner("git", args, {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
    signal,
    ...(env === undefined ? {} : { env }),
  });
  // The pid is read before the await, because the settled result does not carry it. A failed read
  // then names the process that ran, so its pid can be matched against a recorded kill.
  const pid = Number.isInteger(run?.pid) && run.pid > 0 ? run.pid : undefined;
  const result = await run;
  const stdout = String(result.stdout ?? "");
  const stderr = String(result.stderr ?? "");
  // execa reports a fractional duration from a high-resolution clock. It is kept as whole ms,
  // and any finite non-negative value is accepted.
  const duration = Number(result.durationMs);
  return {
    exitCode: result.exitCode,
    stdout: raw ? stdout : stdout.trim(),
    stderr: stderr.trim(),
    timedOut: Boolean(result.timedOut),
    isCanceled: Boolean(result.isCanceled),
    pid,
    durationMs: Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : undefined,
    // Bytes of the stderr that execa returned: it strips one final newline, so this count
    // excludes that newline. The name states it.
    stderrBytesStripped: Buffer.byteLength(stderr),
  };
}

/**
 * The cause of a failed Git call, with secret environment values in stderr redacted. A timed-out or
 * canceled call never names exit 0 or a missing exit code. A canceled call names the cancel, and a
 * timeout wins over it.
 */
export function gitFailureDetail({ exitCode, stderr, timedOut, isCanceled }) {
  const text = stderr ? redactEnvSecrets(stderr) : "";
  if (timedOut === true) return exitCode === 0 || !text ? "timed out" : text;
  if (isCanceled === true) return exitCode === 0 || !text ? "canceled" : `canceled: ${text}`;
  return text || `exit ${exitCode}`;
}

/**
 * The error of a failed Git call, with the `exitCode`, `timedOut`, and `isCanceled` of its result.
 */
export function gitExitError(args, result) {
  return Object.assign(new Error(`git ${args[0]} failed: ${gitFailureDetail(result)}`), {
    exitCode: result.exitCode,
    timedOut: result.timedOut === true,
    isCanceled: result.isCanceled === true,
  });
}

/**
 * Runs one Git command and throws on a timeout or a cancel, also with exit 0, or on any nonzero
 * exit. The error holds the `exitCode`, `timedOut`, and `isCanceled` of the call.
 */
export async function gitOrThrow(args, cwd, { signal = null, runner } = {}) {
  const result = await git(args, cwd, { signal, runner });
  if (isFailedRead(result)) throw gitExitError(args, result);
  return result.stdout;
}

/**
 * The registered work trees of the repository at `repo`. `run` executes each Git command and
 * returns its result. `runner` is a test seam of the default `run`.
 */
export async function readRegisteredWorkTrees(
  repo,
  { runner, run = (args, cwd) => git(args, cwd, { runner }) } = {},
) {
  const read = async (args) => {
    const result = await run(args, repo);
    if (isFailedRead(result)) throw gitExitError(args, result);
    return result.stdout;
  };
  const stdout = await readWorkTreeList(
    () => read(["worktree", "list", "--porcelain", "-z"]),
    () => read(["version"]),
  );
  return parseWorkTreeList(stdout);
}

/**
 * The registered work trees and the entries whose canonical path is `canonical`, read with
 * `readRegistrations`. A failed read returns `reason` with the shared refusal text.
 */
export async function findRegisteredWorkTrees(
  repo,
  canonical,
  { readRegistrations = readRegisteredWorkTrees } = {},
) {
  let entries;
  try {
    entries = await readRegistrations(repo);
  } catch (err) {
    return { entries: null, own: null, reason: `the work tree list read failed: ${err.message}` };
  }
  if (canonical === null || canonical === undefined) {
    return { entries, own: null, reason: null };
  }
  const own = [];
  for (const entry of entries) {
    if ((await canonicalPath(entry.path)) === canonical) own.push(entry);
  }
  return { entries, own, reason: null };
}

/**
 * The device and inode identity of `path` as bigint values, or null when it is missing. `stat`
 * reports the directory a link names; a link at the root is caught by the canonical-path check.
 */
export async function pathIdentity(path) {
  try {
    const found = await stat(path, { bigint: true });
    return { dev: found.dev, ino: found.ino };
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

/** True when two identities name the same device and inode, compared as bigint. */
export function identityEqual(current, recorded) {
  try {
    return (
      BigInt(current.dev) === BigInt(recorded.dev) && BigInt(current.ino) === BigInt(recorded.ino)
    );
  } catch {
    return false;
  }
}

/**
 * Runs `step`, which starts with `git worktree add`. A thrown error gets `leftover`, which names the
 * work tree and the branch that can remain. A null `branch` names a detached work tree. Nothing is
 * checked or removed.
 */
export async function withWorkTreeLeftover(workTree, branch, step) {
  try {
    return await step();
  } catch (err) {
    const named = branch === null ? "" : ` and the branch ${branch}`;
    throw Object.assign(err, { leftover: `the work tree ${workTree}${named} can remain` });
  }
}

// Error text for a report: redacted, and on one line. The redaction runs on the raw text, so it
// matches a secret value that holds a line break. Single-line text is not flattened, so a path with
// two spaces in it stays.
function reportError(text) {
  const redacted = redactEnvSecrets(text);
  return /[\r\n]/.test(redacted) ? oneLine(redacted) : redacted;
}

/**
 * The report text of a failed work tree step: any leftover first, then the error on one line,
 * redacted. The leftover is not flattened, so its path stays unchanged.
 */
export function workTreeFailureText(err) {
  const error = reportError(err.message);
  return redactEnvSecrets(err.leftover ? `${err.leftover}: ${error}` : error);
}

/**
 * Creates the linked work tree of one loop from `origin/<base>` and records its identity and the
 * base commit it checked out. A timed-out base commit read throws, also with exit 0. An error at or
 * after `git worktree add` holds `leftover`. `runner` is a test seam.
 * @returns {Promise<{ path: string, canonicalPath: string, dev: string, ino: string, branch: string, base: string }>}
 */
export async function createLoopWorkTree({ repo, base, workTree, branch }, { runner } = {}) {
  await mkdir(dirname(workTree), { recursive: true });
  return withWorkTreeLeftover(workTree, branch, async () => {
    await gitOrThrow(
      ["worktree", "add", "--no-track", "-b", branch, workTree, `origin/${base}`],
      repo,
      { runner },
    );
    const identity = await pathIdentity(workTree);
    if (identity === null) throw new Error("The new work tree is missing after git worktree add.");
    const baseArgs = ["rev-parse", "--verify", "HEAD"];
    const baseRead = await git(baseArgs, workTree, { runner });
    if (isFailedRead(baseRead)) {
      throw Number.isInteger(baseRead.exitCode) && baseRead.exitCode !== 0
        ? gitExitError(baseArgs, baseRead)
        : new Error(workTreeReadFailure(baseArgs, baseRead));
    }
    return {
      path: resolve(workTree),
      canonicalPath: await canonicalPath(workTree),
      dev: String(identity.dev),
      ino: String(identity.ino),
      branch,
      base: baseRead.stdout,
    };
  });
}

function prBranchError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Whether the named branch is checked out in a work tree other than `ownWorkTree`.
 * `ownWorkTree` is the loop's recorded canonical path, so the kept checkout of a setup retry is
 * its own and an entry at any other canonical path is foreign.
 * @returns {Promise<boolean>}
 */
export async function branchCheckedOutElsewhere(
  entries,
  branch,
  ownWorkTree,
  { canonical = canonicalPath } = {},
) {
  const target = `refs/heads/${branch}`;
  const checkouts = entries.filter((entry) => entry.branch === target);
  if (checkouts.length === 0) return false;
  if (typeof ownWorkTree !== "string" || ownWorkTree === "") return true;
  for (const entry of checkouts) {
    if ((await canonical(entry.path)) !== ownWorkTree) return true;
  }
  return false;
}

/**
 * Reads whether the frozen pull request head can run on a named local branch without a reset. The
 * fetched `refs/pull/<n>/head` commit must equal the frozen head. The fetch writes a temporary ref
 * unique to this call instead of `FETCH_HEAD`, so a concurrent fetch in the same work tree cannot
 * change the commit that is read, and deletion of the ref is attempted on every exit path within a bounded wait
 * for the packed-refs lock. A missing local branch
 * is created later; an existing branch at the head or behind it is used, with a fast-forward in the
 * second case. A branch with commits the frozen head lacks, or one checked out in another work
 * tree, is refused before any claim or work-tree write. `ownWorkTree` is the canonical path of the
 * loop's kept checkout, which a setup retry accepts as its own. `run` executes every command and
 * returns its result, so a caller can interleave another command between the fetch and the head
 * read. A fetch or read (the ref read, the work tree list, the local head, and the ancestor read)
 * that times out, also with exit 0 or 1, or that ends with an exit code that answers nothing throws
 * a read failure without a skip code. The delete waits for the packed-refs lock within
 * `core.packedRefsTimeout`. A failed or timed-out delete logs one warning that names the ref and
 * its exit code or `timed out`, and leaves the plan outcome unchanged.
 * @returns {Promise<{ fetched: string, localHead: string | null, fastForward: boolean }>}
 */
export async function planPrWorkTree({
  repo,
  branch,
  head,
  number,
  ownWorkTree = null,
  run = git,
}) {
  const ref = `refs/batch-pr-head/${process.pid}-${randomUUID()}/${number}`;
  const runOrThrow = async (args) => {
    const result = await run(args, repo);
    if (isFailedRead(result)) throw gitExitError(args, result);
    return result.stdout;
  };
  // For a read whose exit 1 is an answer. An ended process can report exit 1 too.
  const runOrNull = async (args) => {
    const result = await run(args, repo);
    if (result.timedOut !== true && result.exitCode === 1) return null;
    if (isFailedRead(result)) throw gitExitError(args, result);
    return result.stdout;
  };
  let fetched = null;
  let failure = null;
  let removed;
  try {
    await runOrThrow([
      "fetch",
      "--no-tags",
      "--refmap=",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "origin",
      `refs/pull/${number}/head:${ref}`,
    ]);
    fetched = await runOrThrow(["rev-parse", ref]);
  } catch (err) {
    failure = err;
  } finally {
    removed = await run(
      ["-c", `core.packedRefsTimeout=${PACKED_REFS_TIMEOUT_MS}`, "update-ref", "-d", ref],
      repo,
    );
  }
  if (isFailedRead(removed)) {
    const cause = gitFailureDetail({ ...removed, stderr: "" });
    logWarn(`The temporary ref ${ref} remains after a failed delete: ${cause}`);
  }
  if (failure !== null) throw failure;
  if (typeof head !== "string" || head.trim() === "" || fetched !== head) {
    const error = prBranchError(
      "pr-head-moved",
      `pull request ${number} head moved: the frozen head is ${head ?? "unset"}, the fetched head is ${fetched}`,
    );
    error.frozen = head ?? null;
    error.current = fetched;
    throw error;
  }
  const target = `refs/heads/${branch}`;
  const entries = await readRegisteredWorkTrees(repo, { run });
  if (await branchCheckedOutElsewhere(entries, branch, ownWorkTree)) {
    throw prBranchError(
      "pr-branch-checked-out",
      `branch ${branch} is checked out in another work tree`,
    );
  }
  const localHead = await runOrNull(["rev-parse", "--verify", "--quiet", target]);
  if (localHead === null) return { fetched, localHead: null, fastForward: false };
  if (localHead === fetched) return { fetched, localHead, fastForward: false };
  if ((await runOrNull(["merge-base", "--is-ancestor", localHead, fetched])) === null) {
    throw prBranchError(
      "pr-branch-diverged",
      `branch ${branch} has commits the frozen head lacks: local ${localHead}, frozen ${fetched}`,
    );
  }
  return { fetched, localHead, fastForward: true };
}

/**
 * Creates the linked work tree of one pull request item on its named head branch at the frozen
 * head. No branch is forced or reset: a missing branch is created at the fetched head, a branch at
 * the head is used, and a branch behind it is fast-forwarded. A fetched commit that differs from
 * the frozen head is refused before checkout. An error at or after `git worktree add` holds
 * `leftover`. `runner` is a test seam.
 * @returns {Promise<{ path: string, canonicalPath: string, dev: string, ino: string, branch: string, head: string }>}
 */
export async function createPrWorkTree({ repo, workTree, branch, head, number }, { runner } = {}) {
  const run = (args, cwd) => git(args, cwd, { runner });
  const plan = await planPrWorkTree({ repo, branch, head, number, run });
  await mkdir(dirname(workTree), { recursive: true });
  return withWorkTreeLeftover(workTree, branch, async () => {
    if (plan.localHead === null) {
      await gitOrThrow(
        ["worktree", "add", "--no-track", "-b", branch, workTree, plan.fetched],
        repo,
        { runner },
      );
    } else {
      await gitOrThrow(["worktree", "add", workTree, branch], repo, { runner });
      if (plan.fastForward) {
        await gitOrThrow(["merge", "--ff-only", plan.fetched], workTree, { runner });
      }
    }
    const identity = await pathIdentity(workTree);
    if (identity === null) throw new Error("The new work tree is missing after git worktree add.");
    return {
      path: resolve(workTree),
      canonicalPath: await canonicalPath(workTree),
      dev: String(identity.dev),
      ino: String(identity.ino),
      branch,
      head: plan.fetched,
    };
  });
}

/** The argument list of each `readWorkTreeGitState` read. */
export const WORK_TREE_READ_ARGS = {
  branch: ["rev-parse", "--abbrev-ref", "HEAD"],
  head: ["rev-parse", "HEAD"],
  status: ["status", "--porcelain"],
};

/** True for a Git result with a timeout, a cancel, or a nonzero exit, so it holds no success. */
export const isFailedRead = (result) =>
  result.timedOut === true || result.isCanceled === true || result.exitCode !== 0;

/**
 * True when a failed `HEAD` read comes from an unborn branch. Only a read that failed with an exit
 * code is confirmed, and only a successful confirmation counts.
 */
export async function isUnbornHeadRead(result, workTree, { runner = git } = {}) {
  if (result.timedOut === true || result.exitCode === 0 || !Number.isInteger(result.exitCode)) {
    return false;
  }
  const confirmation = await runner(CONFIRM_HEAD_ARGS, workTree);
  return !isFailedRead(confirmation) && parseConfirmedHead(confirmation.stdout) === "unborn";
}

/**
 * The branch, head commit, and porcelain status reads of a work tree, each with its exit code.
 * `env` reaches every read through `runner`, for a caller that must keep the read from writing.
 */
export async function readWorkTreeGitState(workTree, { runner = git, env, now = Date.now } = {}) {
  // Sampled before the first Git command, so a failed read's capture window starts at the read.
  const startedAt = now();
  const read = (args) => runner(args, workTree, env === undefined ? undefined : { env });
  const branch = await read(WORK_TREE_READ_ARGS.branch);
  const head = await read(WORK_TREE_READ_ARGS.head);
  const status = await read(WORK_TREE_READ_ARGS.status);
  return { branch, head, status, startedAt };
}

/**
 * Whether the loop work tree is clean and its branch head is pushed. The status read asks for every
 * untracked file explicitly, and the local head is compared with the head that `ls-remote` reports
 * for the branch. A read that fails, times out, or finds no remote branch answers false, so an
 * unproven state never offers a resume.
 * @returns {Promise<boolean>}
 */
export async function isWorkTreeCleanAndPushed(workTree, repo, { runner = git } = {}) {
  if (!workTree?.path || typeof workTree.branch !== "string") return false;
  const status = await runner(["status", "--porcelain", "--untracked-files=all"], workTree.path);
  if (isFailedRead(status) || status.stdout !== "") return false;
  const head = await runner(["rev-parse", "HEAD"], workTree.path);
  if (isFailedRead(head) || head.stdout === "") return false;
  const remote = await runner(
    ["ls-remote", "--heads", "origin", `refs/heads/${workTree.branch}`],
    repo,
  );
  if (isFailedRead(remote) || remote.stdout === "") return false;
  return remote.stdout.split(/\s+/)[0] === head.stdout;
}

/**
 * The fetch arguments for one branch. `--no-tags` follows no tag, and `--refmap=` drops the
 * configured mappings, so the fetch never depends on `remote.origin.fetch`: the explicit
 * refspec updates `refs/remotes/origin/<branch>` in a single-branch clone, a configured mapping
 * into `refs/heads/*` never targets a branch checked out elsewhere, and a tag the clone holds
 * never fails the fetch.
 */
export function fetchBranchArgs(branch) {
  return [
    "fetch",
    "--no-tags",
    "--refmap=",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ];
}

/**
 * Fetches one branch from `origin` into its remote-tracking ref and returns that head, or null on
 * a failed or timed-out command. `runner` is a test seam.
 */
export async function fetchRemoteBranch(repo, branch, { runner = git } = {}) {
  const fetched = await runner(fetchBranchArgs(branch), repo);
  if (isFailedRead(fetched)) return null;
  const head = await runner(
    ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
    repo,
  );
  return isFailedRead(head) ? null : head.stdout;
}

/** True when `ancestor` is reachable from `descendant`. A failed or timed-out read is false. */
export async function isAncestor(ancestor, descendant, cwd, { runner = git } = {}) {
  if (!ancestor || !descendant) return false;
  const result = await runner(["merge-base", "--is-ancestor", ancestor, descendant], cwd);
  return !isFailedRead(result);
}

/** The number of commits that `to` holds and `from` lacks, or null on a failed or timed-out read. */
export async function commitsAhead(from, to, cwd, { runner = git } = {}) {
  const result = await runner(["rev-list", "--count", `${from}..${to}`], cwd);
  return !isFailedRead(result) && /^\d+$/.test(result.stdout) ? Number(result.stdout) : null;
}

/**
 * Whether a registered path names one of the recorded paths of a work tree. Git can report a path
 * in another form than the recorded one, such as a resolved /private/var path on macOS or a long
 * temp path on Windows. The direct forms are compared, then the canonical parent plus the folder
 * name, because the folder itself can be missing. A candidate that is not a string is skipped.
 */
export async function sameRecordedWorkTree(entryPath, candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    if (samePath(resolve(entryPath), resolve(candidate))) return true;
    const entryParent = await canonicalPath(dirname(entryPath));
    const candidateParent = await canonicalPath(dirname(candidate));
    const entryReal = join(entryParent, basename(entryPath));
    const candidateReal = join(candidateParent, basename(candidate));
    if (samePath(entryReal, candidateReal)) return true;
  }
  return false;
}

/**
 * Removes a linked work tree with `git worktree remove --force`. A directory that Git leaves
 * behind is removed only when it holds no real file and still has `identity`. After a failed
 * or timed-out command, the registration is read, also when the directory is gone. The result is
 * `removed` only when the directory is gone and Git no longer lists it. A listed work tree and an
 * unknown registration state delete nothing. A directory that stays and that Git no longer lists is
 * named as a leftover. The reason states the result first and any Git error last, with each error
 * on one line and secret environment values redacted. `identity.canonicalPath` is the canonical path recorded
 * while the folder existed. `runner`, `readRegistrations`, and `removeDirectory` are test seams.
 * @returns {Promise<{ removed: boolean, reason: string | null }>}
 */
export async function removeWorkTree(
  repo,
  workTree,
  identity,
  {
    runner = git,
    readRegistrations = readRegisteredWorkTrees,
    removeDirectory = removeDirectoryWithoutLinks,
  } = {},
) {
  const result = await runner(["worktree", "remove", "--force", workTree], repo);
  if (isFailedRead(result)) {
    const failure = `git worktree remove failed: ${reportError(gitFailureDetail(result))}`;
    const seams = { readRegistrations, removeDirectory };
    const left = await removeAfterFailure(repo, workTree, identity, seams);
    if (left.removed) return left;
    return { removed: false, reason: redactEnvSecrets(`${left.reason}; ${failure}`) };
  }
  if ((await pathIdentity(workTree)) === null) {
    return { removed: true, reason: null };
  }
  const removal = await removeLeftover(workTree, identity, removeDirectory);
  return removal.removed ? removal : { removed: false, reason: redactEnvSecrets(removal.reason) };
}

// The link-safe removal of a directory that Git no longer lists. A refusal or a throw of the removal
// names the directory as a leftover.
async function removeLeftover(workTree, identity, removeDirectory) {
  let removal;
  try {
    removal = await removeDirectory(workTree, identity);
  } catch (err) {
    removal = { removed: false, reason: err.message };
  }
  if (removal.removed) return removal;
  return {
    removed: false,
    reason: `leftover directory ${workTree}: Git no longer lists the work tree: ${reportError(removal.reason)}`,
  };
}

// What is left after a failed `git worktree remove`, without the Git error. A directory is deleted
// only when a successful read no longer lists it, and then only through the link-safe removal. No
// error of these steps escapes.
async function removeAfterFailure(repo, workTree, identity, seams) {
  const left = (reason) => ({ removed: false, reason });
  const unknown = (error) =>
    left(`the registration state of the work tree ${workTree} is not known: ${reportError(error)}`);
  let missing;
  let listed;
  try {
    missing = (await pathIdentity(workTree)) === null;
    // `realpath` throws, so an unresolved present directory never reads as an unlisted one.
    const real = missing ? null : await realpath(workTree);
    const found = await findRegisteredWorkTrees(repo, real, seams);
    if (found.reason !== null) return unknown(found.reason);
    // Git always lists the main work tree, so an empty list is a failed read.
    if (found.entries.length === 0) return unknown("the work tree list named no work tree");
    listed = found.own?.length > 0;
    for (const entry of found.entries) {
      listed ||= await sameRecordedWorkTree(entry.path, [workTree, identity.canonicalPath]);
    }
  } catch (err) {
    return unknown(err.message);
  }
  if (listed) {
    const gone = missing ? ", and its directory is gone" : "";
    return left(`Git still lists the work tree ${workTree}${gone}`);
  }
  if (missing) return { removed: true, reason: null };
  const removal = await removeLeftover(workTree, identity, seams.removeDirectory);
  if (removal.removed) {
    logWarn(`git worktree remove failed; removed the unlisted directory ${workTree}`);
  }
  return removal;
}

/**
 * Deletes `path` only while it holds directories and links, never a real file, and only while its
 * device and inode still match. A link is unlinked, never followed.
 * @returns {Promise<{ removed: boolean, reason: string | null }>}
 */
export async function removeDirectoryWithoutLinks(path, identity) {
  // Inspect the whole remainder first, so a refusal leaves every entry in place.
  const check = await inspectRemainder(path, identity, true);
  if (!check.ok) return { removed: false, reason: check.reason };
  return deleteRemainder(path, identity, true);
}

/**
 * Deletes a directory and every entry below it, files included, only while its device and inode
 * still match. A link or junction is unlinked, never followed.
 * @returns {Promise<{ removed: boolean, reason: string | null }>}
 */
export async function removeDirectoryTree(path, identity) {
  const check = await inspectRemainder(path, identity, true, true);
  if (!check.ok) return { removed: false, reason: check.reason };
  return deleteRemainder(path, identity, true, true);
}

// Checks the root identity, then every entry below it. A link is allowed. A real file is allowed
// only when allowFiles is true, and is otherwise a refusal.
async function inspectRemainder(path, identity, root, allowFiles = false) {
  if (root) {
    const current = await pathIdentity(path);
    if (current === null) return { ok: true };
    if (!identityEqual(current, identity)) {
      return { ok: false, reason: "the directory identity changed" };
    }
  }
  const found = await lstatRaw(path);
  if (found.isSymbolicLink()) return { ok: true };
  if (!found.isDirectory()) return { ok: false, reason: "a real file remains" };
  for (const entry of await readdir(path)) {
    const child = resolve(path, entry);
    const childFound = await lstatRaw(child);
    if (childFound.isSymbolicLink()) continue;
    if (childFound.isDirectory()) {
      const result = await inspectRemainder(child, null, false, allowFiles);
      if (!result.ok) return result;
      continue;
    }
    if (allowFiles && childFound.isFile()) continue;
    return { ok: false, reason: "a real file remains" };
  }
  return { ok: true };
}

// The second pass deletes only what the first pass inspected. It repeats the identity check on the
// root, so a path replaced between the checks is kept.
async function deleteRemainder(path, identity, root, allowFiles = false) {
  if (root) {
    const current = await pathIdentity(path);
    if (current === null) return { removed: true, reason: null };
    if (!identityEqual(current, identity)) {
      return { removed: false, reason: "the directory identity changed" };
    }
  }
  const found = await lstatRaw(path);
  if (found.isSymbolicLink()) {
    await unlink(path);
    return { removed: true, reason: null };
  }
  if (!found.isDirectory()) return { removed: false, reason: "a real file remains" };
  for (const entry of await readdir(path)) {
    const child = resolve(path, entry);
    const childFound = await lstatRaw(child);
    if (childFound.isSymbolicLink()) {
      await unlink(child);
      continue;
    }
    if (childFound.isDirectory()) {
      const result = await deleteRemainder(child, null, false, allowFiles);
      if (!result.removed) return result;
      continue;
    }
    if (allowFiles && childFound.isFile()) {
      await unlink(child);
      continue;
    }
    return { removed: false, reason: "a real file remains" };
  }
  try {
    await rmdir(path);
  } catch (err) {
    return { removed: false, reason: err?.message ?? "the directory could not be removed" };
  }
  return { removed: true, reason: null };
}
