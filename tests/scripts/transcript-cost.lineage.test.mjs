// Behavior tests of how scripts/transcript-cost.mjs joins files, keeps the metadata of each run, and
// reads owner switches. The earlier runs are carried, restored, and changed by the runtime writers.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { buildReport, readInputs } from "../../scripts/transcript-cost.mjs";
import { recordModelChange } from "../../src/lib/change-records.mjs";
import {
  carryEarlierEvents,
  restoreSessions,
  stoppedTurnEvents,
} from "../../src/lib/continuation.mjs";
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

let dir;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "transcript-cost-lineage-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The roles of a run, with session ids and any changed field. */
const rolesWith = (changes = {}) =>
  Object.fromEntries(
    Object.entries(structuredClone(ROLES)).map(([role, record]) => [
      role,
      { ...record, sessionId: `${role}-session`, ...changes[role] },
    ]),
  );

/**
 * A `--continue-from` run of `earlier`, built as the CLI builds it. `restoreSessions` copies the
 * session ids and records an allowed change. A rewrite of the same file carries the events.
 */
function continued(earlier, events, { roles = {}, sameFile = true, from, ...extra } = {}) {
  const next = rolesWith(roles);
  for (const record of Object.values(next)) record.sessionId = null;
  const changes = restoreSessions(next, earlier, earlier.cwd) ?? {};
  for (const record of Object.values(next)) record.sessionId ??= `new-${record.kind}-session`;
  const carried = [];
  if (sameFile) {
    carryEarlierEvents(carried, earlier);
    // The writer stamps the current time, and the fixtures keep their own times.
    carried.at(-1).at = events[0].at;
  }
  for (const change of [...(changes.modelChanges ?? []), ...(changes.cliChanges ?? [])]) {
    change.at = events[0].at;
  }
  return headless([...carried, ...events], {
    roles: next,
    options: { continueFrom: from ?? "/runs/run.json" },
    ...changes,
    ...extra,
  });
}

/** A run that the orchestrator aborted after `events`, which opens a continuation. */
const aborted = (events, seconds, extra = {}) =>
  headless([...events, action("abort", 9, seconds), gate(seconds + 1)], {
    roles: rolesWith(),
    exitCode: 1,
    error: "aborted",
    ...extra,
  });

const childTurn = (role, step, seconds, usage, fields = {}) => [
  action(`run_${role}`, step - 1, seconds),
  invocation(role, step, seconds + 1, usage, fields.status ? { status: fields.status } : {}),
  result(role, step, seconds + 2, fields),
];

const finish = (step, seconds) => [action("finish", step, seconds), gate(seconds + 1)];

/** Writes each run to its own file and reads them as the script does. */
async function reportFiles(runs) {
  const paths = [];
  for (const [name, data] of Object.entries(runs)) {
    paths.push(join(dir, name));
    await writeFile(join(dir, name), JSON.stringify(data, null, 2));
  }
  const read = await readInputs(paths);
  return buildReport({ sources: read.sources, log: [], badLines: read.badLines });
}

