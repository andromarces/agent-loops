// Behavior tests of how scripts/transcript-cost.mjs counts a logged switch that nothing holds.
import { describe, expect, test } from "vite-plus/test";
import { recordModelChange } from "../../src/lib/change-records.mjs";
import {
  action,
  at,
  claude,
  codex,
  gate,
  headless,
  invocation,
  logLines,
  meta,
  report,
  result,
  ROLES,
  source,
} from "./transcript-cost-fixtures.mjs";

const worker = (step, seconds, fields = {}) => [
  action("run_worker", step - 1, seconds),
  invocation("worker", step, seconds + 1, null, fields.status ? { status: fields.status } : {}),
  result("worker", step, seconds + 2, fields),
];
const accept = (step, seconds) => [
  action("run_reviewer", step - 1, seconds),
  invocation("reviewer", step, seconds + 1, codex(step, 0, 1)),
  result("reviewer", step, seconds + 2, { verdict: "accept" }),
];
const finished = (events, extra = {}) =>
  headless([...events, action("finish", 4, 40), gate(41)], {
    roles: structuredClone(ROLES),
    ...extra,
  });

// The built-in timeout fallback, after two timed-out worker turns.
const promoted = () => {
  const changes = {};
  recordModelChange(changes, "worker", "claude-opus-5-6", "claude-sonnet-5-6", at(15));
  const timedOut = { status: "error", timedOut: true, report: null };
  return finished(
    [...worker(1, 1, timedOut), ...worker(2, 10, timedOut), ...worker(3, 20), ...accept(4, 30)],
    changes,
  );
};
const plain = () => finished([...worker(1, 1), ...accept(2, 10)]);
// A `role dispatch` file of two turns.
const events = [
  invocation("worker", 1, 1, claude({ input: 1 })),
  result("worker", 1, 2),
  invocation("reviewer", 2, 3, codex(1, 0, 1)),
  result("reviewer", 2, 4, { verdict: "accept" }),
];

const record = (switches) => ({ issue: 1, complexity: "simple", switches });
const headlessReport = (data, switches) =>
  report([source(data, meta(1))], logLines({ type: "run", batch: "b1", ...record(switches) }));
const interactiveReport = (switches) => {
  const { run } = report([source(events)]).loops[0];
  return report(
    [source(events)],
    logLines({ type: "run", run, outcome: "finished", ...record(switches) }),
  );
};

const CAUSES = ["availability", "timeout-promotion", "stall", "unknown"];
const FIGURES = [
  ...["worker", "reviewer"].flatMap((role) =>
    CAUSES.map((cause) => `switchesByCause.${role}.${cause}`),
  ),
  "simpleCompletedWithoutStallSwitch",
  "simpleCompletedWithUnknownSwitch",
  "simpleAttempts",
  "simpleRate",
  "unclassifiedIssues",
  "complexityReasons",
  "completionsWithNoCapabilityChange",
  "completionsWithAvailabilityChangeOnly",
  "completionsWithCapabilityChange",
  "completionsWithUnknownChange",
];
const figure = (built, path) => path.split(".").reduce((held, key) => held[key], built.routing);
const marked = (value) => value === "unavailable" || value?.partial === true;

/** Each routing figure of `built` is equal to that of `base`, or carries a mark. */
const expectNoUnmarkedChange = (built, base, label) => {
  for (const path of FIGURES) {
    const value = figure(built, path);
    if (!marked(value)) expect(value, `${label}: ${path}`).toEqual(figure(base, path));
  }
};

/** Each cause for each child role, in one row. */
const claims = (row) =>
  ["worker", "reviewer"].flatMap((role) => CAUSES.map((cause) => ({ ...row, role, cause })));

