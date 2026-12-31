// Fixtures shared by the orchestrator prompt test files.
import { expect } from "vite-plus/test";
import { initialPrompt } from "../../src/prompts/orchestrator.mjs";

// A prompt rule is asserted as the short clause that carries it, never as a whole prompt sentence.
// A same-meaning reword of the surrounding prose then passes, and a changed rule fails. Where the
// polarity of a rule is the contract, the clause keeps the negation and the action together.
// Then "finish" cannot stand in for "do not finish". Where a runtime gate enforces a rule, the gate
// test covers the behavior. The prompt tests only assert that the prompt states the rule.

/** The clauses of a prompt or instruction text, whitespace collapsed. */
export const clauses = (text) => text.replace(/\s+/g, " ").split(/[.;]\s+/);

// Asserts one clause of the text carries the rule. Every term must sit in that one
// clause, so a term moved to another clause, or swapped with another, fails.
export function expectRule(text, ...terms) {
  const stated = clauses(text).some((clause) => terms.every((term) => term.test(clause)));
  expect(stated, `no clause carries ${terms.map(String).join(" ")}`).toBe(true);
}

// The negation words that invert a rule. A clause that holds one fails a polarity check.
const NEGATION = /\b(never|not|skips?|without)\b/i;

/**
 * Asserts the clause that carries `term` holds no negation, so an inverted rule fails.
 */
export function expectNoNegation(text, term) {
  const clause = clauses(text).find((value) => term.test(value));
  expect(clause, `no clause carries ${term}`).toBeDefined();
  expect(clause, `a negation inverts ${term}`).not.toMatch(NEGATION);
}

// The read-back clause reads the body to a second file. A read from the second file fails.
export const READ_BACK_CLAUSE =
  /(?:(?:rereads?|re-reads?) the body|reads? the body (?:back|again))\b[^.;]{0,40}?\b(?:to|into) a second file/i;

// The byte-count compare governs its byte count directly. A file-content compare fails.
const BYTE_COUNT_COMPARE = String.raw`(?:compares?|comparing|compared)\s+(?:(?:the|a|an)\s+)?byte counts?`;
// A success report is the success verb and its object.
const SUCCESS_REPORT = String.raw`(?:reports?|reporting)\s+success`;

// A conditional or optional marker in the compare sentence weakens the byte-count check.
const OPTIONAL_COMPARE = /\b(?:if needed|if necessary|when needed|where needed|optionally)\b/i;
const BYTE_COUNT = new RegExp(BYTE_COUNT_COMPARE, "i");

