import { mkdtemp, readFile, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";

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

import { statePaths, writeState } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { createBarrierTest } from "../barrier-helpers.mjs";
import { isolateCliHomes, restoreCliHomes } from "../env-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import {
  cleanup,
  dispatchArgv,
  newCleanRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";

const test = createBarrierTest();
const FLAG = "--context-limit-tokens";
const INIT = [
  "--task",
  "Fix the flaky test.",
  "--mode",
  "work-first",
  "--parent-session",
  "parent-sess-1",
  "--worker",
  "claude",
  "--reviewer",
  "codex",
  "--report-format",
  "json",
];

let homeDir;
let savedHomes = null;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "role-context-limit-home-"));
  ({ saved: savedHomes } = await isolateCliHomes(homeDir));
});

afterEach(async () => {
  gitDouble.answer = null;
  restoreCliHomes(savedHomes);
  await removePath(homeDir);
  await cleanup();
});

function setup() {
  const worker = recordingAdapter([]);
  const reviewer = recordingAdapter([]);
  return {
    worker,
    reviewer,
    deps: { agents: { claude: worker, codex: reviewer }, stdin: stdinPrompt },
  };
}

const call = (repo, flags = [], role = "worker") => withRepo(dispatchArgv(flags, role), repo);
const limitsOf = (adapter) => adapter.recorded.map((turn) => turn.options.contextLimit);

/** An init, a second worker turn, and two reviewer turns, so each role has a resumed turn. */
async function fourTurns(repo, flags, deps) {
  for (const [role, extra] of [
    ["worker", [...INIT, ...flags]],
    ["worker", []],
    ["reviewer", []],
    ["reviewer", []],
  ]) {
    const result = await executeRoleCommand(call(repo, extra, role), deps);
    expect(result.exitCode).toBe(0);
  }
}

// Usefulness: verifies role init stores the value with its source, and each dispatch passes it to
// the adapter. The values are the default, a named value, and off.
test("a role run stores the limit and passes it on every turn", async () => {
  for (const [flags, stored, passed] of [
    [[], { tokens: 200_000, named: false }, { tokens: 200_000, named: false }],
    [[FLAG, "150000"], { tokens: 150_000, named: true }, { tokens: 150_000, named: true }],
    [[FLAG, "off"], { tokens: "off", named: true }, undefined],
  ]) {
    const repo = await newCleanRunRepo(gitDouble);
    const { worker, reviewer, deps } = setup();
    await fourTurns(repo, flags, deps);

    expect((await readRepoState(repo)).contextLimit).toEqual(stored);
    expect(limitsOf(worker)).toEqual([passed, passed]);
    expect(limitsOf(reviewer)).toEqual([passed, passed]);
  }
});

// Usefulness: verifies a state file of main, with no field, runs with the unnamed default. A
// damaged field is refused before any turn.
test("a state without the field uses the default, and a damaged field is refused", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const { worker, deps } = setup();
  await executeRoleCommand(call(repo, INIT), deps);
  const { stateFile } = statePaths({ cwd: repo });
  const state = await readRepoState(repo);
  delete state.contextLimit;
  await writeState(stateFile, state);

  expect((await executeRoleCommand(call(repo), deps)).exitCode).toBe(0);
  expect(limitsOf(worker).at(-1)).toEqual({ tokens: 200_000, named: false });

  await writeState(stateFile, { ...state, contextLimit: { tokens: 5, named: true } });
  const refused = await executeRoleCommand(call(repo), deps);
  expect(refused.payload.error).toContain("contextLimit");
  expect(worker.recorded).toHaveLength(2);
});

// Usefulness: verifies a bad value is refused before the state directory and any child, and a later
// call cannot change the stored value.
test("role init refuses a bad value, and a later call cannot change it", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const { worker, deps } = setup();
  expect(() => call(repo, [...INIT, FLAG, "99999"])).toThrow(FLAG);

  await executeRoleCommand(call(repo, [...INIT, FLAG, "150000"]), deps);
  expect((await executeRoleCommand(call(repo, [FLAG, "150000"]), deps)).exitCode).toBe(0);
  const changed = await executeRoleCommand(call(repo, [FLAG, "160000"]), deps);
  expect(changed.payload.error).toContain(FLAG);
  expect(worker.recorded).toHaveLength(2);
});

/** The context limit warnings that one command prints. */
async function warningsOf(command) {
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => {
    lines.push(String(line));
  });
  try {
    const result = await command();
    expect(result.payload.error ?? result.exitCode).toBe(0);
  } finally {
    spy.mockRestore();
  }
  return lines.filter((line) => line.includes("context limit"));
}

/** A run whose CLIs include two that take no limit, with one dispatch and one switch helper. */
async function warningRun() {
  const repo = await newCleanRunRepo(gitDouble);
  const adapter = recordingAdapter([]);
  const agents = { claude: adapter, codex: adapter, agy: adapter, copilot: adapter };
  const deps = { agents, stdin: stdinPrompt };
  return {
    repo,
    dispatched: (flags, role) =>
      warningsOf(() => executeRoleCommand(call(repo, flags, role), deps)),
    switched: () =>
      warningsOf(() =>
        executeRoleCommand(
          withRepo(
            [
              "set-model",
              "--cwd",
              "<repo>",
              "--parent-session",
              "parent-sess-1",
              "--worker",
              "copilot",
              "--worker-model",
              "gpt-5",
              "--user-approved",
            ],
            repo,
          ),
          { agents },
        ),
      ),
  };
}

