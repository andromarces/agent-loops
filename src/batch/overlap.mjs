// The changed-file overlap of a finished batch (adr/0176-report-batch-pull-requests-that-change-the-same-files.md,
// adr/0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md,
// adr/0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md), and the base
// advance that `batch status` reads live (adr/0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md).
// It only reports the groups. The opt-in trial merge merges and tests them separately.
import { ghApi, pagedRead } from "../lib/checks/gh-api.mjs";
import { isFullSha } from "../lib/git-sha.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { mapInBatches } from "../lib/map-in-batches.mjs";
import { repoIdentity } from "../lib/worker-pr.mjs";
import { readGhJson } from "./gh-read.mjs";

const READ_BATCH_SIZE = 4;
// The REST files list stops at 3000 files, so a list at the cap proves nothing.
const PR_FILES_CAP = 3000;
// The compare endpoint returns at most 300 changed files and pages only the commits, so a list at
// this cap cannot prove that no file is missing.
const COMPARE_FILES_CAP = 300;
const SLUG_PATTERN = /^[^/\s]+\/[^/\s]+$/;

/**
 * The `slug` and `host` of the repository, or null for a reply that names no readable value. The
 * host comes from the repository URL through the shared repository-identity resolver, so the REST
 * read of a pull request goes to the same host as the batch's other GitHub reads, not the gh
 * default host.
 */
export async function repoLocationOf(gh, repo) {
  const view = await readGhJson(gh, ["repo", "view", "--json", "nameWithOwner,url"], repo);
  if (!isJsonObject(view) || typeof view.url !== "string") return null;
  const slug = view.nameWithOwner;
  if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) return null;
  const identity = await repoIdentity(view.url, { cwd: repo });
  const host = typeof identity === "string" ? identity.split("/")[0] : null;
  return host === null || host === "" ? null : { slug, host };
}

/** A `gh` runner that appends the repository host to every `api` call and leaves others alone. */
export function apiRunner(gh, host) {
  return (args, cwd, options) =>
    args[0] === "api" ? gh([...args, "--hostname", host], cwd, options) : gh(args, cwd, options);
}

/**
 * Every changed path of one pull request, read from the paginated REST file list and checked
 * against the changed-file count. The head and the base are read before and after the list, so a
 * push or a base change between pages cannot pass as one list. Throws a message that names the
 * missing proof: a failed read, a head or base that moved, a list shorter or longer than the count,
 * a list at the API cap, a repeated path, or an entry of another shape.
 */
export async function completePathsOf(gh, repo, { slug, host }, pr) {
  const view = await readGhJson(
    gh,
    ["pr", "view", String(pr), "--json", "changedFiles,headRefOid,baseRefOid"],
    repo,
  );
  if (
    !isJsonObject(view) ||
    !Number.isInteger(view.changedFiles) ||
    view.changedFiles < 0 ||
    typeof view.headRefOid !== "string" ||
    typeof view.baseRefOid !== "string"
  ) {
    throw new Error("the changed-file count, the head, or the base is unreadable");
  }
  const pages = await ghApi(
    pagedRead(apiRunner(gh, host), null, host),
    [`repos/${slug}/pulls/${pr}/files`],
    repo,
  );
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new Error("the read named no page list");
  }
  const after = await readGhJson(
    gh,
    ["pr", "view", String(pr), "--json", "headRefOid,baseRefOid"],
    repo,
  );
  if (
    !isJsonObject(after) ||
    after.headRefOid !== view.headRefOid ||
    after.baseRefOid !== view.baseRefOid
  ) {
    throw new Error("the pull request head or base changed during the read");
  }
  const entries = pages.flat();
  if (entries.length >= PR_FILES_CAP) {
    throw new Error(`the list reaches the ${PR_FILES_CAP}-file API cap`);
  }
  if (entries.length !== view.changedFiles) {
    throw new Error(
      `the list holds ${entries.length} file(s) for ${view.changedFiles} changed file(s)`,
    );
  }
  const paths = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!isJsonObject(entry) || typeof entry.filename !== "string") {
      throw new Error("the list holds an entry that names no path");
    }
    if (seen.has(entry.filename)) throw new Error(`the list repeats ${entry.filename}`);
    seen.add(entry.filename);
    paths.push(entry.filename);
    if (typeof entry.previous_filename === "string") paths.push(entry.previous_filename);
  }
  return paths;
}