// A period inside a code span or an abbreviation does not end a sentence.
const MASKED_PERIOD = "\u0000";
const maskSentencePeriods = (text) =>
  text
    .replace(/`[^`]*`/g, (span) => span.replaceAll(".", MASKED_PERIOD))
    .replace(/\b(e\.g|i\.e)\./gi, (abbr) => abbr.replaceAll(".", MASKED_PERIOD));

/** The sentences of a text, with code spans and the abbreviations e.g. and i.e. kept whole. */
const sentencesOfText = (text) => maskSentencePeriods(text).split(/(?<=[.!?])\s+/);

/** Asserts no sentence that carries a byte-count compare holds an optional form. */
export function expectNoOptionalByteCountCompare(text) {
  const compared = sentencesOfText(text).filter((sentence) => BYTE_COUNT.test(sentence));
  expect(compared.length, "no sentence carries the byte-count compare").toBeGreaterThan(0);
  for (const sentence of compared) {
    expect(sentence, "a conditional or optional byte-count compare").not.toMatch(OPTIONAL_COMPARE);
  }
}

// The negation set for a compare sentence. A negation in a compare sentence fails.
const COMPARE_NEGATION = /\b(never|not|skips?|without)\b/i;

/** Asserts no compare sentence holds a negation, with code spans and abbreviations kept whole. */
export function expectNoNegatedByteCountCompare(text) {
  const compared = sentencesOfText(text).filter((sentence) => BYTE_COUNT.test(sentence));
  expect(compared.length, "no sentence carries the byte-count compare").toBeGreaterThan(0);
  for (const sentence of compared) {
    expect(sentence, "a negation inverts the byte-count check").not.toMatch(COMPARE_NEGATION);
  }
}

// The timing clause pairs the byte-count compare with the success report in either order.
export const BYTE_COUNT_TIMING_CLAUSE = new RegExp(
  [
    String.raw`${BYTE_COUNT_COMPARE}(?:(?!\bcompare)[^.;]){0,80}?\bbefore\s+(?:(?:it|you|they|we|the worker)\s+)?(?:(?:can|could|may|might|will|would|should|must)\s+)?${SUCCESS_REPORT}`,
    String.raw`\bonly after\b[^.;]{0,40}?${BYTE_COUNT_COMPARE}[^.;]{0,80}?${SUCCESS_REPORT}`,
    String.raw`${SUCCESS_REPORT}[^.;]{0,40}?\bonly after\b[^.;]{0,80}?${BYTE_COUNT_COMPARE}`,
  ].join("|"),
  "i",
);

// The reviewer-Checks gate rule is checked for presence only: one sentence names the reviewer
// Checks line and a gate input. A reword that keeps those two nouns passes, and a removed rule
// fails. Reading an inversion out of prose is out of scope here. The behavior of the rule is
// covered where it runs, in `--require-accept refuses a finish that relies on a worker Checks line`
// in tests/role/finish.abort.test.mjs.
const REVIEWER_GATE_SENTENCE =
  /[^.!?]*(?:reviewer'?s? checks (?:line|value)[^.!?]*gate input|gate input[^.!?]*reviewer'?s? checks (?:line|value))[^.!?]*[.!?]/i;

/** Asserts the text states the reviewer-Checks gate rule. */
export function expectReviewerGateRule(text) {
  expect(text).toMatch(REVIEWER_GATE_SENTENCE);
}

// The rule-bearing clauses of the reviewed-state parent rules. Each keeps the action with the term
// that gives it meaning, so a reversed rule fails. The compare names both heads, `reviewed.clean:
// true` keeps its value, and an accept without a Checks line is not accepted. The
// unresolved-compare rule keeps "do not finish as verified" with its abort and its record.
export const COMPARE_BEFORE_FINISH =
  /compare[^.!?]{0,40}reviewed\.head[^.!?]{0,40}PR head[^.!?]{0,40}\bfinish\b/i;

export const RESOLVE_PR_HEAD = /resolve[^.!?]{0,40}PR head[^.!?]{0,40}PR number/i;

export const REQUIRE_CLEAN_TRUE = /require[^.!?]{0,40}reviewed\.clean[^.!?]{0,20}\btrue\b/i;

export const ACCEPT_WITHOUT_CHECKS =
  /treat[^.!?]{0,60}accept[^.!?]{0,40}without[^.!?]{0,20}Checks[^.!?]{0,20}not accepted/i;

// The unresolved-compare rule is checked clause by clause: `do not finish as verified` is the
// prohibition. The clause that follows must offer both permitted actions as alternatives of one
// choice. The two actions are joined directly by `or`. The run from `record` to `unresolved
// compare` must cross neither punctuation nor a clause. So the words of one option cannot be read
// out of two separate clauses or two separate choices. The order is not the contract, so both
// orders pass, and a clause that drops either action fails (issue #351).
export const UNRESOLVED_HEAD_CONDITION = /PR head cannot be resolved/i;

export const DO_NOT_FINISH_AS_VERIFIED = /do not finish as verified/i;

// Words between an action and the unresolved compare. No `.`, `;`, `:`, `?` or comma, so
// the gap stays inside one clause and inside one option.
const SAME_OPTION_GAP = "[^.();:?,]{0,40}";

const ABORT_THEN_RECORD_THE_COMPARE = new RegExp(
  `\\babort\\b,?\\s+or\\s+\\brecord\\b${SAME_OPTION_GAP}unresolved compare`,
  "i",
);

const RECORD_THE_COMPARE_THEN_ABORT = new RegExp(
  `\\brecord\\b${SAME_OPTION_GAP}unresolved compare\\b,?\\s+or\\s+\\babort\\b`,
  "i",
);

