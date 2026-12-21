// The audit store, the frozen issue set, the audit work tree, and audit removal.
import { lstat, mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalPath, isInside, samePath } from "../lib/canonical-path.mjs";
import { writeFileAtomic } from "../lib/atomic-write.mjs";
import { logError, logWarn } from "../lib/log.mjs";
import { tryStateLock } from "../lib/state-lock.mjs";
import { usage } from "./args.mjs";
import {
  findRegisteredWorkTrees,
  git,
  gitOrThrow,
  identityEqual,
  pathIdentity,
  readRegisteredWorkTrees,
  readWorkTreeGitState,
  removeWorkTree,
} from "./git.mjs";
import { parseObject, readStoreText } from "./store.mjs";
import { newBatchId, progress } from "./loop-records.mjs";

/** Generates an audit id that is safe as a directory and a file name. */
export const newAuditId = newBatchId;

/** The paths of the audit store under one runs root. */
export function auditPaths(runsRoot) {
  const root = join(runsRoot, "batches", "audits");
  return {
    root,
    file: (id) => join(root, `${id}.json`),
    lock: (id) => join(root, `${id}.lock`),
  };
}

/** Reads one audit record, or null when it is missing. */
export async function readAudit(runsRoot, id) {
  const file = auditPaths(runsRoot).file(id);
  return parseObject(await readStoreText(file), file, "Audit");
}

/** Writes an audit record only when its stored text changes. Returns true on a write. */
export async function writeAudit(runsRoot, state) {
  const file = auditPaths(runsRoot).file(state.id);
  const text = `${JSON.stringify(state, null, 2)}\n`;
  const current = await readStoreText(file);
  if (current === text) return false;
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, text);
  return true;
}

/** The local audits, newest first. A missing store has none. */
export async function listAuditStatus(runsRoot) {
  const { root } = auditPaths(runsRoot);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const audits = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const state = await readAudit(runsRoot, entry.name.slice(0, -".json".length));
      if (state !== null) audits.push(auditSummary(state));
    } catch {
      // A malformed record is not an audit this reader reports.
    }
  }
  return audits.sort((a, b) => {
    const left = String(a.createdAt ?? "");
    const right = String(b.createdAt ?? "");
    return left === right
      ? String(b.auditId).localeCompare(String(a.auditId))
      : right.localeCompare(left);
  });
}

/** Reads one audit for `batch audit status`. */
export async function readAuditStatus({ runsRoot, id }) {
  const state = await readAudit(runsRoot, id);
  if (state === null) throw usage(`No audit ${id}.`);
  return auditSummary(state);
}

/**
 * Resolves the frozen issue set of a finished audit for `batch start --from-audit`.
 * Reads only: no store write and no child. Throws a usage error for an audit that is not
 * `created`, an unreconciled issue write, another repository, or a malformed frozen set.
 * @returns {Promise<number[]>} the frozen issue numbers in their stored order
 */
export async function readFrozenIssueSet({ runsRoot, id, repo }) {
  let state;
  try {
    state = await readAudit(runsRoot, id);
  } catch (err) {
    throw usage(`Audit ${id} is unreadable: ${err.message}`);
  }
  if (state === null) throw usage(`No audit ${id}.`);
  if (state.status !== "created") {
    throw usage(
      `Audit ${id} is ${state.status}, not created. A batch starts only from a created audit.`,
    );
  }
  if (state.pendingCreate !== null && state.pendingCreate !== undefined) {
    throw usage(`Audit ${id} has an unreconciled issue write.`);
  }
  const stateRepo = typeof state.repo === "string" ? await canonicalPath(state.repo) : null;
  if (stateRepo !== (await canonicalPath(repo))) {
    throw usage(`Audit ${id} belongs to ${state.repo}.`);
  }
  const issues = Array.isArray(state.issues) ? state.issues : [];
  if (issues.length === 0) throw usage(`Audit ${id} created no issue.`);
  const numbers = [];
  for (const issue of issues) {
    if (
      issue === null ||
      typeof issue !== "object" ||
      !Number.isSafeInteger(issue.number) ||
      issue.number < 1
    ) {
      throw usage(`Audit ${id} has a malformed frozen issue set.`);
    }
    if (numbers.includes(issue.number)) {
      throw usage(`Audit ${id} has a duplicate issue in its frozen set.`);
    }
    numbers.push(issue.number);
  }
  const created = Array.isArray(state.created) ? state.created : [];
  for (const entry of created) {
    if (!Number.isSafeInteger(entry?.number) || !numbers.includes(entry.number)) {
      throw usage(`Audit ${id} has an unreconciled issue write.`);
    }
  }
  return numbers;
}

