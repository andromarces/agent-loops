// Tracks the body of the task issue across one run. The task names its issue as #<digits> or as a
// GitHub issue URL. A read is bounded, drops GH_REPO so a bare number resolves the work tree
// repository, and never fails a turn: a failed read warns and reports nothing.
import { boundedCall } from "./checks/bounded-call.mjs";
import { DEFAULT_READ_TIMEOUT_MS, runGh } from "./checks/gh-api.mjs";
import { oneLine } from "./error-message.mjs";
import { sha256 } from "./hash.mjs";
import { logWarn } from "./log.mjs";
import { redactAndClean } from "./redact.mjs";

const ISSUE_HASH = /(?<![A-Za-z0-9_])#(\d+)\b/;
const ISSUE_URL =
  /https?:\/\/(?:www\.)?(github\.com|[A-Za-z0-9.-]+\.[A-Za-z]{2,})\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)/;

/**
 * The issue that the task names first, as `{ number, repo, host }`, or null. `repo` and
 * `host` are null for a bare `#<digits>`, which resolves the work tree repository. A pull
 * request reference matches nothing.
 * @param {string | null} task
 * @returns {{ number: number, repo: string | null, host: string | null } | null}
 */
export function taskIssueRef(task) {
  if (typeof task !== "string") return null;
  const url = ISSUE_URL.exec(task);
  if (url) {
    return { number: Number(url[4]), repo: `${url[2]}/${url[3]}`, host: url[1] };
  }
  const hash = ISSUE_HASH.exec(task);
  if (hash) return { number: Number(hash[1]), repo: null, host: null };
  return null;
}

/** Drops `GH_REPO`, so `gh` resolves the repository of the work tree and not another one. */
function withoutGhRepo(gh) {
  return (args, cwd, options = {}) =>
    gh(args, cwd, { ...options, dropEnv: [...(options.dropEnv ?? []), "GH_REPO"] });
}

function warnFailure(reason) {
  logWarn(`task issue: the read failed: ${oneLine(redactAndClean(reason))}`);
}

/** The `owner/repo` of an issue URL, or null when the URL names a pull request. */
function repoFromUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length < 3 || parts[2] !== "issues") return null;
  return `${parts[0]}/${parts[1]}`;
}

/**
 * Reads the body of the task issue once, bounded. Returns
 * `{ number, repo, bodySha256 }` or null. A failed or timed-out read logs a warning, and a
 * cancel is silent. Either returns null and changes nothing in the run.
 * @param {{ ref: { number: number, repo: string | null, host: string | null } | null,
 *   cwd: string, gh?: Function, signal?: AbortSignal | null, timeoutMs?: number }} options
 * @returns {Promise<{ number: number, repo: string, bodySha256: string } | null>}
 */
export async function readTaskIssueBody({
  ref,
  cwd,
  gh = runGh,
  signal = null,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
}) {
  if (!ref || signal?.aborted) return null;
  try {
    const call = boundedCall(withoutGhRepo(gh), timeoutMs, signal);
    const args = ["issue", "view", String(ref.number), "--json", "body,url"];
    if (ref.repo) {
      args.push(
        "--repo",
        ref.host && ref.host !== "github.com" ? `${ref.host}/${ref.repo}` : ref.repo,
      );
    }
    const { status, stdout, stderr } = await call(args, cwd);
    if (signal?.aborted) return null;
    if (status !== 0) {
      warnFailure(`gh issue view failed (exit ${status}): ${stderr}`);
      return null;
    }
    let data;
    try {
      data = JSON.parse(stdout);
    } catch {
      warnFailure("gh issue view returned no JSON");
      return null;
    }
    const repo = typeof data?.url === "string" ? repoFromUrl(data.url) : null;
    if (typeof data?.body !== "string" || repo === null) {
      warnFailure("gh issue view returned no issue body");
      return null;
    }
    return { number: ref.number, repo, bodySha256: sha256(data.body) };
  } catch (err) {
    if (signal?.aborted || err?.isCanceled) return null;
    warnFailure(err?.message ?? String(err));
    return null;
  }
}

/** True when `baseline` names the same issue as `ref` and holds a body hash. */
function usableBaseline(baseline, ref) {
  return (
    baseline !== null &&
    typeof baseline === "object" &&
    baseline.number === ref.number &&
    typeof baseline.repo === "string" &&
    typeof baseline.bodySha256 === "string"
  );
}

const pickBaseline = (read) => ({
  number: read.number,
  repo: read.repo,
  bodySha256: read.bodySha256,
});

/**
 * Tracks the task issue body across the compare points of one run. The first successful read
 * becomes the baseline and reports nothing. A later read whose hash differs reports one change and
 * becomes the new baseline, so one edit is reported once. A failed read reports nothing and keeps
 * the baseline.
 *
 * `read(point, read)` takes `point` as `"before"` or `"after"` and returns whether this read found
 * a change. `field()` is `{ number, repo, when }` after a change, with `when` one of
 * `before-turn`, `in-turn`, or `both`, and null otherwise.
 * @param {{ ref: object | null, baseline?: object | null, onChange?: (baseline: object) => void }} options
 */
export function createTaskIssueTracker({ ref, baseline = null, onChange = () => {} }) {
  let stored = ref && usableBaseline(baseline, ref) ? baseline : null;
  let before = false;
  let after = false;
  return {
    get baseline() {
      return stored;
    },
    async read(point, read) {
      const current = await read();
      if (!current) return false;
      if (stored === null) {
        stored = pickBaseline(current);
        onChange(stored);
        return false;
      }
      if (current.bodySha256 === stored.bodySha256) return false;
      stored = pickBaseline(current);
      onChange(stored);
      if (point === "after") after = true;
      else before = true;
      return true;
    },
    reset() {
      before = false;
      after = false;
    },
    field() {
      if (!stored || (!before && !after)) return null;
      const when = before && after ? "both" : after ? "in-turn" : "before-turn";
      return { number: stored.number, repo: stored.repo, when };
    },
  };
}

/** The line that the child prompt carries on the turn after a change read before it. */
export const TASK_ISSUE_CHANGED_CHILD_LINE =
  "The task issue body changed since the last read. Read the live issue again before you act.";
