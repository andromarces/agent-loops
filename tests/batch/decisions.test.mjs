import { mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { expect, test, vi } from "vite-plus/test";
import {
  ABANDON_REASON,
  SKIP_REASON,
  UNVERIFIED_STEPS_OPTIONS,
  answerDecision,
  createDecision,
  createOwnerDecisions,
  decisionNoticeText,
  resumeAdviceOf,
  newDecisionId,
  readAnswer,
  readDecision,
} from "../../src/batch/decisions.mjs";
import { NOTIFY_MAX_CHARS, notificationInvocation } from "../../src/batch/notifier.mjs";
import { readBatchStatus } from "../../src/batch/status.mjs";
import { newBatchId } from "../../src/batch/loop-records.mjs";
import {
  acquireClaim,
  batchPaths,
  createBatchStore,
  readLoop,
  updateLoop,
} from "../../src/batch/store.mjs";
import { removePath } from "../fs-helpers.mjs";

const REPO = "/work/repo";
const REPO_KEY = "abcabcabcabc";
const BATCH = "b1";

function manifest(id = BATCH, issues = [1, 2]) {
  return {
    id,
    repo: REPO,
    repoKey: REPO_KEY,
    createdAt: "2026-11-09T00:00:00.000Z",
    base: "main",
    workTreeRoot: "/work/root",
    issues,
    status: "running",
    settings: { loops: 1, maxSteps: 10 },
  };
}

function loop(issue, decision = null) {
  return {
    issue,
    status: decision === null ? "queued" : "needs-owner",
    skipReason: null,
    reason: decision === null ? null : "a reason",
    attempts: decision === null ? 0 : 1,
    branch: `batch/${BATCH}/${issue}`,
    workTree: null,
    transcript: `/work/transcript-${issue}.json`,
    log: null,
    pid: null,
    startTime: null,
    stepsUsed: decision === null ? 0 : 2,
    remainingSteps: decision === null ? 10 : 8,
    pr: null,
    cleanup: null,
    decision,
    decisionAnswer: null,
    blockingIssues: [],
  };
}

function longStore(batchId, key) {
  return {
    manifest: { ...manifest(batchId, [key]), items: [{ key }] },
    loop: (overrides = {}) => ({
      ...loop(key),
      attempts: Number.MAX_SAFE_INTEGER,
      branch: `batch/${batchId}/${key}`,
      ...overrides,
    }),
  };
}

async function storeFor() {
  const root = await mkdtemp(join(tmpdir(), "batch-decisions-"));
  const first = newDecisionId(BATCH, 1, 1, "a reason");
  const second = newDecisionId(BATCH, 2, 1, "another reason");
  await createBatchStore(root, manifest(), [loop(1, first), loop(2, second)]);
  await createDecision({
    runsRoot: root,
    batchId: BATCH,
    id: first,
    issue: 1,
    attempt: 1,
    reason: "a reason",
    evidence: "the remote state",
  });
  await createDecision({
    runsRoot: root,
    batchId: BATCH,
    id: second,
    issue: 2,
    attempt: 1,
    reason: "another reason",
    evidence: "the local state",
  });
  return { root, first, second };
}

// Usefulness: the decision id is stable for one state and unique across reasons and attempts.
test("a decision id names the batch, issue, attempt, and reason", () => {
  expect(newDecisionId("b1", 3, 2, "x")).toBe(newDecisionId("b1", 3, 2, "x"));
  expect(newDecisionId("b1", 3, 2, "x")).not.toBe(newDecisionId("b1", 3, 2, "y"));
  expect(newDecisionId("b1", 3, 2, "x")).not.toBe(newDecisionId("b1", 3, 3, "x"));
});

// Requirement: a main decision record without taskDigest stays readable and unchanged.
// Usefulness: verifies branch readers accept the new decision field's absence.
test("a decision record without a task digest stays readable", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-decisions-"));
  try {
    const id = newDecisionId(BATCH, 1, 1, "worker-rate-limited");
    await createDecision({
      runsRoot: root,
      batchId: BATCH,
      id,
      issue: 1,
      attempt: 1,
      reason: "worker-rate-limited",
      evidence: null,
    });
    const read = await readDecision(root, BATCH, id);
    expect(read.ok).toBe(true);
    expect(read.decision).not.toHaveProperty("taskDigest");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a repeated create of one decision writes nothing and keeps the first record.
test("a decision create with an existing id writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "batch-decisions-"));
  try {
    const id = newDecisionId(BATCH, 1, 1, "a reason");
    const params = {
      runsRoot: root,
      batchId: BATCH,
      id,
      issue: 1,
      attempt: 1,
      reason: "a reason",
      evidence: null,
    };
    await createDecision(params);
    const file = batchPaths(root).decision(BATCH, id);
    const dir = batchPaths(root).decisions(BATCH);
    const before = await stat(file, { bigint: true });
    const beforeDir = await stat(dir, { bigint: true });
    const again = await createDecision(params);
    const after = await stat(file, { bigint: true });
    const afterDir = await stat(dir, { bigint: true });
    expect(again.created).toBe(false);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(afterDir.mtimeNs).toBe(beforeDir.mtimeNs);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a decision lists at least two options and one recommendation.
test("a decision holds two options and one recommendation", async () => {
  const { root, first } = await storeFor();
  try {
    const read = await readDecision(root, BATCH, first);
    expect(read.ok).toBe(true);
    expect(read.decision.options.length).toBeGreaterThanOrEqual(2);
    expect(read.decision.options.map((option) => option.key)).toContain(read.decision.recommended);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a partial decision file fails closed and is reported, never guessed.
test("a malformed decision file is refused", async () => {
  const { root, first } = await storeFor();
  try {
    await writeFile(batchPaths(root).decision(BATCH, first), "{");
    const read = await readDecision(root, BATCH, first);
    expect(read.ok).toBe(false);
  } finally {
    await removePath(root);
  }
});

// Usefulness: an unknown decision refuses an answer and writes no answer file.
test("an unknown decision is refused and writes nothing", async () => {
  const { root } = await storeFor();
  try {
    const result = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: "no-such-decision",
      option: "resume",
    });
    expect(result.ok).toBe(false);
    expect(result.usage).toBe(true);
    await expect(readdir(batchPaths(root).answers(BATCH))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await removePath(root);
  }
});

// Usefulness: a decision of another batch is refused under the named batch.
test("a decision of another batch is refused", async () => {
  const { root, first } = await storeFor();
  try {
    await createBatchStore(root, manifest("b2", [1]), [loop(1)]);
    const result = await answerDecision({
      runsRoot: root,
      batchId: "b2",
      decisionId: first,
      option: "resume",
    });
    expect(result.ok).toBe(false);
    await expect(readdir(batchPaths(root).answers(BATCH))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await removePath(root);
  }
});

// Usefulness: an option that the decision does not list is refused with no write.
test("an unlisted option is refused", async () => {
  const { root, first } = await storeFor();
  try {
    const result = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "force-push",
    });
    expect(result.ok).toBe(false);
    expect(result.usage).toBe(true);
    await expect(readdir(batchPaths(root).answers(BATCH))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await removePath(root);
  }
});

// Usefulness: two answers to one decision race safely, so exactly one wins.
test("two concurrent answers to one decision have one winner", async () => {
  const { root, first } = await storeFor();
  try {
    const params = { runsRoot: root, batchId: BATCH, decisionId: first, option: "resume" };
    const [a, b] = await Promise.all([answerDecision(params), answerDecision(params)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const answer = await readAnswer(root, BATCH, first);
    expect(answer.ok).toBe(true);
    expect(answer.answer.option).toBe("resume");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a resume answer returns the loop to the queue with its remaining budget.
test("a resume answer queues the loop", async () => {
  const { root, first } = await storeFor();
  try {
    const result = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "resume",
    });
    expect(result.ok).toBe(true);
    const loopRead = await readLoop(root, BATCH, 1);
    expect(loopRead).toMatchObject({
      status: "queued",
      decisionAnswer: "resume",
      remainingSteps: 8,
    });
  } finally {
    await removePath(root);
  }
});

// Usefulness: a resume answer queues a new attempt, so both finished-attempt stops lose the old
// report. Not redundant: the resume test above does not read the report.
test("a resume answer clears the report of both finished-attempt stops", async () => {
  for (const reason of ["pr-head-unresolved", "main-work-tree-changed"]) {
    const root = await mkdtemp(join(tmpdir(), "batch-decisions-resume-report-"));
    const id = newDecisionId(BATCH, 1, 1, reason);
    const report = { state: "read", summary: null, error: null, transcriptRead: { ok: true } };
    const target = { ...loop(1, id), reason, report };
    try {
      await createBatchStore(root, manifest(BATCH, [1]), [target]);
      await createDecision({
        runsRoot: root,
        batchId: BATCH,
        id,
        issue: 1,
        attempt: 1,
        reason,
        evidence: "the remote state",
      });
      const result = await answerDecision({
        runsRoot: root,
        batchId: BATCH,
        decisionId: id,
        option: "resume",
      });
      expect(result.ok).toBe(true);
      const queued = await readLoop(root, BATCH, 1);
      expect(queued.status).toBe("queued");
      expect(queued.report ?? null).toBeNull();
    } finally {
      await removePath(root);
    }
  }
});

// Usefulness: an abandon answer ends the loop and releases its claim.
test("an abandon answer fails the loop and releases its claim", async () => {
  const { root, first } = await storeFor();
  try {
    await acquireClaim(root, REPO_KEY, 1, { batchId: BATCH, pid: process.pid });
    const result = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "abandon",
    });
    expect(result.ok).toBe(true);
    expect(await readLoop(root, BATCH, 1)).toMatchObject({
      status: "failed",
      reason: ABANDON_REASON,
    });
    await expect(stat(batchPaths(root).claim(REPO_KEY, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await removePath(root);
  }
});

// Usefulness: an answer to one decision leaves another pending decision untouched.
test("an answer does not resolve another pending decision", async () => {
  const { root, first, second } = await storeFor();
  try {
    await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "resume",
    });
    expect(await readLoop(root, BATCH, 2)).toMatchObject({
      status: "needs-owner",
      decision: second,
    });
    await expect(stat(batchPaths(root).answer(BATCH, second))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await removePath(root);
  }
});

// Usefulness: an already answered decision is refused with no second write.
test("a second answer to one decision is refused", async () => {
  const { root, first } = await storeFor();
  try {
    await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "resume",
    });
    const second = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "abandon",
    });
    expect(second.ok).toBe(false);
    expect(second.usage).toBe(true);
    const read = await readAnswer(root, BATCH, first);
    expect(read.answer.option).toBe("resume");
  } finally {
    await removePath(root);
  }
});

// Usefulness: a malformed answer file fails closed and is never overwritten or guessed.
test("a malformed answer file is refused", async () => {
  const { root, first } = await storeFor();
  try {
    await mkdir(batchPaths(root).answers(BATCH), { recursive: true });
    await writeFile(batchPaths(root).answer(BATCH, first), "{");
    const result = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "resume",
    });
    expect(result.ok).toBe(false);
    expect(result.usage).not.toBe(true);
  } finally {
    await removePath(root);
  }
});

// Usefulness: a loop that already moved on refuses the answer of its old decision.
test("a stale loop refuses the answer", async () => {
  const { root, first } = await storeFor();
  try {
    await updateLoop(root, BATCH, 1, (value) => ({
      ...value,
      decision: null,
      status: "succeeded",
    }));
    const result = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "resume",
    });
    expect(result.ok).toBe(false);
    expect(result.usage).toBe(true);
    await expect(readdir(batchPaths(root).answers(BATCH))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await removePath(root);
  }
});

// Usefulness: an answer on a live loop keeps its process identity and its claim.
test("an answer on a live loop keeps its identity and claim", async () => {
  const { root, first } = await storeFor();
  const live = execa(process.execPath, ["-e", "setTimeout(() => {}, 8000)"]);
  live.catch(() => {});
  try {
    await acquireClaim(root, REPO_KEY, 1, { batchId: BATCH, pid: process.pid });
    await updateLoop(root, BATCH, 1, (loop) => ({
      ...loop,
      pid: live.pid,
      startTime: null,
    }));
    const result = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: first,
      option: "abandon",
    });
    expect(result.ok).toBe(true);
    const loop = await readLoop(root, BATCH, 1);
    expect(loop.pid).toBe(live.pid);
    expect(loop.status).toBe("needs-owner");
    expect((await stat(batchPaths(root).claim(REPO_KEY, 1))).isFile()).toBe(true);
  } finally {
    live.kill("SIGKILL");
    await removePath(root);
  }
});

// Usefulness: an answer with an unlisted option and no issue fails closed.
test("an answer with an unlisted option and no issue is refused", async () => {
  const { root, first } = await storeFor();
  try {
    await mkdir(batchPaths(root).answers(BATCH), { recursive: true });
    const file = batchPaths(root).answer(BATCH, first);
    await writeFile(
      file,
      JSON.stringify({ decisionId: first, batchId: BATCH, issue: 1, option: "force-push" }),
    );
    expect((await readAnswer(root, BATCH, first, ["resume", "abandon"], 1)).ok).toBe(false);
    await writeFile(file, JSON.stringify({ decisionId: first, batchId: BATCH, option: "resume" }));
    expect((await readAnswer(root, BATCH, first, ["resume"], 1)).ok).toBe(false);
  } finally {
    await removePath(root);
  }
});

// Usefulness: an unverified-steps decision offers no resume option that relaunches.
test("the unverified-steps options omit resume", () => {
  const keys = UNVERIFIED_STEPS_OPTIONS.map((option) => option.key);
  expect(keys).toEqual(["abandon", "skip"]);
  expect(keys).not.toContain("resume");
  expect(UNVERIFIED_STEPS_OPTIONS.filter((option) => option.recommended)).toHaveLength(1);
});

// Usefulness: a skip answer ends the loop as skipped and releases its claim.
test("a skip answer skips the loop and releases its claim", async () => {
  const { root } = await storeFor();
  try {
    const id = newDecisionId(BATCH, 1, 1, "unverified-steps");
    await createDecision({
      runsRoot: root,
      batchId: BATCH,
      id,
      issue: 1,
      attempt: 1,
      reason: "unverified-steps",
      evidence: "the transcript is missing",
      options: UNVERIFIED_STEPS_OPTIONS,
      recommended: "abandon",
    });
    await updateLoop(root, BATCH, 1, (loop) => ({
      ...loop,
      reason: "unverified-steps",
      decision: id,
    }));
    await acquireClaim(root, REPO_KEY, 1, { batchId: BATCH, pid: process.pid });
    const result = await answerDecision({
      runsRoot: root,
      batchId: BATCH,
      decisionId: id,
      option: "skip",
    });
    expect(result.ok).toBe(true);
    expect(await readLoop(root, BATCH, 1)).toMatchObject({
      status: "skipped",
      skipReason: SKIP_REASON,
    });
    await expect(stat(batchPaths(root).claim(REPO_KEY, 1))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await removePath(root);
  }
});

const WORK_TREE = { path: "/work/root/issue-1", branch: "batch/b1/1", base: "a".repeat(40) };

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const STEP_LOOP = { issue: 1, branch: WORK_TREE.branch, workTree: WORK_TREE };
// Every needs-owner reason of reconciliation, work tree verification, the claim checks, and the
// held session stop. `true` marks a reason that `resume` cannot pass, so `abandon` is recommended.
const REASONS = [
  ["the recorded work tree is missing", false],
  ["the recorded work tree identity changed", false],
  ["the recorded branch is not checked out", false],
  ["the recorded head is not checked out", false],
  ["another branch is checked out in the work tree", false],
  ["the work tree read failed: git rev-parse HEAD exit 128", false],
  ["the work tree status could not be read", false],
  ["the work tree is not clean", false],
  ["the work tree holds uncommitted changes", false],
  [
    "the work tree head does not descend from the base commit recorded at work-tree creation",
    false,
  ],
  ["the work tree head does not descend from the recorded pull request head", false],
  [`the work tree head does not descend from the last head ${SHA_B} that the loop recorded`, false],
  ["the ancestry of the work tree head could not be read", false],
  ["the local commit count could not be read", false],
  ["the local head differs from the head of pull request 5", false],
  ["the remote branch could not be read", false],
  ["the remote branch head differs from the local head", false],
  ["the remote branch is absent and the pull request read finds pull requests 5, 6", false],
  ["the read of pull request 5 failed: no reply", false],
  ["the read of pull request 5 returned unreadable JSON", false],
  ["the read of pull request 5 named no state", false],
  ["the pull request list read failed: no reply", false],
  ["the pull request list read returned no list", false],
  ["the pull request list read returned a malformed entry", false],
  ["the issue read named no state", false],
  ["the issue read failed: no reply", false],
  ["pull request 5 is merged with another head", false],
  ["pull request 5 is closed without a merge", false],
  [`pull request 5 head moved: the frozen head is ${SHA_A}, the current head is ${SHA_B}`, false],
  ["pull request 5 names another head", false],
  ["pull request 5 targets another base branch", false],
  ["the pull request comes from a fork", true],
  ["more than one open pull request names the branch", false],
  ["the transcript declares pull request 5, and the read does not find it", false],
  ["the transcript records undeclared pull request 5, and the read does not find it", false],
  ["the issue is closed by pull request 9 of another branch", false],
  ["the issue is closed and no pull request of this branch is merged", false],
  ["the merged pull request head lacks a local commit", false],
  ["the claim is not held by this batch", true],
  ["the claim is held by another batch", true],
  ["the claim could not be read", true],
  ["the claim could not be read: permission denied", false],
  ["process 4242 holds a role session of this loop", false],
  ["the held session check could not run", false],
];

// Requirement: each needs-owner reason has a step in short sentences, and names when `resume` cannot work (issue #2665).
test.each(REASONS)("the step for %s", (reason, abandon) => {
  const advice = resumeAdviceOf(reason, STEP_LOOP, { base: "main", batchId: BATCH });
  expect(advice.abandon).toBe(abandon);
  expect(advice.step).toContain("`abandon`");
  const sentences = advice.step.split(/(?<=\.) /);
  expect(sentences.length).toBeLessThanOrEqual(6);
  for (const sentence of sentences) expect(sentence.split(" ").length).toBeLessThanOrEqual(25);
  expect(advice.step).not.toMatch(/\b(should|would|may|might|could)\b/i);
});

// Requirement: a checkpoint that rules out every manual step turns the recommendation to abandon (issue #2665).
test.each([
  ["the recorded work tree is missing", { issue: 1 }],
  [
    `pull request 5 head moved: the frozen head is unknown, the current head is ${SHA_B}`,
    { issue: 1, kind: "pr", workTree: WORK_TREE },
  ],
])("the step for %s recommends abandon on a loop that cannot resume", (reason, subject) => {
  expect(resumeAdviceOf(reason, subject).abandon).toBe(true);
});

// Requirement: a claim stop has no manual recovery step (issue #2683).
test.each([
  ["the claim is held by another batch", { ...STEP_LOOP, workerRefusalEditsKept: true }],
  ["the claim is not held by this batch", { ...STEP_LOOP, workerRefusalEditsKept: true }],
  ["the claim could not be read", { ...STEP_LOOP, kind: "pr", workerRefusalEditsKept: true }],
])("the step for %s recommends abandon", (reason, subject) => {
  const advice = resumeAdviceOf(reason, subject);
  expect(advice.abandon).toBe(true);
  expect(advice.step).toContain("`abandon`");
  expect(advice.step).not.toContain("commit every change");
});

// Requirement: a claim read error keeps its resume advice (issue #2683).
test("the step for a claim read error keeps resume advice", () => {
  const advice = resumeAdviceOf("the claim could not be read: EACCES", STEP_LOOP);
  expect(advice.abandon).toBe(false);
  expect(advice.step).toContain("Repair the claim file read error");
});

// Requirement: a held-session check step names the failed read by evidence (issue #2683).
test.each([
  ["the transcript could not be read", "/runs/loop.transcript.jsonl"],
  ["the process table read failed", "process list read on this host"],
])("the held-session check step names %s", (evidence, expected) => {
  const advice = resumeAdviceOf(
    "the held session check could not run",
    { ...STEP_LOOP, transcript: "/runs/loop.transcript.jsonl" },
    { evidence },
  );
  expect(advice.abandon).toBe(false);
  expect(advice.step).toContain(expected);
  expect(advice.step).toContain("`resume`");
});

// Requirement: abandon is recommended only when no state that gives the reason can pass (issue #2665).
test.each([
  [
    "the ancestry of the work tree head could not be read",
    { issue: 1, workTree: { ...WORK_TREE, base: "short" } },
  ],
  [
    `pull request 5 head moved: the frozen head is ${SHA_A}, the current head is ${SHA_B}`,
    { ...STEP_LOOP, kind: "pr", mode: "review-only" },
  ],
  [
    `pull request 5 head moved: the frozen head is ${SHA_A}, the current head is ${SHA_B}`,
    { ...STEP_LOOP, kind: "pr", foreign: true },
  ],
])("the step for %s names the state that passes", (reason, subject) => {
  const advice = resumeAdviceOf(reason, subject);
  expect(advice.abandon).toBe(false);
  expect(advice.step).toContain("`abandon`");
});

// Requirement: a moved head step names both states that pass, and the other writer case (issue #2665).
test("the step of a moved head names the current head that passes", () => {
  const { step } = resumeAdviceOf(
    `pull request 5 head moved: the frozen head is ${SHA_A}, the current head is ${SHA_B}`,
    { issue: 1, kind: "pr", pr: 5, workTree: WORK_TREE },
  );
  expect(step).toContain(`is commit ${SHA_A} again`);
  expect(step).toContain(`set ${WORK_TREE.branch} to commit ${SHA_B}`);
  expect(step).toContain("If another writer moved the head and it stays there,");
  expect(step).not.toMatch(/transcript|cannot reach that state/);
});

// Requirement: a reason of another source keeps its decision as before (issue #2665).
test.each(["pr-head-unresolved", "unverified-steps", "main-work-tree-changed"])(
  "%s has no step",
  (reason) => {
    expect(resumeAdviceOf(reason, STEP_LOOP)).toBeNull();
  },
);

async function stopped(
  reason,
  { issue = 1, batchId = BATCH, workTree = WORK_TREE, evidence = reason } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "batch-decisions-"));
  const sent = [];
  await createBatchStore(root, manifest(batchId, [issue]), [{ ...loop(issue), workTree }]);
  const owner = createOwnerDecisions({
    runsRoot: root,
    batchId,
    repoKey: REPO_KEY,
    base: "main",
    pending: new Set(),
    changeLoop: (item, patch) =>
      updateLoop(root, batchId, item, (current) => ({ ...current, ...patch })),
    notify: async (event) => sent.push(notificationInvocation(event, "darwin").args[2]),
    loopOf: () => undefined,
  });
  await owner.markNeedsOwner(issue, reason, { evidence });
  const { decision: id } = await readLoop(root, batchId, issue);
  const { decision } = await readDecision(root, batchId, id);
  return { root, id, decision, text: sent[0] };
}

