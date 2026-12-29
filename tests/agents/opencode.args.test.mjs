import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { runAgent } from "../../src/agents/index.mjs";
import { runOpenCode } from "../../src/agents/opencode.mjs";
import { exec } from "../../src/lib/exec.mjs";
import { logInfo, logWarn } from "../../src/lib/log.mjs";
import { textEvent } from "./opencode-helpers.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));

// The dispatch path logs through several entry points, so the mock names them all
// rather than leaving the role and snapshot modules with undefined imports.
vi.mock("../../src/lib/log.mjs", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logInfoFull: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
  setVerbose: vi.fn(),
  setLogsToStderr: vi.fn(),
}));

/** Runs root and temp repo for the dispatch test, removed after it. */

// Usefulness: verifies an explicit model with effort reaches the CLI as model#effort on a worker turn.
test("opencode sends an explicit model#effort", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: "claude-3-5", effort: "high" };
  const response = await runOpenCode(state, "oc prompt", { cwd: "/dir" });

  expect(response).toBe("opencode reply");
  expect(state.sessionId).toBe("sess-oc");
  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--model", "claude-3-5#high"],
    {
      cwd: "/dir",
      input: "oc prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { PWD: "/dir" },
    },
  );
  expect(state.model).toBe("claude-3-5");
  expect(state.effort).toBe("high");
  expect(logInfo).toHaveBeenCalledWith(expect.stringContaining("claude-3-5#high"));
});

// The literals below are the policy, not a copy of the adapter constants. The runtime config names
// the agent that the turn pins, and OpenCode applies it after the operator layers. A later rule can
// still allow a denied action, such as a managed per-agent allow for `plan` or `build` (ADR 0421).
// Each entry denies `opencode_api`, the action of `fetch` on `opencode:///api/` (ADR 0421). An
// ordinary web `fetch` asserts `webfetch`, which only the no-browser entries deny.
const READONLY_CONFIG =
  '{"agent":{"plan":{"permission":{"edit":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const NO_SHELL_CONFIG =
  '{"agent":{"build":{"permission":{"bash":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","opencode_worktree_create":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const READONLY_NO_SHELL_CONFIG =
  '{"agent":{"plan":{"permission":{"edit":"deny","bash":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","opencode_worktree_create":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const NO_BROWSER_CONFIG =
  '{"agent":{"build":{"permission":{"webfetch":"deny","websearch":"deny","browser":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const READONLY_NO_BROWSER_CONFIG =
  '{"agent":{"plan":{"permission":{"edit":"deny","webfetch":"deny","websearch":"deny","browser":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const NO_SHELL_NO_BROWSER_CONFIG =
  '{"agent":{"build":{"permission":{"bash":"deny","webfetch":"deny","websearch":"deny","browser":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","opencode_worktree_create":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const READONLY_NO_SHELL_NO_BROWSER_CONFIG =
  '{"agent":{"plan":{"permission":{"edit":"deny","bash":"deny","webfetch":"deny","websearch":"deny","browser":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","opencode_worktree_create":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';

