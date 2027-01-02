// Derives the fork state of a declared pull request from the required-check `pr view` read.
// A fork run pushes to the remote that names the head repository, never to the base repository,
// and keeps the contributor commits. A base-repository run keeps the existing push rule.
import { execBounded } from "./exec.mjs";
import { repoIdentity } from "./worker-pr.mjs";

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
 * Derives the fork state of a declared pull request from the parsed `pr view` reply `info`.
 * Returns `{ isFork: false }` for a same-repository pull request, `{ isFork: true, headBranch,
 * headRepo, remote }` for a fork (`remote` is null when no remote names the head repository),
 * and `{ failed: true }` when the reply carries no usable fork identity. A failed derivation
 * changes no turn result; the caller keeps the base-repository text and reads again on the next
 * worker turn. A failed derivation is never stored as a base-repository result.
 */
export async function forkFromPrInfo(info, cwd, { signal = null, timeoutMs = 0 } = {}) {
  if (info === null || typeof info !== "object") return { failed: true };
  if (info.isCrossRepository !== true) return { isFork: false };
  const headBranch =
    typeof info.headRefName === "string" && info.headRefName !== "" ? info.headRefName : null;
  const headRepoRaw =
    info.headRepository !== null && typeof info.headRepository === "object"
      ? info.headRepository.nameWithOwner
      : null;
  if (typeof headRepoRaw !== "string" || headRepoRaw === "" || headBranch === null) {
    return { failed: true };
  }
  const headRepo = headRepoRaw.toLowerCase();
  const remote = await findForkRemote(cwd, headRepo, { signal, timeoutMs });
  return { isFork: true, headBranch, headRepo: headRepoRaw, remote };
}
