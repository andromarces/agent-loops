import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { reserveAdrNumbers } from "../../src/batch/adr-numbers.mjs";
import { git } from "../../src/batch/git.mjs";
import { batchPaths, createBatchStore, readLoop, readManifest } from "../../src/batch/store.mjs";
import { loopEntry, queuedLoop } from "../../src/batch/loop-records.mjs";
import { runBatch } from "../../src/batch/supervisor.mjs";
import { taskTextFor } from "../../src/batch/worker.mjs";
import { pageStdout } from "../gh-doubles.mjs";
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

// The origin URL resolves to a GitHub slug, while the local bare repository receives every fetch
// through Git's insteadOf rewrite, so no test contacts a host.
const ORIGIN_URL = "https://github.com/o/r.git";
const originUrlByPath = new Map();
const localPathKey = (path) => path.replaceAll("\\", "/").toLowerCase();

async function addResolvableOrigin(repo, bare, url = ORIGIN_URL) {
  originUrlByPath.set(localPathKey(bare), url);
  await execa("git", ["remote", "add", "origin", url], { cwd: repo });
  await execa("git", ["config", `url.${bare.replaceAll("\\", "/")}.insteadOf`, url], {
    cwd: repo,
  });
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
  await addResolvableOrigin(main, bare);
  const mainBase = await currentBranch(main);
  await addAdr(main, "0001-first.md");
  await execa("git", ["push", "-u", "origin", mainBase], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${mainBase}`, "HEAD"], { cwd: main });
  return { main, base: mainBase, bare };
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

const headSha = (number) => String(number).padStart(40, "a");

const forkPull = (number, baseRepo = "o/r") => ({
  number,
  head: { repo: { full_name: `fork-${number}/r` }, sha: headSha(number) },
  base: { repo: { full_name: baseRepo } },
});

const sameRepoPull = (number) => ({
  number,
  head: { repo: { full_name: "o/r" }, sha: headSha(number) },
  base: { repo: { full_name: "o/r" } },
});

const cancelError = () =>
  Object.assign(new Error("the call was canceled"), {
    name: "AbortError",
    isCanceled: true,
  });

// A fake `gh` that serves the pull list from one page list per read. A page that is absent is
// empty. The paged read asks with `--include`, and the next-page probe asks without it.
function pullsGh(reads, slug = "o/r") {
  const calls = [];
  let read = -1;
  const gh = async (args) => {
    // The push permission read of a start is not a list read, so it stays out of `calls`.
    if (args[0] === "api" && args.some((arg) => arg.startsWith(".permissions.push"))) {
      return { status: 0, stdout: "true\n", stderr: "" };
    }
    calls.push(args);
    if (!(
      args[0] === "api" &&
      typeof args[1] === "string" &&
      args[1].startsWith(`repos/${slug}/pulls?`)
    )) {
      throw new Error(`unexpected gh ${args.join(" ")}`);
    }
    const page = Number(/[?&]page=(\d+)/.exec(args[1])[1]);
    if (page === 1) read += 1;
    const body = (reads[read] ?? [])[page - 1] ?? [];
    return args.includes("--include")
      ? { status: 0, stdout: pageStdout(body), stderr: "" }
      : { status: 0, stdout: JSON.stringify(body), stderr: "" };
  };
  gh.calls = calls;
  gh.readCount = () => read + 1;
  return gh;
}

// Serializes the shared origin-branch fetch only, so the fork-head fetches of two reservations
// overlap while Git's remote-tracking refs keep one writer at a time.
function serializeOriginFetch(runner) {
  let chain = Promise.resolve();
  return async (args, cwd, options) => {
    if (args[0] === "fetch" && args.includes("+refs/heads/*:refs/remotes/origin/*")) {
      const run = chain.then(() => runner(args, cwd, options));
      chain = run.catch(() => {});
      return run;
    }
    return runner(args, cwd, options);
  };
}

async function allRefs(repo) {
  return (await execa("git", ["for-each-ref", "--format=%(refname) %(objectname)"], { cwd: repo }))
    .stdout;
}

// The fixture would map the origin URL to a local bare. `git remote get-url origin` reports that
// rewritten path, so this adapter maps it back to the GitHub URL the fixture models.
const testGitRun = async (args, cwd, options) => {
  const result = await git(args, cwd, options);
  if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") {
    const mapped = originUrlByPath.get(localPathKey(result.stdout));
    if (mapped !== undefined) return { ...result, stdout: mapped };
  }
  return result;
};

const reserve = (options) => reserveAdrNumbers({ gitRun: testGitRun, ...options });
const startGitDeps = { ...fakeGitDeps, gitRun: testGitRun };

// One synthetic repository with ADR files on the base and on two remote branches serves every
// repository case, so no case creates its own repository or pushes its own branches.
let repo;
let remote;
let base;
beforeAll(async () => {
  repo = await newRepo();
  bases.push(repo);
  const [baseSha, name] = (
    await execa("git", ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"], { cwd: repo })
  ).stdout.split("\n");
  base = name;
  remote = await mkdtemp(join(tmpdir(), "adr-remote-"));
  await execa("git", ["init", "--bare", remote]);
  await addResolvableOrigin(repo, remote);
  // One fast-import builds the base and feature commits. One push serves every branch.
  const message = (text) => {
    const line = `${text}\n`;
    return [`data ${Buffer.byteLength(line)}`, line];
  };
  const adrFile = (file) => [`M 100644 inline "adr/${file}"`, "data 6", "# ADR\n"];
  const stream = [
    `commit refs/heads/${base}`,
    "mark :1",
    "author test <test@example.com> 1700000000 +0000",
    "committer test <test@example.com> 1700000000 +0000",
    ...message("add 0001-first.md"),
    `from ${baseSha}`,
    ...adrFile("0001-first.md"),
    `commit refs/heads/${base}`,
    "mark :2",
    "author test <test@example.com> 1700000000 +0000",
    "committer test <test@example.com> 1700000000 +0000",
    ...message("add 0002-second.md"),
    "from :1",
    ...adrFile("0002-second.md"),
    "commit refs/heads/feature-a",
    "mark :3",
    "author test <test@example.com> 1700000000 +0000",
    "committer test <test@example.com> 1700000000 +0000",
    ...message("add 0005-five.md"),
    "from :2",
    ...adrFile("0005-five.md"),
    "commit refs/heads/feature-b",
    "mark :4",
    "author test <test@example.com> 1700000000 +0000",
    "committer test <test@example.com> 1700000000 +0000",
    ...message("add 0009-nine.md"),
    "from :2",
    ...adrFile("0009-nine.md"),
  ].join("\n");
  await execa("git", ["fast-import"], { cwd: repo, input: `${stream}\n` });
  await execa("git", ["reset", "--hard", "-q"], { cwd: repo });
  await execa("git", ["push", "-q", "origin", base, "feature-a", "feature-b"], { cwd: repo });
  await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`], {
    cwd: repo,
  });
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
  const numbers = await reserve({ repo, base, items });
  expect([...numbers.entries()]).toEqual([
    [1, 10],
    ["task-one", 11],
  ]);
});

