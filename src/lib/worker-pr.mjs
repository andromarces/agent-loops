// Resolves the pull request that a worker turn opened, from Git and GitHub state only (ADR 0043).
// The runtime calls it after a worker turn of a headless run that has no PR input. No child turn
// names or changes the result.
import { readableErrorText } from "./error-message.mjs";
import {
  DEFAULT_READ_TIMEOUT_MS,
  isPrListEntry,
  readOpenBranchPrs,
  runGh,
} from "./checks/gh-api.mjs";
import { execBounded } from "./exec.mjs";
import {
  CONFIRM_HEAD_ARGS,
  gitRead,
  gitReadError,
  parseConfirmedHead,
  readHeadBranch,
  workTreeReadFailure,
} from "./git-read.mjs";

const SCP_REMOTE = /^([^@\s/]+)@([^:\s/]+):([^/\s]+)\/([^/\s]+)$/;

/**
 * Runs `ssh -G` under the caller's bound. A non-zero exit, a timeout, or a cancel is data, not a
 * throw.
 */
async function runSsh(args, cwd, { timeoutMs = 0, signal = null } = {}) {
  const result = await execBounded("ssh", args, { cwd, timeoutMs, signal });
  return {
    status: result.exitCode,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: Boolean(result.timedOut),
  };
}

/**
 * The canonical host that the SSH configuration gives for `host` with `user`, or null. `ssh -G`
 * contacts no host. An `ssh:` URL user is percent-decoded, and a malformed value gives null. A host
 * or user that starts with `-` never reaches the argument list. A failed, timed-out, canceled, or
 * hostless read gives null.
 */
async function resolvedSshHost(host, { user, decodeUser = false, ssh, cwd, signal, timeoutMs }) {
  let login = user;
  if (decodeUser && login) {
    try {
      login = decodeURIComponent(login);
    } catch {
      return null;
    }
  }
  if (host.startsWith("-") || (login && login.startsWith("-"))) return null;
  let result;
  try {
    result = await ssh(login ? ["-G", "-l", login, host] : ["-G", host], cwd, {
      signal,
      timeoutMs,
    });
  } catch {
    return null;
  }
  if (!result || result.status !== 0 || result.timedOut) return null;
  for (const line of String(result.stdout).split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    if (key === "hostname" && value) return value;
  }
  return null;
}

/**
 * The lowercase `host/owner/repo` identity of a GitHub repository URL, or null. A remote takes the
 * `https`, `http`, `ssh`, and `git` URL forms and the scp form `git@host:owner/repo`. For the scp
 * and `ssh:` forms the host resolves through `ssh -G` with the remote user, and a failed read keeps
 * the literal host. An SSH host `ssh.github.com` maps to `github.com`. A PR URL (`pull`, the PR
 * number) takes the form `https://host/owner/repo/pull/<number>`, and its last segment must equal
 * that number.
 */
export async function repoIdentity(
  text,
  { pull = null, ssh = runSsh, cwd, signal, timeoutMs } = {},
) {
  const scp = pull === null ? SCP_REMOTE.exec(text) : null;
  let user;
  let host;
  let segments;
  let sshRemote = false;
  let decodeUser = false;
  if (scp) {
    [, user, host, ...segments] = scp;
    sshRemote = true;
  } else {
    let url;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (
      !(pull !== null ? ["https:"] : ["https:", "http:", "ssh:", "git:"]).includes(url.protocol)
    ) {
      return null;
    }
    user = url.username;
    host = url.hostname;
    sshRemote = pull === null && url.protocol === "ssh:";
    decodeUser = sshRemote;
    segments = url.pathname.split("/").filter(Boolean);
    if (segments.length !== (pull !== null ? 4 : 2)) return null;
    if (pull !== null && (segments[2] !== "pull" || segments[3] !== String(pull))) return null;
    segments = segments.slice(0, 2);
  }
  const [owner, repo] = segments;
  const name = repo.replace(/\.git$/, "");
  const resolved =
    sshRemote && host
      ? ((await resolvedSshHost(host, { user, decodeUser, ssh, cwd, signal, timeoutMs })) ?? host)
      : host;
  const canonical =
    sshRemote && resolved && resolved.toLowerCase() === "ssh.github.com" ? "github.com" : resolved;
  return canonical && owner && name ? `${canonical}/${owner}/${name}`.toLowerCase() : null;
}

const HEAD_ARGS = ["rev-parse", "--verify", "-q", "HEAD"];

// The errors of failed state reads, held by identity, so a thrown value is never inspected.
const readFailures = new WeakSet();

/** The error of a failed or timed-out state read. Its message is the whole refusal reason. */
function failedRead(args, result) {
  const error = new Error(workTreeReadFailure(args, result));
  readFailures.add(error);
  return error;
}

