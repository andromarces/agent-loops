import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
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

async function setIdentity(repo) {
  await execa("git", ["config", "user.email", "batch-adr@example.test"], { cwd: repo });
  await execa("git", ["config", "user.name", "Batch ADR Test"], { cwd: repo });
}

// A fresh repository with a local Git identity, so a commit succeeds without an ambient one.
async function newRepo() {
  const repo = await createTempRepo();
  await setIdentity(repo);
  return repo;
}

async function addAdr(repo, file) {
  await mkdir(join(repo, "adr"), { recursive: true });
  await writeFile(join(repo, "adr", file), "# ADR\n");
  await execa("git", ["add", "adr"], { cwd: repo });
  await execa("git", ["commit", "-m", `add ${file}`], { cwd: repo });
}

const issueItem = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };

// A repository with one base ADR and a local bare origin, for the fork-head cases.
async function originRepo() {
  const main = await newRepo();
  bases.push(main);
  const bare = await mkdtemp(join(tmpdir(), "adr-fork-"));
  bases.push(bare);
  await execa("git", ["init", "--bare", bare]);
  await execa("git", ["remote", "add", "origin", bare], { cwd: main });
  const mainBase = await currentBranch(main);
  await addAdr(main, "0001-first.md");
  await execa("git", ["push", "-u", "origin", mainBase], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${mainBase}`, "HEAD"], { cwd: main });
  return { main, base: mainBase };
}

// Commits an ADR on a local branch, pushes that commit only to the synthetic pull request ref, and
// deletes the local branch, so no origin branch holds the number.
async function pushForkHead(main, base, pr, file) {
  const branch = `fork-${pr}`;
  await execa("git", ["checkout", "-q", "-b", branch], { cwd: main });
  await addAdr(main, file);
  await execa("git", ["push", "origin", `HEAD:refs/pull/${pr}/head`], { cwd: main });
  await execa("git", ["checkout", "-q", base], { cwd: main });
  await execa("git", ["branch", "-D", branch], { cwd: main });
}

const forkPull = (number) => ({
  number,
  head: { repo: { full_name: `fork-${number}/r` } },
  base: { repo: { full_name: "o/r" } },
});

const sameRepoPull = (number) => ({
  number,
  head: { repo: { full_name: "o/r" } },
  base: { repo: { full_name: "o/r" } },
});

async function temporaryRefs(repo) {
  return (
    await execa("git", ["for-each-ref", "--format=%(refname)", "refs/batch-adr-fork"], {
      cwd: repo,
    })
  ).stdout.trim();
}

// One synthetic repository with ADR files on the base and on two remote branches serves every
// repository case, so no case creates its own repository or pushes its own branches.
let repo;
let remote;
let base;
beforeAll(async () => {
  repo = await newRepo();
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
// each child task holds its own reservation line. Not redundant: the reservation case above does
// not run a start, and the resume case does not reserve from the repository.
test("a start gives two loops distinct task lines", async () => {
  const preparedRun = await preparedFor({ main: repo, base }, [1, 2], { loops: 2 });
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const { exitCode, summary } = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
    },
  });
  expect(exitCode).toBe(0);
  const numbers = summary.loops.map((loop) => loop.adrNumber).sort((left, right) => left - right);
  expect(numbers).toEqual([10, 11]);
  const byIssue = new Map(summary.loops.map((loop) => [loop.issue, loop.adrNumber]));
  const labels = [];
  for (const call of child.calls) {
    const issue = Number(/issue-(\d+)$/.exec(call.cwd)[1]);
    const expected = `Reserved ADR number: ${String(byIssue.get(issue)).padStart(4, "0")}.`;
    const task = call.args[call.args.indexOf("--task") + 1];
    expect(task).toContain(expected);
    const line = task.match(/Reserved ADR number: (\d{4})\./);
    labels.push(line[1]);
    expect(Number(line[1])).toBeGreaterThan(9);
  }
  expect(new Set(labels).size).toBe(2);
});

// Usefulness: the reservation fetch leaves the FETCH_HEAD of an earlier selected-branch fetch
// unchanged. Not redundant: no other test reads FETCH_HEAD after a start.
test("a start leaves FETCH_HEAD unchanged", async () => {
  await execa("git", ["fetch", "origin", base], { cwd: repo });
  const before = (await execa("git", ["rev-parse", "--verify", "FETCH_HEAD"], { cwd: repo }))
    .stdout;
  expect(before).not.toBe("");

  const preparedRun = await preparedFor({ main: repo, base }, [1]);
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const { exitCode } = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
    },
  });
  expect(exitCode).toBe(0);
  const after = (await execa("git", ["rev-parse", "--verify", "FETCH_HEAD"], { cwd: repo })).stdout;
  expect(after).toBe(before);
});

// Usefulness: an origin branch that the local clone has not fetched yet is counted, because the
// reservation fetches origin first. Not redundant: every other repository case already holds its
// remote-tracking refs.
test("a start counts a branch that only origin holds", async () => {
  const main = await newRepo();
  bases.push(main);
  const bare = await mkdtemp(join(tmpdir(), "adr-unfetched-"));
  bases.push(bare);
  await execa("git", ["init", "--bare", bare]);
  await execa("git", ["remote", "add", "origin", bare], { cwd: main });
  const mainBase = await currentBranch(main);
  await addAdr(main, "0001-first.md");
  await execa("git", ["push", "-u", "origin", mainBase], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${mainBase}`, "HEAD"], { cwd: main });

  const cloneRoot = await mkdtemp(join(tmpdir(), "adr-unfetched-clone-"));
  bases.push(cloneRoot);
  const clone = join(cloneRoot, "clone");
  await execa("git", ["clone", bare, clone]);
  await setIdentity(clone);
  await addAdr(clone, "0009-nine.md");
  await execa("git", ["push", "origin", "HEAD:feature"], { cwd: clone });

  const preparedRun = await preparedFor({ main, base: mainBase }, [1]);
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const { exitCode, summary } = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
    },
  });
  expect(exitCode).toBe(0);
  expect(summary.loops[0].adrNumber).toBe(10);
  const task = child.calls[0].args[child.calls[0].args.indexOf("--task") + 1];
  expect(task).toContain("Reserved ADR number: 0010.");
});

