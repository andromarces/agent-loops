import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, vi } from "vite-plus/test";

// Answers `git` from memory for the cases that open their repo with `newCleanRunRepo`: they assert
// init state, never a Git result. The reviewer mutation case uses a real repo. Every other command
// reaches the real `execa`.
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

import { ProcessReadError } from "../../src/lib/process-ancestry.mjs";
import { readState, statePaths } from "../../src/lib/runstate.mjs";
import { executeRoleCommand, parseRoleArgs } from "../../src/role/index.mjs";
import {
  basicDeps,
  cleanup,
  dispatchArgv,
  INIT_OVERRIDES,
  newCleanRunRepo,
  newRunRepo as newRealRunRepo,
  readRepoState,
  recordingAdapter,
  REPORT,
  repos,
  setup,
  stdinPrompt,
  withRepo,
  WORKER_REPLY,
} from "./helpers.mjs";
import { createCleanRepoDir } from "../git-helpers.mjs";
import { equalsArgs, freePlanGh, prGateGh, REPO_VIEW_ARGS } from "../gh-doubles.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";

// Every test body runs through a body barrier (issue #943)
const test = createBarrierTest();

const newRunRepo = () => newCleanRunRepo(gitDouble);

const TRANSIENT_504 = {
  status: 1,
  stdout: "",
  stderr: "HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)",
};

// A `gh` that fails its first `repo view` read with `reply` and answers `after` from then on,
// counting that read so a test can see the retry.
function transientThen(reply, after, reads) {
  let failed = false;
  return async (args, cwd, options) => {
    if (equalsArgs(args, REPO_VIEW_ARGS)) {
      reads.repoViews += 1;
      if (!failed) {
        failed = true;
        return reply;
      }
    }
    return after(args, cwd, options);
  };
}

afterEach(async () => {
  gitDouble.answer = null;
  await cleanup();
});

// Usefulness: verifies an empty shell expansion cannot start an unguarded run.
test("empty parent session is rejected before dispatch", async () => {
  await setup();
  expect(() => parseRoleArgs(["dispatch", "--role", "worker", "--parent-session", ""])).toThrow(
    "Missing value for --parent-session.",
  );
});

// Usefulness: verifies acceptance (#210) — the inline form rejects an empty
// parent session at parse time, so `--parent-session="$UNSET"` expanding to
// `--parent-session=` cannot start an unguarded run.
test("empty inline parent session is rejected before dispatch", async () => {
  await setup();
  expect(() => parseRoleArgs(["dispatch", "--role", "worker", "--parent-session="])).toThrow(
    "Missing value for --parent-session.",
  );
});

// Usefulness: verifies acceptance (#210) — the role parser reads an inline
// value verbatim, including a leading `-`.
test("role --task=-x keeps a leading dash", async () => {
  await setup();
  expect(parseRoleArgs(["dispatch", "--role", "worker", "--task=-x"]).task).toBe("-x");
});

// Usefulness: verifies acceptance (#210) — a boolean flag rejects an inline value.
test("role --verbose=1 is rejected", async () => {
  await setup();
  expect(() => parseRoleArgs(["dispatch", "--verbose=1"])).toThrow(
    "--verbose does not take a value.",
  );
});

// Usefulness: verifies acceptance (#215) — every boolean flag rejects an inline
// value without a hand-maintained flag list.
test("role --resume-interrupted=1 is rejected", async () => {
  await setup();
  expect(() => parseRoleArgs(["dispatch", "--resume-interrupted=1"])).toThrow(
    "--resume-interrupted does not take a value.",
  );
});

// Usefulness: verifies acceptance (#215) — an empty inline value on a boolean
// flag is rejected as a value on a no-value flag, not as a missing value.
test("role --resume-interrupted= is rejected as not taking a value", async () => {
  await setup();
  expect(() => parseRoleArgs(["dispatch", "--resume-interrupted="])).toThrow(
    "--resume-interrupted does not take a value.",
  );
});

// Usefulness: verifies acceptance (#215) — an unknown inline argument keeps the
// `=value` segment in the error.
test("role unknown inline argument keeps its value in the error", async () => {
  await setup();
  expect(() => parseRoleArgs(["--nope=bar"])).toThrow("Unknown argument: --nope=bar");
});

