import { mkdtemp } from "node:fs/promises";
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

// Usefulness: verifies role init stores the value with its source, and each dispatch, first and
// resumed, passes it to the role adapter, for the default, a named value, and off.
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

// Usefulness: verifies a state file that main wrote, with no field, runs with the default that no
// flag named, and a damaged field is refused before any turn.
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

// Usefulness: verifies role init warns once for a role on copilot or agy, and a later dispatch does
// not repeat the warning.
test("role init warns once for a role that takes no limit", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const { worker } = setup();
  const reviewer = recordingAdapter([]);
  const deps = { agents: { claude: worker, agy: reviewer }, stdin: stdinPrompt };
  const lines = [];
  const spy = vi.spyOn(console, "error").mockImplementation((line) => {
    lines.push(String(line));
  });
  try {
    await executeRoleCommand(
      call(
        repo,
        INIT.map((value) => (value === "codex" ? "agy" : value)),
      ),
      deps,
    );
    await executeRoleCommand(call(repo, [], "reviewer"), deps);
  } finally {
    spy.mockRestore();
  }

  const warned = lines.filter((line) => line.includes("context limit"));
  expect(warned).toHaveLength(1);
  expect(warned[0]).toContain("reviewer (agy)");
});