export const BOTH_ACTIONS_ON_UNRESOLVED = new RegExp(
  `${ABORT_THEN_RECORD_THE_COMPARE.source}|${RECORD_THE_COMPARE_THEN_ABORT.source}`,
  "i",
);

export const RECORD_UNDER_NOT_DONE_AND_OPEN =
  /record[^.!?]{0,40}unresolved compare[^.!?]{0,40}notDone[^.!?]{0,20}\bopen\b/i;

export const gatedPrompt = (orchestratorKind, reviewerKind = "claude") =>
  initialPrompt({
    task: "Implement feature X",
    maxSteps: 10,
    requireCi: 42,
    orchestratorKind,
    reviewerKind,
  });

// A sentence that denies network, GitHub, or a check read to a turn must say that the limit covers
// shell commands. It says so in the same sentence or the next. A reader then never takes the Codex
// sandbox for a block on a model-side tool or another channel. The positive-phrase tests above
// cannot catch a contradicting sentence, so this scan reads every sentence of each such surface
// (issue #421, ADR 0019). A denial is a negation near network, GitHub, or the required checks.
// Examples: `cannot reach ... network`, `no turn can read the checks`, `blocks network`, `cannot
// run gh`, `with no network access`.
export const NETWORK_DENIAL = new RegExp(
  [
    String.raw`\b(cannot|can not|unable to|never)\b[^.;:]*\b(reach|read|run|connect|wait)\b[^.;:]*(network|GitHub|\bgh\b|credential)`,
    String.raw`\bno turn\b[^.;:]*\bcan\b[^.;:]*\b(read|reach)\b`,
    String.raw`\bblocks?\b[^.;:]*network`,
    String.raw`\b(no|without|off)\s+(\w+\s+)?network\b`,
    String.raw`\bnetwork( access)?\s+(is |stays )?off\b`,
    String.raw`cannot either`,
  ].join("|"),
  "i",
);

export const sentencesOf = (text) =>
  text
    .replace(/\s+/g, " ")
    .split(/(?<=[.:;])\s+(?=[A-Z`-])|\s\|\s/)
    .map((sentence) => sentence.trim());

export function unqualifiedDenials(text) {
  const sentences = sentencesOf(text);
  return sentences.filter(
    (sentence, i) =>
      NETWORK_DENIAL.test(sentence) && !/shell/i.test(`${sentence} ${sentences[i + 1] ?? ""}`),
  );
}

// The target of every commit or push instruction in the text: the phrase after the
// preposition, up to the next clause mark. A commit and a push in one clause each
// yield a target, so a second target naming another branch is caught.
const BRANCH_TARGET =
  /\b(?:commit|push)(?:s|es)?\b[^.;]{0,40}?\b(?:on|onto|to)\s+([^,.;]{1,40}?)(?=\s+(?:and|so|but)\b|[,.;]|$)/gi;

// A target that names a branch instead of pointing at the one the dispatcher
// supplied. A back-reference is a determiner and the word "branch" and nothing
// else, so `main` and `the main branch` each name a branch of their own.
export const NAMED_TARGET = /^(?!\s*(?:the|that|this|your|its)\s+branch(?:es)?\s*$)\S/i;

/** Every commit or push target in the text, whitespace collapsed. */
export function commitTargets(text) {
  const flat = text.replace(/\s+/g, " ");
  return [...flat.matchAll(new RegExp(BRANCH_TARGET.source, "gi"))].map((match) => match[1].trim());
}

/** The GitHub credential rule as observable prompt text (issues #2754, #2849). */
export const CREDENTIAL_RULE =
  "Let `gh` and `git` each keep its own default GitHub credential, unless the task names another. If GitHub denies permission, also as repository not found, report it and stop that write. Never repeat it through another tool, such as `gh api` or a connector. Do not change to another credential, token variable, account, SSH identity, keychain entry, secret file, or browser session that the task does not name. Never print a stored credential, for example with `gh auth token`, `git credential fill`, or a keychain command.";

/** The lines that a parent adds around the credential rule (issue #2754). */
export const PARENT_CREDENTIAL_RULE = `A child with a shell follows this GitHub credential rule. ${CREDENTIAL_RULE} Never ask a child to bypass that stop.`;
