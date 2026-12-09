// The ADR number reservation of one batch launch (adr/0217-reserve-the-adr-number-of-each-batch-loop.md,
// adr/0220-count-the-adr-numbers-of-fork-pull-request-heads.md). It fetches origin, reads the base
// tree, every remote-tracking branch of origin, and every open pull request head from a fork, and
// assigns the next number to each item that can create an ADR. The batch stores each number, so a
// resume keeps it.
import { ghApi, pagedRead } from "../lib/checks/gh-api.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { usage } from "./args.mjs";
import { git } from "./git.mjs";
import { apiRunner, repoLocationOf } from "./overlap.mjs";

const ADR_FILE = /^adr\/(\d{4})-[^/]+\.md$/;
const ORIGIN_BRANCHES = "+refs/heads/*:refs/remotes/origin/*";

function readFailure(label, result) {
  const code =
    result.exitCode === null || result.exitCode === undefined
      ? "no exit code"
      : `exit ${result.exitCode}`;
  return usage(`The ADR ${label} failed: ${code}`);
}

/** Whether one item can receive a reservation. A pull request and a review-only item cannot. */
function canReserve(item) {
  return item.kind !== "pr" && item.mode !== "review-only";
}

// A failed GitHub read is a usage refusal that names the read, never raw stderr or a path.
function ghReadFailure(label) {
  return usage(`The ADR ${label} read failed`);
}

// Reads the raw tree names so Git's quoted display form never hides a non-ASCII file name.
async function adrFiles(ref, repo, gitRun, label = `tree read of ${ref}`) {
  const result = await gitRun(["ls-tree", "-r", "-z", "--name-only", ref, "--", "adr"], repo);
  if (result.exitCode !== 0) throw readFailure(label, result);
  return result.stdout.split("\0").filter((line) => ADR_FILE.test(line));
}

// The number of one open pull request entry and whether its head is a fork, or null for an entry
// that names no readable number or repository identity. A null head repository, such as a deleted
// fork, counts as a fork.
function pullEntryOf(entry) {
  if (!isJsonObject(entry) || !Number.isSafeInteger(entry.number) || entry.number <= 0) return null;
  if (!isJsonObject(entry.base) || !isJsonObject(entry.base.repo)) return null;
  if (typeof entry.base.repo.full_name !== "string" || entry.base.repo.full_name === "")
    return null;
  if (!isJsonObject(entry.head)) return null;
  if (entry.head.repo === null) return { number: entry.number, fork: true };
  if (!isJsonObject(entry.head.repo)) return null;
  if (typeof entry.head.repo.full_name !== "string" || entry.head.repo.full_name === "") {
    return null;
  }
  return {
    number: entry.number,
    fork: entry.head.repo.full_name !== entry.base.repo.full_name,
  };
}

// The numbers of the open pull requests whose head is not the base repository, read from the
// complete paginated list on the batch repository host. A list the pager cannot prove complete, a
// failed read, an unreadable repository location, or an entry without a readable identity throws a
// usage error that names the read.
async function forkPullRequests(gh, repo) {
  let location;
  try {
    location = await repoLocationOf(gh, repo);
  } catch {
    throw ghReadFailure("repository location");
  }
  if (location === null) throw ghReadFailure("repository location");
  let pages;
  try {
    pages = await ghApi(
      pagedRead(apiRunner(gh, location.host), null, location.host),
      [`repos/${location.slug}/pulls`],
      repo,
    );
  } catch {
    throw ghReadFailure("open pull request list");
  }
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw ghReadFailure("open pull request list");
  }
  const numbers = [];
  for (const entry of pages.flat()) {
    const read = pullEntryOf(entry);
    if (read === null) throw ghReadFailure("open pull request list");
    if (read.fork) numbers.push(read.number);
  }
  return [...new Set(numbers)].sort((left, right) => left - right);
}

