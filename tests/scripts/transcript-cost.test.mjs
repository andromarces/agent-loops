// Behavior tests of scripts/transcript-cost.mjs with synthetic transcripts. Expected numbers are
// computed by hand from the rates in docs/reference/transcript-cost.md.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { buildReport, parseLog, readInputs, run } from "../../scripts/transcript-cost.mjs";

const script = fileURLToPath(new URL("../../scripts/transcript-cost.mjs", import.meta.url));

let dir;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "transcript-cost-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const at = (seconds) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000).toISOString();

const counters = ({ input = 0, read = 0, w5 = 0, w1 = 0, output = 0 }) => ({
  inputTokens: input,
  cacheReadInputTokens: read,
  cacheCreationInputTokens: w5 + w1,
  cacheCreationEphemeral5mInputTokens: w5,
  cacheCreationEphemeral1hInputTokens: w1,
  outputTokens: output,
});

/** A Claude usage object: the per-turn main loop, and the running per-model totals of the session. */
const claude = (turn, total = turn, model = "claude-sonnet-5-6") => ({
  mainLoop: {
    input_tokens: turn.input ?? 0,
    cache_read_input_tokens: turn.read ?? 0,
    cache_creation_input_tokens: (turn.w5 ?? 0) + (turn.w1 ?? 0),
    cache_creation: {
      ephemeral_5m_input_tokens: turn.w5 ?? 0,
      ephemeral_1h_input_tokens: turn.w1 ?? 0,
    },
    output_tokens: turn.output ?? 0,
    speed: "standard",
    inference_geo: "global",
  },
  models: { [model]: counters(total) },
});

/** A Codex usage object: running totals of the thread. */
const codex = (input, cached, output, written = 0) => ({
  mainLoop: {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: written,
    output_tokens: output,
    reasoning_output_tokens: 1,
  },
});

const invocation = (role, step, seconds, usage, extra = {}) => ({
  type: "invocation",
  role,
  status: "ok",
  stepsUsed: step,
  promptBytes: 100,
  contextTokens: null,
  ...(usage ? { usage } : {}),
  at: at(seconds),
  ...extra,
});

const action = (name, step, seconds) => ({
  type: "action",
  action: { action: name },
  stepsUsed: step,
  at: at(seconds),
});

const result = (role, step, seconds, fields = {}) => ({
  type: "result",
  role,
  stepsUsed: step,
  result: { role, status: "ok", report: { conclusion: "c" }, ...fields },
  at: at(seconds),
});

const gate = (seconds) => ({ type: "gate", at: at(seconds) });

const ROLES = {
  orchestrator: { kind: "claude", model: "claude-opus-5-6", effort: "high", sessionId: null },
  worker: { kind: "claude", model: "claude-sonnet-5-6", effort: "high", sessionId: null },
  reviewer: { kind: "codex", model: "gpt-6.2-sol", effort: "high", sessionId: null },
};

const headless = (events, extra = {}) => ({
  task: "t",
  cwd: "/c",
  options: {},
  roles: structuredClone(ROLES),
  events,
  exitCode: 0,
  error: null,
  ...extra,
});

/** A source as `readInputs` returns it, for an in-memory transcript. */
const source = (data, meta = null, ordinal = 1) => ({
  ordinal,
  kind: Array.isArray(data) ? "jsonl" : "headless",
  data,
  meta,
});

const meta = (issue, attempts = 1, key = String(issue)) => ({
  batch: "b1",
  key,
  issue,
  repo: "repo-one",
  attempts,
});

const report = (sources, log = []) => buildReport({ sources, log });

const logLines = (...records) =>
  parseLog(records.map((record) => JSON.stringify(record)).join("\n"));

/** The loop totals of one model. */
const model = (built, name) => built.consumption.loops.byModel[name];

/** One finished run: worker, reviewer accept, finish. */
const finishedRun = (offset = 0) =>
  headless([
    action("run_worker", 0, offset + 1),
    invocation("worker", 1, offset + 2, claude({ input: 10, w1: 100, output: 5 })),
    result("worker", 1, offset + 3),
    action("run_reviewer", 1, offset + 4),
    invocation("reviewer", 2, offset + 5, codex(1000, 800, 100)),
    result("reviewer", 2, offset + 6, { verdict: "accept" }),
    action("finish", 2, offset + 7),
    gate(offset + 8),
  ]);