export function auditSummary(state) {
  const issues = Array.isArray(state.issues) ? state.issues : [];
  return {
    auditId: state.id,
    status: state.status,
    revision: state.revision,
    base: state.base,
    focus: state.focus ?? null,
    workTree: state.workTree?.path ?? null,
    pauseReason: state.pauseReason ?? null,
    reason: state.reason ?? null,
    approvedPartial: state.approvedPartial === true,
    approvedRevision: state.approvedRevision ?? null,
    approvedFailed: Array.isArray(state.approvedFailed) ? state.approvedFailed : [],
    reviewers: (state.reviewers ?? []).map((reviewer) => ({
      kind: reviewer.kind,
      model: reviewer.model,
      effort: reviewer.effort,
      status: reviewer.status,
      error: reviewer.error ?? null,
      findings: Array.isArray(reviewer.findings) ? reviewer.findings.length : 0,
    })),
    existingIssueCount: Array.isArray(state.existingIssues) ? state.existingIssues.length : 0,
    created: Array.isArray(state.created) ? state.created : [],
    linked: issues.filter((issue) => issue.existing === true),
    issues,
  };
}
/** Creates the one linked work tree of an audit at its frozen revision. */
export async function createAuditWorkTree({ repo, revision, workTree }) {
  await mkdir(dirname(workTree), { recursive: true });
  await gitOrThrow(["worktree", "add", "--detach", workTree, revision], repo);
  const identity = await pathIdentity(workTree);
  if (identity === null) throw new Error("The audit work tree is missing after git worktree add.");
  return {
    path: resolve(workTree),
    canonicalPath: await canonicalPath(workTree),
    dev: String(identity.dev),
    ino: String(identity.ino),
    revision,
  };
}

/**
 * One checkout read result. `kind` is `frozen`, `failed`, `changed-head`, or `dirty`.
 * A failed read keeps the exit code and timeout of each deciding Git command.
 * A proven change wins over a failed read, so a failed read never hides one.
 * The read refreshes the index and saves the current file stat, so a later same-size change at
 * that stat is detected.
 */
export async function readAuditCheckout(workTree, revision, { runner, now } = {}) {
  const state = await readWorkTreeGitState(workTree, {
    ...(runner === undefined ? {} : { runner }),
    ...(now === undefined ? {} : { now }),
  });
  return checkoutState(state, revision);
}

/**
 * The same result after a reviewer turn. It takes no optional Git lock, so a blocked index
 * rewrite on Windows cannot read as a dirty checkout. A real content change is still detected,
 * because Git hashes a file whose stat does not match the index.
 */
export async function readAuditCheckoutAfterReview(workTree, revision, { runner, now } = {}) {
  const state = await readWorkTreeGitState(workTree, {
    ...(runner === undefined ? {} : { runner }),
    ...(now === undefined ? {} : { now }),
    env: { GIT_OPTIONAL_LOCKS: "0" },
  });
  return checkoutState(state, revision);
}

function checkoutState(state, revision) {
  const head = readResult(state.head);
  const status = readResult(state.status);
  const headExit = state.head.exitCode === 0;
  const statusExit = state.status.exitCode === 0;
  const headOk = headExit && state.head.stdout !== "";
  const statusOk = statusExit;
  // A proven change wins over a failed read, even when the other command failed.
  if (headExit && state.head.stdout !== "" && state.head.stdout !== revision) {
    return { kind: "changed-head", head: state.head.stdout, revision };
  }
  if (statusExit && state.status.stdout !== "") {
    return { kind: "dirty", paths: countPorcelainPaths(state.status.stdout) };
  }
  const timedOut = state.head.timedOut === true || state.status.timedOut === true;
  if (!headOk || !statusOk || timedOut) {
    return {
      kind: "failed",
      // The start of the read's first Git command, for the capture window of the caller.
      startedAt: state.startedAt,
      head: {
        ...head,
        ...(headExit && state.head.stdout === "" ? { empty: true } : {}),
      },
      status,
    };
  }
  return { kind: "frozen" };
}

function readResult(read) {
  const ms = wholeMs(read.durationMs);
  return {
    exitCode: Number.isInteger(read.exitCode) ? read.exitCode : null,
    timedOut: read.timedOut === true,
    // The capture fields are kept only when the read supplied them, so a record stays the same
    // text when they are absent.
    ...(Number.isInteger(read.pid) && read.pid > 0 ? { pid: read.pid } : {}),
    ...(ms === null ? {} : { durationMs: ms }),
    ...(Number.isInteger(read.stderrBytesStripped) && read.stderrBytesStripped >= 0
      ? { stderrBytesStripped: read.stderrBytesStripped }
      : {}),
  };
}

