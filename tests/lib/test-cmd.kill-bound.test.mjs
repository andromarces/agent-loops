import { join } from "node:path";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { trackedTempDir } from "../fs-helpers.mjs";

// The mocked child never exits after the runtime kill, so only the kill bound can settle the run
// (issue #1307). Git reads still go to the real execa, so the snapshots run against a real repo.
const state = vi.hoisted(() => ({
  mode: "stuck",
  child: null,
  command: "stuck-command",
  fixedGit: false,
  drainPipe: null,
  gitAt: null,
}));

vi.mock("execa", async () => {
  const actual = await vi.importActual("execa");
  const { EventEmitter } = await import("node:events");
  const settled = (exitCode) => {
    const done = Promise.resolve({ exitCode, stdout: "", stderr: "" });
    return {
      pid: 4343,
      exitCode,
      stdout: "",
      stderr: "",
      kill: vi.fn(() => true),
      all: new EventEmitter(),
      // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
      then: (...callbacks) => done.then(...callbacks),
      catch: (...callbacks) => done.catch(...callbacks),
      finally: (...callbacks) => done.finally(...callbacks),
    };
  };
  const stuck = () => {
    const never = new Promise(() => {});
    // Kept beside the child, because a caller of `execBounded` can wrap `kill`.
    state.kill = vi.fn(() => true);
    const child = {
      pid: 4242,
      kill: state.kill,
      all: new EventEmitter(),
      nodeChildProcess: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }),
      // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
      then: (...callbacks) => never.then(...callbacks),
      catch: (...callbacks) => never.catch(...callbacks),
      finally: (...callbacks) => never.finally(...callbacks),
    };
    state.child = child;
    state.launchedAt = performance.now();
    return child;
  };
  const drain = () => {
    const { promise, resolve } = Promise.withResolvers();
    const { Socket } = require("node:net");
    const pipe = new Socket();
    state.drainPipe = pipe;
    // settleWithin ends the held pipe by pushing null. Resolve then, as execa would.
    pipe.on("end", () => resolve({ exitCode: 0, stdout: "", stderr: "" }));
    state.kill = vi.fn(() => true);
    const child = {
      pid: 4242,
      kill: state.kill,
      all: new EventEmitter(),
      nodeChildProcess: Object.assign(new EventEmitter(), {
        exitCode: null,
        signalCode: null,
        stdout: pipe,
      }),
      // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
      then: (...callbacks) => promise.then(...callbacks),
      catch: (...callbacks) => promise.catch(...callbacks),
      finally: (...callbacks) => promise.finally(...callbacks),
    };
    state.child = child;
    return child;
  };
  return {
    execa: vi.fn((command, args, options) => {
      if (command === state.command) {
        if (state.mode === "quick") return settled(0);
        if (state.mode === "drain") return drain();
        return stuck();
      }
      // The time of the first Git read beside a command child, which is the after-command snapshot.
      if (command === "git" && state.child) state.gitAt ??= performance.now();
      if (state.fixedGit && command === "git") return settled(0);
      return actual.execa(command, args, options);
    }),
  };
});

vi.mock("../../src/lib/windows-turn-end.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  endWindowsTurn: vi.fn(),
}));

import { trialMergeGroupsOf } from "../../src/batch/trial-merge.mjs";
import { PROCESS_END_LOG_ENV, readProcessEnds } from "../../src/lib/process-end-log.mjs";
import { withMutationCheck } from "../../src/lib/snapshot.mjs";
import { runTestCmd } from "../../src/lib/test-cmd.mjs";
import { endWindowsTurn } from "../../src/lib/windows-turn-end.mjs";
import { removePath } from "../fs-helpers.mjs";
import { createTempRepo } from "../git-helpers.mjs";

