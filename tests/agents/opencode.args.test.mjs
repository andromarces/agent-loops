import { afterEach, expect, test, vi } from "vite-plus/test";
import { runOpenCode } from "../../src/agents/opencode.mjs";
import { exec } from "../../src/lib/exec.mjs";
import { logInfo } from "../../src/lib/log.mjs";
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
      turnEnd: true,
      env: { PWD: "/dir" },
    },
  );
  expect(state.model).toBe("claude-3-5");
  expect(state.effort).toBe("high");
  expect(logInfo).toHaveBeenCalledWith(expect.stringContaining("claude-3-5#high"));
});

/** Returns the permission rules from the read-only per-turn config on the last opencode call. */

function readOnlyPermissions() {
  const call = vi.mocked(exec).mock.calls.at(-1);
  return JSON.parse(call[2].env.OPENCODE_CONFIG_CONTENT).permissions;
}

// Usefulness: verifies a read-only turn maps to --agent plan, so the plan agent supplies the base
// read-only guard (issue #90).
test("opencode maps a read-only turn to the plan agent", async () => {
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
      turnEnd: true,
      env: expect.any(Object),
    },
  );
});

// Usefulness: verifies the read-only turn denies the subagent action through OPENCODE_CONFIG_CONTENT,
// so the plan agent cannot launch session-model subagents (issue #90).
test("opencode denies the subagent action on a read-only turn", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", readOnly: true });

  expect(readOnlyPermissions()).toContainEqual({
    action: "subagent",
    resource: "*",
    effect: "deny",
  });
});

// Usefulness: verifies the read-only turn denies the edit action through OPENCODE_CONFIG_CONTENT, so
// a global permissions allow that resolves after the plan agent's edit deny cannot restore the edit
// and write tools (issue #107).
test("opencode denies the edit action on a read-only turn", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", readOnly: true });

  expect(readOnlyPermissions()).toContainEqual({
    action: "edit",
    resource: "*",
    effect: "deny",
  });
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

// Usefulness: verifies a no-shell worker turn denies the shell through the per-turn config, with no
// allow rule, so the read, edit, and connector tools keep their access (ADR 0243).
test("opencode denies the shell on a no-shell worker turn", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", noShell: true });

  expect(exec).toHaveBeenCalledWith("opencode", ["run", "--standalone", "--format", "json"], {
    cwd: "/dir",
    input: "oc prompt",
    timeout: undefined,
    signal: undefined,
    role: undefined,
    turnEnd: true,
    env: { PWD: "/dir", OPENCODE_CONFIG_CONTENT: '{"permission":{"bash":"deny"}}' },
  });
});

afterEach(() => vi.unstubAllEnvs());

/** The per-turn config that the adapter passes on its latest call. */
function passedConfig() {
  return JSON.parse(vi.mocked(exec).mock.calls.at(-1)[2].env.OPENCODE_CONFIG_CONTENT);
}

// Usefulness: verifies the denial keeps the inherited MCP connector and the other permission of the
// operator config, so a no-shell worker keeps its connector access (ADR 0243).
test("opencode keeps an inherited connector and unrelated permission when it denies the shell", async () => {
  vi.stubEnv(
    "OPENCODE_CONFIG_CONTENT",
    JSON.stringify({
      mcp: { github: { type: "remote", url: "https://example.invalid/mcp" } },
      permission: { bash: "allow", edit: "allow" },
    }),
  );
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", noShell: true });

  const config = passedConfig();
  expect(config.mcp).toEqual({ github: { type: "remote", url: "https://example.invalid/mcp" } });
  // The exact order matters: the inherited wildcard stays first and the denial is the last rule.
  expect(JSON.stringify(config.permission)).toBe('{"edit":"allow","bash":"deny"}');
});

