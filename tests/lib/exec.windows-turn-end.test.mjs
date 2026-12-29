import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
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

// The installed execa, loaded before a test stubs the platform.
const { execa: installedExeca } = await vi.importActual("execa");

const platform = process.platform;
beforeEach(() => Object.defineProperty(process, "platform", { value: "win32" }));
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.useRealTimers();
  vi.clearAllMocks();
});

// A live child that the test ends with `finish`. An abort of `cancelSignal` is visible to the test.
function child() {
  const { promise, resolve, reject } = Promise.withResolvers();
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
  return { state, node, kill, finish, fail: reject };
}

// The text of each warning that the runtime logs during the test.
function warnings() {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  return () => warn.mock.calls.join("\n");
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

// Requirement: a bounded call settles after its step, which execa alone cannot do, and aborts execa after it.
test.each([
  // The step ends the child before execa sees the abort.
  ["cancel", { isCanceled: true, timedOut: false }, { exitCode: 1, isCanceled: false }],
  // The result of execa reports the abort of its own signal as a cancel.
  ["timeout", { isCanceled: false, timedOut: true }, { exitCode: 1, isCanceled: true }],
])("settles a bounded call at its %s after the step ends", async (kind, fields, raw) => {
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

// Requirement: a bounded call canceled at its start gets no step, so no step delays its kill.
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

// Requirement: a `killBound` call keeps `kill` immediate, and the step leaves its result flags alone.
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
  // The flag of a give-up of `settleWithin`, which no trigger of this call replaces.
  finish({ exitCode: 1, timedOut: true });
  expect(await outcome).toMatchObject({ timedOut: true });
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

// A call that is canceled or that times out, on a child that survives each kill. The abort of
// `cancelSignal` arms the force kill after the delay that the call hands to execa. The shape
// "bounded without a timeout" has a cancel alone, and "posix" is a plain POSIX `exec` with no step.
// `timeoutFiresAt` delays the timeout callback of the call, as a busy event loop does.
function survivor(
  shape,
  step,
  { timeout = 5, stdout, forceKillAfterDelay: given, timeoutFiresAt } = {},
) {
  vi.useFakeTimers();
  const events = [];
  const doubles = child();
  // As execa, the call settles only after the root exited and its pipe ended.
  let ended = false;
  const finishEnded = () =>
    ended && doubles.node.exitCode !== null && doubles.finish({ exitCode: 1 });
  if (stdout) {
    doubles.node.stdout = stdout;
    stdout.once("end", () => {
      ended = true;
      finishEnded();
    });
    onTestFinished(() => void stdout.destroy());
  }
  if (step) endWindowsTurn.mockImplementationOnce(() => step(events));
  if (shape === "posix") Object.defineProperty(process, "platform", { value: "linux" });
  const controller = new AbortController();
  const { signal } = controller;
  const fakeSetTimeout = globalThis.setTimeout;
  const late =
    timeoutFiresAt &&
    vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((action, ms, ...args) =>
        fakeSetTimeout(action, ms === timeout * 1000 ? timeoutFiresAt : ms, ...args),
      );
  const call =
    shape === "posix"
      ? exec("claude", [], { signal, timeout }).catch((e) => e)
      : shape === "turn"
        ? turn({ signal, timeout, forceKillAfterDelay: given })
        : bounded({
            signal,
            timeoutMs: shape === "bounded" ? timeout * 1000 : 0,
            forceKillAfterDelay: given,
          });
  late?.mockRestore();
  const run = { ...doubles, events };
  // The root process ends, and the call stays open while a pipe is held.
  run.exit = () => {
    doubles.node.exitCode = 1;
    doubles.node.emit("exit", 1, null);
    finishEnded();
  };
  run.outcome = call.then((result) => {
    events.push("settled");
    run.settledAt = performance.now();
    return result;
  });
  const { cancelSignal, forceKillAfterDelay } = doubles.state.options;
  cancelSignal.addEventListener("abort", () => {
    events.push("kill");
    // As execa: an absent delay and `true` are its 5 s default, and `false` sends no force kill.
    if (forceKillAfterDelay === false) return;
    const delayMs = forceKillAfterDelay === true ? 5000 : (forceKillAfterDelay ?? 5000);
    setTimeout(() => events.push("force kill"), delayMs);
  });
  // Resolves at the time of the trigger.
  run.trigger = async (kind) => {
    if (kind === "cancel") controller.abort();
    else await vi.advanceTimersByTimeAsync(timeout * 1000);
  };
  return run;
}

const stepOf = (ms) => async (events) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  events.push("step ended");
};
const FLAGS = {
  cancel: { isCanceled: true, timedOut: false },
  timeout: { isCanceled: false, timedOut: true },
};

// Requirement: the force kill of a surviving child lands before the call settles, also after a step
// past its deadline or the give-up wait (ADR 0423). The settled call leaves no timer and no exit
// listener.
test.each(
  ["turn", "bounded"].flatMap((shape) =>
    ["timeout", "cancel"].flatMap((kind) => [9000, 11_000].map((ms) => [shape, kind, ms])),
  ),
)("force-kills a %s before it settles, after a %s and a step of %i ms", async (shape, kind, ms) => {
  const call = survivor(shape, stepOf(ms));
  await call.trigger(kind);
  await vi.advanceTimersByTimeAsync(ms + KILL_GRACE_MS);
  expect(call.events).toEqual(["step ended", "kill", "force kill", "settled"]);
  expect(await call.outcome).toMatchObject(FLAGS[kind]);
  expect(vi.getTimerCount()).toBe(0);
  // The child had no exit listener before the call.
  expect(call.node.listenerCount("exit")).toBe(0);
});

// Requirement: a hung, rejected, or thrown step still gets the present kill, the force kill, and a
// settle within the ADR 0423 bound.
test.each(
  [
    ["turn", 15_000],
    ["bounded", 14_000],
  ].flatMap(([shape, stuckMs]) => [
    [shape, "never settles", () => new Promise(() => {}), stuckMs],
    [shape, "rejects", async () => Promise.reject(new Error("broken step")), 10_000],
    [
      shape,
      "throws",
      () => {
        throw new Error("broken step");
      },
      10_000,
    ],
  ]),
)("settles a %s within the bound when its step %s", async (shape, _name, step, boundMs) => {
  const call = survivor(shape, step);
  const at = performance.now();
  await call.trigger("cancel");
  await vi.advanceTimersByTimeAsync(boundMs);
  expect(call.settledAt - at).toBe(boundMs);
  expect(call.events).toEqual(["kill", "force kill", "settled"]);
  expect(await call.outcome).toMatchObject(FLAGS.cancel);
  expect(vi.getTimerCount()).toBe(0);
});

// Requirement: a step within its deadline keeps the give-up time of a turn and a timed bounded
// call, also with a later trigger (ADR 0423).
test.each(
  ["turn", "bounded"].flatMap((shape) => [
    [shape, "cancel", "timeout"],
    [shape, "timeout", "cancel"],
  ]),
)("gives up a %s ten seconds after its %s, with a later %s", async (shape, first, later) => {
  const call = survivor(shape, stepOf(7000));
  await call.trigger(first);
  const at = performance.now();
  await vi.advanceTimersByTimeAsync(1000);
  await call.trigger(later);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(call.settledAt - at).toBe(KILL_GRACE_MS);
  expect(call.events).toEqual(["step ended", "kill", "force kill", "settled"]);
  expect(await call.outcome).toMatchObject(FLAGS[first]);
  expect(vi.getTimerCount()).toBe(0);
});

// Triggers `first`, and `later` one second after it. Returns the time of `first`. The timeout of
// `call` is 1 s.
async function twoTriggers(call, first, later) {
  await call.trigger(first);
  const at = performance.now();
  if (later === "cancel") await vi.advanceTimersByTimeAsync(1000);
  await call.trigger(later);
  return at;
}

const BOTH = { isCanceled: true, timedOut: true };

// Requirement: each trigger keeps its own give-up check of an exited child (ADR 0423). So a reader
// paused at the first check does not delay the cut to the next round.
test.each([
  ["turn", "cancel", "timeout", BOTH],
  ["turn", "timeout", "cancel", FLAGS.timeout],
  ["bounded", "cancel", "timeout", FLAGS.cancel],
  ["bounded", "timeout", "cancel", FLAGS.timeout],
  // The double sets no flag of execa, so the check that cuts the read names the result.
  ["posix", "cancel", "timeout", FLAGS.timeout],
  ["posix", "timeout", "cancel", FLAGS.cancel],
])(
  "cuts the held pipe of a %s paused at the check of its %s, at the check of a later %s",
  async (shape, first, later, flags) => {
    const stdout = new Socket();
    const step = shape === "posix" ? null : stepOf(7000);
    const call = survivor(shape, step, { timeout: 1, stdout });
    const at = await twoTriggers(call, first, later);
    const advanceTo = (ms) => vi.advanceTimersByTimeAsync(at + ms - performance.now());
    await advanceTo(9500);
    call.exit();
    await advanceTo(9900);
    stdout.pause();
    await advanceTo(10_500);
    stdout.resume();
    // Output every 2 s keeps the idle pipe bound from the cut.
    for (let ms = 10_500; ms < 22_000; ms += 2000) {
      await advanceTo(ms);
      if (call.settledAt === undefined) stdout.push("output");
    }
    expect(call.settledAt - at).toBe(11_000);
    expect(await call.outcome).toMatchObject(flags);
  },
);

// Requirement: an exited child gets no deferral, also while its force kill is not yet due (ADR 0423).
test.each(["turn", "bounded"])(
  "cuts the held pipe of an exited %s ten seconds after its cancel, after a late step",
  async (shape) => {
    const call = survivor(shape, stepOf(9000), { stdout: new Socket() });
    await call.trigger("cancel");
    const at = performance.now();
    await vi.advanceTimersByTimeAsync(9500);
    call.exit();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(call.settledAt - at).toBe(KILL_GRACE_MS);
    expect(await call.outcome).toMatchObject(FLAGS.cancel);
  },
);

// Requirement: a root live at the give-up ends the deferral at its exit, with the flags of that
// give-up (ADR 0423).
test.each(["turn", "bounded"])(
  "ends the deferred wait of a %s when its root exits",
  async (shape) => {
    const call = survivor(shape, stepOf(10_000), { stdout: new Socket() });
    await call.trigger("cancel");
    const at = performance.now();
    await vi.advanceTimersByTimeAsync(10_500);
    call.exit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.settledAt - at).toBe(10_500);
    expect(await call.outcome).toMatchObject({ ...FLAGS.cancel, exitCode: undefined });
    expect(vi.getTimerCount()).toBe(0);
  },
);

// Requirement: the root exit ends the wait, also while a process holds a pipe no give-up ends, such
// as an extra descriptor (ADR 0423).
test.each(["turn", "bounded"])(
  "ends the deferred wait of a %s when its root exits and another pipe stays open",
  async (shape) => {
    // With no pipe double, the execa call of the double does not settle at the exit.
    const call = survivor(shape, stepOf(10_000));
    await call.trigger("cancel");
    const at = performance.now();
    await vi.advanceTimersByTimeAsync(10_500);
    call.exit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.settledAt - at).toBe(10_500);
    expect(await call.outcome).toMatchObject({ ...FLAGS.cancel, exitCode: undefined });
    expect(vi.getTimerCount()).toBe(0);
  },
);

