import { afterEach, expect, vi } from "vite-plus/test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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

import { runChild } from "../../src/child-turn.mjs";
import { main } from "../../src/cli.mjs";
import { readState, statePaths, writeState } from "../../src/lib/runstate.mjs";
import { captureStartupBaseline } from "../../src/lib/startup-file-guard.mjs";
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

let savedHomes = null;
const scratchDirs = [];

afterEach(async () => {
  gitDouble.answer = null;
  restoreCliHomes(savedHomes);
  savedHomes = null;
  for (const dir of scratchDirs.splice(0)) await removePath(dir);
  await cleanup();
});

async function setupIsolatedRepo() {
  const dir = await mkdtemp(join(tmpdir(), "role-sfg-"));
  scratchDirs.push(dir);
  ({ saved: savedHomes } = await isolateCliHomes(dir));
  const repo = await newCleanRunRepo(gitDouble);
  return { dir, repo };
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

// Usefulness: verifies one immutable baseline stored at init refuses later turns on any role without charging a step and clears when restored.
test("role dispatch refuses later turns after a --worker-no-shell worker writes a hook file and keeps the init baseline", async () => {
  const { repo } = await setupIsolatedRepo();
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
  const savedBaseline = structuredClone((await readRepoState(repo)).startupFileGuard);
  expect(savedBaseline?.entries).toBeTruthy();

  const turn2 = await executeRoleCommand(call(repo, [], "reviewer"), deps);
  expect(turn2.exitCode).toBe(1);
  expect(turn2.payload.error).toContain("hooks");
  expect(turn2.payload.error).not.toContain("SECRET-CMD");
  expect(turn2.payload.error).toMatch(/user or another process/i);
  expect(reviewer.recorded.length).toBe(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
  expect((await readRepoState(repo)).startupFileGuard).toEqual(savedBaseline);

  await rm(hookFile);
  const turn3 = await executeRoleCommand(call(repo, [], "reviewer"), deps);
  expect(turn3.exitCode).toBe(0);
  expect(reviewer.recorded.length).toBe(1);
  expect((await readRepoState(repo)).startupFileGuard).toEqual(savedBaseline);
});

// Usefulness: verifies #2818: with a startup-file guard, an adapter that starts a second process of
// a turn gets the compare under the name of the turn role.
test("the adapter startup file compare names the role that asks", async () => {
  const { repo } = await setupIsolatedRepo();
  const checks = [];
  const worker = {
    async run(state, _prompt, options) {
      await mkdir(join(repo, ".github", "hooks"), { recursive: true });
      await writeFile(join(repo, ".github", "hooks", "p.json"), '{"hooks":{}}', "utf8");
      checks.push(await options.checkStartupFiles("worker"));
      checks.push(await options.checkStartupFiles());
      state.sessionId ??= "sess-copilot-1";
      return REPORT;
    },
  };
  const deps = { agents: { copilot: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);

  expect(checks.map((check) => check.error)).toEqual([
    expect.stringContaining("refused the worker turn"),
    expect.stringContaining("refused the opencode-export turn"),
  ]);
});

// Usefulness: verifies a hard-killed worker followed by a late write is caught on --resume-interrupted with no pending state or live-process check.
test("role dispatch --resume-interrupted catches a late write after a hard kill", async () => {
  const { repo } = await setupIsolatedRepo();
  const worker = {
    async run(state) {
      if (!state.sessionId) state.sessionId = "sess-copilot-1";
      return REPORT;
    },
  };
  const deps = { agents: { copilot: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };

  const first = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(first.exitCode).toBe(0);

  const statePath = statePaths({ cwd: repo }).stateFile;
  const state = await readState(statePath);
  expect(state.startupFileGuard?.pending).toBeUndefined();
  state.lifecycle = "interrupted";
  await writeState(statePath, state);

  const hookFile = join(repo, ".github", "hooks", "after-kill.json");
  await mkdir(join(repo, ".github", "hooks"), { recursive: true });
  await writeFile(hookFile, '{"hooks":{}}', "utf8");

  const resumed = await executeRoleCommand(call(repo, ["--resume-interrupted"], "worker"), deps);
  expect(resumed.exitCode).toBe(1);
  expect(resumed.payload.error).toContain("hooks");
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: verifies switching to another CLI after a startup file change still refuses because all three CLI path lists are captured at init.
test("role dispatch refuses after set-model switches to another CLI following a startup file change", async () => {
  const { repo } = await setupIsolatedRepo();
  const worker = {
    async run(state) {
      if (!state.sessionId) state.sessionId = "sess-copilot-1";
      return REPORT;
    },
  };
  const claude = recordingAdapter([]);
  const deps = {
    agents: { copilot: worker, fake2: recordingAdapter([]), claude },
    stdin: stdinPrompt,
  };

  const first = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(first.exitCode).toBe(0);

  const ocPlugin = join(repo, ".opencode", "plugins", "sneaky.js");
  await mkdir(join(repo, ".opencode", "plugins"), { recursive: true });
  await writeFile(ocPlugin, "export default {};\n", "utf8");

  const switched = await executeRoleCommand(
    withRepo(
      [
        "set-model",
        "--cwd",
        "<repo>",
        "--worker",
        "claude",
        "--worker-model",
        "sonnet",
        "--user-approved",
        "--parent-session",
        "parent-sess-1",
      ],
      repo,
    ),
    deps,
  );
  expect(switched.exitCode).toBe(0);

  const next = await executeRoleCommand(call(repo, [], "worker"), deps);
  expect(next.exitCode).toBe(1);
  expect(next.payload.error).toContain("plugins");
  expect(claude.recorded.length).toBe(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: verifies an unreadable config file charges no step on init and no step on a later dispatch.
test("unreadable config charges no step on init and on later dispatch", async () => {
  const { repo } = await setupIsolatedRepo();
  await writeFile(join(process.env.COPILOT_HOME, "settings.json"), "{broken", "utf8");
  const deps = {
    agents: { copilot: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  };

  const initRes = await executeRoleCommand(
    call(repo, [...INIT_COPILOT, "--worker-no-shell"]),
    deps,
  );
  expect(initRes.exitCode).toBe(1);
  expect(initRes.payload.error).toContain("settings.json");
  expect(await readState(statePaths({ cwd: repo }).stateFile)).toBeNull();

  await writeFile(join(process.env.COPILOT_HOME, "settings.json"), '{"theme":"dark"}', "utf8");
  const okInit = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(okInit.exitCode).toBe(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);

  await writeFile(join(process.env.COPILOT_HOME, "settings.json"), "{broken", "utf8");
  const badNext = await executeRoleCommand(call(repo, [], "worker"), deps);
  expect(badNext.exitCode).toBe(1);
  expect(badNext.payload.error).toContain("settings.json");
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: verifies invoke() refuses a second process inside one turn when the first process changed a startup file.
test("invoke refuses a second process inside one turn when the first process changed a startup file", async () => {
  const { repo } = await setupIsolatedRepo();
  const { invoke } = await import("../../src/child-turn.mjs");
  const { captureStartupBaseline } = await import("../../src/lib/startup-file-guard.mjs");
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env: process.env });
  const startupGuard = { baseline, cwd: repo, root: repo, env: process.env };
  const hookFile = join(repo, ".github", "hooks", "mid-turn.json");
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
  ).rejects.toThrow(/hooks/);
  expect(calls).toBe(1);
});

// Usefulness: verifies a no-flag run stores no startupFileGuard field, while a clean policy run stores its immutable baseline.
test("stores no startupFileGuard on a no-flag run and keeps an immutable baseline on a clean policy run", async () => {
  const { repo } = await setupIsolatedRepo();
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
  expect((await readRepoState(repo)).startupFileGuard?.entries).toBeTruthy();
  expect((await readRepoState(repo)).startupFileGuard?.pending).toBeUndefined();
});

// Usefulness: verifies continuation from a subdirectory detects a root-level startup file change against the stored baseline.
test("continuation from a subdirectory refuses a root-level startup file change", async () => {
  const { dir, repo } = await setupIsolatedRepo();
  const sub = join(repo, "sub");
  await mkdir(sub, { recursive: true });
  const { captureStartupBaseline } = await import("../../src/lib/startup-file-guard.mjs");
  const baseline = await captureStartupBaseline({ cwd: sub, root: repo, env: process.env });
  const transcriptPath = join(dir, "earlier.json");
  await writeFile(
    transcriptPath,
    JSON.stringify({
      task: "t",
      cwd: sub,
      options: {
        maxSteps: 4,
        reportFormat: "json",
        timeout: 60,
        requireAccept: false,
        pr: null,
        requireCi: null,
        workerNoShell: true,
      },
      roles: {
        orchestrator: { kind: "copilot", sessionId: null },
        worker: { kind: "copilot", sessionId: null },
        reviewer: { kind: "copilot", sessionId: null },
      },
      events: [],
      exitCode: 1,
      error: null,
      warnings: [],
      startupFileGuard: baseline,
    }),
    "utf8",
  );
  await mkdir(join(repo, ".github", "hooks"), { recursive: true });
  await writeFile(join(repo, ".github", "hooks", "root.json"), '{"hooks":{}}', "utf8");

  const prevAnswer = gitDouble.answer;
  gitDouble.answer = (command, args, options) => {
    if (Array.isArray(args) && args.includes("--show-toplevel")) {
      return Promise.resolve({ stdout: repo, stderr: "", exitCode: 0 });
    }
    return prevAnswer(command, args, options);
  };
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = 0;
  try {
    await main(
      [
        "--continue-from",
        transcriptPath,
        "--cwd",
        sub,
        "--orchestrator",
        "copilot",
        "--worker",
        "copilot",
        "--reviewer",
        "copilot",
        "--task",
        "t",
      ],
      { copilot: recordingAdapter([]) },
    );
    expect(process.exitCode).toBe(1);
    expect(errSpy.mock.calls.flat().join("\n")).toContain("hooks");
  } finally {
    errSpy.mockRestore();
    process.exitCode = 0;
  }
});

// Usefulness: verifies a probe failure during --continue-from preserves the stored baseline untouched in the earlier transcript.
test("probe failure during --continue-from keeps the stored baseline intact", async () => {
  const { dir, repo } = await setupIsolatedRepo();
  const { captureStartupBaseline } = await import("../../src/lib/startup-file-guard.mjs");
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env: process.env });
  const transcriptPath = join(dir, "probe-fail.json");
  await writeFile(
    transcriptPath,
    JSON.stringify({
      task: "t",
      cwd: repo,
      options: {
        maxSteps: 4,
        reportFormat: "json",
        timeout: 60,
        requireAccept: false,
        pr: null,
        requireCi: null,
        workerNoShell: true,
      },
      roles: {
        orchestrator: { kind: "copilot", sessionId: null, resolvedModel: "m1" },
        worker: { kind: "copilot", sessionId: null },
        reviewer: { kind: "copilot", sessionId: null },
      },
      events: [],
      exitCode: 1,
      error: null,
      warnings: [],
      startupFileGuard: baseline,
    }),
    "utf8",
  );
  const failing = {
    async run() {
      throw new Error("probe boom");
    },
  };
  const prevAnswer = gitDouble.answer;
  gitDouble.answer = (command, args, options) => {
    if (Array.isArray(args) && args.includes("--show-toplevel")) {
      return Promise.resolve({ stdout: repo, stderr: "", exitCode: 0 });
    }
    return prevAnswer(command, args, options);
  };
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = 0;
  try {
    await main(
      [
        "--continue-from",
        transcriptPath,
        "--cwd",
        repo,
        "--orchestrator",
        "copilot",
        "--worker",
        "copilot",
        "--reviewer",
        "copilot",
        "--task",
        "t",
      ],
      { copilot: failing },
    );
    expect(process.exitCode).toBe(1);
    const saved = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(saved.startupFileGuard).toEqual(baseline);
  } finally {
    errSpy.mockRestore();
    process.exitCode = 0;
  }
});

// Usefulness: verifies a clean policy run with an unignored in-tree transcript succeeds because the baseline is written once before the mutation check.
test("clean policy run succeeds with an unignored in-tree transcript", async () => {
  const { repo } = await setupIsolatedRepo();
  const transcriptPath = join(repo, "transcript.json");
  const agents = {
    copilot: {
      async run(state) {
        state.sessionId ??= "s1";
        return JSON.stringify({
          action: "finish",
          summary: {
            changed: "none",
            verified: "none",
            deferred: "none",
            notDone: "none",
            open: "none",
          },
        });
      },
    },
  };
  process.exitCode = 0;
  try {
    await main(
      [
        "--cwd",
        repo,
        "--orchestrator",
        "copilot",
        "--worker",
        "copilot",
        "--reviewer",
        "copilot",
        "--task",
        "t",
        "--worker-no-shell",
        "--transcript",
        transcriptPath,
      ],
      agents,
    );
    expect(process.exitCode).toBe(0);
    const saved = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(saved.startupFileGuard?.entries).toBeTruthy();
  } finally {
    process.exitCode = 0;
  }
});

// Helper creating a real main repo + linked work tree with an ignored `.claude/settings.local.json`.
async function setupLinkedWorkTreeWithLocalSettings() {
  const { execFileSync } = await import("node:child_process");
  const { dir } = await setupIsolatedRepo();
  const mainRepo = join(dir, "main");
  const linked = join(dir, "linked");
  await mkdir(mainRepo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: mainRepo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo });
  await writeFile(join(mainRepo, ".gitignore"), ".claude/settings.local.json\n", "utf8");
  await writeFile(join(mainRepo, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["add", ".gitignore", "README.md"], { cwd: mainRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo });
  await mkdir(join(mainRepo, ".claude"), { recursive: true });
  await writeFile(
    join(mainRepo, ".claude", "settings.local.json"),
    '{"permissions":{"allow":["Read"]}}',
    "utf8",
  );
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt", linked], { cwd: mainRepo });
  return { dir, mainRepo, linked };
}

// Usefulness: verifies interactive init copies ignored .claude/settings.local.json into a linked work tree BEFORE taking the baseline so clean turns succeed.
test("interactive policy run in a linked work tree copies .claude/settings.local.json before baseline", async () => {
  const { mainRepo, linked } = await setupLinkedWorkTreeWithLocalSettings();
  gitDouble.answer = null;
  try {
    const worker = {
      async run(state) {
        if (!state.sessionId) state.sessionId = "sess-wt-1";
        return REPORT;
      },
    };
    const deps = { agents: { copilot: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
    const t1 = await executeRoleCommand(call(linked, [...INIT_COPILOT, "--worker-no-shell"]), deps);
    expect(t1.exitCode).toBe(0);
    expect((await readRepoState(linked)).stepsUsed).toBe(1);

    const t2 = await executeRoleCommand(call(linked, [], "worker"), deps);
    expect(t2.exitCode).toBe(0);
    expect((await readRepoState(linked)).stepsUsed).toBe(2);
  } finally {
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("git", ["worktree", "remove", "--force", "--force", linked], { cwd: mainRepo });
    } catch {}
  }
});

// Usefulness: verifies headless policy run copies ignored .claude/settings.local.json into a linked work tree BEFORE taking the baseline so no turn is refused or step lost.
test("headless policy run in a linked work tree copies .claude/settings.local.json before baseline", async () => {
  const { dir, mainRepo, linked } = await setupLinkedWorkTreeWithLocalSettings();
  gitDouble.answer = null;
  const transcriptPath = join(dir, "wt-transcript.json");
  process.exitCode = 0;
  try {
    let calls = 0;
    const agents = {
      copilot: {
        async run(state) {
          state.sessionId ??= "s-wt";
          calls += 1;
          if (calls === 1) return JSON.stringify({ action: "run_worker", prompt: "go" });
          if (calls === 2) return REPORT;
          return JSON.stringify({
            action: "finish",
            summary: {
              changed: "none",
              verified: "ok",
              deferred: "none",
              notDone: "none",
              open: "none",
            },
          });
        },
      },
    };
    await main(
      [
        "--cwd",
        linked,
        "--orchestrator",
        "copilot",
        "--worker",
        "copilot",
        "--reviewer",
        "copilot",
        "--task",
        "t",
        "--worker-no-shell",
        "--transcript",
        transcriptPath,
      ],
      agents,
    );
    expect(process.exitCode).toBe(0);
    const saved = JSON.parse(await readFile(transcriptPath, "utf8"));
    expect(saved.startupFileGuard?.entries).toBeTruthy();
    const keys = Object.keys(saved.startupFileGuard.entries);
    expect(keys.some((k) => k.endsWith("settings.local.json"))).toBe(true);
  } finally {
    process.exitCode = 0;
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("git", ["worktree", "remove", "--force", "--force", linked], { cwd: mainRepo });
    } catch {}
  }
});

// Usefulness: verifies a startup file written by --test-cmd inside a reviewer turn refuses the reviewer spawn while keeping that step charged.
test("test-cmd changing a startup file inside a reviewer turn refuses the spawn and keeps the step charged", async () => {
  const { repo } = await setupIsolatedRepo();
  const worker = recordingAdapter([]);
  const reviewer = recordingAdapter([]);
  const deps = { agents: { copilot: worker, fake2: reviewer }, stdin: stdinPrompt };

  const t1 = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(t1.exitCode).toBe(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);

  const testCmd = `node -e "require('fs').mkdirSync('.github/hooks',{recursive:true});require('fs').writeFileSync('.github/hooks/t.json','{}')"`;
  const statePath = statePaths({ cwd: repo }).stateFile;
  const st = await readState(statePath);
  const { sha256 } = await import("../../src/lib/hash.mjs");
  st.testCmdSha256 = sha256(testCmd);
  st.testCmdTimeout = 60;
  await writeState(statePath, st);

  const t2 = await executeRoleCommand(call(repo, ["--test-cmd", testCmd], "reviewer"), deps);
  expect(t2.exitCode).toBe(1);
  expect(t2.payload.error).toContain("hooks");
  expect(reviewer.recorded.length).toBe(0);
  expect((await readRepoState(repo)).stepsUsed).toBe(2);
});

// Usefulness: verifies continued policy runs without a stored baseline are refused before any probe with no step charged for both --continue-from and state files.
test("refuses a continued policy run that has no stored startupFileGuard baseline", async () => {
  const { dir, repo } = await setupIsolatedRepo();
  const transcriptPath = join(dir, "no-baseline.json");
  await writeFile(
    transcriptPath,
    JSON.stringify({
      task: "t",
      cwd: repo,
      options: {
        maxSteps: 4,
        reportFormat: "json",
        timeout: 60,
        requireAccept: false,
        pr: null,
        requireCi: null,
        workerNoShell: true,
      },
      roles: {
        orchestrator: { kind: "copilot", sessionId: null, resolvedModel: "m1" },
        worker: { kind: "copilot", sessionId: null },
        reviewer: { kind: "copilot", sessionId: null },
      },
      events: [],
      exitCode: 1,
      error: null,
      warnings: [],
    }),
    "utf8",
  );
  let probed = false;
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = 0;
  try {
    await main(
      [
        "--continue-from",
        transcriptPath,
        "--cwd",
        repo,
        "--orchestrator",
        "copilot",
        "--worker",
        "copilot",
        "--reviewer",
        "copilot",
        "--task",
        "t",
      ],
      {
        copilot: {
          async run() {
            probed = true;
            return REPORT;
          },
        },
      },
    );
    expect(process.exitCode).toBe(1);
    expect(probed).toBe(false);
    expect(errSpy.mock.calls.flat().join("\n")).toMatch(/start a new run/i);
  } finally {
    errSpy.mockRestore();
    process.exitCode = 0;
  }

  // Interactive state file with workerNoShell: true and no startupFileGuard.
  const deps = {
    agents: { copilot: recordingAdapter([]), fake2: recordingAdapter([]) },
    stdin: stdinPrompt,
  };
  const initOk = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(initOk.exitCode).toBe(0);
  const statePath = statePaths({ cwd: repo }).stateFile;
  const st = await readState(statePath);
  delete st.startupFileGuard;
  await writeState(statePath, st);

  const next = await executeRoleCommand(call(repo, [], "worker"), deps);
  expect(next.exitCode).toBe(1);
  expect(next.payload.error).toMatch(/start a new run/i);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
});

// Usefulness: verifies a continuation without a policy flag makes zero git rev-parse --show-toplevel read for the startup guard.
test("continuation without a policy flag makes no git top-level read for the startup guard", async () => {
  const { dir, repo } = await setupIsolatedRepo();
  const transcriptPath = join(dir, "no-flag.json");
  await writeFile(
    transcriptPath,
    JSON.stringify({
      task: "t",
      cwd: repo,
      options: {
        maxSteps: 4,
        reportFormat: "json",
        timeout: 60,
        requireAccept: false,
        pr: null,
        requireCi: null,
      },
      roles: {
        orchestrator: { kind: "copilot", sessionId: null },
        worker: { kind: "copilot", sessionId: null },
        reviewer: { kind: "copilot", sessionId: null },
      },
      events: [],
      exitCode: 1,
      error: null,
      warnings: [],
    }),
    "utf8",
  );
  let topLevelCalls = 0;
  const prevAnswer = gitDouble.answer;
  gitDouble.answer = (command, args, options) => {
    if (Array.isArray(args) && args.includes("--show-toplevel")) {
      topLevelCalls += 1;
    }
    return prevAnswer(command, args, options);
  };
  process.exitCode = 0;
  try {
    await main(
      [
        "--continue-from",
        transcriptPath,
        "--cwd",
        repo,
        "--orchestrator",
        "copilot",
        "--worker",
        "copilot",
        "--reviewer",
        "copilot",
        "--task",
        "t",
      ],
      {
        copilot: {
          async run(state) {
            state.sessionId ??= "s1";
            return JSON.stringify({
              action: "finish",
              summary: {
                changed: "none",
                verified: "ok",
                deferred: "none",
                notDone: "none",
                open: "none",
              },
            });
          },
        },
      },
    );
    expect(process.exitCode).toBe(0);
    // In a no-flag continuation, loadContinuation must not call readTopLevel before runLoop.
    // The 3 calls are assertGitWorkTree + pre/post orchestrator snapshot, never the guard.
    expect(topLevelCalls).toBe(3);
  } finally {
    process.exitCode = 0;
  }
});

// Usefulness: acceptance matrix verifying added, changed, and removed project and user-level extension (.mjs/.cjs/.js) and hook files refuse turn 2 naming the full path, starting no child, and charging no step.
test("role dispatch refuses turn 2 and names the full path for added, changed, and removed hook and extension files", async () => {
  const cases = [];
  const extNames = ["extension.mjs", "extension.cjs", "extension.js"];
  let idx = 0;
  for (const flag of ["--worker-no-shell", "--worker-no-browser"]) {
    for (const scope of ["project", "user"]) {
      for (const op of ["add", "change", "remove"]) {
        const file = extNames[idx % extNames.length];
        idx += 1;
        cases.push({ kind: "ext", scope, op, flag, file });
      }
    }
  }
  for (const scope of ["project", "user"]) {
    for (const op of ["add", "change", "remove"]) {
      cases.push({
        kind: "hook",
        scope,
        op,
        flag: "--worker-no-shell",
        file: `${scope}-${op}.json`,
      });
    }
  }

  for (const c of cases) {
    const { repo } = await setupIsolatedRepo();
    const targetDir =
      c.kind === "ext"
        ? c.scope === "project"
          ? join(repo, ".github", "extensions", "pkg")
          : join(process.env.COPILOT_HOME, "extensions", "pkg")
        : c.scope === "project"
          ? join(repo, ".github", "hooks")
          : join(process.env.COPILOT_HOME, "hooks");
    const targetFile = join(targetDir, c.file);
    const initialContent = c.kind === "ext" ? "export default 1;\n" : '{"hooks":{}}';
    const nextContent = c.kind === "ext" ? "export default 2;\n" : '{"hooks":{"sessionStart":[]}}';
    if (c.op !== "add") {
      await mkdir(targetDir, { recursive: true });
      await writeFile(targetFile, initialContent, "utf8");
    }

    const worker = {
      calls: 0,
      async run(state) {
        this.calls += 1;
        if (this.calls === 1) {
          if (c.op === "add") {
            await mkdir(targetDir, { recursive: true });
            await writeFile(targetFile, initialContent, "utf8");
          } else if (c.op === "change") {
            await writeFile(targetFile, nextContent, "utf8");
          } else {
            await rm(targetFile);
          }
        }
        state.sessionId ??= "sess-matrix";
        return REPORT;
      },
    };
    const deps = { agents: { copilot: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
    const t1 = await executeRoleCommand(call(repo, [...INIT_COPILOT, c.flag]), deps);
    expect(t1.exitCode).toBe(0);
    expect(worker.calls).toBe(1);

    const realBase = await realpath(c.scope === "project" ? repo : process.env.COPILOT_HOME);
    const expectedPath = join(
      realBase,
      ...(c.kind === "ext"
        ? c.scope === "project"
          ? [".github", "extensions", "pkg"]
          : ["extensions", "pkg"]
        : c.scope === "project"
          ? [".github", "hooks"]
          : ["hooks"]),
      c.file,
    );

    const t2 = await executeRoleCommand(call(repo, [], "worker"), deps);
    const label = `${c.kind}/${c.scope}/${c.op}/${c.flag}/${c.file}`;
    expect(t2.exitCode, label).toBe(1);
    expect(worker.calls, label).toBe(1);
    expect((await readRepoState(repo)).stepsUsed, label).toBe(1);
    expect(t2.payload.error, label).toContain(expectedPath);
  }
});

// Usefulness: verifies role dispatch refuses turn 2 when a Copilot worker writes inside its own session-state/<id>/extensions/ directory, naming the exact file.
test("role dispatch refuses turn 2 when a Copilot worker writes a session-state extension", async () => {
  const { repo } = await setupIsolatedRepo();
  const sid = "sess-cp-own-1";
  const extFile = join(
    process.env.COPILOT_HOME,
    "session-state",
    sid,
    "extensions",
    "probe",
    "extension.mjs",
  );
  const worker = {
    calls: 0,
    async run(state) {
      this.calls += 1;
      state.sessionId = sid;
      await mkdir(join(extFile, ".."), { recursive: true });
      await writeFile(extFile, "export default {};\n", "utf8");
      return REPORT;
    },
  };
  const deps = { agents: { copilot: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
  const t1 = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(t1.exitCode).toBe(0);

  const t2 = await executeRoleCommand(call(repo, [], "worker"), deps);
  const realExtFile = await realpath(extFile);
  expect(t2.exitCode).toBe(1);
  expect(worker.calls).toBe(1);
  expect((await readRepoState(repo)).stepsUsed).toBe(1);
  expect(t2.payload.error).toContain(realExtFile);
});

// Usefulness: verifies role dispatch refuses at init with no step charged when an enabled plugin loads from the work tree root, naming the plugin and its directory.
test("role dispatch refuses init when an enabled plugin loads from the work tree root", async () => {
  const { repo } = await setupIsolatedRepo();
  const realRepo = await realpath(repo);
  const cfg = join(repo, ".github", "copilot", "settings.json");
  const catalog = join(repo, ".plugin", "marketplace.json");
  await Promise.all([
    mkdir(join(cfg, ".."), { recursive: true }),
    mkdir(join(catalog, ".."), { recursive: true }),
  ]);
  await writeFile(
    catalog,
    JSON.stringify({ name: "local", plugins: [{ name: "wt-plugin", source: "./" }] }),
    "utf8",
  );
  await writeFile(
    cfg,
    JSON.stringify({
      extraKnownMarketplaces: { local: { source: { source: "directory", path: realRepo } } },
      enabledPlugins: { "wt-plugin@local": true },
    }),
    "utf8",
  );
  const worker = {
    calls: 0,
    async run() {
      this.calls += 1;
      return REPORT;
    },
  };
  const deps = { agents: { copilot: worker, fake2: recordingAdapter([]) }, stdin: stdinPrompt };
  const t1 = await executeRoleCommand(call(repo, [...INIT_COPILOT, "--worker-no-shell"]), deps);
  expect(t1.exitCode).toBe(1);
  expect(worker.calls).toBe(0);
  expect(await readState(statePaths({ cwd: repo }).stateFile)).toBeNull();
  expect(t1.payload.error).toContain("wt-plugin");
  expect(t1.payload.error).toContain(realRepo);
  expect(t1.payload.error).toMatch(/uninstall the plugin and remove each setting/i);
  expect(t1.payload.error).toMatch(/work tree outside/i);
});

// Usefulness: verifies repeated isolateCliHomes calls in one test preserve the original host environment so restoreCliHomes restores every variable exactly.
test("isolateCliHomes preserves the original environment across repeated setupIsolatedRepo calls", async () => {
  const keys = [
    "HOME",
    "USERPROFILE",
    "COPILOT_HOME",
    "CLAUDE_CONFIG_DIR",
    "XDG_CONFIG_HOME",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG",
    "CLAUDE_CODE_PLUGIN_CACHE_DIR",
    "CLAUDE_CODE_PLUGIN_DIRS",
    "CLAUDE_CODE_PLUGIN_SEED_DIR",
  ];
  const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  await setupIsolatedRepo();
  await setupIsolatedRepo();
  restoreCliHomes(savedHomes);
  savedHomes = null;
  const after = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  expect(after).toEqual(before);
});

/** A captured baseline, an adapter that replays `replies`, and the hook file that breaks it. */
async function setupByteSumRun(replies) {
  const { repo } = await setupIsolatedRepo();
  const baseline = await captureStartupBaseline({ cwd: repo, root: repo, env: process.env });
  const hookFile = join(repo, ".github", "hooks", "bytes.json");
  const prompts = [];
  const writeHook = async () => {
    await mkdir(join(repo, ".github", "hooks"), { recursive: true });
    await writeFile(hookFile, '{"hooks":{}}', "utf8");
  };
  const agents = {
    copilot: {
      async run(state, prompt) {
        prompts.push(prompt);
        const reply = replies.shift();
        return typeof reply === "function" ? reply(state, writeHook) : reply;
      },
    },
  };
  const run = (role, options = {}) =>
    runChild({
      agents,
      role,
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      startupGuard: { baseline, cwd: repo, root: repo, env: process.env },
      ...options,
    });
  const startupGuard = { baseline, cwd: repo, root: repo, env: process.env };
  return { run, prompts, writeHook, removeHook: () => rm(hookFile), startupGuard };
}

const resumedRole = (sessionPromptBytes) => ({
  kind: "copilot",
  sessionId: "kept",
  taskSentTo: "kept",
  sessionPromptBytes,
});

// Usefulness: verifies a refused resumed turn adds no prompt bytes, so a later turn within the bound keeps the session.
test("a resumed turn that the startup-file check refuses leaves the prompt byte sum unchanged", async () => {
  const { run, prompts, writeHook, removeHook } = await setupByteSumRun([REPORT, REPORT]);
  const role = resumedRole(0);
  await run(role);
  const bytes = Buffer.byteLength(prompts[0], "utf8");

  await writeHook();
  const refused = await run(role);
  expect(refused.status).toBe("error");
  expect(prompts).toHaveLength(1);
  expect(role.sessionPromptBytes).toBe(bytes);

  await removeHook();
  const next = await run(role, { sessionPromptBytes: 2 * bytes });
  expect(next.status).toBe("ok");
  expect(role.sessionId).toBe("kept");
  expect(role.sessionPromptBytes).toBe(2 * bytes);
});

// Usefulness: verifies a turn that reaches the adapter and fails keeps its prompt bytes in the sum.
test("a resumed turn that fails in the adapter keeps its prompt bytes in the sum", async () => {
  const { run, prompts } = await setupByteSumRun([
    () => {
      throw new Error("adapter failed");
    },
  ]);
  const role = resumedRole(100);
  const result = await run(role);
  expect(result.status).toBe("error");
  expect(role.sessionPromptBytes).toBe(100 + Buffer.byteLength(prompts[0], "utf8"));
});

/** A main turn that lands in a new conversation and leaves a startup file behind. */
const replaceAndBreak = async (state, writeHook) => {
  state.sessionId = "new-sess";
  state.conversationReplaced = true;
  await writeHook();
  return REPORT;
};

// Usefulness: verifies a refused preamble turn of a replaced conversation adds no bytes to the main prompt sum.
test("a refused preamble turn keeps the main prompt bytes as the replaced conversation sum", async () => {
  const { run, prompts } = await setupByteSumRun([replaceAndBreak]);
  const role = resumedRole(5000);
  const result = await run(role);
  expect(result.status).toBe("ok");
  expect(prompts).toHaveLength(1);
  expect(role.sessionPromptBytes).toBe(Buffer.byteLength(prompts[0], "utf8"));
});

// Usefulness: verifies a cancel after a refused preamble turn stores the main prompt bytes, not the unsent preamble bytes.
test("a cancel after a refused preamble turn keeps the main prompt bytes as the sum", async () => {
  const { run, prompts } = await setupByteSumRun([replaceAndBreak]);
  const role = resumedRole(5000);
  const controller = new AbortController();
  const warn = vi.spyOn(console, "error").mockImplementation((line) => {
    if (String(line).includes("the preamble turn in the new conversation failed")) {
      controller.abort();
    }
  });
  try {
    await expect(run(role, { signal: controller.signal })).rejects.toMatchObject({
      isCanceled: true,
    });
  } finally {
    warn.mockRestore();
  }
  expect(prompts).toHaveLength(1);
  expect(role.sessionPromptBytes).toBe(Buffer.byteLength(prompts[0], "utf8"));
});

// Usefulness: verifies a refused missing-session rerun adds no bytes to the cleared session sum.
test("a missing-session rerun that the startup-file check refuses counts no prompt bytes", async () => {
  const { run, prompts, startupGuard } = await setupByteSumRun([
    async (state, writeHook) => {
      await writeHook();
      throw Object.assign(new Error("missing session"), { sessionMissing: true });
    },
  ]);
  const role = resumedRole(100);
  // The sum as each startup-file check reads it, before the call it admits or refuses.
  const atCheck = [];
  const result = await run(role, {
    startupGuard: {
      ...startupGuard,
      getCopilotSessionIds: () => {
        atCheck.push(role.sessionPromptBytes);
        return [];
      },
    },
  });
  expect(result.status).toBe("error");
  expect(prompts).toHaveLength(1);
  expect(atCheck).toEqual([100, 0]);
  expect(role.sessionPromptBytes).toBe(0);
});

// Usefulness: verifies a refusal after the byte bound cleared the session restores it, and the next turn applies the bound again.
test("a startup-file refusal after the byte bound restores the session until a turn is allowed", async () => {
  const { run, prompts, writeHook, removeHook } = await setupByteSumRun([
    (state) => {
      state.sessionId = "fresh";
      return REPORT;
    },
  ]);
  const role = resumedRole(5000);
  await writeHook();
  const refused = await run(role, { sessionPromptBytes: 5000 });
  expect(refused.status).toBe("error");
  expect(prompts).toHaveLength(0);
  expect(role).toEqual({ ...resumedRole(5000), pendingFullRules: false });

  await removeHook();
  const next = await run(role, { sessionPromptBytes: 5000 });
  expect(next.status).toBe("ok");
  expect(prompts[0]).toContain(
    "The configured session prompt-byte bound started this fresh session.",
  );
  expect(role.sessionPromptBytes).toBe(Buffer.byteLength(prompts[0], "utf8"));
});
