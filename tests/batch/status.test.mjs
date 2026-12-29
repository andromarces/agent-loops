import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { createBatchStore } from "../../src/batch/store.mjs";
import { createDecision, newDecisionId } from "../../src/batch/decisions.mjs";
import { compactBatchStatus, readBatchStatus } from "../../src/batch/status.mjs";
import { pageStdout } from "../gh-doubles.mjs";
import { removePath } from "../fs-helpers.mjs";

const sha = (char) => char.repeat(40);
const json = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const repoView = (slug) => json({ nameWithOwner: slug, url: `https://github.com/${slug}` });

/**
 * A gh double for the base-advance read of one open pull request. The pull request state is `state`
 * as REST names it, the head is `head`, the base branch head is `baseHead`, and the compare of the
 * two names `mergeBase`. A compare of `mergeBase` with `baseHead` returns `compareFiles`.
 */
function statusGh({
  slug = "owner/repo",
  state = "open",
  head = sha("a"),
  baseHead = sha("b"),
  mergeBase = sha("c"),
  prFiles = ["src/app.mjs"],
  compareFiles = [],
  failBaseHead = false,
  failCompare = false,
  omitMergeBase = false,
  omitAdvanceMergeBase = false,
  advanceMergeBase = null,
  advanceUrlTo = null,
} = {}) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    const endpoint = args[0] === "api" ? args[1] : null;
    if (args[0] === "repo" && args[1] === "view") return repoView(slug);
    if (args[0] === "pr" && args[1] === "view") {
      const fields = args[args.indexOf("--json") + 1] ?? "";
      if (fields.includes("state")) {
        return json({ state: "closed", baseRefName: "other", headRefOid: sha("f") });
      }
      return json({ changedFiles: prFiles.length, headRefOid: head, baseRefOid: baseHead });
    }
    const pulls = `repos/${slug}/pulls/`;
    if (endpoint?.startsWith(pulls) && /^\d+$/.test(endpoint.slice(pulls.length))) {
      return json({ state, base: { ref: "main" }, head: { sha: head } });
    }
    if (endpoint === `repos/${slug}/commits/main`) {
      if (failBaseHead) return { status: 1, stdout: "", stderr: "no base head" };
      return json({ sha: baseHead });
    }
    const compare = `repos/${slug}/compare/`;
    if (endpoint?.startsWith(compare)) {
      if (failCompare) return { status: 1, stdout: "", stderr: "no compare" };
      const range = endpoint.slice(compare.length).split("?")[0];
      const [from, to] = range.split("...");
      if (from === baseHead && to === head) {
        const reply = {
          url: `https://api.github.com/repos/${slug}/compare/${from}...${to}`,
          base_commit: { sha: from },
          files: [],
        };
        if (!omitMergeBase) reply.merge_base_commit = { sha: mergeBase };
        return json(reply);
      }
      const reply = {
        url: `https://api.github.com/repos/${slug}/compare/${from}...${advanceUrlTo ?? to}`,
        base_commit: { sha: from },
        files: compareFiles.map((filename) => ({ filename })),
      };
      if (!omitAdvanceMergeBase) reply.merge_base_commit = { sha: advanceMergeBase ?? from };
      return json(reply);
    }
    const page = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files\?per_page=100&page=(\d+)$/.exec(
      endpoint ?? "",
    );
    if (page !== null) {
      const start = (Number(page[2]) - 1) * 100;
      const list = prFiles.slice(start, start + 100);
      return { status: 0, stdout: pageStdout(list.map((filename) => ({ filename }))), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  return { gh, calls };
}
function manifest() {
  return {
    id: "b1",
    repo: "C:/repo",
    repoKey: "abcabcabcabc",
    createdAt: "2026-12-03T00:00:00.000Z",
    base: "main",
    workTreeRoot: "C:/repo-batch",
    issues: [1],
    items: [{ key: 1, kind: "issue", number: 1, mode: "work-first" }],
    status: "completed",
    settings: { loops: 1, maxSteps: 10 },
  };
}

function loop(overrides = {}) {
  return {
    issue: 1,
    key: 1,
    kind: "issue",
    number: 1,
    mode: "work-first",
    status: "succeeded",
    skipReason: null,
    reason: null,
    attempts: 1,
    branch: "batch/b1/1",
    workTree: null,
    transcript: null,
    log: null,
    pid: null,
    startTime: null,
    stepsUsed: 1,
    remainingSteps: 9,
    pr: 11,
    prUndeclared: null,
    cleanup: null,
    decision: null,
    blockingIssues: [],
    report: null,
    ...overrides,
  };
}

async function statusOf({ gh, loops = [loop()] }) {
  const runsRoot = await mkdtemp(join(tmpdir(), "batch-status-"));
  try {
    const store = manifest();
    store.issues = loops.map((entry) => entry.issue);
    store.items = loops.map((entry) => ({ key: entry.issue, kind: "issue", number: entry.issue }));
    await createBatchStore(runsRoot, store, loops);
    const status = await readBatchStatus({ runsRoot, id: store.id, gh });
    return { status, runsRoot };
  } finally {
    await removePath(runsRoot);
  }
}

// Usefulness: a base that did not advance adds no field, so a live status read never reports an
// overlap that no advance exists for.
test("a loop whose base did not advance reports no baseAdvanced field", async () => {
  const { gh, calls } = statusGh({ mergeBase: sha("b") });
  const { status } = await statusOf({ gh });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0]).not.toHaveProperty("baseAdvanceError");
  expect(calls.some((call) => String(call[1] ?? "").includes("/commits/"))).toBe(true);
  expect(calls.some((call) => String(call[1] ?? "").includes("/compare/"))).toBe(true);
});