// Requirement: a later trigger during the deferral does not change the returned flags (ADR 0423).
test.each([
  ["turn", "cancel", "timeout"],
  ["turn", "timeout", "cancel"],
  ["bounded", "cancel", "timeout"],
  ["bounded", "timeout", "cancel"],
])(
  "ends the deferred wait of a %s for its %s, then a later %s, when its root exits",
  async (shape, first, later) => {
    const call = survivor(shape, stepOf(10_000), { timeout: 1, stdout: new Socket() });
    const at = await twoTriggers(call, first, later);
    await vi.advanceTimersByTimeAsync(at + 10_500 - performance.now());
    call.exit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.settledAt - at).toBe(10_500);
    expect(await call.outcome).toMatchObject({ ...FLAGS[first], exitCode: undefined });
  },
);

// Requirement: a second give-up during the deferral adds no deferral and no settle (ADR 0423).
test.each([
  ["turn", 13_500],
  ["bounded", 12_500],
])("defers the settle of a %s once, to %i ms, for two triggers", async (shape, giveUpMs) => {
  const logged = warnings();
  const call = survivor(shape, stepOf(10_500), { timeout: 1 });
  const at = await twoTriggers(call, "cancel", "timeout");
  await vi.advanceTimersByTimeAsync(at + 11_200 - performance.now());
  // The force kill of the child and one deferred settle timer.
  expect(vi.getTimerCount()).toBe(2);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(call.settledAt - at).toBe(giveUpMs);
  expect(call.events).toEqual(["step ended", "kill", "force kill", "settled"]);
  expect(await call.outcome).toMatchObject(FLAGS.cancel);
  expect(vi.getTimerCount()).toBe(0);
  expect(logged()).toContain("did not exit 10000ms after the cancel");
});