describe("a logged switch that no record holds", () => {
  // Requirement "the property names each routing figure".
  test("lists each routing figure", () => {
    const { switchesByCause, ...others } = headlessReport(plain(), []).routing;
    const paths = Object.entries(switchesByCause).flatMap(([role, causes]) =>
      Object.keys(causes).map((cause) => `switchesByCause.${role}.${cause}`),
    );
    expect([...paths, ...Object.keys(others)].sort()).toEqual([...FIGURES].sort());
  });

  // Requirement "a wrong step, target, or attempt never gives an unmarked routing figure that
  // differs from the figure without the row", for a headless loop.
  // Writer: the operator, in the experiment log.
  test.each([
    ["a wrong step", promoted, { atStep: 1, toModel: "claude-sonnet-5-6" }],
    ["a wrong target", promoted, { atStep: 2, toModel: "claude-haiku-5-5" }],
    ["a wrong attempt", promoted, { atStep: 2, attempt: 2, toModel: "claude-sonnet-5-6" }],
    ["a row for a loop with no switch", plain, { atStep: 1, toModel: "claude-sonnet-5-6" }],
  ])("marks what %s can change in a headless loop", (name, data, row) => {
    const base = headlessReport(data(), []);
    for (const claim of claims(row)) {
      const built = headlessReport(data(), [claim]);
      expectNoUnmarkedChange(built, base, `${name} ${claim.role} ${claim.cause}`);
      expect(built.coverage.unmatchedSwitchRecords).toBe(1);
    }
  });

  // Requirement "keep the row with its conflict mark, and take no settled state from it".
  // Writer: the operator, in the experiment log.
  test("reads a stall of an unmatched row as unknown", () => {
    const built = headlessReport(promoted(), [{ atStep: 1, cause: "stall" }]);
    expect(built.loops[0].switches).toContainEqual(
      expect.objectContaining({ cause: "stall", unsettled: true }),
    );
    expect(built.coverage.logConflicts).toHaveLength(1);
    expect(built.routing).toMatchObject({
      simpleRate: "unavailable",
      simpleCompletedWithoutStallSwitch: "unavailable",
      // The recorded promotion settles the capability change.
      completionsWithCapabilityChange: 1,
      completionsWithNoCapabilityChange: 0,
      switchesByCause: {
        worker: { stall: { sum: 0, partial: true, known: 1, total: 2 } },
        reviewer: { stall: 0 },
      },
    });
  });

  // Requirement "a ratio that uses an unsettled issue carries the partial mark".
  // Writer: the operator, in the experiment log, over two issues.
  test("marks the rate of a settled issue and an unsettled one", () => {
    const other = finished([...worker(1, 101), ...accept(2, 110)]);
    const log = logLines(
      { type: "run", batch: "b1", ...record([]) },
      { type: "run", batch: "b1", ...record([{ atStep: 1, cause: "stall" }]), issue: 2 },
    );
    const { routing } = report([source(plain(), meta(1)), source(other, meta(2))], log);
    expect(routing).toMatchObject({
      simpleCompletedWithoutStallSwitch: { sum: 1, partial: true, known: 1, total: 2 },
      simpleRate: { value: 0.5, partial: true },
    });
  });

  // Requirement "a recorded state that an unmatched row cannot change stays settled".
  // Writer: the operator, in the experiment log.
  test("keeps a settled stall beside an unmatched row", () => {
    const built = interactiveReport([
      { atStep: 1, cause: "stall" },
      { atStep: 9, cause: "availability" },
    ]);
    expect(built.routing).toMatchObject({
      simpleCompletedWithoutStallSwitch: 0,
      simpleCompletedWithUnknownSwitch: 0,
      simpleRate: 0,
      completionsWithCapabilityChange: 1,
    });
  });

  // Requirement "the same property for an interactive loop": no such attempt, or a step past the
  // recorded turns.
  // Writer: the operator, in the experiment log.
  test.each([
    ["a step past the record", { atStep: 3 }],
    ["an attempt that does not exist", { atStep: 1, attempt: 2 }],
  ])("marks what %s can change in an interactive loop", (name, row) => {
    const base = interactiveReport([]);
    expect(base.routing).toMatchObject({ simpleRate: 1, completionsWithNoCapabilityChange: 1 });
    for (const claim of claims(row)) {
      const built = interactiveReport([claim]);
      expectNoUnmarkedChange(built, base, `${name} ${claim.role} ${claim.cause}`);
      expect(built.coverage.unmatchedSwitchRecords).toBe(1);
      expect(built.coverage.logConflicts).toHaveLength(1);
    }
  });

  // Requirement "any other interactive row stays a settled source". An interactive file records
  // no switch target, so a row with a wrong target counts as the right one does.
  // Writer: the operator, in the experiment log.
  test.each([
    ["a step inside the record", { atStep: 1 }],
    ["the last recorded step", { atStep: 2 }],
    ["a wrong target", { atStep: 1, toModel: "claude-haiku-5-5" }],
  ])("counts a row with %s in an interactive loop", (_name, row) => {
    const built = interactiveReport([{ ...row, cause: "stall" }]);
    expect(built.routing).toMatchObject({
      simpleRate: 0,
      completionsWithCapabilityChange: 1,
      switchesByCause: { worker: { stall: 1 } },
    });
    expect(built.coverage.unmatchedSwitchRecords).toBe(0);
  });
});
