import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import { mkdtemp } from "node:fs/promises";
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

import { readState, statePaths, writeState } from "../../src/lib/runstate.mjs";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { isolateCliRefusal } from "../../src/lib/isolate-roles.mjs";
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
  "claude",
  "--report-format",
  "json",
];

function call(repo, flags = [], role = "worker") {
  return withRepo(dispatchArgv(flags, role), repo);
}

function setModelCall(repo, flags) {
  return withRepo(
    ["set-model", "--parent-session", "parent-sess-1", "--cwd", "<repo>", ...flags],
    repo,
  );
}

function abortCall(repo, flags = []) {
  return executeRoleCommand(
    withRepo(["abort", "--cwd", "<repo>", "--reason", "damaged state", ...flags], repo),
  );
}

const noRouteFailure = () =>
  Object.assign(new Error("no route to the model"), { transient: "no-route" });
const providerSafetyRefusal = () =>
  Object.assign(new Error("provider safety refusal"), { refusal: "provider-safety" });

let scratchDirs = [];
let savedHomes = null;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "role-isolate-home-"));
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

function shimClaude() {
  return {
    recorded: [],
    async run(state, _prompt, options) {
      this.recorded.push({ role: options.role, options });
      state.sessionId ??= `sess-${options.role}`;
      return options.role === "reviewer" ? REPORT : REPORT;
    },
  };
}

// Usefulness: verifies role init stores the normalized list and passes isolation to worker and reviewer turns.
test("a role run stores normalized --isolate-roles and passes isolation to named turns", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimClaude();
  const deps = { agents: { claude: worker }, stdin: stdinPrompt };

  const init = await executeRoleCommand(
    call(repo, [...INIT_FLAGS, "--isolate-roles", "reviewer, worker, worker"]),
    deps,
  );
  expect(init.exitCode).toBe(0);
  expect((await readRepoState(repo)).isolateRoles).toEqual(["worker", "reviewer"]);
  expect(worker.recorded[0].options.isolate).toBe(true);

  const resumed = await executeRoleCommand(call(repo), deps);
  expect(resumed.exitCode).toBe(0);
  expect(worker.recorded[1].options.isolate).toBe(true);

  const review = await executeRoleCommand(call(repo, [], "reviewer"), deps);
  expect(review.exitCode).toBe(0);
  expect(worker.recorded[2].role).toBe("reviewer");
  expect(worker.recorded[2].options.isolate).toBe(true);
});