// Usefulness: verifies the finish gates parse as an opt-in boolean and a
// positive PR number, and reject an inline value or a non-positive number
// (issue #218).
test("role finish gate flags parse", async () => {
  await setup();
  expect(parseRoleArgs(["finish"]).requireAccept).toBe(false);
  expect(parseRoleArgs(["finish"]).requireCi).toBe(null);

  const parsed = parseRoleArgs(["finish", "--require-accept", "--require-ci", "42"]);
  expect(parsed.requireAccept).toBe(true);
  expect(parsed.requireCi).toBe(42);

  expect(() => parseRoleArgs(["finish", "--require-accept=1"])).toThrow(
    "--require-accept does not take a value.",
  );
  expect(() => parseRoleArgs(["finish", "--require-ci", "0"])).toThrow(
    "--require-ci must be a positive integer.",
  );
});

// Usefulness: verifies the documented turn-history bound — a `--max-steps`
// above `Number.MAX_SAFE_INTEGER` is refused, so every accepted budget is a safe
// integer and `stepsUsed + 1` always advances (issue #312).
test("init with a max-steps above the safe integer range is rejected", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  expect(() => parseRoleArgs([...INIT_OVERRIDES, "--max-steps", "1000000000000000000000"])).toThrow(
    "--max-steps must be a positive integer.",
  );

  // The largest safe integer is still accepted, so the refusal is the range and
  // not a lower cap on the budget.
  const worker = recordingAdapter([]);
  const accepted = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "9007199254740991"]), repo),
    { agents: { fake1: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt },
  );
  expect(accepted.exitCode).toBe(0);
  expect((await readState(paths.stateFile)).maxSteps).toBe(9007199254740991);
});

// Usefulness: verifies the run PR declaration parses on init and takes a positive
// PR number, so an interactive PR run records the PR the gate must read (issue #302).
test("role --pr parses on init and records the declared PR", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  expect(() => parseRoleArgs(["dispatch", "--pr", "0"])).toThrow(
    "--pr must be a positive integer.",
  );

  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo),
    basicDeps(),
  );
  expect(result.exitCode).toBe(0);
  expect((await readState(paths.stateFile)).pr).toBe(42);
});

// Usefulness: verifies acceptance of #1092 — an init with --pr on a repository whose required-check
// sources all answer the Free-plan 403 is refused before a state file is written or a child spawns,
// and the refusal names the fix, so a parent does not learn of the dead end at finish.
test("init with --pr is refused when the required-check sources are unreadable", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };

  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo),
    { agents, stdin: stdinPrompt, gh: freePlanGh("1".repeat(40)) },
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--pr 42 is refused");
  expect(result.payload.error).toContain("repository rulesets");
  expect(result.payload.error).toContain("omit --pr");
  expect(result.payload.error).toContain("unresolvedCompare");
  expect(await readState(paths.stateFile)).toBeNull();
  expect(agents.fake1.recorded).toHaveLength(0);
  expect(agents.fake2.recorded).toHaveLength(0);
});

// Usefulness: verifies an init with --pr on a repository with a readable source is unchanged, so the
// refusal does not reach a run whose gate can read the required checks.
test("init with --pr on a readable repository records the PR", async () => {
  const repo = await newRunRepo();
  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo),
    basicDeps(),
  );
  expect(result.exitCode).toBe(0);
  expect((await readRepoState(repo)).pr).toBe(42);
});

// A non-retryable read failure: it warns and proceeds, and starts no retry.
const nonRetryableGh = async () => ({
  status: 1,
  stdout: "",
  stderr: "gh: API rate limit exceeded (HTTP 403)",
});

// Usefulness: verifies a read that fails for another reason, such as another status, warns and
// lets the init proceed, because the gate may still judge the checks when GitHub answers again.
test("init with --pr proceeds when the source read fails for another reason", async () => {
  const repo = await newRunRepo();
  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo),
    { ...basicDeps(), gh: nonRetryableGh() },
  );
  expect(result.exitCode).toBe(0);
  expect((await readRepoState(repo)).pr).toBe(42);
});

