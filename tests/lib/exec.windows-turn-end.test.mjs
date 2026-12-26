import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vite-plus/test";

vi.mock("execa", () => ({ execa: vi.fn() }));
vi.mock("../../src/lib/windows-turn-end.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  endWindowsTurn: vi.fn(),
}));

import { execa } from "execa";
import { exec, execBounded, KILL_GRACE_MS } from "../../src/lib/exec.mjs";
import { cancelOnSigInt, forceCancelSignal, ownForceCancel } from "../../src/lib/sigint.mjs";
import { endWindowsTurn, TURN_END_DEADLINE_MS } from "../../src/lib/windows-turn-end.mjs";

const platform = process.platform;
beforeEach(() => Object.defineProperty(process, "platform", { value: "win32" }));
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.useRealTimers();
  vi.clearAllMocks();
});

// A live child that the test ends with `finish`. An abort of `cancelSignal` is visible to the test.
function child() {
  const { promise, resolve } = Promise.withResolvers();
  const node = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const state = { aborted: false };
  const kill = vi.fn(() => true);
  execa.mockImplementation((_command, _args, options) => {
    options.cancelSignal?.addEventListener("abort", () => (state.aborted = true));
    state.options = options;
    return {
      pid: 4242,
      kill,
      nodeChildProcess: node,
      // oxlint-disable-next-line unicorn/no-thenable -- execa returns a thenable subprocess
      then: (...callbacks) => promise.then(...callbacks),
    };
  });
  const finish = (result) => {
    node.exitCode = result.exitCode;
    resolve({ stdout: "", stderr: "", ...result });
  };
  // A failed assertion leaves no unsettled child, which the exit handler of the runtime would end by
  // its pid.
  onTestFinished(() => finish({ exitCode: 1 }));
  return { state, node, kill, finish };
}

const turn = (options) => exec("claude", [], { windowsTurnEnd: true, ...options }).catch((e) => e);

