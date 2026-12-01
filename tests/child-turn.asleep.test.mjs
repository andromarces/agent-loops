import { expect, test, vi } from "vite-plus/test";
import { runChild } from "../src/child-turn.mjs";
import { ExecError } from "../src/lib/exec.mjs";
import { scripted } from "./agent-doubles.mjs";
import { createTempRepo } from "./git-helpers.mjs";
import { removePath } from "./fs-helpers.mjs";

// Usefulness: a timeout window starts at the adapter call and ends at the deadline, so setup and cleanup sleep stay out.
test("a timed-out turn logs the asleep part of its timeout window", async () => {
  const repo = await createTempRepo();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  let window = null;
  let adapterStartedAt = null;
  try {
    const result = await runChild({
      agents: {
        fake: scripted([
          async () => {
            adapterStartedAt = Date.now();
            await new Promise((resolve) => setTimeout(resolve, 1000));
            throw new ExecError("timeout", { timedOut: true });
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
    expect(window.since).toBeGreaterThanOrEqual(adapterStartedAt);
    expect(window.until - window.since).toBe(1000);
    expect(window.until).toBeLessThanOrEqual(Date.now() + 500);
    const lines = error.mock.calls.map((call) => call.map(String).join(" "));
    expect(lines.some((line) => line.includes("3377 seconds") && line.includes("asleep"))).toBe(
      true,
    );
  } finally {
    error.mockRestore();
    await removePath(repo);
  }
});
