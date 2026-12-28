// The rules of the `role wait-checks` outcomes. The headless prompt starts the command with
// `--outcome-rules <gate|compare>:<waits>:<all|none>`, and the envelope carries the rules of its own
// outcome (issue #2720, ADR 0415).
import { isFailing } from "../lib/checks/check-replies.mjs";
import { CHILD_EXIT_CEILING_MS } from "../lib/checks/check-wait.mjs";

const SMALL_NUMBER_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];
const CEILING_SECONDS = Math.ceil(CHILD_EXIT_CEILING_MS / 1000);
/** The child-exit ceiling as the prompts word it: "five" for 5, digits past ten. */
export const CEILING_WORD = SMALL_NUMBER_WORDS[CEILING_SECONDS] ?? String(CEILING_SECONDS);

// Flaky required check: the parent cannot rerun a job, so one run_worker turn does every step.
export const FLAKY_CHECK_RULE = [
  "- A required check can fail on a known flaky test that the diff does not reach. You write nothing to GitHub. So you cannot rerun a job. You dispatch one run_worker turn for it.",
  "  - That turn waits, with a bound, until the run completes, then reads the failure and decides whether the diff reaches it. It records a known flaky recurrence in the flaky-test record of the target repository, for example its open issue for that test. It reruns only the failed jobs when a section of that record matches the failure.",
  "  - When the target repository has no record, it records nothing and names the recurrence in its report. If the diff reaches the failure, that turn reruns nothing and reports it. If the target repository has no flaky-test record or no section of it matches the failure, it reruns nothing and reports it. If the run is in progress at the bound, it reruns nothing and reports that. If this run bars the worker, rerun nothing and record the failure in open.",
].join("\n");

export const PENDING_EXIT_RULE = "Exit 8 is pending.";

// An exit before the outcome handler prints no rule, so the prompt that names the command says so.
export const NO_OUTCOME_RULE =
  'A wait result with no "outcomeRules" field is an unresolved read and never a pass. Record no check as passed from it, and do not wait again in this turn.';

const PR_FAILURES_RULE =
  'A "prFailures" field lists a failure that gh pr checks reported for the PR. That failure is not pinned to that commit. That field settles the wait. That field is never a state of "head". It is no pass.';

const FLAG = /^(gate|compare):([1-9]\d*):(all|none)$/;

/**
 * The parsed `--outcome-rules` value, or null for any other text. `mode` is `gate` or `compare`,
 * `waits` is the wait count of one turn, and `all` states that the prompt names an `--all` command.
 */
export function parseOutcomeRules(value) {
  const match = FLAG.exec(value);
  return match === null
    ? null
    : { mode: match[1], waits: Number(match[2]), all: match[3] === "all" };
}

// The rules a parent needs before it runs the `--all` wait.
const ALL_WAIT_RULES = [
  'A check that a third-party app registers late is absent until it starts. So an --all pass can come before it. When you know such a check by name, such as a deployment check, add --expect "<check name>" to the --all command. Add it once per name.',
  'The wait does not pass until each named check has a check run on the head. A name matches the name of a check run exactly: it is trimmed, case-sensitive, and satisfied by a check run from any app. A commit status of that name never matches. A name that never registers ends the wait at the bound with "timedOut": true and the name in "awaiting", which is never a pass.',
  "The --all wait holds a pass while a pull_request workflow of the base branch can run for the PR. It holds while a github-actions check suite on the head is not completed. It also holds while the head has no github-actions suite. A dependent job of that workflow then needs no --expect.",
  'The hold ends at the bound with "timedOut": true, never a pass. A PR head or base branch that moves during the reads holds the pass. A failing check still settles the wait. The suite read is pinned to the head SHA, like the check-run and status reads. Only a github-actions suite holds the pass, so a suite of another app never holds it. --expect stays needed for a check of a third-party app.',
  "The hold covers no workflow that runs only on push. That workflow never holds the pass, whatever its branches or paths filters say. --expect stays needed for its check.",
  "The hold also covers a workflow file that the PR changes, and a read that fails or cannot be parsed.",
];