describe("Claude usage", () => {
  // Criterion "avoid overlapping main-loop and per-model totals": only this test fixes the sum of a
  // resumed session, whose per-model map already holds the earlier turn.
  test("counts each resumed turn once from the running per-model totals", () => {
    const built = report([
      source(
        headless([
          invocation("worker", 1, 1, claude({ input: 10, w1: 1000, output: 100 })),
          invocation(
            "worker",
            2,
            2,
            claude(
              { input: 20, read: 1000, w1: 500, output: 200 },
              { input: 30, read: 1000, w1: 1500, output: 300 },
            ),
          ),
        ]),
      ),
    ]);
    expect(model(built, "claude-sonnet-5-6").tokens).toMatchObject({
      input: 30,
      cacheRead: 1000,
      cacheWrite1h: 1500,
      cacheWrite5m: 0,
      output: 300,
    });
    // (30 * 2 + 1000 * 0.1 + 1500 * 4 + 300 * 10) / 1e6
    expect(built.consumption.loops.costUsd).toBe(0.00916);
    // 1000 / (30 + 1000 + 1500), then 1500 / 2530
    expect(model(built, "claude-sonnet-5-6").cacheReadRatio).toBe(0.3953);
    expect(model(built, "claude-sonnet-5-6").cacheWriteRatio).toBe(0.5929);
    // Weighted: 30 + 1000 * 0.05 + 1500 * 2 input, and 300 * 5 output.
    expect(model(built, "claude-sonnet-5-6").tokens.weightedInput).toBe(3080);
    expect(model(built, "claude-sonnet-5-6").tokens.weightedOutput).toBe(1500);
  });

  // Criterion "cache writes by lifetime" and "ambiguous lifetimes": a write with no lifetime stays
  // apart, and its cost is a range. No other test has an unrecorded lifetime.
  test("keeps a write of unknown lifetime in its own bucket and prices it as a range", () => {
    const usage = claude({ w1: 1000 });
    delete usage.models["claude-sonnet-5-6"].cacheCreationEphemeral5mInputTokens;
    delete usage.models["claude-sonnet-5-6"].cacheCreationEphemeral1hInputTokens;
    const built = report([source(headless([invocation("worker", 1, 1, usage)]))]);
    expect(model(built, "claude-sonnet-5-6").tokens.cacheWriteUnknown).toBe(1000);
    expect(built.consumption.loops.costUsd).toMatchObject({
      low: 0.0025,
      high: 0.004,
      ambiguous: ["cache-write-lifetime"],
    });
  });

  // Criterion "incomplete coverage": a file that starts mid-run has no baseline for running totals.
  // Only the per-turn main loop counts, so the sum is partial.
  test("uses the main loop as a lower bound when the session baseline is missing", () => {
    const events = [
      invocation("worker", 3, 1, claude({ input: 10, output: 5 }, { input: 900, output: 500 })),
    ];
    const built = report([source(events)]);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toEqual({
      sum: 10,
      partial: true,
      known: 0,
      total: 1,
    });
  });
});

describe("Codex usage", () => {
  const turns = (...usages) =>
    headless(usages.map((usage, index) => invocation("reviewer", index + 1, index + 1, usage)));

  // Criterion "delta within a thread" and "avoid adding cached input twice": cumulative counters and
  // the cached subset are only exercised here.
  test("takes the delta of cumulative counters and removes cached input from input", () => {
    const built = report([source(turns(codex(1000, 800, 100), codex(3000, 2500, 250)))]);
    const sol = model(built, "gpt-6.2-sol");
    expect(sol.tokens).toMatchObject({ input: 500, cacheRead: 2500, output: 250 });
    expect(sol.cacheReadRatio).toBe(0.8333);
    // Standard short: 500 * 2 + 2500 * 0.1 + 250 * 10.
    // Long: 500 * 4 + 2500 * 0.2 + 250 * 15.
    expect(sol.costUsd).toMatchObject({
      low: 0.00375,
      high: 0.00625,
      ambiguous: ["long-context", "service-tier"],
    });
  });

  // Criterion "handle resets": a lower counter starts a new thread, which no other test has.
  test("treats a lower counter as a reset and marks it", () => {
    const built = report([source(turns(codex(3000, 2500, 250), codex(500, 400, 50)))]);
    expect(model(built, "gpt-6.2-sol").tokens).toMatchObject({
      input: 600,
      cacheRead: 2900,
      output: 300,
    });
    expect(built.coverage.counterResets).toBe(1);
    expect(built.context.replacements.counterBreak).toBe(1);
  });

  // Criterion "missing baselines": a file that starts at step 3 cannot price its first turn.
  test("marks a turn with no baseline as unknown instead of counting the running total", () => {
    const events = [
      invocation("reviewer", 3, 1, codex(9000, 8000, 900)),
      invocation("reviewer", 4, 2, codex(10000, 8800, 950)),
    ];
    const built = report([source(events)]);
    expect(model(built, "gpt-6.2-sol")).toBeUndefined();
    const unknownModel = model(built, "unknown").tokens;
    expect(unknownModel.input).toEqual({ sum: 200, partial: true, known: 1, total: 2 });
    expect(built.coverage.missingBaselines).toBe(1);
  });
});