// Usefulness: a skipped number gets no loop, a skipped next free number is stepped over, a
// consecutive or later skipped number is stepped over, and a skipped number does not raise the
// highest. Not redundant: no other reservation case passes skipAdr.
test("a skipped number is not assigned and does not raise the highest", async () => {
  const items = [1, 2, 3].map((number) => ({
    kind: "issue",
    number,
    key: number,
    mode: "work-first",
    task: null,
  }));
  const gitRun = async (args) => {
    if (args[0] === "fetch") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "for-each-ref") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "ls-tree") {
      return { exitCode: 0, stdout: "adr/0001-first.md\0adr/0009-nine.md\0", stderr: "" };
    }
    throw new Error(`unexpected git ${args[0]}`);
  };
  const nextFree = await reserve({ repo, base, items: items.slice(0, 1), skipAdr: [10], gitRun });
  expect([...nextFree.values()]).toEqual([11]);
  const consecutive = await reserve({
    repo,
    base,
    items: items.slice(0, 2),
    skipAdr: [10, 11],
    gitRun,
  });
  expect([...consecutive.values()]).toEqual([12, 13]);
  const later = await reserve({ repo, base, items, skipAdr: [11], gitRun });
  expect([...later.values()]).toEqual([10, 12, 13]);
  const above = await reserve({ repo, base, items, skipAdr: [20], gitRun });
  expect([...above.values()]).toEqual([10, 11, 12]);
  const below = await reserve({ repo, base, items: items.slice(0, 1), skipAdr: [5], gitRun });
  expect([...below.values()]).toEqual([10]);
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
      ...startGitDeps,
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
      ...startGitDeps,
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
  await addResolvableOrigin(main, bare);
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
      ...startGitDeps,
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
  await addResolvableOrigin(main, bare);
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
      ...startGitDeps,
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
  await addResolvableOrigin(main, bare);
  const mainBase = await currentBranch(main);
  await addAdr(main, "0001-first.md");
  await addAdr(main, "0020-café.md");
  await execa("git", ["push", "-u", "origin", mainBase], { cwd: main });
  await execa("git", ["update-ref", `refs/remotes/origin/${mainBase}`, "HEAD"], { cwd: main });

  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const numbers = await reserve({ repo: main, base: mainBase, items });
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
  const error = await reserve({ repo: main, base: "main", items, gitRun }).catch(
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
  await addResolvableOrigin(plain, bare);
  const plainBase = await currentBranch(plain);
  await execa("git", ["checkout", "-q", "-b", "feature"], { cwd: plain });
  await addAdr(plain, "0009-nine.md");
  await execa("git", ["checkout", "-q", plainBase], { cwd: plain });
  await execa("git", ["push", "-u", "origin", plainBase], { cwd: plain });
  await execa("git", ["update-ref", `refs/remotes/origin/${plainBase}`, "HEAD"], { cwd: plain });
  await execa("git", ["push", "origin", "feature"], { cwd: plain });

  const items = [{ kind: "issue", number: 1, key: 1, mode: "work-first", task: null }];
  const numbers = await reserve({ repo: plain, base: plainBase, items });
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
      ...startGitDeps,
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

// Usefulness: a real start forwards the skip list so the loop takes the number after the skipped
// one, and a resume with no skip list keeps the stored number and reserves nothing. Not redundant:
// the reservation case does not exercise supervisor forwarding or the stored state of a resume.
test("a start skips the next free number and a resume keeps the stored number", async () => {
  const preparedRun = await preparedFor({ main: repo, base }, [1], { skipAdr: [10] });
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const first = childDouble({ hold: true, summary: SUMMARY, steps: 1 });
  const second = childDouble({ summary: SUMMARY, steps: 1 });
  const controller = new AbortController();
  let start = null;
  let resumed = null;
  try {
    start = runBatch({
      prepared: preparedRun,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...startGitDeps,
        reserveAdrNumbers,
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
        signal: controller.signal,
      },
    });
    const firstCall = await Promise.race([
      waitForLaunch(first),
      start.then(
        (result) => {
          throw new Error(
            `the start settled before launch with exit ${result.exitCode} and status ${result.summary?.status}.`,
          );
        },
        (error) => {
          throw error;
        },
      ),
    ]);
    const firstTask = firstCall.args[firstCall.args.indexOf("--task") + 1];
    expect(firstTask).toContain("Reserved ADR number: 0011.");
    controller.abort();
    const started = await start;
    expect(started.summary.status).toBe("interrupted");
    expect((await readManifest(runsRoot, preparedRun.id)).items[0].adrNumber).toBe(11);
    expect((await readLoop(runsRoot, preparedRun.id, 1)).adrNumber).toBe(11);

    resumed = runBatch({
      prepared: { ...preparedRun, resume: true, skipAdr: undefined },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...startGitDeps,
        reserveAdrNumbers: async () => {
          throw new Error("a resume must not reserve an ADR number");
        },
        notifier: noNotify,
        spawn: second.spawn,
        installSignal: false,
      },
    });
    const result = await resumed;
    expect(result.summary.loops[0].adrNumber).toBe(11);
    const resumedTask = second.calls[0].args[second.calls[0].args.indexOf("--task") + 1];
    expect(resumedTask).toContain("Reserved ADR number: 0011.");
  } finally {
    controller.abort();
    for (const gate of first.pending) gate.resolve({ exitCode: 0 });
    for (const gate of second.pending) gate.resolve({ exitCode: 0 });
    if (start !== null) await start.catch(() => {});
    if (resumed !== null) await resumed.catch(() => {});
  }
});

