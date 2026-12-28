// Behavior tests of how scripts/transcript-cost.mjs reads recorded facts: copies of one attempt,
// the recorded gate, refunded calls, session resets, and logged switches.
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
  model,
  report,
  result,
  ROLES,
  source,
} from "./transcript-cost-fixtures.mjs";

const rolesWith = (session = "s") =>
  Object.fromEntries(
    Object.entries(structuredClone(ROLES)).map(([role, record]) => [
      role,
      { ...record, sessionId: `${role}-${session}` },
    ]),
  );

const childTurn = (role, step, seconds, usage, fields = {}) => [
  action(`run_${role}`, step - 1, seconds),
  invocation(role, step, seconds + 1, usage, fields.status ? { status: fields.status } : {}),
  result(role, step, seconds + 2, fields),
];

const accept = (step, seconds) =>
  childTurn("reviewer", step, seconds, codex(step, 0, 1), { verdict: "accept" });

const run = (events, extra = {}) => headless(events, { roles: rolesWith(), ...extra });

const finishedRun = (start = 0, extra = {}) =>
  run(
    [
      ...childTurn("worker", 1, start + 1, claude({ input: 1 })),
      ...accept(2, start + 10),
      action("finish", 2, start + 20),
      gate(start + 21),
    ],
    extra,
  );

/** The file that the runtime writes before a child starts: no exit code yet. */
const checkpoint = (data, length) => ({
  ...structuredClone(data),
  events: data.events.slice(0, length),
  exitCode: null,
});

const bothOrders = (sources) => [report(sources), report(sources.toReversed())];

/** The known ordinary input of every model. */
const knownInput = (byModel) =>
  Object.values(byModel).reduce(
    (total, { tokens }) =>
      total + (typeof tokens.input === "number" ? tokens.input : (tokens.input.sum ?? 0)),
    0,
  );