// Requirement: a decision or answer refusal names the item kind of the decision (issue #2832).
// Usefulness: the loop reason, batch status, and batch answer show these texts. Not redundant: no
// other case reads them.
test.each([
  [1, "issue"],
  ["pr-5", "pull request"],
  ["task-b", "task"],
])("the decision and answer refusals of item %s name its kind", async (item, kind) => {
  const root = await mkdtemp(join(tmpdir(), "batch-decisions-"));
  const noItemKey = `the decision has no ${kind}`;
  try {
    await createBatchStore(root, manifest(BATCH, [item]), [loop(item)]);
    const id = newDecisionId(BATCH, item, 0, "a reason");
    const file = batchPaths(root).decision(BATCH, id);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify({ id, batchId: BATCH }));
    const owner = createOwnerDecisions({
      runsRoot: root,
      batchId: BATCH,
      repoKey: REPO_KEY,
      base: "main",
      pending: new Set(),
      changeLoop: (key, patch) =>
        updateLoop(root, BATCH, key, (current) => ({ ...current, ...patch })),
      notify: async () => {},
      loopOf: () => undefined,
    });
    await owner.markNeedsOwner(item, "a reason");
    expect((await readLoop(root, BATCH, item)).reason).toBe(
      `the decision file is unreadable: ${noItemKey}`,
    );
    const status = await readBatchStatus({ runsRoot: root, id: BATCH });
    expect(status.loops[0].decision.error).toBe(noItemKey);
    const created = await createDecision({
      runsRoot: root,
      batchId: BATCH,
      id,
      issue: item,
      attempt: 0,
      reason: "a reason",
    });
    expect(created.error).toBe(noItemKey);
    const params = { runsRoot: root, batchId: BATCH, decisionId: id, option: "resume" };
    expect((await answerDecision(params)).reason).toBe(noItemKey);

    const answerFile = batchPaths(root).answer(BATCH, id);
    await mkdir(join(answerFile, ".."), { recursive: true });
    const answer = { decisionId: id, batchId: BATCH, option: "resume" };
    await writeFile(answerFile, JSON.stringify({ ...answer, issue: 9 }));
    expect((await readAnswer(root, BATCH, id, null, item)).reason).toBe(
      `the answer names another ${kind}`,
    );
    await writeFile(answerFile, JSON.stringify(answer));
    expect((await readAnswer(root, BATCH, id, null, item)).reason).toBe(
      `the answer has no ${kind}`,
    );
  } finally {
    await removePath(root);
  }
});