// A whole-ms duration, floored only by rounding, or null for a value that is not finite and
// non-negative. A fractional duration from a high-resolution clock is kept, not dropped.
function wholeMs(value) {
  const ms = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null;
}

function countPorcelainPaths(stdout) {
  return String(stdout)
    .split(/\r?\n/)
    .filter((line) => line !== "").length;
}

export function checkoutIsFrozen(checkout) {
  return checkout?.kind === "frozen";
}

/**
 * The stop text of one checkout result. It names only exit codes, timeouts, commit ids, and
 * counts, never file content, path names, or raw Git stderr.
 */
export function checkoutStopReason(checkout) {
  if (checkout?.kind === "changed-head") {
    return `the audit checkout HEAD is ${checkout.head}, not the frozen ${checkout.revision}`;
  }
  if (checkout?.kind === "dirty") {
    const noun = checkout.paths === 1 ? "path" : "paths";
    return `the audit checkout has ${checkout.paths} changed ${noun}`;
  }
  if (checkout?.kind === "failed") {
    return `the audit checkout read failed: ${describeRead("git rev-parse HEAD", checkout.head)}; ${describeRead("git status --porcelain", checkout.status)}`;
  }
  return "the audit checkout read returned no result";
}

function describeRead(command, read) {
  const code =
    read?.exitCode === null || read?.exitCode === undefined
      ? "no exit code"
      : `exit ${read.exitCode}`;
  const notes = [];
  if (read?.timedOut) notes.push("timeout");
  if (read?.empty) notes.push("no commit id");
  if (Number.isInteger(read?.stderrBytesStripped)) {
    notes.push(`stderr ${read.stderrBytesStripped} bytes without the final newline`);
  }
  if (Number.isInteger(read?.durationMs)) notes.push(`${read.durationMs} ms`);
  if (Number.isInteger(read?.pid)) notes.push(`pid ${read.pid}`);
  return `${command} ${code}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`;
}
/** A finished audit is the only removable state: the frozen set exists and no write is open. */
function removalBlocker(state) {
  if (state.status !== "created") return `the audit is ${state.status ?? "not finished"}`;
  if (state.pendingCreate !== null && state.pendingCreate !== undefined) {
    return "an issue write is unreconciled";
  }
  if (!Array.isArray(state.issues)) return "the audit has no frozen issue set";
  return null;
}