// Requirement: the give-up of a timeout counts from the launch, also when the timeout callback runs
// late (ADR 0423).
test.each(["turn", "bounded"])(
  "gives up a %s 15 s after launch when its 5 s timeout callback runs at 7 s",
  async (shape) => {
    const call = survivor(shape, stepOf(1000), { timeoutFiresAt: 7000 });
    const at = performance.now();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(call.settledAt - at).toBe(15_000);
    expect(await call.outcome).toMatchObject(FLAGS.timeout);
  },
);

// Requirement: a call with no step gets no deferral (ADR 0423). The forced signal skips the step.
test.each(["turn", "bounded"])(
  "gives up a %s with no step ten seconds after its cancel",
  async (shape) => {
    vi.useFakeTimers();
    child();
    const logged = warnings();
    const controller = new AbortController();
    onTestFinished(cancelOnSigInt(controller, { cancelFile: "" }));
    // Only the forced signal of this controller is needed, so no real signal is sent.
    Object.defineProperty(forceCancelSignal(controller.signal), "aborted", { value: true });
    const run = shape === "turn" ? turn : bounded;
    let settledAt;
    const outcome = run({ signal: controller.signal }).then((result) => {
      settledAt = performance.now();
      return result;
    });
    const at = performance.now();
    controller.abort();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settledAt - at).toBe(KILL_GRACE_MS);
    expect(await outcome).toMatchObject(FLAGS.cancel);
    expect(logged()).toContain("did not exit 10000ms after the cancel");
    expect(endWindowsTurn).not.toHaveBeenCalled();
  },
);