// Requirement: the notification names the step and the recommendation, and the record stores no step (issue #2665).
test.each([
  ["the work tree is not clean", "resume", true],
  ["the pull request comes from a fork", "abandon", true],
  ["pr-head-unresolved", "resume", false],
  ["the claim is not held by this batch", "resume", true, "the claim could not be read: EIO"],
])("the decision and notification for %s", async (reason, recommended, stepped, evidence) => {
  const { root, decision, text } = await stopped(reason, { evidence });
  try {
    expect(decision).not.toHaveProperty("step");
    expect(decision.recommended).toBe(recommended);
    expect(text).toContain(`Recommended: ${recommended}.`);
    const advice = resumeAdviceOf(reason, { issue: 1, workTree: WORK_TREE }, { evidence });
    expect(text.endsWith(`--option <key>\nBefore resume: ${advice?.step}`)).toBe(stepped);
  } finally {
    await removePath(root);
  }
});

// Requirement: a long reason, step, and task id never cut the answer command out of the notification (issue #2665).
test("a long reason and step keep the whole answer command in the notification", async () => {
  const issue = `task-${"k".repeat(64)}`;
  const batchId = newBatchId();
  const reason = `the work tree read failed: fatal: ${"long ".repeat(100)}`;
  const workTree = { ...WORK_TREE, path: `/work/${"long".repeat(150)}` };
  const { root, id, text } = await stopped(reason, { issue, batchId, workTree });
  try {
    expect(text.length).toBeLessThanOrEqual(NOTIFY_MAX_CHARS);
    expect(text).toContain(
      `Answer: agent-loop batch answer --batch ${batchId} --decision ${id} --option <key>\nBefore resume: Git must read`,
    );
    expect(text).toContain(
      `Batch ${batchId} task ${"k".repeat(64)} needs a decision: the work tree read failed`,
    );
    // Both parts are shortened inside the text, and each says so.
    expect(text).toMatch(/long[^.]*…\. Options:/);
    expect(text.endsWith("…")).toBe(true);
  } finally {
    await removePath(root);
  }
});