describe("unknown values", () => {
  // Criterion "preserve unknown values": a turn without usage must not read as zero.
  test("shows the known sum as partial and nothing known as unavailable", () => {
    const built = report([
      source(
        headless([
          invocation("worker", 1, 1, claude({ input: 10 })),
          invocation("worker", 2, 2, null, { status: "error" }),
          invocation("orchestrator", 2, 3, null, { status: "error" }),
        ]),
      ),
    ]);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toEqual({
      sum: 10,
      partial: true,
      known: 1,
      total: 2,
    });
    expect(model(built, "claude-opus-5-6").tokens.input).toBe("unavailable");
    expect(model(built, "claude-opus-5-6").costUsd).toBe("unavailable");
    expect(built.coverage.invocations).toEqual({ total: 3, known: 1, partial: 0, unknown: 2 });
  });

  // Criteria "OpenCode partial", "no Copilot token counts", and "missing rates" share one rule: the
  // script states what it does not know. No other test uses these CLIs or an unpriced model.
  test("marks OpenCode partial, invents no Copilot tokens, and shows a missing rate", () => {
    const roles = {
      worker: { kind: "opencode", model: "opencode/some-free#high", sessionId: null },
      reviewer: { kind: "copilot", model: "auto", sessionId: null },
    };
    const tokens = { input: 10, output: 5, reasoning: 3, cache: { read: 7, write: 2 } };
    const built = report([
      source(
        headless(
          [
            invocation("worker", 1, 1, { mainLoop: tokens }),
            invocation("reviewer", 2, 2, { mainLoop: { premiumRequests: 1 } }),
          ],
          { roles },
        ),
      ),
    ]);
    const open = model(built, "opencode/some-free");
    expect(open.tokens.output).toEqual({ sum: 8, partial: true, known: 0, total: 1 });
    expect(open.tokens.cacheWriteUnknown).toMatchObject({ sum: 2 });
    expect(open.costUsd).toBe("unavailable");
    expect(open.tokens.weightedInput).toBe("unavailable");
    expect(model(built, "auto").tokens.input).toBe("unavailable");
    expect(built.unpricedModels).toEqual(["auto", "opencode/some-free"]);
  });
});

describe("model names and empty runs", () => {
  // Criterion "never print": a model id is free text, and one that names a built-in property must
  // group like any other. No other test uses such a name.
  test("groups a model id that names a built-in object property", () => {
    const usage = claude({ input: 2 }, undefined, "constructor");
    const built = report([source(headless([invocation("worker", 1, 1, usage)]))]);
    expect(model(built, "constructor").tokens.input).toBe(2);
  });

  // Criterion "keep attempts separate without a recorded identity": two runs ended before any turn.
  // Their event lists are equal, and they stay two loops with two labels.
  test("keeps two runs with no events apart", () => {
    const failed = (task) => headless([], { task, exitCode: 1, error: "boom" });
    const built = report([source(failed("a"), null, 1), source(failed("b"), null, 2)]);
    expect(built.totals).toMatchObject({ loops: 2, attempts: 2 });
    expect(new Set(built.loops.map((loop) => loop.run)).size).toBe(2);
  });
});

describe("grouping", () => {
  // Criterion "group by run, issue, role, CLI, model, effort, and session": only this test reads
  // the group rows. A counter reset gives the reviewer a second session.
  test("groups usage by run, issue, role, CLI, model, effort, and session", () => {
    const built = report([
      source(
        headless([
          invocation("worker", 1, 1, claude({ input: 10 })),
          invocation("reviewer", 2, 2, codex(3000, 2500, 250)),
          invocation("reviewer", 3, 3, codex(500, 400, 50)),
        ]),
        meta(7),
      ),
    ]);
    const { run } = built.loops[0];
    const reviewer = { run, issue: 7, role: "reviewer", cli: "codex", model: "gpt-6.2-sol" };
    expect(built.groups).toMatchObject([
      { run, issue: 7, role: "worker", cli: "claude", model: "claude-sonnet-5-6", effort: "high" },
      { ...reviewer, effort: "high", invocations: 1 },
      { ...reviewer, effort: "high", invocations: 1 },
    ]);
    expect(new Set(built.groups.map((group) => group.session)).size).toBe(3);
  });
});

