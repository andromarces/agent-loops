// Tracks the body of the task issue across one run. The task names its issues as #<digits> or as a
// GitHub issue URL. A read is bounded, drops GH_REPO for a bare number, and never fails a turn: a
// failed or timed-out read warns once, and a cancel is silent.
import { boundedCall } from "./checks/bounded-call.mjs";
import { DEFAULT_READ_TIMEOUT_MS, runGh } from "./checks/gh-api.mjs";
import { oneLine } from "./error-message.mjs";
import { sha256 } from "./hash.mjs";
import { logWarn } from "./log.mjs";
import { ISSUE_HASH, ISSUE_URL } from "../prompts/worker.mjs";
import { redactAndClean } from "./redact.mjs";

/**
 * Every issue reference of the task text, in text order and without duplicates, as
 * `{ number, repo }`. `repo` is `github.com/<owner>/<repo>` for a URL reference, which the present
 * URL pattern accepts only on github.com, and null for a bare `#<digits>`, which resolves the work
 * tree repository.
 * @param {string | null} task
 * @returns {Array<{ number: number, repo: string | null }>}
 */
export function taskIssueRefs(task) {
  if (typeof task !== "string") return [];
  const matches = [];
  for (const match of task.matchAll(new RegExp(ISSUE_URL.source, "g"))) {
    const [owner, repo, number] = match[0]
      .match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)/)
      .slice(1);
    matches.push({
      index: match.index,
      ref: { number: Number(number), repo: `github.com/${owner}/${repo}` },
    });
  }
  for (const match of task.matchAll(new RegExp(ISSUE_HASH.source, "g"))) {
    matches.push({ index: match.index, ref: { number: Number(match[0].slice(1)), repo: null } });
  }
  matches.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const refs = [];
  for (const { ref } of matches) {
    const key = `${ref.repo ?? ""}#${ref.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

/** Drops `GH_REPO`, so `gh` resolves the repository of the work tree and not another one. */
function withoutGhRepo(gh) {
  return (args, cwd, options = {}) =>
    gh(args, cwd, { ...options, dropEnv: [...(options.dropEnv ?? []), "GH_REPO"] });
}

function warnFailure(reason) {
  logWarn(`task issue: the read failed: ${oneLine(redactAndClean(reason))}`);
}

/** The kind and `host/owner/repo` of an issue or pull request URL, or null. */
function repoOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  const number = Number(parts[3]);
  if (parts.length < 4 || !Number.isSafeInteger(number) || number <= 0) return null;
  return { kind: parts[2], repo: `${parsed.host}/${parts[0]}/${parts[1]}`, number };
}

// One bounded read. A pull request reply is `{ pullRequest: true }`, so the caller can skip it.
async function readOne(ref, { cwd, gh, signal, timeoutMs }) {
  if (signal?.aborted) return null;
  try {
    const call = boundedCall(withoutGhRepo(gh), timeoutMs, signal);
    const args = ["issue", "view", String(ref.number), "--json", "body,url"];
    if (ref.repo) args.push("--repo", ref.repo);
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
    const info = typeof data?.url === "string" ? repoOf(data.url) : null;
    if (typeof data?.body !== "string" || info === null) {
      warnFailure("gh issue view returned no issue body");
      return null;
    }
    if (info.kind === "pull") return { pullRequest: true };
    if (info.kind !== "issues") return null;
    return { number: info.number, repo: info.repo, bodySha256: sha256(data.body) };
  } catch (err) {
    if (signal?.aborted || err?.isCanceled) return null;
    warnFailure(err?.message ?? String(err));
    return null;
  }
}

/**
 * Reads one issue: the stored one when a baseline exists, else at most the first three references
 * in order. A pull request is skipped. When none is an issue, or a read fails, returns null and
 * tracks nothing at that point.
 * @param {{ refs: Array<{ number: number, repo: string | null }>,
 *   stored?: { number: number, repo: string, bodySha256: string } | null,
 *   cwd: string, gh?: Function, signal?: AbortSignal | null, timeoutMs?: number }} options
 * @returns {Promise<{ number: number, repo: string, bodySha256: string } | null>}
 */
export async function readTaskIssue({
  refs,
  stored = null,
  cwd,
  gh = runGh,
  signal = null,
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
}) {
  const options = { cwd, gh, signal, timeoutMs };
  if (stored) {
    const read = await readOne({ number: stored.number, repo: stored.repo }, options);
    return read && !read.pullRequest ? read : null;
  }
  for (const ref of refs.slice(0, 3)) {
    const read = await readOne(ref, options);
    if (read === null) return null;
    if (read.pullRequest) continue;
    return read;
  }
  return null;
}

const isBaseline = (value) =>
  value !== null &&
  typeof value === "object" &&
  Number.isSafeInteger(value.number) &&
  typeof value.repo === "string" &&
  typeof value.bodySha256 === "string";

/**
 * Tracks the task issue body across the compare points of one run. A read compares with the
 * stored hash, or with the pending baseline of this turn when none is stored yet. `field()` is
 * `{ number, repo }` when a read differed, and null otherwise. `commit()` moves the newest
 * successful read into the stored hash, and the caller runs it only when it delivers the report.
 * A failed read changes nothing.
 * @param {{ baseline?: object | null }} options
 */
export function createTaskIssueTracker({ baseline = null } = {}) {
  let stored = isBaseline(baseline) ? baseline : null;
  let pending = null;
  let changed = false;
  const effective = () => pending ?? stored;
  return {
    get stored() {
      return stored;
    },
    get pending() {
      return pending;
    },
    async read(read) {
      const current = await read(effective());
      if (!current) return false;
      const base = effective();
      if (base !== null && current.bodySha256 !== base.bodySha256) changed = true;
      pending = current;
      return changed;
    },
    field() {
      const base = effective();
      if (!changed || base === null) return null;
      return { number: base.number, repo: base.repo };
    },
    commit() {
      if (pending !== null) stored = pending;
      pending = null;
      changed = false;
    },
  };
}

/** The line that the child prompt carries on the turn after a change read before it. */
export const TASK_ISSUE_CHANGED_CHILD_LINE =
  "The task issue body changed since the last read. Read the live issue again before you act.";
