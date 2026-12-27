import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { readBatchStatus } from "../../src/batch/status.mjs";
import { batchPaths } from "../../src/batch/store.mjs";
import { readSnapshot } from "../../src/status/snapshot.mjs";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";
import {
  alive,
  storeImage,
  writeBatch,
  writeDecision,
  writeLease,
  writeRole,
} from "./fixtures.mjs";

const dirs = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await removePath(dir);
});
const tempRoot = () => trackedTempDir("agent-loop-status-", dirs);
const read = (runsRoot, probe = alive) => readSnapshot({ runsRoot, alive: probe });
const byId = (entries) => Object.fromEntries(entries.map((entry) => [entry.id, entry]));

// Usefulness: an empty or absent store gives two empty lists and creates nothing.
test("an absent store reads as two empty lists", async () => {
  const root = join(await tempRoot(), "runs");
  expect(await read(root)).toEqual({ batches: [], roleRuns: [] });
  await expect(storeImage(root)).rejects.toThrow();
});

// Usefulness: a batch and a loop with a gone owner read as stale, and a live one does not.
test("a running batch and loop read as stale only when their owner is gone", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b-live", {
    loops: { 1: { status: "running", pid: 1 }, 2: { status: "running", pid: 2 } },
  });
  await writeLease(root, "b-live");
  await writeBatch(root, "b-gone", { loops: {} });
  await writeLease(root, "b-gone", 2);
  const batches = byId((await read(root)).batches);
  expect(batches["b-live"].state).toBe("running");
  expect(batches["b-live"].loops.map((loop) => loop.state)).toEqual(["running", "stale"]);
  expect(batches["b-live"].loops[1].next).toBe("agent-loop batch resume --batch b-live");
  expect(batches["b-gone"].state).toBe("stale");
});

// Usefulness: only a dispatched run whose lock has no live owner is stale.
test("a dispatched role run reads as stale when its lock owner is gone", async () => {
  const root = await tempRoot();
  const state = { lifecycle: "dispatched", cwd: join(root, "gone", "docs-site"), task: "Fix it" };
  await writeRole(root, "aaaaaaaaaaaa", state, 1);
  await writeRole(root, "bbbbbbbbbbbb", state, 2);
  await writeRole(root, "cccccccccccc", state);
  const runs = byId((await read(root)).roleRuns);
  expect(runs.aaaaaaaaaaaa.state).toBe("dispatched");
  expect(runs.bbbbbbbbbbbb.state).toBe("stale");
  expect(runs.cccccccccccc.state).toBe("stale");
  expect(runs.bbbbbbbbbbbb.next).toContain("--resume-interrupted");
  expect(runs.bbbbbbbbbbbb.next).toContain("agent-loop role abort --reason");
  expect(runs.aaaaaaaaaaaa.repo).toBe("docs-site");
});

// Usefulness: a turn that ends between the state read and the lock read is not stale.
test("the role state is read again after the lock read", async () => {
  const root = await tempRoot();
  await writeRole(root, "aaaaaaaaaaaa", { lifecycle: "dispatched", cwd: root }, 2);
  const probe = async () => {
    await writeRole(root, "aaaaaaaaaaaa", { lifecycle: "active", cwd: root });
    return false;
  };
  expect((await read(root, probe)).roleRuns[0].state).toBe("active");
});

