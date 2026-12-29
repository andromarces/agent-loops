// Behavior tests of what scripts/transcript-cost.mjs keeps unknown, partial, or unprinted.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { buildReport, parseLog, readInputs } from "../../scripts/transcript-cost.mjs";
import { setMainLoopUsage } from "../../src/agents/shared.mjs";
import {
  action,
  claude,
  codex,
  counters,
  gate,
  headless,
  invocation,
  logLines,
  meta,
  model,
  opaque,
  report,
  result,
  ROLES,
  source,
} from "./transcript-cost-fixtures.mjs";

let dir;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "transcript-cost-unknowns-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("model, effort, and CLI names", () => {
  const private_ = ["team/private-repo-model", "src/secret/path.mjs", "openrouter/client-marker"];

  // Requirement "print only public names": no private name reaches the output. A private name can
  // have the shape of a model id. Two names keep two labels.
  // Writer: the Claude adapter, `src/agents/claude.mjs`, and the operator, in the experiment log.
  test("prints an opaque label for a name that is not public", () => {
    const [first, second, third] = private_;
    const roles = structuredClone(ROLES);
    roles.worker.model = first;
    roles.worker.effort = "internalmode";
    roles.reviewer.model = second;
    roles.orchestrator.kind = "private-cli-name";
    const data = headless(
      [
        invocation("worker", 1, 1, null, { status: "error" }),
        invocation("reviewer", 2, 2, codex(1, 0, 1)),
        invocation("orchestrator", 2, 3, null, { status: "error" }),
      ],
      { roles },
    );
    const log = logLines({
      type: "run",
      batch: "b1",
      issue: 1,
      roles: { worker: { model: third, effort: "teamsecret" } },
      switches: [{ atStep: 5, toModel: third }],
    });
    const built = report([source(data, meta(1))], log);
    const text = JSON.stringify(built);
    for (const value of [...private_, "internalmode", "teamsecret", "private-cli-name"]) {
      expect(text).not.toContain(value);
    }
    expect(Object.keys(built.consumption.loops.byModel).sort()).toEqual(
      [opaque(first), opaque(second), "claude-opus-5-6"].sort(),
    );
    expect(built.groups.find((group) => group.role === "worker").effort).toBe("other");
    expect(built.loops[0].configuredWorker).toBe(`unknown:${opaque(third)}`);
  });
});

describe("unresolved role model", () => {
  // Requirement "keep this fixture route unknown and its tokens per model". In this fixture, one
  // worker invocation has no model flag, `resolvedModel` `null`, and two usage models with tokens.
  // The route is `claude:unknown`, and each of the two models keeps its fixture tokens.
  // Writer: the Claude adapter, `src/agents/claude.mjs` (ADR 0419).
  test("takes no role model from an unresolved record", () => {
    const roles = structuredClone(ROLES);
    delete roles.worker.model;
    roles.worker.resolvedModel = null;
    const usage = claude({ input: 3, output: 4 });
    usage.models["claude-opus-5-6"] = counters({ input: 2, output: 5 });
    const data = headless([invocation("worker", 1, 1, usage)], { roles });
    const built = report([source(data, meta(1))]);
    expect(built.loops[0].route).toEqual(["claude:unknown"]);
    expect(Object.keys(built.consumption.loops.byModel).sort()).toEqual([
      "claude-opus-5-6",
      "claude-sonnet-5-6",
    ]);
    const sums = (name) => {
      const { input, output } = model(built, name).tokens;
      return [input, output];
    };
    expect(sums("claude-sonnet-5-6")).toEqual([3, 4]);
    expect(sums("claude-opus-5-6")).toEqual([2, 5]);
  });
});