// One start whose reservation fails before any state write. The child records a launch but the
// reservation runs before a child can start.
async function failedStart({ main, base }, gh, overrides = {}) {
  const preparedRun = await preparedFor({ main, base }, [1]);
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const error = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh,
    deps: {
      ...startGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      ...overrides,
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
  const numbers = await reserve({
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
  const before = await allRefs(main);
  const numbers = await reserve({
    repo: main,
    base,
    items: [issueItem],
    gh: fakeGh({ openPulls: [sameRepoPull(7)] }),
  });
  expect(numbers.get(1)).toBe(10);
  expect(await allRefs(main)).toBe(before);
});

// Usefulness: no temporary ref remains after a successful fork read and after a failed fork read,
// so a reservation leaves the repository as it found it. Not redundant: no other case lists refs.
test("no temporary ref remains after a successful or failed fork read", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const before = await allRefs(main);
  await reserve({
    repo: main,
    base,
    items: [issueItem],
    gh: fakeGh({ openPulls: [forkPull(42)] }),
  });
  expect(await allRefs(main)).toBe(before);
  const error = await reserve({
    repo: main,
    base,
    items: [issueItem],
    gh: fakeGh({ openPulls: [forkPull(99)] }),
  }).catch((caught) => caught);
  expect(error?.usage).toBe(true);
  expect(await allRefs(main)).toBe(before);
});

// Usefulness: a base branch with no ADR file makes no open pull request read, so the existing
// switch still guards every GitHub call. Not redundant: the other cases read a list.
test("a base branch with no ADR file makes no gh call", async () => {
  const main = await newRepo();
  bases.push(main);
  const bare = await mkdtemp(join(tmpdir(), "adr-plain-fork-"));
  bases.push(bare);
  await execa("git", ["init", "--bare", bare]);
  await addResolvableOrigin(main, bare);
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
  const numbers = await reserve({ repo: main, base: mainBase, items: [issueItem], gh });
  expect(numbers.size).toBe(0);
  expect(calls).toEqual([]);
});

// Usefulness: the list read resolves the repository and host from origin and never calls an
// unpinned `gh repo view`, which can name another repository than the one the fork heads use.
test("the list read pins the origin repository and host", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    if (args[0] === "repo" && args[1] === "view") {
      throw new Error("the list read must not use gh repo view");
    }
    return pullsGh([[[forkPull(42)]], [[forkPull(42)]]])(args);
  };
  const numbers = await reserve({ repo: main, base, items: [issueItem], gh });
  expect(numbers.get(1)).toBe(31);
  expect(calls.some((args) => args[0] === "repo" && args[1] === "view")).toBe(false);
  const apiCalls = calls.filter((args) => args[0] === "api");
  expect(apiCalls.length).toBeGreaterThan(0);
  for (const args of apiCalls) {
    expect(args[1]).toMatch(/^repos\/o\/r\/pulls\?/);
    expect(args[args.indexOf("--hostname") + 1]).toBe("github.com");
  }
});