const SLOT_ENV = [
  "AGENT_LOOP_TEST_SLOTS_ROOT",
  "AGENT_LOOP_TEST_SLOTS",
  "AGENT_LOOP_TEST_SLOT_WAIT",
  "AGENT_LOOP_TEST_SLOT_HELD",
];
let savedEnv;
beforeEach(() => {
  savedEnv = Object.fromEntries(SLOT_ENV.map((name) => [name, process.env[name]]));
});
const dirs = [];
afterEach(async () => {
  if (state.drainPipe && !state.drainPipe.destroyed) state.drainPipe.destroy();
  state.drainPipe = null;
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  for (const dir of dirs.splice(0)) {
    await removePath(dir);
  }
});

// A work tree and a slot directory of this test, with the command child in the stuck mode.
async function setup() {
  const cwd = await createTempRepo();
  const slotsRoot = await trackedTempDir("test-cmd-kill-bound-slots-", dirs);
  dirs.push(cwd);
  process.env.AGENT_LOOP_TEST_SLOTS_ROOT = slotsRoot;
  process.env.AGENT_LOOP_TEST_SLOTS = "1";
  delete process.env.AGENT_LOOP_TEST_SLOT_HELD;
  delete process.env.AGENT_LOOP_TEST_SLOT_WAIT;
  state.mode = "stuck";
  state.child = null;
  state.fixedGit = false;
  state.drainPipe = null;
  state.gitAt = null;
  state.command = "stuck-command";
  return cwd;
}

// Waits until the command child exists, so a cancel lands on a started command, not on the slot wait.
const waitForChild = () =>
  vi.waitFor(() => expect(state.child).not.toBeNull(), { timeout: 10_000 });

// Usefulness: the timeout kill records its target pid and that the kill was requested, not its
// outcome, so a later failed read can correlate a kill that execa runs itself. Not redundant: no
// other test reads the record from a test-cmd kill. In-process: the command child is mocked.
test("a timeout kill records the requested kill of the command pid", async () => {
  const cwd = await setup();
  const dir = await trackedTempDir("test-cmd-record-", dirs);
  const saved = process.env[PROCESS_END_LOG_ENV];
  process.env[PROCESS_END_LOG_ENV] = join(dir, "kills.log");
  // The record is Windows-only, so the case asserts it on every OS through the injected platform
  // of the record guard alone. No global platform is stubbed, so the slot read, the process
  // identity read, and every other platform branch keep the real platform. Git returns the fixed
  // result, and the command child is mocked, so no real process starts.
  state.fixedGit = true;
  try {
    await runTestCmd({
      command: "stuck-command",
      timeoutSeconds: 0.05,
      cwd,
      killGraceMs: 100,
      platform: "win32",
    });
    const entries = readProcessEnds({
      since: Date.now() - 60_000,
      until: Date.now() + 1000,
      limit: 4,
    });
    expect(entries).toContainEqual(expect.objectContaining({ pid: 4242, status: "requested" }));
  } finally {
    state.fixedGit = false;
    if (saved === undefined) delete process.env[PROCESS_END_LOG_ENV];
    else process.env[PROCESS_END_LOG_ENV] = saved;
  }
});

// Usefulness: the record is Windows-only, so a POSIX timeout kill writes nothing.
// Not redundant: the record test above asserts the Windows record, and POSIX is the path
// the guard excludes. In-process: only the record guard's platform is injected, the command child
// is mocked, and Git returns a fixed settled result.
test("a POSIX timeout kill writes no record", async () => {
  const cwd = await setup();
  const dir = await trackedTempDir("test-cmd-record-posix-", dirs);
  const saved = process.env[PROCESS_END_LOG_ENV];
  process.env[PROCESS_END_LOG_ENV] = join(dir, "kills.log");
  state.fixedGit = true;
  try {
    await runTestCmd({
      command: "stuck-command",
      timeoutSeconds: 0.05,
      cwd,
      killGraceMs: 100,
      platform: "linux",
    });
    expect(
      readProcessEnds({ since: Date.now() - 60_000, until: Date.now() + 1000, limit: 4 }),
    ).toEqual([]);
  } finally {
    state.fixedGit = false;
    if (saved === undefined) delete process.env[PROCESS_END_LOG_ENV];
    else process.env[PROCESS_END_LOG_ENV] = saved;
  }
});