// Usefulness: one corrupt record never hides another entry or another loop.
test("unreadable records become entries of their own and hide nothing", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b-bad-loop", {
    status: "completed",
    loops: { 1: {}, 2: { status: "succeeded", pr: 5, pullRequestClosesIssue: true } },
  });
  await writeFile(batchPaths(root).loop("b-bad-loop", 1), "{not json");
  await mkdir(batchPaths(root).batchDir("b-corrupt"), { recursive: true });
  await writeFile(batchPaths(root).manifest("b-corrupt"), "[]");
  await mkdir(batchPaths(root).batchDir("b-empty"), { recursive: true });
  await mkdir(batchPaths(root).batchDir("claims"), { recursive: true });
  await writeRole(root, "aaaaaaaaaaaa", "{not json");
  await writeRole(root, "bbbbbbbbbbbb", { lifecycle: "finished", cwd: root });
  await writeRole(root, "not-a-run", { lifecycle: "finished" });
  await mkdir(join(root, "cccccccccccc"), { recursive: true });
  const snapshot = await read(root);
  const batches = byId(snapshot.batches);
  expect(Object.keys(batches).sort()).toEqual(["b-bad-loop", "b-corrupt"]);
  expect(batches["b-corrupt"].state).toBe("unreadable");
  expect(batches["b-bad-loop"].loops.map((loop) => loop.state)).toEqual([
    "unreadable",
    "succeeded",
  ]);
  expect(snapshot.roleRuns.map((run) => [run.id, run.state]).sort()).toEqual([
    ["aaaaaaaaaaaa", "unreadable"],
    ["bbbbbbbbbbbb", "finished"],
  ]);
});

// Usefulness: missing and wrongly typed fields do not fail the read.
test("wrongly typed fields are tolerated", async () => {
  const root = await tempRoot();
  await mkdir(batchPaths(root).batchDir("b-odd"), { recursive: true });
  await writeFile(
    batchPaths(root).manifest("b-odd"),
    JSON.stringify({ items: 5, issues: "x", skipped: {}, status: 7, overlapGroups: "y", repo: 4 }),
  );
  await writeRole(root, "aaaaaaaaaaaa", { lifecycle: 3, turns: "no", task: 9, cwd: null });
  const snapshot = await read(root);
  expect(snapshot.batches[0]).toEqual({ id: "b-odd", state: "unknown", loops: [] });
  expect(snapshot.roleRuns[0]).toEqual({ id: "aaaaaaaaaaaa", state: "unknown" });
});

// Usefulness: an item refused at start stays skipped, as in batch status, and never reads queued.
test("a skipped item shows as skipped", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", {
    status: "completed",
    issues: [],
    items: [{ key: 3, kind: "issue", number: 3 }],
    skipped: [{ key: 3, issue: 3, status: "skipped", skipReason: "closed", reason: null }],
  });
  expect((await read(root)).batches[0].loops).toEqual([
    { key: "3", state: "skipped", reason: "closed" },
  ]);
});

// Usefulness: a linked work tree and a subdirectory name the main work tree's folder.
test("the repository name is the folder of the main work tree", async () => {
  const root = await tempRoot();
  const main = join(root, "main-repo");
  const gitDir = join(main, ".git", "worktrees", "linked");
  const linked = join(root, "linked-tree");
  await mkdir(gitDir, { recursive: true });
  await mkdir(join(linked, "sub"), { recursive: true });
  await writeFile(join(gitDir, "commondir"), "../..\n");
  await writeFile(join(linked, ".git"), `gitdir: ${gitDir}\n`);
  await writeRole(root, "aaaaaaaaaaaa", { lifecycle: "active", cwd: join(linked, "sub") });
  await writeBatch(root, "b1", { repo: main, status: "completed" });
  const snapshot = await read(root);
  expect(snapshot.roleRuns[0].repo).toBe("main-repo");
  expect(snapshot.batches[0].repo).toBe("main-repo");
});

// Usefulness: a pending decision carries its labelled options and the answer command.
test("a pending decision holds options, recommendation, command, and follow-up", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", {
    status: "waiting",
    loops: { 7: { status: "needs-owner", decision: "d1", reason: "pr-head-unresolved", pr: 9 } },
  });
  await writeDecision(root, "b1", "d1", 7);
  const [loop] = (await read(root)).batches[0].loops;
  expect(loop.decision).toEqual({
    id: "d1",
    state: "pending",
    reason: "pr-head-unresolved",
    options: [
      { key: "resume", label: "Resume the loop after the owner resolves the state" },
      { key: "abandon", label: "Stop the loop as failed and keep its work tree" },
    ],
    recommended: "resume",
    command: "agent-loop batch answer --batch b1 --decision d1 --option resume",
    followUp: "agent-loop batch resume --batch b1",
  });
  expect(loop.next).toContain("compare pull request 9 head");
});

