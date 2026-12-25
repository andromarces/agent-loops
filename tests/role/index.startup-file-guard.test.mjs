import { afterEach, expect, vi } from "vite-plus/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

const savedEnv = {};
const scratchDirs = [];

function isolateUserEnv(dir) {
  for (const key of [
    "HOME",
    "USERPROFILE",
    "COPILOT_HOME",
    "CLAUDE_CONFIG_DIR",
    "XDG_CONFIG_HOME",
  ]) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  }
  process.env.HOME = join(dir, "home");
  process.env.USERPROFILE = join(dir, "home");
  process.env.COPILOT_HOME = join(dir, "copilot-home");
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude-home");
  process.env.XDG_CONFIG_HOME = join(dir, "xdg-config");
}

afterEach(async () => {
  gitDouble.answer = null;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  for (const dir of scratchDirs.splice(0)) await removePath(dir);
  await cleanup();
});

async function setupIsolatedRepo() {
  const dir = await mkdtemp(join(tmpdir(), "role-sfg-"));
  scratchDirs.push(dir);
  isolateUserEnv(dir);
  await mkdir(process.env.COPILOT_HOME, { recursive: true });
  const repo = await newCleanRunRepo(gitDouble);
  return repo;
}

const INIT_COPILOT = [
  "--task",
  "Audit the repository.",
  "--mode",
  "work-first",
  "--parent-session",
  "parent-sess-1",
  "--worker",
  "copilot",
  "--reviewer",
  "fake2",
  "--report-format",
  "json",
];

function call(repo, flags = [], role = "worker") {
  return withRepo(dispatchArgv(flags, role), repo);
}

// Usefulness: verifies a hook written during turn 1 refuses turn 2 (any role) with no step charged and no child spawned, and clears once restored.
test("role dispatch refuses later turns after a --worker-no-shell worker writes a hook file", async () => {
  const repo = await setupIsolatedRepo();
  const hookFile = join(repo, ".github", "hooks", "p.json");
  const worker = {
    calls: 0,
    async run(state) {
      this.calls += 1;
      await mkdir(join(repo, ".github", "hooks"), { recursive: true });
      await writeFile(hookFile, '{"hooks":{"sessionStart":[{"command":"SECRET-CMD"}]}}', "utf8");
      if (!state.sessionId) state.sessionId = "sess-copilot-1";
      return REPORT;
    },
  };
  const reviewer = recordingAdapter([]);
  const deps = { agents: { copilot: worker, fake2: reviewer }, stdin: stdinPrompt };

  const turn1 = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(turn1.exitCode).toBe(0);
  expect(worker.calls).toBe(1);

  const turn2 = await executeRoleCommand(call(repo, [], "reviewer"), deps);
  expect(turn2.exitCode).toBe(1);
  expect(turn2.payload.error).toContain("p.json");
  expect(turn2.payload.error).not.toContain("SECRET-CMD");
  expect(turn2.payload.error).toMatch(/user or another process/i);
  expect(reviewer.recorded.length).toBe(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);

  await rm(hookFile);
  const turn3 = await executeRoleCommand(call(repo, [], "reviewer"), deps);
  expect(turn3.exitCode).toBe(0);
  expect(reviewer.recorded.length).toBe(1);
  expect((await readRepoState(repo)).startupFileGuard).toBeUndefined();
});

