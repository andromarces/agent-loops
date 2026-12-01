import { expect, test, vi } from "vite-plus/test";
import { runChild } from "../src/child-turn.mjs";
import { ExecError } from "../src/lib/exec.mjs";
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
