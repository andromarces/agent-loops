// Behavior tests of the partial marks of scripts/transcript-cost.mjs, of its mirrored gate
// transition, and of its startup with no installed dependency.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { acceptedAfter, buildReport } from "../../scripts/transcript-cost.mjs";
import { applyResult, freshGate } from "../../src/lib/gate.mjs";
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
  result,
  ROLES,
  source,
} from "./transcript-cost-fixtures.mjs";

const roles = () =>
  Object.fromEntries(
    Object.entries(structuredClone(ROLES)).map(([role, record]) => [
      role,
      { ...record, sessionId: `${role}-session` },
    ]),
  );

const turns = () => [
  action("run_worker", 0, 1),
  invocation("worker", 1, 2, claude({ input: 1 }), { contextTokens: 10 }),
  result("worker", 1, 3),
  action("run_reviewer", 1, 4),
  invocation("reviewer", 2, 5, codex(1, 0, 1)),
  result("reviewer", 2, 6, { verdict: "accept" }),
];

const complete = (extra = []) =>
  headless([...turns(), ...extra, action("finish", 2, 20), gate(21)], { roles: roles() });

const jsonl = () => [
  invocation("worker", 1, 1, claude({ input: 1 })),
  result("worker", 1, 2),
  invocation("reviewer", 2, 3, codex(1, 0, 1)),
  result("reviewer", 2, 4, { verdict: "accept" }),
];

const parentRecord = (model, fields = {}) => ({
  type: "parent",
  parentSession: "p",
  model,
  ...fields,
});
const tokens = { inputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, outputTokens: 1 };

const batch = () => [source(complete(), meta(1))];

// The figures that depend on the usage of a loop.
const USAGE = [
  "totals",
  "totals.completionPerAttempt",
  "totals.completionPerIssue",
  "totals.reviewerTurnsPerAcceptedIssue",
  "consumption.loops.costUsd",
  "consumption.total.costUsd",
  "consumption.total.byModel.claude-sonnet-5-6.tokens.input",
  "consumption.total.byModel.claude-sonnet-5-6.cacheReadRatio",
  "perCompletedIssue.costUsd",
  "perCompletedIssue.byModel.claude-sonnet-5-6.input",
  "routing",
  "routing.simpleRate",
  "context.roles.worker",
  "context.replacements",
  "idle.worker",
];
// The figures that depend on the identity of an issue.
const ISSUE = [
  "totals",
  "totals.completionPerAttempt",
  "totals.completionPerIssue",
  "totals.reviewerTurnsPerAcceptedIssue",
  "perCompletedIssue.costUsd",
  "perCompletedIssue.byModel.claude-sonnet-5-6.input",
  "routing",
];

const at1 = (built, path) => path.split(".").reduce((value, key) => value?.[key], built);

const simple = { type: "run", batch: "b1", issue: 1, complexity: "simple" };

const GAPS = {
  "an attempt with no transcript": {
    sources: [source(complete(), meta(1, 2))],
    figures: [...USAGE, "loops.0", "loops.0.costUsd", "groups.0.costUsd"],
  },
  "a bad line": {
    sources: [{ ...source(complete(), meta(1)), bad: 1 }],
    badLines: [{ input: 1, line: 3 }],
    figures: [...USAGE, "loops.0", "loops.0.costUsd", "groups.0.costUsd"],
  },
  "a bad input that reaches no loop": {
    sources: batch(),
    badLines: [{ input: 2, line: 1 }],
    figures: USAGE,
  },
  "a dispatch with no result after a hard kill": {
    sources: [
      source(
        headless([...turns(), action("run_worker", 2, 7)], { roles: roles(), exitCode: null }),
        meta(2),
      ),
      ...batch(),
    ],
    figures: USAGE,
  },
  "a canceled dispatch with no record": {
    sources: [
      source(
        headless([...turns(), action("run_worker", 2, 7)], { roles: roles(), exitCode: 130 }),
        meta(2),
      ),
      ...batch(),
    ],
    figures: USAGE,
  },
  "a run with no exit code": {
    sources: [source(headless(turns(), { roles: roles(), exitCode: null }), meta(2)), ...batch()],
    figures: USAGE,
  },
  "conflicting copies": {
    sources: [
      source(complete(), meta(1)),
      source(complete(), meta(2)),
      source(headless([...turns().slice(0, 2), action("abort", 1, 9)], { exitCode: 1 }), meta(2)),
    ],
    figures: [
      "totals",
      "totals.completionPerAttempt",
      "totals.completionPerIssue",
      "perCompletedIssue.costUsd",
      "routing",
      "loops.1",
    ],
  },
  "an absent earlier history": {
    sources: [
      source(complete(), meta(1)),
      source(
        headless([...turns(), action("finish", 2, 20), gate(21)], {
          roles: Object.fromEntries(
            Object.entries(roles()).map(([role, record]) => [
              role,
              { ...record, sessionId: `${role}-other` },
            ]),
          ),
          options: { continueFrom: "/runs/gone.json" },
        }),
        meta(2),
      ),
    ],
    figures: USAGE,
  },
  "a loop with no issue identity": {
    sources: [
      source(complete(), meta(1)),
      source(headless([...turns(), action("finish", 2, 20), gate(21)], { cwd: "/other" })),
    ],
    figures: ISSUE,
  },
  "an unknown acceptance": {
    sources: [
      source(headless([...turns(), action("finish", 2, 20)], { roles: roles() }), meta(1)),
      source(complete(), meta(2)),
    ],
    figures: ["totals", "totals.reviewerTurnsPerAcceptedIssue"],
  },
  "a parent model with no tokens": {
    sources: [source(jsonl())],
    records: (label) => [
      { type: "run", run: label, issue: 1, repo: "r", outcome: "finished", parentSession: "p" },
      parentRecord("claude-opus-5-6", tokens),
      parentRecord("claude-fable-5-2"),
    ],
    figures: [
      "consumption.parent.costUsd",
      "consumption.total.costUsd",
      "perCompletedIssue.costUsd",
    ],
    coverage: { parentTotals: "partial" },
  },
};

