// Behavior tests of how scripts/transcript-cost.mjs reads an event field that no writer recorded.
import { describe, expect, test } from "vite-plus/test";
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
  source,
} from "./transcript-cost-fixtures.mjs";

const SIZE = { contextTokens: 10 };
const worker = (step, seconds, input, total, extra = {}) =>
  invocation("worker", step, seconds, claude({ input }, { input: total }), { ...SIZE, ...extra });

// One complete loop: a context-limit failure, a compaction, a quota switch, and a zero-read turn
// that writes the cache.
const loop = () => {
  const events = [
    invocation("orchestrator", 0, 1, claude({ input: 1 }), SIZE),
    action("run_worker", 0, 2),
    worker(1, 3, 1, 1, { status: "error" }),
    result("worker", 1, 4, { status: "error", errorKind: "context-limit", report: null }),
    action("run_worker", 1, 5),
    worker(2, 6, 2, 3, { conversationCompacted: true }),
    result("worker", 2, 7, { status: "error", quotaExhausted: true, report: null }),
    action("run_worker", 2, 9),
    invocation("worker", 3, 10, claude({ input: 1, w5: 5 }, { input: 1, w5: 5 }), SIZE),
    result("worker", 3, 11),
    action("run_reviewer", 3, 12),
    invocation("reviewer", 4, 13, codex(1, 0, 1), { contextTokens: null }),
    result("reviewer", 4, 14, { verdict: "accept" }),
    action("finish", 4, 15),
    gate(16),
  ];
  const changes = [{ role: "worker", from: "claude-opus-5-6", to: "claude-sonnet-5-6", at: at(8) }];
  return structuredClone(headless(events, { modelChanges: changes }));
};

const build = (data) => report([source(data, meta(1))]);

/** The loop without a field, as a writer from before that field wrote it. */
const without = (...fields) => {
  const data = loop();
  for (const event of data.events) {
    for (const field of fields) {
      delete event[field];
      if (event.result) delete event.result[field];
    }
  }
  return data;
};

const at1 = (value, path) => path.split(".").reduce((held, key) => held?.[key], value);
const without1 = (built, paths) => {
  const copy = structuredClone(built);
  for (const path of paths) {
    const keys = path.split(".");
    delete keys.slice(0, -1).reduce((held, key) => held?.[key], copy)?.[keys.at(-1)];
  }
  return copy;
};

// A pseudonym is a hash of file content, so a removed field changes it and the order of the rows.
const nameless = (value) => JSON.stringify(value).replaceAll(/(run|session)-[0-9a-f]+/g, "$1");
const steady = (built) =>
  JSON.parse(nameless(built), (_key, value) =>
    Array.isArray(value) && value[0]?.session
      ? value.toSorted((a, b) => nameless(a).localeCompare(nameless(b)))
      : value,
  );

const unsure = (value) => value === "unavailable" || value === "unknown" || value?.partial === true;

const ROLE_PATHS = (field, roles = ["orchestrator", "worker", "reviewer"]) =>
  roles.map((role) => `context.roles.${role}.${field}`);

