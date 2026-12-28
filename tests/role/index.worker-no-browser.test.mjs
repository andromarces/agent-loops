import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Answers `git` from memory, so the cases assert state and adapter options and start no process.
const gitDouble = vi.hoisted(() => ({ answer: null }));
vi.mock("execa", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    execa: (command, args, options) =>
      gitDouble.answer && command === "git"
        ? gitDouble.answer(command, args, options)
        : real.execa(command, args, options),
  };
});

import { readState, statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { isolateCliHomes, restoreCliHomes } from "../env-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import {
  cleanup,
  dispatchArgv,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  REPORT,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

const test = createBarrierTest();

// The init fields that every case shares. The worker CLI name is one of the CLIs the policy
// supports, so init accepts the flag, and each case passes its own shim for that CLI.
const INIT_FLAGS = [
  "--task",
  "Audit the repository and report findings.",
  "--mode",
  "work-first",
  "--parent-session",
  "parent-sess-1",
  "--worker",
  "claude",
  "--reviewer",
  "fake2",
  "--report-format",
  "json",
];

const NO_BROWSER_FLAG = "--worker-no-browser";
const NO_SHELL_FLAG = "--worker-no-shell";

/** Dispatches one turn in `repo` with `flags`. */
function call(repo, flags = [], role = "worker") {
  return withRepo(dispatchArgv(flags, role), repo);
}

let scratchDirs = [];
let savedHomes = null;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "role-no-browser-home-"));
  scratchDirs.push(dir);
  ({ saved: savedHomes } = await isolateCliHomes(dir));
});

afterEach(async () => {
  gitDouble.answer = null;
  restoreCliHomes(savedHomes);
  savedHomes = null;
  for (const dir of scratchDirs) await removePath(dir);
  scratchDirs = [];
  await cleanup();
});

/** A private scratch path for the launch marker of one case. */
async function scratchMarker() {
  const dir = await mkdtemp(join(tmpdir(), "worker-no-browser-"));
  scratchDirs.push(dir);
  return join(dir, "browser-launch.marker");
}

/**
 * Stands for a worker CLI. It writes the launch marker, an alternate browser launch, only when the
 * denial is missing, and it answers with a report like the CLI it stands for.
 */
function shimWorker(markerPath) {
  return {
    recorded: [],
    async run(state, prompt, options) {
      this.recorded.push(options);
      if (options.noBrowser !== true) {
        await writeFile(markerPath, "launched");
      }
      if (!state.sessionId) state.sessionId = "sess-shim";
      return REPORT;
    },
  };
}