const build = ({ sources, badLines = [], records }) => {
  const label = buildReport({ sources, log: [], badLines }).loops[0].run;
  const log = logLines(...(records ? records(label) : [simple]));
  return buildReport({ sources, log, badLines });
};

describe("partial marks", () => {
  // Requirement "each gap marks every figure that depends on it".
  // Writer: each gap is a form of `src/cli.mjs`, `role dispatch`, `agent-loop batch`, or the
  // operator log.
  test.each(Object.entries(GAPS))("marks each dependent figure for %s", (_name, gap) => {
    const built = build(gap);
    const unmarked = gap.figures.filter((path) => at1(built, path)?.partial !== true);
    expect(unmarked).toEqual([]);
    if (gap.coverage) expect(built.coverage).toMatchObject(gap.coverage);
  });

  // Requirement "an action that charged no step leaves no gap".
  // Writer: the step limit and the review-only refusal of `src/runtime.mjs`.
  test.each([
    ["the step limit", [action("run_worker", 10, 30)]],
    [
      "a refusal",
      [action("run_worker", 2, 30), { type: "refusal", reason: "r", stepsUsed: 2, at: at(31) }],
    ],
  ])("marks nothing for a dispatch that %s stopped", (_name, events) => {
    const stopped = headless([...turns(), ...events], {
      roles: roles(),
      options: { maxSteps: 10 },
      exitCode: 2,
    });
    const built = build({ sources: [source(stopped, meta(1))] });
    expect(built.coverage.omitted).toBe(0);
  });

  // Requirement "a complete ordinary batch has no partial mark".
  // Writer: `agent-loop batch`.
  test("marks nothing in a complete batch", () => {
    const built = build({ sources: [...batch(), source(complete(), meta(2))] });
    expect(built.totals.issuesAccepted).toBe(2);
    expect(JSON.stringify(built)).not.toContain('"partial":true');
  });
});

describe("mirrored gate transition", () => {
  const worker = ["worker", { status: "ok", response: "r" }];
  const reviewer = (fields) => [
    "reviewer",
    { status: "ok", response: "r", report: { checks: "ran" }, verdict: "accept", ...fields },
  ];
  const sequences = [
    [reviewer({})],
    [reviewer({}), worker],
    [reviewer({ report: { checks: "" } })],
    [reviewer({ report: null })],
    [reviewer({ verdict: "reject" })],
    [reviewer({ status: "error" })],
    [reviewer({}), reviewer({ status: "error", report: null })],
    [worker, reviewer({})],
  ];

  // Requirement "the mirrored transition cannot drift from `applyResult`".
  // Writer: the result events of `src/runtime.mjs`.
  test("holds the same accept as the runtime for each sequence", () => {
    for (const sequence of sequences) {
      const state = sequence.reduce(
        (held, [role, value]) => applyResult(held, role, value),
        freshGate(),
      );
      const mirrored = sequence.reduce(
        (held, [role, value]) => acceptedAfter(held, role, value),
        false,
      );
      expect(mirrored).toBe(state.acceptedSinceWorker);
    }
  });
});

describe("startup with no installed dependency", () => {
  // Requirement "the script loads in a fresh clone": every module it reaches is a Node built-in
  // or a file of the repository.
  // Writer: a clone before `npm install`.
  test("reaches no installed package", () => {
    const entry = fileURLToPath(new URL("../../scripts/transcript-cost.mjs", import.meta.url));
    const seen = new Set();
    const packages = new Set();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const found = readFileSync(file, "utf8").matchAll(
        /^(?:(?:import|export)[^;'"]*?from\s*|import\s*)"([^"]+)"|import\("([^"]+)"\)/gm,
      );
      for (const match of found) {
        const specifier = match[1] ?? match[2];
        if (specifier.startsWith(".")) queue.push(resolve(dirname(file), specifier));
        else if (!specifier.startsWith("node:")) packages.add(specifier);
      }
    }
    expect([...packages]).toEqual([]);
  });
});