// Usefulness: an origin URL that names no GitHub slug is a failed read, and its message names
// neither the local path nor a URL credential. Not redundant: the pinned case has a GitHub URL.
test("an origin URL with no GitHub slug refuses without the path", async () => {
  const { main, base, bare } = await originRepo();
  await execa("git", ["remote", "set-url", "origin", bare], { cwd: main });
  const { error, runsRoot } = await failedStart(
    { main, base },
    pullsGh([[[forkPull(42)]], [[forkPull(42)]]]),
    { gitRun: git },
  );
  expect(error?.usage).toBe(true);
  expect(error.message).toContain("repository location");
  expect(error.message).not.toContain(bare);
  expect(error.message).not.toContain("https://");
  await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a list that shifts between its two reads is retried and then counts the fork ADR.
// Not redundant: the stable cases match on the first attempt.
test("a list that shifts between reads is retried and counts the fork ADR", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const gh = pullsGh([[[sameRepoPull(1)]], [[forkPull(42)]], [[forkPull(42)]], [[forkPull(42)]]]);
  const numbers = await reserve({ repo: main, base, items: [issueItem], gh });
  expect(numbers.get(1)).toBe(31);
});

// Usefulness: a list that never gives the same two reads refuses start before any state write.
// Not redundant: the shifting case stabilizes on its second attempt.
test("a list that never stabilizes refuses start with no state write", async () => {
  const { main, base } = await originRepo();
  const gh = pullsGh([
    [[sameRepoPull(1)]],
    [[forkPull(42)]],
    [[sameRepoPull(1)]],
    [[forkPull(42)]],
    [[sameRepoPull(1)]],
    [[forkPull(42)]],
  ]);
  const { error, runsRoot } = await failedStart({ main, base }, gh);
  expect(error?.usage).toBe(true);
  expect(error.message).toContain("open pull request list");
  await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a short page followed by another page proves that the short page was not the last,
// so the read refuses instead of accepting an incomplete list. Not redundant: a short final page
// is the normal completion.
test("a short page before the last page refuses", async () => {
  const { main, base } = await originRepo();
  const gh = pullsGh([[[sameRepoPull(1)], [forkPull(42)]]]);
  const error = await reserve({ repo: main, base, items: [issueItem], gh }).catch(
    (caught) => caught,
  );
  expect(error?.usage).toBe(true);
  expect(error.message).toContain("open pull request list");
});

// Usefulness: two reservations in one repository use distinct temporary refs, count the fork ADR,
// and leave every ref as it was. Not redundant: a single reservation cannot collide with itself.
test("two concurrent reservations count the fork ADR and leave no ref", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const before = await allRefs(main);
  const runner = serializeOriginFetch(testGitRun);
  const fork = forkPull(42);
  const [left, right] = await Promise.all([
    reserve({
      repo: main,
      base,
      items: [issueItem],
      gh: pullsGh([[[fork]], [[fork]]]),
      gitRun: runner,
    }),
    reserve({
      repo: main,
      base,
      items: [issueItem],
      gh: pullsGh([[[fork]], [[fork]]]),
      gitRun: runner,
    }),
  ]);
  expect(left.get(1)).toBe(31);
  expect(right.get(1)).toBe(31);
  expect(await allRefs(main)).toBe(before);
});

// Usefulness: a failed temporary-ref delete refuses start and names the leftover ref, so the
// owner can remove it. Not redundant: the successful path deletes the ref.
test("a failed temporary ref delete refuses and names the ref", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  let leftover = null;
  const gitRun = async (args, cwd, options) => {
    if (args[0] === "update-ref" && args[1] === "-d") {
      leftover = args[2];
      return { exitCode: 1, stdout: "", stderr: `fatal: cannot lock ${main}` };
    }
    return testGitRun(args, cwd, options);
  };
  const { error, runsRoot } = await failedStart(
    { main, base },
    pullsGh([[[forkPull(42)]], [[forkPull(42)]]]),
    { gitRun },
  );
  expect(error?.usage).toBe(true);
  expect(leftover).not.toBeNull();
  expect(leftover).not.toBe("");
  expect(error.message).toContain(leftover);
  expect(error.message).not.toContain(main);
  await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a canceled list read propagates the cancel instead of becoming a usage error, so a
// SIGINT is not reported as a refused setting. Not redundant: every other list case is not
// canceled.
test("a canceled list read propagates the cancel", async () => {
  const { main, base } = await originRepo();
  const cancel = cancelError();
  const gh = async () => {
    throw cancel;
  };
  const error = await reserve({ repo: main, base, items: [issueItem], gh }).catch(
    (caught) => caught,
  );
  expect(error).toBe(cancel);
  expect(error.usage).toBeUndefined();
});

// Usefulness: a canceled fork-head read propagates the cancel instead of becoming a usage error.
// Not redundant: the list cancel fails before any fork fetch.
test("a canceled fork head read propagates the cancel", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const cancel = cancelError();
  const gitRun = async (args, cwd, options) => {
    if (args[0] === "fetch" && args.some((arg) => arg.startsWith("refs/pull/42/head:"))) {
      throw cancel;
    }
    return testGitRun(args, cwd, options);
  };
  const error = await reserve({
    repo: main,
    base,
    items: [issueItem],
    gh: pullsGh([[[forkPull(42)]], [[forkPull(42)]]]),
    gitRun,
  }).catch((caught) => caught);
  expect(error).toBe(cancel);
  expect(error.usage).toBeUndefined();
});

// Usefulness: a SIGINT during the reservation ends start with exit 130 and no state write, not a
// usage refusal. Not redundant: no other start case aborts during the reservation.
test("a canceled list read during start exits 130 with no state write", async () => {
  const { main, base } = await originRepo();
  const abort = new AbortController();
  abort.abort(new Error("stopped in reservation"));
  const preparedRun = await preparedFor({ main, base }, [1]);
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const gh = async () => {
    throw cancelError();
  };
  const { exitCode, summary } = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh,
    deps: {
      ...startGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      signal: abort.signal,
    },
  });
  expect(exitCode).toBe(130);
  expect(summary.status).toBe("interrupted");
  expect(child.calls).toHaveLength(0);
  await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: origin can hold more than one URL, and the list must use the first URL, the one
// `git fetch origin` reads, not the last one. Not redundant: the single-URL case cannot tell the
// two choices apart.
test("the list read uses the first origin URL, the one git fetch reads", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const other = "https://github.com/other/r.git";
  const otherBare = await mkdtemp(join(tmpdir(), "adr-other-"));
  bases.push(otherBare);
  originUrlByPath.set(localPathKey(otherBare), other);
  await execa("git", ["remote", "set-url", "--add", "origin", other], { cwd: main });
  await execa(
    "git",
    ["config", "--add", `url.${otherBare.replaceAll("\\", "/")}.insteadOf`, other],
    { cwd: main },
  );
  const gh = pullsGh([[[forkPull(42)]], [[forkPull(42)]]]);
  const numbers = await reserve({ repo: main, base, items: [issueItem], gh });
  expect(numbers.get(1)).toBe(31);
  expect(gh.calls.every((args) => !String(args[1]).includes("repos/other/r/"))).toBe(true);
});

// Usefulness: an insteadOf rule can rewrite the origin URL to another repository, and the list
// read must use the rewritten URL that the fetch reads. Not redundant: the two-URL case never
// applies a rewrite to a different repository.
test("the list read follows an insteadOf rewrite to another repository", async () => {
  const { main, base, bare } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const local = bare.replaceAll("\\", "/");
  await execa("git", ["config", "--unset-all", `url.${local}.insteadOf`], { cwd: main });
  const rewritten = "https://github.com/other/r.git";
  await execa("git", ["config", `url.${rewritten}.insteadOf`, ORIGIN_URL], { cwd: main });
  const gitRun = async (args, cwd, options) => {
    if (args[0] === "fetch") {
      return git(
        args.map((arg) => (arg === "origin" ? local : arg)),
        cwd,
        options,
      );
    }
    return git(args, cwd, options);
  };
  const gh = pullsGh(
    [[forkPull(42, "other/r")], [forkPull(42, "other/r")]].map((page) => [page]),
    "other/r",
  );
  const numbers = await reserveAdrNumbers({
    repo: main,
    base,
    items: [issueItem],
    gh,
    gitRun,
  });
  expect(numbers.get(1)).toBe(31);
  expect(gh.calls.every((args) => String(args[1]).startsWith("repos/other/r/pulls?"))).toBe(true);
});
// Usefulness: a cancel during the first fork fetch starts no second fork fetch and still ends
// start with exit 130 and no state write. Not redundant: the earlier cancel case fails before any
// fork fetch.
test("a cancel during the first fork fetch starts no second fetch", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  await pushForkHead(main, base, 84, "0040-fork.md");
  const abort = new AbortController();
  let forkFetches = 0;
  const gitRun = async (args, cwd, options) => {
    if (args[0] === "fetch" && args.some((arg) => arg.startsWith("refs/pull/"))) {
      forkFetches += 1;
      abort.abort(new Error("stopped in the fork fetch"));
    }
    return testGitRun(args, cwd, options);
  };
  const gh = pullsGh(
    [
      [forkPull(42), forkPull(84)],
      [forkPull(42), forkPull(84)],
    ].map((page) => [page]),
  );
  const preparedRun = await preparedFor({ main, base }, [1]);
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const { exitCode, summary } = await runBatch({
    prepared: preparedRun,
    runsRoot,
    gh,
    deps: {
      ...startGitDeps,
      reserveAdrNumbers,
      notifier: noNotify,
      spawn: child.spawn,
      installSignal: false,
      signal: abort.signal,
      gitRun,
    },
  });
  expect(exitCode).toBe(130);
  expect(summary.status).toBe("interrupted");
  expect(forkFetches).toBe(1);
  expect(child.calls).toHaveLength(0);
  await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
});