// Usefulness: a command with an unsafe id or a malformed decision is never offered.
test("an unsafe id or a malformed decision gives no command", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b 1", { loops: { 7: { status: "needs-owner", decision: "d1" } } });
  await writeDecision(root, "b 1", "d1", 7);
  await writeBatch(root, "b2", { loops: { 7: { status: "needs-owner", decision: "gone" } } });
  const batches = byId((await read(root)).batches);
  expect(batches["b 1"].loops[0].decision.command).toBeUndefined();
  expect(batches.b2.loops[0].decision).toEqual({ id: "gone", state: "malformed" });
});

// Usefulness: stored text reaches no screen or document with escapes, controls, or secrets.
test("stored text is cleaned and no path or step count is carried", async () => {
  const root = await tempRoot();
  const dirty = "\x1b[31mred\x1b[0m\nline\ttab\x7f\u0085\u202e\u2028end";
  await writeBatch(root, "b1", {
    status: "paused",
    pauseReason: dirty,
    overlapGroups: [{}, {}],
    loops: { 1: { status: "failed", reason: dirty, stepsUsed: 4 } },
  });
  await writeRole(root, "aaaaaaaaaaaa", {
    lifecycle: "aborted",
    reason: dirty,
    task: `\n${dirty.replace("\n", " ")}\nsecond line`,
    cwd: root,
    workerPr: { number: 12 },
  });
  const snapshot = await read(root);
  const [batch] = snapshot.batches;
  expect(batch.pauseReason).toBe("red line tabend");
  expect(batch.overlapGroups).toBe(2);
  expect(batch.loops[0]).toEqual({ key: "1", state: "failed", reason: "red line tabend" });
  expect(snapshot.roleRuns[0]).toMatchObject({
    reason: "red line tabend",
    title: "red line tabend",
    pr: 12,
  });
});

// Usefulness: a read leaves every file and directory of the store unchanged.
test("a read writes nothing", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", { loops: { 1: { status: "running", pid: 2 } } });
  await writeRole(root, "aaaaaaaaaaaa", { lifecycle: "dispatched", cwd: root }, 2);
  const before = await storeImage(root);
  await read(root);
  expect(await storeImage(root)).toEqual(before);
});

// Usefulness: a key that any of the three manifest lists names stays visible, whatever is damaged.
test("a key that items, issues, or skipped still names is never dropped", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", {
    status: "completed",
    issues: [2, "3", 4],
    items: [{ key: 1, kind: "issue", number: 1 }, 7, { key: 3, kind: "issue", number: 3 }],
    skipped: [null, { key: 5, skipReason: "closed" }, { key: 2, skipReason: "closed" }],
  });
  expect((await read(root)).batches[0].loops.map((loop) => [loop.key, loop.state])).toEqual([
    ["1", "queued"],
    ["3", "queued"],
    ["2", "unreadable"],
    ["4", "unreadable"],
    ["5", "unknown"],
  ]);
  await writeBatch(root, "b2", {
    status: "completed",
    issues: 9,
    items: "x",
    skipped: [{ key: 6 }],
  });
  const second = byId((await read(root)).batches).b2;
  expect(second.loops.map((loop) => loop.key)).toEqual(["6"]);
});

// Usefulness: a loop that ends between the liveness probe and the next read is not stale.
test("a stale loop is read once more before it shows as stale", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", { status: "waiting", loops: { 1: { status: "running", pid: 2 } } });
  const probe = async () => {
    await writeFile(
      batchPaths(root).loop("b1", 1),
      JSON.stringify({ issue: 1, status: "failed", reason: "aborted" }),
    );
    return false;
  };
  expect((await read(root, probe)).batches[0].loops[0]).toMatchObject({ state: "failed" });
});