describe("copies of one attempt", () => {
  // Requirement "take the copy that holds all events of the other, by number": nine events sorted
  // above eleven as text.
  // Writer: the boundary checkpoint of `src/cli.mjs`.
  test("takes the finished copy over an earlier checkpoint", () => {
    const full = run([
      ...childTurn("worker", 1, 1, claude({ input: 1 })),
      ...childTurn("worker", 2, 10, claude({ input: 1 }, { input: 2 })),
      ...accept(3, 20),
      action("finish", 3, 30),
      gate(31),
    ]);
    expect(full.events).toHaveLength(11);
    for (const built of bothOrders([source(checkpoint(full, 9), meta(1)), source(full, meta(1))])) {
      expect(built.loops[0].outcome).toBe("finished");
      expect(built.totals).toMatchObject({ attempts: 1, issuesCompleted: 1 });
    }
  });

  // Requirement "an empty checkpoint of a proven lineage is a copy, not an attempt".
  // Writer: the checkpoint of `src/cli.mjs` before the first child starts.
  test("counts no attempt for an empty checkpoint of the same loop", () => {
    const full = finishedRun();
    const built = report([source(checkpoint(full, 0), meta(1)), source(full, meta(1))]);
    expect(built.totals).toMatchObject({ loops: 1, attempts: 1 });
  });

  // Requirement "an empty checkpoint is a copy": two of them are one attempt.
  // Writer: the checkpoint of `src/cli.mjs`, copied twice before the first child starts.
  test("counts one attempt for two empty checkpoints of one loop", () => {
    const full = finishedRun();
    const later = { ...checkpoint(full, 0), task: "u" };
    const built = report([source(checkpoint(full, 0), meta(1)), source(later, meta(1))]);
    expect(built.totals).toMatchObject({ loops: 1, attempts: 1 });
  });

  // Requirement "use the highest recorded attempt count".
  // Writer: the loop records of `agent-loop batch`, copied before and after a resume.
  test("takes the highest attempt count of the batch records in each order", () => {
    const full = finishedRun();
    for (const [early, late] of [
      [1, 2],
      [2, 1],
    ]) {
      const sources = [source(checkpoint(full, 3), meta(1, early)), source(full, meta(1, late))];
      for (const built of bothOrders(sources)) {
        expect(built.totals.attempts).toBe(2);
        expect(built.coverage.attemptsWithoutTranscript).toBe(1);
      }
    }
  });

  // Requirement "copies that do not contain each other are a conflict": the shared event counts
  // once, and no recorded field settles the outcome.
  // Writer: two writes of one transcript path from the same start.
  test("marks a conflicting loop and settles only what a record settles", () => {
    const branch = (input, seconds) =>
      run([
        action("run_worker", 0, 1),
        invocation("worker", 1, seconds, claude({ input })),
        result("worker", 1, seconds + 1),
        action("finish", 1, seconds + 2),
        gate(seconds + 3),
      ]);
    const [left, right] = [branch(10, 2), branch(20, 12)];
    for (const built of bothOrders([source(left), source(right)])) {
      expect(built.coverage.conflictingLoops).toBe(1);
      expect(built.loops[0]).toMatchObject({
        attempts: "unknown",
        outcome: "unknown",
        partial: true,
      });
      expect(built.totals).toMatchObject({ partial: true, issuesCompleted: 0 });
    }
    const settled = report([source(left, meta(1)), source(right, meta(1))]);
    expect(settled.loops[0].attempts).toBe(1);
    const log = logLines({ type: "run", batch: "b1", issue: 1, outcome: "finished" });
    const logged = report([source(left, meta(1)), source(right, meta(1))], log);
    expect(logged.loops[0]).toMatchObject({ outcome: "finished", accepted: "unknown" });
  });

  // Requirement "a later clean finish settles a loop with conflicting copies".
  // Writer: two writes of one transcript path, then a `--continue-from` run.
  test("takes outcome and accept from a clean later attempt", () => {
    const branch = (input, seconds) => [
      action("run_worker", 0, 1),
      invocation("worker", 1, seconds, claude({ input })),
      result("worker", 1, seconds + 1),
      action("abort", 1, seconds + 2),
      gate(seconds + 3),
    ];
    const later = [
      { type: "continued", earlier: { exitCode: 1, error: "aborted", maxSteps: 10 }, at: at(30) },
      ...accept(2, 31).slice(1),
      action("finish", 2, 40),
      gate(41),
    ];
    const [left, right] = [branch(10, 2), branch(20, 12)];
    const built = report([
      source(run(left, { exitCode: 1 }), meta(1, 2)),
      source(run([...right, ...later]), meta(1, 2)),
    ]);
    expect(built.coverage.conflictingLoops).toBe(1);
    expect(built.loops[0]).toMatchObject({ outcome: "finished", accepted: true });
    // With no batch record, only the attempt count stays open.
    const sources = [
      source(run(left, { exitCode: 1 })),
      source(run([...right, ...later])),
      source(finishedRun(100, { roles: rolesWith("other") }), meta(2)),
    ];
    const { run: label } = report(sources).loops.find((loop) => loop.issue === "unknown");
    const named = report(sources, logLines({ type: "run", run: label, issue: 1 }));
    expect(named.loops.map((loop) => loop.attempts).sort()).toEqual([1, "unknown"]);
    expect(named.totals.completionPerAttempt).toMatchObject({ partial: true });
    expect(named.totals.completionPerIssue).toBe(1);
  });

  // Requirement "compare each number as a number in every rank and sort key".
  // Writer: batch loop records of two issues.
  test("orders rows of issue nine before issue ten", () => {
    const built = report([source(finishedRun(), meta(10)), source(finishedRun(), meta(9))]);
    const issues = built.groups.filter((group) => group.role === "worker").map((g) => g.issue);
    expect(issues).toEqual([9, 10]);
  });
});