/** A private turn directory, removed after the test. */
async function newTurnDir() {
  const dir = await mkdtemp(join(tmpdir(), "al-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Runs the plugins in `dirs` against a tool registry that holds `keys`. Returns the keys that stay
 * registered, and the names of `calls` that an `execute.before` hook refuses.
 */
async function runPlugins(dirs, keys, calls) {
  const registry = new Set(keys);
  const transforms = [];
  const hooks = [];
  for (const dir of dirs) {
    const file = join(dir, "plugin.mjs");
    await writeFile(file, await readFile(join(dir, "index.js"), "utf8"), "utf8");
    const { default: plugin } = await import(/* @vite-ignore */ pathToFileURL(file).href);
    await plugin.setup({
      tool: {
        transform: async (change) => transforms.push(change),
        hook: async (name, hook) => hooks.push({ name, hook }),
      },
    });
  }
  for (const change of transforms) change({ remove: (key) => registry.delete(key) });
  const refused = [];
  for (const tool of calls) {
    try {
      for (const { name, hook } of hooks) if (name === "execute.before") await hook({ tool });
    } catch {
      refused.push(tool);
    }
  }
  return { registered: [...registry], refused };
}

/**
 * Asserts that the last CLI child read `entry` plus one plugin of `turnDir`. The plugin must remove
 * the built-in worktree removal, and refuse each name that OpenCode resolves to it.
 */
async function expectRemovalDeny(entry, turnDir) {
  const { env } = vi.mocked(exec).mock.calls.at(-1)[2];
  const { plugins } = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  expect(plugins).toHaveLength(1);
  expect(plugins[0].startsWith(turnDir)).toBe(true);
  expect(env.OPENCODE_CONFIG_CONTENT).toBe(JSON.stringify({ ...JSON.parse(entry), plugins }));
  // `myserver_worktree_remove` is the key of an MCP tool, which has its own registration.
  const kept = ["opencode_worktree_list", "edit", "write", "patch", "myserver_worktree_remove"];
  const result = await runPlugins(
    plugins,
    ["opencode_worktree_remove", ...kept],
    [
      "opencode_worktree_remove",
      "opencode.worktree_remove",
      "opencode.worktree_list",
      "myserver.worktree_remove",
      "execute",
      ...kept,
    ],
  );
  expect(result).toEqual({
    registered: kept,
    refused: ["opencode_worktree_remove", "opencode.worktree_remove"],
  });
}

// Usefulness: verifies a read-only turn pins the plan agent and sends the literal runtime agent
// entry. That entry denies edit, subagent, and the `opencode:///api/` route. A global or per-agent
// operator allow cannot restore them, but a later rule can (issue #107, ADR 0245, ADR 0421). Not
// redundant: the no-shell case below covers the worker turn.
test("opencode sends the read-only agent entry on a read-only turn", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const response = await runOpenCode(state, "oc prompt", { cwd: "/dir", readOnly: true });

  expect(response).toBe("opencode reply");
  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--agent", "plan"],
    {
      cwd: "/dir",
      input: "oc prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { PWD: "/dir", OPENCODE_CONFIG_CONTENT: READONLY_CONFIG },
    },
  );
});

// Usefulness: verifies the no-shell worker entry denies the delegation routes and worktree creation,
// which runs the project start command (issue #2790), and that the turn refuses worktree removal
// (issue #2816). Not redundant: only this case asserts the exact no-shell-only `build` entry.
test("opencode sends the no-shell agent entry on a worker turn and none without the flag", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const turnDir = await newTurnDir();
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", noShell: true, env: { TMPDIR: turnDir } });

  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--agent", "build"],
    {
      cwd: "/dir",
      input: "oc prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { TMPDIR: turnDir, PWD: "/dir", OPENCODE_CONFIG_CONTENT: expect.any(String) },
    },
  );
  await expectRemovalDeny(NO_SHELL_CONFIG, turnDir);

  // The same turn without the flag carries neither the agent nor the runtime config.
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });
  const plain = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(plain, "oc prompt", { cwd: "/dir" });

  expect(exec).toHaveBeenLastCalledWith("opencode", ["run", "--standalone", "--format", "json"], {
    cwd: "/dir",
    input: "oc prompt",
    timeout: undefined,
    signal: undefined,
    role: undefined,
    onStdoutData: expect.any(Function),
    windowsTurnEnd: true,
    turnEnd: true,
    env: { PWD: "/dir" },
  });
});

// Usefulness: verifies the read-only entry of a no-shell worker probe (ADR 0247, ADR 0404). The
// probe keeps the plan agent, and its entry holds the shell, delegation, and worktree creation
// denies. Not redundant: only this case asserts the whole read-only no-shell entry.
test("opencode adds the shell and delegation denies to the read-only agent entry of a no-shell worker probe", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", readOnly: true, noShell: true });

  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--agent", "plan"],
    {
      cwd: "/dir",
      input: "oc prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { PWD: "/dir", OPENCODE_CONFIG_CONTENT: READONLY_NO_SHELL_CONFIG },
    },
  );

  // The plan entry holds every deny of the no-shell worker entry, plus the edit deny.
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });
  const worker = { kind: "opencode", sessionId: null, model: null, effort: null };
  const env = { TMPDIR: await newTurnDir() };
  await runOpenCode(worker, "oc prompt", { cwd: "/dir", noShell: true, env });
  const [probeConfig, workerConfig] = vi
    .mocked(exec)
    .mock.calls.slice(-2)
    .map((call) => JSON.parse(call[2].env.OPENCODE_CONFIG_CONTENT));
  expect(probeConfig.agent.plan.permission).toEqual({
    edit: "deny",
    ...workerConfig.agent.build.permission,
  });
});