// Usefulness: the reservation fetch writes only remote-tracking refs, so a configured
// remote.origin.fetch mapping never force-updates a local branch with a local-only commit.
// Not redundant: no other test sets a custom origin fetch refspec.
test("a start keeps a local branch that a configured refspec maps", async () => {
  const main = await newRepo();
  bases.push(main);
  const bare = await mkdtemp(join(tmpdir(), "adr-refmap-"));
  bases.push(bare);
  await execa("git", ["init", "--bare", bare]);
  await execa("git", ["remote", "add", "origin", bare], { cwd: main });
  const mainBase = await currentBranch(main);
  await addAdr(main, "0001-first.md");
  await execa("git", ["push", "-u", "origin", mainBase], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${mainBase}`, "HEAD"], { cwd: main });
  await execa("git", ["push", "origin", `${mainBase}:feature`], { cwd: main });
  const remoteHead = (
    await execa("git", ["rev-parse", "refs/remotes/origin/feature"], { cwd: main })
  ).stdout;

  await execa("git", ["checkout", "-q", "-b", "feature"], { cwd: main });
  await writeFile(join(main, "local-only.txt"), "local only\n");
  await execa("git", ["add", "local-only.txt"], { cwd: main });
  await execa("git", ["commit", "-m", "local only"], { cwd: main });
  const localHead = (await execa("git", ["rev-parse", "HEAD"], { cwd: main })).stdout;
  await execa("git", ["checkout", "-q", mainBase], { cwd: main });
  await execa("git", ["config", "remote.origin.fetch", "+refs/heads/feature:refs/heads/feature"], {
    cwd: main,
  });
  expect(localHead).not.toBe(remoteHead);

  const preparedRun = await preparedFor({ main, base: mainBase }, [1]);
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const { exitCode } = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh: fakeGh(),
    deps: {
      ...fakeGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
    },
  });
  expect(exitCode).toBe(0);
  const keptHead = (await execa("git", ["rev-parse", "refs/heads/feature"], { cwd: main })).stdout;
  expect(keptHead).toBe(localHead);
});

// Usefulness: a non-ASCII file name counts toward the highest number, so raw tree paths are read
// instead of Git's quoted display form. Not redundant: the shared repository uses ASCII names only.
test("a non-ASCII ADR file name counts", async () => {
  const main = await newRepo();
  bases.push(main);
  const bare = await mkdtemp(join(tmpdir(), "adr-unicode-"));
  bases.push(bare);
  await execa("git", ["init", "--bare", bare]);
  await execa("git", ["remote", "add", "origin", bare], { cwd: main });
  const mainBase = await currentBranch(main);
  await addAdr(main, "0001-first.md");
  await addAdr(main, "0020-café.md");
  await execa("git", ["push", "-u", "origin", mainBase], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${mainBase}`, "HEAD"], { cwd: main });

  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const numbers = await reserveAdrNumbers({ repo: main, base: mainBase, items });
  expect(numbers.get(1)).toBe(21);
});

