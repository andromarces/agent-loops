import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { reserveAdrNumbers } from "../../src/batch/adr-numbers.mjs";
import { batchPaths, createBatchStore, readLoop, readManifest } from "../../src/batch/store.mjs";
import { loopEntry, queuedLoop } from "../../src/batch/loop-records.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { taskTextFor } from "../../src/batch/worker.mjs";
import { createTempRepo } from "../git-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import {
  SUMMARY,
  childDouble,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
  waitForLaunch,
} from "./supervisor-helpers.mjs";

const bases = [];
const prepared = { repo: "/repo", repoSlug: null, taskTemplate: "Work {issue}" };

async function currentBranch(repo) {
  return (await execa("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo })).stdout;
}

async function addAdr(repo, file) {
  await mkdir(join(repo, "adr"), { recursive: true });
  await writeFile(join(repo, "adr", file), "# ADR\n");
  await execa("git", ["add", "adr"], { cwd: repo });
  await execa("git", ["commit", "-m", `add ${file}`], { cwd: repo });
}

// One synthetic repository with ADR files on the base and on two remote branches serves every
// repository case, so no case creates its own repository or pushes its own branches.
let repo;
let remote;
let base;
beforeAll(async () => {
  repo = await createTempRepo();
  bases.push(repo);
  base = await currentBranch(repo);
  await addAdr(repo, "0001-first.md");
  await addAdr(repo, "0002-second.md");
  remote = await mkdtemp(join(tmpdir(), "adr-remote-"));
  await execa("git", ["init", "--bare", remote]);
  await execa("git", ["remote", "add", "origin", remote], { cwd: repo });
  await execa("git", ["push", "-u", "origin", base], { cwd: repo });
  await execa("git", ["update-ref", `refs/remotes/origin/${base}`, "HEAD"], { cwd: repo });
  await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`], {
    cwd: repo,
  });
  for (const [branch, file] of [
    ["feature-a", "0005-five.md"],
    ["feature-b", "0009-nine.md"],
  ]) {
    await execa("git", ["checkout", "-q", base], { cwd: repo });
    await execa("git", ["checkout", "-q", "-b", branch], { cwd: repo });
    await addAdr(repo, file);
    await execa("git", ["push", "origin", branch], { cwd: repo });
  }
  await execa("git", ["checkout", "-q", base], { cwd: repo });
});

afterAll(async () => {
  if (remote !== undefined) await removePath(remote);
  for (const path of bases.splice(0)) await removePath(path);
});

// Usefulness: two launchable loops receive distinct numbers above every number that any remote
// branch holds, and a pull request item and a review-only item receive none.
// Not redundant: no other test reads a reservation from remote branches.
test("two loops get distinct numbers above every remote branch", async () => {
  const items = [
    { kind: "issue", number: 1, key: 1, mode: "work-first", task: null },
    { kind: "task", text: "change", id: "one", key: "task-one", mode: "review-first", task: null },
    { kind: "pr", number: 7, key: "pr-7", mode: "review-first", task: null },
    { kind: "issue", number: 2, key: 2, mode: "review-only", task: null },
  ];
  const numbers = await reserveAdrNumbers({ repo, base, items });
  expect([...numbers.entries()]).toEqual([
    [1, 10],
    ["task-one", 11],
  ]);
});

// Usefulness: two loops of one start launch with distinct numbers above the remote branches, and
// the numbers reach each child task. Not redundant: the reservation case above does not run a
// start, and the resume case does not reserve from the repository.
test("a start gives two loops distinct task lines", async () => {
  const preparedRun = await preparedFor({ main: repo, base }, [1, 2], { loops: 2 });
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const { exitCode, summary } = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
  });
  expect(exitCode).toBe(0);
  const numbers = summary.loops.map((loop) => loop.adrNumber).sort((left, right) => left - right);
  expect(numbers).toEqual([10, 11]);
  for (const call of child.calls) {
    const task = call.args[call.args.indexOf("--task") + 1];
    expect(task).toMatch(/Reserved ADR number: 00(?:10|11)\./);
  }
  expect(new Set(child.calls.map((call) => call.args[call.args.indexOf("--task") + 1])).size).toBe(
    2,
  );
});

// Usefulness: a base with no ADR file reserves nothing even when a remote branch holds one, and
// the loop task gains no reservation line. Not redundant: the other case has a base that holds ADR
// files.
test("a base with no ADR file reserves nothing and adds no task line", async () => {
  const plain = await createTempRepo();
  bases.push(plain);
  const plainBase = await currentBranch(plain);
  await execa("git", ["checkout", "-q", "-b", "feature"], { cwd: plain });
  await addAdr(plain, "0009-nine.md");
  const feature = (await execa("git", ["rev-parse", "HEAD"], { cwd: plain })).stdout;
  await execa("git", ["checkout", "-q", plainBase], { cwd: plain });
  await execa("git", ["update-ref", `refs/remotes/origin/${plainBase}`, "HEAD"], { cwd: plain });
  await execa("git", ["update-ref", `refs/remotes/origin/feature`, feature], { cwd: plain });

  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const numbers = await reserveAdrNumbers({ repo: plain, base: plainBase, items });
  expect(numbers.size).toBe(0);
  const text = taskTextFor({
    item: items[0],
    loop: {},
    prepared,
    title: "An issue title",
    branch: "batch/b/1",
  });
  expect(text).not.toContain("Reserved ADR number");
});

// Usefulness: a reserved number survives the stored item and loop record of a resume and reaches
// the relaunched task text and the status view. Not redundant: this covers the state retention
// that the launch-time reservation must not overwrite.
test("a resume keeps the stored number and shows it in status", async () => {
  const item = {
    kind: "issue",
    number: 1,
    key: 1,
    mode: "work-first",
    task: null,
    adrNumber: 217,
  };
  const paths = batchPaths(await mkdtemp(join(tmpdir(), "adr-loop-")));
  const loop = queuedLoop(paths, "b1", item, 5);
  expect(loop.adrNumber).toBe(217);
  expect(loopEntry(loop).adrNumber).toBe(217);
  const text = taskTextFor({
    item,
    loop,
    prepared,
    title: "An issue title",
    branch: loop.branch,
  });
  expect(text).toContain("Reserved ADR number: 0217.");
});

// Usefulness: a resumed batch launches the stored number and does not recompute it from the
// repository, whose branches now hold higher numbers. Not redundant: the state case above does
// not run the resume launch.
test("a resumed loop launches the stored number", async () => {
  const preparedRun = await preparedFor({ main: repo, base }, [1], {
    items: [
      {
        kind: "issue",
        number: 1,
        key: 1,
        mode: "work-first",
        task: null,
        adrNumber: 217,
      },
    ],
  });
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const paths = batchPaths(runsRoot);
  const manifest = {
    id: preparedRun.id,
    repo: preparedRun.repo,
    repoKey: preparedRun.repoKey,
    base: preparedRun.base,
    workTreeRoot: preparedRun.workTreeRoot,
    issues: [1],
    items: preparedRun.items,
    status: "running",
    createdAt: new Date().toISOString(),
    settings: { loops: 1, maxSteps: 10 },
  };
  const loop = queuedLoop(paths, preparedRun.id, manifest.items[0], 10);
  const child = childDouble({ hold: true, summary: SUMMARY, steps: 1 });
  await createBatchStore(runsRoot, manifest, [loop]);
  const run = runBatch({
    prepared: { ...preparedRun, resume: true },
    runsRoot,
    gh: fakeGh(),
    deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
  });
  try {
    const call = await waitForLaunch(child, 0);
    const task = call.args[call.args.indexOf("--task") + 1];
    expect(task).toContain("Reserved ADR number: 0217.");
    expect((await readManifest(runsRoot, preparedRun.id)).items[0].adrNumber).toBe(217);
    expect((await readLoop(runsRoot, preparedRun.id, 1)).adrNumber).toBe(217);
    child.pending[0].resolve({ exitCode: 0 });
    const result = await run;
    expect(result.summary.loops[0].adrNumber).toBe(217);
  } finally {
    for (const gate of child.pending) gate.resolve({ exitCode: 0 });
    await run.catch(() => {});
  }
});