// Usefulness: the supervisor was the only owner of a running loop with no pid.
test("a running loop with no pid is stale only in a stale batch, and not in batch status", async () => {
  const root = await tempRoot();
  const loops = { 1: { status: "running" }, 2: { status: "running", pid: 1 } };
  await writeBatch(root, "b-gone", { loops });
  await writeBatch(root, "b-live", { loops });
  await writeLease(root, "b-live");
  const batches = byId((await read(root)).batches);
  expect(batches["b-gone"].loops.map((loop) => loop.state)).toEqual(["stale", "running"]);
  expect(batches["b-live"].loops.map((loop) => loop.state)).toEqual(["running", "running"]);
  const status = await readBatchStatus({ runsRoot: root, id: "b-gone" });
  expect(status.loops[0].status).toBe("running");
});

// Usefulness: a supervisor or a turn that starts during the read is not shown as stale.
test("a new supervisor or a new turn during the read is not stale", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", { loops: {} });
  await writeLease(root, "b1", 2);
  await writeRole(root, "aaaaaaaaaaaa", {
    lifecycle: "dispatched",
    cwd: root,
    lastDispatch: { role: "worker", at: "2026-12-27T01:00:00.000Z" },
  });
  const probe = async (owner) => {
    if (owner.pid === 1) return true;
    if (owner.pid === 2) {
      await writeLease(root, "b1", 1);
      return false;
    }
    await writeFile(lock, JSON.stringify({ pid: 1 }));
    await writeRole(root, "aaaaaaaaaaaa", {
      lifecycle: "dispatched",
      cwd: root,
      lastDispatch: { role: "worker", at: "2026-12-27T02:00:00.000Z" },
    });
    return false;
  };
  const lock = join(root, "aaaaaaaaaaaa", "state.lock");
  await writeFile(lock, JSON.stringify({ pid: 3 }));
  const snapshot = await read(root, probe);
  expect(snapshot.batches[0].state).toBe("running");
  expect(byId(snapshot.roleRuns).aaaaaaaaaaaa.state).toBe("dispatched");
});

// Usefulness: a decision that names another item offers no option and no command.
test("a decision of another item is malformed", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", {
    status: "waiting",
    loops: {
      7: { status: "needs-owner", decision: "d1" },
      8: { status: "needs-owner", decision: "d2" },
    },
  });
  await writeDecision(root, "b1", "d1", 8);
  await writeDecision(root, "b1", "d2", 7);
  await mkdir(batchPaths(root).answers("b1"), { recursive: true });
  await writeFile(
    batchPaths(root).answer("b1", "d2"),
    JSON.stringify({ decisionId: "d2", batchId: "b1", issue: 8, option: "resume" }),
  );
  const [first, second] = (await read(root)).batches[0].loops;
  expect(first.decision).toEqual({ id: "d1", state: "malformed" });
  expect(second.decision).toEqual({ id: "d2", state: "malformed" });
});

// Usefulness: the next step names every flag that the later call requires, and no stored value.
test("the next step of a role run names each required flag", async () => {
  const root = await tempRoot();
  const tree = join(root, "tree");
  await mkdir(join(tree, ".git"), { recursive: true });
  await mkdir(join(tree, "sub"), { recursive: true });
  const state = (role, more) => ({
    lifecycle: "interrupted",
    cwd: tree,
    parentSession: "SESSION-ID",
    lastDispatch: { role, at: "2026-12-27T01:00:00.000Z" },
    ...more,
  });
  await writeRole(root, "aaaaaaaaaaaa", state("worker", { testCmdSha256: "0".repeat(64) }));
  await writeRole(root, "bbbbbbbbbbbb", state("reviewer", { testCmdSha256: "0".repeat(64) }));
  await writeRole(root, "cccccccccccc", state("other", { cwd: join(tree, "sub") }));
  const runs = byId((await read(root)).roleRuns);
  const abort = 'agent-loop role abort --reason "<reason>"';
  const dispatch = (role) =>
    `agent-loop role dispatch --role ${role} --prompt-file <file> --resume-interrupted`;
  expect(runs.aaaaaaaaaaaa.next).toBe(
    `in its work tree, run ${dispatch("worker")} or end the run with ${abort}`,
  );
  expect(runs.bbbbbbbbbbbb.next).toContain(`${dispatch("reviewer")} --test-cmd "<command>" or`);
  expect(runs.cccccccccccc.next).toContain(
    `${dispatch("<worker|reviewer>")} --cwd <run directory>`,
  );
  expect(runs.cccccccccccc.next).toContain(`${abort} --cwd <run directory>`);
  expect(JSON.stringify(runs)).not.toMatch(/SESSION-ID|parentSession/);
});