// Requirement: the settle leaves an armed force kill its delay and one second after the present kill
// (ADR 0423). With `false` and a step that ends before the give-up, the call settles at the give-up.
test.each([
  ["bounded without a timeout", undefined, 7000, 13_000],
  ["bounded without a timeout", true, 9000, 15_000],
  ["bounded without a timeout", false, 9500, 10_000],
  ["bounded without a timeout", 4000, 9000, 14_000],
  ["turn", true, 9000, 15_000],
  ["turn", false, 9500, 10_000],
])(
  "settles a %s with force-kill delay %s and a step of %i ms at %i ms",
  async (shape, forceKillAfterDelay, stepMs, giveUpMs) => {
    const call = survivor(shape, stepOf(stepMs), { forceKillAfterDelay });
    const at = performance.now();
    await call.trigger("cancel");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(call.settledAt - at).toBe(giveUpMs);
    const forced = forceKillAfterDelay === false ? [] : ["force kill"];
    expect(call.events).toEqual(["step ended", "kill", ...forced, "settled"]);
    expect(await call.outcome).toMatchObject(FLAGS.cancel);
  },
);

// Requirement: a cancel alone hands the force-kill option of the caller to execa, with a step or not.
test.each(
  [
    ["with a step", "setup command"],
    ["with no step", undefined],
  ].flatMap(([name, label]) => [undefined, false, true, 300].map((given) => [name, label, given])),
)("hands execa the force-kill delay of a cancel alone %s: %#", async (_name, label, given) => {
  const { state, finish } = child();
  const outcome = bounded({
    windowsEndLabel: label,
    signal: new AbortController().signal,
    forceKillAfterDelay: given,
  });
  finish({ exitCode: 0 });
  await outcome;
  expect(state.options.forceKillAfterDelay).toBe(given);
});