describe("a field that the writer of a transcript did not record", () => {
  const base = build(loop());

  // Requirement "the complete loop states each figure". The rows below depend on it.
  test("states each figure of the complete loop", () => {
    expect(base.context.roles.worker).toMatchObject({
      contextKnown: 3,
      contextTokensPeak: 10,
      compactions: 1,
      compactionObservable: 3,
      promptBytes: 300,
    });
    expect(base.context.replacements.contextLimit).toBe(1);
    expect(base.idle.worker.zeroReadResumed).toBe(0);
    expect(base.loops[0].switches[0]).toMatchObject({ cause: "availability", trigger: "quota" });
  });

  // Requirement "an absent field gives unavailable or partial, and no other figure changes".
  // Writer: each writer from before the field.
  test.each([
    ["promptBytes", ["promptBytes"], ROLE_PATHS("promptBytes")],
    [
      "contextTokens",
      ["contextTokens"],
      [
        ...ROLE_PATHS("contextKnown", ["orchestrator", "worker"]),
        ...ROLE_PATHS("contextTokensPeak", ["orchestrator", "worker"]),
        ...ROLE_PATHS("contextTokensMedian", ["orchestrator", "worker"]),
        "context.replacements.contextLimit",
      ],
    ],
    [
      "conversationCompacted",
      ["conversationCompacted"],
      [...ROLE_PATHS("compactions"), ...ROLE_PATHS("compactionObservable")],
    ],
    [
      "acceptedSinceWorker",
      ["acceptedSinceWorker"],
      [
        "loops.0.accepted",
        "totals.issuesAccepted",
        "totals.reviewerTurnsPerAcceptedIssue",
        "totals.partial",
      ],
    ],
    [
      "verdict",
      ["verdict"],
      [
        "totals.reviewerAccepts",
        "totals.validRejects",
        "totals.reviewerTurnsWithoutVerdict",
        "loops.0.validRejects",
      ],
    ],
    [
      "usage",
      ["usage"],
      [
        "consumption",
        "perCompletedIssue",
        "loops.0.costUsd",
        "groups",
        "coverage.invocations",
        "coverage.missingBaselines",
      ],
    ],
    [
      "quotaExhausted",
      ["quotaExhausted"],
      [
        "loops.0.switches.0.cause",
        "loops.0.switches.0.trigger",
        "routing.switchesByCause",
        "routing.completionsWithAvailabilityChangeOnly",
        "routing.completionsWithNoCapabilityChange",
        "routing.completionsWithUnknownChange",
      ],
    ],
  ])("marks what %s states and nothing else", (_name, fields, paths) => {
    const built = build(without(...fields));
    expect(steady(without1(built, paths))).toEqual(steady(without1(base, paths)));
    for (const path of paths) expect(at1(built, path), path).not.toEqual(at1(base, path));
  });

  // Requirement "a known subtotal carries the partial mark and the known count".
  // Writer: a transcript from before `ff7b56a0` that a later run continued.
  test("shows a mixed subtotal with its known count", () => {
    const data = loop();
    for (const event of data.events.slice(0, 3)) {
      delete event.promptBytes;
      delete event.contextTokens;
    }
    const built = build(data);
    expect(built.context.roles.worker).toMatchObject({
      contextKnown: 2,
      contextTokensPeak: { value: 10, partial: true },
      contextTokensMedian: { value: 10, partial: true },
      promptBytes: { sum: 200, partial: true, known: 2, total: 3 },
    });
    expect(built.context.replacements.contextLimit).toMatchObject({ partial: true });
  });

  // Requirement "absent telemetry never reads as zero".
  // Writer: a run from before `ff7b56a0`.
  test("shows the telemetry of an older run as unavailable", () => {
    const built = build(without("promptBytes", "contextTokens", "conversationCompacted"));
    expect(built.context.roles.worker).toMatchObject({
      contextKnown: 0,
      contextTokensPeak: "unavailable",
      compactions: "unavailable",
      compactionObservable: 0,
      promptBytes: "unavailable",
    });
    expect(built.context.replacements.contextLimit).toBe("unavailable");
  });

  // Requirement "an absent usage leaves each zero-read figure unknown".
  // Writer: a failed turn, which records no usage.
  test("marks the zero-read figures of a turn with no usage", () => {
    const data = loop();
    for (const event of data.events) delete event.usage;
    // Without the model change, the third worker turn resumes the second.
    delete data.modelChanges;
    const { worker: idle } = build(data).idle;
    expect(unsure(idle.zeroReadResumed)).toBe(true);
    expect(unsure(idle.suspectedExpiry.count)).toBe(true);
  });

  // Requirement "a failed turn states no verdict, so its absent field is no gap".
  // Writer: the error result of `src/runtime.mjs`.
  test("keeps the verdict counts complete after a failed reviewer turn", () => {
    const events = [
      action("run_reviewer", 0, 1),
      invocation("reviewer", 1, 2, codex(1, 0, 1), { status: "error" }),
      result("reviewer", 1, 3, { status: "error", report: null }),
    ];
    const { totals } = build(headless(events, { exitCode: 1, error: "failed" }));
    expect(totals).toMatchObject({ reviewerAccepts: 0, validRejects: 0 });
  });

  // Requirement "a suspected expiry needs a recorded compaction signal".
  // Writer: a run from before the compaction signal, `3a00debb`.
  test("leaves a suspected expiry unknown with no compaction signal", () => {
    const data = without("conversationCompacted");
    data.events[8].usage = claude({ input: 1, w5: 5 }, { input: 4, w5: 5 });
    data.events[11].usage = codex(1, 0, 1);
    delete data.modelChanges;
    const { worker: idle } = build(data).idle;
    expect(idle.zeroReadResumed).toBeGreaterThan(0);
    expect(idle.suspectedExpiry.count).toBe("unavailable");
  });
});