// Usefulness: verifies a run without the flag stores no field and passes no isolation option.
test("a role run without --isolate-roles stores no field and passes no isolate option", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimClaude();
  const deps = { agents: { claude: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
  const noFlagFlags = [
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
  const init = await executeRoleCommand(call(repo, noFlagFlags), deps);
  expect(init.exitCode).toBe(0);
  expect(worker.recorded[0].options.isolate).toBeFalsy();
  expect((await readRepoState(repo)).isolateRoles).toBeUndefined();
  const later = await executeRoleCommand(call(repo), deps);
  expect(later.exitCode).toBe(0);
  expect(worker.recorded[1].options.isolate).toBeFalsy();
  expect((await readRepoState(repo)).isolateRoles).toBeUndefined();
});

// Usefulness: verifies role dispatch refuses orchestrator in --isolate-roles and names accepted roles.
test("role init refuses orchestrator in --isolate-roles", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const deps = { agents: { claude: shimClaude() }, stdin: stdinPrompt };
  const result = await executeRoleCommand(
    call(repo, [...INIT_FLAGS, "--isolate-roles", "orchestrator"]),
    deps,
  );
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("orchestrator");
  expect(result.payload.error).toContain("worker, reviewer");
  expect(await readState(statePaths({ cwd: repo }).stateFile)).toBeNull();
});

// Usefulness: verifies a named role with an unverified CLI is refused with the role and CLI in the message.
test("role init refuses --isolate-roles for a named role with another CLI", async () => {
  for (const [role, cli] of [
    ["worker", "codex"],
    ["reviewer", "agy"],
    ["worker", "muse"],
  ]) {
    const repo = await newCleanRunRepo(gitDouble);
    const deps = {
      agents: {
        claude: shimClaude(),
        codex: recordingAdapter([]),
        agy: recordingAdapter([]),
        muse: recordingAdapter([]),
      },
      stdin: stdinPrompt,
    };
    const flags = [...INIT_FLAGS];
    flags[flags.indexOf(`--${role}`) + 1] = cli;
    const result = await executeRoleCommand(call(repo, [...flags, "--isolate-roles", role]), deps);
    expect(result.exitCode).toBe(1);
    expect(result.payload.error).toContain(role);
    expect(result.payload.error).toContain(cli);
    expect(result.payload.error).toContain(isolateCliRefusal(role, cli).split(":")[0]);
    expect(await readState(statePaths({ cwd: repo }).stateFile)).toBeNull();
  }
});

// Usefulness: verifies a named role without a CLI is refused, as the worker browser policy does.
test("role init refuses --isolate-roles for a named role with no CLI", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const deps = { agents: { claude: shimClaude() }, stdin: stdinPrompt };
  const reviewOnly = [
    "--task",
    "Audit the repository and report findings.",
    "--mode",
    "review-only",
    "--parent-session",
    "parent-sess-1",
    "--reviewer",
    "claude",
    "--report-format",
    "json",
    "--isolate-roles",
    "worker",
  ];
  const result = await executeRoleCommand(call(repo, reviewOnly), deps);
  expect(result.exitCode).toBe(1);
  expect(result.payload.error).toContain("--isolate-roles requires --worker");
  expect(await readState(statePaths({ cwd: repo }).stateFile)).toBeNull();
});

// Usefulness: verifies later calls keep the stored list and refuse any different list, including on a run with none.
test("a later role call keeps the stored isolation list and refuses another", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimClaude();
  const deps = { agents: { claude: worker }, stdin: stdinPrompt };
  const init = await executeRoleCommand(
    call(repo, [...INIT_FLAGS, "--isolate-roles", "worker,reviewer"]),
    deps,
  );
  expect(init.exitCode).toBe(0);

  const same = await executeRoleCommand(call(repo, ["--isolate-roles", "reviewer,worker"]), deps);
  expect(same.exitCode).toBe(0);

  const changed = await executeRoleCommand(call(repo, ["--isolate-roles", "worker"]), deps);
  expect(changed.exitCode).toBe(1);
  expect(changed.payload.error).toContain("--isolate-roles cannot be changed after init");
  expect((await readRepoState(repo)).isolateRoles).toEqual(["worker", "reviewer"]);

  const openRepo = await newCleanRunRepo(gitDouble);
  const openWorker = shimClaude();
  const openDeps = { agents: { claude: openWorker }, stdin: stdinPrompt };
  const openInit = await executeRoleCommand(call(openRepo, INIT_FLAGS), openDeps);
  expect(openInit.exitCode).toBe(0);
  const openChanged = await executeRoleCommand(
    call(openRepo, ["--isolate-roles", "worker"]),
    openDeps,
  );
  expect(openChanged.exitCode).toBe(1);
  expect(openChanged.payload.error).toContain("--isolate-roles cannot be changed after init");
});

const BAD_STORED_ISOLATE = [
  "worker",
  null,
  [],
  ["bogus"],
  ["worker", "worker"],
  ["reviewer", "worker"],
  [1],
  ["orchestrator"],
  ["orchestrator", "worker"],
];

// Usefulness: verifies each malformed stored isolate list is refused before any child turn.
test("a malformed stored isolateRoles field is refused on a later role call", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimClaude();
  const deps = { agents: { claude: worker }, stdin: stdinPrompt };
  const init = await executeRoleCommand(call(repo, INIT_FLAGS), deps);
  expect(init.exitCode).toBe(0);
  const original = await readRepoState(repo);
  const before = worker.recorded.length;
  for (const bad of BAD_STORED_ISOLATE) {
    const state = structuredClone(original);
    state.isolateRoles = bad;
    await writeState(statePaths({ cwd: repo }).stateFile, state);
    const result = await executeRoleCommand(call(repo), deps);
    expect(result.exitCode).toBe(1);
    expect(result.payload.error).toContain("isolateRoles");
    expect(worker.recorded.length).toBe(before);
  }
});