describe("Claude running totals", () => {
  // Requirement "use growth only when it covers the main loop". Totals that grew less than the turn
  // used are another session. So only the turn counts, as a lower bound.
  // Writer: the Claude adapter, `src/agents/claude.mjs`.
  test("counts the main loop when the growth does not cover the turn", () => {
    const events = [
      invocation("worker", 1, 1, claude({ input: 100 })),
      invocation("worker", 2, 2, claude({ input: 50 }, { input: 120 })),
    ];
    const built = report([source(headless(events))]);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toMatchObject({
      sum: 150,
      partial: true,
    });
  });

  // Requirement "a growth over a turn with no usage counts once and is marked". The reading holds
  // two turns, so it states nothing about the cache reads of one.
  // Writer: the Claude adapter, `src/agents/claude.mjs`.
  test("marks a growth that covers more than one invocation", () => {
    const events = [
      invocation("worker", 1, 1, claude({ input: 1, read: 5 })),
      invocation("worker", 2, 2, null, { status: "error" }),
      invocation("worker", 3, 3, claude({ input: 1 }, { input: 7, read: 5 })),
    ];
    const built = report([source(headless(events))]);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toMatchObject({ sum: 7 });
    expect(built.coverage.coveringSeveralInvocations).toBe(1);
    // Neither resumed turn states its own cache read.
    expect(built.idle.worker.zeroReadResumed).toBe("unavailable");
  });
});

describe("Claude session breaks", () => {
  // Requirement "each bucket does not decrease": the growth of one bucket covers the turn while
  // another falls, so the totals are of another session.
  // Writer: the Claude adapter, `src/agents/claude.mjs`.
  test("counts the main loop when a total falls, and marks no covering", () => {
    const other = claude({ input: 10 }, { input: 90 });
    other.models["claude-haiku-5-5"] = counters({ input: 50 });
    const events = [
      invocation("worker", 1, 1, claude({ input: 100 })),
      invocation("worker", 2, 2, null, { status: "error" }),
      invocation("worker", 3, 3, other),
    ];
    const built = report([source(headless(events))]);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toMatchObject({ sum: 110 });
    expect(built.coverage.coveringSeveralInvocations).toBe(0);
  });

  // Requirement "never count a turn twice": the growth after a turn with no `models` map would
  // hold that turn again.
  // Writer: the Claude adapter, `src/agents/claude.mjs`.
  test("takes no growth after a turn that reports the main loop only", () => {
    const events = [
      invocation("worker", 1, 1, claude({ input: 10 })),
      invocation("worker", 2, 2, { mainLoop: claude({ input: 4 }).mainLoop }),
      invocation("worker", 3, 3, claude({ input: 5 }, { input: 30 })),
    ];
    const built = report([source(headless(events))]);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toMatchObject({ sum: 19 });
  });

  // Requirement "a main-loop reading holds one turn": the adapter omits `models` when the CLI
  // result has no `modelUsage`.
  // Writer: the Claude adapter, `src/agents/claude.mjs`.
  test("marks no covering for a turn that reports the main loop only", () => {
    const events = [
      invocation("worker", 1, 1, claude({ input: 1 })),
      invocation("worker", 2, 2, null, { status: "error" }),
      invocation("worker", 3, 3, { mainLoop: claude({ input: 4 }).mainLoop }),
    ];
    const built = report([source(headless(events))]);
    expect(built.coverage.coveringSeveralInvocations).toBe(0);
  });
});

