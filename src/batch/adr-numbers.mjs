// The ADR number reservation of one batch launch (adr/0217-reserve-the-adr-number-of-each-batch-loop.md).
// It reads the base tree and every remote-tracking branch of origin, and assigns the next number
// to each item that can create an ADR. The batch stores each number, so a resume keeps it.
import { usage } from "./args.mjs";
import { git } from "./git.mjs";

const ADR_FILE = /^adr\/(\d{4})-[^/]+\.md$/;

function readFailure(label, result) {
  const detail = result.stderr || `exit ${result.exitCode}`;
  return usage(`The ADR ${label} failed: ${detail}`);
}

async function adrFiles(ref, repo, gitRun) {
  const result = await gitRun(["ls-tree", "-r", "--name-only", ref, "--", "adr"], repo);
  if (result.exitCode !== 0) throw readFailure(`tree read of ${ref}`, result);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => ADR_FILE.test(line));
}

/**
 * The next ADR number of each item that can create one, keyed by item identity. A base branch with
 * no `adr/NNNN-*.md` file reserves nothing. Otherwise the highest number on the base and on every
 * remote-tracking branch of `origin` seeds the count, and each issue or task item in a work mode
 * takes the next number in launch order. A pull request item and a review-only item take none.
 * A failed ref or tree read throws a usage error that names the read, before any state write.
 * @returns {Promise<Map<number|string, number>>}
 */
export async function reserveAdrNumbers({ repo, base, items, gitRun = git }) {
  const baseRef = `refs/remotes/origin/${base}`;
  const baseFiles = await adrFiles(baseRef, repo, gitRun);
  if (baseFiles.length === 0) return new Map();

  const listed = await gitRun(["for-each-ref", "--format=%(refname)", "refs/remotes/origin"], repo);
  if (listed.exitCode !== 0) throw readFailure("ref read of origin", listed);
  const refs = [
    baseRef,
    ...listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  ];
  let highest = 0;
  for (const ref of new Set(refs)) {
    const files = ref === baseRef ? baseFiles : await adrFiles(ref, repo, gitRun);
    for (const file of files) highest = Math.max(highest, Number(ADR_FILE.exec(file)[1]));
  }

  const numbers = new Map();
  let next = highest;
  for (const item of items) {
    if (item.kind === "pr" || item.mode === "review-only") continue;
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
