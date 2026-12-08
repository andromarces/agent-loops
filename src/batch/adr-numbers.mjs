// The ADR number reservation of one batch launch (adr/0217-reserve-the-adr-number-of-each-batch-loop.md).
// It fetches origin, reads the base tree and every remote-tracking branch of origin, and assigns the
// next number to each item that can create an ADR. The batch stores each number, so a resume keeps it.
import { usage } from "./args.mjs";
import { git } from "./git.mjs";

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

// Reads the raw tree names so Git's quoted display form never hides a non-ASCII file name.
async function adrFiles(ref, repo, gitRun) {
  const result = await gitRun(["ls-tree", "-r", "-z", "--name-only", ref, "--", "adr"], repo);
  if (result.exitCode !== 0) throw readFailure(`tree read of ${ref}`, result);
  return result.stdout.split("\0").filter((line) => ADR_FILE.test(line));
}

/**
 * The next ADR number of each item that can create one, keyed by item identity. A batch with no
 * such item reserves nothing and reads nothing. Otherwise it fetches every origin branch, then
 * reads the base tree and every remote-tracking branch of `origin`. A base branch with no
 * `adr/NNNN-*.md` file reserves nothing. Each issue or task item in a work mode takes the next
 * number in launch order; a pull request item and a review-only item take none. A repository with
 * no origin remote skips the fetch and reads its local base branch only. A failed fetch, ref list,
 * or tree read throws a usage error that names the read, before any state write, and holds no raw
 * stderr or absolute path.
 * @returns {Promise<Map<number|string, number>>}
 */
export async function reserveAdrNumbers({ repo, base, items, gitRun = git }) {
  const reservable = items.filter(canReserve);
  if (reservable.length === 0) return new Map();

  const origin = await gitRun(["remote", "get-url", "origin"], repo);
  const hasOrigin = origin.exitCode === 0;
  let baseRef;
  if (hasOrigin) {
    const fetched = await gitRun(["fetch", "--no-tags", "origin", ORIGIN_BRANCHES], repo);
    if (fetched.exitCode !== 0) throw readFailure("reservation fetch of origin", fetched);
    baseRef = `refs/remotes/origin/${base}`;
  } else {
    baseRef = `refs/heads/${base}`;
  }

  const baseFiles = await adrFiles(baseRef, repo, gitRun);
  if (baseFiles.length === 0) return new Map();

  const refs = [baseRef];
  if (hasOrigin) {
    const listed = await gitRun(
      ["for-each-ref", "--format=%(refname)", "refs/remotes/origin"],
      repo,
    );
    if (listed.exitCode !== 0) throw readFailure("ref list of origin", listed);
    refs.push(
      ...listed.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    );
  }

  let highest = 0;
  for (const ref of new Set(refs)) {
    const files = ref === baseRef ? baseFiles : await adrFiles(ref, repo, gitRun);
    for (const file of files) highest = Math.max(highest, Number(ADR_FILE.exec(file)[1]));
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
