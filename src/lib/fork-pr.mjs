// Reads the declared pull request fork state for the worker push rule.
// A fork run pushes to the remote that names the head repository, never to the base repository,
// and keeps the contributor commits. A base-repository run keeps the existing push rule.
import { parseGhJson } from "./checks/gh-api.mjs";
import { execBounded } from "./exec.mjs";
import { repoIdentity } from "./worker-pr.mjs";

const FORK_FIELDS = "headRefName,headRepository,isCrossRepository,maintainerCanModify";

/**
 * Runs one bounded `git` read. A non-zero exit is data for the caller, never a throw.
 */
async function gitResult(cwd, args, { signal = null, timeoutMs = 0 } = {}) {
  try {
    const result = await execBounded("git", args, { cwd, timeoutMs, signal });
    return {
      status: result.exitCode ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      timedOut: Boolean(result.timedOut),
    };
  } catch {
    return { status: 1, stdout: "", stderr: "", timedOut: false };
  }
}

/**
 * The push remote whose push URL names `headRepo` (lowercase `host/owner/repo`), or null.
 * Lists `git remote` names, then reads each `git remote get-url --push <name>`. A remote
 * whose URL names no repository never matches. Reuses the shared repository-identity
 * resolver, so SSH aliases resolve the same way as the worker PR declaration read.
 */
export async function findForkRemote(cwd, headRepo, { signal = null, timeoutMs = 0 } = {}) {
  const list = await gitResult(cwd, ["remote"], { signal, timeoutMs });
  if (list.status !== 0) return null;
  const names = list.stdout
    .split("\n")
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of names) {
    const url = await gitResult(cwd, ["remote", "get-url", "--push", name], { signal, timeoutMs });
    if (url.status !== 0) continue;
    const identity = await repoIdentity(url.stdout.trim(), { cwd, signal, timeoutMs });
    if (identity !== null && identity === headRepo) return name;
  }
  return null;
}

/**
 * Reads the fork state of declared pull request `pr` in `cwd`.
 * `gh` is the bounded `gh` runner of the caller. Returns `{ isFork: false }` for a
 * same-repository pull request, `{ isFork: true, headBranch, headRepo, remote }` for a fork
 * (`remote` is null when no remote names the head repository), and `{ failed: true }` when the
 * read cannot settle. A failed read changes no turn result; the caller keeps the base-repository
 * text and reads again on the next worker turn.
 */
export async function readDeclaredFork({ pr, cwd, gh, signal = null, timeoutMs = 0 }) {
  let reply;
  try {
    reply = await gh(["pr", "view", String(pr), "--json", FORK_FIELDS], cwd, { signal, timeoutMs });
  } catch {
    return { failed: true };
  }
  if (!reply || reply.status !== 0) return { failed: true };
  let view;
  try {
    view = parseGhJson(`gh pr view ${pr}`, reply.stdout);
  } catch {
    return { failed: true };
  }
  if (view === null || typeof view !== "object") return { failed: true };
  if (view.isCrossRepository !== true) return { isFork: false };
  const headBranch =
    typeof view.headRefName === "string" && view.headRefName !== "" ? view.headRefName : null;
  const headRepoRaw =
    view.headRepository !== null && typeof view.headRepository === "object"
      ? view.headRepository.nameWithOwner
      : null;
  if (typeof headRepoRaw !== "string" || headRepoRaw === "" || headBranch === null)
    return { failed: true };
  const headRepo = headRepoRaw.toLowerCase();
  const remote = await findForkRemote(cwd, headRepo, { signal, timeoutMs });
  return { isFork: true, headBranch, headRepo: headRepoRaw, remote };
}
