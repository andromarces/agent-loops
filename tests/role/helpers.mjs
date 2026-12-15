import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import { statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import { restoreRunsRoot } from "../env-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import { cleanRepoGit, createCleanRepoDir, createTempRepo } from "../git-helpers.mjs";
import { prGateGh } from "../gh-doubles.mjs";

export const REPORT =
  "```agent-loop-report\n" +
  JSON.stringify({ conclusion: "done", why: "tests pass", blockers: "none" }) +
  "\n```";

export const WORKER_REPLY = REPORT;

/**
 * Records adapter calls and replays queued replies; assigns a session id once.
 * An exhausted queue falls back to `WORKER_REPLY`.
 */
export function recordingAdapter(replies) {
  let n = 0;
  return {
    recorded: [],
    async run(state, prompt, options) {
      this.recorded.push({ incomingSessionId: state.sessionId, prompt, options });
      if (!state.sessionId) {
        state.sessionId = `sess-${++n}`;
      }
      const reply = replies.length > 0 ? replies.shift() : WORKER_REPLY;
      return typeof reply === "function" ? reply(state, prompt, options) : reply;
    },
  };
}

// Init-only flags for the first (initializing) dispatch call, including the
// role agent configuration that later calls must read from the state file.
export const INIT_OVERRIDES_NO_FORMAT = [
  "--task",
  "Fix the flaky test.",
  "--mode",
  "work-first",
  "--parent-session",
  "parent-sess-1",
  "--worker",
  "fake1",
  "--reviewer",
  "fake2",
];

// Role tests use tagged JSON record fixtures.
export const INIT_OVERRIDES = [...INIT_OVERRIDES_NO_FORMAT, "--report-format", "json"];

export function dispatchArgv(overrides = [], role = "worker") {
  return ["dispatch", "--role", role, "--cwd", "<repo>", ...overrides];
}

export function withRepo(args, repo) {
  return parseRoleArgs(args.map((value) => (value === "<repo>" ? repo : value)));
}

export const stdinPrompt = async () => "continue working";

/** Dispatches one reviewer turn in `repo`, with the stub prompt on stdin. */
export const reviewerTurn = (repo, agents, overrides = []) =>
  executeRoleCommand(withRepo(dispatchArgv(overrides, "reviewer"), repo), {
    agents,
    stdin: stdinPrompt,
  });

/** Deps for calls whose child turn is not under assertion. `gh` answers the start read of a declared PR. */
export const basicDeps = () => ({
  agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
  stdin: stdinPrompt,
  gh: prGateGh("1".repeat(40)),
});

export async function readRepoState(repo) {
  return JSON.parse(await readFile(statePaths({ cwd: repo }).stateFile, "utf8"));
}

// Each test gets its own runs root (env override) and its own temp repo, so
// state files never collide between tests. Callers push repos to `repos` and
// pass `cleanup` to `afterEach`.
// A test can call `setup` more than once; `cleanup` removes every root created.
const runsRoots = [];
export const repos = [];

// Counts cleanups. A `setup` that resumes after a `cleanup` belongs to a finished case (for example
// one that timed out), so it removes its own root and rejects instead of replacing the root of the
// case that runs now.
let generation = 0;

export async function setup() {
  const started = generation;
  const runsRoot = await mkdtemp(join(tmpdir(), "role-test-runs-"));
  if (started !== generation) {
    await removePath(runsRoot);
    throw new Error("setup resumed after cleanup: its test case has ended.");
  }
  runsRoots.push(runsRoot);
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
  return runsRoot;
}

/** Starts a test case: a fresh runs root and a temp repo that `cleanup` removes. */
export async function newRunRepo() {
  await setup();
  const repo = await createTempRepo();
  repos.push(repo);
  return repo;
}

/**
 * Like `newRunRepo`, for a test file whose hoisted `execa` mock reads `gitDouble.answer`. The repo
 * is a directory with a `.git` directory and `git` is answered from memory (`cleanRepoGit`), so the
 * case starts no `git` process. The caller resets `gitDouble.answer` to null after the case.
 */
export async function newCleanRunRepo(gitDouble) {
  await setup();
  const repo = await createCleanRepoDir();
  repos.push(repo);
  gitDouble.answer = cleanRepoGit;
  return repo;
}

/**
 * Initializes a run in `repo` with the standard init flags plus `initFlags`.
 * The `gh` stub answers the start read of a declared PR. Returns the adapters the run used.
 */
export async function initRun(
  repo,
  { initFlags = [], role = "worker", agents = defaultAgents(), gh = undefined } = {},
) {
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, ...initFlags], role), repo), {
    agents,
    stdin: stdinPrompt,
    ...(gh && { gh }),
  });
  return agents;
}