// Usefulness: verifies abort ends a run with each damaged isolateRoles value, while other calls refuse it.
test("abort over a damaged isolateRoles field ends the run and other calls still refuse it", async () => {
  const cases = [
    ...BAD_STORED_ISOLATE.map((value) => [value, []]),
    ["worker", ["--isolate-roles", "worker"]],
  ];
  for (const [bad, flags] of cases) {
    const repo = await newCleanRunRepo(gitDouble);
    const worker = shimClaude();
    const deps = { agents: { claude: worker }, stdin: stdinPrompt };
    const init = await executeRoleCommand(
      call(repo, [...INIT_FLAGS, "--isolate-roles", "worker"]),
      deps,
    );
    expect(init.exitCode).toBe(0);
    const before = worker.recorded.length;
    const state = await readRepoState(repo);
    state.isolateRoles = bad;
    await writeState(statePaths({ cwd: repo }).stateFile, state);
    const dispatch = await executeRoleCommand(call(repo), deps);
    expect(dispatch.exitCode).toBe(1);
    expect(dispatch.payload.error).toContain("isolateRoles");
    expect(worker.recorded.length).toBe(before);
    const result = await abortCall(repo, flags);
    expect(result.exitCode).toBe(0);
    expect(result.payload).toEqual({ status: "ok", lifecycle: "aborted" });
    expect((await readRepoState(repo)).lifecycle).toBe("aborted");
    expect(worker.recorded.length).toBe(before);
  }
});

// Usefulness: verifies abort over a valid isolateRoles field still refuses a different list.
test("abort over a valid isolateRoles field refuses a different list", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const worker = shimClaude();
  const deps = { agents: { claude: worker }, stdin: stdinPrompt };
  const init = await executeRoleCommand(
    call(repo, [...INIT_FLAGS, "--isolate-roles", "worker,reviewer"]),
    deps,
  );
  expect(init.exitCode).toBe(0);
  const refused = await abortCall(repo, ["--isolate-roles", "worker"]);
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("--isolate-roles cannot be changed after init");
  expect((await abortCall(repo, ["--isolate-roles", "reviewer,worker"])).exitCode).toBe(0);
});