describe("a recorded compaction of a call with an unknown CLI", () => {
  // A `role dispatch` Codex turn that compacts and then fails records no usage.
  const failed = (step, seconds) => [
    invocation("worker", step, seconds, null, {
      status: "error",
      conversationCompacted: true,
    }),
    result("worker", step, seconds + 1, { status: "error", report: null }),
  ];

  // Requirement "an explicit recorded value counts, whatever the CLI attribution".
  // Writer: `src/agents/codex.mjs`, `src/child-turn.mjs`, and `src/role/dispatch.mjs`.
  test("counts it, and rules out a suspected expiry of that turn", () => {
    const { context, idle } = report([source([...failed(1, 1), ...failed(2, 10)])]);
    expect(context.roles.worker).toMatchObject({ compactions: 2, compactionObservable: 2 });
    expect(idle.worker.suspectedExpiry.count).toBe(0);
  });

  // Requirement "a call with no evidence stays unknown".
  // Writer: the same, for a failed turn that did not compact.
  test("leaves a call with no evidence unknown", () => {
    const events = [
      ...failed(1, 1),
      invocation("worker", 2, 10, null, { status: "error" }),
      result("worker", 2, 11, { status: "error", report: null }),
    ];
    const { context, idle } = report([source(events)]);
    expect(context.roles.worker).toMatchObject({
      compactions: { sum: 1, partial: true, known: 1, total: 2 },
      compactionObservable: 1,
    });
    expect(idle.worker.suspectedExpiry.count).toBe("unavailable");
  });
});

// Requirement "an incomplete compaction check is not a negative result" (#2720 with #2737).
// Usefulness: another call of the run records the signal, which no other test joins with a failed check.
// Writer: `src/agents/opencode.mjs` and `src/child-turn.mjs`.
test("leaves a call with an incomplete compaction check unknown", () => {
  const events = [
    invocation("worker", 1, 1, claude({ input: 10 }), { conversationCompacted: true }),
    result("worker", 1, 2),
    invocation("worker", 2, 10, claude({ input: 10 }), { compactionUnknown: true }),
    result("worker", 2, 11),
    invocation("worker", 3, 20, claude({ input: 10 })),
    result("worker", 3, 21),
  ];
  const { context } = report([source(headless(events))]);
  expect(context.roles.worker).toMatchObject({
    compactions: { sum: 1, partial: true, known: 2, total: 3 },
    compactionObservable: 2,
  });
});

// One complete `role dispatch` file: each optional field that this writer records, and a logged
// switch for quota before the third worker turn.
const dispatched = () => {
  const turn = (role, step, usage, extra, fields = {}) => [
    invocation(role, step, step * 10, usage, { ...SIZE, ...extra }),
    result(role, step, step * 10 + 1, fields),
  ];
  const failed = { status: "error", report: null };
  return structuredClone([
    ...turn(
      "worker",
      1,
      claude({ input: 1 }),
      { status: "error" },
      {
        ...failed,
        errorKind: "context-limit",
      },
    ),
    ...turn(
      "worker",
      2,
      claude({ input: 2 }, { input: 3 }),
      { status: "error", conversationCompacted: true },
      { ...failed, quotaExhausted: true },
    ),
    ...turn("worker", 3, claude({ input: 1, w5: 5 }, { input: 1, w5: 5 }), {}),
    ...turn(
      "worker",
      4,
      claude({ input: 1 }, { input: 2, w5: 5 }),
      { status: "error" },
      {
        ...failed,
        refusedModel: "claude-opus-5-6",
        transient: "no-route",
        mainWorkTreeChanged: ["src/a.mjs"],
      },
    ),
    ...turn(
      "reviewer",
      5,
      codex(1, 0, 1),
      { status: "error" },
      {
        ...failed,
        refusal: "provider-safety",
      },
    ),
    ...turn("reviewer", 6, codex(2, 0, 2), {}, { verdict: "accept" }),
  ]);
};

