import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";

// Answers `git` from memory for the tests that switch it on (see `cleanRepoGit` in git-helpers.mjs).
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

import { snapshot } from "../src/lib/snapshot.mjs";
import { runLoop } from "../src/runtime.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import {
  CLEAN_REPO_HEAD,
  cleanRepoGit,
  createCleanRepoDir,
  createTempRepo,
} from "./git-helpers.mjs";
import { freePlanGh, PASSING_RUN, prGateGh } from "./gh-doubles.mjs";
import { gateRoles, REVIEW_ACCEPT, REVIEW_REJECT, SUMMARY } from "./run-fixtures.mjs";

const OTHER_HEAD = "2".repeat(40);

// The reads of a required-check source: a compare must make none of them.
const REQUIRED_CHECK_READS = ["repo view", "rules/branches", "protection", "check-runs", "/status"];

const REVIEW_THEN_FINISH = [
  JSON.stringify({ action: "run_reviewer", prompt: "review" }),
  JSON.stringify({ action: "finish", summary: SUMMARY }),
];

/** Runs a headless `--compare-head 42` run on a clean repository, and returns the result and the events. */
async function runCompare(
  gh,
  {
    orchReplies = REVIEW_THEN_FINISH,
    maxSteps = 5,
    workReplies = [],
    revReplies = [REVIEW_ACCEPT],
    ...extra
  } = {},
) {
  gitDouble.answer = cleanRepoGit;
  const repo = await createCleanRepoDir();
  const orch = scripted(orchReplies);
  const work = scripted(workReplies);
  const rev = scripted(revReplies);
  const events = [];
  try {
    const result = await runLoop({
      task: "Update PR 42 on a repository whose required-check sources are unreadable.",
      cwd: repo,
      maxSteps,
      compareHead: 42,
      copyLocalFiles: false,
      gh,
      roles: gateRoles(),
      agents: { orch, work, rev },
      onEvent: (event) => events.push(event),
      ...extra,
    });
    return { result, orch, rev, work, events };
  } finally {
    gitDouble.answer = null;
    await removePath(repo);
  }
}

// Usefulness: verifies acceptance of #1104 — on a repository whose required-check sources are
// unreadable, a finish whose PR head equals the reviewed head records a verified compare, exits 0, and
// leaves no unresolved-compare event, so a matched head differs from an unreadable one. It reads no
// required-check source.
test("a headless compare-head run finishes with a verified compare on a matching clean head", async () => {
  const calls = [];
  const { result, events } = await runCompare(freePlanGh(CLEAN_REPO_HEAD, calls));
  expect(result.exitCode).toBe(0);
  expect(result.headCompare).toBe("verified");
  expect(result.unresolvedCompare).toBe(false);
  expect(events.filter((e) => e.type === "head-compare")).toMatchObject([{ pr: 42 }]);
  expect(events.some((e) => e.type === "unresolved-compare")).toBe(false);
  for (const read of REQUIRED_CHECK_READS) {
    expect(calls.filter((call) => call.includes(read))).toEqual([]);
  }
});

// Usefulness: issue #2335 review — a compare-head run opens the worker body-edit gate for its known PR.
test("a headless compare-head run renders the worker body-edit rules", async () => {
  const { work } = await runCompare(freePlanGh(CLEAN_REPO_HEAD), {
    orchReplies: [
      JSON.stringify({ action: "run_worker", prompt: "edit the body" }),
      JSON.stringify({ action: "abort", reason: "stop after the worker turn" }),
    ],
    maxSteps: 5,
    workReplies: ["worker did task"],
  });
  expect(work.recorded[0].prompt).toContain("Run the whole edit of a shared issue");
  expect(work.recorded[0].prompt).toContain("--replace <first file> <edited file>");
});

// Usefulness: verifies #2090: a compare-head run names its PR in the reviewer prompt.
// The title and body check then reads the PR that the compare records.
test("a headless compare-head run names its PR and checks its title and body", async () => {
  const { rev } = await runCompare(freePlanGh(CLEAN_REPO_HEAD));
  const prompt = rev.recorded[0].prompt;
  expect(prompt).toContain("This prompt names PR 42.");
  expect(prompt).toContain(
    "When the task or this prompt names a pull request, check that each claim in the pull request body matches the reviewed head.",
  );
});

// Usefulness: verifies a PR head that differs from the reviewed head refuses the finish, so a
// moved PR is never recorded as a verified compare.
test("a headless compare-head run refuses a finish when the PR head differs from the reviewed head", async () => {
  const { result, events } = await runCompare(freePlanGh(OTHER_HEAD), { maxSteps: 1 });
  expect(result.exitCode).toBe(1);
  expect(result.reason).toContain("the PR head differs from the reviewed commit");
  expect(result.headCompare).toBeUndefined();
  expect(events.some((e) => e.type === "head-compare")).toBe(false);
});

