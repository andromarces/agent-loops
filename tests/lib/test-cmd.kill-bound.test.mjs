import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { trackedTempDir } from "../fs-helpers.mjs";

// The mocked child never exits after the runtime kill, so only the kill bound can settle the run
// (issue #1307). Git reads still go to the real execa, so the snapshots run against a real repo.
const state = vi.hoisted(() => ({
  mode: "stuck",
  child: null,
  command: "stuck-command",
  fixedGit: false,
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
    const child = {
      pid: 4242,
      kill: vi.fn(() => true),
      all: new EventEmitter(),
      nodeChildProcess: new EventEmitter(),
      // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
      then: (...callbacks) => never.then(...callbacks),
      catch: (...callbacks) => never.catch(...callbacks),
      finally: (...callbacks) => never.finally(...callbacks),
    };
    state.child = child;
    return child;
  };
  return {
    execa: vi.fn((command, args, options) =>
      command === state.command
        ? state.mode === "quick"
          ? settled(0)
          : stuck()
        : state.fixedGit && command === "git"
          ? settled(0)
          : actual.execa(command, args, options),
    ),
  };
});

import { PROCESS_END_LOG_ENV, readProcessEnds } from "../../src/lib/process-end-log.mjs";
import { runTestCmd } from "../../src/lib/test-cmd.mjs";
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
  // The record is Windows-only, so the case asserts it on every OS with the same stub the POSIX
  // case uses. Git returns the fixed result, and the command child is mocked, so the stubbed
  // platform starts no taskkill and no other process.
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  state.fixedGit = true;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await runTestCmd({ command: "stuck-command", timeoutSeconds: 0.05, cwd, killGraceMs: 100 });
    const entries = readProcessEnds({
      since: Date.now() - 60_000,
      until: Date.now() + 1000,
      limit: 4,
    });
    expect(entries).toContainEqual(expect.objectContaining({ pid: 4242, status: "requested" }));
  } finally {
    Object.defineProperty(process, "platform", platform);
    state.fixedGit = false;
    if (saved === undefined) delete process.env[PROCESS_END_LOG_ENV];
    else process.env[PROCESS_END_LOG_ENV] = saved;
  }
});

// Usefulness: the record is Windows-only, so a POSIX timeout kill writes nothing and keeps main's
// behavior. Not redundant: the record test above runs on the real platform, and POSIX is the path
// the guard excludes. In-process: the platform is stubbed, the command child is mocked, and Git
// returns a fixed settled result.
test("a POSIX timeout kill writes no record", async () => {
  const cwd = await setup();
  const dir = await trackedTempDir("test-cmd-record-posix-", dirs);
  const saved = process.env[PROCESS_END_LOG_ENV];
  process.env[PROCESS_END_LOG_ENV] = join(dir, "kills.log");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  state.fixedGit = true;
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    await runTestCmd({ command: "stuck-command", timeoutSeconds: 0.05, cwd, killGraceMs: 100 });
    expect(
      readProcessEnds({ since: Date.now() - 60_000, until: Date.now() + 1000, limit: 4 }),
    ).toEqual([]);
  } finally {
    Object.defineProperty(process, "platform", platform);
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