// Usefulness: a command that survives the timeout kill must still settle as timed-out with a null
// exit code, so the reviewer dispatch never waits on it (issue #1307 acceptance).
test("a test command that survives the timeout kill settles as timed-out", async () => {
  const cwd = await setup();
  const started = Date.now();
  // The injected kill grace settles the run without the 10 s production wait (issue #1465).
  const run = await runTestCmd({
    command: "stuck-command",
    timeoutSeconds: 0.05,
    cwd,
    killGraceMs: 100,
  });
  expect(run).toMatchObject({
    status: "timed-out",
    timedOut: true,
    exitCode: null,
    workTreeChanged: false,
    changedPaths: [],
    changedCount: 0,
  });
  expect(Date.now() - started).toBeLessThan(5000);
  const child = state.child;
  child.nodeChildProcess.emit("exit", 0, null);
  expect(run.status).toBe("timed-out");
  // The bound released the slot, so a later run wins it at once instead of waiting.
  process.env.AGENT_LOOP_TEST_SLOT_WAIT = "0";
  state.mode = "quick";
  expect((await runTestCmd({ command: "stuck-command", cwd })).status).toBe("pass");
}, 30_000);

// Usefulness: a command that survives the cancel kill must settle as canceled with a null exit
// code, so a cancel ends the reviewer dispatch (issue #1307 acceptance).
test("a test command that survives the cancel kill settles as canceled", async () => {
  const cwd = await setup();
  const controller = new AbortController();
  const started = Date.now();
  // The injected kill grace settles the cancel without the 10 s production wait (issue #1465).
  const pending = runTestCmd({
    command: "stuck-command",
    timeoutSeconds: 600,
    cwd,
    signal: controller.signal,
    killGraceMs: 100,
  });
  const outcome = pending.catch((err) => err);
  await waitForChild();
  controller.abort();
  const error = await outcome;
  expect(Date.now() - started).toBeLessThan(5000);
  expect(error.isCanceled).toBe(true);
  expect(error.testRun).toMatchObject({
    status: "canceled",
    timedOut: false,
    exitCode: null,
    workTreeChanged: false,
  });
  // The cancel released the slot, so a later run wins it at once instead of waiting.
  process.env.AGENT_LOOP_TEST_SLOT_WAIT = "0";
  state.mode = "quick";
  expect((await runTestCmd({ command: "stuck-command", cwd })).status).toBe("pass");
}, 30_000);

