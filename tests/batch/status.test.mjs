import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { createBatchStore } from "../../src/batch/store.mjs";
import { createDecision, newDecisionId } from "../../src/batch/decisions.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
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