// Usefulness: the pull request state comes from the REST pulls endpoint on the batch host, so
// GH_REPO cannot point the state read at another repository.
test("the pull request state read uses the REST pulls endpoint on the batch host", async () => {
  const { gh, calls } = statusGh({ compareFiles: ["src/app.mjs"] });
  const { status } = await statusOf({ gh });
  expect(status.loops[0].baseAdvanced).toEqual({
    from: sha("c"),
    to: sha("b"),
    overlappingPaths: ["src/app.mjs"],
  });
  const pullReads = calls.filter(
    (call) => call[0] === "api" && String(call[1] ?? "").endsWith("/pulls/11"),
  );
  expect(pullReads.length).toBeGreaterThanOrEqual(2);
  for (const call of pullReads) {
    expect(call).toContain("--hostname");
    expect(call[call.length - 1]).toBe("github.com");
  }
  expect(
    calls.some(
      (call) =>
        call[0] === "pr" &&
        call[1] === "view" &&
        String(call[call.indexOf("--json") + 1] ?? "").includes("state"),
    ),
  ).toBe(false);
});

// Usefulness: a repository named compare still reports its base advance, so the range check does
// not mistake the repository segment for the compare endpoint.
test("a repository named compare reports the base advance", async () => {
  const { gh } = statusGh({ slug: "sitespeedio/compare", compareFiles: ["src/app.mjs"] });
  const { status } = await statusOf({ gh });
  expect(status.loops[0].baseAdvanced).toEqual({
    from: sha("c"),
    to: sha("b"),
    overlappingPaths: ["src/app.mjs"],
  });
});

// Usefulness: a loop with no pull request number makes no read, so a queued loop adds no network
// call or error.
test("a loop with no pull request number makes no read", async () => {
  const { gh, calls } = statusGh();
  const { status } = await statusOf({ gh, loops: [loop({ pr: null, prUndeclared: null })] });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0]).not.toHaveProperty("baseAdvanceError");
  expect(calls).toEqual([]);
});

// Usefulness: a file-list compare reply without a merge base is unprovable, so it reports a read
// failure instead of an empty overlap.
test("a file-list compare reply without a merge base reports the read failure", async () => {
  const { gh } = statusGh({ compareFiles: ["src/app.mjs"], omitAdvanceMergeBase: true });
  const { status } = await statusOf({ gh });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0].baseAdvanceError).toBeTruthy();
});

// Usefulness: a file-list compare reply whose merge base differs from the first read is unprovable,
// so it reports a read failure instead of a partial file list.
test("a file-list compare reply with another merge base reports the read failure", async () => {
  const { gh } = statusGh({ advanceMergeBase: sha("d") });
  const { status } = await statusOf({ gh });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0].baseAdvanceError).toBeTruthy();
});

