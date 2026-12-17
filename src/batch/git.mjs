// Git and work-tree operations of one batch loop. Every call is a bounded Git process, and a
// work tree is created from `origin/<base>` on a deterministic branch.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, unlinkSync } from "node:fs";
import { lstat as lstatRaw, mkdir, readdir, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalPath } from "../lib/canonical-path.mjs";
import { parseWorkTreeList } from "../lib/git-read.mjs";
import { execBounded } from "../lib/exec.mjs";
import { logWarn } from "../lib/log.mjs";

const GIT_TIMEOUT_MS = 120_000;
// The bound on Git's wait for the packed-refs lock during the temporary-ref delete.
const PACKED_REFS_TIMEOUT_MS = 5000;

/**
 * Runs one Git command and returns its exit code and trimmed output. `env` adds to the inherited
 * environment, so a caller can pass `GIT_OPTIONAL_LOCKS=0` to stop a read that writes no Git state
 * from refreshing the index. `raw` keeps stdout untrimmed for a NUL-delimited list.
 */
export function probeLog(entry) {
  const file = process.env.AUDIT_PROBE_LOG;
  if (!file) return;
  try {
    appendFileSync(
      file,
      `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`,
    );
  } catch {
    // The probe log never changes a result.
  }
}

const probeCounts = new Map();
let probeExitRegistered = false;
let probeTraceSeq = 0;

export function probeCounters() {
  return Object.fromEntries([...probeCounts.entries()].sort());
}

function registerProbeExit() {
  if (probeExitRegistered || !process.env.AUDIT_PROBE_LOG) return;
  probeExitRegistered = true;
  process.on("exit", () => {
    probeLog({ type: "git-call-counts", counts: probeCounters() });
  });
}

registerProbeExit();

function probeTraceExit(file) {
  try {
    const events = readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((event) => event?.event === "exit");
    const last = events.at(-1);
    return last === undefined ? { exitEvent: false } : { exitEvent: true, code: last.code ?? null };
  } catch {
    return { exitEvent: false, missing: true };
  }
}

export async function git(args, cwd, { signal = null, env, raw = false } = {}) {
  probeCounts.set(args[0], (probeCounts.get(args[0]) ?? 0) + 1);
  let traceFile = null;
  if (process.env.AUDIT_PROBE_TRACE === "1") {
    probeTraceSeq += 1;
    traceFile = join(
      process.env.AUDIT_PROBE_TRACE_DIR ?? tmpdir(),
      `git-trace-${process.pid}-${probeTraceSeq}.json`,
    );
  }
  const callEnv = { ...env };
  if (traceFile !== null) callEnv.GIT_TRACE2_EVENT = traceFile;
  const started = Date.now();
  const result = await execBounded("git", args, {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
    signal,
    ...(env === undefined && traceFile === null ? {} : { env: callEnv }),
  });
  const durationMs = Date.now() - started;
  const stdout = String(result.stdout ?? "");
  const stderr = String(result.stderr ?? "");
  const normalMiss =
    args[0] === "merge-base" && args[1] === "--is-ancestor" && result.exitCode === 1;
  if (result.exitCode !== 0 && !normalMiss) {
    probeLog({
      type: "git-failure",
      args,
      cwd,
      exitCode: result.exitCode,
      timedOut: Boolean(result.timedOut),
      durationMs,
      stdoutBytes: Buffer.byteLength(stdout),
      stderrBytes: Buffer.byteLength(stderr),
      stderr: stderr.trim(),
      ...(traceFile === null ? {} : { trace: probeTraceExit(traceFile) }),
    });
  }
  if (traceFile !== null && (result.exitCode === 0 || normalMiss)) {
    try {
      unlinkSync(traceFile);
    } catch {
      // A missing trace file changes no result.
    }
  }
  return {
    exitCode: result.exitCode,
    stdout: raw ? stdout : stdout.trim(),
    stderr: stderr.trim(),
    timedOut: Boolean(result.timedOut),
    durationMs,
  };
}

