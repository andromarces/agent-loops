// One reader, one matcher, one renderer for the worker push rule of a run whose pull request
// comes from a fork. Interactive and headless worker turns share all three through `runChild`.
// A fork run pushes to the remote that names the head repository, never to a remote of the base
// repository, and keeps the contributor commits. A base-repository run keeps the existing push rule.
import { execBounded } from "./exec.mjs";
import { DEFAULT_READ_TIMEOUT_MS, parseGhJson } from "./checks/gh-api.mjs";
import { PR_VIEW_FIELDS } from "./checks/ci-required-sources.mjs";
import { repoIdentity } from "./worker-pr.mjs";

/**
 * Runs one bounded `git` read. A non-zero exit is data for the caller, never a throw. A cancel
 * throws, so the turn ends instead of warning and continuing.
 */
async function gitResult(cwd, args, { signal = null, timeoutMs = 0, git = execGit } = {}) {
  const result = await git("git", args, { cwd, timeoutMs, signal });
  if (signal?.aborted) {
    throw Object.assign(new Error("the fork read was canceled"), { isCanceled: true });
  }
  return {
    status: result.exitCode ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: Boolean(result.timedOut),
  };
}

async function execGit(command, args, options) {
  return execBounded(command, args, options);
}

/**
 * The push URLs of remote `name`: every line of `git remote get-url --push --all`, without blanks.
 * A remote the work tree does not know gives no URL.
 */
async function pushUrls(cwd, name, { signal = null, timeoutMs = 0, git = execGit } = {}) {
  const url = await gitResult(cwd, ["remote", "get-url", "--push", "--all", name], {
    signal,
    timeoutMs,
    git,
  });
  if (url.status !== 0) return [];
  return url.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * The push remote whose every push URL names `headIdentity` (canonical `host/owner/repo`), or
 * null. Lists `git remote` names, then reads each `git remote get-url --push --all <name>`. A
 * remote that also pushes to another repository does not match. Identity runs through the shared
 * repository-identity resolver, so SSH aliases resolve the same way as the worker PR declaration
 * read. The name of the matched remote decides nothing.
 */
export async function findForkRemote(
  cwd,
  headIdentity,
  { signal = null, timeoutMs = 0, git = execGit, ssh } = {},
) {
  const list = await gitResult(cwd, ["remote"], { signal, timeoutMs, git });
  if (list.status !== 0) return null;
  const names = list.stdout
    .split("\n")
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of names) {
    const urls = await pushUrls(cwd, name, { signal, timeoutMs, git });
    if (urls.length === 0) continue;
    let every = true;
    for (const pushUrl of urls) {
      const identity = await repoIdentity(pushUrl, { ssh, cwd, signal, timeoutMs });
      if (identity === null || identity !== headIdentity) {
        every = false;
        break;
      }
    }
    if (every) return name;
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
export async function forkFromPrInfo(
  info,
  cwd,
  { signal = null, timeoutMs = 0, git = execGit, ssh } = {},
) {
  if (info === null || typeof info !== "object") return { failed: true };
  if (typeof info.isCrossRepository !== "boolean") return { failed: true };
  if (info.isCrossRepository !== true) return { isFork: false };
  const headBranch =
    typeof info.headRefName === "string" && info.headRefName !== "" ? info.headRefName : null;
  const headRepo =
    info.headRepository !== null && typeof info.headRepository === "object"
      ? info.headRepository.nameWithOwner
      : null;
  if (typeof headRepo !== "string" || headRepo === "" || headBranch === null) {
    return { failed: true };
  }
  let baseHost = null;
  try {
    baseHost = typeof info.url === "string" ? new URL(info.url).hostname.toLowerCase() : null;
  } catch {
    baseHost = null;
  }
  if (baseHost === null || baseHost === "") return { failed: true };
  const headIdentity = await repoIdentity(`https://${baseHost}/${headRepo}`, {
    ssh,
    cwd,
    signal,
    timeoutMs,
  });
  if (headIdentity === null) return { failed: true };
  const remote = await findForkRemote(cwd, headIdentity, { signal, timeoutMs, git, ssh });
  const [owner, name] = headRepo.split("/");
  if (owner === undefined || name === undefined) return { failed: true };
  return { isFork: true, headBranch, headRepo, remote };
}

/**
 * Reads the fork state of pull request `pr` in one bounded `gh pr view` with the existing
 * deadline and the cancel signal. Returns the derived state, or `{ failed: true }` for a failed,
 * timed-out, or incomplete reply. A cancel during the read throws, so the turn ends the way other
 * reads before the charge end it.
 */
export async function readRunFork({
  pr,
  cwd,
  gh,
  signal = null,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
  git = execGit,
  ssh,
} = {}) {
  let reply;
  try {
    reply = await gh(["pr", "view", String(pr), "--json", PR_VIEW_FIELDS], cwd, {
      signal,
      timeoutMs,
    });
  } catch (err) {
    if (err?.isCanceled === true || signal?.aborted === true) throw err;
    return { failed: true };
  }
  if (signal?.aborted === true) {
    throw Object.assign(new Error("the fork read was canceled"), { isCanceled: true });
  }
  if (!reply || reply.status !== 0 || reply.timedOut === true) return { failed: true };
  let info;
  try {
    info = parseGhJson(`gh pr view ${pr}`, reply.stdout);
  } catch {
    return { failed: true };
  }
  return forkFromPrInfo(info, cwd, { signal, timeoutMs, git, ssh });
}

/**
 * Renders `name` as one literal shell argument for Git Bash, a POSIX shell, and PowerShell.
 * Returns `{ quoted }`, or `{ unsafe: true }` when the name holds a single quote that no shell
 * quotes.
 */
export function shellQuote(name) {
  if (/^[A-Za-z0-9._/-]+$/.test(name)) return { quoted: name };
  if (name.includes("'")) return { unsafe: true };
  return { quoted: `'${name}'` };
}