// Usefulness: a file-list compare reply for another range is unprovable, so it reports a read
// failure instead of a file list from another comparison.
test("a file-list compare reply for another range reports the read failure", async () => {
  const { gh } = statusGh({ advanceUrlTo: sha("e") });
  const { status } = await statusOf({ gh });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0].baseAdvanceError).toBeTruthy();
});

// Usefulness: an advanced base with no shared path holds an empty overlap list, so an advance
// never reads as a shared path.
test("an advanced base with no shared path reports an empty overlap list", async () => {
  const { gh } = statusGh({ compareFiles: ["docs/readme.md"] });
  const { status } = await statusOf({ gh });
  expect(status.loops[0].baseAdvanced).toEqual({
    from: sha("c"),
    to: sha("b"),
    overlappingPaths: [],
  });
  expect(status.loops[0].needsCombinedValidation).toBeUndefined();
});

// Usefulness: a shared path is listed and marks the loop for combined validation, so the owner
// sees which loop needs the merge validated.
test("an advanced base with a shared path marks the loop for combined validation", async () => {
  const { gh } = statusGh({ compareFiles: ["src/app.mjs"] });
  const { status } = await statusOf({ gh });
  expect(status.loops[0].baseAdvanced).toEqual({
    from: sha("c"),
    to: sha("b"),
    overlappingPaths: ["src/app.mjs"],
  });
  expect(status.loops[0].needsCombinedValidation).toBe(true);
});

// Usefulness: a failed base read reports the failure for that loop, never an empty overlap.
test("a failed base head read reports the read failure", async () => {
  const { gh } = statusGh({ failBaseHead: true });
  const { status } = await statusOf({ gh });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0].baseAdvanceError).toBeTruthy();
});

// Usefulness: a loop with no open pull request makes no base read, so a closed pull request adds
// no live read and no failure.
test("a loop with no open pull request makes no base read", async () => {
  const { gh, calls } = statusGh({ state: "closed" });
  const { status } = await statusOf({ gh });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0]).not.toHaveProperty("baseAdvanceError");
  expect(
    calls.some((call) => call[0] === "api" && String(call[1] ?? "").endsWith("/pulls/11")),
  ).toBe(true);
  expect(calls.some((call) => String(call[1] ?? "").includes("/commits/"))).toBe(false);
  expect(calls.some((call) => String(call[1] ?? "").includes("/compare/"))).toBe(false);
});

// Usefulness: one failed read reports on its loop only, so the other loop and the batch fields
// still print.
test("a failed base read leaves the other loop and fields in the status", async () => {
  const base = statusGh({ compareFiles: ["src/app.mjs"] });
  let baseReads = 0;
  const gh = async (args) => {
    if (args[0] === "api" && String(args[1] ?? "").includes("/commits/")) {
      baseReads += 1;
      if (baseReads === 1) return { status: 1, stdout: "", stderr: "no base head" };
    }
    return base.gh(args);
  };
  const second = loop({ issue: 2, key: 2, branch: "batch/b1/2", pr: 12 });
  const { status } = await statusOf({ gh, loops: [loop(), second] });
  expect(status.loops).toHaveLength(2);
  expect(status.loops[0].baseAdvanceError).toBeTruthy();
  expect(status.loops[1].baseAdvanced).toEqual({
    from: sha("c"),
    to: sha("b"),
    overlappingPaths: ["src/app.mjs"],
  });
  expect(status.overlapGroups).toEqual([]);
});

// Usefulness: a failed repository lookup is retried for the next loop, so one transient failure
// does not fail every open loop.
test("a failed repository lookup is retried for the next loop", async () => {
  const base = statusGh({ compareFiles: ["src/app.mjs"] });
  let repoReads = 0;
  const gh = async (args) => {
    if (args[0] === "repo" && args[1] === "view") {
      repoReads += 1;
      if (repoReads === 1) return { status: 1, stdout: "", stderr: "temporary failure" };
    }
    return base.gh(args);
  };
  const second = loop({ issue: 2, key: 2, branch: "batch/b1/2", pr: 12 });
  const { status } = await statusOf({ gh, loops: [loop(), second] });
  expect(status.loops[0].baseAdvanceError).toBeTruthy();
  expect(status.loops[1].baseAdvanced).toEqual({
    from: sha("c"),
    to: sha("b"),
    overlappingPaths: ["src/app.mjs"],
  });
});