describe("headless acceptance", () => {
  const review = () => [
    ...childTurn("worker", 1, 1, claude({ input: 1 })),
    ...accept(2, 10),
    action("abort", 2, 20),
    gate(21),
  ];

  // Requirement "take acceptance only from the gate that the finishing run recorded".
  // Writer: the reset gate of a continued run, `src/runtime.mjs`.
  test("does not take an accept from before a continuation", () => {
    const full = run([
      ...review(),
      { type: "continued", earlier: { exitCode: 1, error: "aborted", maxSteps: 10 }, at: at(30) },
      action("finish", 0, 31),
      gate(32),
    ]);
    expect(full.events.at(-1).acceptedSinceWorker).toBe(false);
    const built = report([source(full, meta(1, 2))]);
    expect(built.totals).toMatchObject({ issuesCompleted: 1, issuesAccepted: 0 });
  });

  // Requirement "support the gate record without workerAfterReview".
  // Writer: the gate event of an earlier `src/cli.mjs`.
  test("reads the accept from the older gate form", () => {
    const full = run([
      ...childTurn("worker", 1, 1, claude({ input: 1 })),
      ...accept(2, 10),
      action("finish", 2, 20),
      gate(21, {
        workerRan: true,
        reviewerRan: true,
        reviewerTurnDispatched: true,
        acceptedSinceWorker: true,
        lastReviewed: null,
      }),
    ]);
    expect(report([source(full, meta(1))]).totals.issuesAccepted).toBe(1);
  });

  // Requirement "an unsettled acceptance is unknown, and the dependent ratio is partial".
  // Writer: an earlier `src/cli.mjs`, which recorded no gate event.
  test("shows acceptance as unknown when the finishing run recorded no gate", () => {
    const full = run([
      ...childTurn("worker", 1, 1, claude({ input: 1 })),
      ...accept(2, 10),
      action("finish", 2, 20),
    ]);
    const built = report([source(full, meta(1)), source(finishedRun(), meta(2))]);
    expect(built.loops.map((loop) => loop.accepted).sort()).toEqual([true, "unknown"]);
    expect(built.totals).toMatchObject({
      partial: true,
      issuesAccepted: 1,
      reviewerTurnsPerAcceptedIssue: { value: 2, partial: true },
    });
  });
});

describe("refunded interactive calls", () => {
  const refused = (role, step, seconds, usage) => [
    invocation(role, step, seconds, usage, { status: "error" }),
    result(role, step - 1, seconds + 1, {
      status: "error",
      refusedModel: "claude-opus-5-6",
      report: null,
      error: "refused",
    }),
  ];
  const events = [
    invocation("worker", 1, 1, claude({ input: 1 })),
    result("worker", 1, 2),
    ...refused("reviewer", 2, 3, claude({ input: 7 }, undefined, "claude-opus-5-6")),
    invocation("worker", 2, 5, claude({ input: 1 }, { input: 2 })),
    result("worker", 2, 6),
    ...accept(3, 7).slice(1),
  ];

  // Requirement "keep a refunded call in usage and in the route, and out of charged turns".
  // Writer: `refundModelRefusalStep` of `role dispatch`.
  test("counts a refunded reviewer call apart from the turns", () => {
    const log = logLines({ type: "run", run: report([source(events)]).loops[0].run, issue: 1 });
    const built = report([source(events)], log);
    expect(built.loops[0]).toMatchObject({ workerTurns: 2, reviewerTurns: 1, refundedCalls: 1 });
    expect(built.totals).toMatchObject({ reviewerTurns: 1, refundedCalls: 1 });
    expect(model(built, "claude-opus-5-6").tokens.input).toMatchObject({ sum: 7 });
  });

  // Requirement "exclude a refunded call from switch positions".
  // Writer: `role dispatch`, then `role set-model`, which records no event.
  test("places a logged switch after the charged turns", () => {
    const calls = [
      ...refused("worker", 1, 1, null),
      invocation("worker", 1, 3, claude({ input: 1 }, undefined, "claude-fable-5-2")),
      result("worker", 1, 4),
    ];
    const { run: label } = report([source(calls)]).loops[0];
    const log = logLines({
      type: "run",
      run: label,
      switches: [{ atStep: 0, toModel: "claude-fable-5-2" }],
    });
    const built = report([source(calls)], log);
    expect(built.loops[0].route).toEqual(["unknown:claude-opus-5-6", "claude:claude-fable-5-2"]);
    expect(built.loops[0].switches).toMatchObject([{ stepsBefore: 0, stepsAfter: 1 }]);
  });

  // Requirement "exclude a refunded call from switch positions", in a headless loop, whose turn
  // count comes from the invocations.
  // Writer: the refused first turn of the runtime, and the operator, in the experiment log.
  test("places a headless logged switch after a refunded call", () => {
    const refusal = { status: "error", refusedModel: "claude-opus-5-6", report: null, error: "no" };
    const data = run([
      action("run_worker", 0, 1),
      invocation("worker", 1, 2, claude({ input: 10 }, { input: 10 }), { status: "error" }),
      result("worker", 0, 3, refusal),
      ...childTurn("worker", 1, 10, claude({ input: 25 }, { input: 25 })),
      action("finish", 1, 20),
      gate(21),
    ]);
    const label = report([source(data)]).loops[0].run;
    const switches = [{ atStep: 0, toModel: "claude-fable-5-2" }];
    const built = report([source(data)], logLines({ type: "run", run: label, switches }));
    expect(knownInput(built.consumption.loops.byModel)).toBe(35);
    expect(built.context.replacements.modelOrCliChange).toBe(1);
  });
});