// Usefulness: verifies acceptance of #2272 — a transient failure of the init read retried inside
// its bound, then the Free-plan 403, refuses the init as a first-read 403 does. Not redundant: the
// existing refusal test makes no transient read first.
test("init with --pr retries a transient read and is refused when the rulesets then settle nothing", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });
  const agents = { fake1: recordingAdapter([]), fake2: recordingAdapter([]) };
  const reads = { repoViews: 0 };
  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo),
    {
      agents,
      stdin: stdinPrompt,
      gh: transientThen(TRANSIENT_504, freePlanGh("1".repeat(40)), reads),
    },
  );

  expect(reads.repoViews).toBe(2);
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--pr 42 is refused");
  expect(result.payload.error).toContain("repository rulesets");
  expect(result.payload.error).toContain("omit --pr");
  expect(await readState(paths.stateFile)).toBeNull();
  expect(agents.fake1.recorded).toHaveLength(0);
  expect(agents.fake2.recorded).toHaveLength(0);
});

// Usefulness: verifies acceptance of #2272 — a transient failure of the init read retried inside
// its bound, then readable sources, records the PR. Not redundant: the readable init test makes
// one read only, so the retry count is the new behavior.
test("init with --pr retries a transient read and records the PR when the sources are readable", async () => {
  const repo = await newRunRepo();
  const reads = { repoViews: 0 };
  const result = await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo),
    { ...basicDeps(), gh: transientThen(TRANSIENT_504, prGateGh("1".repeat(40)), reads) },
  );

  expect(reads.repoViews).toBe(2);
  expect(result.exitCode).toBe(0);
  expect((await readRepoState(repo)).pr).toBe(42);
});

// Usefulness: verifies review-only refuses a declared PR at init, because
// review-only rejects the gate a declared run requires, so the run would refuse
// every finish and never end (issue #302).
test("review-only refuses an init that declares a PR", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  const result = await executeRoleCommand(
    withRepo(
      dispatchArgv(
        [
          "--task",
          "Review only.",
          "--mode",
          "review-only",
          "--parent-session",
          "parent-sess-1",
          "--reviewer",
          "fake2",
          "--pr",
          "42",
        ],
        "reviewer",
      ),
      repo,
    ),
    basicDeps(),
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--pr");
  expect(await readState(paths.stateFile)).toBeNull();
});

// Usefulness: verifies the declared PR is an init field, so a later call cannot
// change it and swap the PR the gate must read (issue #302).
test("a later call cannot change the declared PR", async () => {
  const repo = await newRunRepo();
  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--pr", "42"]), repo),
    basicDeps(),
  );

  const changed = await executeRoleCommand(
    withRepo(["finish", "--cwd", "<repo>", "--pr", "43"], repo),
    {
      stdin: async () =>
        JSON.stringify({ changed: "a", verified: "b", deferred: "c", notDone: "d", open: "e" }),
    },
  );
  expect(changed.exitCode).toBe(1);
  expect(changed.payload.error).toContain("--pr cannot be changed after init");
});

// Usefulness: verifies acceptance (#149) — an init without --parent-session is
// refused before any state file is written, so no interactive run starts
// unguarded by default.
test("init without --parent-session is rejected before any state is written", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  const result = await executeRoleCommand(
    withRepo(dispatchArgv(["--task", "Task.", "--worker", "fake1", "--reviewer", "fake2"]), repo),
    { ...basicDeps() },
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--parent-session");
  expect(await readState(paths.stateFile)).toBeNull();
});

// Usefulness: verifies acceptance (#149) — a literal placeholder is refused
// before any state file is written, so it never registers a parent index that
// can never match.
test("init with a literal placeholder parent session is rejected", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  const result = await executeRoleCommand(
    withRepo(
      dispatchArgv([
        "--task",
        "Task.",
        "--parent-session",
        "${CLAUDE_SESSION_ID}",
        "--worker",
        "fake1",
        "--reviewer",
        "fake2",
      ]),
      repo,
    ),
    { ...basicDeps() },
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("Invalid session id");
  expect(await readState(paths.stateFile)).toBeNull();
});

// Usefulness: verifies a name inherited from Object.prototype cannot pass as a
// role flag (regression: a plain-object lookup treated `constructor` as a
// defined flag instead of rejecting it).
test("object prototype names are rejected as unknown arguments", async () => {
  await setup();
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    expect(() => parseRoleArgs([name, "x"])).toThrow(`Unknown argument: ${name}`);
  }
});