// Usefulness: a failed compare read reports a read failure for that loop instead of an empty
// overlap.
test("a failed compare read reports the read failure", async () => {
  const { gh } = statusGh({ failCompare: true });
  const { status } = await statusOf({ gh });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0].baseAdvanceError).toBeTruthy();
});

// Usefulness: a compare reply without the merge base field is unprovable, so it reports a read
// failure instead of an empty overlap.
test("a compare reply without the merge base field reports the read failure", async () => {
  const { gh } = statusGh({ omitMergeBase: true });
  const { status } = await statusOf({ gh });
  expect(status.loops[0]).not.toHaveProperty("baseAdvanced");
  expect(status.loops[0].baseAdvanceError).toBeTruthy();
});

// Usefulness: a stored setup failure shows its recorded cause in batch status, so the owner reads
// it without rerunning the setup command (issue 2164).
test("a stored setup failure shows its cause", async () => {
  const error = "the setup command exited with code 127\nnpm: not found";
  const { status } = await statusOf({
    gh: statusGh().gh,
    loops: [
      loop({
        status: "failed",
        reason: "setup-failed",
        attempts: 0,
        report: {
          state: "no-attempt",
          summary: null,
          error,
          failedTurnTest: null,
          warnings: [],
          warningsOverflow: 0,
          transcriptRead: { ok: true },
        },
      }),
    ],
  });
  expect(status.loops[0].status).toBe("failed");
  expect(status.loops[0].reason).toBe("setup-failed");
  expect(status.loops[0].report.error).toBe(error);
});