// Usefulness: verifies the operator flag reaches the worker CLI on every worker turn of the run, so
// a later turn cannot start with the browser available again.
test("a --worker-no-browser run denies the browser on every worker turn", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimWorker(await scratchMarker());
  const deps = { agents: { claude: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const first = await executeRoleCommand(call(repo, [...INIT_FLAGS, NO_BROWSER_FLAG]), deps);
  expect(first.exitCode).toBe(0);
  expect((await readRepoState(repo)).workerNoBrowser).toBe(true);
  expect(worker.recorded[0].noBrowser).toBe(true);

  const second = await executeRoleCommand(call(repo), deps);
  expect(second.exitCode).toBe(0);
  expect(worker.recorded[1].noBrowser).toBe(true);
  expect((await readRepoState(repo)).workerNoBrowser).toBe(true);
});

// Usefulness: verifies a run without the flag passes no denial, so the policy changes nothing for
// every other run.
test("a run without --worker-no-browser passes no denial to the worker CLI", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimWorker(await scratchMarker());
  const deps = { agents: { claude: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const result = await executeRoleCommand(call(repo, INIT_FLAGS), deps);
  expect(result.exitCode).toBe(0);
  expect(worker.recorded[0].noBrowser).toBeFalsy();
  expect((await readRepoState(repo)).workerNoBrowser).toBeUndefined();
});

// Usefulness: verifies the denial reaches no reviewer turn, which keeps its read-only guard, so a
// reviewer keeps the browser access it reads check status with.
test("a reviewer turn of a --worker-no-browser run gets no denial", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const marker = await scratchMarker();
  const reviewer = shimWorker(marker);
  const deps = { agents: { claude: shimWorker(marker), fake2: reviewer }, stdin: stdinPrompt };

  const init = await executeRoleCommand(call(repo, [...INIT_FLAGS, NO_BROWSER_FLAG]), deps);
  expect(init.exitCode).toBe(0);
  const review = await executeRoleCommand(call(repo, [], "reviewer"), deps);
  expect(review.exitCode).toBe(0);
  expect(reviewer.recorded[0].noBrowser).not.toBe(true);
});

// Usefulness: verifies the fixture that stands for an alternate browser launch stays inert under
// the policy, and that it would launch without the flag, so its absence is not vacuous.
test("the shim worker CLI writes its launch marker only when the denial is missing", async () => {
  const marker = await scratchMarker();
  const depsWith = (worker) => ({
    agents: { claude: worker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });

  const deniedRepo = await newCleanRunRepo(gitDouble);
  const denied = await executeRoleCommand(
    call(deniedRepo, [...INIT_FLAGS, NO_BROWSER_FLAG]),
    depsWith(shimWorker(marker)),
  );
  expect(denied.exitCode).toBe(0);
  await expect(readFile(marker, "utf8")).rejects.toThrow();

  const openRepo = await newCleanRunRepo(gitDouble);
  const open = await executeRoleCommand(call(openRepo, INIT_FLAGS), depsWith(shimWorker(marker)));
  expect(open.exitCode).toBe(0);
  expect(await readFile(marker, "utf8")).toBe("launched");
});

// Usefulness: verifies init refuses a worker CLI whose browser denial the runtime cannot prove, and
// writes no state file, so a run never holds the flag while the browser stays available.
test("init refuses --worker-no-browser with codex, agy, or muse and writes no state file", async () => {
  for (const cli of ["codex", "agy", "muse"]) {
    const repo = await newCleanRunRepo(gitDouble);
    const deps = {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    };
    const flags = INIT_FLAGS.map((value) => (value === "claude" ? cli : value));
    const result = await executeRoleCommand(call(repo, [...flags, NO_BROWSER_FLAG]), deps);

    expect(result.exitCode).toBe(1);
    expect(result.payload.error).toContain(NO_BROWSER_FLAG);
    expect(result.payload.error).toContain(cli);
    expect(await readState(statePaths({ cwd: repo }).stateFile)).toBeNull();
  }
});

// Usefulness: verifies init accepts --worker-no-browser with opencode, whose adapter denies the
// browser tools and delegation routes in a runtime agent entry that no operator config layer
// overrides (ADR 0250), and that the denial reaches its worker turn.
test("init accepts --worker-no-browser with opencode and passes the denial to the worker turn", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimWorker(await scratchMarker());
  const deps = { agents: { opencode: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
  const flags = INIT_FLAGS.map((value) => (value === "claude" ? "opencode" : value));

  const result = await executeRoleCommand(call(repo, [...flags, NO_BROWSER_FLAG]), deps);

  expect(result.exitCode).toBe(0);
  expect((await readRepoState(repo)).workerNoBrowser).toBe(true);
  expect(worker.recorded[0].noBrowser).toBe(true);
});

// Usefulness: verifies the flag needs a worker CLI that it can restrict, because a review-only run
// dispatches no worker turn for it to act on.
test("init refuses --worker-no-browser with no worker", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const deps = { agents: { fake2: recordingAdapter([]) }, stdin: stdinPrompt };
  const flags = INIT_FLAGS.filter(
    (value) => !["claude", "--worker", "work-first", "--mode"].includes(value),
  );
  const result = await executeRoleCommand(
    call(repo, [...flags, "--mode", "review-only", NO_BROWSER_FLAG]),
    deps,
  );

  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--worker-no-browser requires --worker");
  expect(await readState(statePaths({ cwd: repo }).stateFile)).toBeNull();
});

// Usefulness: verifies a later call that turns the policy on is refused, so the flag is an init
// field of the run.
test("a later call that adds --worker-no-browser is refused", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimWorker(await scratchMarker());
  const deps = { agents: { claude: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const init = await executeRoleCommand(call(repo, INIT_FLAGS), deps);
  expect(init.exitCode).toBe(0);

  const later = await executeRoleCommand(call(repo, [NO_BROWSER_FLAG]), deps);
  expect(later.exitCode).toBe(1);
  expect(later.payload.error).toContain("cannot be changed after init");
  expect((await readRepoState(repo)).workerNoBrowser).toBeUndefined();
});

// Usefulness: verifies a later call may repeat the stored flag, so the init field is accepted on
// every call that names its stored value.
test("a later call that repeats --worker-no-browser is accepted", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimWorker(await scratchMarker());
  const deps = { agents: { claude: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const init = await executeRoleCommand(call(repo, [...INIT_FLAGS, NO_BROWSER_FLAG]), deps);
  expect(init.exitCode).toBe(0);

  const later = await executeRoleCommand(call(repo, [NO_BROWSER_FLAG]), deps);
  expect(later.exitCode).toBe(0);
});

// Usefulness: verifies both opt-in policies combine, so a run that asks for both denies both sets
// on its worker turns instead of one flag replacing the other.
test("a run with both policies passes both denials to the worker CLI", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimWorker(await scratchMarker());
  const deps = { agents: { claude: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const init = await executeRoleCommand(
    call(repo, [...INIT_FLAGS, NO_BROWSER_FLAG, NO_SHELL_FLAG]),
    deps,
  );
  expect(init.exitCode).toBe(0);
  expect((await readRepoState(repo)).workerNoBrowser).toBe(true);
  expect((await readRepoState(repo)).workerNoShell).toBe(true);
  expect(worker.recorded[0].noBrowser).toBe(true);
  expect(worker.recorded[0].noShell).toBe(true);

  const later = await executeRoleCommand(call(repo), deps);
  expect(later.exitCode).toBe(0);
  expect(worker.recorded[1].noBrowser).toBe(true);
  expect(worker.recorded[1].noShell).toBe(true);
});
