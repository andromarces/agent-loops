import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { runClaude } from "../../src/agents/claude.mjs";
import { exec } from "../../src/lib/exec.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));

vi.mock("../../src/lib/log.mjs", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logInfoFull: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

const NAME = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const SESSION = "11111111-2222-4333-8444-555555555555";
let saved;

beforeEach(() => {
  saved = process.env[NAME];
  delete process.env[NAME];
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValue({
    stdout: JSON.stringify([{ type: "result", session_id: SESSION, result: "ok" }]),
    stderr: "",
  });
});

afterEach(() => {
  if (saved === undefined) delete process.env[NAME];
  else process.env[NAME] = saved;
});

/** The child environment that one turn passes. */
async function childEnv(options, state = { kind: "claude", sessionId: SESSION }) {
  vi.mocked(exec).mockClear();
  await runClaude({ ...state }, "p", { cwd: "/dir", ...options });
  return vi.mocked(exec).mock.calls[0][2].env;
}

const limit = (tokens, named) => ({ contextLimit: { tokens, named } });

// Usefulness: verifies a first turn and a resumed turn of a writing and a read-only role set the
// compaction window, and the read-only variable of the adapter stays.
test("claude sets the compaction window on first and resumed turns", async () => {
  for (const readOnly of [false, true]) {
    for (const sessionId of [null, SESSION]) {
      vi.mocked(exec).mockImplementation(async (_command, args) => ({
        stdout: JSON.stringify([
          {
            type: "result",
            session_id: args[args.indexOf("--session-id") + 1] ?? SESSION,
            result: "ok",
          },
        ]),
        stderr: "",
      }));
      if (sessionId !== null) {
        vi.mocked(exec).mockResolvedValue({
          stdout: JSON.stringify([{ type: "result", session_id: SESSION, result: "ok" }]),
          stderr: "",
        });
      }
      const env = await childEnv(
        { readOnly, ...limit(200_000, false) },
        { kind: "claude", sessionId },
      );

      expect(env[NAME]).toBe("200000");
      expect(env.CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS).toBe(readOnly ? "1" : undefined);
    }
  }
});

// Usefulness: verifies an operator value wins over the default and loses to a named flag, from the
// process environment and from the child environment of the turn.
test("claude keeps an operator window unless the run names the flag", async () => {
  process.env[NAME] = "400000";
  expect(await childEnv(limit(200_000, false))).toBeUndefined();
  expect((await childEnv(limit(120_000, true)))[NAME]).toBe("120000");
  delete process.env[NAME];

  const operator = { env: { [NAME]: "400000" } };
  expect((await childEnv({ ...operator, ...limit(200_000, false) }))[NAME]).toBe("400000");
  expect((await childEnv({ ...operator, ...limit(120_000, true) }))[NAME]).toBe("120000");
});

// Usefulness: verifies Windows reads an operator name in any case, because a copy of the process
// environment is a plain object, and another platform reads the exact name.
test("claude reads the operator window in any case on Windows only", async () => {
  const lower = { env: { [NAME.toLowerCase()]: "400000" }, ...limit(200_000, false) };

  const windows = await childEnv({ ...lower, platform: "win32" });
  expect(windows[NAME]).toBeUndefined();
  expect((await childEnv({ ...lower, platform: "linux" }))[NAME]).toBe("200000");
});

// Usefulness: verifies a turn with no limit, which `off` produces, leaves an operator variable and
// the child environment untouched.
test("claude passes no window when the run has no limit", async () => {
  expect(await childEnv({})).toBeUndefined();
  expect(await childEnv({ env: { [NAME]: "400000" } })).toEqual({ [NAME]: "400000" });
});