/** The error of a timed-out `ssh -G` read. Its message is the whole refusal reason. */
function timedOutSshRead() {
  const error = new Error("the work tree read failed: ssh -G timed out");
  readFailures.add(error);
  return error;
}

/** `gitRead` for one state read. A timeout throws a `failedRead` error. */
const boundedRead = (cwd, args, options) =>
  gitRead(cwd, args, {
    ...options,
    createError: (reason, context) =>
      reason === "timeout" ? failedRead(args, context.result) : gitReadError(reason, context),
  });

/**
 * The head commit of a settled `HEAD` read, or null on an unborn branch. A read that failed with an
 * exit code is confirmed, and throws unless the confirmation says the branch is unborn. A
 * confirmation that fails, times out, or gives a commit id keeps the failure of the `HEAD` read. A
 * cancel of the confirmation throws as a cancel.
 */
async function readHead(cwd, result, signal) {
  if (result.exitCode === 0) return result.stdout.trim();
  if (Number.isInteger(result.exitCode)) {
    const confirmation = await gitRead(cwd, CONFIRM_HEAD_ARGS, { signal }).catch((err) => {
      if (err.isCanceled) throw err;
      return null;
    });
    if (confirmation?.exitCode === 0 && parseConfirmedHead(confirmation.stdout) === "unborn") {
      return null;
    }
  }
  throw failedRead(HEAD_ARGS, result);
}

/**
 * Reads the Git state for the PR match: the branch, the branch remote, the remote repository
 * identity, and the settled `HEAD` read. An SSH remote host resolves through `ssh`. The resolver
 * reads this state before and after the `gh` read and compares the two.
 *
 * A cancel or a timeout of a branch, config, URL, or `ssh -G` read throws ahead of the `HEAD` read,
 * and so does a failed branch read. A detached head returns a null `branch`. A failed branch read and a
 * detached head do not judge the `HEAD` read. In every other case, a cancel or a timeout of the
 * `HEAD` read throws. A config or URL read that fails in another way does not throw: `failure` holds
 * the reason of the first one. A URL that names no repository or a missing remote gives a null
 * `repo`, and so does a `failure`. `headResult` is judged by the caller through `readHead`.
 * @returns {Promise<{ branch: string | null, remote?: string, repo?: string | null, failure?: string | null, headResult?: object }>}
 */
async function readRunState(cwd, signal, { ssh = runSsh, timeoutMs } = {}) {
  // The head read does not depend on the branch chain, so it runs beside it, and it settles before
  // the function returns or throws.
  const headRead = boundedRead(cwd, HEAD_ARGS, { signal });
  headRead.catch(() => {});
  try {
    // Exit 1 is a detached head.
    const branch = await readHeadBranch(
      async (dir, args, options) => {
        const result = await boundedRead(dir, args, options);
        if (result.exitCode !== 0 && result.exitCode !== 1) throw failedRead(args, result);
        return result;
      },
      cwd,
      { signal },
    );
    if (branch === "") return { branch: null };
    // The first failed read of the config and URL reads. The reads after it still run, so their
    // cancel or timeout still throws.
    let failure = null;
    const chainRead = async (args, answers) => {
      const result = await boundedRead(cwd, args, { signal });
      if (!answers.includes(result.exitCode)) failure ??= failedRead(args, result).message;
      return result;
    };
    // Exit 1 is an unset key.
    const remoteRead = await chainRead(["config", "--get", `branch.${branch}.remote`], [0, 1]);
    const configured = remoteRead.exitCode === 0 ? remoteRead.stdout.trim() : "";
    const remote = configured === "" || configured === "." ? "origin" : configured;
    // Exit 2 is a missing remote.
    const urlRead = await chainRead(["remote", "get-url", remote], [0, 2]);
    // `repoIdentity` keeps the literal host for any failed `ssh -G` read, so a timeout or a cancel
    // is recorded here.
    let sshRan = false;
    let sshTimedOut = false;
    const stateSsh = async (...args) => {
      sshRan = true;
      const result = await ssh(...args);
      sshTimedOut ||= Boolean(result?.timedOut);
      return result;
    };
    const repo =
      failure === null && urlRead.exitCode === 0
        ? await repoIdentity(urlRead.stdout.trim(), { ssh: stateSsh, cwd, signal, timeoutMs })
        : null;
    if (sshRan && signal?.aborted) throw new Error("ssh -G was canceled");
    if (sshTimedOut) throw timedOutSshRead();
    return { branch, remote, repo, failure, headResult: await headRead };
  } finally {
    await headRead.catch(() => {});
  }
}

// One entry of the `gh pr list` reply as the resolver reads it. Any other shape is malformed.
const isListEntry = (entry) =>
  isPrListEntry(entry) && typeof entry.headRefName === "string" && typeof entry.url === "string";