// Usefulness: a cancel together with a failed ref removal keeps exit 130 but warns the leftover
// ref once, so the owner can remove it. Not redundant: the failed removal without a cancel exits 2.
test("a cancel with a failed ref removal exits 130 and warns the ref", async () => {
  const { main, base } = await originRepo();
  await pushForkHead(main, base, 42, "0030-fork.md");
  const abort = new AbortController();
  let leftover = null;
  const gitRun = async (args, cwd, options) => {
    if (args[0] === "fetch" && args.some((arg) => arg.startsWith("refs/pull/"))) {
      abort.abort(new Error("stopped in the fork fetch"));
    }
    if (args[0] === "update-ref" && args[1] === "-d") {
      leftover = args[2];
      return { exitCode: 1, stdout: "", stderr: "fatal: cannot lock C:/secret/path" };
    }
    return testGitRun(args, cwd, options);
  };
  const gh = pullsGh([[[forkPull(42)]], [[forkPull(42)]]]);
  const preparedRun = await preparedFor({ main, base }, [1]);
  const runsRoot = join(preparedRun.workTreeRoot, "runs");
  const child = childDouble({ summary: SUMMARY, steps: 1 });
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    const { exitCode, summary } = await runBatch({
      prepared: preparedRun,
      runsRoot,
      gh,
      deps: {
        ...startGitDeps,
        reserveAdrNumbers,
        notifier: noNotify,
        spawn: child.spawn,
        installSignal: false,
        signal: abort.signal,
        gitRun,
      },
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(leftover).not.toBeNull();
    expect(leftover).not.toBe("");
    const warning = lines.find((line) => line.includes("warn") && line.includes(leftover));
    expect(warning, lines.join("\n")).toBeTruthy();
    expect(warning).not.toContain("C:/secret/path");
    expect(warning).not.toContain(main);
    await expect(stat(join(runsRoot, "batches"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    spy.mockRestore();
  }
});

/** A reservation served in process. `late` names the one Git read that reports a timeout. */
function timedOutReservation(late, { abort = null } = {}) {
  const gitRun = async (args) => {
    const [command] = args;
    let key = command;
    if (command === "fetch") {
      key = args.at(-1).startsWith("refs/pull/") ? "fork-fetch" : "fetch";
    }
    if (key === "fork-fetch") abort?.abort();
    const stdout = {
      "ls-tree": "adr/0003-third.md\0",
      "for-each-ref": "refs/remotes/origin/main\n",
      remote: ORIGIN_URL,
    }[command];
    return { exitCode: 0, stdout: stdout ?? "", stderr: "", timedOut: key === late };
  };
  return reserveAdrNumbers({
    repo: "/repo",
    base: "main",
    items: [issueItem],
    gitRun,
    gh: pullsGh([[[forkPull(7)]], [[forkPull(7)]]]),
    ...(abort === null ? {} : { signal: abort.signal }),
  });
}

// Usefulness: issue #2614 refuses a reservation on a timed-out Git read that reports exit 0, and
// names that read.
test.each([
  ["fetch", "The ADR reservation fetch of origin failed: timed out"],
  ["ls-tree", "The ADR tree read of refs/remotes/origin/main failed: timed out"],
  ["for-each-ref", "The ADR ref list of origin failed: timed out"],
  ["remote", "The ADR repository location read timed out"],
  ["fork-fetch", "The ADR fork head fetch of pull request 7 failed: timed out"],
])("a timed-out %s read refuses the reservation", async (late, message) => {
  await expect(timedOutReservation(late)).rejects.toMatchObject({ message, usage: true });
});

// Usefulness: issue #2614 keeps the number of a reservation whose reads all completed.
test("completed reservation reads give the next number", async () => {
  await expect(timedOutReservation(null)).resolves.toEqual(new Map([[1, 4]]));
});

// Usefulness: issue #2640 refuses a reservation on a timed-out temporary-ref delete that reports
// exit 0, names the leftover ref and the timeout, and holds no stderr (ADR 0220).
test("a timed-out temporary-ref delete refuses the reservation", async () => {
  await expect(timedOutReservation("update-ref")).rejects.toMatchObject({
    message: expect.stringMatching(
      /^The ADR temporary ref refs\/batch-adr-fork\/\S+\/7 could not be removed: timed out$/,
    ),
    usage: true,
  });
});

// Usefulness: issue #2640 keeps the cancel of a reservation and warns the leftover ref of a
// timed-out delete. The second row keeps a completed delete silent.
test.each([
  ["update-ref", 1],
  [null, 0],
])("a canceled reservation with a late %s read warns %i times", async (late, count) => {
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    await expect(timedOutReservation(late, { abort: new AbortController() })).rejects.toMatchObject(
      { name: "AbortError", isCanceled: true },
    );
  } finally {
    spy.mockRestore();
  }
  const warnings = lines.filter((line) => line.includes("was left behind after a canceled read"));
  expect(warnings).toHaveLength(count);
  if (count > 0) expect(warnings[0]).toMatch(/canceled read: timed out/);
});

// A reservation through the real `git()`. Each command in `canceled` ends with `exitCode` after a
// cancel.
function canceledReservation(canceled, exitCode = 0) {
  const abort = new AbortController();
  const gitRun = (args, cwd, options) =>
    git(args, cwd, {
      ...options,
      runner: async () => {
        const [command] = args;
        const key =
          command === "fetch" && args.at(-1).startsWith("refs/pull/") ? "fork-fetch" : command;
        if (key === "fork-fetch") abort.abort();
        const stdout = {
          "ls-tree": "adr/0003-third.md\0",
          "for-each-ref": "refs/remotes/origin/main\n",
          remote: ORIGIN_URL,
        }[command];
        const isCanceled = canceled.includes(key);
        return {
          exitCode: isCanceled ? exitCode : 0,
          stdout: stdout ?? "",
          stderr: "",
          isCanceled,
        };
      },
    });
  return reserveAdrNumbers({
    repo: "/repo",
    base: "main",
    items: [issueItem],
    gitRun,
    gh: pullsGh([[[forkPull(7)]], [[forkPull(7)]]]),
  });
}

// Issue #2662: a canceled read through `git()` stays a cancel. Other tests inject a thrown cancel.
test("a canceled reservation read through git() stays a cancel", async () => {
  const error = await canceledReservation(["for-each-ref"]).catch((caught) => caught);

  expect(error).toMatchObject({ name: "AbortError", isCanceled: true });
  expect(error.usage).toBeUndefined();
});

// Issue #2662: a canceled ref delete warns `canceled`. The late-read case covers only a timeout.
test.each([0, 1])("a canceled ref delete with exit %s is warned as canceled", async (exitCode) => {
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    const reservation = canceledReservation(["fork-fetch", "update-ref"], exitCode);
    await expect(reservation).rejects.toMatchObject({ isCanceled: true });
  } finally {
    spy.mockRestore();
  }
  const warnings = lines.filter((line) => line.includes("was left behind after a canceled read"));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatch(/canceled read: canceled$/);
});