describe("continuation into a separate file", () => {
  const first = () =>
    aborted(
      [
        ...childTurn("worker", 1, 1, claude({ input: 10 })),
        ...childTurn("reviewer", 2, 10, codex(100, 40, 10)),
      ],
      20,
    );
  const second = (from) =>
    continued(
      first(),
      [
        ...childTurn("worker", 1, 30, claude({ input: 5 }, { input: 15 })),
        ...childTurn("reviewer", 2, 40, codex(300, 120, 30)),
        ...finish(2, 50),
      ],
      { sameFile: false, from },
    );

  // Requirement "join on recorded predecessor links": the successor file holds no earlier event.
  // Only the link and the session ids give its counters a baseline. No other test has two files.
  // Writer: a `--continue-from` run of `src/cli.mjs` into a second transcript file.
  test("takes the baseline of a successor file from its predecessor", async () => {
    const built = await reportFiles({
      "a1.json": first(),
      "b1.json": second(join(dir, "a1.json")),
    });
    expect(built.totals).toMatchObject({ loops: 1, attempts: 2 });
    expect(model(built, "gpt-6.2-sol").tokens.input).toBe(180);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toBe(15);
    expect(built.idle.reviewer).toMatchObject({ firstTurns: 1, resumedTurns: 1 });
    expect(built.coverage.missingBaselines).toBe(0);
  });

  // Requirement "an absent predecessor gives an unknown baseline".
  // Writer: a `--continue-from` run of `src/cli.mjs` into a second transcript file.
  test("leaves the baseline unknown when the predecessor file is absent", async () => {
    const built = await reportFiles({ "b2.json": second(join(dir, "gone.json")) });
    expect(model(built, "gpt-6.2-sol").tokens.input).toBe("unavailable");
    expect(built.coverage).toMatchObject({ missingBaselines: 2, incompleteHistory: 1 });
  });

  // Requirement "then on recorded session identity": a moved predecessor still joins the loop, and
  // the successor still has no proven baseline.
  // Writer: a `--continue-from` run of `src/cli.mjs` into a second transcript file.
  test("joins by session id and keeps the baseline of a moved predecessor unknown", async () => {
    const built = await reportFiles({
      "moved.json": first(),
      "b3.json": second(join(dir, "gone.json")),
    });
    expect(built.totals.loops).toBe(1);
    expect(model(built, "gpt-6.2-sol").tokens.input).toMatchObject({ sum: 60, partial: true });
  });
});