/**
 * The state, base branch, and head of one pull request, read from the REST pulls endpoint on the
 * batch repository host. `gh pr view` honors `GH_REPO`, so it can read the same number in another
 * repository; the REST read stays on the batch host.
 */
async function openPullRequestOf(gh, repo, { slug, host }, pr) {
  const pull = await ghApi(apiRunner(gh, host), [`repos/${slug}/pulls/${pr}`], repo);
  if (!isJsonObject(pull) || typeof pull.state !== "string") {
    throw new Error("the pull request state, base, or head is unreadable");
  }
  if (pull.state !== "open") return null;
  if (
    !isJsonObject(pull.base) ||
    typeof pull.base.ref !== "string" ||
    pull.base.ref === "" ||
    !isJsonObject(pull.head) ||
    !isFullSha(pull.head.sha)
  ) {
    throw new Error("the pull request state, base, or head is unreadable");
  }
  return { state: pull.state, baseRefName: pull.base.ref, headRefOid: pull.head.sha };
}

/** The commit SHA of the head of `base`, or a throw for a read that names none. */
async function baseHeadOf(gh, repo, { slug, host }, base) {
  const reply = await ghApi(
    apiRunner(gh, host),
    [`repos/${slug}/commits/${encodeURIComponent(base)}`],
    repo,
  );
  if (!isJsonObject(reply) || !isFullSha(reply.sha)) {
    throw new Error("the base branch head read named no commit");
  }
  return reply.sha;
}

/**
 * One compare reply of `from...to`. The first page carries every changed file, and `per_page` bounds
 * only the commit list, so one request holds the whole file list that the endpoint returns.
 */
async function compareOf(gh, repo, { slug, host }, from, to) {
  const endpoint = `repos/${slug}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}?per_page=1`;
  const reply = await ghApi(apiRunner(gh, host), [endpoint], repo);
  if (!isJsonObject(reply)) throw new Error("the compare read named no object");
  return reply;
}

/**
 * The range of a compare reply's URL, or a throw when the reply names no readable range. The marker
 * includes the batch slug, so a repository named `compare` cannot be mistaken for the endpoint.
 */
function compareRangeOf(reply, slug) {
  if (typeof reply.url !== "string") throw new Error("the compare reply names no range");
  let path;
  try {
    path = new URL(reply.url).pathname;
  } catch {
    throw new Error("the compare reply names no range");
  }
  const marker = `/repos/${slug}/compare/`;
  const at = path.indexOf(marker);
  const parts = at === -1 ? [] : path.slice(at + marker.length).split("...");
  if (parts.length !== 2) throw new Error("the compare reply names no range");
  try {
    return parts.map((part) => decodeURIComponent(part));
  } catch {
    throw new Error("the compare reply names no range");
  }
}

/**
 * The merge base SHA of a compare reply, or a throw when the reply is not for `from...to` or names
 * none. `expected` is the merge base that the first read named, for a file-list compare that must
 * belong to the same advance.
 */
function mergeBaseOf(reply, { slug, from, to, expected = null }) {
  const [replyFrom, replyTo] = compareRangeOf(reply, slug);
  if (replyFrom !== from || replyTo !== to) {
    throw new Error("the compare reply names another range");
  }
  if (!isJsonObject(reply.base_commit) || reply.base_commit.sha !== from) {
    throw new Error("the compare reply names another range");
  }
  const base = reply.merge_base_commit;
  if (!isJsonObject(base) || !isFullSha(base.sha)) {
    throw new Error("the compare reply names no merge base");
  }
  if (expected !== null && base.sha !== expected) {
    throw new Error("the compare reply names another merge base");
  }
  return base.sha;
}
/** The changed paths of a compare reply, or a throw when the list cannot be proved complete. */
function comparePathsOf(reply) {
  const files = reply.files;
  if (!Array.isArray(files)) throw new Error("the compare reply names no file list");
  if (files.length >= COMPARE_FILES_CAP) {
    throw new Error(`the list reaches the ${COMPARE_FILES_CAP}-file API cap`);
  }
  const paths = [];
  const seen = new Set();
  for (const entry of files) {
    if (!isJsonObject(entry) || typeof entry.filename !== "string" || entry.filename === "") {
      throw new Error("the list holds an entry that names no path");
    }
    if (seen.has(entry.filename)) throw new Error(`the list repeats ${entry.filename}`);
    seen.add(entry.filename);
    paths.push(entry.filename);
    if (typeof entry.previous_filename === "string" && entry.previous_filename !== "") {
      paths.push(entry.previous_filename);
    }
  }
  return paths;
}

