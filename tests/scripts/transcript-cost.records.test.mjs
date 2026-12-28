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

/** The file that the runtime writes before a child starts: exit 1 and no error. */
const checkpoint = (data, length) => ({
  ...structuredClone(data),
  events: data.events.slice(0, length),
  exitCode: 1,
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
      ...accept(2, 31),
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
      issuesAccepted: { sum: 1, partial: true, known: 1, total: 2 },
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

  // Requirement "exclude a refunded call from switch positions", when no later call takes its step.
  // Writer: `role dispatch`, with a refused first reviewer turn as the last dispatch.
  test("counts no turn after a switch for a refunded last call", () => {
    const calls = [
      invocation("worker", 1, 1, claude({ input: 1 })),
      result("worker", 1, 2),
      ...refused("reviewer", 2, 3, claude({ input: 7 }, undefined, "claude-opus-5-6")),
    ];
    const { run: label } = report([source(calls)]).loops[0];
    const switches = [{ atStep: 1, role: "reviewer", toModel: "claude-fable-5-2" }];
    const built = report([source(calls)], logLines({ type: "run", run: label, switches }));
    expect(built.loops[0].switches).toMatchObject([{ stepsBefore: 1, stepsAfter: 0 }]);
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

  // Requirement "in a headless loop the log changes no counter baseline", also when a rewrite
  // dropped the change record.
  // Writer: `src/cli.mjs`, which drops the change records of earlier runs, and the operator.
  test("keeps the counter baseline at a logged switch of a headless loop", () => {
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
    expect(knownInput(built.consumption.loops.byModel)).toBe(12);
  });
});

describe("a log entry of a headless loop", () => {
  const turn = (step, seconds, total, name) =>
    childTurn("worker", step, seconds, claude({ input: 1 }, { input: total }, name));
  // The automatic fallback of the runtime after two worker turns.
  const promoted = () => {
    const changes = {};
    recordModelChange(changes, "worker", "claude-opus-5-6", "claude-sonnet-5-6", at(15));
    const timedOut = { status: "error", timedOut: true, report: null };
    return run(
      [
        ...childTurn("worker", 1, 1, null, timedOut),
        ...childTurn("worker", 2, 10, null, timedOut),
        ...turn(3, 20, 1, "claude-sonnet-5-6"),
        action("finish", 3, 30),
        gate(31),
      ],
      changes,
    );
  };
  // What a logged switch may change: the switch list, the routing, and the log conflicts.
  const figures = (built) => ({
    ...built,
    routing: null,
    loops: built.loops.map((loop) => ({ ...loop, switches: null })),
    coverage: { ...built.coverage, logConflicts: null, unmatchedSwitchRecords: null },
  });

  // Requirement "each token, cost, replacement, step, and invocation figure is equal with and
  // without the log".
  // Writer: the timeout promotion of `src/runtime.mjs`, and the operator, in the experiment log.
  test.each([
    ["a matching entry", { atStep: 2, toModel: "claude-sonnet-5-6" }],
    ["a wrong step", { atStep: 1, toModel: "claude-sonnet-5-6" }],
    ["a wrong target", { atStep: 2, toModel: "claude-haiku-5-5", toCli: "codex" }],
    ["a wrong attempt", { atStep: 2, attempt: 2, toModel: "claude-sonnet-5-6" }],
  ])("leaves every figure as recorded for %s", (_name, entry) => {
    const sources = [source(promoted(), meta(1))];
    const log = logLines({ type: "run", batch: "b1", issue: 1, switches: [entry] });
    const built = report(sources, log);
    expect(figures(built)).toEqual(figures(report(sources)));
    expect(built.loops[0].switches).toContainEqual(
      expect.objectContaining({ stepsBefore: 2, stepsAfter: 1 }),
    );
  });
});

describe("a logged switch and a call with no recorded model", () => {
  // Requirement "the log never changes the model of an invocation that the transcript records".
  // Writer: a role with no `--model`, `src/cli.mjs`.
  test("leaves the model of the call unknown", () => {
    const events = [
      ...childTurn("worker", 1, 1, codex(3, 0, 1)),
      ...childTurn("worker", 2, 10, codex(6, 0, 2)),
      action("finish", 2, 20),
      gate(21),
    ];
    const data = run(events);
    data.roles.worker = { kind: "codex", sessionId: "s" };
    const sources = [source(data, meta(1))];
    const switches = [{ atStep: 1, toModel: "gpt-6.2-sol" }];
    const log = logLines({ type: "run", batch: "b1", issue: 1, switches });
    expect(report(sources, log).consumption).toEqual(report(sources).consumption);
  });
});

describe("the attempt selector of a log entry", () => {
  // Requirement "accept positive integers only".
  // Writer: the operator, in the experiment log.
  test("refuses attempt zero", () => {
    const entry = { type: "run", run: "r", switches: [{ atStep: 1, attempt: 0 }] };
    expect(() => logLines(entry)).toThrow(/log line 1/);
  });

  // Requirement "use the selector to find the attempt", in an interactive loop, where the log
  // states the boundary.
  // Writer: `role dispatch`, and the operator, in the experiment log.
  test.each([
    [1, 15, 0],
    [2, 12, 1],
  ])("applies an interactive switch of attempt %s", (attempt, input, conflicts) => {
    const events = [
      invocation("worker", 1, 1, codex(3, 0, 1)),
      result("worker", 1, 2),
      invocation("worker", 2, 3, codex(12, 0, 2)),
      result("worker", 2, 4),
    ];
    const { run: label } = report([source(events)]).loops[0];
    const switches = [{ atStep: 1, attempt, toModel: "gpt-6-sol" }];
    const built = report([source(events)], logLines({ type: "run", run: label, switches }));
    expect(knownInput(built.consumption.loops.byModel)).toBe(input);
    expect(built.coverage.logConflicts).toHaveLength(conflicts);
  });
});

describe("a change that a rewrite dropped", () => {
  const worker = (step, seconds, total, extra = {}) => [
    action("run_worker", step - 1, seconds),
    invocation("worker", step, seconds + 1, codex(total, 0, step)),
    result("worker", step, seconds + 2, extra),
  ];
  const carried = (seconds) => ({
    type: "continued",
    earlier: { exitCode: 1, error: "aborted", maxSteps: 10 },
    at: at(seconds),
  });
  // The first run ends on a refused model, so the continuation can run another model.
  const first = () =>
    worker(1, 1, 10, { status: "error", refusedModel: "gpt-6.2-sol", report: null });
  const second = () => [...first(), carried(8), ...worker(2, 10, 25)];
  const third = () => [...second(), carried(18), ...worker(3, 20, 30), action("finish", 3, 30)];
  const file = (events, session, exitCode = 0, record = {}) => {
    const data = run([...events, gate(31)], {
      exitCode,
      error: exitCode === 0 ? null : "aborted",
    });
    Object.assign(data.roles.worker, { kind: "codex", sessionId: session, ...record });
    return source(data, meta(1, 3));
  };

  // Requirement "with no record and no session identity, the affected baseline is unknown".
  // Writer: `src/cli.mjs`, which drops the change records of earlier runs.
  test("leaves the baseline after it unknown", () => {
    const built = report([file(third(), "b")]);
    expect(knownInput(built.consumption.loops.byModel)).toBe(15);
    expect(built.coverage.missingBaselines).toBe(1);
    // Nothing proves whether that turn replaced the session.
    expect(built.context.replacements.modelOrCliChange).toMatchObject({ partial: true });
  });

  // Requirement "a new recorded session identity still gives the boundary", and an equal one
  // proves the continuation.
  // Writer: each run of one loop, copied before the next run rewrites the file.
  test.each([
    ["a new", "b", 40, 1],
    ["the same", "a", 30, 0],
  ])("reads the counters across %s session", (_name, later, input, replaced) => {
    const built = report([file(first(), "a", 1), file(second(), later, 1), file(third(), later)]);
    expect(knownInput(built.consumption.loops.byModel)).toBe(input);
    expect(built.coverage.missingBaselines).toBe(0);
    expect(built.context.replacements.modelOrCliChange).toBe(replaced);
  });

  // Requirement "a session identity proves a boundary only for the call that it names".
  // Writer: `src/runtime.mjs`, whose file holds one session id for each role: that of the last
  // call, or of a turn that has not confirmed it.
  test.each([
    ["a later call of the run", worker(3, 13, 28), {}],
    ["a turn in progress", [], { sessionUnconfirmed: true }],
  ])("leaves the baseline unknown when the file names %s", (_name, more, record) => {
    const middle = [...second(), ...more];
    const step = more.length === 0 ? 3 : 4;
    const last = [...middle, carried(18), ...worker(step, 20, 30), action("finish", step, 30)];
    const built = report([file(first(), "a", 1), file(middle, "b", 1, record), file(last, "b")]);
    expect(knownInput(built.consumption.loops.byModel)).toBe(15);
    expect(built.coverage.missingBaselines).toBe(1);
  });

  // Requirement "a change with no record also follows a worker timeout promotion".
  // Writer: the timeout promotion of `src/runtime.mjs`, whose record a continuation drops.
  test("leaves the baseline unknown after two timed-out worker turns", () => {
    const timedOut = { status: "error", timedOut: true, report: null };
    const events = [
      ...worker(1, 1, 10, timedOut),
      ...worker(2, 4, 20, timedOut),
      carried(8),
      ...worker(3, 10, 25),
      carried(18),
      ...worker(4, 20, 30),
      action("finish", 4, 30),
    ];
    const built = report([file(events, "b")]);
    expect(knownInput(built.consumption.loops.byModel)).toBe(25);
    expect(built.coverage.missingBaselines).toBe(1);
  });
});
