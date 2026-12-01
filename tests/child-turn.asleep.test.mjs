import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { runChild } from "../src/child-turn.mjs";
import { ExecError } from "../src/lib/exec.mjs";
import { failedTurnEvidence } from "../src/lib/evidence/turn-evidence.mjs";
import { scripted } from "./agent-doubles.mjs";
import { createTempRepo } from "./git-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";

// Usefulness: a pre-timer step does not shift the reported window, because the stamps come from the timer site.
test("a pre-timer step does not shift the asleep window", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  let window = null;
  let timerStartedAt = null;
  try {
    const result = await runChild({
      agents: {
        fake: scripted([
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            timerStartedAt = Date.now();
            throw new ExecError("timeout", {
              timedOut: true,
              timeoutStartedAt: timerStartedAt,
              timeoutEndedAt: timerStartedAt + 1000,
            });
          },
        ]),
      },
      role: { kind: "fake", sessionId: null },
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      timeout: 1,
      readAsleep: async (range) => {
        window = range;
        return { known: true, asleepMs: 3_377_000 };
      },
    });
    expect(result.status).toBe("error");
    expect(result.error).toBe("worker timed out after 1 seconds");
    expect(window.since).toBeGreaterThanOrEqual(timerStartedAt);
    expect(window.until - window.since).toBe(1000);
    const lines = error.mock.calls.map((call) => call.map(String).join(" "));
    expect(lines.some((line) => line.includes("3377 seconds") && line.includes("asleep"))).toBe(
      true,
    );
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: a canceled read error gives the not-known line when the child caller passes no signal (#2113).
test("a canceled read error keeps the child turn result unchanged", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const timerStartedAt = Date.now();
    const result = await runChild({
      agents: {
        fake: scripted([
          async () => {
            throw new ExecError("timeout", {
              timedOut: true,
              timeoutStartedAt: timerStartedAt,
              timeoutEndedAt: timerStartedAt + 1000,
            });
          },
        ]),
      },
      role: { kind: "fake", sessionId: null },
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      timeout: 1,
      readAsleep: async () => {
        throw Object.assign(new Error("pmset was canceled."), { isCanceled: true });
      },
    });

    expect(result.status).toBe("error");
    expect(result.error).toBe("worker timed out after 1 seconds");
    const lines = error.mock.calls.map((call) => call.map(String).join(" "));
    expect(
      lines.some((line) => line.includes("sleep time during the timed-out turn is not known")),
    ).toBe(true);
    expect(lines.some((line) => line.includes("seconds asleep"))).toBe(false);
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: a cancel during a hung asleep read ends the turn as a cancel before the read bound (#2122).
test("a cancel during a hung asleep read ends the child turn as a cancel", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const controller = new AbortController();
  let readSignal = null;
  let readStarted;
  const started = new Promise((resolve) => {
    readStarted = resolve;
  });
  try {
    await writeFile(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const startedAt = Date.now();
    let settled = null;
    const pending = runChild({
      agents: {
        fake: scripted([
          async () => {
            await writeFile(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages: {}\n");
            throw new ExecError("timeout", {
              timedOut: true,
              timeoutStartedAt: startedAt,
              timeoutEndedAt: startedAt + 1000,
            });
          },
        ]),
      },
      role: { kind: "fake", sessionId: null },
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      timeout: 1,
      signal: controller.signal,
      readAsleep: ({ signal }) => {
        readSignal = signal;
        return new Promise((resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("read canceled"), { isCanceled: true })),
            { once: true },
          );
          readStarted();
        });
      },
    }).then(
      (value) => {
        settled = { fulfilled: value };
      },
      (reason) => {
        settled = { rejected: reason };
      },
    );
    await started;
    const abortedAt = Date.now();
    controller.abort();
    const stillPending = Symbol("still-pending");
    await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve(stillPending), 2000)),
    ]);
    expect(settled).not.toBeNull();
    expect(settled.rejected).toBeDefined();
    expect(Date.now() - abortedAt).toBeLessThan(4000);
    expect(readSignal).toBe(controller.signal);
    expect(settled.rejected).toMatchObject({ isCanceled: true });
    expect(failedTurnEvidence(settled.rejected).lockfileChanged).toEqual(["pnpm-lock.yaml"]);
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});

// Usefulness: a failed asleep read on a live signal keeps the error result and the not-known line (#2122).
test("a failed asleep read keeps the child turn result unchanged", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const controller = new AbortController();
  let readSignal = null;
  try {
    const timerStartedAt = Date.now();
    const result = await runChild({
      agents: {
        fake: scripted([
          async () => {
            throw new ExecError("timeout", {
              timedOut: true,
              timeoutStartedAt: timerStartedAt,
              timeoutEndedAt: timerStartedAt + 1000,
            });
          },
        ]),
      },
      role: { kind: "fake", sessionId: null },
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      timeout: 1,
      signal: controller.signal,
      readAsleep: async ({ signal }) => {
        readSignal = signal;
        throw new Error("pmset failed");
      },
    });

    expect(result.status).toBe("error");
    expect(result.error).toBe("worker timed out after 1 seconds");
    expect(readSignal).toBe(controller.signal);
    const lines = error.mock.calls.map((call) => call.map(String).join(" "));
    expect(
      lines.some((line) => line.includes("sleep time during the timed-out turn is not known")),
    ).toBe(true);
    expect(lines.some((line) => line.includes("seconds asleep"))).toBe(false);
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});