describe("interactive attribution", () => {
  // Requirement "match the actual payload of each CLI". The Muse adapter maps its `run.usage`
  // payload to `mainLoop` and a `models` map.
  test("reads a Muse usage payload as Muse", () => {
    const counts = { input_tokens: 10, output_tokens: 2, calls: 1 };
    const usage = {
      mainLoop: {
        kind: "run_usage",
        models: [{ model: "muse-ember-1.1", ...counts }],
        calls: 1,
      },
      models: { "muse-ember-1.1": counts },
    };
    const built = report([source([invocation("worker", 1, 1, usage)])]);
    expect(built.groups.map((group) => group.cli)).toEqual(["muse"]);
  });

  // Requirement "an ambiguous shape stays unknown until the log names the CLI". The Antigravity and
  // Codex adapters both build `mainLoop` with `setMainLoopUsage`.
  test("takes the CLI of an ambiguous payload from the log", () => {
    const state = {};
    setMainLoopUsage(state, { input_tokens: 10, output_tokens: 2 });
    const events = [invocation("worker", 1, 1, state.usage)];
    const [row] = report([source(events)]).loops;
    expect(row.route).toEqual(["unknown:unknown"]);
    const log = logLines({ type: "run", run: row.run, roles: { worker: { cli: "codex" } } });
    expect(report([source(events)], log).loops[0].route).toEqual(["codex:unknown"]);
  });

  // Requirement "keep the configured initial route apart from the replacement". `role dispatch`
  // records a refused first turn with the step before the refund, and its result with the step after.
  test("keeps a refunded first turn on the refused model", () => {
    const events = [
      invocation("worker", 1, 1, null, { status: "error" }),
      result("worker", 0, 2, {
        status: "error",
        refusedModel: "claude-opus-5-6",
        report: null,
        error: "refused",
      }),
      invocation("worker", 1, 3, claude({ input: 1 })),
      result("worker", 1, 4),
    ];
    const [bare] = report([source(events)]).loops;
    expect(bare.route).toEqual(["unknown:claude-opus-5-6", "claude:claude-sonnet-5-6"]);
    const log = logLines({
      type: "run",
      run: bare.run,
      roles: { worker: { cli: "claude", model: "claude-opus-5-6", effort: "high" } },
      switches: [{ atStep: 0, toCli: "claude", toModel: "claude-sonnet-5-6", toEffort: "low" }],
    });
    const built = report([source(events)], log);
    expect(built.loops[0]).toMatchObject({
      configuredWorker: "claude:claude-opus-5-6",
      initialWorker: "claude:claude-opus-5-6",
      route: ["claude:claude-opus-5-6", "claude:claude-sonnet-5-6"],
    });
    expect(built.groups.map((group) => [group.model, group.effort]).sort()).toEqual([
      ["claude-opus-5-6", "high"],
      ["claude-sonnet-5-6", "low"],
    ]);
  });

  // Requirement "count a replaced session": a switch before the first invocation replaces none.
  // Writer: the operator, in the experiment log, for a `role set-model` call that leaves no event.
  test("counts no replaced session for a switch before the first invocation", () => {
    const events = [invocation("worker", 1, 1, claude({ input: 1 })), result("worker", 1, 2)];
    const { run } = report([source(events)]).loops[0];
    const log = logLines({
      type: "run",
      run,
      switches: [{ atStep: 0, toModel: "claude-opus-5-6" }],
    });
    expect(report([source(events)], log).context.replacements.modelOrCliChange).toBe(0);
  });

  // Requirement "apply the logged switch boundary before normalization": the new session of the
  // replacement counts its whole running total.
  // Writer: the operator, in the experiment log, for a `role set-model` call that leaves no event.
  test("starts a new session at a logged switch", () => {
    const events = [
      invocation("worker", 1, 1, claude({ input: 100 })),
      result("worker", 1, 2),
      invocation("worker", 2, 3, claude({ input: 10 }, { input: 30 }, "claude-opus-5-6")),
      result("worker", 2, 4),
    ];
    const { run } = report([source(events)]).loops[0];
    const log = logLines({
      type: "run",
      run,
      switches: [{ atStep: 1, toModel: "claude-opus-5-6" }],
    });
    const built = report([source(events)], log);
    expect(model(built, "claude-opus-5-6").tokens.input).toBe(30);
  });
});

