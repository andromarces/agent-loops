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
const MARKER = "AGENT_LOOP_CLAUDE_COMPACT_WINDOW";
const SESSION = "11111111-2222-4333-8444-555555555555";
let saved;

beforeEach(() => {
  saved = [NAME, MARKER].map((name) => [name, process.env[name]]);
  for (const [name] of saved) delete process.env[name];
  vi.mocked(exec).mockReset();
  vi.mocked(exec).mockResolvedValue({
    stdout: JSON.stringify([{ type: "result", session_id: SESSION, result: "ok" }]),
    stderr: "",
  });
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** The child environment that one turn passes. */
async function childEnv(options, state = { kind: "claude", sessionId: SESSION }) {
  vi.mocked(exec).mockClear();
  await runClaude({ ...state }, "p", { cwd: "/dir", ...options });
  return vi.mocked(exec).mock.calls[0][2].env;
}

const limit = (tokens, named) => ({ contextLimit: { tokens, named } });

// Usefulness: verifies writing and read-only roles set the compaction window on first and resumed
// turns. The read-only variable of the adapter stays.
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

// Usefulness: verifies an operator value wins over the default and loses to a named flag. The value
// comes from the process or the child environment.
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
// environment is a plain object. Another platform reads the exact name.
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

/** Makes the environment that a turn gave its child the process environment of the next run. */
async function inherit(options) {
  const env = await childEnv(options);
  for (const [name, value] of Object.entries(env ?? {})) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** The window that the child of one turn reads. */
async function windowOf(options) {
  const env = await childEnv(options);
  return { ...process.env, ...env }[NAME];
}

// Usefulness: verifies a nested run reads the window of an outer run as unset. The inner value is
// smaller, larger, the default, or off.
test("a nested claude turn drops the window that an outer run set", async () => {
  for (const outer of [limit(200_000, false), limit(150_000, true)]) {
    delete process.env[NAME];
    delete process.env[MARKER];
    await inherit(outer);

    expect(await windowOf(limit(100_000, true))).toBe("100000");
    expect(await windowOf(limit(300_000, true))).toBe("300000");
    expect(await windowOf(limit(200_000, false))).toBe("200000");
    expect(await windowOf({})).toBeUndefined();
  }
  delete process.env[MARKER];
});

// Usefulness: verifies an operator value passes through two levels, also when a named outer flag
// replaced it for the outer turns.
test("a nested claude turn keeps the operator window", async () => {
  for (const outer of [limit(200_000, false), limit(150_000, true)]) {
    process.env[NAME] = "400000";
    delete process.env[MARKER];
    await inherit(outer);

    expect(await windowOf(limit(200_000, false))).toBe("400000");
    expect(await windowOf({})).toBe("400000");
    expect(await windowOf(limit(100_000, true))).toBe("100000");

    await inherit(limit(120_000, true));
    expect(await windowOf(limit(200_000, false))).toBe("400000");
  }
  delete process.env[MARKER];
});

// Usefulness: verifies an operator value that differs from the marker of an outer run stays.
test("claude keeps a window that the operator set after an outer run", async () => {
  await inherit(limit(200_000, false));
  process.env[NAME] = "400000";

  expect(await windowOf(limit(200_000, false))).toBe("400000");
  delete process.env[MARKER];
});

// Usefulness: verifies Windows drops an inherited window and marker that use another letter case.
test("claude reads the outer window in any case on Windows", async () => {
  const env = { [NAME.toLowerCase()]: "200000", [MARKER.toLowerCase()]: "200000" };
  const child = await childEnv({ env, ...limit(100_000, false), platform: "win32" });

  expect(child[NAME]).toBe("100000");
  expect(child[MARKER]).toBe("100000");
});