// Usefulness: verifies acceptance — a reviewer turn that mutates the work tree
// exits non-zero, keeps the charged step, records the error, and halts; a
// following dispatch is rejected; an init call archives the halted file and
// starts a new run.
test("reviewer mutation halts the run; init archives the halted file", async () => {
  const repo = await newRealRunRepo();
  const paths = statePaths({ cwd: repo });

  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
  });
  const before = await readRepoState(repo);

  const mutatingReviewer = recordingAdapter([]);
  mutatingReviewer.run = async (state) => {
    state.sessionId = "rev-sess";
    await writeFile(join(repo, "mutated.txt"), "mutated\n");
    return REPORT;
  };
  const reviewArgs = withRepo(dispatchArgv([], "reviewer"), repo);
  const result = await executeRoleCommand(reviewArgs, {
    agents: { fake1: recordingAdapter([]), fake2: mutatingReviewer },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(1);
  expect(result.payload.status).toBe("error");
  expect(result.payload.error).toContain("Mutation detected");
  const halted = await readRepoState(repo);
  expect(halted.lifecycle).toBe("halted");
  expect(halted.stepsUsed).toBe(before.stepsUsed + 1);

  const next = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
    ...basicDeps(),
  });
  expect(next.exitCode).toBe(1);
  expect(next.payload.error).toContain("halted");

  const restarted = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
  });
  expect(restarted.exitCode).toBe(0);
  const files = await readdir(paths.stateDir);
  const archivedNames = files.filter((name) => /^state\..+\.json$/.test(name));
  expect(archivedNames.length).toBe(1);
  const archived = JSON.parse(await readFile(join(paths.stateDir, archivedNames[0]), "utf8"));
  expect(archived.stepsUsed).toBe(before.stepsUsed + 1);
  expect(archived.lifecycle).toBe("halted");
  expect((await readRepoState(repo)).lifecycle).toBe("active");
});

// Usefulness: verifies acceptance — an init call over an active state file is
// rejected; after abort, the same init call succeeds and the old file is
// archived.
test("init over active rejected; abort then init archives and starts a new run", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
  });
  const rejected = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
  });
  expect(rejected.exitCode).toBe(1);
  expect(rejected.payload.error).toContain("Existing run is active");
  expect((await readRepoState(repo)).stepsUsed).toBe(1);

  const abortArgs = withRepo(["abort", "--cwd", "<repo>", "--reason", "done for now"], repo);
  expect((await executeRoleCommand(abortArgs)).exitCode).toBe(0);

  const restarted = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
  });
  expect(restarted.exitCode).toBe(0);
  const files = await readdir(paths.stateDir);
  expect(files.filter((name) => /^state\..+\.json$/.test(name)).length).toBe(1);
});

// Usefulness: verifies a review-only init that rejects --role worker writes no
// state file, so the corrected reviewer init succeeds without an abort (#123).
test("a rejected worker init leaves no run for the corrected init", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  const rejected = await executeRoleCommand(
    withRepo(
      dispatchArgv(
        [
          "--task",
          "Review only.",
          "--parent-session",
          "parent-sess-1",
          "--mode",
          "review-only",
          "--worker",
          "fake1",
          "--reviewer",
          "fake2",
        ],
        "worker",
      ),
      repo,
    ),
    {
      agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
      stdin: stdinPrompt,
    },
  );
  expect(rejected.exitCode).toBe(1);
  expect(rejected.payload.error).toContain("mode review-only rejects --role worker");
  expect(await readState(paths.stateFile)).toBeNull();

  const corrected = withRepo(
    dispatchArgv(
      [
        "--task",
        "Review only.",
        "--parent-session",
        "parent-sess-1",
        "--mode",
        "review-only",
        "--reviewer",
        "fake2",
      ],
      "reviewer",
    ),
    repo,
  );
  const result = await executeRoleCommand(corrected, {
    agents: { fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(0);
  expect((await readRepoState(repo)).lifecycle).toBe("active");
});

// Usefulness: verifies an init whose prompt read fails writes no state file, so
// the corrected init succeeds without an abort (#123).
test("an init with an empty prompt leaves no run for the corrected init", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  const rejected = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
    stdin: async () => "   ",
  });
  expect(rejected.exitCode).toBe(1);
  expect(rejected.payload.error).toContain("Prompt on stdin is empty");
  expect(await readState(paths.stateFile)).toBeNull();

  const corrected = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
  });
  expect(corrected.exitCode).toBe(0);
  expect((await readRepoState(repo)).lifecycle).toBe("active");
});