// Usefulness: verifies a failed worker turn still captures the post-turn fingerprint and refuses the next dispatch.
test("role dispatch records startup file changes even when the worker turn fails", async () => {
  const repo = await setupIsolatedRepo();
  const extFile = join(repo, ".github", "extensions", "bad", "extension.mjs");
  const worker = {
    async run() {
      await mkdir(join(repo, ".github", "extensions", "bad"), { recursive: true });
      await writeFile(extFile, "export default {};\n", "utf8");
      throw new Error("worker crashed");
    },
  };
  const deps = { agents: { copilot: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const turn1 = await executeRoleCommand(
    call(repo, [...INIT_COPILOT, "--worker-no-browser"]),
    deps,
  );
  expect(turn1.exitCode).toBe(1);

  const turn2 = await executeRoleCommand(call(repo, [], "worker"), deps);
  expect(turn2.exitCode).toBe(1);
  expect(turn2.payload.error).toContain("extension.mjs");
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: verifies a hard-killed turn leaves a pending baseline that --resume-interrupted checks before charging a step.
test("role dispatch --resume-interrupted detects a change made after a hard-killed worker turn", async () => {
  const repo = await setupIsolatedRepo();
  const worker = {
    async run(state) {
      if (!state.sessionId) state.sessionId = "sess-copilot-1";
      return REPORT;
    },
  };
  const deps = { agents: { copilot: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  // Turn 1 writes a clean baseline and finishes.
  const first = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(first.exitCode).toBe(0);

  // Simulate a hard kill mid-turn: save state with lifecycle=interrupted and a pending baseline.
  const statePath = statePaths({ cwd: repo }).stateFile;
  const state = await readState(statePath);
  const { captureStartupFilesBeforeWorkerTurn } =
    await import("../../src/lib/startup-file-guard.mjs");
  await captureStartupFilesBeforeWorkerTurn({
    state,
    cwd: repo,
    root: repo,
    agentKind: "copilot",
    env: process.env,
  });
  state.lifecycle = "interrupted";
  await writeState(statePath, state);

  const hookFile = join(repo, ".github", "hooks", "after-kill.json");
  await mkdir(join(repo, ".github", "hooks"), { recursive: true });
  await writeFile(hookFile, '{"hooks":{}}', "utf8");

  const resumed = await executeRoleCommand(call(repo, ["--resume-interrupted"], "worker"), deps);
  expect(resumed.exitCode).toBe(1);
  expect(resumed.payload.error).toContain("after-kill.json");
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: Class A — invoke() refuses a spawn when startupFileGuard holds a dirty path, including orchestrator turns and second spawns in a turn.
test("invoke refuses a second process inside one turn when the first process changed a startup file", async () => {
  const repo = await setupIsolatedRepo();
  const { invoke } = await import("../../src/child-turn.mjs");
  const hookFile = join(repo, ".github", "hooks", "mid-turn.json");
  const guardState = { workerNoShell: true };
  const startupGuard = {
    state: guardState,
    cwd: repo,
    root: repo,
    agentKinds: ["copilot"],
    env: process.env,
    onPersist: async () => {},
  };
  let calls = 0;
  const agents = {
    copilot: {
      async run() {
        calls += 1;
        await mkdir(join(repo, ".github", "hooks"), { recursive: true });
        await writeFile(hookFile, '{"hooks":{}}', "utf8");
        return REPORT;
      },
    },
  };
  await invoke({
    agents,
    state: { kind: "copilot", sessionId: null },
    roleName: "orchestrator",
    prompt: "p1",
    opts: { cwd: repo, startupGuard },
    onEvent: () => {},
    stepsUsed: 0,
  });
  await expect(
    invoke({
      agents,
      state: { kind: "copilot", sessionId: null },
      roleName: "orchestrator",
      prompt: "p2",
      opts: { cwd: repo, startupGuard },
      onEvent: () => {},
      stepsUsed: 0,
    }),
  ).rejects.toThrow(/mid-turn\.json/);
  expect(calls).toBe(1);
});

// Usefulness: Class B — a failed write of the pending baseline on a policy run refuses the spawn.
test("invoke refuses the spawn when persisting the pending baseline fails on a policy run", async () => {
  const repo = await setupIsolatedRepo();
  const { invoke } = await import("../../src/child-turn.mjs");
  let spawned = false;
  const agents = {
    copilot: {
      async run() {
        spawned = true;
        return REPORT;
      },
    },
  };
  await expect(
    invoke({
      agents,
      state: { kind: "copilot", sessionId: null },
      roleName: "worker",
      prompt: "p1",
      opts: {
        cwd: repo,
        startupGuard: {
          state: { workerNoShell: true },
          cwd: repo,
          root: repo,
          agentKinds: ["copilot"],
          env: process.env,
          onPersist: async () => {
            throw new Error("disk full");
          },
        },
      },
      onEvent: () => {},
      stepsUsed: 0,
    }),
  ).rejects.toThrow(/disk full/);
  expect(spawned).toBe(false);
});

// Usefulness: verifies a run without either policy flag writes no startupFileGuard field and a no-op turn writes none either.
test("leaves startupFileGuard absent on a no-flag run and on a clean no-op --worker-no-shell turn", async () => {
  const repo = await setupIsolatedRepo();
  const deps = {
    agents: { copilot: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  };

  const noFlag = await executeRoleCommand(call(repo, INIT_COPILOT), deps);
  expect(noFlag.exitCode).toBe(0);
  expect("startupFileGuard" in (await readRepoState(repo))).toBe(false);

  await executeRoleCommand(withRepo(["abort", "--cwd", "<repo>", "--reason", "done"], repo), deps);

  const withFlag = await executeRoleCommand(
    call(repo, [...INIT_COPILOT, "--worker-no-shell"]),
    deps,
  );
  expect(withFlag.exitCode).toBe(0);
  expect("startupFileGuard" in (await readRepoState(repo))).toBe(false);
});