// Requirement: a test command that ends on its own starts no step, so no helper and no process-table read.
test("runs no turn end step for a test command that ends on its own", async () => {
  const cwd = await setup();
  state.mode = "quick";
  state.fixedGit = true;
  const run = await runTestCmd({ command: "stuck-command", cwd, platform: "win32" });
  expect(run.status).toBe("pass");
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Requirement: the runtime SIGKILL of a test command follows the step once, and a later cancel stays a cancel.
test.each([
  ["timeout", { timeout: true, cancel: false }, "timed-out"],
  ["cancel", { timeout: false, cancel: true }, "canceled"],
  ["timeout and a cancel during its step", { timeout: true, cancel: true }, "canceled"],
])(
  "kills a Windows test command once, after the step of a %s",
  async (_name, triggers, status) => {
    const cwd = await setup();
    state.fixedGit = true;
    const step = Promise.withResolvers();
    endWindowsTurn.mockReset();
    endWindowsTurn.mockReturnValue(step.promise);
    const controller = new AbortController();
    let settled = false;
    const outcome = runTestCmd({
      command: "stuck-command",
      timeoutSeconds: triggers.timeout ? 0.05 : 600,
      cwd,
      signal: controller.signal,
      killGraceMs: 20,
      platform: "win32",
    })
      .then(
        (run) => run,
        (error) => error.testRun,
      )
      .finally(() => (settled = true));
    await waitForChild();
    const { kill } = state;
    if (!triggers.timeout) controller.abort();
    await vi.waitFor(() => expect(endWindowsTurn).toHaveBeenCalled());
    if (triggers.timeout && triggers.cancel) controller.abort();
    // Past the give-up bound of 20 ms, the call still waits for the step.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(kill).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    step.resolve();
    expect((await outcome).status).toBe(status);
    expect(kill.mock.calls).toEqual([["SIGKILL"]]);
    expect(endWindowsTurn).toHaveBeenCalledOnce();
    expect(endWindowsTurn.mock.calls[0][0]).toMatchObject({ rootPid: 4242, label: "test command" });
  },
  30_000,
);

// Requirement: a test command waits for no force kill. After a late step it settles at the step
// end, after its own kill (ADR 0423). A later trigger changes the result only before that time. The
// times count from the launch, and the step of 10.5 s starts at the first trigger.
test.each([
  ["a timeout, then a cancel after the step", 1, 12_000, false, "timed-out", true],
  ["a timeout, then a cancel just after the step", 1, 11_700, false, "timed-out", true],
  ["a timeout, then a cancel during the step", 1, 11_200, true, "canceled", true],
  ["a cancel, then a timeout after the step", 11, 0, true, "canceled", false],
  ["a cancel, then a timeout during the step", 10.2, 0, true, "canceled", true],
])(
  "reports a late step of a surviving Windows test command: %s",
  async (_name, timeoutSeconds, cancelAtMs, thrown, status, timedOut) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const cwd = await setup();
    state.fixedGit = true;
    endWindowsTurn.mockReset();
    endWindowsTurn.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 10_500)));
    const controller = new AbortController();
    const { signal } = controller;
    const outcome = runTestCmd({
      command: "stuck-command",
      timeoutSeconds,
      cwd,
      signal,
      platform: "win32",
    }).then(
      (run) => ({ thrown: false, run }),
      (error) => ({ thrown: true, run: error.testRun }),
    );
    await waitForChild();
    await vi.advanceTimersByTimeAsync(
      Math.max(0, state.launchedAt + cancelAtMs - performance.now()),
    );
    const canceledAfter = performance.now() - state.launchedAt;
    controller.abort();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await outcome).toMatchObject({ thrown, run: { status, timedOut, exitCode: null } });
    // The after-command snapshot starts at the settle of the command.
    const stepEnd = Math.min(timeoutSeconds * 1000, canceledAfter) + 10_500;
    expect(state.gitAt - state.launchedAt).toBe(stepEnd);
    if (thrown) return;
    // The cancel still reaches the caller: the reviewer turn after the command does not start.
    vi.useRealTimers();
    state.fixedGit = false;
    const reviewerTurn = vi.fn();
    await expect(
      withMutationCheck(cwd, "reviewer", reviewerTurn, { signal }),
    ).rejects.toMatchObject({ isCanceled: true });
    expect(reviewerTurn).not.toHaveBeenCalled();
  },
  30_000,
);

// Requirement: give-up warning names the test command, not its command line; unique path (issue #2685).
test("a give-up warning names the test command and omits the command line", async () => {
  const cwd = await setup();
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const value = "SYNTHETIC_KEY=synthetic-value-2685";
  const command = `${value} npm test`;
  state.command = command;
  state.fixedGit = true;
  try {
    await runTestCmd({
      command,
      timeoutSeconds: 0.05,
      cwd,
      killGraceMs: 100,
      platform: "linux",
    });
    const warnings = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(warnings).toContain("test command:");
    expect(warnings.includes("did not exit")).toBe(true);
    expect(warnings.includes(value)).toBe(false);
    expect(warnings.includes("npm test")).toBe(false);
  } finally {
    warn.mockRestore();
    state.fixedGit = false;
  }
});