describe("a field that the writer of a `role dispatch` file did not record", () => {
  const build = (events) => {
    const { run } = report([source(events)]).loops[0];
    const switches = [
      { atStep: 2, toModel: "claude-sonnet-5-6", cause: "availability", trigger: "quota" },
    ];
    const record = { type: "run", run, issue: 1, outcome: "finished", switches };
    return report([source(events)], logLines(record));
  };
  const omit = (...fields) => {
    const events = dispatched();
    for (const event of events) {
      for (const field of fields) {
        delete event[field];
        if (event.result) delete event.result[field];
      }
    }
    return events;
  };
  const base = build(dispatched());

  // Requirement "the complete file states each figure". The rows below depend on it.
  test("states each figure of the complete file", () => {
    expect(base.loops[0]).toMatchObject({ accepted: true, outcome: "finished" });
    expect(base.context.roles.worker).toMatchObject({ compactions: 1, contextKnown: 4 });
    expect(base.context.replacements).toMatchObject({ contextLimit: 1, modelOrCliChange: 1 });
  });

  // Requirement "an absent field gives unavailable or partial, and no other figure changes". A
  // field that also drives a session rule changes the token reading, as the runtime of a writer
  // with no such field did.
  // Writer: each `role dispatch` from before the field.
  test.each([
    ["promptBytes", ["promptBytes"], ROLE_PATHS("promptBytes", ["worker", "reviewer"])],
    [
      "contextTokens",
      ["contextTokens"],
      [
        ...ROLE_PATHS("contextKnown", ["worker", "reviewer"]),
        ...ROLE_PATHS("contextTokensPeak", ["worker", "reviewer"]),
        ...ROLE_PATHS("contextTokensMedian", ["worker", "reviewer"]),
        "context.replacements.contextLimit",
      ],
    ],
    [
      "errorKind",
      ["errorKind"],
      [
        "consumption",
        "perCompletedIssue",
        "groups",
        "coverage.invocations",
        "coverage.missingBaselines",
        "loops.0.costUsd",
        "context.replacements.contextLimit",
        "idle.worker",
      ],
    ],
    [
      "conversationCompacted",
      ["conversationCompacted"],
      [
        ...ROLE_PATHS("compactions", ["worker", "reviewer"]),
        ...ROLE_PATHS("compactionObservable", ["worker", "reviewer"]),
      ],
    ],
    [
      "verdict",
      ["verdict"],
      [
        "loops.0.accepted",
        "loops.0.validRejects",
        "totals.issuesAccepted",
        "totals.reviewerAccepts",
        "totals.validRejects",
        "totals.reviewerTurnsWithoutVerdict",
        "totals.reviewerTurnsPerAcceptedIssue",
        "totals.partial",
      ],
    ],
    [
      "usage",
      ["usage"],
      [
        "consumption",
        "perCompletedIssue",
        "loops.0.costUsd",
        "loops.0.route",
        "loops.0.initialWorker",
        "groups",
        "coverage.invocations",
        "coverage.missingBaselines",
        ...ROLE_PATHS("compactions", ["worker", "reviewer"]),
        ...ROLE_PATHS("compactionObservable", ["worker", "reviewer"]),
        "idle.worker.zeroReadResumed",
        "idle.worker.suspectedExpiry.count",
        "idle.reviewer.zeroReadResumed",
        "idle.reviewer.suspectedExpiry.count",
      ],
    ],
    [
      "quotaExhausted",
      ["quotaExhausted"],
      [
        "consumption",
        "perCompletedIssue",
        "groups",
        "coverage.invocations",
        "loops.0.costUsd",
        "context.replacements.counterBreak",
        "context.replacements.modelOrCliChange",
      ],
    ],
    ["refusedModel", ["refusedModel"], ["loops.0.route", "coverage.logConflicts"]],
    ["refusal", ["refusal"], []],
    ["transient", ["transient"], []],
    ["mainWorkTreeChanged", ["mainWorkTreeChanged"], []],
  ])("changes only what %s states", (_name, fields, paths) => {
    const built = build(omit(...fields));
    expect(steady(without1(built, paths))).toEqual(steady(without1(base, paths)));
    for (const path of paths) expect(at1(built, path), path).not.toEqual(at1(base, path));
  });
});