describe("attempts, resume, and duplicate input", () => {
  const abortedEvents = [
    action("run_worker", 0, 1),
    invocation("worker", 1, 2, claude({ input: 10 })),
    result("worker", 1, 3),
    action("abort", 1, 4),
    gate(5),
  ];
  const resumedEvents = [
    ...abortedEvents,
    { type: "continued", earlier: { exitCode: 1, error: null }, at: at(10) },
    action("run_reviewer", 0, 11),
    invocation("reviewer", 1, 12, codex(100, 0, 10)),
    result("reviewer", 1, 13, { verdict: "accept" }),
    action("finish", 1, 14),
    gate(15),
  ];

  // Criteria "join attempts across resume without double counting" and "duplicate input".
  // The inputs hold the earlier file, the resumed file twice, and a copy.
  test("joins a resumed run and counts each invocation of overlapping inputs once", () => {
    const earlier = headless(abortedEvents, { exitCode: 1 });
    const resumed = headless(resumedEvents);
    const built = report([
      source(earlier, null, 1),
      source(resumed, meta(7, 2), 2),
      source(resumed, meta(7, 2), 3),
      source(structuredClone(resumed), null, 4),
    ]);
    expect(built.totals).toMatchObject({
      loops: 1,
      attempts: 2,
      issuesCompleted: 1,
      issuesAccepted: 1,
      completionPerAttempt: 0.5,
      completionPerIssue: 1,
    });
    expect(built.coverage.invocations.total).toBe(2);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toBe(10);
  });

  // Criterion "two real invocations with equal usage must both count": equal usage, different time.
  test("counts two invocations with equal usage", () => {
    const built = report([
      source(
        headless([
          invocation("worker", 1, 1, claude({ input: 10 })),
          invocation("worker", 2, 2, claude({ input: 10 }, { input: 20 })),
        ]),
      ),
    ]);
    expect(model(built, "claude-sonnet-5-6").tokens.input).toBe(20);
  });

  // Criterion "without such an identity, keep the attempts separate and flag it".
  test("keeps unrelated files apart and flags a continuation with no predecessor", () => {
    const lost = headless([invocation("worker", 1, 9, claude({ input: 1 }))], {
      options: { continueFrom: "x" },
    });
    const built = report([source(finishedRun(), null, 1), source(lost, null, 2)]);
    expect(built.totals.loops).toBe(2);
    expect(built.coverage.incompleteHistory).toBe(1);
    expect(built.coverage.unknownIssueLoops).toBe(2);
    expect(built.totals.issuesCompleted).toBe(0);
  });

  // Criterion "failed loops and aborted loops are in consumption" and "zero completions show
  // unavailable": a lone aborted loop has consumption and no completed issue.
  test("keeps aborted consumption and shows unavailable with zero completions", () => {
    const built = report([source(headless(abortedEvents, { exitCode: 1 }), meta(7))]);
    expect(built.consumption.loops.costUsd).toBe(0.00002);
    expect(built.totals).toMatchObject({ attempts: 1, issuesCompleted: 0 });
    expect(built.perCompletedIssue).toBe("unavailable");
    expect(built.totals.reviewerTurnsPerAcceptedIssue).toBe("unavailable");
    expect(built.loops[0].outcome).toBe("aborted");
  });

  // Criterion "consumption divided by completed issues": the failed attempt of another issue is in
  // the numerator, and an issue counts once over two loops.
  test("divides all consumption by the distinct completed issues", () => {
    const failed = headless(abortedEvents, { exitCode: 1 });
    const built = report([
      source(failed, { ...meta(8), batch: "b0" }, 1),
      source(finishedRun(100), meta(7), 2),
    ]);
    expect(built.totals).toMatchObject({ issuesAttempted: 2, issuesCompleted: 1 });
    // Sonnet: 10 aborted input, then 10 input + 100 1h writes + 5 output. Sol: 200 + 800 + 100.
    expect(built.perCompletedIssue.byModel["claude-sonnet-5-6"].input).toBe(20);
    expect(built.perCompletedIssue.byModel["gpt-6.2-sol"].cacheRead).toBe(800);
  });

  // Criterion "a recorded finish and no unresolved compare".
  test("does not count a finish with an unresolved compare as completed", () => {
    const run = finishedRun();
    run.exitCode = 4;
    const built = report([source(run, meta(7))]);
    expect(built.totals.issuesCompleted).toBe(0);
    expect(built.loops[0].outcome).toBe("unresolved-compare");
  });

  // Criterion "incomplete coverage": a batch attempt that left no transcript segment.
  test("counts an attempt with no transcript segment as unknown consumption", () => {
    const built = report([source(finishedRun(), meta(7, 3))]);
    expect(built.totals.attempts).toBe(3);
    expect(built.coverage.attemptsWithoutTranscript).toBe(2);
    expect(built.consumption.loops.costUsd.partial).toBe(true);
  });
});