describe("session reset at a logged switch", () => {
  /** A failed first turn of a Codex thread, a logged model change, and a second turn. */
  const switched = (role, failure, refund = false) => {
    const events = [
      invocation(role, 1, 1, codex(3, 0, 1), { status: "error" }),
      result(role, refund ? 0 : 1, 2, {
        status: "error",
        report: null,
        error: "failed",
        ...failure,
      }),
      invocation(role, refund ? 1 : 2, 3, codex(12, 0, 2)),
      result(role, refund ? 1 : 2, 4),
    ];
    const { run: label } = report([source(events)]).loops[0];
    const log = logLines({
      type: "run",
      run: label,
      switches: [{ role, atStep: refund ? 0 : 1, toModel: "gpt-6-sol" }],
    });
    const built = report([source(events)], log);
    return built.consumption.loops.byModel;
  };
  // Requirement "the recorded failure class with the logged switch proves the reset".
  // Writer: the failed-turn result of `role dispatch`, then `role set-model`.
  test.each([
    ["worker", { quotaExhausted: true }],
    ["worker", { transient: "no-route" }],
    ["reviewer", { refusal: "provider-safety" }],
  ])("counts the new thread of the %s after %o", (role, failure) => {
    expect(knownInput(switched(role, failure))).toBe(15);
  });

  // Requirement "a CLI change starts a new session", also before the first successful turn.
  // Writer: the refused first turn of `role dispatch`, then `role set-model` with another CLI.
  test("counts the whole new session after a CLI change", () => {
    const events = [
      invocation("worker", 1, 1, codex(3, 0, 1), { status: "error" }),
      result("worker", 0, 2, {
        status: "error",
        refusedModel: "gpt-6.2-sol",
        report: null,
        error: "refused",
      }),
      invocation("worker", 1, 3, claude({ input: 12 }, { input: 12 })),
      result("worker", 1, 4),
    ];
    const built = report([source(events)]);
    expect(knownInput(built.consumption.loops.byModel)).toBe(15);
    expect(built.context.replacements.modelOrCliChange).toBe(1);
  });

  // Requirement "an initial model refusal that keeps its session stays a continuation".
  // Writer: the refused first turn of `role dispatch`, then `role set-model`.
  test("keeps the thread after an initial model refusal", () => {
    expect(knownInput(switched("worker", { refusedModel: "gpt-6.2-sol" }, true))).toBe(12);
  });
});