// Requirement: idle drain warning names the test command, not its command line; unique path (issue #2685).
test("an idle drain warning names the test command and omits the command line", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const value = "SYNTHETIC_KEY=synthetic-value-2685";
  const command = `${value} npm test`;
  try {
    vi.useFakeTimers();
    const cwd = await setup();
    state.command = command;
    state.mode = "drain";
    state.fixedGit = true;
    const pending = runTestCmd({
      command,
      timeoutSeconds: 600,
      cwd,
      killGraceMs: 100,
      platform: "linux",
    });
    await vi.waitFor(() => expect(state.child).not.toBeNull());
    state.child.nodeChildProcess.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(3000);
    const run = await pending;
    expect(run.status).toBe("pass");
    const warnings = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(warnings).toContain("test command:");
    expect(warnings.includes("output open")).toBe(true);
    expect(warnings.includes(value)).toBe(false);
    expect(warnings.includes("npm test")).toBe(false);
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
    state.fixedGit = false;
  }
});

// Requirement: exited-child give-up warning names the test command, not its command line; unique path (issue #2685).
test("an exited-child give-up warning names the test command and omits the command line", async () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const value = "SYNTHETIC_KEY=synthetic-value-2685";
  const command = `${value} npm test`;
  try {
    vi.useFakeTimers();
    const cwd = await setup();
    state.command = command;
    state.mode = "drain";
    state.fixedGit = true;
    const pending = runTestCmd({
      command,
      timeoutSeconds: 0.05,
      cwd,
      killGraceMs: 100,
      platform: "linux",
    });
    await vi.waitFor(() => expect(state.child).not.toBeNull());
    // The child exited, but its pipe stays open. The kill grace then gives up on the read.
    state.child.nodeChildProcess.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(200);
    const run = await pending;
    expect(run.status).toBe("timed-out");
    const warnings = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(warnings).toContain("test command:");
    expect(warnings.includes("the child exited")).toBe(true);
    expect(warnings.includes(value)).toBe(false);
    expect(warnings.includes("npm test")).toBe(false);
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
    state.fixedGit = false;
  }
});

// Runs `command` as the setup step or the test step of one trial merge group. Git is answered in
// process, and `run` stands for `runTestCmd`. A setup step before the test step passes with no
// command child.
async function runTrialMergeStep(step, command, run) {
  const root = await trackedTempDir("test-cmd-label-trial-", dirs);
  const gitRunner = async (_file, args) => {
    let stdout = "";
    if (args[0] === "rev-parse") stdout = "head";
    if (args[0] === "worktree" && args[1] === "list") stdout = "worktree /repo\n";
    return { exitCode: 0, stdout, stderr: "", timedOut: false };
  };
  await trialMergeGroupsOf({
    groups: [{ pulls: [11, 12], paths: [] }],
    loops: [11, 12].map((pr) => ({ status: "succeeded", pr })),
    repo: "repo",
    base: "main",
    workTreeRoot: root,
    setupCmd: step === "setup" ? command : "passing-setup",
    setupTimeout: 0.05,
    testCmd: step === "test" ? command : "unrun-test",
    testCmdTimeout: 0.05,
    deps: {
      gitRunner,
      runTestCmd: async (input) =>
        input.command === command ? run(input) : { status: "pass", exitCode: 0, tail: "" },
    },
  });
}

// Requirement: settle and Windows end warnings name the setup or test command, and omit the command
// line (issue #2830, ADR 0352 decision 12).
// Usefulness: follows the label from the trial merge step to the warning text. Not redundant: the
// cases above call `runTestCmd` directly, and none reads the Windows end warning.
test.each([
  ["trial merge setup step", "linux", "setup command", "setup"],
  ["trial merge setup step", "win32", "setup command", "setup"],
  ["trial merge test step", "linux", "test command", "test"],
  ["trial merge test step", "win32", "test command", "test"],
  ["default call", "win32", "test command", null],
])("the warnings of a %s on %s name the %s", async (_name, platform, label, step) => {
  const cwd = await setup();
  const command = "SYNTHETIC_KEY=synthetic-value-2830 npm run distinctive-2830";
  state.command = command;
  state.fixedGit = true;
  endWindowsTurn.mockReset();
  endWindowsTurn.mockRejectedValue(new Error("step-failure-2830"));
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const run = (input) => runTestCmd({ ...input, platform, killGraceMs: 100 });
    if (step === null) await run({ command, timeoutSeconds: 0.05, cwd });
    else await runTrialMergeStep(step, command, run);
    const warnings = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(warnings).toContain(`warn: ${label}: the child did not exit`);
    if (platform === "win32") {
      expect(warnings).toContain(`warn: ${label}: the turn end step failed`);
      expect(endWindowsTurn.mock.calls[0][0]).toMatchObject({ label });
    }
    expect(warnings.includes("synthetic-value-2830")).toBe(false);
    expect(warnings.includes("distinctive-2830")).toBe(false);
  } finally {
    warn.mockRestore();
    state.fixedGit = false;
  }
});