// Usefulness: the state stores no start time, so the last dispatch is the only time of a run.
test("a role run takes its time from the last dispatch only", async () => {
  const root = await tempRoot();
  await writeRole(root, "aaaaaaaaaaaa", {
    lifecycle: "active",
    cwd: root,
    turns: [{ at: "2026-12-01T00:00:00.000Z" }],
    lastDispatch: { at: "2026-12-27T00:00:00.000Z" },
  });
  const [run] = (await read(root)).roleRuns;
  expect(run.lastDispatchAt).toBe("2026-12-27T00:00:00.000Z");
  expect(run.startedAt).toBeUndefined();
});

// Usefulness: a secret that holds an escape sequence is redacted before the sequence is removed.
test("a secret with an escape sequence is redacted", async () => {
  const secret = "abcd\x1b[31mefghijkl";
  vi.stubEnv("STATUS_TEST_TOKEN", secret);
  const root = await tempRoot();
  await writeBatch(root, "b1", {
    status: "paused",
    pauseReason: `at ${secret}`,
    loops: { 1: { status: "failed", reason: secret } },
  });
  await writeRole(root, "aaaaaaaaaaaa", { lifecycle: "active", cwd: root, task: secret });
  const text = JSON.stringify(await read(root));
  expect(text).not.toContain("efghijkl");
  expect(text).toContain("STATUS_TEST_TOKEN");
});

// Usefulness: a digit string names the same item and loop file as its number.
test("a digit string item key reads the stored loop of its number", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", {
    status: "completed",
    loops: { 7: { status: "failed", reason: "aborted" } },
    items: [{ key: "7", kind: "issue", number: 7 }],
    issues: [7],
  });
  const loops = (await read(root)).batches[0].loops;
  expect(loops.map((loop) => [loop.key, loop.state])).toEqual([["7", "failed"]]);
});

// Usefulness: a value that is no item key names nothing and hides no valid key beside it.
test("a manifest value that is no item key is skipped", async () => {
  const root = await tempRoot();
  const own = { toString: 1 };
  await writeBatch(root, "b1", {
    status: "completed",
    items: [{ key: own }, { key: ["pr-1"] }, { key: 0 }],
    issues: [[7], own, null, 1.5, -1, "x", "8", "task-a"],
    skipped: [{ key: 7, skipReason: "closed" }, { key: own }, { key: [9] }],
  });
  const loops = (await read(root)).batches[0].loops;
  expect(loops.map((loop) => [loop.key, loop.state])).toEqual([
    ["8", "unreadable"],
    ["task-a", "unreadable"],
    ["7", "unknown"],
  ]);
});

// Requirement: the status document renders the step, and offers `abandon` where `resume` cannot pass (issue #2665).
test("a pending decision carries the step and the recommendation of its reason", async () => {
  const root = await tempRoot();
  await writeBatch(root, "b1", { loops: { 7: { status: "needs-owner", decision: "d1" } } });
  await writeDecision(root, "b1", "d1", 7, { reason: "the claim is held by another batch" });
  const [loop] = (await read(root)).batches[0].loops;
  expect(loop.decision.step).toContain("`abandon`");
  expect(loop.decision.recommended).toBe("abandon");
  expect(loop.decision.command).toContain("--option abandon");
  expect(loop.decision.followUp).toBeUndefined();
});
