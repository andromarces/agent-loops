import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { afterEach, expect, test, vi } from "vite-plus/test";

vi.mock("execa", () => ({ execa: vi.fn() }));

import { execa } from "execa";
import { exec, execBounded } from "../../src/lib/exec.mjs";

afterEach(() => vi.useRealTimers());

// A child that no kill ends: its promise never settles and no exit event arrives.
function stuckChild() {
  const never = new Promise(() => {});
  const subprocess = {
    pid: 4242,
    kill: vi.fn(() => true),
    nodeChildProcess: new EventEmitter(),
    // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
    then: (...callbacks) => never.then(...callbacks),
    catch: (...callbacks) => never.catch(...callbacks),
    finally: (...callbacks) => never.finally(...callbacks),
  };
  execa.mockReturnValue(subprocess);
  return subprocess;
}

// Usefulness: a child that survives the timeout kill (stuck in the kernel) must not hold the call.
// It must not hold the state lock or the lifecycle forever either (issue #1302).
test("exec rejects with timedOut when the child outlives the timeout kill", async () => {
  vi.useFakeTimers();
  stuckChild();
  const outcome = exec("codex", [], { timeout: 5 }).catch((err) => err);
  await vi.advanceTimersByTimeAsync(5_000 + 60_000);
  const failure = await outcome;
  expect(failure.timedOut).toBe(true);
  expect(failure.message).toContain("timed out after 5 seconds");
});

// Usefulness: the bounded runner shares the guarantee, so a stuck probe never hangs a lock acquisition.
test("execBounded resolves with timedOut when the child outlives the timeout kill", async () => {
  vi.useFakeTimers();
  stuckChild();
  const outcome = execBounded("powershell", [], { timeoutMs: 5000 });
  await vi.advanceTimersByTimeAsync(5_000 + 60_000);
  expect((await outcome).timedOut).toBe(true);
});

// Usefulness: a cancel ends the call even when the child ignores the kill.
test("exec rejects with isCanceled when the child outlives the cancel kill", async () => {
  vi.useFakeTimers();
  stuckChild();
  const controller = new AbortController();
  const outcome = exec("codex", [], { signal: controller.signal }).catch((err) => err);
  controller.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await outcome).isCanceled).toBe(true);
});

// Usefulness: a spawn double that returns a plain result, as the CLI tests do, still reaches the caller.
test("exec and execBounded pass a plain spawn result through", async () => {
  execa.mockReturnValue({ exitCode: 0, stdout: "out", stderr: "" });
  expect((await exec("git", [])).stdout).toBe("out");
  expect((await execBounded("git", [], { timeoutMs: 1000 })).stdout).toBe("out");
});

// Usefulness: a pipe that a paused reader has not drained is never cut. An idle open pipe of an
// exited child gets the group kill and the end of the read (review of PR #1306).
test("exec cuts an idle open pipe of an exited child and spares a paused one", async () => {
  vi.useFakeTimers();
  const subprocess = stuckChild();
  const pipe = new Socket();
  subprocess.nodeChildProcess.stdout = pipe;
  pipe.resume();
  pipe.pause();
  const outcome = exec("codex", []);
  subprocess.nodeChildProcess.emit("exit", 0, null);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(subprocess.kill).not.toHaveBeenCalled();
  pipe.resume();
  await vi.advanceTimersByTimeAsync(3000);
  expect(subprocess.kill).toHaveBeenCalledWith("SIGKILL");
  await vi.advanceTimersByTimeAsync(0);
  expect(pipe.readableEnded).toBe(true);
  pipe.destroy();
  outcome.catch(() => {});
});

// The form that execa returns: a native Promise with the subprocess properties on it.
function nativeChild(promise = new Promise(() => {})) {
  const subprocess = Object.assign(promise, {
    pid: 4242,
    kill: vi.fn(() => true),
    nodeChildProcess: new EventEmitter(),
    all: {},
    stdin: {},
    stdout: {},
    stderr: {},
  });
  execa.mockReturnValue(subprocess);
  return subprocess;
}

// Settles the outcome of a real `await`, so a test asserts it and never hangs on it.
function awaited(value) {
  const seen = {};
  void (async () => {
    try {
      seen.result = await value;
    } catch (error) {
      seen.error = error;
    }
  })();
  return seen;
}

// Usefulness: `await` of a native Promise must reach the give-up bound after a timeout (issue #2639).
test("await of execBounded ends at the give-up bound after a timeout", async () => {
  vi.useFakeTimers();
  nativeChild();
  const seen = awaited(execBounded("git", [], { timeoutMs: 5000, killGraceMs: 10 }));
  await vi.advanceTimersByTimeAsync(5010);
  expect(seen.result).toMatchObject({ timedOut: true, isCanceled: false });
});

// Usefulness: the same bound must end a canceled `await`, and it must read as a cancel.
test("await of execBounded ends at the give-up bound after a cancel", async () => {
  vi.useFakeTimers();
  nativeChild();
  const controller = new AbortController();
  const seen = awaited(execBounded("git", [], { signal: controller.signal, killGraceMs: 10 }));
  controller.abort();
  await vi.advanceTimersByTimeAsync(10);
  expect(seen.result).toMatchObject({ isCanceled: true, timedOut: false });
});

// Usefulness: the promise combinators must not bypass the bound.
test("race, all, and resolve of execBounded end at the give-up bound", async () => {
  vi.useFakeTimers();
  nativeChild();
  const value = execBounded("git", [], { timeoutMs: 5000, killGraceMs: 10 });
  // oxlint-disable-next-line unicorn/no-single-promise-in-promise-methods -- each combinator is the subject
  const all = [Promise.race([value]), Promise.all([value]), Promise.resolve(value)];
  const seen = all.map(awaited);
  await vi.advanceTimersByTimeAsync(5010);
  expect(seen.map(({ result }) => [result].flat()[0]?.timedOut)).toEqual([true, true, true]);
});

// Usefulness: a run that ends on its own keeps its result object and the live subprocess members.
test("await of an ended execBounded run keeps its result and the subprocess members", async () => {
  const result = { exitCode: 0, stdout: "out" };
  const subprocess = nativeChild(Promise.resolve(result));
  const members = { ...subprocess };
  const value = execBounded("git", [], { timeoutMs: 1000 });
  expect(await value).toBe(result);
  for (const [name, member] of Object.entries(members)) {
    if (!["then", "catch", "finally"].includes(name)) expect(value[name]).toBe(member);
  }
});

// Usefulness: a rejection of the subprocess stays a rejection with the same error.
test("await of a rejected execBounded run rejects with the same error", async () => {
  const error = new Error("spawn failed");
  nativeChild(Promise.reject(error));
  await expect((async () => await execBounded("git", []))()).rejects.toBe(error);
});
