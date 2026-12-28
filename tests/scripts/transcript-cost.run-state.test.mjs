// Behavior tests of when scripts/transcript-cost.mjs reads a headless run as ended.
import { describe, expect, test } from "vite-plus/test";
import { CONTROL_TERMINAL } from "../../src/batch/controls.mjs";
import {
  action,
  at,
  claude,
  codex,
  gate,
  headless,
  invocation,
  meta,
  report,
  result,
  source,
} from "./transcript-cost-fixtures.mjs";

const usage = () => claude({ input: 1 });

// One normal loop, with each event type that a headless run writes.
const LOOP = [
  { type: "local-files", copied: [], existing: [], skipped: [], at: at(1) },
  invocation("orchestrator", 0, 2, usage()),
  action("run_worker", 0, 3),
  invocation("worker", 1, 4, usage()),
  result("worker", 1, 5),
  { type: "pr-declared", pr: 1, stepsUsed: 1, at: at(6) },
  invocation("orchestrator", 1, 7, usage()),
  action("run_reviewer", 1, 8),
  invocation("reviewer", 2, 9, codex(1, 0, 1)),
  result("reviewer", 2, 10, { verdict: "accept" }),
  invocation("orchestrator", 2, 11, usage()),
  action("finish", 2, 12),
  gate(13),
];

/** The file that `createTranscriptWriter` holds before the run ends: exit 1 and no error. */
const checkpoint = (events, extra = {}) => headless(events, { exitCode: 1, error: null, ...extra });

const finished = () => headless(LOOP);

const state = (built) => ({
  openRuns: built.coverage.openRuns,
  runsWithLostRecords: built.coverage.runsWithLostRecords,
  omitted: built.coverage.omitted,
});
const OPEN = { openRuns: 1, runsWithLostRecords: 0, omitted: 1 };
const ENDED = { openRuns: 0, runsWithLostRecords: 0, omitted: 0 };

const read = (data, status) =>
  report([source(data, status === undefined ? meta(1) : { ...meta(1), status })]);

describe("a checkpoint of a headless run", () => {
  // Requirement "a checkpoint after each event type carries the open mark".
  // Writer: `writeAtWorkerBoundary` and `onSessionAssigned` of `src/lib/transcript.mjs`.
  // The CLI adds the terminal gate only as it finishes, so no checkpoint holds it.
  test.each(LOOP.slice(0, -1).map((event, index) => [`${index + 1} ${event.type}`, index + 1]))(
    "is open after event %s",
    (_name, length) => {
      const built = read(checkpoint(LOOP.slice(0, length)));
      expect(state(built)).toEqual(OPEN);
      expect(built.loops[0]).toMatchObject({ outcome: "incomplete", partial: true });
    },
  );

  // Requirement "only the terminal record clears the mark".
  // Writer: `finish` of `src/cli.mjs`.
  test("is ended after the terminal record", () => {
    expect(state(read(finished()))).toEqual(ENDED);
  });
});

describe("terminal records", () => {
  const events = LOOP.slice(0, -2);
  const ended = (exitCode, error) => headless([...events, gate(20)], { exitCode, error });

  // Requirement "a run that a writer ended is not open".
  // Writer: `finish` of `src/cli.mjs` and `writeOnForceExit` of `src/lib/transcript.mjs`.
  test.each([
    ["a finish", () => finished()],
    ["a finish from before gate events", () => headless(LOOP.slice(0, -1))],
    ["an unresolved compare", () => ended(4, null)],
    ["an abort or a refusal", () => ended(1, "the reason of the abort")],
    ["the step limit", () => ended(2, "Step limit reached with work remaining.")],
    ["a cancel", () => headless(events, { exitCode: 130, error: "Interrupted by SIGINT" })],
    ["a child failure", () => headless(events, { exitCode: 1, error: "the CLI failed" })],
    ["a failed start", () => headless([], { exitCode: 1, error: "not a Git work tree" })],
  ])("ends a run at %s", (_name, data) => {
    expect(read(data()).coverage.openRuns).toBe(0);
  });

  // Requirement "the final status of the batch record ends a run". The turn that the end cut off
  // left no record, so the figures stay partial.
  // Writer: the supervisor of `batch start`, after it kills or loses a child.
  test.each([...CONTROL_TERMINAL])("ends a run at the batch status %s", (status) => {
    expect(state(read(checkpoint(events), status))).toEqual({
      openRuns: 0,
      runsWithLostRecords: 1,
      omitted: 1,
    });
  });

  test.each(["queued", "running", "needs-owner"])(
    // Requirement "a status that can run again proves no end". Writer: `src/batch/supervisor.mjs`.
    "keeps a run open at the batch status %s",
    (status) => {
      expect(state(read(checkpoint(events), status))).toEqual(OPEN);
    },
  );

  // Requirement "an ended run is not open, and a lost record still marks it".
  // Writer: a cancel during a child turn.
  test("marks a canceled dispatch as a lost record and not as open", () => {
    const data = headless([...events, action("run_worker", 2, 30)], {
      exitCode: 130,
      error: "Interrupted by SIGINT",
    });
    expect(state(read(data))).toEqual({ openRuns: 0, runsWithLostRecords: 1, omitted: 1 });
  });

  // Requirement "a carried checkpoint after a resume uses the same rule".
  // Writer: the `continued` event of `src/lib/continuation.mjs`.
  const killed = { exitCode: 1, error: null };
  const carried = (earlier) =>
    headless([
      ...LOOP.slice(0, 5),
      { type: "continued", earlier: { ...earlier, maxSteps: 10 }, at: at(20) },
      action("finish", 1, 21),
      gate(22),
    ]);
  test.each([
    ["a kill", killed, 1],
    ["a cancel", { exitCode: 130, error: "Interrupted by SIGINT" }, 0],
  ])("reads an earlier run that ended by %s", (_name, earlier, open) => {
    expect(read(carried(earlier)).coverage.openRuns).toBe(open);
  });

  // Requirement "the final batch status ends every run of its loop".
  // Writer: the loop record of `src/batch/supervisor.mjs`.
  test("marks a killed earlier run of an ended loop as a lost record", () => {
    expect(state(read(carried(killed), "failed"))).toEqual({
      openRuns: 0,
      runsWithLostRecords: 1,
      omitted: 1,
    });
  });

  // Requirement "an ended copy of an attempt wins over its checkpoint", when only the batch
  // record ends it. Writer: one transcript, given as a batch and as a file.
  // The order of two equal copies follows their content, so each task gives one more order.
  test.each([...CONTROL_TERMINAL].flatMap((status) => ["a", "b"].map((task) => [status, task])))(
    "takes the end of a %s loop from the copy that has the batch record (%s)",
    (status, task) => {
      const data = checkpoint(events, { task });
      const sources = [source(data, null), source(data, { ...meta(1), status })];
      expect(report(sources).coverage.openRuns).toBe(0);
    },
  );

  // Requirement "an ended copy of an attempt wins over its checkpoint", in each input order.
  // Writer: two writes of one transcript path.
  test.each([
    ["with events", events],
    ["with no event", []],
  ])("takes the end from the ended copy %s", (_name, copied) => {
    const sources = [
      source(checkpoint(copied), meta(1)),
      source(headless(copied, { exitCode: 1, error: "failed" }), meta(1)),
    ];
    for (const inputs of [sources, sources.toReversed()]) {
      const built = report(inputs);
      expect(state(built)).toEqual(ENDED);
      expect(built.totals.attempts).toBe(1);
    }
  });
});