// Git can report a registered path in another form than the recorded one. An example is a
// resolved /private/var path on macOS or a long temp path on Windows. The direct forms are
// compared, then the canonical parent plus the folder name, because the leaf itself is missing.
async function sameRecordedWorkTree(entryPath, candidates) {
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

// The ADR 0106 decision 13 identity, registration, revision, and cleanliness checks, applied to
// the detached audit work tree. A null return means remove.
async function auditWorkTreeBlocker(
  state,
  { readRegistrations = readRegisteredWorkTrees, runGit = git } = {},
) {
  const workTree = state.workTree;
  if (workTree === null || typeof workTree !== "object" || typeof workTree.path !== "string") {
    return "the recorded work tree is missing";
  }
  if (typeof state.workTreeRoot !== "string") return "the recorded work tree root is missing";
  if (typeof state.repo !== "string") return "the recorded repository is missing";

  const identity = await pathIdentity(workTree.path);
  if (identity === null) {
    // A moved folder must not hide the registration that Git still holds, and a live lock keeps
    // both artifacts even when the folder is gone.
    const found = await findRegisteredWorkTrees(state.repo, null, { readRegistrations });
    if (found.reason !== null) return found.reason;
    const recorded = [workTree.path, workTree.canonicalPath];
    const own = [];
    for (const entry of found.entries) {
      if (await sameRecordedWorkTree(entry.path, recorded)) own.push(entry);
    }
    if (own.some((entry) => entry.locked)) return "the work tree is locked by a live run";
    if (own.length > 0) return "Git still registers the work tree";
    return null;
  }
  if (!identityEqual(identity, workTree)) return "the work tree identity changed";

  const canonical = await canonicalPath(workTree.path);
  if (canonical !== workTree.canonicalPath) return "the work tree identity changed";
  const root = await canonicalPath(state.workTreeRoot);
  if (!isInside(root, canonical)) return "the path is outside the audit work tree root";
  if (canonical === (await canonicalPath(state.repo))) return "the main work tree is never removed";

  const found = await findRegisteredWorkTrees(state.repo, canonical, { readRegistrations });
  if (found.reason !== null) return found.reason;
  const own = found.own;
  if (own.length !== 1) return "the path is not the registered audit work tree";
  if (own[0].locked) return "the work tree is locked by a live run";

  const checkout = await readAuditCheckout(workTree.path, state.revision, { runner: runGit });
  if (checkout.kind === "failed") return checkoutStopReason(checkout);
  if (checkout.kind === "changed-head") return "the recorded revision is not checked out";
  if (checkout.kind === "dirty") return "the work tree is not clean";
  return null;
}

/**
 * Removes `root` only when it is a real, empty directory. A link, a remaining entry, or a missing
 * root keeps it, and `rmdir` never follows a link.
 * @returns {Promise<{ removed: boolean, reason: string | null }>} `reason` names a read or removal
 *   error other than a missing or non-empty root
 */
export async function removeEmptyDirectory(root) {
  try {
    const found = await lstat(root);
    if (!found.isDirectory() || found.isSymbolicLink()) return { removed: false, reason: null };
  } catch (err) {
    return {
      removed: false,
      reason: err?.code === "ENOENT" ? null : `the root read failed: ${err?.message ?? err}`,
    };
  }
  try {
    await rmdir(root);
    return { removed: true, reason: null };
  } catch (err) {
    const kept = err?.code === "ENOENT" || err?.code === "ENOTEMPTY" || err?.code === "EEXIST";
    return {
      removed: false,
      reason: kept ? null : `the root removal failed: ${err?.message ?? err}`,
    };
  }
}

// Removes the audit root only when it is the recorded parent, a real directory, and empty. A link
// or any remaining entry keeps it, and rmdir never follows a link.
async function removeEmptyAuditRoot(workTree, workTreeRoot) {
  if (typeof workTreeRoot !== "string" || typeof workTree?.path !== "string") return;
  if (dirname(resolve(workTree.path)) !== resolve(workTreeRoot)) return;
  await removeEmptyDirectory(workTreeRoot);
}

/**
 * Removes one finished audit's work tree and store. Only a `created` audit with a frozen issue set
 * and no unreconciled write is removable. Every other state keeps both. The store goes last, so a
 * failed work-tree removal leaves the record that a retry needs.
 * `deps` injects the registration read, Git run, and work-tree removal for an in-process test.
 * @returns {Promise<{ exitCode: number, summary: object }>}
 */
export async function removeAudit({ runsRoot, id, deps = {} }) {
  const readRegistrations = deps.readRegisteredWorkTrees ?? readRegisteredWorkTrees;
  const runGit = deps.gitRun ?? git;
  const removeTree = deps.removeWorkTree ?? removeWorkTree;
  const paths = auditPaths(runsRoot);
  const release = await tryStateLock(paths.lock(id), { label: "Audit", noun: "audit" });
  if (release === null) {
    logWarn(`audit ${id}: kept: another command owns the audit`);
    return {
      exitCode: 1,
      summary: {
        auditId: id,
        status: "locked",
        removed: false,
        reason: "another command owns the audit",
      },
    };
  }

  try {
    const state = await readAudit(runsRoot, id);
    if (state === null) throw usage(`No audit ${id}.`);
    progress(`audit ${state.id}: removing the work tree and store`);
    const keep = (reason, level = "warn") => {
      const line = `audit ${state.id}: kept: ${reason}`;
      if (level === "error") logError(line);
      else logWarn(line);
      return {
        exitCode: 1,
        summary: {
          auditId: state.id,
          status: state.status ?? null,
          removed: false,
          reason,
          workTree: state.workTree?.path ?? null,
          store: paths.file(state.id),
        },
      };
    };

    const blocker =
      removalBlocker(state) ?? (await auditWorkTreeBlocker(state, { readRegistrations, runGit }));
    if (blocker !== null) return keep(blocker);

    const removal = await removeTree(state.repo, state.workTree.path, {
      dev: state.workTree.dev,
      ino: state.workTree.ino,
    });
    if (!removal.removed) {
      return keep(removal.reason ?? "the work tree removal failed", "error");
    }

    await removeEmptyAuditRoot(state.workTree, state.workTreeRoot);
    await unlink(paths.file(state.id)).catch((err) => {
      if (err?.code !== "ENOENT") throw err;
    });
    progress(`audit ${state.id}: removed the work tree and store`);
    return {
      exitCode: 0,
      summary: {
        auditId: state.id,
        status: "removed",
        removed: true,
        reason: null,
        workTree: state.workTree.path,
        store: paths.file(state.id),
      },
    };
  } finally {
    await release();
  }
}
