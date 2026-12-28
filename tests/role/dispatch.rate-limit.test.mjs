import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { executeRoleCommand } from "../../src/role/index.mjs";
import { writeFakeOpenCode } from "../agents/opencode-helpers.mjs";
import { removePath } from "../fs-helpers.mjs";
import {
  INIT_OVERRIDES,
  cleanup,
  dispatchArgv,
  newRunRepo,
  readRepoState,
  recordingAdapter,
  stdinPrompt,
  withRepo,
} from "./helpers.mjs";

afterEach(cleanup);

// Usefulness: verifies a real fake opencode child end-to-end through role dispatch for a worker.
// Not redundant: the adapter unit test does not exercise dispatch, the envelope, or the turn record.
test("role dispatch ends a long OpenCode rate limit with quota fields and exit 1", async () => {
  const repo = await newRunRepo();
  const dir = await mkdtemp(join(tmpdir(), "role-rate-limit-"));
  const oldPath = process.env.PATH;
  try {
    const flags = INIT_OVERRIDES.map((value) => (value === "fake1" ? "opencode" : value));
    const initial = await executeRoleCommand(
      withRepo(dispatchArgv([...flags, "--worker-model", "p/m1"]), repo),
      {
        agents: { opencode: recordingAdapter([]), fake2: recordingAdapter([]) },
        stdin: stdinPrompt,
      },
    );
    expect(initial.exitCode).toBe(0);
    const retryEvent = JSON.stringify({
      type: "retry",
      attempt: 2,
      error: { type: "provider.rate-limit", status: 429, retryAfterMs: 55525000 },
    });
    const bin = await writeFakeOpenCode(dir, [
      // The model list run of the context limit ends at once (ADR 0414).
      'if (process.argv.includes("models")) process.exit(0);',
      `process.stdout.write(${JSON.stringify(retryEvent)});`,
      "setTimeout(() => process.stdout.write(String.fromCharCode(10)), 20);",
      "setTimeout(() => {}, 30000);",
    ]);
    process.env.PATH = `${bin}${delimiter}${oldPath}`;
    const result = await executeRoleCommand(withRepo(dispatchArgv(), repo), {
      stdin: stdinPrompt,
    });
    expect(result.exitCode).toBe(1);
    expect(result.payload).toMatchObject({
      role: "worker",
      status: "error",
      quotaExhausted: true,
    });
    expect(typeof result.payload.quotaResetAt).toBe("string");
    expect(result.payload.error).toContain("rate limit");
    expect(result.payload.error).not.toContain("Interrupted");
    const state = await readRepoState(repo);
    expect(state.lifecycle).toBe("active");
    expect(state.turns.at(-1)).toMatchObject({
      role: "worker",
      status: "error",
      quotaExhausted: true,
      quotaResetAt: result.payload.quotaResetAt,
    });
  } finally {
    process.env.PATH = oldPath;
    await removePath(dir);
  }
});