// Requirement: an exit at 10.5 s leaves the flags of the first trigger, before or after its give-up
// (ADR 0423).
test.each([
  ["turn", "cancel", "timeout", undefined],
  ["turn", "timeout", "cancel", 1],
  ["bounded", "cancel", "timeout", undefined],
  ["bounded", "timeout", "cancel", 1],
])(
  "keeps the flags of a %s with its %s and a later %s, and a root that exits at 10.5 s",
  async (shape, first, later, exitCode) => {
    const call = survivor(shape, stepOf(11_500), { timeout: 1, stdout: new Socket() });
    const launched = performance.now();
    await twoTriggers(call, first, later);
    await vi.advanceTimersByTimeAsync(launched + 10_500 - performance.now());
    call.exit();
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await call.outcome;
    expect(outcome).toMatchObject(FLAGS[first]);
    // Only a cancel first gives up before the exit, so a timeout first reads the exit code.
    expect(outcome.exitCode).toBe(exitCode);
  },
);

// Requirement: a deferred call reads no output after its give-up (ADR 0423).
test.each(["turn", "bounded"])("ends the read of a deferred %s at its give-up", async (shape) => {
  const stdout = new Socket();
  const call = survivor(shape, stepOf(10_500), { stdout });
  await call.trigger("cancel");
  await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
  expect(stdout.destroyed).toBe(true);
  expect(call.settledAt).toBeUndefined();
  await vi.advanceTimersByTimeAsync(20_000);
  await call.outcome;
});

// Requirement: a rejection of execa during a deferral does not replace the returned flags (ADR
// 0423). A caller can pass `reject` to a bounded call.
test("keeps the flags of a deferred bounded call whose execa call then rejects", async () => {
  const call = survivor("bounded", stepOf(10_500));
  await call.trigger("cancel");
  await vi.advanceTimersByTimeAsync(10_200);
  call.fail(new Error("late failure"));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await call.outcome).toMatchObject({ ...FLAGS.cancel, exitCode: undefined });
});

// Requirement: a `killBound` call sends its own kill, so its settle waits for no force kill. It
// settles at the give-up, or at the end of a later step, after that kill (ADR 0423).
test.each(
  [
    ["SIGKILL", undefined],
    ["SIGTERM", 1600],
  ].flatMap(([killSignal, delayMs]) =>
    [
      [7000, 10_000],
      [9000, 10_000],
      [10_500, 10_500],
    ].map(([stepMs, settleMs]) => [killSignal, stepMs, settleMs, delayMs]),
  ),
)(
  "settles a killBound call with %s and a step of %i ms at %i ms",
  async (killSignal, stepMs, settleMs, forceKillAfterDelay) => {
    vi.useFakeTimers();
    const events = [];
    const { kill } = child();
    kill.mockImplementation(() => events.push("kill") > 0);
    endWindowsTurn.mockImplementationOnce(() => stepOf(stepMs)(events));
    const controller = new AbortController();
    const call = bounded({ killBound: { signal: controller.signal }, forceKillAfterDelay });
    let settledAt;
    void call.then(() => {
      events.push("settled");
      settledAt = performance.now();
    });
    const at = performance.now();
    controller.abort();
    call.killAfterStep(killSignal);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(kill.mock.calls).toEqual([[killSignal]]);
    expect(events).toEqual(["step ended", "kill", "settled"]);
    expect(settledAt - at).toBe(settleMs);
  },
);

// Requirement: a child that ends while the step still runs leaves no runtime timer after the call
// settles.
test("arms no settle timer after a bounded call settled during its step", async () => {
  const call = survivor("bounded", stepOf(11_000));
  await call.trigger("cancel");
  await vi.advanceTimersByTimeAsync(10_500);
  call.finish({ exitCode: 1 });
  await vi.advanceTimersByTimeAsync(500);
  await call.outcome;
  // The force kill of the double stays armed. The double holds no execa controller to disarm it.
  expect(vi.getTimerCount()).toBe(1);
});

