import { getEventListeners } from "node:events";
import { join } from "node:path";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { beforeAll, describe, expect, test, vi } from "vite-plus/test";
import {
  batchPaths,
  readClaim,
  readLoop,
  readManifest,
  updateLoop,
  updateManifest,
} from "../../src/batch/store.mjs";
import { answerDecision, createDecision, newDecisionId } from "../../src/batch/decisions.mjs";
import { createSupervisorLease } from "../../src/batch/controls.mjs";
import { loopSegment } from "../../src/batch/items.mjs";
import { tryStateLock } from "../../src/lib/state-lock.mjs";
import { newBatchId, runBatch } from "../../src/batch/supervisor.mjs";
import { gitExitError } from "../../src/batch/git.mjs";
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

  const issueItem = (number) => ({
    kind: "issue",
    number,
    key: number,
    mode: "work-first",
    task: null,
  });

  const prItem = {
    kind: "pr",
    number: 2,
    key: "pr-2",
    mode: "review-first",
    task: null,
    head: "a".repeat(40),
    headRefName: "branch-2",
  };

  // Runs a start that the test interrupts in its preflight, and checks that it stored nothing. The
  // push permission lookup finds no origin, and no ADR number is reserved, so no Git process starts.
  const interruptedPreflight = async (
    name,
    items,
    gh,
    abort,
    { onStart = async () => {}, ...extraDeps } = {},
  ) => {
    const batch = {
      ...prepared,
      id: newBatchId(),
      issues: items.map((item) => item.key),
      items,
      loops: items.length,
    };
    const runsRoot = runsRootFor(name);
    const run = runBatch({
      prepared: batch,
      runsRoot,
      gh,
      deps: {
        ...fakeGitDeps,
        gitRun: async () => ({ exitCode: 2, stdout: "", stderr: "" }),
        notifier: noNotify,
        installSignal: false,
        signal: abort.signal,
        ghTimeoutMs: 60_000,
        freezeItems: async (frozen) => frozen,
        ...extraDeps,
      },
    });
    await onStart();
    const { exitCode, summary } = await run;
    expect(exitCode).toBe(130);
    expect(summary.status).toBe("interrupted");
    expect(await readManifest(runsRoot, batch.id)).toBeNull();
    for (const item of items) {
      expect((await readClaim(runsRoot, batch.repoKey, item.key)).exists).toBe(false);
    }
    return summary;
  };

  const probeReply = (number) => ({ status: 0, stdout: JSON.stringify({ number }), stderr: "" });

  // Usefulness: no other test holds a preflight read across an interrupt and checks its item.
  test.for([
    { read: "issue", held: issueItem(2) },
    { read: "pull request", held: prItem },
  ])(
    "an interrupt during the preflight $read read adds no skipped entry",
    async ({ read, held }) => {
      const abort = new AbortController();
      const started = deferred();
      let settled = false;
      const gh = (args, cwd, options = {}) => {
        const number = Number(args[2]);
        if (number !== held.number) return probeReply(number);
        const reply = replyOnAbort(probeReply(number))(args, cwd, options);
        started.resolve();
        return reply.finally(() => {
          settled = true;
        });
      };
      const summary = await interruptedPreflight(
        `preflight-held-${read.replace(" ", "-")}`,
        [issueItem(1), held, issueItem(3)],
        gh,
        abort,
        {
          onStart: async () => {
            await started.promise;
            abort.abort();
          },
        },
      );
      expect(settled).toBe(true);
      expect(summary.loops).toEqual([
        expect.objectContaining({ issue: 1, skipReason: "is-pull-request" }),
      ]);
    },
  );

  // Usefulness: a definite refusal stays, so the interrupt state alone never drops an entry.
  test("a refusal that completes as the interrupt arrives keeps its entry", async () => {
    const abort = new AbortController();
    const gh = (args) => ({
      ...probeReply(Number(args[2])),
      // The bounded runner returns the reply before the preflight reads stdout.
      get stdout() {
        abort.abort();
        return JSON.stringify({ number: Number(args[2]) });
      },
    });
    const summary = await interruptedPreflight(
      "preflight-refusal",
      [issueItem(1), issueItem(2)],
      gh,
      abort,
    );
    expect(summary.loops).toEqual([
      expect.objectContaining({ issue: 1, skipReason: "is-pull-request" }),
    ]);
  });

  // Reads `prItem` as an open pull request at its frozen head. Every other read names a pull request.
  const openPrGh = (args) =>
    args[0] === "pr" && Number(args[2]) === prItem.number
      ? {
          status: 0,
          stdout: JSON.stringify({ state: "OPEN", headRefOid: prItem.head }),
          stderr: "",
        }
      : probeReply(Number(args[2]));

  // Usefulness: no other test ends the work tree plan with a Git error after an interrupt.
  test("a work tree plan that fails after an interrupt ends the start as interrupted", async () => {
    const abort = new AbortController();
    const started = deferred();
    const release = deferred();
    let settled = false;
    const planPrWorkTree = async () => {
      started.resolve();
      await release.promise;
      settled = true;
      throw gitExitError(["fetch"], { exitCode: 128, stderr: "fatal: the remote hung up" });
    };
    const summary = await interruptedPreflight(
      "preflight-plan-error",
      [issueItem(1), prItem, issueItem(3)],
      openPrGh,
      abort,
      {
        planPrWorkTree,
        onStart: async () => {
          await started.promise;
          abort.abort();
          release.resolve();
        },
      },
    );
    expect(settled).toBe(true);
    expect(summary.loops).toEqual([
      expect.objectContaining({ issue: 1, skipReason: "is-pull-request" }),
    ]);
  });

  // Usefulness: no other test records a plan refusal in the start preflight.
  test("a work tree plan refusal that arrives after an interrupt keeps its entry", async () => {
    const abort = new AbortController();
    const planPrWorkTree = async () => {
      abort.abort();
      throw Object.assign(new Error("pull request 2 head moved"), { code: "pr-head-moved" });
    };
    const summary = await interruptedPreflight(
      "preflight-plan-refusal",
      [prItem, issueItem(3)],
      openPrGh,
      abort,
      { planPrWorkTree },
    );
    expect(summary.loops).toEqual([expect.objectContaining({ skipReason: "pr-head-moved" })]);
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
  const isPermissionRead = (args) =>
    args[0] === "api" && args.some((arg) => arg.startsWith(".permissions.push"));
  // Prints a value as `gh --jq` does: a string prints raw, unless the filter ends in `tojson`.
  const printed = (args, value) => {
    const filter = args[args.indexOf("--jq") + 1];
    const raw = typeof value === "string" && !filter.endsWith("| tojson");
    return { status: 0, stdout: `${raw ? value : JSON.stringify(value)}\n`, stderr: "" };
  };
  // Text that a failed read can carry and that no message may repeat.
  const leak = "token ghp_leaked of account octo-reader";

  // The shared double with its own replies. `reads` holds each permission read, and `hostChecks`
  // holds each question whether `gh` has an account for a host.
  function permissionGh(reply, account = (options, args) => printed(args, false)) {
    const inner = fakeGh();
    const reads = [];
    const hostChecks = [];
    const gh = async (args, cwd, options) => {
      if (args[0] === "auth" && args[1] === "status") {
        hostChecks.push(args);
        return account(options, args);
      }
      if (!isPermissionRead(args)) return inner(args, cwd, options);
      reads.push(args);
      return reply(options, args);
    };
    gh.reads = reads;
    gh.hostChecks = hostChecks;
    return gh;
  }
  const answering = (value) => (options, args) => printed(args, value);
  const canPush = (account) => permissionGh(answering(true), account);
  const readOnly = (account) => permissionGh(answering(false), account);
  // Ends only when the call signal aborts.
  const stalled = (signal, value) =>
    new Promise((resolve) =>
      signal.addEventListener("abort", () => resolve(value), { once: true }),
    );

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

  // Records one owner answer and keeps the loop as needs-owner, as an answer does when the
  // checkpoint update is skipped.
  async function answeredLoop({ prepared, runsRoot }, key, option) {
    const reason = "unverified-steps";
    const decision = newDecisionId(prepared.id, key, 1, reason);
    await createDecision({
      runsRoot,
      batchId: prepared.id,
      id: decision,
      issue: key,
      attempt: 1,
      reason,
      evidence: reason,
      options: [
        { key: "resume", label: "Resume the loop" },
        { key: "abandon", label: "Abandon the loop" },
        { key: "skip", label: "Skip the loop" },
      ],
      recommended: "abandon",
    });
    const needsOwner = (loop) => ({
      ...loop,
      status: "needs-owner",
      reason,
      decision,
      decisionAnswer: null,
      pid: null,
      startTime: null,
    });
    await updateLoop(runsRoot, prepared.id, key, needsOwner);
    const answered = await answerDecision({
      runsRoot,
      batchId: prepared.id,
      decisionId: decision,
      option,
    });
    expect(answered.ok, option).toBe(true);
    await updateLoop(runsRoot, prepared.id, key, needsOwner);
  }

  const cleanupOnly = (run, key) =>
    updateLoop(run.runsRoot, run.prepared.id, key, (loop) => ({
      ...loop,
      status: "succeeded",
      cleanup: null,
    }));
  const unanswered = (run, key) =>
    updateLoop(run.runsRoot, run.prepared.id, key, (loop) => ({
      ...loop,
      status: "needs-owner",
      decision: "unanswered",
    }));

  const storedState = async (runsRoot) => {
    const state = {};
    for (const entry of await readdir(runsRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      state[file] = await readFile(file, "utf8");
    }
    return state;
  };

  // Usefulness: acceptance — a read-only account refuses a start. Not redundant: a start has no
  // stored batch.
  test("a start with no push permission creates no runs root and launches nothing", async () => {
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

  // Usefulness: acceptance — a writable account launches every item. Not redundant: three items
  // share one read.
  test("a start with push permission reads once and launches every item", async () => {
    const run = await preparedOf("work-first", "work-first", "review-first");
    const gh = canPush();
    const outcome = await command({ ...run, gh });
    expect(outcome.result?.exitCode).toBe(0);
    expect(outcome.child.calls).toHaveLength(3);
    expect(outcome.warnings).toEqual([]);
    expect(gh.reads).toEqual([
      ["api", "repos/o/r", "--jq", ".permissions.push | tojson", "--hostname", "github.com"],
    ]);
    expect(gh.hostChecks).toEqual([]);
  });

  // Usefulness: a `ghe.com` origin reads its own host with no account question. Not redundant:
  // the host is under `ghe.com`.
  test("a ghe.com origin reads its host without an account question", async () => {
    const run = await preparedOf("work-first");
    const gh = canPush();
    await command({ ...run, gh, gitRun: originGit("https://acme.ghe.com/o/r.git") });
    expect(gh.reads[0].slice(-2)).toEqual(["--hostname", "acme.ghe.com"]);
    expect(gh.hostChecks).toEqual([]);
  });

  // Usefulness: acceptance — a host that `gh` does not confirm launches with no permission read.
  // Not redundant: the host is neither `github.com` nor under `ghe.com`.
  test("a host that gh cannot confirm gets no permission read and no warning", async () => {
    const unconfirmed = {
      none: answering(false),
      exit: () => ({ status: 1, stdout: leak, stderr: leak }),
      thrown: () => {
        throw new Error(leak);
      },
      empty: () => ({ status: 0, stdout: "", stderr: "" }),
    };
    for (const host of ["gitlab.example.com", "notghe.com"]) {
      for (const [name, account] of Object.entries(unconfirmed)) {
        const run = await preparedOf("work-first");
        const gh = readOnly(account);
        const outcome = await command({
          ...run,
          gh,
          gitRun: originGit(`https://${host}/o/r.git`),
        });
        expect(outcome.error, name).toBeNull();
        expect(outcome.child.calls, name).toHaveLength(1);
        expect(gh.reads, name).toEqual([]);
        expect(outcome.warnings, name).toEqual([]);
        expect(outcome.lines.join("\n"), name).not.toMatch(/ghp_leaked|octo-reader/);
        expect(gh.hostChecks, name).toEqual([
          [
            "auth",
            "status",
            "--hostname",
            host,
            "--json",
            "hosts",
            "--jq",
            ".hosts | length > 0",
            "--no-refresh",
          ],
        ]);
      }
    }
  });

  // Usefulness: a confirmed Enterprise host is read, refused, and warned as github.com is. Not
  // redundant: `gh` confirms this host.
  test("a confirmed Enterprise host is read on that host", async () => {
    const gitRun = originGit("https://ghe.example.com/o/r.git");
    const refusedRun = await preparedOf("work-first");
    const gh = readOnly(answering(true));
    const refused = await command({ ...refusedRun, gh, gitRun });
    expect(refused.error?.message).toContain("no push permission on ghe.example.com/o/r");
    expect(gh.reads[0].slice(-2)).toEqual(["--hostname", "ghe.example.com"]);

    const run = await preparedOf("work-first");
    const failing = permissionGh(
      () => ({ status: 1, stdout: leak, stderr: leak }),
      answering(true),
    );
    const outcome = await command({ ...run, gh: failing, gitRun });
    expect(outcome.error).toBeNull();
    expect(outcome.warnings).toHaveLength(1);
  });

  // Usefulness: acceptance — a failed read warns once, repeats no gh output, and lets the batch
  // continue. Not redundant: no reply here is the Boolean `false`.
  test("a failed or non-boolean read warns once and continues", async () => {
    const failed = {
      spawn: () => ({ status: undefined, stdout: "", stderr: leak }),
      thrown: () => {
        throw new Error(leak);
      },
      exit: () => ({ status: 1, stdout: leak, stderr: leak }),
      timeout: () => ({ status: undefined, stdout: "", stderr: "", timedOut: true }),
      empty: () => ({ status: 0, stdout: "", stderr: "" }),
      null: answering(null),
      string: answering("false"),
      number: answering(0),
      text: () => ({ status: 0, stdout: `${leak}\n`, stderr: "" }),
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

  // Usefulness: a read that waits until it is canceled ends at the batch bound and warns. Not
  // redundant: the permission read waits for the cancel.
  test("a read that waits until it is canceled warns once at the bound", async () => {
    const run = await preparedOf("work-first");
    const gh = permissionGh((options, args) => stalled(options.signal, printed(args, false)));
    const outcome = await command({ ...run, gh, deps: { ghTimeoutMs: 50 } });
    expect(outcome.error).toBeNull();
    expect(outcome.child.calls).toHaveLength(1);
    expect(outcome.warnings).toHaveLength(1);
  });

  const sshOrigin = () => originGit("git@github.com:o/r.git");

  // Usefulness: one limit covers the origin lookup and the `gh` calls. Not redundant: the limit
  // ends a lookup or an account question.
  test("a lookup or account question at the limit leaves no permission read", async () => {
    const sshCalls = [];
    const ssh = async (args, cwd, options) => {
      sshCalls.push(options);
      await stalled(options.signal);
      throw new Error("ssh ended");
    };
    const run = await preparedOf("work-first");
    const gh = readOnly();
    const outcome = await command({
      ...run,
      gh,
      gitRun: sshOrigin(),
      deps: { ssh, ghTimeoutMs: 50 },
    });
    expect(sshCalls.map((options) => options.timeoutMs)).toEqual([50]);
    expect(outcome.error).toBeNull();
    expect(outcome.child.calls).toHaveLength(1);
    expect(gh.reads).toEqual([]);
    expect(outcome.warnings).toHaveLength(1);

    const gitRun = (args, cwd, options) => stalled(options.signal, { isCanceled: true });
    const hung = await preparedOf("work-first");
    const silent = await command({ ...hung, gh, gitRun, deps: { ghTimeoutMs: 50 } });
    expect(silent.error).toBeNull();
    expect(silent.child.calls).toHaveLength(1);
    expect(silent.warnings).toEqual([]);

    const other = await preparedOf("work-first");
    const waiting = readOnly((options, args) => stalled(options.signal, printed(args, true)));
    const unconfirmed = await command({
      ...other,
      gh: waiting,
      gitRun: originGit("https://ghe.example.com/o/r.git"),
      deps: { ghTimeoutMs: 50 },
    });
    expect(unconfirmed.error).toBeNull();
    expect(unconfirmed.child.calls).toHaveLength(1);
    expect(waiting.reads).toEqual([]);
    expect(unconfirmed.warnings).toEqual([]);
  });

  // Usefulness: a review-only item needs no permission. Not redundant: it covers a start and a
  // resume.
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

  // Usefulness: one work item needs the permission. Not redundant: the batch mixes both modes.
  test("a start with a review-only item and a work item is refused", async () => {
    const run = await preparedOf("review-only", "work-first");
    const gh = readOnly();
    const outcome = await command({ ...run, gh });
    expect(outcome.error?.usage).toBe(true);
    expect(gh.reads).toHaveLength(1);
    expect(outcome.child.calls).toHaveLength(0);
  });

  // Usefulness: acceptance — an origin with no repository name, or no origin, launches with no
  // permission read. Not redundant: no host exists to confirm.
  test("an origin that names no repository gets no permission read and no warning", async () => {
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

  // Usefulness: acceptance — a refused resume keeps the stored batch for a later resume. Not
  // redundant: the loop is stored as `interrupted`.
  test("a refused resume of an interrupted loop changes no stored file and launches nothing", async () => {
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

  // Usefulness: a resume with nothing to launch is not refused. Not redundant: the resume has no
  // open loop.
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
  // beside a review-only item. Not redundant: a
  // review-only loop can still launch.
  test("a resume with only cleanup, failed, and review-only work reads no permission", async () => {
    const run = await interrupted("work-first", "review-only", "work-first");
    await cleanupOnly(run, 1);
    await updateLoop(run.runsRoot, run.prepared.id, 3, (loop) => ({
      ...loop,
      status: "failed",
      attempts: 1,
    }));
    const gh = readOnly();
    const resumed = await command({ ...run, gh, child: childDouble() });
    expect(resumed.error).toBeNull();
    expect(resumed.child.calls).toHaveLength(1);
    expect(gh.reads).toEqual([]);
  });

  // Usefulness: an unanswered decision needs the permission before loop cleanup. Not redundant: one
  // loop holds cleanup work.
  test("a resume with cleanup work and an unanswered decision is refused", async () => {
    const run = await interrupted("work-first", "work-first");
    await cleanupOnly(run, 1);
    await unanswered(run, 2);
    const before = await storedState(run.runsRoot);
    let cleanups = 0;
    const cleanupLoop = async () => {
      cleanups += 1;
      return { removed: true };
    };
    const gh = readOnly();
    const resumed = await command({ ...run, gh, deps: { cleanupLoop } });
    expect(resumed.error?.usage).toBe(true);
    expect(gh.reads).toHaveLength(1);
    expect(cleanups).toBe(0);
    expect(resumed.child.calls).toHaveLength(0);
    expect(await storedState(run.runsRoot)).toEqual(before);
  });

  // Usefulness: a held lock of a needs-owner loop keeps the resume past the idle return, so it
  // needs the permission. Not redundant: the only open loop is unanswered.
  test("a resume with a needs-owner loop whose lock is held is refused", async () => {
    const run = await interrupted("work-first");
    await unanswered(run, 1);
    const file = join(
      batchPaths(run.runsRoot).batchDir(run.prepared.id),
      "loops",
      `${loopSegment(1)}.resume.lock`,
    );
    const release = await tryStateLock(file, { label: "Batch loop", noun: "batch loop" });
    try {
      const gh = readOnly();
      const resumed = await command({ ...run, gh });
      expect(resumed.error?.usage).toBe(true);
      expect(gh.reads).toHaveLength(1);
      expect(resumed.child.calls).toHaveLength(0);
    } finally {
      await release();
    }
  });

  // Usefulness: a recorded `abandon` or `skip` answer ends the loop with no child, so it needs no
  // permission. Not redundant: the loop is still stored as `needs-owner`.
  test("a resume of a loop with an abandon or skip answer reads no permission", async () => {
    for (const option of ["abandon", "skip"]) {
      const run = await interrupted("work-first");
      await answeredLoop(run, 1, option);
      const gh = readOnly();
      const resumed = await command({ ...run, gh });
      expect(resumed.error, option).toBeNull();
      expect(resumed.child.calls, option).toHaveLength(0);
      expect(gh.reads, option).toEqual([]);
    }
  });

  // Usefulness: a recorded `resume` answer can launch a child, so it needs the permission. Not
  // redundant: the loop holds a `resume` answer.
  test("a resume of a loop with a resume answer is refused", async () => {
    const run = await interrupted("work-first");
    await answeredLoop(run, 1, "resume");
    const gh = readOnly();
    const resumed = await command({ ...run, gh });
    expect(resumed.error?.usage).toBe(true);
    expect(resumed.child.calls).toHaveLength(0);
  });

  // Usefulness: a waiting loop can still launch, so it needs the permission. Not redundant: the
  // other loop holds an `abandon` answer.
  test("a resume with a waiting loop and an abandon answer is refused", async () => {
    const run = await interrupted("work-first", "work-first");
    await answeredLoop(run, 1, "abandon");
    await updateLoop(run.runsRoot, run.prepared.id, 2, (loop) => ({
      ...loop,
      status: "waiting",
    }));
    const gh = readOnly();
    const resumed = await command({ ...run, gh });
    expect(resumed.error?.usage).toBe(true);
    expect(resumed.child.calls).toHaveLength(0);
  });

  // Usefulness: an interrupt before the check makes no permission read and writes nothing. Not
  // redundant: the signal aborts before the resume starts.
  test("a resume interrupted before the check changes no stored file", async () => {
    const run = await interrupted("work-first");
    await updateManifest(run.runsRoot, run.prepared.id, (value) => ({
      ...value,
      status: "running",
    }));
    const before = await storedState(run.runsRoot);
    const controller = new AbortController();
    controller.abort();
    const gh = readOnly();
    const resumed = await command({ ...run, gh, deps: { signal: controller.signal } });
    expect(resumed.result?.exitCode).toBe(130);
    expect(resumed.result?.summary.status).toBe("interrupted");
    expect(gh.reads).toEqual([]);
    expect(await storedState(run.runsRoot)).toEqual(before);
  });

  // Usefulness: a start interrupted before the check reaches the reservation and exits 130. Not
  // redundant: the signal aborts before the start.
  test("a start interrupted before the check still reaches the reservation", async () => {
    const run = await preparedOf("work-first");
    const controller = new AbortController();
    controller.abort();
    let reserved = 0;
    const reserveAdrNumbers = async () => {
      reserved += 1;
      throw Object.assign(new Error("canceled"), { name: "AbortError" });
    };
    const gh = readOnly();
    const outcome = await command({
      ...run,
      gh,
      deps: { signal: controller.signal, reserveAdrNumbers },
    });
    expect(outcome.result?.exitCode).toBe(130);
    expect(reserved).toBe(1);
    expect(gh.reads).toEqual([]);
  });

  // A reply that cancels the run as the code reads it, after the call itself ended.
  const cancelingAs = (controller, status, value) => ({
    status,
    get stdout() {
      controller.abort();
      return `${JSON.stringify(value)}\n`;
    },
    get stderr() {
      controller.abort();
      return "failed";
    },
  });

  const stored = (run, status) =>
    updateManifest(run.runsRoot, run.prepared.id, (value) => ({ ...value, status }));

  // Runs a command that the step cancels during the check, and expects the interrupted result
  // with no child, refusal, warning, or reservation.
  async function canceled(run, { gh, gitRun = originGit(), deps = {} }, controller, step) {
    let reserved = 0;
    const outcome = await command({
      ...run,
      gh,
      gitRun,
      deps: {
        ...deps,
        signal: controller.signal,
        reserveAdrNumbers: async () => {
          reserved += 1;
          return new Map();
        },
      },
    });
    expect(outcome.error, step).toBeNull();
    expect(outcome.result.exitCode, step).toBe(130);
    expect(outcome.result.summary.status, step).toBe("interrupted");
    expect(outcome.child.calls, step).toHaveLength(0);
    expect(outcome.workTrees, step).toEqual([]);
    expect(outcome.warnings, step).toEqual([]);
    expect(reserved, step).toBe(0);
  }

  // Usefulness: a cancel at each point of the check wins over its result. Not redundant: the signal
  // aborts inside the check.
  test("a cancel during the check exits 130 and changes no stored file", async () => {
    // Whether each canceled lookup carried the cancel to its `ssh` call.
    const carried = [];
    const canceling = {
      lookup: (controller) => ({
        gh: readOnly(),
        gitRun: sshOrigin(),
        deps: {
          ssh: async (args, cwd, options) => {
            controller.abort();
            carried.push(options.signal.aborted);
            throw new Error("ssh canceled");
          },
        },
      }),
      git: (controller) => ({
        gh: readOnly(),
        gitRun: async () => {
          controller.abort();
          return { isCanceled: true };
        },
      }),
      account: (controller) => ({
        gh: readOnly(() => {
          controller.abort();
          return { status: undefined, stdout: "", stderr: "" };
        }),
        gitRun: originGit("https://ghe.example.com/o/r.git"),
      }),
      read: (controller) => ({
        gh: permissionGh(() => {
          controller.abort();
          return { status: undefined, stdout: "", stderr: "" };
        }),
      }),
      allowed: (controller) => ({ gh: permissionGh(() => cancelingAs(controller, 0, true)) }),
      refused: (controller) => ({ gh: permissionGh(() => cancelingAs(controller, 0, false)) }),
      failed: (controller) => ({ gh: permissionGh(() => cancelingAs(controller, 1, null)) }),
    };
    for (const [step, arrange] of Object.entries(canceling)) {
      const run = await preparedOf("work-first");
      const startCancel = new AbortController();
      await canceled(run, arrange(startCancel), startCancel, step);
      await expect(stat(run.runsRoot), step).rejects.toMatchObject({ code: "ENOENT" });

      const stopped = await interrupted("work-first");
      await stored(stopped, "running");
      const before = await storedState(stopped.runsRoot);
      const resumeCancel = new AbortController();
      await canceled(stopped, arrange(resumeCancel), resumeCancel, step);
      expect.soft(await storedState(stopped.runsRoot), step).toEqual(before);
    }
    expect(carried).toEqual([true, true]);
  });

  // The state that each case sets up. The test stores the `completed` status during the read.
  const otherProcess = {
    "a live lease holds a running batch": async (run) => {
      await stored(run, "running");
      await createSupervisorLease({ paths: batchPaths(run.runsRoot), batchId: run.prepared.id });
    },
    "a completed status is stored during the read": async () => {},
    "the control lock is held": (run) =>
      tryStateLock(batchPaths(run.runsRoot).controlsGate(run.prepared.id), {
        label: "Batch control",
        noun: "batch control",
      }),
  };

  // Usefulness: a canceled resume changes no stored file in these states. Not redundant: the batch
  // has a live lease with a `running` status, a `completed` status, or a held control lock.
  test.for(Object.keys(otherProcess))("a canceled resume keeps files when %s", async (state) => {
    const run = await interrupted("work-first");
    const release = await otherProcess[state](run);
    try {
      let before = await storedState(run.runsRoot);
      const controller = new AbortController();
      const gh = permissionGh(async () => {
        if (state === "a completed status is stored during the read") {
          await stored(run, "completed");
          before = await storedState(run.runsRoot);
        }
        controller.abort();
        return { status: undefined, stdout: "", stderr: "" };
      });
      await canceled(run, { gh }, controller, state);
      expect(await storedState(run.runsRoot)).toEqual(before);
    } finally {
      await release?.();
    }
  });

  // Usefulness: an interrupt after the check stores the batch as `interrupted`. Not redundant: the
  // signal aborts while a child runs.
  test("a resume interrupted after the check stores the batch as interrupted", async () => {
    const run = await interrupted("work-first");
    const controller = new AbortController();
    const child = childDouble({ hold: true });
    const resuming = command({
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
    expect((await resuming).result?.exitCode).toBe(130);
    expect((await readManifest(run.runsRoot, run.prepared.id)).status).toBe("interrupted");
  });
});

describe("an interrupt during the eligibility read of a queued loop", () => {
  const noOrigin = async () => ({ exitCode: 1, stdout: "", stderr: "" });
  const prView = {
    state: "OPEN",
    headRefOid: "a".repeat(40),
    headRefName: "topic",
    isCrossRepository: false,
  };
  const issueItem = { kind: "issue", number: 1, key: 1, mode: "work-first", task: null };
  const prItem = { kind: "pr", number: 1, key: "pr-1", mode: "work-first", task: null, head: null };
  const skipped = { status: "skipped", skipReason: "eligibility-unverified" };
  const reads = [
    {
      read: "open pull request list",
      item: issueItem,
      matches: (args) => args[0] === "pr" && args[1] === "list",
      // This read covers the whole batch, so its failure pauses the batch and skips no loop.
      failed: {
        batch: "paused",
        loop: { status: "queued", skipReason: "eligibility-unverified" },
      },
    },
    {
      read: "pull request lookup",
      item: issueItem,
      matches: (args) => args[0] === "pr" && args.at(-1) === "number",
      failed: { batch: "completed", loop: skipped },
    },
    {
      read: "issue read",
      item: issueItem,
      matches: (args) => args[0] === "issue" && args[1] === "view",
      failed: { batch: "completed", loop: skipped },
    },
    {
      read: "pull request state read",
      item: prItem,
      matches: (args) =>
        args[0] === "pr" && args.at(-1) === "state,headRefOid,headRefName,isCrossRepository",
      failed: { batch: "completed", loop: skipped },
    },
  ];

  const batchOf = async (item) => {
    const prepared = await waitPrepared([item.key], { items: [item] });
    return { prepared, runsRoot: join(prepared.workTreeRoot, "runs") };
  };

  // `launchRead` answers the matched read only after the batch store exists, so the start reads of
  // the same kind answer as usual.
  async function run({ prepared, runsRoot }, matches, launchRead, signal) {
    const inner = fakeGh();
    const child = childDouble({ summary: SUMMARY, steps: 1 });
    const workTrees = [];
    let atLaunch;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcome = await runBatch({
        prepared,
        runsRoot,
        gh: async (args, cwd, options) => {
          if (matches(args) && (await readManifest(runsRoot, prepared.id)) !== null) {
            return launchRead(options);
          }
          if (prItem.number === Number(args[2]) && args.at(-1).startsWith("state,headRefOid")) {
            return { status: 0, stdout: JSON.stringify(prView), stderr: "" };
          }
          return inner(args, cwd, options);
        },
        deps: {
          ...fakeGitDeps,
          createWorkTree: async (options) => {
            workTrees.push(options.branch);
            return fakeGitDeps.createWorkTree(options);
          },
          planPrWorkTree: async () => ({ fetched: prView.headRefOid, localHead: null }),
          gitRun: noOrigin,
          notifier: noNotify,
          spawn: async (options) => {
            atLaunch = await readLoop(runsRoot, prepared.id, prepared.items[0].key);
            return child.spawn(options);
          },
          installSignal: false,
          signal,
        },
      });
      return { ...outcome, child, workTrees, atLaunch };
    } finally {
      errors.mockRestore();
    }
  }

  // Holds the matched read, interrupts the batch, and returns the record that the read started from.
  async function interruptRead(batch, matches) {
    const { prepared, runsRoot } = batch;
    const controller = new AbortController();
    const held = deferred();
    let atHold;
    const running = run(
      batch,
      matches,
      async ({ signal }) => {
        atHold = await readLoop(runsRoot, prepared.id, prepared.items[0].key);
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ status: 0, stdout: "" }), {
            once: true,
          });
          held.resolve();
        });
      },
      controller.signal,
    );
    await Promise.race([held.promise, running]);
    controller.abort();
    return { stopped: await running, atHold };
  }

  const resume = ({ prepared, runsRoot }) => ({
    prepared: { ...prepared, resume: true },
    runsRoot,
  });

  // Usefulness: a canceled read proves nothing, so the loop stays launchable. Not redundant: the
  // other interrupts of a queued loop land in a preflight read or a queued setup retry.
  test.for(reads)(
    "an interrupted $read keeps the loop queued, and a resume launches it",
    async ({ item, matches }) => {
      const batch = await batchOf(item);
      const { prepared, runsRoot } = batch;
      const { stopped, atHold } = await interruptRead(batch, matches);

      expect(stopped.exitCode).toBe(130);
      expect(stopped.summary.status).toBe("interrupted");
      expect(stopped.summary.loops[0]).toMatchObject({
        status: "queued",
        reason: null,
        attempts: 0,
        workTree: null,
      });
      expect(stopped.summary.loops[0].skipReason ?? null).toBeNull();
      expect(await readLoop(runsRoot, prepared.id, item.key)).toEqual(atHold);
      expect(stopped.workTrees).toEqual([]);
      expect(stopped.child.calls).toHaveLength(0);
      expect((await readClaim(runsRoot, prepared.repoKey, item.key)).exists).toBe(false);

      const resumed = await run(resume(batch), () => false);
      expect(resumed.child.calls).toHaveLength(1);
      expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded" });
    },
  );

  // Usefulness: the interrupt changes no stored field, so an earlier record stays.
  // Not redundant: each other interrupt here starts from a loop with no earlier record.
  test.for(reads.filter(({ item }) => item === issueItem))(
    "an interrupted $read keeps the record of an earlier failed list read",
    async ({ item, matches }) => {
      const batch = await batchOf(item);
      const { prepared, runsRoot } = batch;
      const listFailed = await run(batch, reads[0].matches, async () => ({
        status: 1,
        stdout: "",
        stderr: "the list is down",
      }));
      expect(listFailed.summary.status).toBe("paused");
      const earlier = await readLoop(runsRoot, prepared.id, item.key);
      expect(earlier).toMatchObject({
        status: "queued",
        reason: "eligibility-unverified",
        skipReason: "eligibility-unverified",
      });

      const { stopped } = await interruptRead(resume(batch), matches);

      expect(stopped.exitCode).toBe(130);
      expect(stopped.child.calls).toHaveLength(0);
      expect(await readLoop(runsRoot, prepared.id, item.key)).toEqual(earlier);

      const resumed = await run(resume(batch), () => false);
      expect(resumed.child.calls).toHaveLength(1);
      expect(resumed.atLaunch).toMatchObject({ reason: null, skipReason: null });
      expect(resumed.summary.loops[0]).toMatchObject({ status: "succeeded", reason: null });
    },
  );

  // Usefulness: the abort state decides, not the error text. Not redundant: each launch read here
  // fails with the cancel text and no abort.
  test.for(reads)(
    "a failed $read with no interrupt records the failure",
    async ({ item, matches, failed }) => {
      const stderr = "the call was canceled";
      const { summary, child } = await run(await batchOf(item), matches, async () => ({
        status: 1,
        stdout: "",
        stderr,
      }));
      expect(summary.status).toBe(failed.batch);
      expect(summary.loops[0]).toMatchObject(failed.loop);
      expect(child.calls).toHaveLength(0);
    },
  );
});