/** Runs one Git command and throws on any nonzero exit. */
export async function gitOrThrow(args, cwd, { signal = null } = {}) {
  const result = await git(args, cwd, { signal });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr || `exit ${result.exitCode}`}`);
  }
  return result.stdout;
}

/** The registered work trees of the repository at `repo`. */
export async function readRegisteredWorkTrees(repo) {
  return parseWorkTreeList(await gitOrThrow(["worktree", "list", "--porcelain", "-z"], repo));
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
 * Creates the linked work tree of one loop from `origin/<base>` and records its identity and the
 * base commit it checked out.
 * @returns {Promise<{ path: string, canonicalPath: string, dev: string, ino: string, branch: string, base: string }>}
 */
export async function createLoopWorkTree({ repo, base, workTree, branch }) {
  await mkdir(dirname(workTree), { recursive: true });
  await gitOrThrow(
    ["worktree", "add", "--no-track", "-b", branch, workTree, `origin/${base}`],
    repo,
  );
  const identity = await pathIdentity(workTree);
  if (identity === null) throw new Error("The new work tree is missing after git worktree add.");
  const baseCommit = await gitOrThrow(["rev-parse", "--verify", "HEAD"], workTree);
  return {
    path: resolve(workTree),
    canonicalPath: await canonicalPath(workTree),
    dev: String(identity.dev),
    ino: String(identity.ino),
    branch,
    base: baseCommit,
  };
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
 * read. The delete waits for the packed-refs lock within `core.packedRefsTimeout`; a delete that
 * still fails logs one warning that names the ref and its exit code, and leaves the plan outcome
 * unchanged.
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
    if (result.exitCode !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.stderr || `exit ${result.exitCode}`}`);
    }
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
  if (removed.exitCode !== 0) {
    logWarn(`The temporary ref ${ref} remains after a failed delete: exit ${removed.exitCode}`);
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
  const entries = await readRegisteredWorkTrees(repo);
  if (await branchCheckedOutElsewhere(entries, branch, ownWorkTree)) {
    throw prBranchError(
      "pr-branch-checked-out",
      `branch ${branch} is checked out in another work tree`,
    );
  }
  const local = await git(["rev-parse", "--verify", "--quiet", target], repo);
  if (local.exitCode !== 0) return { fetched, localHead: null, fastForward: false };
  if (local.stdout === fetched) return { fetched, localHead: local.stdout, fastForward: false };
  const ancestor = await git(["merge-base", "--is-ancestor", local.stdout, fetched], repo);
  if (ancestor.exitCode !== 0) {
    throw prBranchError(
      "pr-branch-diverged",
      `branch ${branch} has commits the frozen head lacks: local ${local.stdout}, frozen ${fetched}`,
    );
  }
  return { fetched, localHead: local.stdout, fastForward: true };
}

/**
 * Creates the linked work tree of one pull request item on its named head branch at the frozen
 * head. No branch is forced or reset: a missing branch is created at the fetched head, a branch at
 * the head is used, and a branch behind it is fast-forwarded. A fetched commit that differs from
 * the frozen head is refused before checkout.
 * @returns {Promise<{ path: string, canonicalPath: string, dev: string, ino: string, branch: string, head: string }>}
 */
export async function createPrWorkTree({ repo, workTree, branch, head, number }) {
  const plan = await planPrWorkTree({ repo, branch, head, number });
  await mkdir(dirname(workTree), { recursive: true });
  if (plan.localHead === null) {
    await gitOrThrow(["worktree", "add", "--no-track", "-b", branch, workTree, plan.fetched], repo);
  } else {
    await gitOrThrow(["worktree", "add", workTree, branch], repo);
    if (plan.fastForward) {
      await gitOrThrow(["merge", "--ff-only", plan.fetched], workTree);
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
}

/**
 * The branch, head commit, and porcelain status reads of a work tree, each with its exit code.
 * `env` reaches every read through `runner`, for a caller that must keep the read from writing.
 */
export async function readWorkTreeGitState(workTree, { runner = git, env } = {}) {
  const read = (args) => runner(args, workTree, env === undefined ? undefined : { env });
  const branch = await read(["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = await read(["rev-parse", "HEAD"]);
  const status = await read(["status", "--porcelain"]);
  return { branch, head, status };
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
  if (status.timedOut === true || status.exitCode !== 0 || status.stdout !== "") return false;
  const head = await runner(["rev-parse", "HEAD"], workTree.path);
  if (head.timedOut === true || head.exitCode !== 0 || head.stdout === "") return false;
  const remote = await runner(
    ["ls-remote", "--heads", "origin", `refs/heads/${workTree.branch}`],
    repo,
  );
  if (remote.timedOut === true || remote.exitCode !== 0 || remote.stdout === "") return false;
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

/** Fetches one branch from `origin` into its remote-tracking ref and returns that head, or null. */
export async function fetchRemoteBranch(repo, branch) {
  const fetched = await git(fetchBranchArgs(branch), repo);
  if (fetched.exitCode !== 0) return null;
  const head = await git(
    ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
    repo,
  );
  return head.exitCode === 0 ? head.stdout : null;
}

/** True when `ancestor` is reachable from `descendant`. */
export async function isAncestor(ancestor, descendant, cwd, { runner = git } = {}) {
  if (!ancestor || !descendant) return false;
  const result = await runner(["merge-base", "--is-ancestor", ancestor, descendant], cwd);
  return result.exitCode === 0;
}

/** The number of commits that `to` holds and `from` lacks. */
export async function commitsAhead(from, to, cwd, { runner = git } = {}) {
  const result = await runner(["rev-list", "--count", `${from}..${to}`], cwd);
  return result.exitCode === 0 && /^\d+$/.test(result.stdout) ? Number(result.stdout) : null;
}

/**
 * Removes a linked work tree with `git worktree remove --force`. A directory that Git leaves
 * behind is removed only when it holds no real file and still has `identity`.
 * @returns {Promise<{ removed: boolean, reason: string | null }>}
 */
export async function removeWorkTree(repo, workTree, identity) {
  const result = await git(["worktree", "remove", "--force", workTree], repo);
  if ((await pathIdentity(workTree)) === null) {
    return { removed: true, reason: null };
  }
  if (result.exitCode !== 0) {
    return { removed: false, reason: `git worktree remove failed: ${result.stderr}` };
  }
  return removeDirectoryWithoutLinks(workTree, identity);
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
