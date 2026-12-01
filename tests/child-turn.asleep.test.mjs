import { expect, test, vi } from "vite-plus/test";
import { runChild } from "../src/child-turn.mjs";
import { ExecError } from "../src/lib/exec.mjs";
import { scripted } from "./agent-doubles.mjs";
import { createTempRepo } from "./git-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";

// Usefulness: a timed-out turn reports the asleep part of its window, so sleep reads apart from slow work.
test("a timed-out turn logs the asleep part of its window", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  let window = null;
  try {
    const result = await runChild({
      agents: {
        fake: scripted([
          () => {
            throw new ExecError("timeout", { timedOut: true });
          },
        ]),
      },
      role: { kind: "fake", sessionId: null },
      roleName: "worker",
      prompt: "go",
      cwd: repo,
      timeout: 10,
      readAsleep: async (range) => {
        window = range;
        return { known: true, asleepMs: 3_377_000 };
      },
    });
    expect(result.status).toBe("error");
    expect(result.error).toBe("worker timed out after 10 seconds");
    expect(window.since).toBeLessThanOrEqual(window.until);
    const lines = error.mock.calls.map((call) => call.map(String).join(" "));
    expect(lines.some((line) => line.includes("3377 seconds") && line.includes("asleep"))).toBe(
      true,
    );
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});