// Usefulness: verifies a reviewed work tree that is not clean refuses the finish, because the
// compare speaks for the committed head only.
test("a headless compare-head run refuses a finish when the reviewed tree is not clean", async () => {
  const repo = await createTempRepo();
  try {
    const head = (await snapshot(repo)).head;
    await writeFile(join(repo, "uncommitted.txt"), "x");
    const events = [];
    const result = await runLoop({
      task: "Update PR 42.",
      cwd: repo,
      maxSteps: 1,
      compareHead: 42,
      gh: freePlanGh(head),
      roles: gateRoles(),
      agents: {
        orch: scripted(REVIEW_THEN_FINISH),
        work: scripted([]),
        rev: scripted([REVIEW_ACCEPT]),
      },
      onEvent: (event) => events.push(event),
    });
    expect(result.exitCode).toBe(1);
    expect(result.reason).toContain("the reviewed work tree is not clean");
    expect(events.some((e) => e.type === "head-compare")).toBe(false);
  } finally {
    await removePath(repo);
  }
});

// Usefulness: verifies a finish with no reviewer turn is refused, because the compare reads the
// reviewed head that only a reviewer turn establishes.
test("a headless compare-head run refuses a finish before any reviewer turn", async () => {
  const { result } = await runCompare(freePlanGh(CLEAN_REPO_HEAD), {
    orchReplies: Array(2).fill(JSON.stringify({ action: "finish", summary: SUMMARY })),
    maxSteps: 1,
  });
  expect(result.exitCode).toBe(1);
  expect(result.reason).toContain("the latest reviewer turn has no reviewed state");
});

