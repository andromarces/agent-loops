import { expect, test, vi } from "vite-plus/test";
import { ExecError } from "../src/lib/exec.mjs";
import { readAsleepMs } from "../src/lib/sleep-assertion.mjs";
import { runLoop } from "../src/runtime.mjs";
import { scripted } from "./agent-doubles.mjs";
import { removePath } from "./fs-helpers.mjs";
import { createTempRepo } from "./git-helpers.mjs";

function timeoutError(startedAt) {
  const error = new ExecError("claude timed out after 1 seconds.", {
    timedOut: true,
    timeoutStartedAt: startedAt,
    timeoutEndedAt: startedAt + 1000,
  });
  return error;
}

function roles() {
  return {
    orchestrator: { kind: "orch", sessionId: null },
    worker: { kind: "work", sessionId: null },
    reviewer: { kind: "rev", sessionId: null },
  };
}

function logLines(spy) {
  return spy.mock.calls.map((call) => call.map(String).join(" "));
}

// Usefulness: a timed-out orchestrator turn reports the asleep part of its own timer window (#2113).
test("a timed-out orchestrator turn logs the asleep figure", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const startedAt = Date.now();
    const failure = timeoutError(startedAt);
    const readAsleep = vi.fn(async () => ({ known: true, asleepMs: 3_377_000 }));

    await expect(
      runLoop({
        task: "asleep",
        cwd: repo,
        maxSteps: 5,
        roles: roles(),
        agents: {
          orch: scripted([
            async () => {
              throw failure;
            },
          ]),
          work: scripted([]),
          rev: scripted([]),
        },
        readAsleep,
      }),
    ).rejects.toBe(failure);

    expect(readAsleep).toHaveBeenCalledWith({ since: startedAt, until: startedAt + 1000 });
    const lines = logLines(error);
    const failedAt = lines.findIndex(
      (line) => line.includes("orchestrator turn failed") && line.includes("timed out after 1"),
    );
    const asleepAt = lines.findIndex(
      (line) => line.includes("3377 seconds") && line.includes("asleep"),
    );
    expect(failedAt).toBeGreaterThan(-1);
    expect(asleepAt).toBeGreaterThan(failedAt);
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: a failed or timed-out OS read logs the not-known line and leaves the turn error (#2113).
test("an unreadable asleep window logs the not-known line and keeps the turn error", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const reads = [
    async () => {
      throw new Error("pmset failed");
    },
    async () => ({ known: false }),
  ];
  try {
    for (const readAsleep of reads) {
      error.mockClear();
      const startedAt = Date.now();
      const failure = timeoutError(startedAt);

      await expect(
        runLoop({
          task: "asleep",
          cwd: repo,
          maxSteps: 5,
          roles: roles(),
          agents: {
            orch: scripted([
              async () => {
                throw failure;
              },
            ]),
            work: scripted([]),
            rev: scripted([]),
          },
          readAsleep,
        }),
      ).rejects.toBe(failure);

      const lines = logLines(error);
      expect(
        lines.some((line) => line.includes("sleep time during the timed-out turn is not known")),
      ).toBe(true);
      expect(lines.some((line) => line.includes("seconds asleep"))).toBe(false);
      expect(failure.message).toBe("claude timed out after 1 seconds.");
    }
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: a cancel during the orchestrator asleep read ends the run as a cancel at once (#2113).
test("a cancel during the orchestrator asleep read ends the run as a cancel", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const controller = new AbortController();
  let releaseRead;
  const hangingRead = new Promise((resolve) => {
    releaseRead = resolve;
  });
  let markStarted;
  const readStarted = new Promise((resolve) => {
    markStarted = resolve;
  });
  try {
    const failure = timeoutError(Date.now());
    const run = runLoop({
      task: "asleep",
      cwd: repo,
      maxSteps: 5,
      roles: roles(),
      agents: {
        orch: scripted([
          async () => {
            throw failure;
          },
        ]),
        work: scripted([]),
        rev: scripted([]),
      },
      readAsleep: () => {
        markStarted();
        return hangingRead;
      },
      signal: controller.signal,
    });

    await readStarted;
    controller.abort();
    const canceled = await run.then(
      () => null,
      (err) => err,
    );
    expect(canceled).toMatchObject({ isCanceled: true });
    expect(canceled).not.toBe(failure);
  } finally {
    releaseRead({ known: true, asleepMs: 0 });
    error.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: the real bounded read that times out logs the not-known line and keeps the turn error (#2113).
test("a timed-out bounded read logs the not-known line", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const startedAt = Date.now();
    const failure = timeoutError(startedAt);
    let command = null;
    let options = null;

    await expect(
      runLoop({
        task: "asleep",
        cwd: repo,
        maxSteps: 5,
        roles: roles(),
        agents: {
          orch: scripted([
            async () => {
              throw failure;
            },
          ]),
          work: scripted([]),
          rev: scripted([]),
        },
        readAsleep: (range) =>
          readAsleepMs({
            ...range,
            platform: "darwin",
            run: async (name, _args, passed) => {
              command = name;
              options = passed;
              return { timedOut: true, exitCode: null, stdout: "" };
            },
          }),
      }),
    ).rejects.toBe(failure);

    expect(command).toBe("pmset");
    expect(options.timeoutMs).toBeGreaterThan(0);
    const lines = logLines(error);
    expect(
      lines.some((line) => line.includes("sleep time during the timed-out turn is not known")),
    ).toBe(true);
    expect(lines.some((line) => line.includes("seconds asleep"))).toBe(false);
    expect(failure.message).toBe("claude timed out after 1 seconds.");
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: an already-aborted run starts no read and leaves no unhandled rejection (#2113).
test("a signal aborted before the asleep read starts no read", async () => {
  const repo = await createTempRepo();
  const controller = new AbortController();
  const readAsleep = vi.fn(async () => {
    throw Object.assign(new Error("pmset was canceled."), { isCanceled: true });
  });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  process.on("unhandledRejection", onUnhandled);
  try {
    const failure = timeoutError(Date.now());

    await expect(
      runLoop({
        task: "asleep",
        cwd: repo,
        maxSteps: 5,
        roles: roles(),
        agents: {
          orch: scripted([
            async () => {
              controller.abort();
              throw failure;
            },
          ]),
          work: scripted([]),
          rev: scripted([]),
        },
        readAsleep,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ isCanceled: true });

    // One event-loop turn lets a dropped rejection reach the listener.
    await new Promise((resolve) => setImmediate(resolve));
    expect(readAsleep).not.toHaveBeenCalled();
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    error.mockRestore();
    await removePath(repo);
  }
});