describe("omitted usage", () => {
  // Requirement "each unread file and absent step is omitted usage".
  // Writer: `createEventSink` of `role dispatch`, with an interrupted write.
  test("counts a file that joins no loop and each absent step", async () => {
    const broken = join(dir, "broken.json");
    await writeFile(broken, '{\n  "task": \n');
    const noise = join(dir, "noise.jsonl");
    await writeFile(noise, "not json\n");
    const steps = join(dir, "steps.jsonl");
    await writeFile(steps, JSON.stringify(invocation("worker", 4, 1, claude({ input: 1 }))));
    const read = await readInputs([broken, noise, steps]);
    const built = buildReport({ sources: read.sources, log: [], badLines: read.badLines });
    expect(built.coverage.omitted).toBe(5);
    expect(built.coverage.incompleteHistory).toBe(1);
  });

  // Requirement "a cost with no recorded part is not zero".
  // Writer: `src/cli.mjs`, with an interrupted write.
  test("reports no cost as unavailable when no input was read", async () => {
    const broken = join(dir, "only-broken.json");
    await writeFile(broken, '{\n  "task": \n');
    const read = await readInputs([broken]);
    const built = buildReport({ sources: read.sources, log: [], badLines: read.badLines });
    expect(built.consumption.loops.costUsd).toBe("unavailable");
  });

  // Requirement "a malformed line marks the dependent figures".
  // Writer: `createEventSink` of `role dispatch`, with an interrupted write.
  test("marks sums, ratios, and rows partial when a line is lost", async () => {
    const lines = [
      invocation("worker", 1, 1, claude({ input: 1 })),
      result("worker", 1, 2),
      invocation("reviewer", 2, 3, codex(1, 0, 1)),
      result("reviewer", 2, 4, { verdict: "accept" }),
    ].map((event) => JSON.stringify(event));
    const file = join(dir, "lost.jsonl");
    await writeFile(file, `${lines.join("\n")}\n{"type":"invoc`);
    const read = await readInputs([file]);
    const { run } = buildReport({ sources: read.sources, log: [] }).loops[0];
    const log = logLines({ type: "run", run, issue: 1, repo: "r", outcome: "finished" });
    const built = buildReport({ sources: read.sources, log, badLines: read.badLines });
    expect(built.coverage.omitted).toBe(1);
    expect(model(built, "unknown").costUsd).toBe("unavailable");
    // Each recorded figure is known, and the sum stays partial for the lost line.
    expect(model(built, "claude-sonnet-5-6").tokens.input).toMatchObject({
      sum: 1,
      partial: true,
      known: 1,
      total: 1,
    });
    expect(built.consumption.loops.costUsd).toMatchObject({ partial: true, omitted: 1 });
    expect(built.totals).toMatchObject({
      partial: true,
      completionPerIssue: { value: 1, partial: true },
      reviewerTurnsPerAcceptedIssue: "unavailable",
    });
    expect(built.loops[0]).toMatchObject({ partial: true, accepted: "unknown" });
    expect(built.context.roles.worker.partial).toBe(true);
    expect(built.context.replacements.partial).toBe(true);
    expect(built.routing.partial).toBe(true);
  });

  // Requirement "show unattributed invocations beside the per-model totals".
  // Writer: `createEventSink` of `role dispatch`, which records no model.
  test("counts usage of an unknown model beside the model totals", () => {
    const events = [
      invocation("worker", 1, 1, claude({ input: 1 })),
      invocation("reviewer", 2, 2, codex(1, 0, 1)),
    ];
    const built = report([source(events)]);
    expect(built.consumption.loops.unattributedInvocations).toBe(1);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toMatchObject({
      sum: 1,
      partial: true,
    });
  });

  // Requirement "parent coverage is complete only with measured tokens".
  // Writer: the operator, in the experiment log.
  test("keeps parent coverage partial for a parent record with no tokens", () => {
    const events = [invocation("worker", 1, 1, claude({ input: 1 }))];
    const { run } = report([source(events)]).loops[0];
    const log = logLines(
      { type: "run", run, parentSession: "p" },
      { type: "parent", parentSession: "p", model: "claude-opus-5-6" },
    );
    expect(report([source(events)], log).coverage.parentTotals).toBe("partial");
  });
});

describe("accepted issues", () => {
  const review = (step, seconds, fields) => [
    invocation("reviewer", step, seconds, codex(step, 0, 1)),
    result("reviewer", step, seconds + 1, fields),
  ];
  const finished = (...reviews) =>
    headless([
      invocation("worker", 1, 1, claude({ input: 1 })),
      result("worker", 1, 2),
      ...reviews.flat(),
      action("finish", 3, 20),
      gate(21),
    ]);

  // Requirement "an accept needs non-empty checks", the gate transition of the runtime.
  // Writer: the result events of `src/runtime.mjs`.
  test("does not accept a verdict with empty checks", () => {
    const run = finished(
      review(2, 3, { verdict: "accept", report: { conclusion: "c", checks: "" } }),
    );
    const built = report([source(run, meta(1))]);
    expect(built.totals).toMatchObject({ issuesCompleted: 1, issuesAccepted: 0 });
  });

  // Requirement "a later failed review clears an older accept".
  // Writer: the result events of `src/runtime.mjs`.
  test("does not read past a later failed review to an older accept", () => {
    const run = finished(
      review(2, 3, { verdict: "accept" }),
      review(3, 6, { status: "error", report: null, error: "timeout" }),
    );
    const built = report([source(run, meta(1))]);
    expect(built.totals).toMatchObject({
      issuesAccepted: 0,
      reviewerTurns: 2,
      reviewerTurnsPerAcceptedIssue: "unavailable",
    });
  });
});

