import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { removePath, trackedTempDir } from "../fs-helpers.mjs";

// Every start-time query goes through `execBounded`, so this stub counts the queries per pid and no
// `ps` or PowerShell starts. A null line stands for a failed query.
const queries = [];
let lstart = null;
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  execBounded: vi.fn(async (command, args) => {
    queries.push(Number(args.at(-1)));
    return { exitCode: lstart === null ? 1 : 0, stdout: lstart ?? "", timedOut: false };
  }),
}));

// The darwin query path gives one stamp form on every test platform.
const realPlatform = process.platform;
beforeAll(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
});
afterAll(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
});

// The own stamp is module state, so each test loads fresh modules.
let createSupervisorLease;
let supervisorLive;
let createLoopLauncher;
let batchPaths;
let withStateLock;
let dirs = [];

beforeEach(async () => {
  queries.length = 0;
  vi.resetModules();
  ({ createSupervisorLease, supervisorLive } = await import("../../src/batch/controls.mjs"));
  ({ createLoopLauncher } = await import("../../src/batch/launch.mjs"));
  ({ batchPaths } = await import("../../src/batch/store.mjs"));
  ({ withStateLock } = await import("../../src/lib/state-lock.mjs"));
});

afterEach(async () => {
  for (const dir of dirs) {
    await removePath(dir);
  }
  dirs = [];
});

async function store() {
  const root = await trackedTempDir("own-start-time-", dirs);
  return { root, paths: batchPaths(root) };
}

async function readRecord(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

/** Launches one item up to its claim and returns the claim record. */
async function claimThroughLaunch({ root, paths }, issue = 1) {
  let claim;
  const { launchIssue } = createLoopLauncher({
    runsRoot: root,
    batchId: "b",
    paths,
    prepared: { repoKey: "rk", repo: root, workTreeRoot: root },
    loops: new Map([[issue, { issue, kind: "task", text: "t", attempts: 0 }]]),
    changeLoop: async () => true,
    // The claim is held here. The throw ends the launch before any child.
    createWorkTree: async () => {
      claim = await readRecord(paths.claim("rk", issue));
      throw new Error("stop after the claim");
    },
  });
  await launchIssue(issue);
  return claim;
}

// Usefulness: requirement "a supervisor reads its own start time at most once per process"; no other
// test counts the queries across the lease and claim writers.
test("several leases and a claim of one process cause one own start-time query", async () => {
  lstart = "Thu Jan  1 00:01:00 1970";
  const target = await store();

  const first = await createSupervisorLease({ paths: target.paths, batchId: "b" });
  const second = await createSupervisorLease({ paths: target.paths, batchId: "b" });
  const claim = await claimThroughLaunch(target);

  expect(queries).toEqual([process.pid]);
  for (const record of [await readRecord(first), await readRecord(second), claim]) {
    expect(record).toMatchObject({ pid: process.pid, startTime: "darwin-lstart:60" });
  }
});

// Usefulness: requirement "a read of another process stays uncached, so a reused pid is found"; no
// other test reads one foreign pid twice through the lease writer.
test("a lease for another pid reads the start time on each call", async () => {
  const { paths } = await store();

  lstart = "Thu Jan  1 00:01:00 1970";
  const first = await createSupervisorLease({ paths, batchId: "b", pid: process.ppid });
  lstart = "Thu Jan  1 00:02:00 1970";
  const second = await createSupervisorLease({ paths, batchId: "b", pid: process.ppid });

  expect(queries).toEqual([process.ppid, process.ppid]);
  expect((await readRecord(first)).startTime).toBe("darwin-lstart:60");
  expect((await readRecord(second)).startTime).toBe("darwin-lstart:120");
});

// Usefulness: requirement "the first good retry of a failed own read is kept for each later lease and
// claim", so a reused pid is found; no other test fails a read after a good retry.
test("a good retry of a failed first own read is kept for later leases and claims", async () => {
  const target = await store();

  lstart = null;
  await withStateLock(join(target.root, "first.lock"), async () => {});
  lstart = "Thu Jan  1 00:01:00 1970";
  const claim = await claimThroughLaunch(target, 1);
  lstart = null;
  const lease = await createSupervisorLease({ paths: target.paths, batchId: "b" });
  const later = await claimThroughLaunch(target, 2);

  for (const record of [claim, await readRecord(lease), later]) {
    expect(record).toHaveProperty("startTime", "darwin-lstart:60");
  }
  expect(queries).toEqual([process.pid, process.pid]);
});

// Usefulness: requirement "an own read that keeps failing is tried again and stores a null stamp";
// no other test covers the null record form, or that the check of such a lease starts no query.
test("an unreadable own start time stores a null stamp in the lease and the claim", async () => {
  lstart = null;
  const target = await store();

  const lease = await createSupervisorLease({ paths: target.paths, batchId: "b" });
  const claim = await claimThroughLaunch(target);

  expect(await readRecord(lease)).toHaveProperty("startTime", null);
  expect(claim).toHaveProperty("startTime", null);
  // The first lease reads twice, and the claim reads again.
  expect(queries).toEqual([process.pid, process.pid, process.pid]);
  await expect(supervisorLive({ paths: target.paths, batchId: "b" })).resolves.toBe(true);
  expect(queries).toHaveLength(3);
});