// Usefulness: a failed tree read names the ref without raw stderr or an absolute repository path,
// so the refusal is safe to show. Not redundant: the CLI failure case uses a real Git message,
// which does not hold a path.
test("a failed read names the ref without an absolute path", async () => {
  const main = await newRepo();
  bases.push(main);
  const gitRun = async (args) => {
    if (args[0] === "fetch") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "ls-tree" && args.includes("refs/remotes/origin/main")) {
      const zero = args.includes("-z");
      return {
        exitCode: 0,
        stdout: zero ? "adr/0001-first.md\0" : "adr/0001-first.md\n",
        stderr: "",
      };
    }
    if (args[0] === "for-each-ref") {
      return {
        exitCode: 0,
        stdout: "refs/remotes/origin/main\nrefs/remotes/origin/broken\n",
        stderr: "",
      };
    }
    return {
      exitCode: 128,
      stdout: "",
      stderr: `fatal: cannot read ${main}/objects`,
    };
  };
  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const error = await reserveAdrNumbers({ repo: main, base: "main", items, gitRun }).catch(
    (caught) => caught,
  );
  expect(error.usage).toBe(true);
  expect(error.message).toContain("refs/remotes/origin/broken");
  expect(error.message).not.toContain(main);
});

// Usefulness: a base with no ADR file reserves nothing even when an origin branch holds one, and
// the loop task gains no reservation line. Not redundant: the other case has a base that holds ADR
// files.
test("a base with no ADR file reserves nothing and adds no task line", async () => {
  const plain = await newRepo();
  bases.push(plain);
  const bare = await mkdtemp(join(tmpdir(), "adr-empty-base-"));
  bases.push(bare);
  await execa("git", ["init", "--bare", bare]);
  await execa("git", ["remote", "add", "origin", bare], { cwd: plain });
  const plainBase = await currentBranch(plain);
  await execa("git", ["checkout", "-q", "-b", "feature"], { cwd: plain });
  await addAdr(plain, "0009-nine.md");
  await execa("git", ["checkout", "-q", plainBase], { cwd: plain });
  await execa("git", ["push", "-u", "origin", plainBase], { cwd: plain });
  await execa("git", ["update-ref", `refs/remotes/origin/${plainBase}`, "HEAD"], { cwd: plain });
  await execa("git", ["push", "origin", "feature"], { cwd: plain });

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
    deps: {
      ...fakeGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
    },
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

// One start whose reservation fails before any state write. The child records a launch but the
// reservation runs before a child can start.
async function failedStart({ main, base }, gh) {
  const preparedRun = await preparedFor({ main, base }, [1]);
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const error = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh,
    deps: {
      ...fakeGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
    },
  }).then(
    () => null,
    (caught) => caught,
  );
  return { error, runsRoot, child };
}

// Usefulness: an ADR number that only a fork pull request head holds is counted, so the next loop
// does not reserve it again. Not redundant: no other case reads a ref that is not an origin branch.
test("an ADR number on a fork pull request head is not reserved again", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const numbers = await reserveAdrNumbers({
    repo: main,
    base,
    items: [issueItem],
    gh: fakeGh({ openPulls: [forkPull(42)] }),
  });
  expect(numbers.get(1)).toBe(31);
});