describe("accepted issues of an interactive loop", () => {
  const worker = (step) => [
    invocation("worker", step, step * 10, claude({ input: 1 })),
    result("worker", step, step * 10 + 1),
  ];
  const reviewer = (step, fields) => [
    invocation("reviewer", step, step * 10, codex(step, 0, 1)),
    result("reviewer", step, step * 10 + 1, fields),
  ];
  /** A result as the role writer stored it before `dc060191`. */
  const legacy = (step) => {
    const events = reviewer(step, { report: { conclusion: "c", checks: "d" } });
    delete events[1].result.verdict;
    return events;
  };
  const failed = (step) => reviewer(step, { status: "error", report: null });
  const build = (...turns) => {
    const events = turns.flat();
    const { run } = report([source(events)]).loops[0];
    const log = logLines({ type: "run", run, issue: 1, outcome: "finished" });
    return report([source(events)], log);
  };

  // Requirement "a successful reviewer result with no `verdict` field gives an unknown acceptance".
  // Writer: `role dispatch` before `dc060191`.
  test("reads a result with no verdict field as an unknown acceptance", () => {
    const built = build(worker(1), legacy(2));
    expect(built.loops[0].accepted).toBe("unknown");
    expect(built.totals).toMatchObject({
      issuesAccepted: "unavailable",
      reviewerTurnsPerAcceptedIssue: "unavailable",
      partial: true,
    });
  });

  // Requirement "a null verdict is a known non-accept, and a later result or worker turn settles".
  // A failed review holds no accept.
  // Writer: `role dispatch`, over two versions.
  test.each([
    ["a null verdict", [worker(1), reviewer(2, { verdict: null })], false],
    ["a later accept", [worker(1), legacy(2), reviewer(3, { verdict: "accept" })], true],
    ["a later null verdict", [worker(1), legacy(2), reviewer(3, { verdict: null })], false],
    ["a later worker turn", [worker(1), legacy(2), worker(3)], false],
    ["a later failed review", [worker(1), legacy(2), failed(3)], false],
  ])("settles the acceptance with %s", (_name, turns, accepted) => {
    const built = build(...turns);
    expect(built.loops[0].accepted).toBe(accepted);
    expect(built.totals.issuesAccepted).toBe(Number(accepted));
  });
});

describe("experiment log records", () => {
  // Requirement "report the signed observed allowance change".
  // Writer: the operator, in the experiment log.
  test("reports a fall of a remaining reading as a negative change", () => {
    const record = {
      type: "allowance",
      cli: "copilot",
      unit: "requests",
      reading: "remaining",
      before: 90,
      after: 80,
    };
    expect(report([], logLines(record)).allowance).toMatchObject([
      { reading: "remaining", change: -10 },
    ]);
    const { reading: _reading, ...unstated } = record;
    expect(() => logLines(unstated)).toThrow("log line 1: a required field is missing");
  });

  // Requirement "a record type is a string".
  // Writer: the operator, in the experiment log.
  test("refuses a record type that is not a string", () => {
    expect(() => parseLog('{"type":["run"],"run":"r"}')).toThrow("log line 1: wrong value of type");
  });
});

describe("idle time", () => {
  // Requirement "an equal pair of timestamps gives no idle time": the start is only a proxy.
  // Writer: the result events of `src/runtime.mjs`.
  test("counts an equal end and start as unavailable", () => {
    const events = [
      invocation("worker", 1, 10, claude({ input: 1 })),
      action("run_worker", 1, 10),
      invocation("worker", 2, 20, claude({ input: 1 }, { input: 2 })),
    ];
    const built = report([source(headless(events))]);
    expect(built.idle.worker).toMatchObject({ idleSeconds: { count: 0 }, idleUnavailable: 1 });
  });
});