describe("identity of events and inputs", () => {
  const failed = () =>
    headless([invocation("worker", 1, 1, null, { status: "error" }), action("abort", 1, 2)], {
      exitCode: 1,
    });

  // Requirement "scope the event identity to its issue": two issues of one batch can hold equal
  // events, and each keeps its own loop.
  // Writer: the batch transcripts of `src/batch/launch.mjs`.
  test("keeps two issues with equal failure events apart", () => {
    const built = report([source(failed(), meta(1)), source(failed(), meta(2))]);
    expect(built.totals).toMatchObject({ loops: 2, attempts: 2 });
    expect(built.coverage.invocations.total).toBe(2);
    expect(new Set(built.loops.map((loop) => loop.run)).size).toBe(2);
  });

  // Requirement "each permutation of the inputs gives an identical report", with a carried copy
  // whose reviewer changed CLI and effort.
  // Writer: `restoreSessions` and the carried events of `src/cli.mjs`.
  test("gives the same report for each order of the inputs", () => {
    const first = aborted(
      childTurn("reviewer", 1, 1, codex(100, 0, 1), {
        status: "error",
        refusal: "provider-safety",
        report: null,
        error: "refused",
      }),
      10,
    );
    const second = continued(
      first,
      [
        ...childTurn("reviewer", 1, 20, claude({ input: 3 }, undefined, "claude-opus-5-6")),
        ...finish(1, 30),
      ],
      { roles: { reviewer: { kind: "claude", model: "claude-opus-5-6", effort: "low" } } },
    );
    // The longer file without an issue holds the events of both issues, and joins the same one in
    // each order.
    const longer = headless([
      ...failed().events,
      ...childTurn("worker", 2, 5, claude({ input: 1 })),
    ]);
    const inputs = [
      source(first),
      source(second),
      source(failed(), meta(1)),
      source(failed(), meta(2)),
      source(longer),
    ];
    const orders = (items) =>
      items.length < 2
        ? [items]
        : items.flatMap((item, index) =>
            orders(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
          );
    const reports = orders(inputs).map((order) => JSON.stringify(report(order)));
    expect(new Set(reports).size).toBe(1);
    const runs = JSON.parse(reports[0]).loops.map((loop) => loop.run);
    expect(runs).toEqual(runs.toSorted());
    const groups = JSON.parse(reports[0]).groups.filter((group) => group.role === "reviewer");
    expect(groups.map((group) => [group.cli, group.model, group.effort]).sort()).toEqual([
      ["claude", "claude-opus-5-6", "low"],
      ["codex", "gpt-6.2-sol", "high"],
    ]);
  });
});

describe("a stopped worker result copied into another file", () => {
  const stopped = () => {
    const events = childTurn("worker", 1, 1, claude({ input: 10 }), {
      mainWorkTreeChanged: [".mcp.json"],
    });
    events.at(-1).mainWorkTreeStop = true;
    return headless(events, { roles: rolesWith(), exitCode: 1, error: "stopped" });
  };
  const next = (earlier) => {
    const run = continued(
      earlier,
      [...childTurn("reviewer", 1, 30, codex(100, 40, 10)), ...finish(1, 40)],
      { sameFile: false, from: "/runs/moved.json" },
    );
    return { ...run, events: [...stoppedTurnEvents(earlier), ...run.events] };
  };

  // Requirement "join attempts across resume without double counting" (#2737 with #2761).
  // Usefulness: the copy starts with a result, which no other lineage test covers.
  // Writer: `stoppedTurnEvents` of `src/cli.mjs`.
  test("counts one attempt for each run", () => {
    const first = stopped();
    const built = report([source(first), source(next(first))]);
    expect(built.totals).toMatchObject({ loops: 1, attempts: 2, workerTurns: 1, reviewerTurns: 1 });
    expect(built.coverage.incompleteHistory).toBe(0);
  });

  // Requirement "show incomplete coverage explicitly". Usefulness: without the stopped run, only
  // the copy shows that its usage is absent.
  test("reports an absent stopped run as incomplete history", () => {
    const built = report([source(next(stopped()))]);
    expect(built.coverage.incompleteHistory).toBe(1);
    expect(built.totals.workerTurns).not.toBe(1);
  });
});

describe("metadata of a carried run", () => {
  // Requirement "take each segment's metadata from that segment, else unknown". A second rewrite
  // drops the reviewer change record. The first run still ran Codex on an unrecorded model.
  // Writer: `restoreSessions` and the carried events of `src/cli.mjs`.
  test("shows an unrecorded earlier owner as unknown and never as the final owner", () => {
    const first = aborted(
      childTurn("reviewer", 1, 1, codex(100, 0, 1), {
        status: "error",
        refusal: "provider-safety",
        report: null,
        error: "refused",
      }),
      10,
    );
    const claudeReviewer = { kind: "claude", model: "claude-opus-5-6" };
    const second = continued(
      first,
      [
        ...childTurn("reviewer", 1, 20, claude({ input: 3 }, undefined, "claude-opus-5-6")),
        action("abort", 1, 25),
        gate(26),
      ],
      { roles: { reviewer: claudeReviewer }, exitCode: 1 },
    );
    const third = continued(second, [...finish(0, 40)], { roles: { reviewer: claudeReviewer } });
    const built = report([source(third, meta(1, 3))]);
    const reviewer = built.groups.filter((group) => group.role === "reviewer");
    expect(reviewer.map((group) => [group.cli, group.model, group.effort]).sort()).toEqual([
      ["claude", "claude-opus-5-6", "high"],
      ["codex", "unknown", "unknown"],
    ]);
  });

  // Requirement "a rewrite can drop a timeout promotion": the worker model before the second
  // timeout is unknown, and the routing outcome stays unknown.
  // Writer: the timeout promotion of `src/runtime.mjs`, then a rewrite by `src/cli.mjs`.
  test("shows the worker model before a possible lost promotion as unknown", () => {
    const timedOut = { status: "error", timedOut: true, report: null, error: "timeout" };
    const first = headless(
      [
        ...childTurn("worker", 1, 1, null, timedOut),
        ...childTurn("worker", 2, 10, null, timedOut),
        ...childTurn("worker", 3, 20, claude({ input: 1 }, undefined, "claude-opus-5-6")),
      ],
      { roles: rolesWith({ worker: { model: "claude-opus-5-6" } }), exitCode: 2 },
    );
    const second = continued(first, [...finish(0, 40)], {
      roles: { worker: { model: "claude-opus-5-6" } },
    });
    const built = report([source(second, meta(1, 2))]);
    const worker = built.groups.filter((group) => group.role === "worker");
    expect(worker.map((group) => group.model).sort()).toEqual(["claude-opus-5-6", "unknown"]);
    expect(worker.find((group) => group.model === "unknown").invocations).toBe(2);
    expect(built.routing.completionsWithUnknownChange).toBe(1);
  });
});

describe("owner switches", () => {
  const timedOut = { status: "error", timedOut: true, report: null, error: "timeout" };

  /** A run whose worker model the runtime changed after each turn listed in `after`. */
  const changedRun = (turns, after, extra = {}) => {
    const events = turns.flatMap((fields, index) =>
      childTurn("worker", index + 1, index * 10 + 1, claude({ input: 1 }), fields),
    );
    const changes = {};
    after.forEach(([turn, from, to]) => {
      recordModelChange(changes, "worker", from, to, at(turn * 10 - 5));
    });
    return headless([...events, ...finish(turns.length, turns.length * 10 + 5)], {
      roles: rolesWith({ worker: { model: after.at(-1)[2] } }),
      ...changes,
      ...extra,
    });
  };

  // Requirement "count a recorded timeout promotion without a log".
  // Writer: the timeout promotion of `src/runtime.mjs`.
  test("reads a timeout promotion from the two results before the change", () => {
    const run = changedRun([timedOut, timedOut, {}], [[2, "claude-sonnet-5-6", "claude-opus-5-6"]]);
    const built = report([source(run, meta(1))]);
    expect(built.loops[0].switches).toEqual([
      {
        role: "worker",
        cause: "timeout-promotion",
        trigger: "worker-timeouts",
        toCli: "claude",
        toModel: "claude-opus-5-6",
        stepsBefore: 2,
        stepsAfter: 1,
      },
    ]);
    expect(built.routing.switchesByCause.worker["timeout-promotion"]).toBe(1);
    expect(built.routing.completionsWithCapabilityChange).toBe(1);
  });

  // Requirement "count a quota fallback without a log, with steps on the joined timeline".
  // Writer: `restoreSessions` and the carried events of `src/cli.mjs`.
  test("reads a quota fallback from the result before a continuation", () => {
    const first = aborted(
      childTurn("worker", 1, 1, null, {
        status: "error",
        quotaExhausted: true,
        quotaResetAt: "2026-12-02T00:00:00Z",
        report: null,
        error: "quota",
      }),
      10,
    );
    const second = continued(
      first,
      [...childTurn("worker", 1, 20, claude({ input: 1 })), ...finish(1, 30)],
      { roles: { worker: { model: "claude-opus-5-6" } } },
    );
    const built = report([source(second, meta(1, 2))]);
    expect(built.loops[0].switches).toMatchObject([
      { role: "worker", cause: "availability", trigger: "quota", stepsBefore: 1, stepsAfter: 1 },
    ]);
  });

  // Requirement "count switches for each role, and keep a reviewer switch out of the stall ratio".
  // Writer: `restoreSessions` and the carried events of `src/cli.mjs`.
  test("counts a reviewer safety fallback apart from the worker", () => {
    const first = aborted(
      [
        ...childTurn("worker", 1, 1, claude({ input: 1 })),
        ...childTurn("reviewer", 2, 10, codex(100, 0, 1), {
          status: "error",
          refusal: "provider-safety",
          report: null,
          error: "refused",
        }),
      ],
      20,
    );
    const second = continued(
      first,
      [...childTurn("reviewer", 1, 30, claude({ input: 1 })), ...finish(1, 40)],
      { roles: { reviewer: { kind: "claude", model: "claude-opus-5-6" } } },
    );
    const log = logLines({ type: "run", batch: "b1", issue: 1, complexity: "simple" });
    const built = report([source(second, meta(1, 2))], log);
    expect(built.loops[0].switches).toMatchObject([
      { role: "reviewer", cause: "availability", trigger: "provider-safety", stepsBefore: 2 },
    ]);
    expect(built.routing.switchesByCause.reviewer.availability).toBe(1);
    expect(built.routing.switchesByCause.worker.availability).toBe(0);
    expect(built.routing.completionsWithNoCapabilityChange).toBe(1);
    expect(built.routing.completionsWithAvailabilityChangeOnly).toBe(0);
  });

  // Requirement "match a log entry by recorded step and target, never by position".
  // Writer: `restoreSessions` and the carried events of `src/cli.mjs`, and the operator, in the experiment log.
  test("gives a logged cause to the switch at its step, and flags an entry with no match", () => {
    const run = changedRun(
      [{}, {}, {}],
      [
        [1, "claude-sonnet-5-6", "claude-opus-5-6"],
        [2, "claude-opus-5-6", "claude-fable-5-2"],
      ],
    );
    const log = logLines({
      type: "run",
      batch: "b1",
      issue: 1,
      switches: [
        { atStep: 2, cause: "stall", toModel: "claude-fable-5-2" },
        { atStep: 9, cause: "availability", toModel: "claude-opus-5-6" },
      ],
    });
    const built = report([source(run, meta(1))], log);
    expect(built.loops[0].switches.map((item) => [item.cause, item.stepsBefore])).toEqual([
      ["unknown", 1],
      ["stall", 2],
      ["availability", 9],
    ]);
    expect(built.coverage.unmatchedSwitchRecords).toBe(1);
    expect(built.coverage.logConflicts).toContainEqual({
      run: built.loops[0].run,
      field: "switch",
    });
  });
});

describe("join guards", () => {
  // Requirement "join on recorded predecessor links": runs that kept no session id are linked by
  // the recorded path only.
  // Writer: a `--continue-from` run of `src/cli.mjs`.
  test("joins a successor that shares no session id", async () => {
    const none = Object.fromEntries(
      Object.entries(rolesWith()).map(([role, record]) => [role, { ...record, sessionId: null }]),
    );
    const first = aborted(childTurn("worker", 1, 1, claude({ input: 1 })), 10, { roles: none });
    const second = continued(first, [...finish(0, 30)], {
      sameFile: false,
      from: join(dir, "linked.json"),
    });
    const built = await reportFiles({ "linked.json": first, "after.json": second });
    expect(built.totals).toMatchObject({ loops: 1, attempts: 2 });
  });

  const turn = (data = {}) =>
    headless([invocation("reviewer", 1, data.at ?? 1, codex(100, 0, 1))], data.extra);

  // Requirement "a link to an overwritten file joins nothing": the file at the recorded path
  // starts after the successor, so it is not the predecessor.
  // Writer: a `--continue-from` run of `src/cli.mjs`, with a reused transcript path.
  test("does not link a file that starts after its successor", async () => {
    const built = await reportFiles({
      "late.json": turn({ at: 500 }),
      "next.json": turn({ at: 100, extra: { options: { continueFrom: join(dir, "late.json") } } }),
    });
    expect(built.totals.loops).toBe(2);
  });

  // Requirement "a copy is one run, and a run of another work tree is not".
  // Writer: `src/cli.mjs`, run in two work trees.
  test("keeps equal events of two work trees apart", () => {
    const built = report([source(turn()), source(turn({ extra: { cwd: "/other" } }))]);
    expect(built.totals.loops).toBe(2);
  });

  // Requirement "keep a recorded value": the middle file holds the change record that the last
  // rewrite dropped.
  // Writer: `restoreSessions` and the carried events of `src/cli.mjs`.
  test("takes an earlier owner from the copy that still records the change", () => {
    const first = aborted(
      childTurn("reviewer", 1, 1, codex(100, 0, 1), {
        status: "error",
        refusal: "provider-safety",
        report: null,
        error: "refused",
      }),
      10,
    );
    const claudeReviewer = { kind: "claude", model: "claude-opus-5-6" };
    const second = continued(first, [action("abort", 0, 20), gate(21)], {
      roles: { reviewer: claudeReviewer },
      exitCode: 1,
    });
    const third = continued(second, [...finish(0, 40)], { roles: { reviewer: claudeReviewer } });
    const built = report([source(second, meta(1, 3)), source(third, meta(1, 3))]);
    expect(built.groups.map((group) => group.model)).toEqual(["gpt-6.2-sol"]);
  });

  // Requirement "a carried file proves no baseline by itself": a rewrite keeps no mark that its
  // first run started the sessions.
  // Writer: a `--continue-from` run of `src/cli.mjs` into the same file.
  test("leaves the first turn of a lone rewritten file without a baseline", () => {
    const first = aborted(childTurn("reviewer", 1, 1, codex(100, 0, 1)), 10);
    const second = continued(first, [...finish(0, 20)]);
    expect(report([source(second)]).coverage.missingBaselines).toBe(1);
    expect(report([source(first), source(second)]).coverage.missingBaselines).toBe(0);
  });

  // Requirement "a first run that continued another is not the start of the loop".
  // Writer: the `worker-report` event of `src/cli.mjs`.
  test("counts an absent history when the first run records a continuation", () => {
    const run = headless([
      { type: "worker-report", report: { conclusion: "c" }, at: "2026-12-01T00:00:00.000Z" },
      invocation("reviewer", 1, 1, codex(100, 0, 1)),
    ]);
    const built = report([source(run, meta(1))]);
    expect(built.coverage).toMatchObject({ missingBaselines: 1, incompleteHistory: 1 });
  });
});

describe("session boundaries", () => {
  const sonnet = "claude-sonnet-5-6";

  // Requirement "a recorded change starts a new session, also after turns that failed".
  // Writer: `restoreSessions` and the carried events of `src/cli.mjs`.
  test("counts the whole new session after a headless change", () => {
    const events = [
      ...childTurn("worker", 1, 1, claude({ input: 10 }), { status: "error" }),
      ...childTurn("worker", 2, 10, claude({ input: 20 }, { input: 50 })),
    ];
    const changes = {};
    recordModelChange(changes, "worker", sonnet, "claude-opus-5-6", at(5));
    const built = report([source(headless(events, changes))]);
    expect(model(built, sonnet).tokens.input).toBe(60);
  });

  // Requirement "a recorded change proves the start of the new session" without a proven start of
  // the loop.
  // Writer: `restoreSessions` and the carried events of `src/cli.mjs`.
  test("counts a role that a lone rewritten file changed as a new session", () => {
    const first = aborted(
      childTurn("reviewer", 1, 1, codex(100, 0, 1), {
        status: "error",
        refusal: "provider-safety",
        report: null,
        error: "refused",
      }),
      10,
    );
    const second = continued(
      first,
      childTurn("reviewer", 1, 20, claude({ input: 3 }, { input: 8 }, "claude-opus-5-6")),
      { roles: { reviewer: { kind: "claude", model: "claude-opus-5-6" } } },
    );
    const built = report([source(second)]);
    expect(model(built, "claude-opus-5-6").tokens.input).toBe(8);
  });

  // Requirement "never count the whole running map after a suspected break": a context-limit
  // failure can replace the conversation.
  // Writer: the result events of `src/runtime.mjs`.
  test("takes the main loop for the turn after a context-limit failure", () => {
    const events = [
      ...childTurn("worker", 1, 1, claude({ input: 100 }), {
        status: "error",
        errorKind: "context-limit",
      }),
      ...childTurn("worker", 2, 10, claude({ input: 10 }, { input: 200 })),
    ];
    const built = report([source(headless(events))]);
    expect(model(built, sonnet).tokens.input).toMatchObject({ sum: 110, partial: true });
    expect(built.context.replacements.contextLimit).toBe(1);
  });

  // Requirement "the running counters of a replaced thread prove no baseline". The test above
  // reads Claude totals only.
  // Writer: the result events of `src/runtime.mjs`, for a Codex role.
  test("reads no Codex delta after a context-limit failure", () => {
    const events = [
      ...childTurn("reviewer", 1, 1, codex(10, 0, 1)),
      // A failed Codex turn records no usage.
      ...childTurn("reviewer", 2, 5, null, { status: "error", errorKind: "context-limit" }),
      ...childTurn("reviewer", 3, 10, codex(50, 0, 2)),
    ];
    const built = report([source(headless(events))]);
    expect(model(built, "gpt-6.2-sol").tokens.input).toMatchObject({ sum: 10, partial: true });
    expect(built.coverage.missingBaselines).toBe(1);
  });
});