// Usefulness: verifies set-model refuses a worker CLI switch when worker is named in --isolate-roles.
test("set-model refuses a named worker CLI switch to another CLI", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  let calls = 0;
  const worker = {
    async run(state) {
      calls += 1;
      state.sessionId ??= "worker-old";
      if (calls === 1) return REPORT;
      throw noRouteFailure();
    },
  };
  const codex = recordingAdapter([]);
  const agents = { claude: worker, fake2: recordingAdapter([]), codex, muse: recordingAdapter([]) };
  const init = await executeRoleCommand(call(repo, [...INIT_FLAGS, "--isolate-roles", "worker"]), {
    agents,
    stdin: stdinPrompt,
  });
  expect(init.exitCode).toBe(0);
  const failed = await executeRoleCommand(call(repo), { agents, stdin: stdinPrompt });
  expect(failed.payload.transient).toBe("no-route");
  const before = await readRepoState(repo);
  const refused = await executeRoleCommand(
    setModelCall(repo, ["--worker", "codex", "--worker-model", "gpt-6.1-sol"]),
    { agents },
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("--isolate-roles");
  expect(refused.payload.error).toContain("worker");
  expect(refused.payload.error).toContain("codex");
  expect(await readRepoState(repo)).toEqual(before);
  // Usefulness: verifies set-model refuses a named worker switch to muse, whose isolation form is unverified.
  const refusedMuse = await executeRoleCommand(
    setModelCall(repo, ["--worker", "muse", "--worker-model", "muse-ember-1.1"]),
    { agents },
  );
  expect(refusedMuse.exitCode).toBe(1);
  expect(refusedMuse.payload.error).toContain("--isolate-roles");
  expect(refusedMuse.payload.error).toContain("worker");
  expect(refusedMuse.payload.error).toContain("muse");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a worker CLI switch stays allowed when worker is not named in --isolate-roles.
test("set-model allows a worker CLI switch when worker is not named", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  let calls = 0;
  const worker = {
    async run(state) {
      calls += 1;
      state.sessionId ??= "worker-old";
      if (calls === 1) return REPORT;
      throw noRouteFailure();
    },
  };
  const codex = recordingAdapter([]);
  const agents = { claude: worker, fake2: recordingAdapter([]), codex };
  const init = await executeRoleCommand(
    call(repo, [...INIT_FLAGS, "--isolate-roles", "reviewer"]),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(0);
  await executeRoleCommand(call(repo), { agents, stdin: stdinPrompt });
  const changed = await executeRoleCommand(
    setModelCall(repo, ["--worker", "codex", "--worker-model", "gpt-6.1-sol"]),
    { agents },
  );
  expect(changed.exitCode).toBe(0);
  expect((await readRepoState(repo)).roles.worker.kind).toBe("codex");
});

// Usefulness: verifies set-model refuses a reviewer CLI switch when reviewer is named in --isolate-roles.
test("set-model refuses a named reviewer CLI switch to another CLI", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const claude = {
    async run(state, _prompt, options) {
      if (options.role === "worker") {
        state.sessionId ??= "worker-old";
        return REPORT;
      }
      state.sessionId ??= "reviewer-old";
      throw providerSafetyRefusal();
    },
  };
  const agents = { claude, fake2: recordingAdapter([]), agy: recordingAdapter([]) };
  const init = await executeRoleCommand(
    call(repo, [...INIT_FLAGS, "--isolate-roles", "reviewer"]),
    { agents, stdin: stdinPrompt },
  );
  expect(init.exitCode).toBe(0);
  const failed = await executeRoleCommand(call(repo, [], "reviewer"), {
    agents,
    stdin: stdinPrompt,
  });
  expect(failed.payload.refusal).toBe("provider-safety");
  const before = await readRepoState(repo);
  const refused = await executeRoleCommand(
    setModelCall(repo, ["--reviewer", "agy", "--reviewer-model", "gemini-x"]),
    { agents },
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.payload.error).toContain("--isolate-roles");
  expect(refused.payload.error).toContain("reviewer");
  expect(refused.payload.error).toContain("agy");
  expect(await readRepoState(repo)).toEqual(before);
});

// Usefulness: verifies a reviewer CLI switch stays allowed when reviewer is not named in --isolate-roles.
test("set-model allows a reviewer CLI switch when reviewer is not named", async () => {
  const repo = await newCleanRunRepo(gitDouble);
  const claude = {
    async run(state, _prompt, options) {
      if (options.role === "worker") {
        state.sessionId ??= "worker-old";
        return REPORT;
      }
      state.sessionId ??= "reviewer-old";
      throw providerSafetyRefusal();
    },
  };
  const agents = { claude, fake2: recordingAdapter([]), agy: recordingAdapter([]) };
  const init = await executeRoleCommand(call(repo, [...INIT_FLAGS, "--isolate-roles", "worker"]), {
    agents,
    stdin: stdinPrompt,
  });
  expect(init.exitCode).toBe(0);
  await executeRoleCommand(call(repo, [], "reviewer"), { agents, stdin: stdinPrompt });
  const changed = await executeRoleCommand(
    setModelCall(repo, ["--reviewer", "agy", "--reviewer-model", "gemini-x"]),
    { agents },
  );
  expect(changed.exitCode).toBe(0);
  expect((await readRepoState(repo)).roles.reviewer.kind).toBe("agy");
});