// A helper double of one turn end step under the command pid 4242, with one process for each pid
// warning: 200 is a shell of another MSYS install, 300 survives its end call, 400 denies its pin,
// and 500 has no creation time.
function helperWithEachPidCase() {
  const ticks = (second) => BigInt(second) * 10_000_000n;
  const windows = new Map(
    [
      [4242, process.pid, 1, ""],
      [200, 4242, 2, "C:\\Other\\bin\\sh.exe"],
      [300, 4242, 3, ""],
      [400, 4242, 4, ""],
      [500, 4242, 0, ""],
    ].map(([pid, ppid, second, image]) => [pid, { pid, ppid, created: ticks(second), image }]),
  );
  return {
    windows: async () => windows,
    msys: async () => [],
    pin: async (pid) =>
      pid === 400 ? { state: "denied" } : { state: "held", start: windows.get(pid).created },
    taskkill: async () => 0,
    end: async (pid) => (pid === 300 ? "failed" : "ended"),
    exited: async () => false,
    close: () => {},
  };
}

// Requirement: each Windows end warning of a trial merge setup or test command names that command,
// and no warning holds the command line (issue #2830, ADR 0367 decision 6).
// Usefulness: runs the real turn end step from the trial merge step to its pid warnings. Not
// redundant: the cases above replace the whole step, so no pid warning reaches them.
test.each([
  ["setup", "setup command"],
  ["test", "test command"],
])("the pid warnings of a trial merge %s step name the %s", async (step, label) => {
  await setup();
  const command = "SYNTHETIC_KEY=synthetic-value-2830 npm run distinctive-2830";
  state.command = command;
  state.fixedGit = true;
  const actual = await vi.importActual("../../src/lib/windows-turn-end.mjs");
  endWindowsTurn.mockReset();
  endWindowsTurn.mockImplementation((options) =>
    actual.endWindowsTurn({
      ...options,
      findInstall: () => ({ root: "C:\\Git", ps: "C:\\Git\\usr\\bin\\ps.exe" }),
      openHelper: helperWithEachPidCase,
      record: () => {},
      canonical: async (path) => path,
    }),
  );
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const run = (input) => runTestCmd({ ...input, platform: "win32", killGraceMs: 100 });
    await runTrialMergeStep(step, command, run);
    const warnings = warn.mock.calls.map((c) => c.join(" "));
    const prefix = `[agent-loop] warn: ${label}: `;
    expect(warnings.filter((line) => !line.includes("warn: trial merge "))).toEqual([
      `${prefix}process tree end: may belong to the turn, not ended by its link (process group, no creation time, or a parent that is not held), pids: 500`,
      `${prefix}process tree end: shell of another MSYS install, its commands are not covered, pids: 200`,
      `${prefix}process tree end: pids not ended: 300`,
      `${prefix}process tree end: pids not known to have ended: 400`,
      expect.stringContaining(`${prefix}the child did not exit`),
    ]);
    expect(warnings.join("\n").includes("synthetic-value-2830")).toBe(false);
    expect(warnings.join("\n").includes("distinctive-2830")).toBe(false);
  } finally {
    warn.mockRestore();
    state.fixedGit = false;
  }
});
