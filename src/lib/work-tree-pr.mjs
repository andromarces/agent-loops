// Reads the open pull request of the checked-out branch of a work tree for a worker envelope.
// A detached head, no match, several matches, a cross-repository match, or a failed read yields null.
import { errorCode, oneLine, readableErrorText } from "./error-message.mjs";
import {
  DEFAULT_READ_TIMEOUT_MS,
  ghFailureText,
  isPrListEntry,
  readOpenBranchPrs,
  runGh,
} from "./checks/gh-api.mjs";
import { boundedCall } from "./checks/bounded-call.mjs";
import { gitRead, readHeadBranch } from "./git-read.mjs";
import { isFullSha } from "./git-sha.mjs";
import { logWarn } from "./log.mjs";
import { redactAndClean } from "./redact.mjs";

const FIELDS = "number,headRefOid,isCrossRepository";

// One entry of the `gh pr list` reply as the reader needs it. Any other shape is malformed.
const isEntry = (entry) => isPrListEntry(entry) && isFullSha(entry.headRefOid.toLowerCase());

function warnFailure(reason) {
  const line = oneLine(redactAndClean(reason));
  logWarn(`worker: the work tree PR read failed: ${line}`);
}

/** The diagnostic of a failed `git remote` read: its stderr, else its message, else its code. */
function remoteFailureDetail(failure) {
  const stderr = typeof failure?.stderr === "string" ? failure.stderr.trim() : "";
  if (stderr) return stderr;
  const message = typeof failure?.message === "string" ? failure.message.trim() : "";
  return message || errorCode(failure);
}

/** Drops `GH_REPO`, so `gh` resolves the repository of the work tree and not another one. */
function withoutGhRepo(gh) {
  return (args, cwd, options = {}) =>
    gh(args, cwd, { ...options, dropEnv: [...(options.dropEnv ?? []), "GH_REPO"] });
}

// The repository and host of the work tree, from the one `gh repo view` read. The host keeps the
// `--repo` read on the host that named the PR, including an Enterprise host.
async function repoWithHost(call, cwd) {
  const { status, stdout, stderr } = await call(
    ["repo", "view", "--json", "nameWithOwner,url", "-q", '.nameWithOwner + " " + .url'],
    cwd,
  );
  const [slug, url] = stdout.trim().split(/\s+/);
  if (status !== 0 || !slug || !url) {
    throw new Error(`gh repo view failed: ${ghFailureText({ status, stderr })}`);
  }
  return { slug, host: new URL(url).host };
}

/**
 * Reads the one open PR whose head branch is the checked-out branch of `cwd`. The `head` is the
 * one GitHub returned, so it can differ from the local work tree head, for example before a push.
 * A detached head returns null with no read. A repository with no remote returns null with no
 * GitHub read, because no PR can name it. A failed or timed-out remote read warns and then reads
 * the PR anyway, so a repository with an accessible PR keeps its field. Every other failure warns
 * once. A cancel returns null with no warn, so the dispatch decides the turn outcome. No failure
 * throws.
 * @param {{ cwd: string, gh?: Function, signal?: AbortSignal | null, timeoutMs?: number,
 *   git?: Function }} options
 * @returns {Promise<{ number: number, head: string, repo: string } | null>}
 */
export async function readWorkTreePr({
  cwd,
  gh = runGh,
  signal = null,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
  git = gitRead,
}) {
  if (signal?.aborted) return null;
  let branch;
  try {
    branch = await readHeadBranch(git, cwd, { signal });
    if (signal?.aborted) return null;
  } catch (err) {
    if (signal?.aborted || err?.isCanceled) return null;
    warnFailure(readableErrorText(err));
    return null;
  }
  if (branch === "") return null;
  // A repository with no remote has no GitHub repository, so the read neither names one nor
  // warns. A failed or timed-out remote read warns with the Git diagnostic and still reads the
  // PR, so a repository with an accessible PR keeps its field.
  let noRemote = false;
  try {
    const remotes = await git(cwd, ["remote"], { signal });
    if (signal?.aborted) return null;
    if (remotes.exitCode === 0) {
      noRemote = remotes.stdout.trim() === "";
    } else {
      const cause =
        remotes.exitCode == null
          ? "git remote failed to start"
          : `git remote failed (exit ${remotes.exitCode})`;
      const detail = remoteFailureDetail(remotes);
      warnFailure(detail ? `${cause}: ${detail}` : cause);
    }
  } catch (err) {
    if (signal?.aborted || err?.isCanceled) return null;
    warnFailure(remoteFailureDetail(err) || readableErrorText(err));
  }
  if (noRemote) return null;
  try {
    const call = boundedCall(withoutGhRepo(gh), timeoutMs, signal);
    // The repository read names the work tree repository and its host. The list read is pinned to
    // the full `[HOST/]OWNER/REPO` form.
    const { slug, host } = await repoWithHost(call, cwd);
    if (signal?.aborted) return null;
    const repo = `${host}/${slug}`;
    const read = await readOpenBranchPrs({
      branch,
      read: (args) => call(args, cwd),
      repo,
      fields: FIELDS,
      isEntry,
    });
    if (signal?.aborted) return null;
    if (read.failure) {
      warnFailure(read.failure);
      return null;
    }
    if (read.list.length !== 1) return null;
    const [entry] = read.list;
    return { number: entry.number, head: entry.headRefOid.toLowerCase(), repo };
  } catch (err) {
    if (signal?.aborted || err?.isCanceled) return null;
    warnFailure(readableErrorText(err));
    return null;
  }
}
