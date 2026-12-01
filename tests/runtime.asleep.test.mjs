import { expect, test, vi } from "vite-plus/test";
import { ExecError } from "../src/lib/exec.mjs";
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