// Usefulness: verifies a worker turn of a --worker-no-browser run pins the build agent and sends the
// literal runtime agent entry that denies every classified browser tool and the delegation routes,
// so no operator layer restores browser access (ADR 0244, ADR 0250). Not redundant: the read-only
// case below covers the plan agent, and the no-shell case covers the other policy.
test("opencode sends the no-browser agent entry on a worker turn", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", noBrowser: true });

  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--agent", "build"],
    {
      cwd: "/dir",
      input: "oc prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { PWD: "/dir", OPENCODE_CONFIG_CONTENT: NO_BROWSER_CONFIG },
    },
  );
});

// Usefulness: verifies a read-only worker probe of a --worker-no-browser run keeps the plan agent
// and sends the literal runtime agent entry that denies every classified browser tool and the
// delegation routes, so the probe cannot fetch, search, or drive a browser (ADR 0244, ADR 0250).
// Not redundant: the worker case above covers the build agent.
test("opencode sends the no-browser agent entry on a read-only worker probe", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", readOnly: true, noBrowser: true });

  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--agent", "plan"],
    {
      cwd: "/dir",
      input: "oc prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { PWD: "/dir", OPENCODE_CONFIG_CONTENT: READONLY_NO_BROWSER_CONFIG },
    },
  );
});

// Usefulness: verifies both opt-in policies merge into one runtime agent entry on a worker turn and
// on a read-only worker probe, so the browser deny never replaces the shell deny (ADR 0244). The
// worker turn also refuses worktree removal (issue #2816). Not redundant: the cases above set one
// flag each.
test("opencode combines the shell and browser denials in one agent entry", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const turnDir = await newTurnDir();
  const worker = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(worker, "oc prompt", {
    cwd: "/dir",
    noShell: true,
    noBrowser: true,
    env: { TMPDIR: turnDir },
  });

  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--agent", "build"],
    {
      cwd: "/dir",
      input: "oc prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { TMPDIR: turnDir, PWD: "/dir", OPENCODE_CONFIG_CONTENT: expect.any(String) },
    },
  );
  await expectRemovalDeny(NO_SHELL_NO_BROWSER_CONFIG, turnDir);

  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const probe = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(probe, "oc prompt", {
    cwd: "/dir",
    readOnly: true,
    noShell: true,
    noBrowser: true,
  });

  expect(exec).toHaveBeenLastCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--agent", "plan"],
    {
      cwd: "/dir",
      input: "oc prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { PWD: "/dir", OPENCODE_CONFIG_CONTENT: READONLY_NO_SHELL_NO_BROWSER_CONFIG },
    },
  );
});

// Usefulness: verifies a no-shell `build` turn does not start without its removal deny, when the turn
// has no private directory or the plugin cannot be written (issue #2816). Not redundant: the cases
// above write the plugin.
test("opencode starts no no-shell worker turn without the removal deny", async () => {
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const missing = join(await newTurnDir(), "missing");

  for (const env of [undefined, { TMPDIR: missing }]) {
    await expect(
      runOpenCode(state, "oc prompt", { cwd: "/dir", noShell: true, env }),
    ).rejects.toThrow("worktree removal deny");
  }
  expect(exec).not.toHaveBeenCalled();
});