// Usefulness: a turn with no cancel and no timeout pays nothing.
test("runs no step for a turn that ends on its own", async () => {
  const { finish } = child();
  const outcome = turn({ signal: new AbortController().signal, timeout: 60 });
  finish({ exitCode: 0 });
  await outcome;
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Usefulness: the classification comes from the trigger, also when the step ends the child with a
// plain exit code before execa sees the abort, and exec waits for the step.
test.each([
  ["cancel", { isCanceled: true, timedOut: false }, "claude was canceled."],
  ["timeout", { isCanceled: false, timedOut: true }, "claude timed out after 5 seconds."],
])("reports a %s from the trigger after the step ends", async (kind, fields, message) => {
  vi.useFakeTimers();
  const { state, finish } = child();
  const step = Promise.withResolvers();
  endWindowsTurn.mockReturnValue(step.promise);
  onTestFinished(() => step.resolve());
  const controller = new AbortController();
  let settled = false;
  const outcome = turn({ signal: controller.signal, timeout: 5 }).finally(() => (settled = true));
  if (kind === "cancel") controller.abort();
  else await vi.advanceTimersByTimeAsync(5000);
  expect(state.aborted).toBe(false);
  finish({ exitCode: 0 });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  step.resolve();
  const error = await outcome;
  expect(state.aborted).toBe(true);
  expect(error).toMatchObject(fields);
  expect(error.message).toContain(message);
  expect(endWindowsTurn).toHaveBeenCalledOnce();
});

// Usefulness: a console close aborts after its kill pass, and must not start a step there.
test("takes the present kill at once when the forced signal is aborted", async () => {
  const { state, finish } = child();
  const controller = new AbortController();
  const remove = cancelOnSigInt(controller, { cancelFile: "" });
  onTestFinished(() => remove());
  // Only the forced signal of this controller is needed, so no real signal is sent.
  const force = forceCancelSignal(controller.signal);
  Object.defineProperty(force, "aborted", { value: true });
  const outcome = turn({ signal: controller.signal });
  controller.abort();
  expect(state.aborted).toBe(true);
  finish({ exitCode: 1 });
  expect((await outcome).isCanceled).toBe(true);
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Usefulness: an exited child can leave a reused pid, so it gets no step.
test("runs no step for a child that already ended at the trigger", async () => {
  const { node, finish } = child();
  const controller = new AbortController();
  const outcome = turn({ signal: controller.signal });
  node.exitCode = 0;
  controller.abort();
  finish({ exitCode: 0 });
  await outcome;
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Usefulness: the POSIX path already rejects these before a child starts; Windows now owns the
// trigger too and keeps the same error.
test("rejects a bad timeout before the child starts", async () => {
  await expect(
    exec("claude", [], { windowsTurnEnd: true, timeout: 1.5e7 + 0.0001 }),
  ).rejects.toThrow("`timeout`");
  expect(execa).not.toHaveBeenCalled();
});

// Usefulness: a timeout stays a timeout when the child ended but another process holds its output.
test("reports a timeout without a step for a child that already ended", async () => {
  vi.useFakeTimers();
  const { node, finish } = child();
  const outcome = turn({ timeout: 5 });
  node.exitCode = 0;
  await vi.advanceTimersByTimeAsync(5000);
  finish({ exitCode: 0 });
  expect(await outcome).toMatchObject({ timedOut: true, isCanceled: false });
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Usefulness: the force kill that follows a full step must still land before the call gives up.
test("fits the force-kill delay after a full step inside the give-up bound", async () => {
  const first = child();
  const own = turn({ signal: new AbortController().signal });
  first.finish({ exitCode: 0 });
  await own;
  expect(TURN_END_DEADLINE_MS + first.state.options.forceKillAfterDelay).toBeLessThan(
    KILL_GRACE_MS,
  );
  const second = child();
  const caller = turn({ signal: new AbortController().signal, forceKillAfterDelay: 100 });
  second.finish({ exitCode: 0 });
  await caller;
  expect(second.state.options.forceKillAfterDelay).toBe(100);
});

// Usefulness: the child of a call that is canceled already must do no work while a step reads.
test("runs no step when the signal is aborted at the start", async () => {
  const { state, finish } = child();
  const controller = new AbortController();
  controller.abort();
  const outcome = turn({ signal: controller.signal });
  expect(state.options.cancelSignal.aborted).toBe(true);
  finish({ exitCode: 1, isCanceled: true });
  expect((await outcome).isCanceled).toBe(true);
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Usefulness: execa rejects a `null` delay, so the default of the step must not replace it.
test.each(["win32", "linux"])("hands a null forceKillAfterDelay to execa on %s", async (host) => {
  Object.defineProperty(process, "platform", { value: host });
  const { state, finish } = child();
  const outcome = turn({ signal: new AbortController().signal, forceKillAfterDelay: null });
  finish({ exitCode: 0 });
  await outcome;
  expect(state.options.forceKillAfterDelay).toBeNull();
});

// The options that turn the step on for a bounded call with its own timeout and cancel (ADR 0367).
const bounded = (options) =>
  execBounded("cmd.exe", [], { windowsEndLabel: "setup command", ...options });

// Requirement: a bounded call names its result by the trigger and settles after the step, which execa alone cannot do.
test.each([
  // The step ends the child before execa sees the abort.
  ["cancel", { isCanceled: true, timedOut: false }, { exitCode: 1, isCanceled: false }],
  // The result of execa reports the abort of its own signal as a cancel.
  ["timeout", { isCanceled: false, timedOut: true }, { exitCode: 1, isCanceled: true }],
])("classifies a bounded call by its %s after the step ends", async (kind, fields, raw) => {
  vi.useFakeTimers();
  const { state, finish } = child();
  const step = Promise.withResolvers();
  endWindowsTurn.mockReturnValue(step.promise);
  onTestFinished(() => step.resolve());
  const controller = new AbortController();
  let settled = false;
  const outcome = bounded({ timeoutMs: 5000, signal: controller.signal }).then((result) => {
    settled = true;
    return result;
  });
  expect(state.options.timeout).toBeUndefined();
  if (kind === "cancel") controller.abort();
  else await vi.advanceTimersByTimeAsync(5000);
  expect(state.aborted).toBe(false);
  finish({ timedOut: false, ...raw });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  step.resolve();
  expect(await outcome).toMatchObject(fields);
  expect(state.aborted).toBe(true);
  expect(endWindowsTurn).toHaveBeenCalledOnce();
  expect(endWindowsTurn.mock.calls[0][0]).toMatchObject({ rootPid: 4242, label: "setup command" });
});

// Requirement: a command that ends on its own pays nothing, and the settle bounds clear only their own timers.
test("leaves no timer or step after a bounded call that ends on its own", async () => {
  vi.useFakeTimers();
  const { finish } = child();
  const outcome = bounded({ timeoutMs: 60_000, signal: new AbortController().signal });
  finish({ exitCode: 0 });
  await vi.advanceTimersByTimeAsync(0);
  await outcome;
  expect(vi.getTimerCount()).toBe(0);
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Requirement: the force kill after a full step lands inside the give-up bound, for a bounded call.
test("fits the bounded force-kill delay after a full step inside the give-up bound", async () => {
  const { state, finish } = child();
  const outcome = bounded({ timeoutMs: 60_000 });
  finish({ exitCode: 0 });
  await outcome;
  expect(TURN_END_DEADLINE_MS + state.options.forceKillAfterDelay).toBeLessThan(KILL_GRACE_MS);
});

// Requirement: only the opt-in on Windows changes a call, so other callers and POSIX keep the triggers of execa.
test.each([
  ["no label", { windowsEndLabel: undefined }],
  ["linux", { platform: "linux" }],
])("leaves the triggers to execa with %s", async (_name, options) => {
  const { state, finish } = child();
  const controller = new AbortController();
  const outcome = bounded({ timeoutMs: 5000, signal: controller.signal, ...options });
  controller.abort();
  finish({ exitCode: 1, isCanceled: true });
  await outcome;
  expect(state.options).toMatchObject({ timeout: 5000, cancelSignal: controller.signal });
  expect(state.options).not.toHaveProperty("windowsEndLabel");
  expect(state.options).not.toHaveProperty("platform");
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Requirement: an exited child or a forced cancel takes the present kill at once, with no step.
test.each([
  ["a child that already ended", ({ node }) => (node.exitCode = 0), false],
  ["an aborted forced signal", () => {}, true],
])("takes the present kill of a bounded call at once for %s", async (_name, arrange, forced) => {
  const doubles = child();
  const controller = new AbortController();
  onTestFinished(cancelOnSigInt(controller, { cancelFile: "" }));
  if (forced) {
    Object.defineProperty(forceCancelSignal(controller.signal), "aborted", { value: true });
  }
  const outcome = bounded({ signal: controller.signal });
  arrange(doubles);
  controller.abort();
  expect(doubles.state.aborted).toBe(true);
  doubles.finish({ exitCode: 1 });
  await outcome;
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Requirement: a bounded call canceled at its start gets no step, so its child does no work meanwhile.
test("hands a bounded call with an aborted signal to execa", async () => {
  const { state, finish } = child();
  const controller = new AbortController();
  controller.abort();
  const outcome = bounded({ timeoutMs: 5000, signal: controller.signal });
  expect(state.options).toMatchObject({ timeout: 5000, cancelSignal: controller.signal });
  finish({ exitCode: 1, isCanceled: true });
  await outcome;
  expect(endWindowsTurn).not.toHaveBeenCalled();
});

// Requirement: a bounded call that owns the triggers keeps the option refusal of execa.
test.each([
  [{ timeoutMs: 0.5 }, "`timeout`"],
  [{ signal: {} }, "`cancelSignal`"],
])("rejects the bad bounded option %o before the child starts", (options, message) => {
  expect(() => bounded(options)).toThrow(message);
  expect(execa).not.toHaveBeenCalled();
});

// Requirement: forced cleanup calls `kill` itself, so no step delays or swallows that kill.
test("keeps `kill` immediate beside the step of a `killBound` call", async () => {
  const { kill, finish } = child();
  const step = Promise.withResolvers();
  endWindowsTurn.mockReturnValueOnce(step.promise);
  onTestFinished(() => step.resolve());
  const outcome = bounded({ killBound: { timeoutMs: 60_000 } });
  outcome.kill();
  expect(kill.mock.calls).toEqual([[]]);
  expect(endWindowsTurn).not.toHaveBeenCalled();
  outcome.killAfterStep("SIGKILL");
  expect(kill.mock.calls).toEqual([[]]);
  outcome.kill("SIGTERM");
  expect(kill.mock.calls).toEqual([[], ["SIGTERM"]]);
  step.resolve();
  finish({ exitCode: 1 });
  await outcome;
  expect(kill.mock.calls).toEqual([[], ["SIGTERM"], ["SIGKILL"]]);
});

// Requirement: a forced cancel during the step of a bounded call ends the step, so the kill runs at once.
test("runs the bounded kill at once when the forced signal aborts during the step", async () => {
  const { state, finish } = child();
  const controller = new AbortController();
  const force = ownForceCancel(controller.signal);
  endWindowsTurn.mockImplementationOnce(
    ({ forceSignal }) =>
      new Promise((resolve) => forceSignal?.addEventListener("abort", () => resolve())),
  );
  const outcome = bounded({ signal: controller.signal });
  controller.abort();
  expect(state.aborted).toBe(false);
  force();
  await new Promise((resolve) => setImmediate(resolve));
  expect(state.aborted).toBe(true);
  finish({ exitCode: 1 });
  await outcome;
});

// Requirement: the first trigger of a bounded call decides its result, for a live and an exited child.
test.each([
  ["live", "cancel", { isCanceled: true, timedOut: false }],
  ["live", "timeout", { isCanceled: false, timedOut: true }],
  ["exited", "cancel", { isCanceled: true, timedOut: false }],
  ["exited", "timeout", { isCanceled: false, timedOut: true }],
])(
  "names a bounded call of the %s child by its first trigger, a %s",
  async (life, first, fields) => {
    vi.useFakeTimers();
    const { node, finish } = child();
    endWindowsTurn.mockResolvedValueOnce();
    if (life === "exited") node.exitCode = 0;
    const controller = new AbortController();
    const outcome = bounded({ timeoutMs: 5000, signal: controller.signal });
    if (first === "cancel") controller.abort();
    await vi.advanceTimersByTimeAsync(5000);
    controller.abort();
    finish({ exitCode: 0, timedOut: false, isCanceled: false });
    expect(await outcome).toMatchObject(fields);
  },
);