describe("turns, rejects, and acceptance", () => {
  const corrections = () =>
    headless([
      invocation("orchestrator", 0, 0, claude({ input: 1 }, undefined, "claude-opus-5-6")),
      action("run_worker", 0, 1),
      invocation("worker", 1, 2, claude({ input: 1 })),
      result("worker", 1, 3),
      action("run_reviewer", 1, 4),
      invocation("reviewer", 2, 5, codex(1, 0, 1)),
      result("reviewer", 2, 6, { verdict: "reject" }),
      action("run_worker", 2, 7),
      invocation("worker", 3, 8, claude({ input: 1 }, { input: 2 })),
      result("worker", 3, 9),
      action("run_reviewer", 3, 10),
      invocation("reviewer", 4, 11, codex(2, 0, 2)),
      result("reviewer", 4, 12, { report: null }),
      action("run_reviewer", 4, 13),
      invocation("reviewer", 5, 14, codex(3, 0, 3)),
      result("reviewer", 5, 15, { verdict: "accept" }),
      action("finish", 5, 16),
      gate(17),
    ]);

  // Criterion "count worker attempts, reviewer turns, valid rejects, orchestrator turns" and the
  // ordinary-correction case: a null report is neither accept nor reject.
  test("counts turns and rejects of an ordinary correction loop", () => {
    const built = report([source(corrections(), meta(7))]);
    expect(built.totals).toMatchObject({
      workerTurns: 2,
      reviewerTurns: 3,
      orchestratorTurns: 1,
      validRejects: 1,
      reviewerTurnsWithoutVerdict: 1,
      issuesAccepted: 1,
      reviewerTurnsPerAcceptedIssue: 3,
    });
  });

  // Criterion "accepted issue": a worker turn after the accept voids it.
  test("does not accept when a worker turn follows the accept", () => {
    const run = corrections();
    run.events.splice(
      -2,
      0,
      action("run_worker", 5, 15.5),
      invocation("worker", 6, 15.7, claude({ input: 1 }, { input: 3 })),
    );
    const built = report([source(run, meta(7))]);
    expect(built.totals).toMatchObject({ issuesCompleted: 1, issuesAccepted: 0 });
  });
});

