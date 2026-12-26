import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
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