describe("logged switches", () => {
  const timedOut = { status: "error", timedOut: true, report: null, error: "timeout" };
  const promoted = () => {
    const events = [timedOut, timedOut, {}].flatMap((fields, index) =>
      childTurn("worker", index + 1, index * 10 + 1, claude({ input: 1 }), fields),
    );
    const changes = {};
    recordModelChange(changes, "worker", "claude-sonnet-5-6", "claude-opus-5-6", at(15));
    return run([...events, action("finish", 3, 40), gate(41)], changes);
  };
  const listed = (switches, extra = {}) =>
    report(
      [source(promoted(), meta(1))],
      logLines({ type: "run", batch: "b1", issue: 1, switches, ...extra }),
    );

  // Requirement "match on role, step, and target", so a shared step or a shared target drops no
  // entry.
  // Writer: the timeout promotion of `src/runtime.mjs`, and the operator, in the experiment log.
  test.each([
    ["step", { atStep: 2, cause: "stall", toModel: "claude-fable-5-2" }],
    ["step and model", { atStep: 2, cause: "stall", toModel: "claude-opus-5-6", toCli: "codex" }],
    ["target", { atStep: 3, cause: "stall", toModel: "claude-opus-5-6" }],
  ])("keeps a logged switch that shares only its %s", (_shared, entry) => {
    const built = listed([entry]);
    expect(built.loops[0].switches.map((item) => item.cause).sort()).toEqual([
      "stall",
      "timeout-promotion",
    ]);
    expect(built.coverage.unmatchedSwitchRecords).toBe(1);
  });

  // Requirement "the most exact entry joins the recorded change".
  // Writer: the operator, in the experiment log.
  test("joins the entry that names the target before one that does not", () => {
    const entries = [
      { atStep: 2, cause: "availability" },
      { atStep: 2, cause: "stall", trigger: "quota", toModel: "claude-opus-5-6" },
    ];
    const [recorded, extra] = listed(entries).loops[0].switches;
    expect(recorded).toMatchObject({ toModel: "claude-opus-5-6" });
    expect(extra).toMatchObject({ cause: "availability", toModel: "unknown" });
  });

  // Requirement "keep each distinct switch once, and flag entries that disagree".
  // Writer: the operator, in the experiment log.
  test("lists a repeated entry once and flags a disagreement", () => {
    const entry = { atStep: 9, cause: "stall" };
    const same = listed([entry, entry]);
    expect(same.loops[0].switches).toHaveLength(2);
    expect(same.coverage.unmatchedSwitchRecords).toBe(1);
    const differs = listed([entry, { ...entry, cause: "availability" }]);
    expect(differs.loops[0].switches).toHaveLength(2);
    expect(differs.coverage.logConflicts).toHaveLength(1);
  });

  // Requirement "match on the attempt where the log gives it".
  // Writer: the operator, in the experiment log.
  test("matches an entry by its attempt", () => {
    const entry = { atStep: 2, toModel: "claude-opus-5-6" };
    expect(listed([{ ...entry, attempt: 1 }]).loops[0].switches).toHaveLength(1);
    expect(listed([{ ...entry, attempt: 2 }]).loops[0].switches).toHaveLength(2);
  });

  // Requirement "a logged switch is the normal source of an interactive loop".
  // Writer: `role dispatch` events, and the operator, in the experiment log.
  test("reports no unmatched switch for an interactive loop", () => {
    const events = [invocation("worker", 1, 1, claude({ input: 1 })), result("worker", 1, 2)];
    const { run: label } = report([source(events)]).loops[0];
    const log = logLines({
      type: "run",
      run: label,
      switches: [{ atStep: 1, toModel: "claude-opus-5-6" }],
    });
    const built = report([source(events)], log);
    expect(built.loops[0].switches).toHaveLength(1);
    expect(built.coverage.unmatchedSwitchRecords).toBe(0);
  });

  // Requirement "apply the boundary of each logged switch before normalization", also in a
  // headless loop whose change record a rewrite dropped.
  // Writer: `src/cli.mjs`, which drops the change records of earlier runs, and the operator.
  test("starts a new session at a logged switch of a headless loop", () => {
    const full = run([
      ...childTurn("worker", 1, 1, codex(3, 0, 1)),
      ...childTurn("worker", 2, 10, codex(12, 0, 2)),
      action("finish", 2, 20),
      gate(21),
    ]);
    full.roles.worker.kind = "codex";
    const log = logLines({
      type: "run",
      batch: "b1",
      issue: 1,
      switches: [{ atStep: 1, toModel: "gpt-6-sol" }],
    });
    const built = report([source(full, meta(1))], log);
    expect(knownInput(built.consumption.loops.byModel)).toBe(15);
  });
});