// Usefulness: verifies batch status applies only the shape rule to a saved older checkpoint report:
// a download URL token is masked and a secret-named environment value stays unchanged (issue #2403,
// ADR 0275).
test("batch status masks a saved checkpoint report token and leaves an environment value unchanged", async () => {
  const syntheticUrl =
    "https://raw.githubusercontent.com/owner/repo/ref/file?token=SYNTHETICTOKEN123&x=1";
  const name = "AGENT_LOOP_SAVED_REPORT_TOKEN";
  const secret = "saved-report-secret-1234";
  const before = process.env[name];
  process.env[name] = secret;
  const { gh } = statusGh();
  const savedReport = {
    state: "read",
    summary: {
      changed: `read ${syntheticUrl}`,
      verified: `secret ${secret}`,
      deferred: "",
      notDone: "",
      open: "",
      notes: null,
    },
    error: null,
    failedTurnTest: null,
    warnings: [],
    warningsOverflow: 0,
    transcriptRead: { ok: true },
  };
  try {
    const { status, runsRoot } = await statusOf({ gh, loops: [loop({ report: savedReport })] });
    try {
      const printed = JSON.stringify(status);
      expect(printed).not.toContain("SYNTHETICTOKEN123");
      expect(status.loops[0].report.summary.changed).toContain("[redacted:token]");
      expect(status.loops[0].report.summary.verified).toBe(`secret ${secret}`);
    } finally {
      await removePath(runsRoot);
    }
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
});

// Requirement: batch status renders the step and recommendation of a decision that stores neither (issue #2665).
test.each([
  ["the work tree is not clean", "Commit every change", "resume"],
  ["the claim is held by another batch", "`abandon`", "abandon"],
  ["the claim is not held by this batch", "`resume`", "resume", "the claim could not be read: EIO"],
])(
  "a pending decision view for %s carries its step",
  async (reason, part, recommended, evidence) => {
    const runsRoot = await mkdtemp(join(tmpdir(), "batch-status-step-"));
    try {
      const store = manifest();
      store.issues = [1];
      store.items = [{ key: 1, kind: "issue", number: 1 }];
      const id = newDecisionId(store.id, 1, 1, reason);
      await createBatchStore(runsRoot, store, [loop({ status: "needs-owner", decision: id })]);
      await createDecision({
        runsRoot,
        batchId: store.id,
        id,
        issue: 1,
        attempt: 1,
        reason,
        evidence,
      });
      const status = await readBatchStatus({ runsRoot, id: store.id });
      expect(status.loops[0].decision.step).toContain(part);
      expect(status.loops[0].decision.recommended).toBe(recommended);
    } finally {
      await removePath(runsRoot);
    }
  },
);

// Usefulness: compact status omits every task-text source but keeps taskSource and all other fields (issue 2725).
test("compact status equals the full view except the named removals and bounded lists", () => {
  const paths = (prefix) => Array.from({ length: 21 }, (_, index) => `${prefix}${index}.mjs`);
  const source = { kind: "inline", time: "2026-01-01T00:00:00.000Z" };
  const full = {
    id: "b1",
    status: "completed",
    completion: { status: "completed", complete: false },
    items: [{ key: 1, kind: "issue", number: 1, task: "long per-item task" }],
    settings: { loops: 1, maxSteps: 10, taskTemplate: "long template task" },
    skipped: [
      {
        issue: 2,
        key: 2,
        kind: "issue",
        status: "skipped",
        task: "skipped task",
        taskText: "skipped taskText",
        taskOverride: "skipped override",
        text: "skipped text",
        taskSource: source,
      },
      {
        issue: 4,
        key: 4,
        kind: "issue",
        status: "skipped",
        task: "second skipped task",
        taskText: "second skipped taskText",
        taskOverride: "second skipped override",
        text: "second skipped text",
        taskSource: { kind: "file", name: "second.md" },
      },
    ],
    overlapGroups: [
      { pulls: [11, 12], paths: paths("group-a-") },
      { pulls: [13, 14], paths: paths("group-b-") },
    ],
    overlapIncomplete: [13, 15],
    trialMergeNotRun: "no overlap group",
    trialMergeSkippedGroups: [
      { pulls: [14, 15], reason: "fewer than two succeeded loop pull requests" },
    ],
    trialMergeGroups: [
      {
        pulls: [11, 12],
        paths: paths("trial-a-"),
        allPulls: true,
        cleanupError: "leftover work tree",
        trialMerge: {
          merges: [
            { pr: 11, head: "h1", conflicts: paths("conflict-a1-") },
            { pr: 12, head: "h2", conflicts: paths("conflict-a2-") },
          ],
          tests: "failed",
        },
      },
      {
        pulls: [13, 14],
        paths: paths("trial-b-"),
        allPulls: false,
        cleanupError: "leftover work tree 2",
        trialMerge: {
          merges: [
            { pr: 13, head: "h3", conflicts: paths("conflict-b1-") },
            { pr: 14, head: "h4", conflicts: paths("conflict-b2-") },
          ],
          tests: "passed",
        },
      },
    ],
    loops: [
      {
        issue: 1,
        status: "succeeded",
        task: "long rendered task",
        taskText: "long set task",
        taskOverride: "long override task",
        text: "long free-text task",
        taskSource: source,
        needsCombinedValidation: true,
        baseAdvanced: { from: "c", to: "b", overlappingPaths: paths("overlap-a-") },
        partial: true,
        partialReasons: ["not-done"],
        transcript: "transcript.json",
        report: {
          state: "read",
          summary: {
            deferred: "later",
            notDone: "remaining",
            open: "open item",
            notes: "task notes stay",
          },
          reviewerFindings: ["finding"],
          reviewerBlockers: ["blocker"],
          reviewerNotes: ["note"],
          reviewerDeferred: ["deferred"],
          lastTurnItems: { role: "worker", deferred: [], notes: ["note"], blockers: [] },
        },
        decision: {
          id: "d1",
          state: "pending",
          step: "Run resume now.",
          recommended: "resume",
          evidence: { task: "decision evidence stays" },
        },
      },
      {
        issue: 2,
        status: "succeeded",
        task: "second rendered task",
        taskText: "second set task",
        taskOverride: "second override task",
        text: "second free task",
        taskSource: { kind: "file", name: "task.md" },
        needsCombinedValidation: true,
        baseAdvanced: { from: "d", to: "c", overlappingPaths: paths("overlap-b-") },
      },
      {
        issue: 3,
        status: "succeeded",
        baseAdvanceError: "the compare read failed",
      },
    ],
  };
  const original = JSON.parse(JSON.stringify(full));
  const compact = compactBatchStatus(full);
  expect(full).toEqual(original);
  const { items, settings, loops, skipped, overlapGroups, trialMergeGroups, ...rest } = original;
  void items;
  void skipped;
  void loops;
  void overlapGroups;
  void trialMergeGroups;
  const first20 = (list) => list.slice(0, 20);
  const expected = {
    ...rest,
    settings: { loops: settings.loops, maxSteps: settings.maxSteps },
    skipped: full.skipped.map((entry) => ({ ...entry })),
    overlapGroups: full.overlapGroups.map((group) => ({
      ...group,
      paths: first20(group.paths),
      pathsTotal: group.paths.length,
    })),
    trialMergeGroups: full.trialMergeGroups.map((group) => ({
      ...group,
      paths: first20(group.paths),
      pathsTotal: group.paths.length,
      trialMerge: {
        ...group.trialMerge,
        merges: group.trialMerge.merges.map((merge) => ({
          ...merge,
          conflicts: first20(merge.conflicts),
          conflictsTotal: merge.conflicts.length,
        })),
      },
    })),
    loops: full.loops.map((entry) =>
      entry.baseAdvanced === undefined
        ? { ...entry }
        : {
            ...entry,
            baseAdvanced: {
              ...entry.baseAdvanced,
              overlappingPaths: first20(entry.baseAdvanced.overlappingPaths),
              overlappingPathsTotal: entry.baseAdvanced.overlappingPaths.length,
            },
          },
    ),
  };
  for (const entry of expected.skipped) {
    delete entry.task;
    delete entry.taskText;
    delete entry.taskOverride;
    delete entry.text;
  }
  for (const entry of expected.loops) {
    delete entry.task;
    delete entry.taskText;
    delete entry.taskOverride;
    delete entry.text;
  }
  expect(compact).toEqual(expected);
  expect(compact.loops[0].taskSource).toEqual(full.loops[0].taskSource);
  expect(compact.loops[0].report.summary.notes).toBe("task notes stay");
  expect(compact.loops[0].decision.evidence.task).toBe("decision evidence stays");
  expect(compact.loops[0].decision.step).toBe("Run resume now.");
  expect(compact.loops[0].decision.recommended).toBe("resume");
  expect(compact.loops[2].baseAdvanceError).toBe("the compare read failed");
});

// Usefulness: all four compact path lists keep 20 entries and report the total at 20 and 21 entries (issue 2725).
test("compact path lists keep the first 20 entries and the total for all four lists", () => {
  const paths = (prefix, count) =>
    Array.from({ length: count }, (_, index) => `${prefix}${index}.mjs`);
  for (const count of [20, 21]) {
    const full = {
      loops: [
        {
          issue: 1,
          task: "task",
          baseAdvanced: { from: "a", to: "b", overlappingPaths: paths("overlap", count) },
        },
      ],
      overlapGroups: [{ pulls: [1, 2], paths: paths("group", count) }],
      trialMergeGroups: [
        {
          pulls: [1, 2],
          paths: paths("trial", count),
          trialMerge: {
            merges: [
              { pr: 1, head: "h", conflicts: paths("conflict", count) },
              { pr: 2, head: "h2", conflicts: [] },
            ],
            tests: "failed",
          },
        },
      ],
    };
    const compact = compactBatchStatus(full);
    expect(compact.overlapGroups[0].paths).toEqual(paths("group", 20));
    expect(compact.overlapGroups[0].pathsTotal).toBe(count);
    expect(compact.trialMergeGroups[0].paths).toEqual(paths("trial", 20));
    expect(compact.trialMergeGroups[0].pathsTotal).toBe(count);
    expect(compact.trialMergeGroups[0].trialMerge.merges[0].conflicts).toEqual(
      paths("conflict", 20),
    );
    expect(compact.trialMergeGroups[0].trialMerge.merges[0].conflictsTotal).toBe(count);
    expect(compact.trialMergeGroups[0].trialMerge.merges[1].conflictsTotal).toBe(0);
    expect(compact.loops[0].baseAdvanced.overlappingPaths).toEqual(paths("overlap", 20));
    expect(compact.loops[0].baseAdvanced.overlappingPathsTotal).toBe(count);
    expect(full.overlapGroups[0].paths).toHaveLength(count);
  }
});

// Usefulness: issue #2793 bounds the command tail in compact status, and leaves an entry stored
// before the field unchanged.
test("compact status keeps the last 2000 characters of a command tail and its total", () => {
  const notPassed = {
    command: "test",
    status: "fail",
    exitCode: 1,
    tail: `${"x".repeat(3000)}last line`,
  };
  const compact = compactBatchStatus({
    loops: [],
    trialMergeGroups: [
      { pulls: [1, 2], paths: [], trialMerge: { merges: [], tests: "failed", notPassed } },
      { pulls: [3, 4], paths: [], trialMerge: { merges: [], tests: "failed" } },
    ],
  });
  const [bounded, old] = compact.trialMergeGroups.map((group) => group.trialMerge);
  expect(bounded.notPassed).toStrictEqual({
    ...notPassed,
    tail: notPassed.tail.slice(-2000),
    tailTotal: 3009,
  });
  expect(old).toStrictEqual({ merges: [], tests: "failed" });
  expect(notPassed.tail).toHaveLength(3009);
});

// Usefulness: issue #2793 prints the compact tail, so its cut may not start on half of a character.
test("a compact command tail starts on a whole character", () => {
  const notPassed = {
    command: "test",
    status: "fail",
    exitCode: 1,
    tail: `abc\u{1f600}${"x".repeat(1999)}`,
  };
  const compact = compactBatchStatus({
    loops: [],
    trialMergeGroups: [{ pulls: [1, 2], paths: [], trialMerge: { merges: [], notPassed } }],
  });
  expect(compact.trialMergeGroups[0].trialMerge.notPassed).toStrictEqual({
    ...notPassed,
    tail: "x".repeat(1999),
    tailTotal: 2004,
  });
});

// Usefulness: issue #2793 bounds the tail text of a whole batch, not only of each group, and keeps
// the other fields of each group.
test("compact status shares one total tail limit across the groups that did not pass", () => {
  const notPassed = { command: "setup", status: "fail", exitCode: 2, tail: "y".repeat(3000) };
  const tails = (count) => {
    const group = { pulls: [1, 2], paths: [], trialMerge: { merges: [], notPassed } };
    const passed = { pulls: [3, 4], paths: [], trialMerge: { merges: [], tests: "passed" } };
    const compact = compactBatchStatus({
      loops: [],
      trialMergeGroups: [...Array.from({ length: count }, () => group), passed],
    });
    expect(compact.trialMergeGroups.at(-1).trialMerge).toStrictEqual(passed.trialMerge);
    return compact.trialMergeGroups.slice(0, -1).map((item) => item.trialMerge.notPassed);
  };
  // Four groups keep the whole group limit, and more groups share the total.
  for (const [count, length] of [
    [4, 2000],
    [10, 800],
    [8001, 0],
  ]) {
    const bounded = tails(count);
    expect(bounded, `${count} groups`).toHaveLength(count);
    for (const entry of bounded) {
      expect(entry).toStrictEqual({ ...notPassed, tail: "y".repeat(length), tailTotal: 3000 });
    }
  }
});

// Usefulness: a partial stored record with a missing path list never crashes the compact projection (issue 2725).
test("compact status tolerates a missing path list", () => {
  const compact = compactBatchStatus({
    loops: [{ issue: 1, baseAdvanced: { from: "a", to: "b" } }],
    overlapGroups: [{ pulls: [1, 2] }],
    trialMergeGroups: [
      { pulls: [1, 2], trialMerge: { merges: [{ pr: 1, head: "h" }], tests: "failed" } },
    ],
  });
  expect(compact.overlapGroups[0]).toEqual({ pulls: [1, 2] });
  expect(compact.loops[0].baseAdvanced).toEqual({ from: "a", to: "b" });
  expect(compact.trialMergeGroups[0].trialMerge.merges[0]).toEqual({ pr: 1, head: "h" });
});