// Usefulness: verifies the denial rewrites an inherited string permission into the wildcard entry
// and keeps `bash: deny` last, so the installed CLI's last-match rule denies the shell under an
// inherited wildcard allow, on a first and on a resumed worker turn (ADR 0243).
test("opencode puts the shell denial last for an inherited string or wildcard permission", async () => {
  const cases = [
    [{ permission: "deny" }, '{"permission":{"*":"deny","bash":"deny"}}'],
    [{ permission: { bash: "allow", "*": "allow" } }, '{"permission":{"*":"allow","bash":"deny"}}'],
  ];

  for (const [inherited, expected] of cases) {
    vi.stubEnv("OPENCODE_CONFIG_CONTENT", JSON.stringify(inherited));
    for (const sessionId of [null, "sess-oc"]) {
      vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

      const state = { kind: "opencode", sessionId, model: null, effort: null };
      await runOpenCode(state, "oc prompt", { cwd: "/dir", noShell: true });

      const call = vi.mocked(exec).mock.calls.at(-1);
      expect(call[2].env.OPENCODE_CONFIG_CONTENT).toBe(expected);
      // A first turn names no session, and a resumed turn names the stored one.
      const sessionAt = call[1].indexOf("--session");
      if (sessionId === null) {
        expect(sessionAt).toBe(-1);
      } else {
        expect(call[1][sessionAt + 1]).toBe("sess-oc");
      }
    }
  }
});

// Usefulness: verifies an inherited permission of another type fails the turn before the CLI
// starts, with the variable named and no value, because the denial cannot be placed under the
// CLI's rule order (ADR 0243).
test("opencode fails before the CLI starts on an inherited permission of another type", async () => {
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", JSON.stringify({ permission: 42 }));

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const error = await runOpenCode(state, "oc prompt", { cwd: "/dir", noShell: true }).then(
    () => null,
    (err) => err,
  );

  expect(error?.message).toContain("OPENCODE_CONFIG_CONTENT");
  expect(error?.message).not.toContain("42");
  expect(exec).not.toHaveBeenCalled();
});

// Usefulness: verifies an inherited config that is not a JSON object fails the turn before the CLI
// starts, with the variable named and no value, so neither the denial nor the config is dropped
// silently (ADR 0243).
test("opencode fails before the CLI starts on an unparseable inherited config", async () => {
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", '{"permission":');
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const error = await runOpenCode(state, "oc prompt", { cwd: "/dir", noShell: true }).then(
    () => null,
    (err) => err,
  );

  expect(error?.message).toContain("OPENCODE_CONFIG_CONTENT");
  expect(error?.message).not.toContain('"permission":');
  expect(exec).not.toHaveBeenCalled();
});

// Usefulness: verifies a worker turn without the policy leaves the inherited config alone, so the
// operator value reaches the CLI byte for byte (ADR 0243).
test("opencode leaves an inherited config untouched without the policy", async () => {
  const inherited = JSON.stringify({ mcp: { github: { type: "remote" } } });
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", inherited);
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir" });

  const call = vi.mocked(exec).mock.calls.at(-1);
  expect(call[2].env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  expect(process.env.OPENCODE_CONFIG_CONTENT).toBe(inherited);
});

// Usefulness: verifies a reviewer turn keeps its own read-only deny list over an inherited config,
// so a reviewer turn's config handling is unchanged (ADR 0243).
test("opencode keeps the read-only deny list on a reviewer turn over an inherited config", async () => {
  vi.stubEnv(
    "OPENCODE_CONFIG_CONTENT",
    JSON.stringify({ mcp: { github: { type: "remote" } }, permission: { bash: "allow" } }),
  );
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir", readOnly: true });

  const config = passedConfig();
  expect(config).toEqual({
    permissions: [
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "deny" },
    ],
  });
});

// Usefulness: verifies a turn without the policy passes no shell denial, so the config of every
// other turn is unchanged.
test("opencode passes no shell denial without the policy", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("opencode reply"), stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir" });

  const call = vi.mocked(exec).mock.calls.at(-1);
  expect(call[2].env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
});