// Usefulness: verifies a failed private directory stops a no-shell `build` turn also when the caller
// gives a usable `TMPDIR`, and that no plugin stays there (issue #2816). Not redundant: only this case
// runs the directory creation.
test("opencode starts no no-shell worker turn in the TMPDIR of the caller", async () => {
  const callerDir = await newTurnDir();
  const missing = join(callerDir, "missing");
  onTestFinished(() => vi.unstubAllEnvs());
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, missing);

  for (const noBrowser of [false, true]) {
    const state = { kind: "opencode", sessionId: null, model: null, effort: null };
    await expect(
      runAgent(state, "oc prompt", {
        cwd: "/dir",
        noShell: true,
        noBrowser,
        contextLimit: { tokens: 200_000, named: false },
        env: { TMPDIR: callerDir },
      }),
    ).rejects.toThrow("worktree removal deny");
  }
  expect(exec).not.toHaveBeenCalled();
  expect(await readdir(callerDir)).toEqual([]);
});

// Usefulness: verifies the child environment names the turn directory as PWD, so OpenCode opens its
// session in the run work tree even when the operator shell's inherited PWD names the main checkout
// (issue #1678).
test("opencode pins PWD to the turn working directory", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/worktree", env: { PWD: "/main" } });

  expect(vi.mocked(exec).mock.calls[0][2].env?.PWD).toBe("/worktree");
});

// Usefulness: verifies a turn with neither model nor effort passes no --model, so OpenCode
// selects its own default, and the log says so without naming a model.
test("opencode with no model or effort passes no --model and logs the CLI default", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("defaulted reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: "sess-oc", model: null, effort: null };
  const response = await runOpenCode(state, "defaulted prompt", { cwd: "/dir", readOnly: false });

  expect(response).toBe("defaulted reply");
  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--session", "sess-oc"],
    {
      cwd: "/dir",
      input: "defaulted prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { PWD: "/dir" },
    },
  );
  expect(state.model).toBeNull();
  expect(state.effort).toBeNull();
  expect(logInfo).toHaveBeenCalledWith(expect.stringContaining("OpenCode selects its CLI default"));
  expect(logInfo).not.toHaveBeenCalledWith(expect.stringContaining("effective model"));
});

// Usefulness: verifies a worker turn (readOnly false) passes an explicit model without effort as given,
// with no appended default variant and no subagent-denying environment, so the read-only switch does not
// reach worker turns (issue #90).
test("opencode with a model and no effort passes the model unchanged", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("explicit reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: "claude-3-5", effort: null };
  const response = await runOpenCode(state, "explicit prompt", { cwd: "/dir" });

  expect(response).toBe("explicit reply");
  expect(exec).toHaveBeenCalledWith(
    "opencode",
    ["run", "--standalone", "--format", "json", "--model", "claude-3-5"],
    {
      cwd: "/dir",
      input: "explicit prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      onStdoutData: expect.any(Function),
      windowsTurnEnd: true,
      turnEnd: true,
      env: { PWD: "/dir" },
    },
  );
  expect(logInfo).toHaveBeenCalledWith(expect.stringContaining("claude-3-5"));
});

// Usefulness: verifies effort without a model is rejected instead of silently dropping the effort;
// argument validation rejects it at both entry points, and this guards a direct adapter call. The
// message names the role model flag when the role is known, so a pre-upgrade run learns the flag.
test("opencode rejects an effort without a model and names the model flag", async () => {
  const state = { kind: "opencode", sessionId: null, model: null, effort: "low" };

  await expect(runOpenCode(state, "effort prompt", { cwd: "/dir" })).rejects.toThrow(
    "requires an explicit model",
  );
  await expect(
    runOpenCode(state, "effort prompt", { cwd: "/dir", role: "worker" }),
  ).rejects.toThrow("requires --worker-model");
  expect(exec).not.toHaveBeenCalled();
});