describe("routing", () => {
  // Each run has its own times, so no two runs share an event.
  const runWith = (base, workerResult, to = null) =>
    headless(
      [
        action("run_worker", 0, base + 1),
        invocation("worker", 1, base + 2, claude({ input: 1 })),
        result("worker", 1, base + 3, workerResult),
        action("run_worker", 1, base + 5),
        invocation("worker", 2, base + 6, claude({ input: 1 }, undefined, "claude-opus-5-6")),
        result("worker", 2, base + 7),
        action("finish", 2, base + 8),
        gate(base + 9),
      ],
      to && {
        modelChanges: [{ role: "worker", from: "claude-sonnet-5-6", to, at: at(base + 4) }],
      },
    );
  const classify = (issue, complexity, switches = [], extra = {}) => ({
    type: "run",
    batch: "b1",
    issue,
    complexity,
    switches,
    ...extra,
  });

  // Criteria "switch causes stay separate", "trigger and steps before and after", quota fallback,
  // stall promotion, missing classification, and failed loops, over one input set.
  test("reports switches by cause and the simple completion rate", () => {
    const quota = runWith(
      0,
      { status: "error", quotaExhausted: true, report: null },
      "claude-opus-5-6",
    );
    const stall = runWith(20, {}, "claude-opus-5-6");
    const unclassified = runWith(40, { timedOut: true, report: null }, "claude-opus-5-6");
    const failed = headless(
      [action("run_worker", 0, 61), invocation("worker", 1, 62, claude({ input: 1 }))],
      { exitCode: 1, error: "boom" },
    );
    const plain = finishedRun(200);
    const log = logLines(
      classify(1, "simple", [{ atStep: 1, cause: "availability" }]),
      classify(2, "simple", [{ atStep: 1, cause: "stall", trigger: "no-change-turns" }]),
      classify(4, "simple"),
      classify(5, "simple", [], { complexityReason: "simple-criteria-met" }),
    );
    const built = report(
      [quota, stall, unclassified, failed, plain].map((data, index) =>
        source(data, meta(index + 1), index + 1),
      ),
      log,
    );
    expect(built.routing.switchesByCause).toEqual({
      availability: 1,
      "timeout-promotion": 0,
      stall: 1,
      unknown: 1,
    });
    // Simple issues 1, 2, 4, 5 had four attempts. Issue 2 switched on a stall and 4 failed.
    expect(built.routing.simpleCompletedWithoutStallSwitch).toBe(2);
    expect(built.routing.simpleAttempts).toBe(4);
    expect(built.routing.simpleRate).toBe(0.5);
    expect(built.routing.unclassifiedIssues).toBe(1);
    expect(built.routing.completionsWithNoCapabilityChange).toBe(2);
    expect(built.routing.completionsWithAvailabilityChangeOnly).toBe(1);
    expect(built.routing.completionsWithUnknownChange).toBe(1);
    const first = built.loops.find((loop) => loop.issue === 1);
    expect(first.switches).toEqual([
      {
        cause: "availability",
        trigger: "quota",
        toCli: "claude",
        toModel: "claude-opus-5-6",
        stepsBefore: 1,
        stepsAfter: 1,
      },
    ]);
    expect(first.route).toEqual(["claude:claude-sonnet-5-6", "claude:claude-opus-5-6"]);
  });

  // Criterion "unknown classification stays unknown": an interactive file records no worker
  // switch, so only the log can state that none happened. The other routing tests use transcripts.
  test("keeps the capability change of an interactive run unknown until the log states it", () => {
    const events = [invocation("worker", 1, 1, claude({ input: 1 }))];
    const { run } = report([source(events)]).loops[0];
    const record = { type: "run", run, issue: 1, repo: "r", outcome: "finished" };
    expect(report([source(events)], logLines(record)).routing).toMatchObject({
      completionsWithUnknownChange: 1,
      completionsWithNoCapabilityChange: 0,
    });
    expect(report([source(events)], logLines({ ...record, switches: [] })).routing).toMatchObject({
      completionsWithUnknownChange: 0,
      completionsWithNoCapabilityChange: 1,
    });
  });

  // Criterion "a transcript fact wins over the log, and the report flags the conflict".
  test("keeps the transcript switch target and flags the conflicting log", () => {
    const log = logLines(
      classify(1, "complex", [
        { atStep: 1, cause: "timeout-promotion", toModel: "claude-fable-5-2" },
      ]),
    );
    const built = report([source(runWith(0, {}, "claude-opus-5-6"), meta(1))], log);
    expect(built.loops[0].switches[0]).toMatchObject({
      cause: "timeout-promotion",
      toModel: "claude-opus-5-6",
    });
    const { run } = built.loops[0];
    expect(built.coverage.logConflicts).toEqual([
      { run, field: "model" },
      { run, field: "toModel" },
    ]);
  });
});