// Above one wait, the shared limit comes before the --all command, so a spent turn starts no other
// wait. At one wait, the --all wait follows the required wait (ADR 0326). `spent` is the action
// when no wait remains.
function allFallback(command, { waits, bound }, spent) {
  if (waits === 1) return [...command, "Run the --all command once."];
  return [
    `The turn allows ${waits} waits and ${waits * bound} seconds in total. That limit covers every required wait and --all wait.`,
    "The next step applies only when a wait and its time remain.",
    ...command,
    'Repeat that --all command on a "timedOut": true result within that limit.',
    `When no wait or no time remains, ${spent}`,
  ];
}

// Only a run without --all proves that a listed failing check is required.
function failingRules({ mode, allRun }) {
  if (mode === "compare") return ["A failing check goes into notDone or blocks the finish."];
  if (allRun) return ["A listed failing check is settled, so act on the failure."];
  return [
    "A failing required check is settled, so act on the failure.",
    FLAKY_CHECK_RULE,
    "After that turn, run the wait command again for the same head before you dispatch the reviewer. Never use it to wait for the rest of the run. It settles on the first failing check.",
  ];
}

function boundRules({ mode, waits, bound, allRun }) {
  if (waits === 1) {
    return [
      mode === "gate"
        ? `"timedOut": true means the bound was reached with a ${allRun ? "" : "required "}check still pending, or with no check state read. It is a completed read and not a pass. The pending check is not a finish condition. Do not wait again in the same turn. Dispatch the reviewer, or abort with the pending check named in the reason.`
        : '"timedOut": true is a completed read that is never a pass.',
    ];
  }
  return [
    '"timedOut": true is a completed read that is never a pass, whatever its "checks" list holds.',
    `Run the same command again for up to ${waits} waits and ${waits * bound} seconds in total. The count and the total bound cover every wait of the turn, the required wait and any --all wait.`,
    'Stop at a pass, a failing check, a conflict, an error, another head, or the last allowed wait. Stop too at "childExitUnconfirmed": true when the earlier gh process stays unsettled.',
    'After the last allowed wait, name each still pending check, optional checks included, and each name in "awaiting" in notDone. When the timeout holds with no pending check entry, name the timed-out wait in notDone.',
  ];
}

function timedOutRules(input) {
  const rules = boundRules(input);
  rules.push(
    input.allRun
      ? `The --all wait keeps the same rules. ${PENDING_EXIT_RULE} A listed failing check is settled. The exact no-checks-yet reply keeps waiting. It ends at the bound with "timedOut": true and an empty checks, never a pass.`
      : `${PENDING_EXIT_RULE} On the required wait, the exact no-checks-yet reply keeps the wait running only while a readable source can state the required checks. A readable source keeps the required wait running to its bound, whatever the other source returned. A server error of a gh pr read or a source read is retried on the next poll. A transport failure with no HTTP status is retried too.`,
  );
  if (input.allRun) rules.push(...ALL_WAIT_RULES);
  return rules;
}

const UNVERIFIED = "record the CI status as not verified.";

function noRequiredChecksRules(input) {
  const lead = '"noRequiredChecks": true means the branch has no required check.';
  if (input.mode === "compare") return [`${lead} It is no pass.`];
  const full = `${lead} Nothing is required to wait for. It is no pass.`;
  const dispatch =
    "Dispatch the reviewer. It reads the CI status itself. Never record the CI status as passed from the noRequiredChecks envelope.";
  if (!input.all) return [`${full} ${dispatch}`];
  return [
    full,
    ...allFallback(
      [
        'On "noRequiredChecks", run the wait-checks --all command, then dispatch the reviewer, and never record the CI status as passed from the noRequiredChecks envelope.',
        "It waits on every check of the PR head inside the bound. The reviewer reads the CI status itself.",
      ],
      input,
      "record the CI status as not verified, and dispatch the reviewer.",
    ),
    ...ALL_WAIT_RULES,
  ];
}

function noCheckSourceRules({ mode }) {
  const action = "Dispatch the reviewer. It reads the CI status itself.";
  const record = "Record the CI status as not verified. Never record it as passed.";
  if (mode === "compare") {
    return [
      `"noCheckSource": true on --all means no source can report a check for the PR head. It is no pass. ${action}`,
      record,
    ];
  }
  return [
    `"noCheckSource": true on --all means the first read listed no check and the command found no source that can report one for the PR head. It ended the wait at once. It is no pass. ${action}`,
    `${record} The command reads the check runs and commit statuses of the base head. It reads those of the latest merged PR of that commit, tied PRs included. The base head and one merged PR head are two commits. A provider that skipped both stays unseen.`,
  ];
}