// Usefulness: acceptance (ADR 0391) — OpenCode grant adds only an external_directory allow rule.
test("opencode adds an external_directory grant beside the runtime denies", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("ok"), stderr: "" });
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "p", {
    cwd: "/dir",
    readOnly: true,
    noShell: true,
    excerptDir: "/x/y",
  });
  const options = vi.mocked(exec).mock.calls.at(-1)[2];
  const config = JSON.parse(options.env.OPENCODE_CONFIG_CONTENT);
  expect(config.agent.plan.permission.bash).toBe("deny");
  expect(config.agent.plan.permission.edit).toBe("deny");
  expect(config.agent.plan.permission.external_directory).toEqual({
    "/x/y/**": "allow",
  });

  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("ok"), stderr: "" });
  const plain = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(plain, "p", { cwd: "/dir" });
  expect(vi.mocked(exec).mock.calls.at(-1)[2].env).toEqual({ PWD: "/dir" });
});

// Usefulness: acceptance (ADR 0391) — OpenCode merges the grant into the operator config.
test("opencode merges the grant into OPENCODE_CONFIG_CONTENT without changing values", async () => {
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    theme: "dark",
    agent: {
      build: {
        permission: {
          edit: "deny",
          external_directory: { "/other/**": "allow" },
        },
      },
    },
  });
  try {
    vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("ok"), stderr: "" });
    const state = { kind: "opencode", sessionId: null, model: null, effort: null };
    await runOpenCode(state, "p", { cwd: "/dir", excerptDir: "/x/y" });
    const options = vi.mocked(exec).mock.calls.at(-1)[2];
    const merged = JSON.parse(options.env.OPENCODE_CONFIG_CONTENT);
    expect(merged.theme).toBe("dark");
    expect(merged.agent.build.permission.edit).toBe("deny");
    expect(merged.agent.build.permission.external_directory).toEqual({
      "/other/**": "allow",
      "/x/y/**": "allow",
    });
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  }
});

// Usefulness: acceptance (ADR 0391) — unmergeable operator config skips the grant and warns once.
test("opencode skips an unmergeable operator grant and warns once", async () => {
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  const beforeWarn = vi.mocked(logWarn).mock.calls.length;
  const beforeCalls = vi.mocked(exec).mock.calls.length;
  try {
    process.env.OPENCODE_CONFIG_CONTENT = "not json";
    for (let index = 0; index < 2; index += 1) {
      vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("ok"), stderr: "" });
      await runOpenCode({ kind: "opencode", sessionId: null, model: null, effort: null }, "p", {
        cwd: "/dir",
        excerptDir: "/x/y",
      });
    }
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      agent: { build: { permission: "allow" } },
    });
    vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("ok"), stderr: "" });
    await runOpenCode({ kind: "opencode", sessionId: null, model: null, effort: null }, "p", {
      cwd: "/dir",
      excerptDir: "/x/y",
    });
    for (const call of vi.mocked(exec).mock.calls.slice(beforeCalls)) {
      expect(call[2].env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
    }
    expect(vi.mocked(logWarn).mock.calls.length).toBe(beforeWarn + 1);
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  }
});

// Usefulness: acceptance (ADR 0391) — OpenCode skips glob-character paths and keeps ordinary ones.
test("opencode skips a grant path with glob characters and keeps spaces and parentheses", async () => {
  const beforeWarn = vi.mocked(logWarn).mock.calls.length;
  const beforeCalls = vi.mocked(exec).mock.calls.length;
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("ok"), stderr: "" });
  await runOpenCode({ kind: "opencode", sessionId: null, model: null, effort: null }, "p", {
    cwd: "/dir",
    excerptDir: "/x/star*dir",
  });
  expect(vi.mocked(exec).mock.calls.at(-1)[2].env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
  expect(vi.mocked(logWarn).mock.calls.length).toBe(beforeWarn + 1);

  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("ok"), stderr: "" });
  await runOpenCode({ kind: "opencode", sessionId: null, model: null, effort: null }, "p", {
    cwd: "/dir",
    excerptDir: "/Program Files (x86)/sub",
  });
  const options = vi.mocked(exec).mock.calls.at(-1)[2];
  expect(
    JSON.parse(options.env.OPENCODE_CONFIG_CONTENT).agent.build.permission.external_directory,
  ).toEqual({
    "/Program Files (x86)/sub/**": "allow",
  });
  expect(vi.mocked(exec).mock.calls.length).toBeGreaterThan(beforeCalls);
});