// The ADR files of one fork pull request head, fetched into a temporary ref and removed on every
// exit path, a failed fetch included. No origin branch holds that head.
async function forkAdrFiles(gh, repo, gitRun) {
  const numbers = await forkPullRequests(gh, repo);
  const files = [];
  for (const pr of numbers) {
    const ref = `refs/batch-adr-fork/${pr}`;
    try {
      const fetched = await gitRun(
        [
          "fetch",
          "--no-tags",
          "--refmap=",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          "origin",
          `refs/pull/${pr}/head:${ref}`,
        ],
        repo,
      );
      if (fetched.exitCode !== 0) {
        throw readFailure(`fork head fetch of pull request ${pr}`, fetched);
      }
      files.push(...(await adrFiles(ref, repo, gitRun, `fork tree read of pull request ${pr}`)));
    } finally {
      await gitRun(["update-ref", "-d", ref], repo);
    }
  }
  return files;
}

/**
 * The next ADR number of each item that can create one, keyed by item identity. A batch with no
 * such item reserves nothing and reads nothing. Otherwise it fetches every origin branch into the
 * remote-tracking refs, then reads the base tree, every remote-tracking branch of `origin`, and
 * every open pull request head from a fork. A base branch with no `adr/NNNN-*.md` file reserves
 * nothing and makes no GitHub read. Each issue or task item in a work mode takes the next number in
 * launch order; a pull request item and a review-only item take none. The fetch disables configured
 * refspec mappings, submodule recursion, and the FETCH_HEAD write, so it writes only
 * remote-tracking refs. A fork head is fetched into a temporary ref that is removed on every exit
 * path. A same-repository pull request is read through its origin branch and gets no extra read. A
 * failed fetch, ref list, tree read, repository location, or open pull request list read throws a
 * usage error that names the read, before any state write, and holds no raw stderr or absolute
 * path. A `gh` runner is required for the fork read; a direct caller that passes none keeps the
 * remote-branch reading only.
 * @returns {Promise<Map<number|string, number>>}
 */
export async function reserveAdrNumbers({ repo, base, items, gitRun = git, gh = null }) {
  const reservable = items.filter(canReserve);
  if (reservable.length === 0) return new Map();

  const fetched = await gitRun(
    [
      "fetch",
      "--no-tags",
      "--refmap=",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "origin",
      ORIGIN_BRANCHES,
    ],
    repo,
  );
  if (fetched.exitCode !== 0) throw readFailure("reservation fetch of origin", fetched);
  const baseRef = `refs/remotes/origin/${base}`;

  const baseFiles = await adrFiles(baseRef, repo, gitRun);
  if (baseFiles.length === 0) return new Map();

  let highest = 0;
  const listed = await gitRun(["for-each-ref", "--format=%(refname)", "refs/remotes/origin"], repo);
  if (listed.exitCode !== 0) throw readFailure("ref list of origin", listed);
  const refs = [
    baseRef,
    ...listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  ];

  for (const ref of new Set(refs)) {
    const files = ref === baseRef ? baseFiles : await adrFiles(ref, repo, gitRun);
    for (const file of files) highest = Math.max(highest, Number(ADR_FILE.exec(file)[1]));
  }

  if (gh !== null) {
    for (const file of await forkAdrFiles(gh, repo, gitRun)) {
      highest = Math.max(highest, Number(ADR_FILE.exec(file)[1]));
    }
  }

  const numbers = new Map();
  let next = highest;
  for (const item of reservable) {
    next += 1;
    numbers.set(item.key, next);
  }
  return numbers;
}

/** The one rule line that states a reserved ADR number to a loop. */
export function adrReservationRule(adrNumber) {
  const label = String(adrNumber).padStart(4, "0");
  return `Reserved ADR number: ${label}. Use only this number for a new ADR, and add no ADR if the change does not need one. A new row in \`adr/README.md\` can conflict with a sibling loop at merge; name that under open.`;
}

/** Appends the reservation rule to a rendered task when the loop holds a number. */
export function appendAdrRule(text, adrNumber) {
  return Number.isInteger(adrNumber) ? `${text}\n\n${adrReservationRule(adrNumber)}` : text;
}
