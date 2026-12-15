import { entryCarrier } from "./entry-report.mjs";
import { readProp } from "../error-message.mjs";
import { testRunForModel } from "../test-cmd.mjs";

// The evidence fields of a turn result, in both the ok and the error envelope, the result prompt,
// and the fatal-path events. A consumer of `TURN_EVIDENCE_FIELDS` picks up a new field with no change.
// A new field needs one entry here, and its producer in `runChild`.
// - sharedGitChanged: names of the shared Git items the worker turn changed outside the work tree.
// - mainWorkTreeChanged: paths of the main work tree that a worker turn in a linked work tree changed.
// - mainWorkTreeChangedInTurn: paths of the main work tree that changed and were restored inside a
//   worker turn window.
// - mainWorkTreeFastForward: the old and new head of a fast-forward to the remote default branch
//   that keeps each dirty, untracked, and unignored entry identical.
// - localSourceChangedInTurn: paths of the copied local sources that changed inside a worker or
//   reviewer turn window.
// - lockfileChanged: paths of the dependency files the worker turn changed. Before the next
//   reviewer turn, the parent runs only the dependency setup that the repository documents for
//   its tests in the work tree, and a changed dependency file that no test setup reads needs no
//   action.
// - inheritedTmpdirEntries: names that appeared in the inherited temporary directory during a
//   child turn, or in a literal system temporary directory that differs from it. One post-turn
//   read lists them, with no settle re-read, and a failed read gives none. A reviewer read has no
//   bound; a worker inherited read is bounded and independent of the literal roots, so a slow,
//   failed, or over-bound inherited read drops only inherited entries, and a passing bound logs a
//   warning. The bound covers every inherited filesystem call, the registered/ lookup included,
//   and no inherited call starts after it. A worker fills the cap with literal-root entries first.
//   Diagnostic: the runtime cannot attribute them to the turn, and they create no automatic open
//   item (ADR 0095, ADR 0108, ADR 0225).
// - packageStoreEntries: names that changed in the pnpm package store during a reviewer turn.
//   Advisory, like the temporary directory entries.
// - hookOutsideSlot: a hooked commit or push that a worker turn ran outside every test-slot
//   interval of the turn, from the turn-scoped Git trace2 hook events. Advisory: each entry names
//   the hook only, and a failed read gives none (ADR 0207).
// - testRun: the test command result the runtime ran before a reviewer turn (ADR 0017), for the
//   comparison with the checks value. The state file keeps it beside the response in `lastResult`,
//   and the turn history keeps its fixed shape.
// - workTree: the `head` and `clean` state of a failed or canceled worker turn (ADR 0231). The
//   success path carries the same field with the open PR beside it. No fatal-path event carries
//   it, so a canceled turn adds no event to the transcript.
// Each entry also names the type and the value property of the fatal-path event of its field, and
// `noEvent` keeps a field out of those events.
const localSourceCarrier = entryCarrier("localSourceChangedInTurn");
const sharedGitCarrier = entryCarrier("sharedGitChanged");
const mainWorkTreeCarrier = entryCarrier("mainWorkTreeChanged");
const mainWorkTreeInTurnCarrier = entryCarrier("mainWorkTreeChangedInTurn");
const mainWorkTreeFastForwardCarrier = entryCarrier("mainWorkTreeFastForward");
const lockfileCarrier = entryCarrier("lockfileChanged");
const inheritedTmpdirCarrier = entryCarrier("inheritedTmpdirEntries");
const packageStoreCarrier = entryCarrier("packageStoreEntries");
const hookOutsideSlotCarrier = entryCarrier("hookOutsideSlot");
const testRunCarrier = entryCarrier("testRun");
const workTreeCarrier = entryCarrier("workTree");
// A canceled test command sets the result directly, which `carry` never recorded.
const failedTestRun = (err) => testRunCarrier.failed(err) ?? readProp(err, "testRun");
const TURN_EVIDENCE = [
  ["sharedGitChanged", "shared-git", "items", sharedGitCarrier],
  ["mainWorkTreeChanged", "main-work-tree", "paths", mainWorkTreeCarrier],
  ["mainWorkTreeChangedInTurn", "main-work-tree-in-turn", "paths", mainWorkTreeInTurnCarrier],
  [
    "mainWorkTreeFastForward",
    "main-work-tree-fast-forward",
    "heads",
    mainWorkTreeFastForwardCarrier,
  ],
  ["localSourceChangedInTurn", "local-source-change", "paths", localSourceCarrier],
  ["lockfileChanged", "lockfile", "paths", lockfileCarrier],
  ["inheritedTmpdirEntries", "inherited-tmpdir", "entries", inheritedTmpdirCarrier],
  ["packageStoreEntries", "package-store", "entries", packageStoreCarrier],
  ["hookOutsideSlot", "hook-outside-slot", "entries", hookOutsideSlotCarrier],
  ["testRun", "test-run", "testRun", testRunCarrier, { emitFirst: true, failed: failedTestRun }],
  ["workTree", "work-tree", "workTree", workTreeCarrier, { noEvent: true }],
].map(([field, type, key, carrier, extra = {}]) => ({
  field,
  type,
  key,
  ...extra,
  carry: carrier.carry,
  failed: extra.failed ?? carrier.failed,
}));