/** Throws when the pull request head, its base branch, or the base head moved during the reads. */
async function proveUnchanged(gh, repo, location, pr, before, baseHead) {
  const after = await openPullRequestOf(gh, repo, location, pr);
  const afterBase = await baseHeadOf(gh, repo, location, before.baseRefName);
  if (
    after === null ||
    after.state !== before.state ||
    after.baseRefName !== before.baseRefName ||
    after.headRefOid !== before.headRefOid ||
    afterBase !== baseHead
  ) {
    throw new Error("the pull request head or base changed during the read");
  }
}

/**
 * The base advance of one open pull request, or null when its base did not advance. Reads the pull
 * request state, base, and head, the base branch head, and the merge base through the compare
 * endpoint. An advanced base also reads the complete changed-file list of the advance and of the
 * pull request, and returns the paths that both change. A moved head or base, a failed read, a list
 * at the API cap, a repeated path, an entry without a path, and a reply without the merge base all
 * throw.
 * @param {{ gh: Function, repo: string, readLocation: () => Promise<{ slug: string, host: string }>, pr: number }} options
 * @returns {Promise<{ from: string, to: string, overlappingPaths: string[] } | null>}
 */
export async function baseAdvanceOf({ gh, repo, readLocation, pr }) {
  const location = await readLocation();
  const before = await openPullRequestOf(gh, repo, location, pr);
  if (before === null) return null;
  const baseHead = await baseHeadOf(gh, repo, location, before.baseRefName);
  const mergeBase = mergeBaseOf(await compareOf(gh, repo, location, baseHead, before.headRefOid), {
    slug: location.slug,
    from: baseHead,
    to: before.headRefOid,
  });
  if (mergeBase === baseHead) {
    await proveUnchanged(gh, repo, location, pr, before, baseHead);
    return null;
  }
  const pullPaths = await completePathsOf(gh, repo, location, pr);
  const advance = await compareOf(gh, repo, location, mergeBase, baseHead);
  mergeBaseOf(advance, { slug: location.slug, from: mergeBase, to: baseHead, expected: mergeBase });
  const basePaths = comparePathsOf(advance);
  await proveUnchanged(gh, repo, location, pr, before, baseHead);
  const baseSet = new Set(basePaths);
  const overlappingPaths = [...new Set(pullPaths.filter((path) => baseSet.has(path)))].sort();
  return { from: mergeBase, to: baseHead, overlappingPaths };
}

/**
 * The groups of two or more pull requests that change at least one common path, with every path
 * changed by at least two members. A chain of shared paths joins one group. Each group is
 * `{ pulls, paths }`, both sorted. The interactive overlap caller reuses it with an index in `pr`.
 */