// A shell with no process for the installed execa. `end` leaves its output held until `close`.
function shell(pid) {
  const node = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdin: new Writable({ write: (_chunk, _encoding, done) => done() }),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  node.stdio = [node.stdin, node.stdout, node.stderr];
  node.close = () => {
    node.stdout.end();
    node.stderr.end();
  };
  node.end = (exitCode, signalCode = null) => {
    if (node.exitCode !== null || node.signalCode !== null) return false;
    Object.assign(node, { exitCode, signalCode });
    node.stdin.end();
    node.emit("exit", exitCode, signalCode);
    return true;
  };
  node.kill = () => node.end(1);
  return node;
}

const SHELL_EVENTS = {
  "exit 0": (node) => node.end(0),
  "exit 7": (node) => node.end(7),
  signal: (node) => node.end(null, "SIGSEGV"),
  close: (node) => node.close(),
  fail: (node) => {
    node.exitCode = -2;
    node.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    node.stdin.end();
    node.close();
  },
};
const TIMED_OUT = { timedOut: true, isCanceled: false };
const CANCELED = { timedOut: false, isCanceled: true };
const NEITHER = { timedOut: false, isCanceled: false };

// Requirement: a setup command reports the flags, exit code, and stderr of execa for each event order.
test.each([
  [["exit 0", "timeout"], TIMED_OUT, 0],
  [["exit 0", "cancel"], CANCELED, 0],
  [["exit 7", "timeout"], NEITHER, 7],
  [["exit 7", "cancel"], NEITHER, 7],
  [["signal", "timeout"], NEITHER, undefined],
  [["signal", "cancel"], NEITHER, undefined],
  [["exit 0", "cancel", "timeout"], CANCELED, 0],
  [["exit 0", "timeout", "cancel"], TIMED_OUT, 0],
  [["exit 0", "close", "cancel"], NEITHER, 0],
  [["exit 7", "close", "timeout"], NEITHER, 7],
  [["timeout"], TIMED_OUT, 1],
  [["cancel"], CANCELED, 1],
  [["cancel", "timeout"], CANCELED, 1],
  [["timeout", "cancel"], TIMED_OUT, 1],
  [["fail", "timeout"], NEITHER, undefined],
  [["fail", "cancel"], NEITHER, undefined],
  [["cancel", "fail"], CANCELED, undefined],
])("reports %j of a bounded call as execa alone does", async (events, flags, exitCode) => {
  // A failed start has no pid. Each other pid is a large test value.
  const failed = events.includes("fail");
  const shells = [];
  const { spawn } = childProcess;
  childProcess.spawn = () => {
    shells.push(shell(failed ? undefined : 2 ** 31 - 1 - shells.length));
    return shells.at(-1);
  };
  syncBuiltinESMExports();
  execa.mockImplementation((...args) => installedExeca(...args));
  // The step ends the tree of a live shell with exit code 1, as `taskkill` does, and returns later.
  endWindowsTurn.mockImplementation(async ({ rootPid }) => {
    shells.find((node) => node.pid === rootPid)?.end(1);
    await delay(10);
  });
  onTestFinished(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
    execa.mockReset();
    endWindowsTurn.mockReset();
  });
  const controller = new AbortController();
  const timeoutMs = events.includes("timeout") ? 200 : 60_000;
  // One call with no label, which is the plain path of execa, and one call with the step.
  const calls = [undefined, "setup command"].map((windowsEndLabel) => {
    const call = execBounded("cmd.exe", [], {
      windowsEndLabel,
      timeoutMs,
      signal: controller.signal,
      // The kill of execa then reaches the shell alone, and no pid.
      killDescendants: false,
      stripFinalNewline: false,
    });
    if (!failed) {
      shells.at(-1).emit("spawn");
      shells.at(-1).stderr.write("partial\n");
    }
    return call;
  });
  for (const event of events) {
    if (event === "cancel") controller.abort();
    else if (event === "timeout") await delay(timeoutMs + 50);
    else shells.forEach(SHELL_EVENTS[event]);
    await delay(10);
  }
  shells.forEach((node) => node.close());
  const [plain, stepped] = (await Promise.all(calls)).map((result) => ({
    timedOut: result.timedOut,
    isCanceled: result.isCanceled,
    exitCode: result.exitCode,
    stderr: result.stderr,
  }));
  expect(plain).toMatchObject({ ...flags, exitCode });
  expect(stepped).toEqual(plain);
});