// Usefulness: verifies a worker turn after an accept names the turn order, so the refused compare
// does not read as a reviewer fault (#1509).
test("a headless compare-head run names a worker turn after an accepted review", async () => {
  const { result } = await runCompare(freePlanGh(CLEAN_REPO_HEAD), {
    orchReplies: [
      JSON.stringify({ action: "run_reviewer", prompt: "review" }),
      JSON.stringify({ action: "run_worker", prompt: "work" }),
      JSON.stringify({ action: "finish", summary: SUMMARY }),
      JSON.stringify({ action: "finish", summary: SUMMARY }),
    ],
    workReplies: ["worker edited after the review"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.reason).toContain(
    "a worker turn ran after the last review, and a reviewer turn on the current state must come before finish",
  );
});

// Usefulness: verifies a worker turn after a reject names the turn order too, so the compare wording
// does not depend on the verdict (#1509).
test("a headless compare-head run names a worker turn after a rejected review", async () => {
  const { result } = await runCompare(freePlanGh(CLEAN_REPO_HEAD), {
    orchReplies: [
      JSON.stringify({ action: "run_reviewer", prompt: "review" }),
      JSON.stringify({ action: "run_worker", prompt: "work" }),
      JSON.stringify({ action: "finish", summary: SUMMARY }),
      JSON.stringify({ action: "finish", summary: SUMMARY }),
    ],
    workReplies: ["worker edited after the review"],
    revReplies: [REVIEW_REJECT],
  });
  expect(result.exitCode).toBe(1);
  expect(result.reason).toContain(
    "a worker turn ran after the last review, and a reviewer turn on the current state must come before finish",
  );
});

// Usefulness: verifies a failed reviewer turn keeps the no-reviewed-state refusal when no worker turn
// follows it, so the compare still reports a missing review (#1509).
test("a headless compare-head run keeps the no-reviewed-state refusal after a failed reviewer turn", async () => {
  const { result } = await runCompare(freePlanGh(CLEAN_REPO_HEAD), {
    orchReplies: [
      JSON.stringify({ action: "run_reviewer", prompt: "review" }),
      JSON.stringify({ action: "finish", summary: SUMMARY }),
      JSON.stringify({ action: "finish", summary: SUMMARY }),
    ],
    revReplies: [
      () => {
        throw new Error("reviewer CLI failed");
      },
    ],
  });
  expect(result.exitCode).toBe(1);
  expect(result.reason).toContain("the latest reviewer turn has no reviewed state");
  expect(result.reason).not.toContain("a worker turn ran after the last review");
});

// Usefulness: verifies the marker is refused beside the compare, so one head never records two outcomes.
test("a headless compare-head run refuses a finish that also sets unresolvedCompare before any GitHub read", async () => {
  const calls = [];
  const { result, events } = await runCompare(freePlanGh(CLEAN_REPO_HEAD, calls), {
    orchReplies: [
      JSON.stringify({ action: "run_reviewer", prompt: "review" }),
      JSON.stringify({ action: "finish", summary: SUMMARY, unresolvedCompare: true }),
      JSON.stringify({ action: "finish", summary: SUMMARY, unresolvedCompare: true }),
    ],
  });
  expect(result.exitCode).toBe(1);
  expect(result.reason).toContain("--compare-head cannot be combined with unresolvedCompare");
  expect(calls).toEqual([]);
  expect(events.some((e) => e.type === "head-compare")).toBe(false);
});

// Usefulness: verifies the runtime refuses the compare beside a PR input before any child turn, as
// the command line does, so a caller that skips the parser cannot record two outcomes for one PR.
test("a headless compare-head run is refused beside a PR input before any turn", async () => {
  for (const input of [{ pr: 42 }, { requireCi: 42 }]) {
    await expect(runCompare(freePlanGh(CLEAN_REPO_HEAD), input)).rejects.toThrow(
      "--compare-head cannot be combined with --pr or --require-ci",
    );
  }
});

// Usefulness: verifies the orchestrator prompt states the compare and its limit, so the
// orchestrator neither compares the head itself nor claims a check result from it.
test("the orchestrator prompt of a compare-head run names the compare and refuses the marker", async () => {
  const { orch } = await runCompare(freePlanGh(CLEAN_REPO_HEAD));
  const prompt = orch.recorded[0].prompt;
  expect(prompt).toContain("--compare-head 42");
  expect(prompt).toContain("reads no required-check source");
  expect(prompt).toContain('"unresolvedCompare": true is refused');
});

// Usefulness: a continuation refuses a compare of another PR, so one declaration keeps its own gate.
test("a headless compare-head run refuses a continuation of another declared PR", async () => {
  await expect(
    runCompare(freePlanGh(CLEAN_REPO_HEAD), {
      continued: true,
      earlierPr: 42,
      compareHead: 43,
    }),
  ).rejects.toThrow("--compare-head 43 cannot be combined with a continuation of PR 42");
});

// Usefulness: #2101 — a same-PR continuation compares the head when the rulesets are unreadable.
test("a headless compare-head run continues its own declared PR and finishes with the compare", async () => {
  const calls = [];
  const { result, events } = await runCompare(freePlanGh(CLEAN_REPO_HEAD, calls), {
    continued: true,
    earlierPr: 42,
  });
  expect(result.exitCode).toBe(0);
  expect(result.headCompare).toBe("verified");
  expect(events.filter((e) => e.type === "head-compare")).toMatchObject([{ pr: 42 }]);
  expect(events.some((e) => e.type === "pr-declared")).toBe(false);
  expect(
    calls.filter(
      (call) =>
        call.includes("check-runs") || call.includes("/status") || call.includes("pr checks"),
    ),
  ).toEqual([]);
});

// Usefulness: #2101 — a result without the code keeps its gate, so a failing required check refuses.
test("a headless compare-head run refuses a same-PR continuation when the rulesets are readable", async () => {
  const failing = [{ ...PASSING_RUN, conclusion: "failure" }];
  await expect(
    runCompare(prGateGh(CLEAN_REPO_HEAD, [], failing), { continued: true, earlierPr: 42 }),
  ).rejects.toThrow("cannot replace PR 42");
});

// The `gh` state of an unreadable-source repository whose one PR read is changed by `reply`.
function changedPr(reply) {
  const read = freePlanGh(CLEAN_REPO_HEAD);
  return async (args, ...rest) => {
    const result = await read(args, ...rest);
    return args[0] === "pr" && args[1] === "view" ? reply(result) : result;
  };
}

const prState = (state) =>
  changedPr((result) => ({
    ...result,
    stdout: JSON.stringify({ ...JSON.parse(result.stdout), state }),
  }));

const WORKER_THEN_FINISH = [
  JSON.stringify({ action: "run_worker", prompt: "work" }),
  ...REVIEW_THEN_FINISH,
];

// Usefulness: issue #2584 — a batch resume passes --compare-head to a continuation of a run that
// declared no PR, with and without a worker turn. Not redundant: the other continuation cases hold
// a declared PR.
test.each([
  ["no worker turn", REVIEW_THEN_FINISH, []],
  ["a worker turn", WORKER_THEN_FINISH, ["worker pushed"]],
])(
  "a continuation with no declared PR and %s finishes through the head compare",
  async (_name, orchReplies, workReplies) => {
    const { result, events } = await runCompare(freePlanGh(CLEAN_REPO_HEAD), {
      continued: true,
      orchReplies,
      workReplies,
    });
    expect(result.exitCode).toBe(0);
    expect(events.filter((e) => e.type === "head-compare")).toMatchObject([{ pr: 42 }]);
  },
);

// Usefulness: issue #2584 — a head that moved after the interrupt, a PR closed or merged in the
// meantime, and an unreadable PR refuse the finish of that continuation. Not redundant: the other
// refusal cases start a fresh run.
test.each([
  ["moved its head", () => freePlanGh(OTHER_HEAD), "the PR head differs from the reviewed commit"],
  ["is closed", () => prState("CLOSED"), "PR 42 is closed, not open"],
  ["is merged", () => prState("MERGED"), "PR 42 is merged, not open"],
  [
    "cannot be read",
    () => changedPr(() => ({ status: 1, stdout: "", stderr: "gh: read failed" })),
    "the PR head compare could not be evaluated",
  ],
])("a continuation refuses a PR that %s", async (_name, gh, reason) => {
  const { result, events } = await runCompare(gh(), { continued: true, maxSteps: 1 });
  expect(result.exitCode).toBe(1);
  expect(result.reason).toContain(reason);
  expect(events.some((e) => e.type === "head-compare")).toBe(false);
});
