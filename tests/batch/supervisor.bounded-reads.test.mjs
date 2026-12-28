import { getEventListeners } from "node:events";
import { join } from "node:path";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { beforeAll, describe, expect, test, vi } from "vite-plus/test";
import {
  batchPaths,
  readLoop,
  readManifest,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
import { newBatchId, runBatch } from "../../src/batch/supervisor.mjs";
import { removePath } from "../fs-helpers.mjs";
import { pollUntil, within } from "../wait-helpers.mjs";
import {
  batchRepo,
  childDouble,
  deferred,
  fakeGh,
  fakeGitDeps,
  noNotify,
  preparedFor,
  SUMMARY,
  waitForLaunch,
  waitPrepared,
  valueAfter,
} from "./supervisor-helpers.mjs";

// A test arms one checkpoint write failure by file suffix. Every other write runs as before.
const checkpointWrite = vi.hoisted(() => ({ suffix: null, error: null, fired: false }));

vi.mock("../../src/lib/atomic-write.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    writeFileAtomic: async (file, text, options) => {
      const armed = checkpointWrite.suffix;
      if (!checkpointWrite.fired && armed !== null && String(file).endsWith(armed)) {
        checkpointWrite.fired = true;
        throw checkpointWrite.error;
      }
      return actual.writeFileAtomic(file, text, options);
    },
  };
});

function failCheckpointWrite(suffix, error) {
  checkpointWrite.suffix = suffix;
  checkpointWrite.error = error;
  checkpointWrite.fired = false;
}