// Requirement: a step and a notification show no secret environment value or URL token (issue #2665).
test("the step and the notification are redacted", async () => {
  vi.stubEnv("STEP_TEST_TOKEN", "sekret-value-123456");
  const reason =
    "the work tree read failed: sekret-value-123456 https://raw.githubusercontent.com/o/r/f?token=abc123def456";
  const workTree = { ...WORK_TREE, path: "/work/sekret-value-123456" };
  const { root, text } = await stopped(reason, { workTree });
  try {
    expect(text).not.toMatch(/sekret-value|abc123def456/);
    const advice = resumeAdviceOf(reason, { issue: 1, workTree });
    expect(advice.step).not.toContain("sekret-value");
  } finally {
    vi.unstubAllEnvs();
    await removePath(root);
  }
});

// Requirement: the step of a pull request item never asks for a push that its frozen head refuses (issue #2665).
test.each([
  "the work tree is not clean",
  "the remote branch head differs from the local head",
  "the claim is held by another batch",
  "the ancestry of the work tree head could not be read",
])("the step of a pull request item for %s asks for no push", (reason) => {
  const subject = { kind: "pr", workerRefusalEditsKept: true, workTree: WORK_TREE };
  const { step } = resumeAdviceOf(reason, subject);
  expect(step).toMatch(/push nothing/i);
});