export function groupEntries(entries) {
  const parent = new Map(entries.map(({ pr }) => [pr, pr]));
  const find = (pr) => {
    while (parent.get(pr) !== pr) pr = parent.get(pr);
    return pr;
  };
  for (let left = 0; left < entries.length; left += 1) {
    for (let right = left + 1; right < entries.length; right += 1) {
      const shares = entries[left].paths.some((path) => entries[right].set.has(path));
      if (shares) {
        const leftRoot = find(entries[left].pr);
        const rightRoot = find(entries[right].pr);
        if (leftRoot !== rightRoot) parent.set(leftRoot, rightRoot);
      }
    }
  }
  const members = new Map();
  for (const entry of entries) {
    const root = find(entry.pr);
    members.set(root, [...(members.get(root) ?? []), entry]);
  }
  const groups = [];
  for (const group of members.values()) {
    if (group.length < 2) continue;
    const counts = new Map();
    for (const entry of group) {
      for (const path of new Set(entry.paths)) counts.set(path, (counts.get(path) ?? 0) + 1);
    }
    const paths = [...counts]
      .filter(([, count]) => count > 1)
      .map(([path]) => path)
      .sort();
    groups.push({ pulls: group.map(({ pr }) => pr).sort((a, b) => a - b), paths });
  }
  return groups.sort((a, b) => a.pulls[0] - b.pulls[0]);
}

/**
 * Reads the changed-file list of every pull request that a loop recorded and returns the groups
 * that share at least one path, beside the pull requests whose state or list that read cannot
 * prove. A loop names its pull request as `pr`, else `prUndeclared`, the order that the merged
 * proof and `batch status` use. A succeeded loop is read without a state read, and one with
 * neither integer logs one warning through `warn` and is left out. A number that only a loop with
 * another status records is read through the pull request state first: a closed or merged pull
 * request stays out, an open one reads its file list, and a state read that fails names the number
 * in `incomplete` with one warning. A number that both a succeeded and another loop record is read
 * once, as the succeeded loop's pull request. A non-succeeded loop with no number is left out
 * without a warning. A failed or incomplete file-list read logs one warning through `warn` and
 * leaves out only that pull request.
 * @param {{ loops: Array<object>, gh: Function, repo: string, warn?: (message: string) => void }} options
 * @returns {Promise<{ groups: Array<{ pulls: number[], paths: string[] }>, incomplete: number[] }>}
 */
export async function overlapReportOf({ loops, gh, repo, warn = logWarn }) {
  const succeeded = new Set();
  const recorded = new Set();
  for (const loop of loops) {
    const pr = Number.isInteger(loop.pr) ? loop.pr : loop.prUndeclared;
    if (!Number.isInteger(pr)) {
      if (loop.status === "succeeded") {
        warn(
          `loop ${loop.issue ?? loop.key}: the succeeded loop names no pull request number, so the overlap read leaves it out`,
        );
      }
      continue;
    }
    recorded.add(pr);
    if (loop.status === "succeeded") succeeded.add(pr);
  }
  const unique = [...recorded].sort((a, b) => a - b);
  // One pull request cannot overlap, and no read is needed to report that.
  if (unique.length < 2) return { groups: [], incomplete: [] };
  let location;
  try {
    location = await repoLocationOf(gh, repo);
  } catch (err) {
    for (const pr of unique) {
      warn(`pull request ${pr}: the repository name read failed: ${err?.message ?? err}`);
    }
    return { groups: [], incomplete: unique };
  }
  if (location === null) {
    for (const pr of unique) {
      warn(`pull request ${pr}: the repository name read named no readable owner, name, and host`);
    }
    return { groups: [], incomplete: unique };
  }
  const reads = await mapInBatches(unique, READ_BATCH_SIZE, async (pr) => {
    if (!succeeded.has(pr)) {
      let pull;
      try {
        pull = await openPullRequestOf(gh, repo, location, pr);
      } catch (err) {
        warn(`pull request ${pr}: the state read is incomplete: ${err?.message ?? err}`);
        return { pr, paths: null };
      }
      if (pull === null) return { pr, paths: null, closed: true };
    }
    try {
      return { pr, paths: await completePathsOf(gh, repo, location, pr) };
    } catch (err) {
      warn(`pull request ${pr}: the file list read is incomplete: ${err?.message ?? err}`);
      return { pr, paths: null };
    }
  });
  const report = { groups: [], incomplete: [] };
  const entries = [];
  for (const { pr, paths, closed } of reads) {
    if (closed === true) continue;
    if (paths === null) report.incomplete.push(pr);
    else entries.push({ pr, paths, set: new Set(paths) });
  }
  report.groups = groupEntries(entries);
  return report;
}