describe("context, idle time, and cache reads", () => {
  // Criteria "peak contextTokens, median per role, compactions, prompt bytes apart".
  test("reports peak, median, compactions, and prompt bytes per role", () => {
    const events = [100, 400, 200].map((contextTokens, index) =>
      invocation("worker", index + 1, index + 1, claude({ input: 1 }, { input: index + 1 }), {
        contextTokens,
        ...(index === 1 ? { conversationCompacted: true } : {}),
      }),
    );
    const built = report([source(headless(events))]);
    expect(built.context.roles.worker).toMatchObject({
      contextTokensPeak: 400,
      contextTokensMedian: 200,
      contextKnown: 3,
      compactions: 1,
      promptBytes: 300,
    });
  });

  // Criteria "idle time from the preceding end to the next start" and "first and resumed turns".
  // An overlap is unavailable, and the start of a child turn is its dispatch action.
  test("measures idle time between the end of a turn and the next dispatch", () => {
    const turn = (step, start, end, total) => [
      action("run_worker", step - 1, start),
      invocation(
        "worker",
        step,
        end,
        claude({ input: 1, read: 5 }, { input: total, read: total * 5 }),
      ),
      result("worker", step, end + 1),
    ];
    const built = report([
      source(headless([...turn(1, 10, 20, 1), ...turn(2, 80, 90, 2), ...turn(3, 85, 99, 3)])),
    ]);
    expect(built.idle.worker).toMatchObject({
      firstTurns: 1,
      resumedTurns: 2,
      idleSeconds: { count: 1, median: 60, max: 60 },
      idleUnavailable: 1,
    });
  });

  // Criterion "observed zero-read turns apart from suspected expiry", "never elapsed time alone".
  test("reports a zero-read turn, and suspects expiry only with a rewrite", () => {
    const long = 100000;
    const events = [
      invocation("worker", 1, 1, claude({ read: 0, w1: 10 })),
      invocation("worker", 2, long, claude({ read: 5, w1: 1 }, { read: 5, w1: 11 })),
      invocation("worker", 3, long * 2, claude({ output: 1 }, { read: 5, w1: 11, output: 1 })),
      invocation("worker", 4, long * 3, claude({ w1: 50 }, { read: 5, w1: 61, output: 1 })),
    ];
    const built = report([source(headless(events))]);
    expect(built.idle.worker.zeroReadResumed).toBe(2);
    expect(built.idle.worker.suspectedExpiry).toEqual({
      count: 1,
      evidence: "zero cache read and a cache rewrite on a resumed turn with no compaction",
    });
  });
});

describe("experiment log", () => {
  // Criterion "a small closed field set" and "never print the offending key or value".
  test("refuses an unknown field without echoing it and names a documented one", () => {
    expect(() => parseLog('{"type":"run","secretKeyName":"v"}')).toThrow(
      "log line 1: unknown field",
    );
    expect(() => parseLog('{"type":"run","secretKeyName":"v"}')).not.toThrow("secretKeyName");
    expect(() => parseLog('\n{"type":"parent","complexity":"simple"}')).toThrow(
      "log line 2: unknown field complexity",
    );
    expect(() => parseLog('{"type":"run","run":"r","complexity":"hard"}')).toThrow(
      "log line 1: wrong value of complexity",
    );
    expect(() => parseLog("{nope")).toThrow("log line 1: invalid JSON");
  });

  // Criterion "interactive parent totals once per session or label coverage partial", with batch
  // preparation cost and allowance changes kept apart from API dollars.
  test("counts parent totals once per session and keeps preparation and allowance apart", () => {
    const events = [invocation("worker", 1, 1, claude({ input: 1 }))];
    const first = report([source(events)]);
    const run = first.loops[0].run;
    const parent = {
      type: "parent",
      parentSession: "p",
      model: "claude-opus-5-6",
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 10,
    };
    const joined = {
      type: "run",
      run,
      parentSession: "p",
      outcome: "finished",
      issue: 3,
      repo: "r",
    };
    const built = report(
      [source(events)],
      logLines(
        joined,
        parent,
        parent,
        { type: "prep", batch: "b1", model: "claude-opus-5-6", inputTokens: 50 },
        {
          type: "allowance",
          cli: "claude",
          window: "weekly",
          unit: "percent",
          before: 10,
          after: 14,
        },
      ),
    );
    // (100 * 4 + 10 * 20) / 1e6
    expect(built.consumption.parent.costUsd).toBe(0.0006);
    expect(built.consumption.prep.costUsd).toMatchObject({ low: 0.0002, partial: true });
    expect(built.coverage.parentTotals).toBe("complete");
    expect(built.coverage.prepTotals).toBe("recorded");
    expect(built.allowance).toEqual([
      { cli: "claude", window: "weekly", unit: "percent", before: 10, after: 14, used: 4 },
    ]);
    expect(built.totals.issuesCompleted).toBe(1);
    // With no record, the parent and preparation costs are unknown, never zero.
    const bare = report([source(events)]);
    expect(bare.coverage).toMatchObject({ parentTotals: "partial", prepTotals: "unavailable" });
    expect(bare.consumption.parent).toBe("unavailable");
    expect(bare.consumption.prep).toBe("unavailable");
    expect(bare.consumption.total.costUsd.partial).toBe(true);
  });
});