const AGY_INIT = INIT.map((value) => (value === "codex" ? "agy" : value));

// Usefulness: verifies a run that warned at init does not warn again on a later turn. A role that
// moves to a CLI with no limit setting does not warn either.
test("a role run that warned at init does not warn on a switch", async () => {
  const run = await warningRun();

  expect(await run.dispatched(AGY_INIT)).toEqual([expect.stringContaining("reviewer (agy)")]);
  expect(await run.switched()).toEqual([]);
  expect(await run.dispatched([])).toEqual([]);
});

// Usefulness: verifies a run that starts on covered CLIs warns once, at the switch.
test("a role run warns at the first switch to an uncovered CLI", async () => {
  const run = await warningRun();

  expect(await run.dispatched(INIT)).toEqual([]);
  expect(await run.switched()).toEqual([expect.stringContaining("worker (copilot)")]);
  expect(await run.dispatched([])).toEqual([]);
});

// Usefulness: verifies a state that main wrote warns on its next turn and not on the turn after it.
test("a role run from an earlier version warns on its next turn only", async () => {
  const run = await warningRun();
  await run.dispatched(AGY_INIT);
  const state = await readRepoState(run.repo);
  delete state.contextLimit;
  delete state.contextLimitWarned;
  await writeState(statePaths({ cwd: run.repo }).stateFile, state);

  expect(await run.dispatched([])).toEqual([expect.stringContaining("reviewer (agy)")]);
  expect(await run.dispatched([])).toEqual([]);
});

// Usefulness: verifies an off run warns at no init, turn, or switch.
test("an off role run never warns", async () => {
  const run = await warningRun();

  expect(await run.dispatched([...AGY_INIT, FLAG, "off"])).toEqual([]);
  expect(await run.switched()).toEqual([]);
  expect(await run.dispatched([])).toEqual([]);
});

const COPILOT_INIT = [
  ...INIT.map((value) => (value === "claude" ? "copilot" : value)),
  "--worker-model",
  "gpt-5",
];
const PARENT = ["--cwd", "<repo>", "--parent-session", "parent-sess-1"];
const changeModel = (model) => ["set-model", ...PARENT, "--worker-model", model, "--user-approved"];

/** A run with an uncovered worker whose state main wrote, and a runner for one `role` call. */
async function legacyRun() {
  const repo = await newCleanRunRepo(gitDouble);
  const adapter = recordingAdapter([]);
  const agents = { copilot: adapter, codex: adapter };
  const run = (argv) => executeRoleCommand(withRepo(argv, repo), { agents, stdin: stdinPrompt });
  await executeRoleCommand(call(repo, COPILOT_INIT), { agents, stdin: stdinPrompt });
  const { stateFile } = statePaths({ cwd: repo });
  const state = await readRepoState(repo);
  delete state.contextLimit;
  delete state.contextLimitWarned;
  await writeState(stateFile, state);
  return { repo, run, state, stateFile };
}

// Usefulness: verifies each call that changes an open run of an earlier version warns once and
// records it. A model change on the same CLI is one.
test("a role call that reaches an uncovered role warns once and records it", async () => {
  for (const argv of [changeModel("gpt-5.5"), ["extend", ...PARENT, "--max-steps", "90"]]) {
    const { repo, run } = await legacyRun();

    expect(await warningsOf(() => run(argv))).toEqual([
      expect.stringContaining("worker (copilot)"),
    ]);
    expect((await readRepoState(repo)).contextLimitWarned).toBe(true);
    expect(await warningsOf(() => run(changeModel("gpt-5.6")))).toEqual([]);
  }
});

// Usefulness: verifies an unchanged model change writes only to record the first warning.
test("an unchanged set-model writes only the first warning", async () => {
  const { run, state, stateFile } = await legacyRun();

  expect(await warningsOf(() => run(changeModel("gpt-5")))).toHaveLength(1);
  const recorded = await readFile(stateFile, "utf8");
  expect(JSON.parse(recorded)).toEqual({ ...state, contextLimitWarned: true });

  await utimes(stateFile, 0, 0);
  expect(await warningsOf(() => run(changeModel("gpt-5")))).toEqual([]);
  expect((await stat(stateFile)).mtimeMs).toBe(0);
});

// Usefulness: verifies the call that marks an uncertain turn interrupted also warns and records it.
test("the interrupted mark of an uncovered role warns once", async () => {
  const { repo, run, state, stateFile } = await legacyRun();
  await writeState(stateFile, { ...state, lifecycle: "dispatched" });
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => lines.push(String(line)));

  const refused = await run(dispatchArgv([], "worker"));
  spy.mockRestore();

  expect(refused.payload.error).toContain("interrupted");
  expect(lines.filter((line) => line.includes("context limit"))).toHaveLength(1);
  expect((await readRepoState(repo)).contextLimitWarned).toBe(true);
});