// Requirement: a detached pull request item is told to check out its recorded commit, not a branch (issue #2665).
test("the step of a detached item names the recorded commit", () => {
  const workTree = { ...WORK_TREE, detached: true, head: "b".repeat(40) };
  const reason = "another branch is checked out in the work tree";
  const { step } = resumeAdviceOf(reason, { issue: 1, workTree });
  expect(step).toContain(`commit ${workTree.head} checked out with a detached HEAD`);
  expect(step).not.toContain(workTree.branch);
});

// A command that a step can name reads state, or fetches into FETCH_HEAD.
const SAFE_COMMAND =
  /^(git status --porcelain --untracked-files=all|git fetch origin refs\/pull\/(\d+|N)\/head|gh pr view \d+( --json headRefName)?|gh pr list --head \S+ --state (all|merged)|gh issue view \d+|resume|abandon)$/;

// Requirement: a step holds only commands that cannot lose work, for each reason and loop kind (issue #2665).
test("no step holds a command that changes a branch, a work tree, or GitHub", () => {
  const subjects = [
    STEP_LOOP,
    { ...STEP_LOOP, kind: "pr", pr: 5, head: SHA_A },
    { issue: 1, workTree: { ...WORK_TREE, detached: true, head: SHA_B } },
  ];
  for (const subject of subjects) {
    for (const [reason] of REASONS) {
      const { step } = resumeAdviceOf(reason, subject, { base: "main" });
      for (const [, command] of step.matchAll(/`([^`]+)`/g)) {
        expect(command, `${reason}: ${command}`).toMatch(SAFE_COMMAND);
      }
    }
  }
});

// Requirement: a claim read error keeps resume, and a missing claim recommends abandon (issue #2665).
test.each([
  ["the claim could not be read: EACCES", false],
  ["the claim is not held by this batch", true],
  ["the claim is held by another batch", true],
])("the claim step follows the evidence %s", (evidence, abandon) => {
  const reason = "the claim is not held by this batch";
  expect(resumeAdviceOf(reason, STEP_LOOP, { evidence }).abandon).toBe(abandon);
});

// Requirement: an absent remote branch recommends abandon only beside an unmerged fork pull request (issue #2665).
test.each([
  ["pull request 5 is CLOSED", false, "reopen pull request 5"],
  ["pull request 5 is CLOSED; pull request 6 is CLOSED", false, "leave one unmerged"],
  ["pull request 5 is OPEN", false, "holds the head of pull request 5"],
  ["pull request 5 is MERGED; pull request 6 is OPEN from a fork", true, "A fork"],
  ["pull request 5 is CLOSED from a fork", true, "A fork"],
  ["pull request 5 is MERGED from a fork", false, "is merged. Push"],
  ["pull request 5 is MERGED; pull request 6 is MERGED", false, "is merged. Push"],
])("the absent branch step follows the pull request states: %s", (evidence, abandon, part) => {
  const reason = "the remote branch is absent and the pull request read finds pull requests 5, 6";
  const advice = resumeAdviceOf(reason, STEP_LOOP, { evidence });
  expect(advice.abandon).toBe(abandon);
  expect(advice.step).toContain(part);
});

// Requirement: unreadable ancestry names each commit that the proof can need (issue #2665).
test("the ancestry step names the base commit and the last recorded head", () => {
  const { step } = resumeAdviceOf(
    "the ancestry of the work tree head could not be read",
    STEP_LOOP,
    { evidence: `the last recorded head is ${SHA_B}` },
  );
  expect(step).toContain(WORK_TREE.base);
  expect(step).toContain(SHA_B);
});

// Requirement: a moved pull item head advises a new batch, and never a rewrite of the branch (issue #2665).
test("the step of a moved head advises a new batch", () => {
  const { step } = resumeAdviceOf(
    `pull request 5 head moved: the frozen head is ${SHA_A}, the current head is ${SHA_B}`,
    { issue: 1, kind: "pr", pr: 5, workTree: WORK_TREE },
  );
  expect(step).toContain("start a new batch for pull request 5 at its current head");
  expect(step).toContain("a push with no force if the branch owner agrees");
  expect(step).not.toMatch(/--force|force[- ]push|git push/);
});

// Requirement: an unreadable pull item branch step names the restore at the frozen head (issue #2665).
test("the step of an unreadable pull item branch names the restore that passes", () => {
  const subject = { ...STEP_LOOP, kind: "pr", head: SHA_A };
  const advice = resumeAdviceOf("the remote branch could not be read", subject);
  expect(advice.abandon).toBe(false);
  expect(advice.step).toContain(`restore it there at commit ${SHA_A}`);
  expect(advice.step).toContain("Answer `abandon` if the branch cannot be restored.");
});

// Requirement: the merged head step names the list read when the loop records another number (issue #2665).
test("the merged head step names how to find the merged pull request", () => {
  const { step } = resumeAdviceOf("the merged pull request head lacks a local commit", {
    ...STEP_LOOP,
    pr: 5,
  });
  expect(step).toContain(`\`gh pr list --head ${WORK_TREE.branch} --state merged\``);
  expect(step).toContain("If pull request 5 is merged, use it.");
});

// Requirement: the answer command survives the longest legal ids and a long Git error (issue #2665).
test("the longest ids keep the whole answer command in the notification", () => {
  const batchId = `b${"a".repeat(127)}`;
  const issue = `task-${"k".repeat(64)}`;
  const reason = `the work tree read failed: fatal: ${"long ".repeat(100)}`;
  const decisionId = `${newDecisionId(batchId, issue, 999, reason)}-0a1b2c3d`;
  const workTree = { ...WORK_TREE, path: `/work/${"long".repeat(150)}` };
  const text = decisionNoticeText({
    batchId,
    issue,
    decisionId,
    reason,
    options: "resume, abandon",
    recommended: "resume",
    step: resumeAdviceOf(reason, { issue, workTree }).step,
  });
  const event = { kind: "decision", title: "Batch decision needed", text };
  const shown = notificationInvocation(event, "darwin").args[2];
  expect(shown.length).toBeLessThanOrEqual(NOTIFY_MAX_CHARS);
  expect(shown).toContain(
    `agent-loop batch answer --batch ${batchId} --decision ${decisionId} --option <key>`,
  );
});

// Requirement: a 128-char batch id and longest task key store, show, and answer a decision (issue #2687).
test("a 128-character batch id and longest task key stores, shows, and answers a decision", async () => {
  const root = await mkdtemp(join(tmpdir(), "bd-"));
  try {
    const batchId = "b".repeat(128);
    const key = `task-${"a".repeat(64)}`;
    const reason = "the work tree is not clean";
    const { manifest: batch, loop: loopRecord } = longStore(batchId, key);
    await createBatchStore(root, batch, [loopRecord()]);

    const sent = [];
    const pending = new Set();
    const owner = createOwnerDecisions({
      runsRoot: root,
      batchId,
      repoKey: REPO_KEY,
      base: "main",
      pending,
      changeLoop: (itemKey, patch) =>
        updateLoop(root, batchId, itemKey, (current) => ({ ...current, ...patch })),
      notify: async (event) => sent.push(event.text),
      loopOf: () => undefined,
    });

    const created = await owner.markNeedsOwner(key, reason, { evidence: reason });
    expect(created).toBe(true);
    expect(sent).toHaveLength(1);

    const afterFirst = await readLoop(root, batchId, key);
    expect(afterFirst.status).toBe("needs-owner");
    const firstId = afterFirst.decision;
    expect(typeof firstId).toBe("string");
    expect(Buffer.byteLength(`${firstId}.json`)).toBe(234);

    const status = await readBatchStatus({ runsRoot: root, id: batchId });
    const view = status.loops[0].decision;
    expect(view.state).toBe("pending");
    expect(view.id).toBe(firstId);

    const command = `Answer: agent-loop batch answer --batch ${batchId} --decision ${firstId} --option <key>`;
    expect(sent[0]).toContain(command);
    expect(sent[0].length).toBeLessThanOrEqual(NOTIFY_MAX_CHARS);

    const answered = await answerDecision({
      runsRoot: root,
      batchId,
      decisionId: firstId,
      option: "resume",
    });
    expect(answered.ok).toBe(true);

    const afterAnswer = await readLoop(root, batchId, key);
    expect(afterAnswer.status).toBe("queued");
    expect(afterAnswer.decisionAnswer).toBe("resume");

    const createdAgain = await owner.markNeedsOwner(key, reason, { evidence: reason });
    expect(createdAgain).toBe(true);
    const afterSecond = await readLoop(root, batchId, key);
    const secondId = afterSecond.decision;
    expect(secondId).not.toBe(firstId);
    expect(secondId.startsWith(firstId + "-")).toBe(true);
    expect(Buffer.byteLength(`${secondId}.json`)).toBe(243);

    const secondStatus = await readBatchStatus({ runsRoot: root, id: batchId });
    expect(secondStatus.loops[0].decision.state).toBe("pending");
    expect(secondStatus.loops[0].decision.id).toBe(secondId);

    const answerSecond = await answerDecision({
      runsRoot: root,
      batchId,
      decisionId: secondId,
      option: "abandon",
    });
    expect(answerSecond.ok).toBe(true);

    const decisions = await readdir(batchPaths(root).decisions(batchId));
    const answers = await readdir(batchPaths(root).answers(batchId));
    expect(decisions.some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(answers.some((name) => name.endsWith(".tmp"))).toBe(false);
  } finally {
    await removePath(root);
  }
});

// Requirement: an existing long-id decision file stays readable and answerable (issue #2687).
test("an existing long-id decision file is readable and answerable", async () => {
  const root = await mkdtemp(join(tmpdir(), "bd-"));
  try {
    const batchId = "c".repeat(128);
    const key = `task-${"d".repeat(64)}`;
    const reason = "the work tree is not clean";
    const id = newDecisionId(batchId, key, Number.MAX_SAFE_INTEGER, reason);
    const { manifest: batch, loop: loopRecord } = longStore(batchId, key);
    await createBatchStore(root, batch, [
      loopRecord({ status: "needs-owner", reason, decision: id }),
    ]);
    await mkdir(batchPaths(root).decisions(batchId), { recursive: true });
    const record = {
      id,
      batchId,
      issue: key,
      attempt: Number.MAX_SAFE_INTEGER,
      reason,
      evidence: null,
      options: [
        { key: "resume", label: "Resume the loop after the owner resolves the state" },
        { key: "abandon", label: "Stop the loop as failed and keep its work tree" },
      ],
      recommended: "resume",
      createdAt: "2026-11-09T00:00:00.000Z",
    };
    await writeFile(batchPaths(root).decision(batchId, id), JSON.stringify(record, null, 2) + "\n");

    const status = await readBatchStatus({ runsRoot: root, id: batchId });
    expect(status.loops[0].decision.state).toBe("pending");
    expect(status.loops[0].decision.id).toBe(id);

    const answered = await answerDecision({
      runsRoot: root,
      batchId,
      decisionId: id,
      option: "resume",
    });
    expect(answered.ok).toBe(true);
    expect((await readLoop(root, batchId, key)).status).toBe("queued");
  } finally {
    await removePath(root);
  }
});