describe("input reading", () => {
  const line = (step) => JSON.stringify(invocation("worker", step, step, claude({ input: 1 })));

  // Criteria "stream lines", CRLF, byte order mark, empty file, truncated last line, and bad middle line.
  test("reads JSONL with a byte order mark, CRLF, and bad lines, and counts them", async () => {
    const file = join(dir, "bad.jsonl");
    await writeFile(file, `\uFEFF${line(1)}\r\nnot json\r\n${line(2)}\r\n{"type":"invoc`);
    const empty = join(dir, "empty.jsonl");
    await writeFile(empty, "");
    const read = await readInputs([file, empty]);
    const built = buildReport({ sources: read.sources, log: [], badLines: read.badLines });
    expect(built.coverage.badLines).toEqual([
      { input: 1, line: 2 },
      { input: 1, line: 4 },
    ]);
    expect(built.coverage.inputs).toBe(2);
    expect(built.coverage.invocations.total).toBe(2);
  });

  // Criterion "accept local batch transcripts": the batch directory supplies the issue identity.
  test("reads a batch directory and takes the issue from the loop record", async () => {
    const batch = join(dir, "batch-one");
    await mkdir(join(batch, "loops"), { recursive: true });
    await mkdir(join(batch, "transcripts"), { recursive: true });
    await writeFile(join(batch, "batch.json"), JSON.stringify({ id: "b9", repo: "/repo" }));
    await writeFile(
      join(batch, "loops", "issue-7.json"),
      JSON.stringify({
        issue: 7,
        kind: "issue",
        number: 7,
        attempts: 1,
        transcript: "/x/issue-7.json",
      }),
    );
    await writeFile(
      join(batch, "loops", "issue-9.json"),
      JSON.stringify({ issue: 9, number: 9, attempts: 0, transcript: "/x/issue-9.json" }),
    );
    await writeFile(
      join(batch, "transcripts", "issue-7.json"),
      JSON.stringify(finishedRun(), null, 2),
    );
    const read = await readInputs([batch]);
    const built = buildReport({ sources: read.sources, log: [], badLines: read.badLines });
    expect(built.loops.map((loop) => loop.issue)).toEqual([7]);
    expect(built.totals.issuesAccepted).toBe(1);
  });
});

describe("entry point", () => {
  // Criterion "never print prompts, tool contents, raw transcripts, or credentials".
  // One real run of the script plants a value in every text field that the output could copy.
  test("prints aggregates only and no planted prompt, output, credential, or path", async () => {
    const planted = [
      "PLANTED-PROMPT-text",
      "PLANTED-TOOL-OUTPUT",
      "sk-ant-api03-PLANTEDCREDENTIAL",
      "/Users/planted-owner/secret-repo",
    ];
    const [prompt, output, credential, path] = planted;
    const data = finishedRun();
    data.task = prompt;
    data.cwd = path;
    data.error = `${output} ${credential}`;
    data.roles.worker.sessionId = credential;
    data.roles.reviewer.model = path;
    data.roles.orchestrator.effort = prompt;
    data.events[0].action.prompt = prompt;
    data.events[0].action.reason = path;
    data.events[2].result.response = output;
    data.events.push({ type: "refusal", reason: output, at: at(9) });
    data.events[1].usage.models[path] = counters({ input: 1 });
    data.modelChanges = [{ role: "worker", from: prompt, to: credential, at: at(2) }];
    const file = join(dir, "planted.json");
    await writeFile(file, JSON.stringify(data, null, 2));
    const broken = join(dir, "broken.json");
    await writeFile(broken, `{\n  "task": "${prompt}",\n  ${credential}\n`);
    const child = spawnSync(process.execPath, [script, file, broken], { encoding: "utf8" });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout).coverage.badLines).toEqual([{ input: 2, line: 3 }]);
    for (const value of planted) {
      expect(child.stdout).not.toContain(value);
      expect(child.stderr).not.toContain(value);
    }
    expect(child.stdout).not.toContain("secret-repo");
  });

  // Criterion "never print": an unexpected failure message can quote an input, so none prints.
  test("prints no message of an unexpected failure", async () => {
    const file = join(dir, "one.json");
    await writeFile(file, JSON.stringify(finishedRun(), null, 2));
    let errors = "";
    const io = {
      stdout: () => {
        throw new Error("PLANTED-line-of-an-input");
      },
      stderr: (value) => (errors += value),
    };
    expect(await run([file], io)).toBe(1);
    expect(errors).toBe("internal error\n");
  });

  // Criterion "a parse or read error names only the input ordinal".
  test("refuses a missing input and an unknown option without echoing them", async () => {
    let text = "";
    const io = { stdout: (value) => (text += value), stderr: (value) => (text += value) };
    expect(await run([join(dir, "PLANTED-missing.json")], io)).toBe(2);
    expect(await run(["--PLANTED-flag"], io)).toBe(2);
    expect(text).toContain("input 1");
    expect(text).not.toContain("PLANTED");
  });
});
