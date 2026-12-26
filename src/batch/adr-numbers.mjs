// The ADR number reservation of one batch launch (adr/0217-reserve-the-adr-number-of-each-batch-loop.md,
// adr/0220-count-the-adr-numbers-of-fork-pull-request-heads.md,
// adr/0294-let-a-batch-skip-an-adr-number-that-an-open-issue-reserves.md). It fetches origin, reads the base
// tree, every remote-tracking branch of origin, and every open pull request head from a fork, and
// assigns the next number to each item that can create an ADR. The batch stores each number, so a
// resume keeps it.
import { randomUUID } from "node:crypto";
import { ghApi, pagedRead } from "../lib/checks/gh-api.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { repoIdentity } from "../lib/worker-pr.mjs";
import { usage } from "./args.mjs";
import { git, isFailedRead } from "./git.mjs";
import { apiRunner } from "./overlap.mjs";

const ADR_FILE = /^adr\/(\d{4})-[^/]+\.md$/;
const ORIGIN_BRANCHES = "+refs/heads/*:refs/remotes/origin/*";
const PER_PAGE = 100;
const LIST_ATTEMPTS = 3;

function readFailure(label, result) {
  let code = `exit ${result.exitCode}`;
  if (result.timedOut === true) code = "timed out";
  else if (result.exitCode === null || result.exitCode === undefined) code = "no exit code";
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

// A canceled or aborted read is not a refusal, so it keeps its cancel class and exits 130.
function isCancelError(err) {
  return err?.name === "AbortError" || err?.isCanceled === true;
}

function canceledResult(result) {
  return Object.assign(new Error("the call was canceled"), {
    name: "AbortError",
    isCanceled: true,
    cause: result,
  });
}

function rethrowCancel(err) {
  if (isCancelError(err)) throw err;
}

// A cancel that arrives between reads starts no new read.
function canceledSignal(signal) {
  return Object.assign(new Error("the call was canceled"), {
    name: "AbortError",
    isCanceled: true,
    cause: signal?.reason,
  });
}

// A cancel that arrives between reads starts no new read.
function throwIfAborted(signal) {
  if (signal?.aborted) throw canceledSignal(signal);
}

// The `on` and `name` of the origin remote, resolved through the shared repository-identity
// resolver. The URL is the one `git remote get-url origin` resolves, with `url.<base>.insteadOf`
// rewrites applied; it is the first URL, the one `git fetch origin` reads. A local path, a missing
// remote, or any other value that names no GitHub slug is a failed read; the URL itself never
// reaches the message.
async function originLocation(repo, gitRun, signal) {
  throwIfAborted(signal);
  const remote = await gitRun(["remote", "get-url", "origin"], repo, { signal });
  if (remote?.isCanceled === true) throw canceledResult(remote);
  const url = typeof remote?.stdout === "string" ? remote.stdout.trim() : "";
  if (remote.timedOut === true) throw usage("The ADR repository location read timed out");
  if (isFailedRead(remote) || url === "") {
    throw ghReadFailure("repository location");
  }
  let identity;
  try {
    identity = await repoIdentity(url, { cwd: repo });
  } catch (err) {
    rethrowCancel(err);
    throw ghReadFailure("repository location");
  }
  if (typeof identity !== "string") throw ghReadFailure("repository location");
  const [host, owner, name, ...rest] = identity.split("/");
  if (rest.length > 0 || !host || !owner || !name) {
    throw ghReadFailure("repository location");
  }
  return { host, slug: `${owner}/${name}` };
}

// Reads the raw tree names so Git's quoted display form never hides a non-ASCII file name.
async function adrFiles(ref, repo, gitRun, label = `tree read of ${ref}`, signal = null) {
  throwIfAborted(signal);
  const result = await gitRun(["ls-tree", "-r", "-z", "--name-only", ref, "--", "adr"], repo, {
    signal,
  });
  if (result?.isCanceled === true) throw canceledResult(result);
  if (isFailedRead(result)) throw readFailure(label, result);
  return result.stdout.split("\0").filter((line) => ADR_FILE.test(line));
}

// The number, base repository, head repository, and head SHA of one open pull request entry, or
// null for an entry without a readable value. A null head repository, such as a deleted fork,
// counts as a fork.
function pullEntryOf(entry) {
  if (!isJsonObject(entry) || !Number.isSafeInteger(entry.number) || entry.number <= 0) return null;
  if (!isJsonObject(entry.base) || !isJsonObject(entry.base.repo)) return null;
  if (typeof entry.base.repo.full_name !== "string" || entry.base.repo.full_name === "")
    return null;
  if (!isJsonObject(entry.head) || typeof entry.head.sha !== "string" || entry.head.sha === "") {
    return null;
  }
  const headRepo = entry.head.repo;
  if (headRepo !== null && !isJsonObject(headRepo)) return null;
  if (headRepo !== null && (typeof headRepo.full_name !== "string" || headRepo.full_name === "")) {
    return null;
  }
  return {
    number: entry.number,
    sha: entry.head.sha,
    baseRepo: entry.base.repo.full_name,
    headRepo: headRepo === null ? null : headRepo.full_name,
    fork: headRepo === null || headRepo.full_name !== entry.base.repo.full_name,
  };
}

/** The stable identity of a list: each entry's number, base, head repository, and head SHA. */
function listSignature(entries) {
  return entries
    .map((entry) => `${entry.number}\0${entry.baseRepo}\0${entry.headRepo ?? ""}\0${entry.sha}`)
    .sort()
    .join("\n");
}

// One complete open pull request list. The pager reads until a short page; a following page that
// holds an entry proves that short page was not the last, so the list is incomplete. Every page
// before the last must hold exactly `per_page` entries.
async function readPullListOnce(gh, repo, location, signal) {
  throwIfAborted(signal);
  let pages;
  try {
    pages = await ghApi(
      pagedRead(apiRunner(gh, location.host), null, location.host),
      [`repos/${location.slug}/pulls`],
      repo,
    );
  } catch (err) {
    rethrowCancel(err);
    throw ghReadFailure("open pull request list");
  }
  if (!Array.isArray(pages) || !pages.every(Array.isArray) || pages.length === 0) {
    throw ghReadFailure("open pull request list");
  }
  for (let index = 0; index < pages.length - 1; index += 1) {
    if (pages[index].length !== PER_PAGE) throw ghReadFailure("open pull request list");
  }
  throwIfAborted(signal);
  let probe;
  try {
    probe = await ghApi(
      apiRunner(gh, location.host),
      [`repos/${location.slug}/pulls?state=open&per_page=${PER_PAGE}&page=${pages.length + 1}`],
      repo,
    );
  } catch (err) {
    rethrowCancel(err);
    throw ghReadFailure("open pull request list");
  }
  if (!Array.isArray(probe)) throw ghReadFailure("open pull request list");
  if (probe.length > 0) throw ghReadFailure("open pull request list");
  return pages.flat().map((entry) => {
    const read = pullEntryOf(entry);
    if (read === null) throw ghReadFailure("open pull request list");
    return read;
  });
}

// The numbers of the open pull requests whose head is not the base repository. Two complete reads
// must name the same set of numbers with the same head repository and head SHA, so a pull request
// that closes between pages cannot hide a still-open fork. A bounded retry covers that shift.
async function forkPullRequests(gh, repo, gitRun, signal) {
  const location = await originLocation(repo, gitRun, signal);
  let entries = null;
  for (let attempt = 0; attempt < LIST_ATTEMPTS; attempt += 1) {
    const first = await readPullListOnce(gh, repo, location, signal);
    const second = await readPullListOnce(gh, repo, location, signal);
    if (listSignature(first) === listSignature(second)) {
      entries = second;
      break;
    }
  }
  if (entries === null) throw ghReadFailure("open pull request list");
  return [...new Set(entries.filter((entry) => entry.fork).map((entry) => entry.number))].sort(
    (left, right) => left - right,
  );
}

// The ADR files of the fork pull request heads. Each head is fetched into a temporary ref whose
// name is unique to this reservation call, and the ref is removed on every exit path. A failed
// removal refuses the start and names the leftover ref, so the owner can remove it.
async function forkAdrFiles(gh, repo, gitRun, signal) {
  const numbers = await forkPullRequests(gh, repo, gitRun, signal);
  const nonce = `${process.pid}-${randomUUID()}`;
  const files = [];
  for (const pr of numbers) {
    const ref = `refs/batch-adr-fork/${nonce}/${pr}`;
    let failure = null;
    let removed;
    let removalError = null;
    try {
      throwIfAborted(signal);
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
        { signal },
      );
      if (fetched?.isCanceled === true) throw canceledResult(fetched);
      if (isFailedRead(fetched)) {
        throw readFailure(`fork head fetch of pull request ${pr}`, fetched);
      }
      files.push(
        ...(await adrFiles(ref, repo, gitRun, `fork tree read of pull request ${pr}`, signal)),
      );
    } catch (err) {
      failure = err;
    } finally {
      // The cleanup runs after a cancel too, and it never takes the cancel signal.
      try {
        removed = await gitRun(["update-ref", "-d", ref], repo);
      } catch (err) {
        removalError = err;
      }
    }
    const canceled = signal?.aborted === true || (failure !== null && isCancelError(failure));
    if (canceled) {
      if (removalError !== null || removed?.isCanceled === true || removed?.exitCode !== 0) {
        logWarn(
          `The ADR temporary ref ${ref} was left behind after a canceled read: ${
            removed?.exitCode === null || removed?.exitCode === undefined
              ? "no exit code"
              : `exit ${removed.exitCode}`
          }`,
        );
      }
      throw failure !== null && isCancelError(failure) ? failure : canceledSignal(signal);
    }
    if (removalError !== null) throw removalError;
    if (removed?.isCanceled === true) throw canceledResult(removed);
    if (removed?.exitCode !== 0) {
      throw usage(
        `The ADR temporary ref ${ref} could not be removed: ${
          removed?.exitCode === null || removed?.exitCode === undefined
            ? "no exit code"
            : `exit ${removed.exitCode}`
        }`,
      );
    }
    if (failure !== null) throw failure;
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
 * canceled list or fork-head read keeps its cancel class, so a SIGINT still exits 130. The
 * optional `signal` stops a new fork read, and it reaches every Git child. The optional
 * `skipAdr` list holds numbers to leave unused: each assigned number advances past every listed
 * number, consecutive ones included, without raising the highest; a number at or below the highest
 * has no effect. A failed fetch, ref
 * list, tree read, repository location, or list read, a timed-out Git read or fetch, also with
 * exit 0, or a nonzero or absent exit code of a temporary-ref removal throws a usage error that
 * names the failed read or the leftover ref, before any state write, and holds no raw stderr or
 * absolute path. Such a removal failure after a cancel logs one warning that names the leftover
 * ref and keeps the cancel. A `gh` runner is required for the fork read; a direct caller that
 * passes none keeps the remote-branch reading only.
 * @returns {Promise<Map<number|string, number>>}
 */
export async function reserveAdrNumbers({
  repo,
  base,
  items,
  gitRun = git,
  gh = null,
  signal = null,
  skipAdr = [],
}) {
  const reservable = items.filter(canReserve);
  if (reservable.length === 0) return new Map();
  throwIfAborted(signal);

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
    { signal },
  );
  if (fetched?.isCanceled === true) throw canceledResult(fetched);
  if (isFailedRead(fetched)) throw readFailure("reservation fetch of origin", fetched);
  const baseRef = `refs/remotes/origin/${base}`;

  const baseFiles = await adrFiles(baseRef, repo, gitRun, undefined, signal);
  if (baseFiles.length === 0) return new Map();

  let highest = 0;
  throwIfAborted(signal);
  const listed = await gitRun(
    ["for-each-ref", "--format=%(refname)", "refs/remotes/origin"],
    repo,
    {
      signal,
    },
  );
  if (listed?.isCanceled === true) throw canceledResult(listed);
  if (isFailedRead(listed)) throw readFailure("ref list of origin", listed);
  const refs = [
    baseRef,
    ...listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  ];

  for (const ref of new Set(refs)) {
    const files =
      ref === baseRef ? baseFiles : await adrFiles(ref, repo, gitRun, undefined, signal);
    for (const file of files) highest = Math.max(highest, Number(ADR_FILE.exec(file)[1]));
  }

  if (gh !== null) {
    for (const file of await forkAdrFiles(gh, repo, gitRun, signal)) {
      highest = Math.max(highest, Number(ADR_FILE.exec(file)[1]));
    }
  }

  const skipped = new Set(skipAdr);
  const numbers = new Map();
  let next = highest;
  for (const item of reservable) {
    do {
      next += 1;
    } while (skipped.has(next));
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