/** Starts a run in a new work tree under a fresh runs root. */
export async function startRun(options = {}) {
  const repo = await newRunRepo();
  return { repo, agents: await initRun(repo, options) };
}

export const GATE_SUMMARY = { changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" };
export const ACCEPT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: "npm test",
    verdict: "accept",
  }) +
  "\n```";
export const REJECT =
  "```agent-loop-report\n" +
  JSON.stringify({
    conclusion: "done",
    why: "tests pass",
    blockers: "none",
    checks: "npm test",
    verdict: "reject",
  }) +
  "\n```";
export const REVIEW_ONLY_OVERRIDES = [
  "--task",
  "Review only.",
  "--mode",
  "review-only",
  "--parent-session",
  "parent-sess-1",
  "--worker",
  "fake1",
  "--reviewer",
  "fake2",
];
export const UNRESOLVED_SUMMARY = {
  ...GATE_SUMMARY,
  notDone: "PR head unresolved",
  open: "PR head unresolved",
  unresolvedCompare: true,
};

/** Finishes `repo` with a gate summary, optionally with extra flags and deps. */
export function finishCall(repo, extra = [], deps = {}) {
  return executeRoleCommand(withRepo(["finish", "--cwd", "<repo>", ...extra], repo), {
    stdin: async () => JSON.stringify(GATE_SUMMARY),
    ...deps,
  });
}

/** Dispatches one reviewer turn in `repo` with `reply` as its answer. */
export async function dispatchReviewer(repo, reply) {
  return executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([reply]) },
    stdin: stdinPrompt,
  });
}

/** Initializes the standard worker run in `repo`. */
export async function initWorkerRun(repo) {
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), basicDeps());
}

/** Initializes a worker run in `repo` that declares PR `pr`. */
export async function initPrRun(repo, pr) {
  await executeRoleCommand(withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", String(pr)]), repo), {
    ...basicDeps(),
  });
}

const defaultAgents = () => ({ fake1: recordingAdapter([]), fake2: recordingAdapter([]) });

export async function cleanup() {
  generation += 1;
  restoreRunsRoot();
  for (const dir of repos) {
    await removePath(dir);
  }
  repos.length = 0;
  for (const root of runsRoots.splice(0)) {
    await removePath(root);
  }
}

/**
 * Replaces `process.stdout.write` with a recorder for the main entry point. A
 * `failure` is reported the way a broken pipe is: through the write callback,
 * or by throwing when `throws` is set. With `emitsErrorEvent`, the failure is
 * also emitted as a stream 'error' event on the next tick, as Node does, and
 * `spy.unhandledErrorEvents` counts the emits that had no listener. Restore
 * with `spy.mockRestore()`.
 */
export function spyStdoutWrite({ failure = null, throws = false, emitsErrorEvent = false } = {}) {
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
    if (failure && throws) {
      throw failure;
    }
    callback?.(failure);
    if (failure && emitsErrorEvent) {
      process.nextTick(() => {
        if (process.stdout.listenerCount("error") === 0) {
          spy.unhandledErrorEvents++;
        } else {
          process.stdout.emit("error", failure);
        }
      });
    }
    return true;
  });
  spy.unhandledErrorEvents = 0;
  return spy;
}

/** Waits past the next-tick queue and the immediate queue. */
export const settleStreamEvents = () => new Promise((resolve) => setImmediate(resolve));