describe("bounded batch reads", () => {
  let prepared;
  beforeAll(async () => {
    prepared = await preparedFor(await batchRepo(), [1]);
  });

  const runsRootFor = (name) => join(prepared.workTreeRoot, `runs-${name}`);
  const replyOnAbort =
    (reply) =>
    (args, cwd, options = {}) =>
      new Promise((resolve) => {
        const end = () => resolve(reply);
        if (options.signal?.aborted) end();
        else options.signal?.addEventListener("abort", end, { once: true });
      });

  // Usefulness: a gh read that never returns ends at the bound, so the batch cannot hang.
  test("a gh read that never returns ends at the bound", async () => {
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot: runsRootFor("bound"),
      gh: replyOnAbort({ status: null, stdout: "", stderr: "", timedOut: true }),
      deps: { notifier: noNotify, installSignal: false, ghTimeoutMs: 20 },
    });
    expect(exitCode).toBe(0);
    expect(summary.loops[0].skipReason).toBe("eligibility-unverified");
    expect(summary.loops[0].reason).toContain("timed out after 20ms");
  });

  // Two polls of a test body and three cleanup waits sum to 12 s. The runner ends a test at 15 s.
  const pollMs = 3000;
  const cleanupMs = 2000;

  // Runs one batch with a held child and calls `during` while that child runs. `holdSpawn` calls it
  // while the child is still in its spawn, until `release` runs. A live child that gets a cancel
  // runs the `canceled` double, which writes its transcript, and then ends. The `finally` also ends
  // the batch after a failed assertion. Each of its waits has a bound, so none hides that failure.
  const runWithHeldChild = async (name, platform, during, options = {}) => {
    const { holdSpawn = false, batch, canceled } = options;
    const one = batch ?? { ...prepared, id: newBatchId() };
    const stops = [];
    const exited = deferred();
    const settled = deferred();
    const spawnGate = deferred();
    let spawning = false;
    if (!holdSpawn) spawnGate.resolve();
    let ended = false;
    let canceledWrite;
    const spawn = async (launch) => {
      spawning = true;
      await spawnGate.promise;
      return {
        pid: process.pid,
        startTime: null,
        done: exited.promise,
        kill: (signal) => {
          stops.push(signal);
          // A child that has ended writes no transcript.
          if (ended || canceled === undefined) return;
          canceledWrite = canceled.spawn(launch).then(() => exited.resolve({ exitCode: 130 }));
        },
        hardKill: () => {
          ended = true;
          stops.push("SIGKILL");
          exited.resolve({ exitCode: 130 });
        },
        close: () => {},
      };
    };
    const sighup = process.listeners("SIGHUP");
    const added = () => process.listeners("SIGHUP").filter((entry) => !sighup.includes(entry));
    const runsRoot = runsRootFor(name);
    const run = runBatch({
      prepared: one,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        platform,
        unlinkLoopLock: async (release) => {
          await release();
          settled.resolve();
        },
      },
    });
    let overdue = null;
    const bounded = (wait, label) =>
      within(wait, cleanupMs, label).catch((err) => (overdue ??= err));
    try {
      // The child is registered before its PID checkpoint is written.
      await pollUntil(
        async () =>
          holdSpawn
            ? spawning || undefined
            : ((await readLoop(runsRoot, one.id, 1))?.pid ?? undefined),
        pollMs,
      );
      await during(stops, {
        // Only the batch listeners run, so no listener of the test runner sees the event.
        close: () => {
          for (const listener of added()) listener("SIGHUP");
        },
        release: () => spawnGate.resolve(),
      });
    } finally {
      spawnGate.resolve();
      // A canceled child ends after its transcript write, or when that wait passes its bound.
      await bounded(
        canceledWrite?.catch(() => {}),
        "the canceled write",
      );
      ended = true;
      exited.resolve({ exitCode: 0 });
      // The assertion error of `during` stays the failure of the test.
      await bounded(
        run.catch(() => {}),
        "the batch run",
      );
      // A hard stop returns `run` before the child settles. The loop lock release ends that work.
      await bounded(settled.promise, "the child settlement");
    }
    expect(overdue).toBeNull();
    expect(added()).toEqual([]);
    return run;
  };

  // Usefulness: issue #2664, Ctrl+Break on Windows acts as the first and second Ctrl+C of a batch.
  test("SIGBREAK on Windows acts as the first and second SIGINT of a batch", async () => {
    const before = process.listenerCount("SIGBREAK");
    const { exitCode, summary } = await runWithHeldChild("break", "win32", (stops) => {
      process.emit("SIGBREAK");
      expect(stops).toEqual(["SIGINT"]);
      process.emit("SIGBREAK");
      expect(stops).toEqual(["SIGINT", "SIGKILL"]);
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(process.listenerCount("SIGBREAK")).toBe(before);
  });

  // Usefulness: issue #2664, a console close on Windows makes a kill attempt per child tree at once.
  test("a console close on Windows acts as both SIGINT presses of a batch", async () => {
    const { exitCode, summary } = await runWithHeldChild("close", "win32", (stops, { close }) => {
      close();
      expect(stops).toEqual(["SIGINT", "SIGKILL"]);
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
  });

  // Usefulness: issue #2664, a late child at a close gets a graceful cancel and no hard kill.
  test("a close during a child spawn cancels the late child and a resume continues it", async () => {
    const one = { ...prepared, id: newBatchId() };
    let sent;
    const { exitCode, summary } = await runWithHeldChild(
      "close-spawn",
      "win32",
      async (stops, { close, release }) => {
        sent = stops;
        close();
        expect(stops).toEqual([]);
        release();
        await pollUntil(() => (stops.length > 0 ? true : undefined), pollMs);
      },
      { holdSpawn: true, batch: one, canceled: childDouble({ exitCode: 130 }) },
    );
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    const next = childDouble();
    const resumed = await runBatch({
      prepared: { ...one, resume: true },
      runsRoot: runsRootFor("close-spawn"),
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn: next.spawn, installSignal: false },
    });
    expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded" });
    expect(next.calls[0].args).toContain("--continue-from");
    expect(sent).toEqual(["SIGINT"]);
  });

  // Usefulness: issue #2664, a resumed batch handles a console close as a started one does.
  test("a console close ends a resumed batch as interrupted", async () => {
    const one = { ...prepared, id: newBatchId() };
    const first = childDouble({ hold: true });
    const abort = new AbortController();
    const started = runBatch({
      prepared: one,
      runsRoot: runsRootFor("close-resume"),
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: first.spawn,
        installSignal: false,
        signal: abort.signal,
      },
    });
    await waitForLaunch(first);
    abort.abort();
    await started;
    const { exitCode, summary } = await runWithHeldChild(
      "close-resume",
      "win32",
      (stops, { close }) => {
        close();
        expect(stops).toEqual(["SIGINT", "SIGKILL"]);
      },
      { batch: { ...one, resume: true } },
    );
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
  });

  // Usefulness: issue #2664, a batch on POSIX registers no listener beyond SIGINT.
  test.each(["linux", "darwin"])("a batch on %s registers no console listener", async (name) => {
    const counts = () => ["SIGBREAK", "SIGHUP"].map((signal) => process.listenerCount(signal));
    const before = counts();
    await runWithHeldChild(`no-console-${name}`, name, () => {
      expect(counts()).toEqual(before);
    });
  });

  // Usefulness: a refused preflight removes its SIGINT and abort listeners.
  test("a refused preflight removes its listeners", async () => {
    const signal = new AbortController().signal;
    const before = process.listenerCount("SIGINT");
    const { exitCode } = await runBatch({
      prepared,
      runsRoot: runsRootFor("listeners-refused"),
      gh: replyOnAbort({ status: null, stdout: "", stderr: "", timedOut: true }),
      deps: { notifier: noNotify, ghTimeoutMs: 20, signal },
    });
    expect(exitCode).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  // Usefulness: an already-aborted run signal ends the batch interrupted with exit 130.
  test("an already-aborted run signal ends the batch interrupted", async () => {
    const abort = new AbortController();
    abort.abort(new Error("stopped before preflight"));
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot: runsRootFor("aborted-before"),
      gh: replyOnAbort({ status: 0, stdout: JSON.stringify({ number: 1 }), stderr: "" }),
      deps: { notifier: noNotify, installSignal: false, signal: abort.signal },
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
  });

  // Usefulness: an abort during a hung preflight read ends interrupted with exit 130.
  test("an abort during a hung preflight read ends interrupted", async () => {
    const abort = new AbortController();
    const before = process.listenerCount("SIGINT");
    let started = false;
    const gh = (args, cwd, options = {}) => {
      if (!started) {
        started = true;
        setTimeout(() => abort.abort(new Error("stopped in preflight")), 10);
      }
      return replyOnAbort({ status: 0, stdout: JSON.stringify({ number: 1 }), stderr: "" })(
        args,
        cwd,
        options,
      );
    };
    const { exitCode, summary } = await runBatch({
      prepared,
      runsRoot: runsRootFor("aborted-during"),
      gh,
      deps: { notifier: noNotify, signal: abort.signal, ghTimeoutMs: 60_000 },
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
  });

  // Usefulness: an interrupt during the second preflight keeps the refused and aborted entries.
  test("an interrupt during the second preflight keeps both entries", async () => {
    const four = {
      ...prepared,
      id: newBatchId(),
      issues: [1, 2, 3, 4],
      items: [1, 2, 3, 4].map((number) => ({
        kind: "issue",
        number,
        key: number,
        mode: "work-first",
        task: null,
      })),
      loops: 4,
    };
    const abort = new AbortController();
    const gh = (args, cwd, options = {}) => {
      if (args[0] === "pr" && args[1] === "view") {
        const number = Number(args[2]);
        if (number === 2) {
          setTimeout(() => abort.abort(new Error("stopped in preflight")), 10);
          return replyOnAbort({ status: 0, stdout: JSON.stringify({ number }), stderr: "" })(
            args,
            cwd,
            options,
          );
        }
        return { status: 0, stdout: JSON.stringify({ number }), stderr: "" };
      }
      throw new Error(`unexpected gh ${args.join(" ")}`);
    };
    const { exitCode, summary } = await runBatch({
      prepared: four,
      runsRoot: runsRootFor("interrupt-second"),
      gh,
      deps: {
        notifier: noNotify,
        installSignal: false,
        signal: abort.signal,
        ghTimeoutMs: 60_000,
      },
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(summary.loops).toHaveLength(2);
    expect(summary.loops[0]).toMatchObject({ issue: 1, skipReason: "is-pull-request" });
    expect(summary.loops[1]).toMatchObject({ issue: 2, skipReason: "eligibility-unverified" });
  });

  // Usefulness: out-of-order freeze replies keep the input item order.
  test("out-of-order freeze replies keep the item order", async () => {
    const prItems = [1, 2, 3].map((number) => ({
      kind: "pr",
      number,
      key: `pr-${number}`,
      mode: "review-first",
      task: null,
      head: null,
    }));
    const three = {
      ...prepared,
      id: newBatchId(),
      issues: prItems.map((item) => item.key),
      items: prItems,
      loops: 3,
    };
    const gh = (args) =>
      new Promise((resolve) => {
        const number = Number(args[2]);
        setTimeout(
          () =>
            resolve({
              status: 0,
              stdout: JSON.stringify({ state: "OPEN", headRefName: `branch-${number}` }),
              stderr: "",
            }),
          (4 - number) * 20,
        );
      });
    const { summary } = await runBatch({
      prepared: three,
      runsRoot: runsRootFor("freeze-order"),
      gh,
      deps: { notifier: noNotify, installSignal: false },
    });
    expect(summary.loops.map((loop) => loop.number)).toEqual([1, 2, 3]);
  });

  // Usefulness: a cancel during freeze returns the interrupted result.
  test("a cancel during freeze returns the interrupted result", async () => {
    const prItems = [1, 2, 3].map((number) => ({
      kind: "pr",
      number,
      key: `pr-${number}`,
      mode: "review-first",
      task: null,
      head: null,
    }));
    const three = {
      ...prepared,
      id: newBatchId(),
      issues: prItems.map((item) => item.key),
      items: prItems,
      loops: 3,
    };
    const abort = new AbortController();
    let started = 0;
    const gh = (args, cwd, options = {}) => {
      started += 1;
      if (started === 1) setTimeout(() => abort.abort(new Error("stopped in freeze")), 10);
      return replyOnAbort({
        status: 0,
        stdout: JSON.stringify({ state: "OPEN", headRefName: "branch" }),
        stderr: "",
      })(args, cwd, options);
    };
    const { exitCode, summary } = await runBatch({
      prepared: three,
      runsRoot: runsRootFor("freeze-cancel"),
      gh,
      deps: {
        notifier: noNotify,
        installSignal: false,
        signal: abort.signal,
        ghTimeoutMs: 60_000,
      },
    });
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(summary.loops).toEqual([]);
  });

  // Usefulness: a fetch failure removes the SIGINT and abort listeners before it rejects.
  test("a preflight throw removes its listeners", async () => {
    const signal = new AbortController().signal;
    const before = process.listenerCount("SIGINT");
    const head = "a".repeat(40);
    const item = {
      kind: "pr",
      number: 7,
      key: "pr-7",
      mode: "review-first",
      task: null,
      head,
      headRefName: "pr-7",
      foreign: false,
    };
    const gh = async (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          status: 0,
          stdout: JSON.stringify({
            state: "OPEN",
            headRefOid: head,
            headRefName: "pr-7",
            isCrossRepository: false,
          }),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };
    await expect(
      runBatch({
        prepared,
        runsRoot: runsRootFor("fetch-throw"),
        gh,
        deps: {
          notifier: noNotify,
          signal,
          freezeItems: async () => [item],
          planPrWorkTree: async () => {
            throw new Error("the git fetch failed");
          },
        },
      }),
    ).rejects.toThrow("the git fetch failed");
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  // Seeds two queued loops, with a recorded work tree on issue 2, so a resume stops there.
  async function seedThrowState(two, runsRoot) {
    await runBatch({
      prepared: two,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    const recorded = {
      path: join(prepared.workTreeRoot, "issue-2"),
      canonicalPath: join(prepared.workTreeRoot, "issue-2"),
      dev: "1",
      ino: "1",
      branch: `batch/${two.id}/2`,
    };
    for (const issue of [1, 2]) {
      await removePath(batchPaths(runsRoot).transcript(two.id, issue));
      await updateLoop(runsRoot, two.id, issue, (loop) => ({
        ...loop,
        status: "queued",
        attempts: 0,
        pid: null,
        startTime: null,
        workTree: issue === 2 ? recorded : null,
        cleanup: null,
      }));
    }
    return recorded;
  }

  // Usefulness: a throw with one live child forwards SIGINT, records interrupted, and a resume
  // continues that loop from its transcript.
  test("a throw with a live child stops it and a resume continues it", async () => {
    const two = { ...prepared, id: newBatchId(), issues: [1, 2], loops: 2 };
    const runsRoot = join(prepared.workTreeRoot, `runs-${two.id}`);
    const makeTree = async ({ workTree, branch }) => {
      await mkdir(workTree, { recursive: true });
      return { path: workTree, canonicalPath: workTree, dev: "1", ino: "1", branch };
    };
    await seedThrowState(two, runsRoot);
    const child = childDouble({ steps: 3, hold: true });
    const stops = [];
    const spawn = async (options) => {
      const started = await child.spawn(options);
      return {
        ...started,
        kill: (signal) => {
          stops.push(signal);
          started.kill(signal);
        },
      };
    };
    const abort = new AbortController();
    const failure = new Error("the git fetch failed");
    const before = process.listenerCount("SIGINT");
    const run = runBatch({
      prepared: { ...two, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn,
        signal: abort.signal,
        createWorkTree: makeTree,
        verifyWorkTree: async (loop) => {
          if (loop.issue === 2) throw failure;
          return null;
        },
      },
    });
    await expect(run).rejects.toBe(failure);
    expect(stops).toEqual(["SIGINT"]);
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
    const loop = await readLoop(runsRoot, two.id, 1);
    expect(loop.status).toBe("interrupted");
    expect(loop.reason).toBe("interrupted");
    expect((await readManifest(runsRoot, two.id)).status).toBe("interrupted");
    expect((await stat(loop.workTree.path)).isDirectory()).toBe(true);
    const claim = batchPaths(runsRoot).claim(two.repoKey, 1);
    expect((await stat(claim)).isFile()).toBe(true);

    await updateLoop(runsRoot, two.id, 2, (current) => ({
      ...current,
      status: "skipped",
      skipReason: "test",
      reason: null,
    }));
    const childResume = childDouble({ steps: 2 });
    const resumed = await runBatch({
      prepared: { ...two, resume: true },
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childResume.spawn,
        installSignal: false,
      },
    });
    expect(childResume.calls).toHaveLength(1);
    expect(childResume.calls[0].args).toContain("--continue-from");
    expect(valueAfter(childResume.calls[0].args, "--continue-from")).toBe(loop.transcript);
    expect(childResume.calls[0].transcript).toBe(loop.transcript);
    expect(childResume.calls[0].maxSteps).toBe("7");
    expect(resumed.summary.loops[0].status).toBe("succeeded");
  });

  // Usefulness: a throw at the PID checkpoint write stops that unregistered child and marks its loop.
  test("a throw at the PID checkpoint write stops the unregistered child", async () => {
    const one = { ...prepared, id: newBatchId(), issues: [1], loops: 1 };
    const runsRoot = join(prepared.workTreeRoot, `runs-${one.id}`);
    const child = childDouble({ hold: true });
    const stops = [];
    const failure = new Error("the pid checkpoint write failed");
    const spawn = async (options) => {
      const started = await child.spawn(options);
      return {
        ...started,
        pid: {
          toJSON() {
            throw failure;
          },
        },
        kill: (signal) => {
          stops.push(signal);
          started.kill(signal);
        },
      };
    };
    const run = runBatch({
      prepared: one,
      runsRoot,
      gh: fakeGh(),
      deps: { ...fakeGitDeps, notifier: noNotify, spawn, installSignal: false },
    });
    await expect(run).rejects.toBe(failure);
    expect(stops).toEqual(["SIGINT"]);
    const loop = await readLoop(runsRoot, one.id, 1);
    expect(loop.status).toBe("interrupted");
    expect(loop.reason).toBe("interrupted");
  });

  // Usefulness: a second SIGINT during the throw cleanup ends the wait and still rethrows the error.
  test("a second SIGINT during the throw cleanup ends the wait", async () => {
    const two = { ...prepared, id: newBatchId(), issues: [1, 2], loops: 2 };
    const runsRoot = join(prepared.workTreeRoot, `runs-${two.id}`);
    await seedThrowState(two, runsRoot);
    const stops = [];
    const sigintSeen = deferred();
    const never = new Promise(() => {});
    const spawn = async () => ({
      pid: process.pid,
      startTime: null,
      done: never,
      kill: (signal) => {
        stops.push(signal);
        sigintSeen.resolve();
      },
      hardKill: () => {
        stops.push("SIGKILL");
      },
      close: () => {},
    });
    const failure = new Error("the git fetch failed");
    const before = new Set(getEventListeners(process, "SIGINT"));
    try {
      const run = runBatch({
        prepared: { ...two, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          spawn,
          verifyWorkTree: async (loop) => {
            if (loop.issue === 2) throw failure;
            return null;
          },
        },
      });
      await sigintSeen.promise;
      process.emit("SIGINT");
      await expect(run).rejects.toBe(failure);
      expect(stops).toEqual(["SIGINT", "SIGKILL"]);
      expect(process.listenerCount("SIGINT")).toBe(before.size + 1);
    } finally {
      for (const listener of getEventListeners(process, "SIGINT")) {
        if (!before.has(listener)) process.removeListener("SIGINT", listener);
      }
    }
  });

  // Usefulness: a failed settle checkpoint write leaves no unhandled rejection and the loop running.
  test("a settle checkpoint write failure is handled", async () => {
    const one = { ...prepared, id: newBatchId(), issues: [901], loops: 1 };
    const runsRoot = join(prepared.workTreeRoot, `runs-${one.id}`);
    const child = childDouble({ hold: true });
    const failure = Object.assign(new Error("the checkpoint write failed"), { code: "EPERM" });
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const run = runBatch({
        prepared: one,
        runsRoot,
        gh: fakeGh(),
        deps: { ...fakeGitDeps, notifier: noNotify, spawn: child.spawn, installSignal: false },
      });
      await waitForLaunch(child);
      await pollUntil(async () => {
        const loop = await readLoop(runsRoot, one.id, 901);
        return loop?.pid != null ? loop : undefined;
      }, 10_000);
      failCheckpointWrite("issue-901.json", failure);
      child.pending[0].resolve({ exitCode: 0 });
      await expect(run).rejects.toBe(failure);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      const loop = await readLoop(runsRoot, one.id, 901);
      expect(loop.status).toBe("running");
    } finally {
      checkpointWrite.suffix = null;
      process.off("unhandledRejection", onUnhandled);
    }
  });

  // Usefulness: a late settle write failure after a second SIGINT is logged once.
  test("a late settle write failure after a second SIGINT is logged once", async () => {
    const one = { ...prepared, id: newBatchId(), issues: [902], loops: 1 };
    const runsRoot = join(prepared.workTreeRoot, `runs-${one.id}`);
    const stops = [];
    const sigintSeen = deferred();
    const gate = deferred();
    const pidFailure = Object.assign(new Error("the pid checkpoint write failed"), {
      code: "EPERM",
    });
    const writeFailure = Object.assign(new Error("the checkpoint write failed"), {
      code: "EPERM",
    });
    const spawn = async () => ({
      pid: {
        toJSON() {
          throw pidFailure;
        },
      },
      startTime: null,
      done: gate.promise,
      kill: (signal) => {
        stops.push(signal);
        sigintSeen.resolve();
      },
      hardKill: () => {
        stops.push("SIGKILL");
      },
      close: () => {},
    });
    const lines = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    const before = new Set(getEventListeners(process, "SIGINT"));
    try {
      const run = runBatch({
        prepared: one,
        runsRoot,
        gh: fakeGh(),
        deps: { ...fakeGitDeps, notifier: noNotify, spawn },
      });
      await sigintSeen.promise;
      process.emit("SIGINT");
      await expect(run).rejects.toBe(pidFailure);
      expect(stops).toEqual(["SIGINT", "SIGKILL"]);
      failCheckpointWrite("issue-902.json", writeFailure);
      gate.resolve({ exitCode: 0 });
      await pollUntil(() => {
        const text = lines.join("\n");
        return text.includes("error") && text.includes(writeFailure.message) ? true : undefined;
      }, 10_000);
      await new Promise((resolve) => setImmediate(resolve));
      const errorLines = lines.filter(
        (line) => line.includes("error") && line.includes(writeFailure.message),
      );
      expect(errorLines).toHaveLength(1);
    } finally {
      checkpointWrite.suffix = null;
      spy.mockRestore();
      for (const listener of getEventListeners(process, "SIGINT")) {
        if (!before.has(listener)) process.removeListener("SIGINT", listener);
      }
    }
  });

  // Usefulness: a throw with no live child adds no checkpoint, manifest, or log write.
  test("a throw with no live child writes no extra state", async () => {
    const one = { ...prepared, id: newBatchId(), issues: [1], loops: 1 };
    const runsRoot = join(prepared.workTreeRoot, `runs-${one.id}`);
    await runBatch({
      prepared: one,
      runsRoot,
      gh: fakeGh(),
      deps: {
        ...fakeGitDeps,
        notifier: noNotify,
        spawn: childDouble().spawn,
        installSignal: false,
      },
    });
    await removePath(batchPaths(runsRoot).transcript(one.id, 1));
    await updateLoop(runsRoot, one.id, 1, (loop) => ({
      ...loop,
      status: "queued",
      attempts: 0,
      cleanup: null,
    }));
    const file = batchPaths(runsRoot).loop(one.id, 1);
    const before = await stat(file, { bigint: true });
    const lines = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const failure = new Error("the work tree check failed");
      const run = runBatch({
        prepared: { ...one, resume: true },
        runsRoot,
        gh: fakeGh(),
        deps: {
          ...fakeGitDeps,
          notifier: noNotify,
          installSignal: false,
          verifyWorkTree: async () => {
            throw failure;
          },
        },
      });
      await expect(run).rejects.toBe(failure);
      const manifest = await readManifest(runsRoot, one.id);
      expect(manifest.status).toBe("running");
      const loop = await readLoop(runsRoot, one.id, 1);
      expect(loop.status).toBe("queued");
      const after = await stat(file, { bigint: true });
      expect(after.mtimeNs).toBe(before.mtimeNs);
      expect(lines.some((line) => /interrupt|cleanup failed/i.test(line))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("push permission of a batch", () => {
  const isPermissionRead = (args) => args[0] === "api" && args.includes(".permissions.push");
  const answered = (stdout) => ({ status: 0, stdout: `${stdout}\n`, stderr: "" });
  // Text that a failed read can carry and that no message may repeat.
  const leak = "token ghp_leaked of account octo-reader";

  // The shared double with its own permission reply. `reads` holds each permission read.
  function permissionGh(reply) {
    const inner = fakeGh();
    const reads = [];
    const gh = async (args, cwd, options) => {
      if (!isPermissionRead(args)) return inner(args, cwd, options);
      reads.push(args);
      return reply(options);
    };
    gh.reads = reads;
    return gh;
  }
  const canPush = () => permissionGh(() => answered("true"));
  const readOnly = () => permissionGh(() => answered("false"));

  const originGit =
    (url = "https://github.com/o/r.git") =>
    async (args) => {
      if (args.join(" ") === "remote get-url origin") {
        return { exitCode: 0, stdout: `${url}\n`, stderr: "" };
      }
      throw new Error(`unexpected git ${args.join(" ")}`);
    };

  const item = (number, mode = "work-first") => ({
    kind: "issue",
    number,
    key: number,
    mode,
    task: null,
  });
  const preparedOf = async (...modes) => {
    const items = modes.map((mode, index) => item(index + 1, mode));
    const prepared = await waitPrepared(
      items.map((entry) => entry.key),
      { items },
    );
    return { prepared, runsRoot: join(prepared.workTreeRoot, "runs") };
  };

  // Runs one batch command and returns its outcome, error, children, work trees, and log lines.
  async function command({ prepared, runsRoot, gh, child, gitRun = originGit(), deps = {} }) {
    const spawned = child ?? childDouble({ summary: SUMMARY, steps: 1 });
    const workTrees = [];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcome = await runBatch({
        prepared,
        runsRoot,
        gh,
        deps: {
          ...fakeGitDeps,
          createWorkTree: async (options) => {
            workTrees.push(options.branch);
            return fakeGitDeps.createWorkTree(options);
          },
          gitRun,
          notifier: noNotify,
          spawn: spawned.spawn,
          installSignal: false,
          ...deps,
        },
      }).then(
        (result) => ({ result, error: null }),
        (error) => ({ result: null, error }),
      );
      const lines = errors.mock.calls.map((call) => call.join(" "));
      return {
        ...outcome,
        child: spawned,
        workTrees,
        lines,
        warnings: lines.filter((line) => /warn: .*push permission/.test(line)),
      };
    } finally {
      errors.mockRestore();
    }
  }

  // Starts a batch and interrupts it while its first child runs, so a resume has work to launch.
  async function interrupted(...modes) {
    const run = await preparedOf(...modes);
    const child = childDouble({ hold: true });
    const controller = new AbortController();
    const started = command({
      ...run,
      gh: canPush(),
      child,
      deps: { signal: controller.signal },
    });
    try {
      await waitForLaunch(child);
    } finally {
      controller.abort();
    }
    await started;
    return { ...run, prepared: { ...run.prepared, resume: true } };
  }

  const storedState = async (runsRoot) => {
    const state = {};
    for (const entry of await readdir(runsRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      state[file] = await readFile(file, "utf8");
    }
    return state;
  };

  // Usefulness: acceptance — a read-only account is refused before a claim, work tree, or child.
  test("a start with no push permission refuses before any write", async () => {
    const run = await preparedOf("work-first", "work-first");
    const gh = readOnly();
    let reserved = 0;
    const outcome = await command({
      ...run,
      gh,
      deps: {
        reserveAdrNumbers: async () => {
          reserved += 1;
          return new Map();
        },
      },
    });
    expect(outcome.error?.usage).toBe(true);
    expect(outcome.error.message).toContain("no push permission on github.com/o/r");
    expect(gh.reads).toHaveLength(1);
    expect(reserved).toBe(0);
    expect(outcome.workTrees).toEqual([]);
    expect(outcome.child.calls).toHaveLength(0);
    await expect(stat(run.runsRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Usefulness: acceptance — a writable account keeps the batch, with one read for all items.
  test("a start with push permission reads once and launches every item", async () => {
    const run = await preparedOf("work-first", "work-first", "review-first");
    const gh = canPush();
    const outcome = await command({ ...run, gh });
    expect(outcome.result?.exitCode).toBe(0);
    expect(outcome.child.calls).toHaveLength(3);
    expect(outcome.warnings).toEqual([]);
    expect(gh.reads).toEqual([
      ["api", "repos/o/r", "--jq", ".permissions.push", "--hostname", "github.com"],
    ]);
  });

  // Usefulness: a GitHub Enterprise origin reads its own host. Not redundant: every other case
  // uses github.com.
  test("the read goes to the origin host", async () => {
    const run = await preparedOf("work-first");
    const gh = canPush();
    await command({ ...run, gh, gitRun: originGit("https://ghe.example.com/o/r.git") });
    expect(gh.reads[0].slice(-2)).toEqual(["--hostname", "ghe.example.com"]);
  });

  // Usefulness: acceptance — each form of a failed read warns once, repeats no gh output, and lets
  // the batch continue.
  test("a failed or non-boolean read warns once and continues", async () => {
    const failed = {
      spawn: () => ({ status: undefined, stdout: "", stderr: leak }),
      thrown: () => {
        throw new Error(leak);
      },
      exit: () => ({ status: 1, stdout: leak, stderr: leak }),
      timeout: () => ({ status: undefined, stdout: "", stderr: "", timedOut: true }),
      empty: () => answered(""),
      null: () => answered("null"),
      string: () => answered('"false"'),
      number: () => answered("0"),
      text: () => answered(leak),
    };
    for (const [name, reply] of Object.entries(failed)) {
      const run = await preparedOf("work-first", "work-first");
      const gh = permissionGh(reply);
      const outcome = await command({ ...run, gh });
      expect(outcome.error, name).toBeNull();
      expect(outcome.child.calls, name).toHaveLength(2);
      expect(gh.reads, name).toHaveLength(1);
      expect(outcome.warnings, name).toHaveLength(1);
      expect(outcome.lines.join("\n"), name).not.toMatch(/ghp_leaked|octo-reader/);
    }
  });

  // Usefulness: a read that never returns ends at the batch bound and warns. Not redundant: the
  // table above returns a reply that is already marked timed out.
  test("a read that never returns warns once at the bound", async () => {
    const run = await preparedOf("work-first");
    const gh = permissionGh(
      (options) =>
        new Promise((resolve) => {
          options.signal.addEventListener("abort", () => resolve(answered("false")), {
            once: true,
          });
        }),
    );
    const outcome = await command({ ...run, gh, deps: { ghTimeoutMs: 50 } });
    expect(outcome.error).toBeNull();
    expect(outcome.child.calls).toHaveLength(1);
    expect(outcome.warnings).toHaveLength(1);
  });

  // Usefulness: a review-only item pushes nothing, so a batch of them needs no permission.
  test("a start and a resume of review-only items read no permission", async () => {
    const run = await preparedOf("review-only", "review-only");
    const gh = readOnly();
    const outcome = await command({ ...run, gh, child: childDouble() });
    expect(outcome.error).toBeNull();
    expect(outcome.child.calls).toHaveLength(2);

    const stopped = await interrupted("review-only");
    const resumed = await command({ ...stopped, gh, child: childDouble() });
    expect(resumed.error).toBeNull();
    expect(resumed.child.calls).toHaveLength(1);
    expect(gh.reads).toEqual([]);
  });

  // Usefulness: one work item in a batch of review-only items needs the permission.
  test("a start with a review-only item and a work item is refused", async () => {
    const run = await preparedOf("review-only", "work-first");
    const gh = readOnly();
    const outcome = await command({ ...run, gh });
    expect(outcome.error?.usage).toBe(true);
    expect(gh.reads).toHaveLength(1);
    expect(outcome.child.calls).toHaveLength(0);
  });

  // Usefulness: acceptance — an origin that names no GitHub repository keeps the present behavior.
  test("an origin that names no repository reads nothing and warns nothing", async () => {
    const missing = async () => ({ exitCode: 2, stdout: "", stderr: "no such remote" });
    for (const gitRun of [originGit("../bare.git"), missing]) {
      const run = await preparedOf("work-first");
      const gh = readOnly();
      const outcome = await command({ ...run, gh, gitRun });
      expect(outcome.error).toBeNull();
      expect(outcome.child.calls).toHaveLength(1);
      expect(outcome.warnings).toEqual([]);
      expect(gh.reads).toEqual([]);
    }
  });

  // Usefulness: acceptance — a resume refuses before a child and keeps the state for a later resume.
  test("a resume with no push permission keeps the state and launches nothing", async () => {
    const run = await interrupted("work-first");
    const before = await storedState(run.runsRoot);
    const refused = await command({ ...run, gh: readOnly() });
    expect(refused.error?.usage).toBe(true);
    expect(refused.error.message).toContain("no push permission on github.com/o/r");
    expect(refused.child.calls).toHaveLength(0);
    expect(refused.workTrees).toEqual([]);
    expect(await storedState(run.runsRoot)).toEqual(before);

    const gh = canPush();
    const resumed = await command({ ...run, gh });
    expect(resumed.result?.exitCode).toBe(0);
    expect(resumed.child.calls).toHaveLength(1);
    expect(gh.reads).toHaveLength(1);
  });

  // Usefulness: a resume with no item left to launch has nothing to push, so it is not refused.
  test("a resume of a completed batch reads no permission", async () => {
    const run = await preparedOf("work-first");
    await command({ ...run, gh: canPush() });
    const gh = readOnly();
    const resumed = await command({
      ...run,
      prepared: { ...run.prepared, resume: true },
      gh,
    });
    expect(resumed.result?.exitCode).toBe(0);
    expect(gh.reads).toEqual([]);
  });

  // Usefulness: a loop with only cleanup work pushes nothing, so it needs no permission, also
  // beside a review-only item. Not redundant: the completed batch case never reaches the check.
  test("a resume with a cleanup-only work loop and a review-only item reads no permission", async () => {
    const run = await interrupted("work-first", "review-only");
    await updateLoop(run.runsRoot, run.prepared.id, 1, (loop) => ({
      ...loop,
      status: "succeeded",
      cleanup: null,
    }));
    const gh = readOnly();
    const resumed = await command({ ...run, gh, child: childDouble() });
    expect(resumed.error).toBeNull();
    expect(resumed.child.calls).toHaveLength(1);
    expect(gh.reads).toEqual([]);
  });

  // Usefulness: a resume that only cleans up, beside an unanswered decision, has no item left to
  // launch. Not redundant: the case above has a launchable item.
  test("a resume with only cleanup work and an unanswered decision reads no permission", async () => {
    const run = await interrupted("work-first", "work-first");
    await updateLoop(run.runsRoot, run.prepared.id, 1, (loop) => ({
      ...loop,
      status: "succeeded",
      cleanup: null,
    }));
    await updateLoop(run.runsRoot, run.prepared.id, 2, (loop) => ({
      ...loop,
      status: "needs-owner",
      decision: "unanswered",
    }));
    const gh = readOnly();
    const resumed = await command({ ...run, gh, child: childDouble() });
    expect(resumed.error).toBeNull();
    expect(resumed.child.calls).toHaveLength(0);
    expect(gh.reads).toEqual([]);
  });

  // Usefulness: an interrupt before the read keeps the present resume result, which stores the batch
  // as interrupted. Not redundant: the canceled read case below writes nothing.
  test("a resume interrupted before the read stores the batch as interrupted", async () => {
    const run = await interrupted("work-first");
    await updateManifest(run.runsRoot, run.prepared.id, (value) => ({
      ...value,
      status: "running",
    }));
    const controller = new AbortController();
    controller.abort();
    const gh = readOnly();
    const resumed = await command({ ...run, gh, deps: { signal: controller.signal } });
    expect(resumed.result?.exitCode).toBe(130);
    expect(gh.reads).toEqual([]);
    expect((await readManifest(run.runsRoot, run.prepared.id)).status).toBe("interrupted");
  });

  // Usefulness: a canceled read keeps the cancel exit code on start and resume, with no write and
  // no warning.
  test("a canceled read exits 130 and writes nothing", async () => {
    const cancelingGh = (controller) =>
      permissionGh(() => {
        controller.abort();
        return { status: undefined, stdout: "", stderr: "" };
      });
    const run = await preparedOf("work-first");
    const startCancel = new AbortController();
    const started = await command({
      ...run,
      gh: cancelingGh(startCancel),
      deps: { signal: startCancel.signal },
    });
    expect(started.result?.exitCode).toBe(130);
    expect(started.result.summary.status).toBe("interrupted");
    expect(started.child.calls).toHaveLength(0);
    expect(started.warnings).toEqual([]);
    await expect(stat(run.runsRoot)).rejects.toMatchObject({ code: "ENOENT" });

    const stopped = await interrupted("work-first");
    const before = await storedState(stopped.runsRoot);
    const resumeCancel = new AbortController();
    const resumed = await command({
      ...stopped,
      gh: cancelingGh(resumeCancel),
      deps: { signal: resumeCancel.signal },
    });
    expect(resumed.result?.exitCode).toBe(130);
    expect(resumed.result.summary.status).toBe("interrupted");
    expect(resumed.child.calls).toHaveLength(0);
    expect(resumed.warnings).toEqual([]);
    expect(await storedState(stopped.runsRoot)).toEqual(before);
  });
});