export const TURN_EVIDENCE_FIELDS = TURN_EVIDENCE.map(({ field }) => field);

/**
 * The event that the fatal path of `runLoop` emits for each evidence field that names one, with the
 * event property that carries the value. The `testRun` event comes first, then the others in field
 * order.
 */
export const TURN_EVIDENCE_EVENTS = [
  ...TURN_EVIDENCE.filter((entry) => entry.emitFirst),
  ...TURN_EVIDENCE.filter((entry) => !entry.emitFirst && entry.noEvent !== true),
];

const carriesValue = (value) => (Array.isArray(value) ? value.length > 0 : Boolean(value));

/**
 * Builds the common turn-result fields of `source` that carry a value, in `order`.
 * `order` keeps the JSON key order of the caller. A falsy field and an empty list are dropped.
 * `shellDenied` is normalized to `true`.
 * @param {object} source
 * @param {string[]} order
 * @returns {object}
 */
export function turnResultFields(source, order) {
  const valueOf = (field, value) => {
    if (field === "shellDenied") return true;
    if (field === "testRun") return testRunForModel(value);
    return value;
  };
  return Object.fromEntries(
    order
      .filter((field) => carriesValue(source[field]))
      .map((field) => [field, valueOf(field, source[field])]),
  );
}

/** Picks the evidence fields of `source` that carry a value. A falsy field and an empty list are dropped. */
export function pickTurnEvidence(source) {
  return turnResultFields(source, TURN_EVIDENCE_FIELDS);
}

/**
 * Carries the evidence of a failed turn on a fatal error. The evidence is the `--test-cmd` result,
 * the shared Git items, the main work tree paths, the lockfile paths, and the advisory lists.
 * An absent or empty field is skipped, and so is an error that cannot take it.
 */
export function carryTurnEvidence(err, evidence) {
  if (!err || typeof err !== "object") return;
  for (const { field, carry } of TURN_EVIDENCE) {
    if (carriesValue(evidence[field])) carry(err, evidence[field]);
  }
}

/** Reads back what `carryTurnEvidence` carried. A field the error does not carry is `undefined`. */
export function failedTurnEvidence(err) {
  return Object.fromEntries(TURN_EVIDENCE.map(({ field, failed }) => [field, failed(err)]));
}

/** @typedef {{ workTree?: { head: string, clean: boolean }, sharedGitChanged?: string[], mainWorkTreeChanged?: string[], mainWorkTreeChangedInTurn?: string[], mainWorkTreeFastForward?: { before: string, after: string }, localSourceChangedInTurn?: string[], lockfileChanged?: string[], inheritedTmpdirEntries?: string[], packageStoreEntries?: string[], hookOutsideSlot?: string[], testRun?: object }} TurnEvidence */