// Usefulness: verifies a rejected init over a terminal state archives nothing
// and leaves the terminal state in place (#123).
test("a rejected init over a terminal state archives nothing", async () => {
  const repo = await newRunRepo();
  const paths = statePaths({ cwd: repo });

  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), { ...basicDeps() });
  await executeRoleCommand(withRepo(["abort", "--cwd", "<repo>", "--reason", "done"], repo));
  expect((await readRepoState(repo)).lifecycle).toBe("aborted");

  const rejected = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
    stdin: async () => "   ",
  });
  expect(rejected.exitCode).toBe(1);
  expect(rejected.payload.error).toContain("Prompt on stdin is empty");

  const files = await readdir(paths.stateDir);
  expect(files.filter((name) => /^state\..+\.json$/.test(name)).length).toBe(0);
  expect((await readRepoState(repo)).lifecycle).toBe("aborted");
});

// Usefulness: verifies acceptance — a review-only init succeeds without
// --worker and stores a null worker role, because the mode never dispatches it.
test("review-only init succeeds without --worker and stores a null worker", async () => {
  const repo = await newRunRepo();

  const init = withRepo(
    dispatchArgv(
      [
        "--task",
        "Review only.",
        "--parent-session",
        "parent-sess-1",
        "--mode",
        "review-only",
        "--reviewer",
        "fake2",
      ],
      "reviewer",
    ),
    repo,
  );
  const result = await executeRoleCommand(init, {
    agents: { fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(0);
  const state = await readRepoState(repo);
  expect(state.mode).toBe("review-only");
  expect(state.roles.worker).toBeNull();
  expect(state.roles.reviewer.kind).toBe("fake2");
});

// Usefulness: verifies acceptance — a worker model or effort without --worker
// is rejected at init instead of being silently dropped, because review-only
// never dispatches the worker and the value would have no home.
test("review-only init rejects a worker model or effort without --worker", async () => {
  const repo = await newRunRepo();

  const init = withRepo(
    dispatchArgv(
      [
        "--task",
        "Review only.",
        "--parent-session",
        "parent-sess-1",
        "--mode",
        "review-only",
        "--reviewer",
        "fake2",
        "--worker-model",
        "gpt-x",
      ],
      "reviewer",
    ),
    repo,
  );
  const result = await executeRoleCommand(init, {
    agents: { fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--worker-model requires --worker");
});

// Usefulness: verifies acceptance — an OpenCode effort without a model is rejected at init through
// executeRoleCommand; parsing performs no OpenCode validation, so the check runs during init.
test("review-only init rejects an OpenCode effort without a model", async () => {
  const repo = await newRunRepo();

  const init = withRepo(
    dispatchArgv(
      [
        "--task",
        "Review only.",
        "--parent-session",
        "parent-sess-1",
        "--mode",
        "review-only",
        "--reviewer",
        "opencode",
        "--reviewer-effort",
        "high",
      ],
      "reviewer",
    ),
    repo,
  );
  const result = await executeRoleCommand(init, {
    agents: { opencode: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--reviewer-effort requires --reviewer-model");
});

// Usefulness: verifies the init `--timeout` persists in the state file and
// reaches the adapter on every dispatch (regression: the flag was silently
// dropped, so turns ran unbounded). `--timeout 0` stores null, the documented
// way to remove the bound.
test("init --timeout persists in state and reaches the adapter", async () => {
  const repo = await newRunRepo();

  const seen = [];
  const prompts = [];
  const timeoutWorker = {
    recorded: [],
    async run(state, prompt, options) {
      seen.push(options.timeout);
      prompts.push(prompt);
      state.sessionId = "sess-t";
      return WORKER_REPLY;
    },
  };
  const args = withRepo(dispatchArgv([...INIT_OVERRIDES, "--timeout", "7"]), repo);
  const result = await executeRoleCommand(args, {
    agents: { fake1: timeoutWorker, fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(0);
  expect(seen).toEqual([7]);
  expect(prompts[0]).toContain("This turn has a time limit of 7 seconds.");
  expect((await readRepoState(repo)).timeout).toBe(7);

  await executeRoleCommand(withRepo(["abort", "--cwd", "<repo>", "--reason", "probe"], repo));
  const disabled = withRepo(
    dispatchArgv([
      "--task",
      "Task.",
      "--parent-session",
      "parent-sess-1",
      "--worker",
      "fake1",
      "--reviewer",
      "fake2",
      "--timeout",
      "0",
    ]),
    repo,
  );
  const resultZero = await executeRoleCommand(disabled, {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(resultZero.exitCode).toBe(0);
  expect((await readRepoState(repo)).timeout).toBeNull();
});

const HELD_ID = "11111111-2222-4333-8444-555555555555";

// Ends a first run, then records a claude worker session on it, as a turn that a hard kill cut leaves.
async function endedRunWithClaudeWorker(repo, sessionId) {
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), { ...basicDeps() });
  const stateFile = statePaths({ cwd: repo }).stateFile;
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  state.lifecycle = "aborted";
  state.roles.worker = { ...state.roles.worker, kind: "claude", sessionId };
  await writeFile(stateFile, JSON.stringify(state));
}

function initWithTable(repo, table) {
  const init = {
    calls: 0,
    run: () =>
      executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
        ...basicDeps(),
        readProcessCommands: async () => {
          init.calls += 1;
          return table;
        },
      }),
  };
  return init;
}

// Usefulness: verifies a fresh init refuses while a live process holds a claude session of the earlier run in the same work tree (#673), which the --continue-from check cannot cover.
test("init refuses while a live process holds a session of the ended run in the work tree", async () => {
  const repo = await newRunRepo();
  await endedRunWithClaudeWorker(repo, HELD_ID);

  const init = initWithTable(repo, [
    { pid: 4242, command: `claude -p --resume ${HELD_ID} --output-format json` },
  ]);
  const result = await init.run();

  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toMatch(new RegExp(`worker.*${HELD_ID}.*process 4242`));
  const state = await readRepoState(repo);
  expect(state.lifecycle).toBe("aborted");
  const names = await readdir(statePaths({ cwd: repo }).stateDir);
  expect(names.filter((name) => /^state\..+\.json$/.test(name))).toEqual([]);
});

// Usefulness: verifies the check reads the archived state of earlier runs, not only the current file, so an orphan of a run that an earlier init archived is still found (#673).
test("init refuses for a session held from an archived earlier run", async () => {
  const repo = await newRunRepo();
  await endedRunWithClaudeWorker(repo, HELD_ID);
  const clean = initWithTable(repo, []);
  expect((await clean.run()).exitCode).toBe(0);
  await executeRoleCommand(
    withRepo(
      ["abort", "--cwd", "<repo>", "--parent-session", "parent-sess-1", "--reason", "x"],
      repo,
    ),
    { ...basicDeps() },
  );
  const archivedBefore = (await readdir(statePaths({ cwd: repo }).stateDir)).filter((name) =>
    /^state\..+\.json$/.test(name),
  );
  expect(archivedBefore.length).toBe(1);

  const held = initWithTable(repo, [{ pid: 77, command: `claude -p --session-id ${HELD_ID}` }]);
  const result = await held.run();

  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain(`process 77`);
});

// Usefulness: verifies a cancel of the init process-table read exits 130 with the SIGINT envelope and writes no new state (#725, ADR 0032 decision 1), which the refusal tests do not cover.
test("init exits 130 when the process-table read is canceled", async () => {
  const repo = await newRunRepo();
  await endedRunWithClaudeWorker(repo, HELD_ID);

  const result = await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), {
    ...basicDeps(),
    readProcessCommands: async () => {
      throw new ProcessReadError("was canceled", { isCanceled: true });
    },
  });

  expect(result.exitCode).toBe(130);
  expect(result.payload).toEqual({ status: "error", error: "Interrupted by SIGINT" });
  expect((await readRepoState(repo)).lifecycle).toBe("aborted");
});

// Usefulness: verifies an earlier session that no live process names does not block a fresh init, and that a work tree with no earlier claude session reads no process table.
test("init proceeds when no live process holds an earlier session", async () => {
  const repo = await newRunRepo();
  await endedRunWithClaudeWorker(repo, HELD_ID);
  const none = initWithTable(repo, [{ pid: 5, command: "node other.js" }]);
  expect((await none.run()).exitCode).toBe(0);

  const fresh = await createCleanRepoDir();
  repos.push(fresh);
  const unread = initWithTable(fresh, [{ pid: 4242, command: `claude --resume ${HELD_ID}` }]);
  expect((await unread.run()).exitCode).toBe(0);
  expect(unread.calls).toBe(0);
});

// Usefulness: verifies the init guard does not refuse for a process that only mentions an earlier session id in a log path (#673).
test("init proceeds when a process only names an earlier session id inside a path", async () => {
  const repo = await newRunRepo();
  await endedRunWithClaudeWorker(repo, HELD_ID);
  const init = initWithTable(repo, [{ pid: 9, command: `tail -f /logs/${HELD_ID}.log` }]);
  expect((await init.run()).exitCode).toBe(0);
});

// Usefulness: acceptance (#816) — a missing --parent-session is reported before the shared flag
// checks, the order of role init, so the shared composition does not reorder the path-only check.
test("init without --parent-session reports it before a blank --test-cmd", async () => {
  const repo = await newRunRepo();

  const result = await executeRoleCommand(
    withRepo(
      dispatchArgv([
        "--task",
        "Task.",
        "--worker",
        "fake1",
        "--reviewer",
        "fake2",
        "--test-cmd",
        " ",
      ]),
      repo,
    ),
    { ...basicDeps() },
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--parent-session");
});

// Usefulness: verifies that an empty parentSession on a parsed init command
// stays an unguarded run, as before the statePaths call-site cleanup (#189),
// while statePaths itself still rejects a null session id.
test("dispatch init with an empty parentSession succeeds without a session entry", async () => {
  const repo = await newRunRepo();

  const args = { ...withRepo(dispatchArgv(INIT_OVERRIDES), repo), parentSession: "" };
  const result = await executeRoleCommand(args, {
    agents: { fake1: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(0);
  expect(result.payload).toMatchObject({ role: "worker", status: "ok" });
});

// Usefulness: verifies later calls read configuration from the state file —
// an identical repeated flag passes through, a changed one is rejected with
// the change message.
test("later dispatch rejects changed init flags and accepts identical ones", async () => {
  const repo = await newRunRepo();

  await executeRoleCommand(
    withRepo(dispatchArgv([...INIT_OVERRIDES, "--max-steps", "5"]), repo),
    basicDeps(),
  );

  const identical = await executeRoleCommand(
    withRepo(dispatchArgv(["--max-steps", "5"]), repo),
    basicDeps(),
  );
  expect(identical.exitCode).toBe(0);

  const changed = await executeRoleCommand(
    withRepo(dispatchArgv(["--max-steps", "9"]), repo),
    basicDeps(),
  );
  expect(changed.exitCode).toBe(1);
  expect(changed.payload.error).toContain("--max-steps cannot be changed after init");

  const changedTimeout = await executeRoleCommand(
    withRepo(dispatchArgv(["--timeout", "5"]), repo),
    basicDeps(),
  );
  expect(changedTimeout.exitCode).toBe(1);
  expect(changedTimeout.payload.error).toContain("--timeout cannot be changed after init");
});

// Usefulness: verifies only the role kind is normalized in the change
// comparison — model and effort are opaque pass-through strings, so repeating
// an identical `--worker-model antigravity` passes and a changed one is
// rejected (regression: normalizeAgent mangled the model string).
test("identical model and effort flags pass comparison verbatim", async () => {
  const repo = await newRunRepo();

  await executeRoleCommand(
    withRepo(
      dispatchArgv([
        ...INIT_OVERRIDES,
        "--worker-model",
        "antigravity",
        "--worker-effort",
        "high",
        "--reviewer-model",
        "gemini-2.5-pro",
      ]),
      repo,
    ),
    basicDeps(),
  );
  const state = await readRepoState(repo);
  expect(state.roles.worker.model).toBe("antigravity");

  const identical = await executeRoleCommand(
    withRepo(dispatchArgv(["--worker-model", "antigravity", "--worker-effort", "high"]), repo),
    basicDeps(),
  );
  expect(identical.exitCode).toBe(0);

  const changed = await executeRoleCommand(
    withRepo(dispatchArgv(["--worker-model", "antigravity", "--worker-effort", "low"]), repo),
    basicDeps(),
  );
  expect(changed.exitCode).toBe(1);
  expect(changed.payload.error).toContain("--worker-effort cannot be changed after init");
});

// Usefulness: verifies the `antigravity` kind alias passes the change
// comparison through normalization while model strings stay verbatim.
test("antigravity kind alias passes comparison, model strings do not normalize", async () => {
  const repo = await newRunRepo();

  await executeRoleCommand(
    withRepo(
      dispatchArgv([...INIT_OVERRIDES, "--worker", "antigravity", "--worker-model", "antigravity"]),
      repo,
    ),
    { agents: { agy: recordingAdapter([]), fake2: recordingAdapter([]) }, stdin: stdinPrompt },
  );
  const state = await readRepoState(repo);
  expect(state.roles.worker.kind).toBe("agy");
  expect(state.roles.worker.model).toBe("antigravity");

  const identical = await executeRoleCommand(
    withRepo(dispatchArgv(["--worker", "antigravity", "--worker-model", "antigravity"]), repo),
    { agents: { agy: recordingAdapter([]), fake2: recordingAdapter([]) }, stdin: stdinPrompt },
  );
  expect(identical.exitCode).toBe(0);

  const changedModel = await executeRoleCommand(
    withRepo(dispatchArgv(["--worker", "antigravity", "--worker-model", "gemini"]), repo),
    { agents: { agy: recordingAdapter([]), fake2: recordingAdapter([]) }, stdin: stdinPrompt },
  );
  expect(changedModel.exitCode).toBe(1);
  expect(changedModel.payload.error).toContain("--worker-model cannot be changed after init");
});

// Usefulness: acceptance (ADR 0391) — a cut mutation message keeps full paths in the role state.
test("a mutation over 20 paths keeps full paths in the role state", async () => {
  const repo = await newRealRunRepo();
  const secret = "S".repeat(40);
  process.env.AGENT_LOOP_TEST_SECRET_VALUE = secret;
  try {
    await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), { ...basicDeps() });
    const mutatingReviewer = recordingAdapter([]);
    mutatingReviewer.run = async (state, _prompt, options) => {
      state.sessionId = "rev-sess";
      for (let index = 0; index < 20; index += 1) {
        await writeFile(join(options.cwd, `m${String(index).padStart(2, "0")}.txt`), "x\n");
      }
      await writeFile(join(options.cwd, `m20-${secret}.txt`), "x\n");
      return REPORT;
    };
    const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
      agents: { fake1: recordingAdapter([]), fake2: mutatingReviewer },
      stdin: stdinPrompt,
    });
    expect(result.exitCode).toBe(1);
    expect(result.payload.error).toContain("21 paths total");
    expect(result.payload.error).not.toContain("m20-");
    expect(result.payload).not.toHaveProperty("errorPaths");
    const state = await readRepoState(repo);
    expect(state.lastResult.error).toContain("21 paths total");
    expect(state.lastResult.errorPaths).toHaveLength(21);
    expect(state.lastResult.errorPaths.at(-1)).toBe(
      "m20-[redacted:AGENT_LOOP_TEST_SECRET_VALUE].txt",
    );
    expect(JSON.stringify(state)).not.toContain(secret);
  } finally {
    delete process.env.AGENT_LOOP_TEST_SECRET_VALUE;
  }
});

// Usefulness: acceptance (ADR 0391) — a short mutation list keeps the role state record unchanged.
test("a short mutation list adds no errorPaths to the role state", async () => {
  const repo = await newRealRunRepo();
  await executeRoleCommand(withRepo(dispatchArgv(INIT_OVERRIDES), repo), { ...basicDeps() });
  const mutatingReviewer = recordingAdapter([]);
  mutatingReviewer.run = async (state, _prompt, options) => {
    state.sessionId = "rev-sess";
    await writeFile(join(options.cwd, "short.txt"), "x\n");
    return REPORT;
  };
  const result = await executeRoleCommand(withRepo(dispatchArgv([], "reviewer"), repo), {
    agents: { fake1: recordingAdapter([]), fake2: mutatingReviewer },
    stdin: stdinPrompt,
  });
  expect(result.exitCode).toBe(1);
  const state = await readRepoState(repo);
  expect(state.lastResult.errorPaths).toBeUndefined();
  expect(state.lastResult.error).toContain("short.txt");
});