function refusalRules(input) {
  const lead =
    "This error is a refusal of a required-check source. It leaves the required checks unresolved, as the 403 of a private repository on the GitHub Free plan does. That refusal is not a read failure. The required wait refuses at once on the first poll with the unresolved-source error when both sources settle nothing and no source names a check.";
  if (input.mode === "compare") {
    const everyCheck = "require a read of every check on the reviewed head instead.";
    return input.all
      ? [
          lead,
          ...allFallback(
            [
              "Run the --all command on the same head, with the same --head value.",
              "A pending or failing check goes into notDone or blocks the finish.",
            ],
            input,
            everyCheck,
          ),
          ...ALL_WAIT_RULES,
        ]
      : [lead, "Require a read of every check on the reviewed head instead."];
  }
  return input.all
    ? [
        lead,
        ...allFallback(
          ["Run the --all command that the prompt names, as for noRequiredChecks."],
          input,
          UNVERIFIED,
        ),
        "Then dispatch the reviewer. Never record the CI status as passed from the --all result or the refusal.",
        ...ALL_WAIT_RULES,
      ]
    : [lead, "Dispatch the reviewer. Never record the CI status as passed from the refusal."];
}

function errorRules(input) {
  if (input.sourceRefusal) return refusalRules(input);
  const noAll = input.all && !input.allRun ? " Do not run the --all command for it." : "";
  const stop = input.waits > 1 ? " Do not run the wait again in this turn." : "";
  return [
    `This error is an unresolved read, never a pass. Never record its checks as passed. That includes a reply that "could not be parsed" and a failed read of the required check names.${noAll}${stop}`,
  ];
}

function resultRules(envelope, input) {
  const rules = [];
  const failed = envelope.prFailures?.length > 0 || envelope.checks?.some(isFailing) === true;
  if (failed) rules.push(...failingRules(input));
  if (envelope.conflicting) {
    rules.push(
      input.mode === "compare"
        ? '"conflicting": true means GitHub reports a merge conflict. It is no pass.'
        : `"conflicting": true means GitHub reports a merge conflict on ${input.all ? "either" : "the"} wait, so it stopped before the bound. That result is no pass: dispatch a worker to merge the base branch, then run the same wait on the new head. With --head, a conflict settles the wait when the reply head equals --head. A conflict on another commit keeps the wait. The bound then returns "timedOut": true. A merge state of UNKNOWN, a null mergeable value, and a merge field that the read cannot parse each keep the wait.`,
    );
  }
  if (envelope.noRequiredChecks) rules.push(...noRequiredChecksRules(input));
  if (envelope.noCheckSource) rules.push(...noCheckSourceRules(input));
  if (envelope.timedOut) {
    // A listed failure is settled, so the bound asks for no other wait.
    rules.push(
      ...(failed
        ? [
            'The listed failure settles this wait, although "timedOut" is true. Do not wait again before you handle it.',
          ]
        : timedOutRules(input)),
    );
  }
  if (envelope.prFailures?.length > 0) rules.push(PR_FAILURES_RULE);
  return rules;
}

/**
 * The rules of one `role wait-checks` envelope. `allRun` states that the run had `--all`, and
 * `bound` is its `--timeout` in seconds. `sourceRefusal` marks an error that a required-check
 * source caused.
 * @param {object} envelope the payload the command prints
 * @param {{ mode: "gate" | "compare", waits: number, all: boolean, allRun: boolean, bound: number,
 *   sourceRefusal?: boolean }} input
 * @returns {string[]}
 */
export function waitOutcomeRules(envelope, input) {
  const rules = envelope.status === "error" ? errorRules(input) : resultRules(envelope, input);
  if (envelope.childExitUnconfirmed) {
    rules.push(
      `"childExitUnconfirmed": true appears only when the ${CEILING_WORD}-second window expired with the gh child still unaccounted for. The command does not claim an exit it did not observe. A gh process from this wait may still run. Settle that process before you start another wait. If you cannot settle it, do not wait again.`,
    );
  }
  return rules;
}