/**
 * Finds the one open PR of the checked-out branch whose head is `head`, the work tree head after
 * the worker turn. Its base repository must be the branch remote's repository, and the head, the
 * branch, and the repository identity of the branch remote must not change during the `gh` read.
 * The branch remote is `branch.<branch>.remote`, or `origin` when that value is unset, empty, or
 * `.`. `GH_REPO` never decides the check, because the PR URL host, owner, and repo must match the
 * repository identity of the remote URL, and the function never throws.
 * An SSH remote host, in the scp and `ssh:` forms, resolves through `ssh -G`, and a read that fails
 * without a timeout or a cancel keeps the literal host.
 * A detached branch, a remote that names no repository, a failed or timed-out Git read, a failed or
 * malformed reply, no match, several matches, or a moving head leaves the run undeclared.
 * A canceled Git or `ssh -G` read gives `the PR read failed: ...`, and a timed-out state read
 * (branch, config, URL, `ssh -G`, or `HEAD`) names that read. Both win over every Git fact, except
 * that a detached head or a
 * failed branch read does not judge the `HEAD` read. An unborn confirmation that fails, times out,
 * or gives a commit id keeps the failure of the `HEAD` read, and a canceled one is a canceled Git
 * read. A Git read that fails in another way names that read only when no earlier fact settles the
 * result. The order before the `gh` read is: branch read, detached head, config read, URL read,
 * repository, `HEAD` read, head. The order after it is: branch read, branch change, config read, URL
 * read, repository change, `HEAD` read, head change.
 * @param {{ cwd: string, head: string | null, gh?: Function, ssh?: Function, signal?: AbortSignal, timeoutMs?: number, confirm?: (pr: number) => Promise<string | null> }} options
 * @returns {Promise<{ pr: number, repo: string } | { pr: null, reason: string, quiet?: true, trusted?: true, undeclaredPr?: number, repo?: string }>}
 */
export async function resolveWorkerPr({
  cwd,
  head,
  gh = runGh,
  ssh = runSsh,
  signal,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
  confirm = null,
}) {
  if (typeof head !== "string" || head === "" || head === "unborn") {
    return { pr: null, reason: "the work tree head is not known" };
  }
  try {
    const before = await readRunState(cwd, signal, { ssh, timeoutMs });
    const { branch, remote, repo: runRepo } = before;
    if (branch === null) {
      return { pr: null, reason: "the work tree has no checked-out branch" };
    }
    if (before.failure) {
      return { pr: null, reason: before.failure };
    }
    if (runRepo === null) {
      return { pr: null, reason: `remote ${remote} names no GitHub repository` };
    }
    if ((await readHead(cwd, before.headResult, signal)) !== head) {
      return { pr: null, reason: "the work tree head changed after the worker turn" };
    }
    const read = await readOpenBranchPrs({
      branch,
      read: (args) => gh(args, cwd, { signal, timeoutMs }),
      fields: "number,headRefName,headRefOid,isCrossRepository,url",
      isEntry: isListEntry,
    });
    if (read.failure) {
      return { pr: null, reason: read.failure };
    }
    const sameRepo = read.list.filter((entry) => entry.headRefName === branch);
    if (sameRepo.length === 0) {
      return { pr: null, reason: `no open PR from branch ${branch}`, quiet: true };
    }
    if (sameRepo.length > 1) {
      return { pr: null, reason: `${sameRepo.length} open PRs come from branch ${branch}` };
    }
    const [entry] = sameRepo;
    if ((await repoIdentity(entry.url, { pull: entry.number })) !== runRepo) {
      return {
        pr: null,
        reason: `PR ${entry.number} is not in the repository of remote ${remote}`,
      };
    }
    if (entry.headRefOid !== head) {
      return {
        pr: null,
        reason: `PR ${entry.number} head differs from the work tree head ${head}`,
      };
    }
    // `confirm` reads the matched PR before the final identity check. It returns null to accept, or
    // the runtime-owned reason that sets `trusted` and `undeclaredPr` for ADR 0052.
    const refusal = confirm ? await confirm(entry.number) : null;
    const after = await readRunState(cwd, signal, { ssh, timeoutMs });
    const changed = { pr: null, reason: "the branch, remote, or head changed during the PR read" };
    if (after.branch !== branch) return changed;
    if (after.failure) {
      return { pr: null, reason: after.failure };
    }
    if (after.repo !== runRepo || (await readHead(cwd, after.headResult, signal)) !== head) {
      return changed;
    }
    // `gh --repo` takes `[HOST/]OWNER/REPO`, so the full form pins the host the PR was read from.
    const repo = runRepo;
    if (refusal) {
      return { pr: null, reason: refusal, trusted: true, undeclaredPr: entry.number, repo };
    }
    return { pr: entry.number, repo };
  } catch (err) {
    if (readFailures.has(err)) return { pr: null, reason: err.message };
    return { pr: null, reason: `the PR read failed: ${readableErrorText(err)}` };
  }
}