// Usefulness: a failed or incomplete open pull request list is a usage refusal before any state
// write, so a start exits 2 with no guessed number. Not redundant: the tree-read case starts from
// a successful list.
test("a failed or incomplete open pull request list refuses start with no state write", async () => {
  const { main, base } = await originRepo();
  for (const gh of [fakeGh({ unreadablePulls: true }), fakeGh({ foreignPullsLink: true })]) {
    const { error, runsRoot } = await failedStart({ main, base }, gh);
    expect(error?.usage).toBe(true);
    expect(error.message).toContain("open pull request list");
    await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
  }
});

// Usefulness: a fork head that cannot be fetched is a usage refusal before any state write, so a
// start never runs with a number that a fork head may already hold. Not redundant: the list case
// refuses before any fork fetch.
test("a failed fork head read refuses start with no state write", async () => {
  const { main, base } = await originRepo();
  const { error, runsRoot } = await failedStart(
    { main, base },
    fakeGh({ openPulls: [forkPull(77)] }),
  );
  expect(error?.usage).toBe(true);
  expect(error.message).toContain("fork head fetch of pull request 77");
  await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a same-repository pull request keeps the reading of its origin branch and its
// synthetic refs/pull head is not fetched. Not redundant: the fork case reads a refs/pull head.
test("a same-repository pull request keeps the origin branch result", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 7, "0040-fork.md");
  await execa("git", ["checkout", "-q", "-b", "feature"], { cwd: main });
  await addAdr(main, "0009-nine.md");
  await execa("git", ["push", "origin", "feature"], { cwd: main });
  await execa("git", ["checkout", "-q", base], { cwd: main });
  await execa("git", ["branch", "-D", "feature"], { cwd: main });
  const numbers = await reserveAdrNumbers({
    repo: main,
    base,
    items: [issueItem],
    gh: fakeGh({ openPulls: [sameRepoPull(7)] }),
  });
  expect(numbers.get(1)).toBe(10);
  expect(await temporaryRefs(main)).toBe("");
});

// Usefulness: no temporary ref remains after a successful fork read and after a failed fork read,
// so a reservation leaves the repository as it found it. Not redundant: no other case lists refs.
test("no temporary ref remains after a successful or failed fork read", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  await reserveAdrNumbers({
    repo: main,
    base,
    items: [issueItem],
    gh: fakeGh({ openPulls: [forkPull(42)] }),
  });
  expect(await temporaryRefs(main)).toBe("");
  const error = await reserveAdrNumbers({
    repo: main,
    base,
    items: [issueItem],
    gh: fakeGh({ openPulls: [forkPull(99)] }),
  }).catch((caught) => caught);
  expect(error?.usage).toBe(true);
  expect(await temporaryRefs(main)).toBe("");
});

// Usefulness: a base branch with no ADR file makes no open pull request read, so the existing
// switch still guards every GitHub call. Not redundant: the other cases read a list.
test("a base branch with no ADR file makes no gh call", async () => {
  const main = await newRepo();
  bases.push(main);
  const bare = await mkdtemp(join(tmpdir(), "adr-plain-fork-"));
  bases.push(bare);
  await execa("git", ["init", "--bare", bare]);
  await execa("git", ["remote", "add", "origin", bare], { cwd: main });
  const mainBase = await currentBranch(main);
  await execa("git", ["checkout", "-q", "-b", "feature"], { cwd: main });
  await addAdr(main, "0009-nine.md");
  await execa("git", ["checkout", "-q", mainBase], { cwd: main });
  await execa("git", ["push", "-u", "origin", mainBase], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${mainBase}`, "HEAD"], { cwd: main });
  await execa("git", ["push", "origin", "feature"], { cwd: main });
  const calls = [];
  const gh = async (args, cwd, options) => {
    calls.push(args);
    return fakeGh({ openPulls: [forkPull(42)] })(args, cwd, options);
  };
  const numbers = await reserveAdrNumbers({ repo: main, base: mainBase, items: [issueItem], gh });
  expect(numbers.size).toBe(0);
  expect(calls).toEqual([]);
});
