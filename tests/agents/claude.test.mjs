import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { claudeIsolationArgs, runClaude } from "../../src/agents/claude.mjs";
import { exec, ExecError } from "../../src/lib/exec.mjs";
import { redactJsonReplacer } from "../../src/lib/redact.mjs";
import { verifyResolvedModels } from "../../src/lib/continuation.mjs";
import { runChild } from "../../src/child-turn.mjs";
import { cleanRepoGit } from "../git-helpers.mjs";

// `exec` is replaced. The work tree read after a worker turn runs `git` through `execBounded`,
// which answers a clean repository so the tests start no process and the read succeeds.
vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    exec: vi.fn(),
    execBounded: vi.fn(async (command, args, options) =>
      command === "git"
        ? cleanRepoGit(command, args, { ...options, cwd: tmpdir() })
        : actual.execBounded(command, args, options),
    ),
  };
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPACT_VARIABLES = ["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "AGENT_LOOP_CLAUDE_COMPACT_WINDOW"];
let saved;

beforeEach(() => {
  saved = COMPACT_VARIABLES.map((name) => [name, process.env[name]]);
  for (const name of COMPACT_VARIABLES) delete process.env[name];
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** Reads the id the adapter pre-assigned on its latest `exec` call. */
function preassignedId() {
  const args = vi.mocked(exec).mock.calls.at(-1)[1];
  return args[args.indexOf("--session-id") + 1];
}

// Usefulness: verifies claude adapter sends -p, --output-format json --verbose (so the output carries the init event), adds --permission-mode plan when
// readOnly is true, and disables the built-in Explore and Plan research subagents so a read-only turn
// does not spawn hidden subagents on the role model (issue #46). It also verifies a first turn
// pre-assigns a UUID with --session-id (issue #395).
test("claude sends correct argv for initial turn with readOnly", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: null, model: "claude-3-5", effort: null };
  const response = await runClaude(state, "test prompt", {
    cwd: "/path",
    readOnly: true,
  });

  expect(response).toBe("ok");
  expect(state.sessionId).toBe("s1");
  expect(preassignedId()).toMatch(UUID);
  expect(exec).toHaveBeenLastCalledWith(
    "claude",
    [
      "-p",
      "--session-id",
      preassignedId(),
      "--permission-mode",
      "plan",
      "--model",
      "claude-3-5",
      "--output-format",
      "json",
      "--verbose",
    ],
    {
      cwd: "/path",
      input: expect.stringMatching(/^test prompt\n\n\[agent-loop session [0-9a-f-]{36} role \]$/),
      windowsTurnEnd: true,
      timeout: undefined,
      signal: undefined,
      role: undefined,
      env: { CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS: "1" },
    },
  );
});

// Usefulness: issue #1376. A read-only worker probe keeps the plan-mode arguments,
// so the probe write guard is unchanged. A reviewer probe keeps plan mode too.
test("claude runs a worker probe with the plan-mode arguments", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  const state = { kind: "claude", sessionId: null, model: "haiku", effort: null };
  await runClaude(state, "p", { cwd: "/path", readOnly: true, role: "worker" });
  expect(exec).toHaveBeenLastCalledWith(
    "claude",
    [
      "-p",
      "--session-id",
      preassignedId(),
      "--permission-mode",
      "plan",
      "--model",
      "haiku",
      "--output-format",
      "json",
      "--verbose",
    ],
    {
      cwd: "/path",
      input: expect.stringMatching(/^p\n\n\[agent-loop session [0-9a-f-]{36} role worker\]$/),
      windowsTurnEnd: true,
      timeout: undefined,
      signal: undefined,
      role: "worker",
      env: { CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS: "1" },
    },
  );
});

// Usefulness: verifies a read-only reviewer turn selects plan mode and passes no tool allowlist,
// so the probe runs in the CLI's plan mode. The worker test above never runs a reviewer turn.
test("claude runs a reviewer probe with plan mode", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  const state = { kind: "claude", sessionId: null, model: "haiku", effort: null };
  await runClaude(state, "p", { cwd: "/path", readOnly: true, role: "reviewer" });
  const args = vi.mocked(exec).mock.calls.at(-1)[1];
  expect(args).toEqual(expect.arrayContaining(["--permission-mode", "plan"]));
  expect(args).not.toContain("--tools");
});

// Usefulness: verifies claude adapter passes --resume and effort on resume turn, and leaves the worker
// environment untouched so the worker keeps its research subagents.
test("claude resumes session with effort and readOnly false", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify([{ session_id: "s1", type: "result", result: "done" }]),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: "high" };
  const response = await runClaude(state, "follow up", {
    cwd: "/path",
    readOnly: false,
  });

  expect(response).toBe("done");
  expect(exec).toHaveBeenCalledWith(
    "claude",
    ["-p", "--resume", "s1", "--effort", "high", "--output-format", "json", "--verbose"],
    {
      cwd: "/path",
      input: "follow up",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      windowsTurnEnd: true,
    },
  );
});

// Usefulness: verifies the adapter exposes per-model usage, main-loop usage, and total cost from the
// result event as `state.usage`, so the transcript can attribute cost per invocation (issue #47).
test("claude exposes result usage on state", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({
      session_id: "s1",
      result: "ok",
      usage: { input_tokens: 10, output_tokens: 5 },
      modelUsage: { "claude-opus-5": { inputTokens: 12, outputTokens: 6, costUSD: 0.01 } },
      total_cost_usd: 0.01,
    }),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await runClaude(state, "p", { cwd: "/path", readOnly: false });

  expect(state.usage).toEqual({
    models: { "claude-opus-5": { inputTokens: 12, outputTokens: 6, costUSD: 0.01 } },
    mainLoop: { input_tokens: 10, output_tokens: 5 },
    totalCostUsd: 0.01,
  });
});

// Usefulness: verifies a result without usage fields leaves no stale usage on state.
test("claude clears state.usage when the result carries no usage", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify([{ session_id: "s1", type: "result", result: "done" }]),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: null, usage: { stale: 1 } };
  await runClaude(state, "p", { cwd: "/path", readOnly: false });

  expect(state.usage).toBeUndefined();
});

// Usefulness: verifies a failed CLI call that still printed a result event exposes its usage before
// the error propagates, so a failed invocation is not free in the transcript (issue #47).
test("claude exposes usage from stdout when the CLI exits non-zero", async () => {
  const stdout = JSON.stringify({
    session_id: "s1",
    type: "result",
    is_error: true,
    result: "boom",
    total_cost_usd: 0.02,
  });
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude exited with code 1."), { stdout, stderr: "" }),
  );

  const state = { kind: "claude", sessionId: null, model: null, effort: null, usage: { stale: 1 } };
  await expect(runClaude(state, "p", { cwd: "/path", readOnly: false })).rejects.toThrow(
    "claude exited with code 1.",
  );
  expect(state.usage).toEqual({ totalCostUsd: 0.02 });
});

// Usefulness: verifies a failure with unparseable stdout clears stale usage and rethrows.
test("claude clears stale usage when a failed call has no parseable stdout", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude timed out after 5 seconds."), { stdout: "", stderr: "" }),
  );

  const state = { kind: "claude", sessionId: null, model: null, effort: null, usage: { stale: 1 } };
  await expect(runClaude(state, "p", { cwd: "/path", readOnly: false })).rejects.toThrow(
    "timed out",
  );
  expect(state.usage).toBeUndefined();
});

// Usefulness: verifies a failed first turn that printed its session id keeps the id, so the next
// turn resumes that session and its edits (issue #360).
test("claude keeps the session id from a failed first turn", async () => {
  const stdout = JSON.stringify([
    { type: "system", subtype: "init", session_id: "s-failed" },
    { type: "result", is_error: true, session_id: "s-failed", result: "boom" },
  ]);
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude exited with code 1."), { stdout, stderr: "" }),
  );

  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path", readOnly: false })).rejects.toThrow("exited");
  expect(state.sessionId).toBe("s-failed");
});

// Usefulness: verifies a failed resumed turn never changes the stored id.
test("claude keeps the stored session id when a resumed turn fails", async () => {
  const stdout = JSON.stringify({ type: "result", session_id: "s-other", result: "boom" });
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude exited with code 1."), { stdout, stderr: "" }),
  );

  const state = { kind: "claude", sessionId: "s-stored", model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path", readOnly: false })).rejects.toThrow("exited");
  expect(state.sessionId).toBe("s-stored");
});

// Usefulness: verifies a first turn that a timeout or cancel killed, with empty stdout, keeps the
// pre-assigned id, so the next turn resumes the session the CLI saved (issue #395).
test.each([
  ["a timeout", { timedOut: true }],
  ["a cancel", { isCanceled: true }],
  ["a signal", { isTerminated: true }],
])("claude keeps the pre-assigned session id when %s ends a first turn", async (_n, flags) => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude was stopped."), { stdout: "", stderr: "", ...flags }),
  );

  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path", readOnly: false })).rejects.toThrow("stopped");
  expect(state.sessionId).toMatch(UUID);
  expect(state.sessionId).toBe(preassignedId());
});

// Usefulness: verifies the next turn after a killed first turn resumes the kept id when the CLI saved
// its session for this work tree, and passes no --session-id, because the CLI refuses a new id for a
// resumed session (issue #395).
test("claude resumes the pre-assigned id kept from a killed first turn", async () => {
  await withSessionStore(
    () => [],
    async (work) => {
      vi.mocked(exec).mockRejectedValueOnce(
        Object.assign(new Error("claude timed out."), { stdout: "", stderr: "", timedOut: true }),
      );
      const state = { kind: "claude", sessionId: null, model: null, effort: null };
      await expect(runClaude(state, "p", { cwd: work, role: "worker" })).rejects.toThrow(
        "timed out",
      );
      const kept = state.sessionId;
      // The CLI saved the session of the killed turn.
      const config = process.env.CLAUDE_CONFIG_DIR;
      await mkdir(join(config, "projects", "-p"), { recursive: true });
      await writeFile(
        join(config, "projects", "-p", `${kept}.jsonl`),
        JSON.stringify({
          type: "user",
          cwd: work,
          sessionId: kept,
          message: { role: "user", content: `p\n\n${marker(kept, "worker")}` },
        }),
      );

      vi.mocked(exec).mockResolvedValueOnce({
        stdout: JSON.stringify({ session_id: kept, result: "ok" }),
        stderr: "",
      });
      await expect(runClaude(state, "again", { cwd: work, role: "worker" })).resolves.toBe("ok");
      const args = vi.mocked(exec).mock.calls.at(-1)[1];
      expect(args).toEqual(expect.arrayContaining(["--resume", kept]));
      expect(args).not.toContain("--session-id");
    },
  );
});

// Usefulness: verifies a killed first turn whose session the CLI never saved is refused as missing
// before a resume, so the runtime reruns it as a first turn with a new pre-assigned id (issue #395).
test("claude flags the resume of a pre-assigned id that the CLI never saved", async () => {
  await withSessionStore(
    () => [],
    async (work) => {
      vi.mocked(exec).mockRejectedValueOnce(
        Object.assign(new Error("claude timed out."), { stdout: "", stderr: "", timedOut: true }),
      );
      const state = { kind: "claude", sessionId: null, model: null, effort: null };
      await expect(runClaude(state, "p", { cwd: work, role: "worker" })).rejects.toThrow(
        "timed out",
      );
      const kept = state.sessionId;

      const caught = await runClaude(state, "again", { cwd: work, role: "worker" }).catch((e) => e);
      expect(caught.sessionMissing).toBe(true);

      state.sessionId = null;
      vi.mocked(exec).mockResolvedValueOnce({
        stdout: JSON.stringify({ session_id: "s-new", result: "ok" }),
        stderr: "",
      });
      await runClaude(state, "again", { cwd: work, role: "worker" });
      expect(preassignedId()).toMatch(UUID);
      expect(preassignedId()).not.toBe(kept);
    },
  );
});

// Usefulness: verifies a successful first turn adopts the id the CLI reports, even when it differs
// from the pre-assigned one, so the stored id is always one the CLI printed (issue #395).
test("claude adopts the reported id of a first turn over the pre-assigned id", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s-reported", result: "ok" }),
    stderr: "",
  });
  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.sessionId).toBe("s-reported");
});

// Usefulness: verifies a resumed turn never gains a pre-assigned id, so a failed resumed turn keeps
// its stored id (issue #395).
test("claude pre-assigns no id on a resumed turn", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude timed out."), { stdout: "", stderr: "", timedOut: true }),
  );
  const state = { kind: "claude", sessionId: "s-stored", model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow("timed out");
  expect(vi.mocked(exec).mock.calls.at(-1)[1]).not.toContain("--session-id");
  expect(state.sessionId).toBe("s-stored");
});

const MISSING = "No conversation found with session ID: gone";

const missingFailure = (overrides = {}) =>
  Object.assign(new Error("claude exited with code 1."), {
    exitCode: 1,
    stdout: "",
    stderr: MISSING,
    ...overrides,
  });

// Usefulness: verifies the exact Claude Code stderr for the requested id marks the error, so the
// runtime reruns the turn as a first turn (issue #360).
test.each([
  ["the bare line", MISSING],
  ["one LF", `${MISSING}\n`],
  ["one CRLF", `${MISSING}\r\n`],
])("claude flags a resume of a missing session with %s", async (_name, stderr) => {
  vi.mocked(exec).mockRejectedValueOnce(missingFailure({ stderr }));

  const state = { kind: "claude", sessionId: "gone", model: null, effort: null };
  const caught = await runClaude(state, "p", { cwd: "/path" }).catch((e) => e);
  expect(caught.sessionMissing).toBe(true);
});

// Usefulness: verifies a failure that overlaps the missing-session text is not marked, because a
// wrong mark reruns a real failure as a first turn and can repeat its edits (issue #360).
test.each([
  ["a first turn", null, {}],
  ["another session id", "other", {}],
  ["a longer message", "gone", { stderr: `API Error: 529 overloaded. ${MISSING} upstream` }],
  [
    "an extra stderr line",
    "gone",
    {
      stderr: `Error: rate limit
${MISSING}`,
    },
  ],
  ["stdout output", "gone", { stdout: "partial result" }],
  ["a timeout", "gone", { timedOut: true }],
  ["a cancel", "gone", { isCanceled: true }],
  ["a signal", "gone", { isTerminated: true }],
  ["another exit code", "gone", { exitCode: 2 }],
  ["leading spaces", "gone", { stderr: ` ${MISSING}` }],
  ["trailing spaces", "gone", { stderr: `${MISSING} ` }],
  ["trailing spaces before the line ending", "gone", { stderr: `${MISSING} \n` }],
  ["a leading blank line", "gone", { stderr: `\n${MISSING}` }],
  ["a trailing blank line", "gone", { stderr: `${MISSING}\n\n` }],
  ["two CRLF line endings", "gone", { stderr: `${MISSING}\r\n\r\n` }],
  ["a bare carriage return", "gone", { stderr: `${MISSING}\r` }],
  ["a tab", "gone", { stderr: `${MISSING}\t` }],
  ["whitespace on stdout", "gone", { stdout: "\n" }],
  ["an auth failure", "gone", { stderr: "Invalid API key" }],
])("claude does not flag %s", async (_name, sessionId, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(missingFailure(overrides));

  const state = { kind: "claude", sessionId, model: null, effort: null };
  const caught = await runClaude(state, "p", { cwd: "/path" }).catch((e) => e);
  expect(caught.sessionMissing).toBeUndefined();
});

// Usefulness: verifies a resumed turn never changes its id: a different id in the result is
// refused and the stored id stays, as in the Codex, Copilot, and opencode adapters (issue #360).
test("claude refuses a different session id on a resumed turn", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s-other", result: "ok" }),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s-stored", model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow(
    "Claude Code did not resume the expected session.",
  );
  expect(state.sessionId).toBe("s-stored");
});

// Usefulness: verifies a first turn whose result has no text keeps the reported session id, as
// issue #360 requires of every adapter error path. Claude has no later validation that fails the
// turn, so the id and an empty response both reach the caller.
test("claude keeps the session id of a first turn whose result has no text", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify([{ type: "result", session_id: "s-empty" }]),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path" })).resolves.toBe("");
  expect(state.sessionId).toBe("s-empty");
});

// Usefulness: verifies a successful result whose session id is truthy but not a string, such as a
// number or an object, fails the turn with a clear error instead of returning success with no
// stored id. A first turn keeps no id, and a resumed turn keeps its stored id (issue #360).
test.each([
  ["a number", 42],
  ["an object", { id: "x" }],
])("claude rejects %s as the reported session id", async (_name, id) => {
  const stdout = JSON.stringify({ session_id: id, result: "ok" });
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const first = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(runClaude(first, "p", { cwd: "/path" })).rejects.toThrow(
    "Claude Code did not return a session_id.",
  );
  expect(first.sessionId).toBeNull();

  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const resumed = { kind: "claude", sessionId: "stored", model: null, effort: null };
  await expect(runClaude(resumed, "p", { cwd: "/path" })).rejects.toThrow(
    "Claude Code did not return a session_id.",
  );
  expect(resumed.sessionId).toBe("stored");
});

// Usefulness: verifies the adapter selects the first truthy id (an empty id is skipped), then validates
// that selected id, so a later valid id never rescues an invalid or mismatched selected one. A
// resumed turn keeps its stored id on every failure (issue #360).
test.each([
  ["invalid then valid, first turn", [42, "good"], null, "ERR_ID"],
  ["empty then valid, first turn", ["", "good"], null, "good"],
  ["valid then different valid, first turn", ["a", "b"], null, "a"],
  ["invalid then stored, resumed turn", [42, "stored"], "stored", "ERR_ID"],
  ["different then stored, resumed turn", ["other", "stored"], "stored", "ERR_MISMATCH"],
  ["stored then different, resumed turn", ["stored", "other"], "stored", "stored"],
  ["empty then stored, resumed turn", ["", "stored"], "stored", "stored"],
])("claude selects then validates the id: %s", async (_name, ids, requested, expected) => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify([
      ...ids.map((id) => ({ type: "system", session_id: id })),
      { type: "result", result: "ok" },
    ]),
    stderr: "",
  });
  const state = { kind: "claude", sessionId: requested, model: null, effort: null };
  const call = runClaude(state, "p", { cwd: "/path" });

  if (expected === "ERR_ID" || expected === "ERR_MISMATCH") {
    await expect(call).rejects.toThrow(
      expected === "ERR_ID"
        ? "Claude Code did not return a session_id."
        : "Claude Code did not resume the expected session.",
    );
    expect(state.sessionId).toBe(requested);
  } else {
    await expect(call).resolves.toBe("ok");
    expect(state.sessionId).toBe(expected);
  }
});

// Usefulness: verifies the reviewer-only Codex sandbox input changes no claude invocation, so the
// opt-in reaches Codex alone (issue #421).
test("claude invocation is identical with the reviewer sandbox input on and off", async () => {
  vi.mocked(exec).mockClear();
  const reply = { stdout: JSON.stringify({ session_id: "s1", result: "ok" }), stderr: "" };
  vi.mocked(exec).mockResolvedValueOnce(reply).mockResolvedValueOnce(reply);
  const turn = (extra) =>
    runClaude({ kind: "claude", sessionId: null, model: null, effort: null }, "p", {
      cwd: "/dir",
      readOnly: true,
      ...extra,
    });

  await turn({});
  await turn({ sandbox: "workspace-write" });

  // Each first turn pre-assigns its own random id, so compare the invocations without it.
  const [off, on] = vi.mocked(exec).mock.calls.map(([cmd, args, opts]) => {
    const at = args.indexOf("--session-id");
    return [
      cmd,
      args.filter((_, i) => i !== at && i !== at + 1),
      { ...opts, input: opts.input.replace(/[0-9a-f-]{36}/, "<id>") },
    ];
  });
  expect(on).toEqual(off);
});

const IN_USE = (id) => `Error: Session ID ${id} is already in use.`;

// Usefulness: verifies the adapter reports the pre-assigned id through `onSessionAssigned` before
// the CLI starts, so the dispatcher can persist it ahead of a crash (issue #395).
test("claude reports the pre-assigned id before it starts the CLI", async () => {
  const order = [];
  let assigned;
  vi.mocked(exec).mockImplementationOnce(async () => {
    order.push("exec");
    return { stdout: JSON.stringify({ session_id: "s1", result: "ok" }), stderr: "" };
  });
  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await runClaude(state, "p", {
    cwd: "/path",
    onSessionAssigned: async (id) => {
      assigned = id;
      order.push("assigned");
    },
  });
  expect(order).toEqual(["assigned", "exec"]);
  expect(assigned).toBe(preassignedId());

  // A resumed turn assigns nothing.
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  const onSessionAssigned = vi.fn();
  await runClaude(state, "p", { cwd: "/path", onSessionAssigned });
  expect(onSessionAssigned).not.toHaveBeenCalled();
});

// Usefulness: verifies a failed hook stops the turn before the CLI starts, so no unrecorded
// session exists (issue #395).
test("claude starts no CLI when the dispatcher cannot record the pre-assigned id", async () => {
  vi.mocked(exec).mockClear();
  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(
    runClaude(state, "p", {
      cwd: "/path",
      onSessionAssigned: async () => {
        throw new Error("state write failed");
      },
    }),
  ).rejects.toThrow("state write failed");
  expect(exec).not.toHaveBeenCalled();
  expect(state.sessionId).toBeNull();
});

// Usefulness: verifies a first turn that the CLI rejects because the pre-assigned id belongs to an
// existing session keeps no id, so the next turn starts a fresh session and never resumes the
// unrelated one (issue #395).
test("claude never keeps a pre-assigned id that the CLI rejects as in use", async () => {
  vi.mocked(exec).mockImplementationOnce(async (_cmd, args) => {
    const id = args[args.indexOf("--session-id") + 1];
    throw Object.assign(new Error("claude exited with code 1."), {
      exitCode: 1,
      stdout: "",
      stderr: `${IN_USE(id)}\n`,
    });
  });
  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow("exited");
  const rejected = preassignedId();
  expect(state.sessionId).toBeNull();

  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s-fresh", result: "ok" }),
    stderr: "",
  });
  await runClaude(state, "p", { cwd: "/path" });
  const next = vi.mocked(exec).mock.calls.at(-1)[1];
  expect(next).not.toContain("--resume");
  expect(preassignedId()).toMatch(UUID);
  expect(preassignedId()).not.toBe(rejected);
});

// Usefulness: verifies only the exact in-use line for the pre-assigned id counts as a collision,
// so any other failed first turn still keeps its id for the resume (issue #395).
test.each([
  ["another id", () => IN_USE("other"), {}],
  ["a longer message", (id) => `warn ${IN_USE(id)}`, {}],
  ["a timeout", (id) => IN_USE(id), { timedOut: true }],
  ["stdout output", (id) => IN_USE(id), { stdout: "partial" }],
])("claude keeps the pre-assigned id when the failure is %s", async (_n, line, extra) => {
  vi.mocked(exec).mockImplementationOnce(async (_cmd, args) => {
    const id = args[args.indexOf("--session-id") + 1];
    throw Object.assign(new Error("claude exited with code 1."), {
      exitCode: 1,
      stdout: "",
      stderr: line(id),
      ...extra,
    });
  });
  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow("exited");
  expect(state.sessionId).toMatch(UUID);
});

// Usefulness: verifies the adapter tells the dispatcher to drop a rejected pre-assigned id before it
// rethrows, so the id never outlives the rejection in a persisted state file, and that no other
// failure clears the id (issue #395).
test("claude clears the reported id through onSessionAssigned when the CLI rejects it as in use", async () => {
  const calls = [];
  vi.mocked(exec).mockImplementationOnce(async (_cmd, args) => {
    const id = args[args.indexOf("--session-id") + 1];
    throw Object.assign(new Error("claude exited with code 1."), {
      exitCode: 1,
      stdout: "",
      stderr: IN_USE(id),
    });
  });
  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(
    runClaude(state, "p", { cwd: "/path", onSessionAssigned: async (id) => calls.push(id) }),
  ).rejects.toThrow("exited");
  expect(calls).toEqual([preassignedId(), null]);

  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude timed out."), { stdout: "", stderr: "", timedOut: true }),
  );
  const other = [];
  await expect(
    runClaude({ ...state, sessionId: null }, "p", {
      cwd: "/path",
      onSessionAssigned: async (id) => other.push(id),
    }),
  ).rejects.toThrow("timed out");
  expect(other).toEqual([preassignedId()]);
});

// The line that the adapter appends to the prompt of a first turn (issue #395).
const marker = (id, role) => `[agent-loop session ${id} role ${role}]`;

// Ownership of an unconfirmed pre-assigned id (issue #395). A session file is written in a fake
// Claude config directory, in the shape that Claude Code 2.1.292 writes.
async function withSessionStore(files, body) {
  const config = await mkdtemp(join(tmpdir(), "claude-config-"));
  const work = await realpath(await mkdtemp(join(tmpdir(), "claude-work-")));
  try {
    for (const { project, id, cwd, role = "worker", content } of files(work)) {
      await mkdir(join(config, "projects", project), { recursive: true });
      const lines = [
        { type: "queue-operation", sessionId: id },
        {
          type: "user",
          cwd,
          sessionId: id,
          message: { role: "user", content: content ?? `task\n\n${marker(id, role)}` },
        },
      ];
      await writeFile(
        join(config, "projects", project, `${id}.jsonl`),
        lines.map((l) => JSON.stringify(l)).join("\n"),
      );
    }
    vi.stubEnv("CLAUDE_CONFIG_DIR", config);
    await body(work);
  } finally {
    vi.unstubAllEnvs();
    await rm(config, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  }
}

const unconfirmed = (id) => ({
  kind: "claude",
  sessionId: id,
  sessionUnconfirmed: true,
  model: null,
  effort: null,
});

// Usefulness: verifies an unconfirmed id with no session file is refused before any CLI starts and
// is marked missing, so the runtime reruns the turn as a first turn with its preamble (issue #395).
test("claude refuses to resume an unconfirmed id with no session file", async () => {
  vi.mocked(exec).mockClear();
  await withSessionStore(
    () => [],
    async (work) => {
      const state = unconfirmed("11111111-1111-4111-8111-111111111111");
      const caught = await runClaude(state, "p", { cwd: work, role: "worker" }).catch((e) => e);
      expect(caught.sessionMissing).toBe(true);
      expect(exec).not.toHaveBeenCalled();
    },
  );
});

// Usefulness: verifies an unconfirmed id whose session belongs to another work tree is never
// resumed, because an unrelated session can hold the same UUID (issue #395).
test("claude refuses to resume an unconfirmed id whose session belongs to another work tree", async () => {
  vi.mocked(exec).mockClear();
  const id = "22222222-2222-4222-8222-222222222222";
  await withSessionStore(
    () => [{ project: "-elsewhere", id, cwd: "/somewhere/else" }],
    async (work) => {
      const caught = await runClaude(unconfirmed(id), "p", { cwd: work, role: "worker" }).catch(
        (e) => e,
      );
      expect(caught.sessionMissing).toBe(true);
      expect(exec).not.toHaveBeenCalled();
    },
  );
});

// Usefulness: verifies an unconfirmed id whose session file records this work tree is resumed, and
// that a successful turn confirms it (issue #395).
test("claude resumes an unconfirmed id that this work tree owns and confirms it", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  await withSessionStore(
    (work) => [{ project: "-any-encoding", id, cwd: work }],
    async (work) => {
      vi.mocked(exec).mockResolvedValueOnce({
        stdout: JSON.stringify({ session_id: id, result: "ok" }),
        stderr: "",
      });
      const state = unconfirmed(id);
      await expect(runClaude(state, "p", { cwd: work, role: "worker" })).resolves.toBe("ok");
      expect(vi.mocked(exec).mock.calls.at(-1)[1]).toEqual(
        expect.arrayContaining(["--resume", id]),
      );
      expect(state.sessionUnconfirmed).toBeUndefined();
    },
  );
});

// Usefulness: verifies the unconfirmed mark follows what the CLI reported: set on a first turn,
// kept after a failure that printed no id, and cleared by a reported id or a success (issue #395).
test("claude marks a pre-assigned id unconfirmed until the CLI reports the session", async () => {
  const fresh = () => ({ kind: "claude", sessionId: null, model: null, effort: null });

  const killed = fresh();
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude timed out."), { stdout: "", stderr: "", timedOut: true }),
  );
  await runClaude(killed, "p", { cwd: "/path" }).catch(() => {});
  expect(killed.sessionUnconfirmed).toBe(true);

  const reported = fresh();
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("claude exited with code 1."), {
      stdout: JSON.stringify({ type: "result", session_id: "s-reported", result: "boom" }),
      stderr: "",
    }),
  );
  await runClaude(reported, "p", { cwd: "/path" }).catch(() => {});
  expect(reported.sessionId).toBe("s-reported");
  expect(reported.sessionUnconfirmed).toBeUndefined();

  const done = fresh();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  await runClaude(done, "p", { cwd: "/path" });
  expect(done.sessionUnconfirmed).toBeUndefined();
});

// Usefulness: verifies the first prompt of a first turn carries the marker for the pre-assigned id
// and the role, the one thing the ownership check later requires in the first user record
// (issue #395).
test("claude appends the session marker to the prompt of a first turn only", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await runClaude(state, "do it", { cwd: "/path", role: "worker" });
  const input = vi.mocked(exec).mock.calls.at(-1)[2].input;
  expect(input).toBe(`do it\n\n${marker(preassignedId(), "worker")}`);

  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  await runClaude(state, "again", { cwd: "/path", role: "worker" });
  expect(vi.mocked(exec).mock.calls.at(-1)[2].input).toBe("again");
});

// Usefulness: verifies a session of this work tree that the adapter did not start for this id and
// role is never resumed: an unrelated session can share the UUID and the work tree (issue #395).
test.each([
  ["no marker", () => ({ content: "an unrelated task" })],
  ["the marker of another role", (id) => ({ role: "reviewer", id })],
  [
    "the marker of another id",
    () => ({ content: marker("44444444-4444-4444-8444-444444444444", "worker") }),
  ],
])("claude refuses to resume an unconfirmed id whose first prompt has %s", async (_n, make) => {
  vi.mocked(exec).mockClear();
  const id = "55555555-5555-4555-8555-555555555555";
  await withSessionStore(
    (work) => [{ project: "-p", id, cwd: work, ...make(id) }],
    async (work) => {
      const caught = await runClaude(unconfirmed(id), "p", { cwd: work, role: "worker" }).catch(
        (e) => e,
      );
      expect(caught.sessionMissing).toBe(true);
      expect(exec).not.toHaveBeenCalled();
    },
  );
});

// Usefulness: verifies an id that is not a canonical UUID is refused before any filesystem path is
// built from it, so a path fragment cannot reach a file outside the projects directory (issue #395).
test.each([
  ["a parent path", "../outside"],
  ["a nested path", "a/b"],
  ["an uppercase UUID", "55555555-5555-4555-8555-55555555555A"],
  ["an empty-looking id", " "],
])("claude refuses an unconfirmed id that is %s without reading a file", async (_n, id) => {
  vi.mocked(exec).mockClear();
  await withSessionStore(
    (work) => [{ project: "-p", id: "55555555-5555-4555-8555-555555555555", cwd: work }],
    async (work) => {
      // A valid session file sits where the traversal would land.
      const config = process.env.CLAUDE_CONFIG_DIR;
      await writeFile(
        join(config, "projects", "outside.jsonl"),
        JSON.stringify({
          type: "user",
          cwd: work,
          sessionId: "../outside",
          message: { content: marker("../outside", "worker") },
        }),
      );
      const caught = await runClaude(unconfirmed(id), "p", { cwd: work, role: "worker" }).catch(
        (e) => e,
      );
      expect(caught.sessionMissing).toBe(true);
      expect(exec).not.toHaveBeenCalled();
    },
  );
});

// Usefulness: verifies a symlinked project directory or session file is never followed out of the
// projects directory, and that only a regular file counts (issue #395).
test.for([
  ["a symlinked project directory", "dir"],
  ["a symlinked session file", "file"],
])("claude refuses an unconfirmed id behind %s", async ([_n, kind], ctx) => {
  vi.mocked(exec).mockClear();
  const id = "66666666-6666-4666-8666-666666666666";
  await withSessionStore(
    (work) => [{ project: "-real", id, cwd: work }],
    async (work) => {
      const config = process.env.CLAUDE_CONFIG_DIR;
      const projects = join(config, "projects");
      try {
        if (kind === "dir") {
          // The valid session lives outside the projects directory, behind a symlinked project.
          await rename(join(projects, "-real"), join(config, "elsewhere"));
          await symlink(join(config, "elsewhere"), join(projects, "-real"), "dir");
        } else {
          await mkdir(join(config, "elsewhere"));
          await rename(
            join(projects, "-real", `${id}.jsonl`),
            join(config, "elsewhere", `${id}.jsonl`),
          );
          await symlink(
            join(config, "elsewhere", `${id}.jsonl`),
            join(projects, "-real", `${id}.jsonl`),
            "file",
          );
        }
      } catch (err) {
        if (err?.code === "EPERM") ctx.skip();
        throw err;
      }
      const caught = await runClaude(unconfirmed(id), "p", { cwd: work, role: "worker" }).catch(
        (e) => e,
      );
      expect(caught.sessionMissing).toBe(true);
      expect(exec).not.toHaveBeenCalled();
    },
  );
});

// Usefulness: verifies a directory named like the session file is not a regular file (issue #395).
test("claude refuses an unconfirmed id whose session path is a directory", async () => {
  vi.mocked(exec).mockClear();
  const id = "77777777-7777-4777-8777-777777777777";
  await withSessionStore(
    () => [],
    async (work) => {
      const dir = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-p", `${id}.jsonl`);
      await mkdir(dir, { recursive: true });
      const caught = await runClaude(unconfirmed(id), "p", { cwd: work, role: "worker" }).catch(
        (e) => e,
      );
      expect(caught.sessionMissing).toBe(true);
      expect(exec).not.toHaveBeenCalled();
    },
  );
});

const resolved = async (result, state = { kind: "claude", sessionId: null, model: null }) => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok", ...result }),
    stderr: "",
  });
  await runClaude(state, "p", { cwd: "/path" });
  return state.resolvedModel;
};

// Usefulness: --continue-from compares the model Claude Code resolved, so a result that names
// exactly one well-formed model in `modelUsage` records it.
test("claude records the one model its result reports as resolvedModel", async () => {
  const state = { kind: "claude", sessionId: null, model: null };
  expect(await resolved({ modelUsage: { "claude-opus-5-5": { inputTokens: 1 } } }, state)).toBe(
    "claude-opus-5-5",
  );
  expect(state.resolvedModelSource).toBe("modelUsage");
});

// Usefulness: a false resolved model would refuse or pass a continuation wrongly. With no `init`
// event, several model keys and every malformed `modelUsage` shape mark the turn unresolved (null).
// That state differs from "not reported" (the field absent).
test.each([
  ["several models", { modelUsage: { a: {}, b: {} } }],
  ["no modelUsage", {}],
  ["an empty object", { modelUsage: {} }],
  ["a string, whose characters are not keys", { modelUsage: "x" }],
  ["an array, whose indexes are not keys", { modelUsage: [{ inputTokens: 1 }] }],
  ["a null", { modelUsage: null }],
  ["a non-object entry", { modelUsage: { "claude-opus-5-5": 7 } }],
  ["a blank key", { modelUsage: { " ": {} } }],
  ["a key with whitespace", { modelUsage: { "claude opus": {} } }],
])("claude marks the turn unresolved for %s", async (_label, result) => {
  expect(await resolved(result)).toBeNull();
});

// Usefulness: the record describes the latest turn, so a turn with unreadable or ambiguous evidence
// replaces an earlier model with unresolved (null) instead of leaving a stale model that a later
// --continue-from would compare against (a false refusal of an unchanged model, or a false pass).
test.each([
  ["no modelUsage", {}],
  ["several models", { modelUsage: { a: {}, b: {} } }],
  ["a malformed modelUsage", { modelUsage: "x" }],
])("claude replaces the earlier resolvedModel with unresolved for %s", async (_label, result) => {
  const state = { kind: "claude", sessionId: null, model: null, resolvedModel: "claude-opus-5-5" };
  expect(await resolved(result, state)).toBeNull();
});

// Usefulness: verifies a single new model replaces the earlier one, so the record describes the
// model the turn named. The table above covers only unresolved evidence.
test("claude replaces the earlier resolvedModel when a turn names another single model", async () => {
  const state = { kind: "claude", sessionId: null, model: null, resolvedModel: "claude-opus-5-5" };
  expect(await resolved({ modelUsage: { "claude-opus-5-6": {} } }, state)).toBe("claude-opus-5-6");
});

// A failure as `exec` throws it: an ExecError that carries the output the child printed.
const execFailure = (overrides = {}) =>
  Object.assign(new Error("claude exited with code 1."), {
    name: "ExecError",
    exitCode: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
    ...overrides,
  });

const failedState = () => ({
  kind: "claude",
  sessionId: null,
  model: null,
  resolvedModel: "claude-opus-5-5",
});

// Usefulness: the session ran on the model a failed turn names, so the record must follow it. Probe from
// review: a failed turn named B while the record kept A, so a probe of B refused and a probe of A passed.
test("claude records the model a failed turn names, replacing the earlier one", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    execFailure({
      stdout: JSON.stringify({ session_id: "s1", modelUsage: { "claude-opus-5-6": {} } }),
    }),
  );
  const state = failedState();
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow("exited");
  expect(state.resolvedModel).toBe("claude-opus-5-6");
});

// Usefulness: a turn that ran and named no single model may have run on another model, so the record
// becomes unresolved, on every failure path that writes the transcript: a non-zero exit with no or
// ambiguous output, a timeout, a cancel, a signal, and an exit 0 with output that does not parse.
test.each([
  ["a non-zero exit with no output", execFailure()],
  [
    "a non-zero exit with several models",
    execFailure({ stdout: JSON.stringify({ modelUsage: { a: {}, b: {} } }) }),
  ],
  ["a non-zero exit with output that is not JSON", execFailure({ stdout: "oops" })],
  ["a timeout", execFailure({ timedOut: true })],
  ["a cancel", execFailure({ isCanceled: true })],
  ["a signal", execFailure({ isTerminated: true, exitCode: undefined })],
])("claude marks the record unresolved after %s", async (_label, failure) => {
  vi.mocked(exec).mockRejectedValueOnce(failure);
  const state = failedState();
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow();
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: verifies an exit 0 with unparseable output clears the model, so a malformed reply
// leaves no stale model behind.
test("claude marks the record unresolved after an exit 0 whose output does not parse", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: "not json", stderr: "" });
  const state = failedState();
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow();
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: the record describes the session the role keeps. A session that cannot be established
// from the output (no session_id) may have run on any model, so the record is unresolved even when the
// output names one.
test("claude marks the record unresolved when the output names no session", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ result: "ok", modelUsage: { "claude-opus-5-6": {} } }),
    stderr: "",
  });
  const state = failedState();
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow("session_id");
  expect(state.resolvedModel).toBeNull();
});

const namingB = (sessionId) => ({
  session_id: sessionId,
  result: "ok",
  modelUsage: { "claude-opus-5-6": {} },
});

// Usefulness: reported outcome. A resumed turn whose output is another session naming B keeps the
// original session id, so the record must not become B (a continuation would refuse A and accept B
// against the session the role keeps). The record is unresolved, so a continuation compares nothing.
test("claude does not record the model of a session the role does not keep", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: JSON.stringify(namingB("s-other")), stderr: "" });
  const state = { ...failedState(), sessionId: "s-kept" };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow("did not resume");
  expect(state.sessionId).toBe("s-kept");
  expect(state.resolvedModel).toBeNull();

  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    for (const now of ["claude-opus-5-5", "claude-opus-5-6"]) {
      const roles = {
        orchestrator: { kind: "codex", model: null, effort: null, resolvedModel: undefined },
        worker: { ...state, resolvedModel: state.resolvedModel },
        reviewer: { kind: "agy", model: null, effort: null, resolvedModel: undefined },
      };
      const probe = vi.fn(async (probed) => {
        probed.resolvedModel = now;
      });
      await expect(verifyResolvedModels(roles, { probe })).resolves.toBeUndefined();
      expect(probe).not.toHaveBeenCalled();
    }
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

// Usefulness: a resumed turn that reports the retained session records its model, and a first turn
// records the session it adopts.
test("claude records the model of the retained or adopted session", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: JSON.stringify(namingB("s-kept")), stderr: "" });
  const resumed = { ...failedState(), sessionId: "s-kept" };
  await runClaude(resumed, "p", { cwd: "/path" });
  expect(resumed.resolvedModel).toBe("claude-opus-5-6");

  vi.mocked(exec).mockResolvedValueOnce({ stdout: JSON.stringify(namingB("s-new")), stderr: "" });
  const first = failedState();
  await runClaude(first, "p", { cwd: "/path" });
  expect(first.sessionId).toBe("s-new");
  expect(first.resolvedModel).toBe("claude-opus-5-6");
});

// Usefulness: the same session rule holds on a failed turn: only evidence of the kept session records,
// and a failed output with no session, or another one, is unresolved.
test.each([
  ["the retained session", "s-kept", "claude-opus-5-6"],
  ["another session", "s-other", null],
  ["no session", undefined, null],
])("claude failed turn that reports %s", async (_label, reported, expected) => {
  vi.mocked(exec).mockRejectedValueOnce(
    execFailure({ stdout: JSON.stringify({ ...namingB(reported) }) }),
  );
  const state = { ...failedState(), sessionId: "s-kept" };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow();
  expect(state.sessionId).toBe("s-kept");
  expect(state.resolvedModel).toBe(expected);
});

// Usefulness: verifies a failed first turn records the model only when it adopts the reported
// session, so a model from an unadopted session is not recorded.
test("claude failed first turn records the model only with the session it adopts", async () => {
  vi.mocked(exec).mockRejectedValueOnce(execFailure({ stdout: JSON.stringify(namingB("s-new")) }));
  const adopted = failedState();
  await expect(runClaude(adopted, "p", { cwd: "/path" })).rejects.toThrow();
  expect(adopted.sessionId).toBe("s-new");
  expect(adopted.resolvedModel).toBe("claude-opus-5-6");

  vi.mocked(exec).mockRejectedValueOnce(
    execFailure({ stdout: JSON.stringify(namingB(undefined)) }),
  );
  const none = failedState();
  await expect(runClaude(none, "p", { cwd: "/path" })).rejects.toThrow();
  // The pre-assigned id stays when the output names no session (#395), and its model is unknown.
  expect(none.sessionId).toBe(preassignedId());
  expect(none.resolvedModel).toBeNull();
});

// Usefulness: a process that never started ran no model, so the record stays: a spawn failure leaves
// the earlier state, and the earlier session is unchanged.
test("claude leaves the record alone when the process never started", async () => {
  vi.mocked(exec).mockRejectedValueOnce(execFailure({ exitCode: undefined }));
  const state = failedState();
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow();
  expect(state.resolvedModel).toBe("claude-opus-5-5");
});

// Usefulness: a resume of a missing session ran no model turn, but the rerun as a first turn does: the
// record follows the rerun, and a rerun that fails too leaves it unresolved, never the stale model.
test("claude record follows the rerun after a missing session", async () => {
  vi.mocked(exec)
    .mockRejectedValueOnce(missingFailure({ name: "ExecError", timedOut: false }))
    .mockResolvedValueOnce({
      stdout: JSON.stringify({
        session_id: "s2",
        result: "Conclusion: done\nWhy: ok\nBlockers: none",
        modelUsage: { "claude-opus-5-6": {} },
      }),
      stderr: "",
    });
  const state = { ...failedState(), sessionId: "gone" };
  const outcome = await runChild({ role: state, roleName: "worker", prompt: "t", cwd: "/path" });
  expect(outcome.status).toBe("ok");
  expect(state.resolvedModel).toBe("claude-opus-5-6");

  vi.mocked(exec)
    .mockRejectedValueOnce(missingFailure({ name: "ExecError", timedOut: false }))
    .mockRejectedValueOnce(execFailure());
  const again = { ...failedState(), sessionId: "gone" };
  const failed = await runChild({ role: again, roleName: "worker", prompt: "t", cwd: "/path" });
  expect(failed.status).toBe("error");
  expect(again.resolvedModel).toBeNull();
});

const eventsOf = (...events) => ({ stdout: JSON.stringify(events), stderr: "" });
// A system event that is not `init`, so these cases read the model from `modelUsage`.
const systemEvent = (session_id) => ({ type: "system", subtype: "status", session_id });
const resultEvent = (session_id, models = { "claude-opus-5-6": {} }) => ({
  type: "result",
  ...(session_id === undefined ? {} : { session_id }),
  result: "ok",
  modelUsage: models,
});

// Usefulness: one consistent source. With an array of events, the model counts only when the event that
// carries it also names the session, and every event of the output names that one session. Reported
// fixture: a system event names the retained session while the result event with `modelUsage` names
// another, so the old selection kept session s-kept with the model of s-other.
test.each([
  ["a result event of another session", [systemEvent("s-kept"), resultEvent("s-other")]],
  ["a result event with no session", [systemEvent("s-kept"), resultEvent(undefined)]],
  ["a later event of another session", [resultEvent("s-kept"), systemEvent("s-other")]],
  ["a malformed session on one event", [resultEvent("s-kept"), { type: "x", session_id: 7 }]],
  [
    "two result events that disagree on the model",
    [resultEvent("s-kept"), resultEvent("s-kept", { "claude-opus-5-5": {} })],
  ],
])("claude records unresolved for %s in an array of events", async (_label, events) => {
  vi.mocked(exec).mockResolvedValueOnce(eventsOf(...events));
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" }).catch(() => {});
  expect(state.sessionId).toBe("s-kept");
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: a normal single-session array still records the model of its result event.
test("claude records the model of a single-session array of events", async () => {
  vi.mocked(exec).mockResolvedValueOnce(eventsOf(systemEvent("s-kept"), resultEvent("s-kept")));
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBe("claude-opus-5-6");

  vi.mocked(exec).mockResolvedValueOnce(
    eventsOf(
      systemEvent("s-new"),
      resultEvent("s-new", { "claude-opus-5-6": {} }),
      resultEvent("s-new", { "claude-opus-5-6": {} }),
    ),
  );
  const first = failedState();
  await runClaude(first, "p", { cwd: "/path" });
  expect(first.sessionId).toBe("s-new");
  expect(first.resolvedModel).toBe("claude-opus-5-6");
});

// Usefulness: the same single-source rule holds on a failed turn.
test("claude failed turn with mixed sessions in an array records unresolved", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    execFailure({ stdout: JSON.stringify([systemEvent("s-kept"), resultEvent("s-other")]) }),
  );
  const state = { ...failedState(), sessionId: "s-kept" };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow();
  expect(state.resolvedModel).toBeNull();

  vi.mocked(exec).mockRejectedValueOnce(
    execFailure({ stdout: JSON.stringify([systemEvent("s-kept"), resultEvent("s-kept")]) }),
  );
  const same = { ...failedState(), sessionId: "s-kept" };
  await expect(runClaude(same, "p", { cwd: "/path" })).rejects.toThrow();
  expect(same.resolvedModel).toBe("claude-opus-5-6");
});

const initEvent = (session_id, model) => ({ type: "system", subtype: "init", session_id, model });

// Usefulness: issue #566. The init event names the main-loop model, so a turn whose `modelUsage` lists a
// subagent or helper model beside it records the main-loop model instead of unresolved.
test("claude records the init model for a turn whose modelUsage names several models", async () => {
  vi.mocked(exec).mockResolvedValueOnce(
    eventsOf(
      initEvent("s-kept", "claude-sonnet-5-5"),
      resultEvent("s-kept", { "claude-sonnet-5-5": {}, "claude-haiku-5-5": {} }),
    ),
  );
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBe("claude-sonnet-5-5");
});

// Usefulness: issue #1376. Plan mode answers a requested haiku turn on another model. The
// `init` event still names haiku, so the one `modelUsage` model is the model that answered.
test("claude records the modelUsage model when the single init model differs", async () => {
  vi.mocked(exec).mockResolvedValueOnce(
    eventsOf(
      initEvent("s-kept", "claude-haiku-5-5"),
      resultEvent("s-kept", { "claude-sonnet-5-5": {} }),
    ),
  );
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBe("claude-sonnet-5-5");
  expect(state.resolvedModelSource).toBe("modelUsage");
});

// Usefulness: issue #1376. In these five rows, `init` names `claude-opus-5-6`. Each successful turn
// records that model with source `init`.
test.each([
  ["one key equal to init", { "claude-opus-5-6": {} }],
  ["no modelUsage", null],
  ["an empty modelUsage", {}],
  ["a malformed modelUsage", "x"],
  ["several keys that include init", { "claude-opus-5-6": {}, "claude-haiku-5-5": {} }],
])("claude records the init model for %s", async (_label, modelUsage) => {
  const result =
    modelUsage === null
      ? { type: "result", session_id: "s-kept", result: "ok" }
      : resultEvent("s-kept", modelUsage);
  vi.mocked(exec).mockResolvedValueOnce(eventsOf(initEvent("s-kept", "claude-opus-5-6"), result));
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBe("claude-opus-5-6");
  expect(state.resolvedModelSource).toBe("init");
});

// Usefulness: covers failed turns. In this fixture, `init` names `claude-opus-5-6`. The keys
// `claude-opus-5-6` and `a` record that model. The keys `a` and `b` record `null`.
test.each([
  ["include", { "claude-opus-5-6": {}, a: {} }, "claude-opus-5-6"],
  ["omit", { a: {}, b: {} }, null],
])(
  "claude reads a failed turn whose several modelUsage keys %s the init model",
  async (_label, modelUsage, expected) => {
    vi.mocked(exec).mockRejectedValueOnce(
      execFailure({
        stdout: JSON.stringify([
          initEvent("s-kept", "claude-opus-5-6"),
          resultEvent("s-kept", modelUsage),
        ]),
      }),
    );
    const failed = { ...failedState(), sessionId: "s-kept" };
    await expect(runClaude(failed, "p", { cwd: "/path" })).rejects.toThrow();
    expect(failed.resolvedModel).toBe(expected);
  },
);

// Usefulness: issue #2784. In this fixture, `init` names `claude-haiku-5-5`, and `modelUsage` names
// `claude-sonnet-4-6` and `claude-sonnet-5-6`. The successful turn records `null` with no source.
test("claude records unresolved when several modelUsage keys omit the init model", async () => {
  vi.mocked(exec).mockResolvedValueOnce(
    eventsOf(
      initEvent("s-kept", "claude-haiku-5-5"),
      {
        type: "assistant",
        session_id: "s-kept",
        parent_tool_use_id: null,
        message: { model: "claude-sonnet-5-6" },
      },
      resultEvent("s-kept", { "claude-sonnet-4-6": {}, "claude-sonnet-5-6": {} }),
    ),
  );
  const state = {
    ...failedState(),
    sessionId: "s-kept",
    resolvedModel: "claude-sonnet-4-6",
    resolvedModelSource: "init",
  };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBeNull();
  expect(state).not.toHaveProperty("resolvedModelSource");
});

// Usefulness: issue #2784. In both rows, only one of the `init` model and its `modelUsage` key ends
// with `[1m]`, beside a `claude-haiku-5-5` key. Each turn records the `init` model.
test.each([
  ["claude-opus-5-5[1m]", "claude-opus-5-5"],
  ["claude-opus-5-5", "claude-opus-5-5[1m]"],
])("claude keeps the init model %s when modelUsage names it as %s", async (init, key) => {
  vi.mocked(exec).mockResolvedValueOnce(
    eventsOf(
      initEvent("s-kept", init),
      resultEvent("s-kept", { [key]: {}, "claude-haiku-5-5": {} }),
    ),
  );
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBe(init);
});

// Usefulness: issue #2784. In this fixture, `init` names `claude-haiku-5-5`, and two equal result
// events each name only `claude-sonnet-5-6`. The turn records `claude-haiku-5-5`.
test("claude keeps the init model when two result events name the same one other model", async () => {
  const result = resultEvent("s-kept", { "claude-sonnet-5-6": {} });
  vi.mocked(exec).mockResolvedValueOnce(
    eventsOf(initEvent("s-kept", "claude-haiku-5-5"), result, result),
  );
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBe("claude-haiku-5-5");
});

// Usefulness: in this fixture, the `init` model is `{"toString": null}`, and `modelUsage` names two
// Sonnet models. Both rows record `null`. Only the failed row throws, with its `exec` error.
test.each([
  ["a successful turn", false],
  ["a failed turn", true],
])("claude reads an init model object beside several modelUsage keys on %s", async (_l, fails) => {
  const events = [
    initEvent("s-kept", { toString: null }),
    resultEvent("s-kept", { "claude-sonnet-4-6": {}, "claude-sonnet-5-6": {} }),
  ];
  const failure = execFailure({ stdout: JSON.stringify(events) });
  if (fails) {
    vi.mocked(exec).mockRejectedValueOnce(failure);
  } else {
    vi.mocked(exec).mockResolvedValueOnce(eventsOf(...events));
  }
  const state = {
    ...failedState(),
    sessionId: "s-kept",
    resolvedModel: "claude-sonnet-4-6",
    resolvedModelSource: "init",
  };
  const thrown = await runClaude(state, "p", { cwd: "/path" }).then(
    () => null,
    (err) => err,
  );
  expect(thrown).toBe(fails ? failure : null);
  expect(state.resolvedModel).toBeNull();
  expect(state).not.toHaveProperty("resolvedModelSource");
});

// Usefulness: an init event that names no valid model, or two init events that disagree, is ambiguous
// evidence, so the turn is unresolved and never falls back to the helper-prone `modelUsage` key.
test.each([
  ["an init event with no model", [initEvent("s-kept", undefined)]],
  ["an init event with a blank model", [initEvent("s-kept", " ")]],
  ["two init events that disagree", [initEvent("s-kept", "a"), initEvent("s-kept", "b")]],
])("claude records unresolved for %s", async (_label, inits) => {
  vi.mocked(exec).mockResolvedValueOnce(eventsOf(...inits, resultEvent("s-kept")));
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: an init event of another session cannot tie its model to the kept session.
test("claude records unresolved when the init event names another session", async () => {
  vi.mocked(exec).mockResolvedValueOnce(
    eventsOf(initEvent("s-other", "claude-opus-5-6"), resultEvent("s-kept")),
  );
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" }).catch(() => {});
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: an `init` event with no session cannot be tied to the session the role keeps, so its model
// must not resolve the turn, on a successful turn and on a failed one. Reviewer blocker on PR #576.
test.each([
  ["a successful turn", false],
  ["a failed turn", true],
])("claude records unresolved for a sessionless init event on %s", async (_label, fails) => {
  const events = [
    { type: "system", subtype: "init", model: "claude-opus-5-6" },
    resultEvent("s-kept"),
  ];
  if (fails) {
    vi.mocked(exec).mockRejectedValueOnce(execFailure({ stdout: JSON.stringify(events) }));
  } else {
    vi.mocked(exec).mockResolvedValueOnce(eventsOf(...events));
  }
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" }).catch(() => {});
  expect(state.resolvedModel).toBeNull();
});

// Usefulness: a sessionless init model must not reach the --continue-from comparison. The turn records
// unresolved, so the check probes nothing and refuses nothing, even though the model differs from the
// earlier run.
test("a sessionless init model does not drive the continuation check", async () => {
  vi.mocked(exec).mockResolvedValueOnce(
    eventsOf({ type: "system", subtype: "init", model: "claude-opus-5-6" }, resultEvent("s-kept")),
  );
  const state = { ...failedState(), sessionId: "s-kept" };
  await runClaude(state, "p", { cwd: "/path" });
  expect(state.resolvedModel).toBeNull();

  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const roles = {
      orchestrator: { kind: "codex", model: null, effort: null, resolvedModel: undefined },
      worker: { ...state },
      reviewer: { kind: "agy", model: null, effort: null, resolvedModel: undefined },
    };
    const probe = vi.fn();
    await expect(verifyResolvedModels(roles, { probe })).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

// Usefulness: a stored non-string id that reads as a UUID is not owned, so the turn is flagged missing and starts no CLI, as before the shared `isUuid` check (#732); this passes on both sides of that change and pins it.
test("runClaude flags a non-string unconfirmed session id as missing", async () => {
  await withSessionStore(
    () => [],
    async (work) => {
      vi.mocked(exec).mockReset();
      const state = {
        kind: "claude",
        sessionId: ["44444444-4444-4444-8444-444444444444"],
        sessionUnconfirmed: true,
        model: null,
        effort: null,
      };

      const caught = await runClaude(state, "p", { cwd: work, role: "worker" }).catch((e) => e);

      expect(caught.sessionMissing).toBe(true);
      expect(vi.mocked(exec)).not.toHaveBeenCalled();
    },
  );
});

// The capacity reply that Claude Code 2.1.316 wrote for a 529 from a local probe server (issue #1017).
// The exact wording of the result field carries an environment suffix, so the marker reads the
// structured `api_error_status` field instead. No live provider reply confirmed this wording.
const CAPACITY_RESULT = {
  type: "result",
  subtype: "success",
  is_error: true,
  terminal_reason: "api_error",
  api_error_status: 529,
  result:
    "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment. If it persists, check your inference gateway (127.0.0.1:18765).",
  session_id: "s-cap",
};

const capacityInitEvent = { type: "system", subtype: "init", session_id: "s-cap" };

const failedTurn = (events, overrides) =>
  Object.assign(new Error("claude exited with code 1."), {
    exitCode: 1,
    stdout: Array.isArray(events) ? JSON.stringify(events) : events,
    stderr: "",
    ...overrides,
  });

const claudeState = () => ({ kind: "claude", sessionId: null, model: null, effort: null });

// Usefulness: verifies requirement "each adapter with a sourced capacity signal is marked transient" (issue #1017), so a parent retries without reading the error text.
test("claude marks a provider capacity failure transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn([capacityInitEvent, CAPACITY_RESULT]));

  const caught = await runClaude(claudeState(), "p", { cwd: "/path" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies "consecutive capacity failures stay marked" (issue #1017): the last result event decides, so two capacity results still mark the turn.
test("claude keeps the mark when consecutive results are capacity", async () => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn([CAPACITY_RESULT, CAPACITY_RESULT]));

  const caught = await runClaude(claudeState(), "p", { cwd: "/path" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies requirement "a non-capacity failure is never marked" (issue #1017), because a wrong mark makes a parent retry a real fault.
test.each([
  ["another API status", [{ ...CAPACITY_RESULT, api_error_status: 500 }], {}],
  ["an auth failure", [{ ...CAPACITY_RESULT, api_error_status: 401 }], {}],
  [
    "a successful result that quotes the wording",
    [{ ...CAPACITY_RESULT, is_error: false, api_error_status: undefined }],
    {},
  ],
  ["a timeout", [CAPACITY_RESULT], { timedOut: true }],
  ["a cancel", [CAPACITY_RESULT], { isCanceled: true }],
  ["a signal", [CAPACITY_RESULT], { isTerminated: true }],
  ["no events", "", {}],
])("claude does not mark %s transient", async (_name, events, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(events, overrides));

  const caught = await runClaude(claudeState(), "p", { cwd: "/path" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies requirement "only the terminal failure decides" (issue #1017): a later terminal error must not make a parent retry a real fault.
test("claude does not mark a capacity result that a later result replaces", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn([CAPACITY_RESULT, { ...CAPACITY_RESULT, api_error_status: 500 }]),
  );

  const caught = await runClaude(claudeState(), "p", { cwd: "/path" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies requirement "a malformed or truncated final line keeps an earlier decisive event" (issue #1017), so a broken tail cannot hide an overload.
test("claude keeps the mark when the final line is truncated", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(`${JSON.stringify([initEvent, CAPACITY_RESULT])}{"type":"result"`),
  );

  const caught = await runClaude(claudeState(), "p", { cwd: "/path" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// The literal deny list of the installed CLI. It is written out here, not read from the source,
// so removing any one name from the adapter fails this test.
const DENIED_TOOLS = [
  "Bash",
  "PowerShell",
  "EnterWorktree",
  "ExitWorktree",
  "Monitor",
  "Task",
  "LSP",
  "CronCreate",
  "ScheduleWakeup",
  "Workflow",
  "PublishPlugin",
  "DesignSync",
  "RemoteTrigger",
];

// Usefulness: verifies each built-in process-launch tool of the installed CLI reaches the deny on
// a first worker turn and on a resumed one, and that the deny passes no allowlist, so the file and
// connector tools keep their access (ADR 0243).
test("claude denies every process-launch tool on first and resumed worker turns", async () => {
  for (const sessionId of [null, "sess-resumed"]) {
    // A first turn pre-assigns its id, so the mock answers with the id the argv named.
    vi.mocked(exec).mockImplementationOnce(async (_command, argv) => {
      const first = argv.indexOf("--session-id");
      return {
        stdout: JSON.stringify({
          session_id: first === -1 ? "sess-resumed" : argv[first + 1],
          result: "ok",
        }),
        stderr: "",
      };
    });

    const state = { kind: "claude", sessionId, model: null, effort: null };
    await runClaude(state, "test prompt", { cwd: "/path", readOnly: false, noShell: true });

    const args = vi.mocked(exec).mock.calls.at(-1)[1];
    const deny = args[args.indexOf("--disallowedTools") + 1];
    expect(deny.split(",")).toEqual(DENIED_TOOLS);
    expect(args).not.toContain("--allowedTools");
    expect(args).not.toContain("--tools");
  }
});

// Usefulness: verifies a turn without the policy passes no shell denial, so the argv of every other
// turn is unchanged.
test("claude passes no shell denial without the policy", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: null };
  await runClaude(state, "test prompt", { cwd: "/path", readOnly: false });

  const args = vi.mocked(exec).mock.calls.at(-1)[1];
  expect(args).not.toContain("--disallowedTools");
  expect(args).not.toContain("--no-chrome");
});

// The literal browser deny list of the installed CLI, written out here rather than read from the
// source, so removing either name from the adapter fails this test.
const BROWSER_DENIED_TOOLS = ["WebFetch", "WebSearch"];

// Usefulness: verifies each built-in browser-access tool of the installed CLI reaches the deny and
// the Chrome integration is switched off on a first and on a resumed worker turn, so a later turn
// cannot reach the network through a browser tool (ADR 0244).
test("claude denies every browser tool on first and resumed worker turns", async () => {
  for (const sessionId of [null, "sess-resumed"]) {
    vi.mocked(exec).mockImplementationOnce(async (_command, argv) => {
      const first = argv.indexOf("--session-id");
      return {
        stdout: JSON.stringify({
          session_id: first === -1 ? "sess-resumed" : argv[first + 1],
          result: "ok",
        }),
        stderr: "",
      };
    });

    const state = { kind: "claude", sessionId, model: null, effort: null };
    await runClaude(state, "test prompt", { cwd: "/path", readOnly: false, noBrowser: true });

    const args = vi.mocked(exec).mock.calls.at(-1)[1];
    const deny = args[args.indexOf("--disallowedTools") + 1];
    expect(deny.split(",")).toEqual(BROWSER_DENIED_TOOLS);
    expect(args).toContain("--no-chrome");
    expect(args).not.toContain("--allowedTools");
    expect(args).not.toContain("--tools");
  }
});

// Usefulness: verifies the two opt-in policies combine into one deny that keeps both literal sets,
// and that the browser policy still switches Chrome off (ADR 0244).
test("claude combines the shell and browser denials on a worker turn", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: null };
  await runClaude(state, "test prompt", {
    cwd: "/path",
    readOnly: false,
    noShell: true,
    noBrowser: true,
  });

  const args = vi.mocked(exec).mock.calls.at(-1)[1];
  const deny = args[args.indexOf("--disallowedTools") + 1];
  expect(deny.split(",")).toEqual([...DENIED_TOOLS, ...BROWSER_DENIED_TOOLS]);
  expect(args).toContain("--no-chrome");
});

// Usefulness: verifies Claude records contextTokens from the final assistant message request.
test("claude records contextTokens from the final assistant message usage", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify([
      {
        type: "assistant",
        session_id: "s1",
        message: { usage: { input_tokens: 99, cache_read_input_tokens: 1 } },
      },
      {
        type: "assistant",
        session_id: "s1",
        message: {
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 3,
          },
        },
      },
      {
        type: "result",
        session_id: "s1",
        result: "ok",
        usage: {
          input_tokens: 500,
          output_tokens: 5,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 3,
        },
      },
    ]),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: null };
  await runClaude(state, "p", { cwd: "/path", readOnly: false });

  expect(state.contextTokens).toBe(33);
});

// Usefulness: verifies Claude records no contextTokens when only aggregate result usage exists.
test("claude leaves contextTokens unset when no assistant message names usage", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({
      session_id: "s1",
      result: "ok",
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: null };
  await runClaude(state, "p", { cwd: "/path", readOnly: false });

  expect(state.contextTokens).toBeUndefined();
});

// Usefulness: a compact_boundary event of the role session sets the compaction signal for the turn.
test("claude sets conversationCompacted for a matching compact_boundary event", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify([
      { type: "system", subtype: "init", session_id: "s1", model: "haiku" },
      { type: "system", subtype: "compact_boundary", session_id: "s1" },
      { type: "result", session_id: "s1", result: "ok" },
    ]),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: null };
  await runClaude(state, "p", { cwd: "/path" });

  expect(state.conversationCompacted).toBe(true);
});

// Usefulness: another session id, a parent tool use, and a sidechain mark each exclude a compaction event.
test.each([
  ["another session id", { session_id: "other" }],
  ["a parent tool use", { session_id: "s1", parent_tool_use_id: "tool-1" }],
  ["a sidechain mark", { session_id: "s1", isSidechain: true }],
])("claude ignores a compact_boundary event with %s", async (_name, extra) => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify([
      { type: "result", session_id: "s1", result: "ok" },
      {
        type: "system",
        subtype: "compact_boundary",
        ...extra,
      },
    ]),
    stderr: "",
  });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: null };
  await runClaude(state, "p", { cwd: "/path" });

  expect(state.conversationCompacted).toBeUndefined();
});

// Usefulness: verifies #2720: output that is missing or cut short cannot prove that no compaction
// occurred. A complete event list of the session can.
test.each([
  ["only a result object", { type: "result", session_id: "s1", result: "ok" }, true],
  ["no init event", [{ type: "result", session_id: "s1", result: "ok" }], true],
  ["no result event", [{ type: "system", subtype: "init", session_id: "s1" }], true],
  [
    "the init and result events",
    [
      { type: "system", subtype: "init", session_id: "s1" },
      { type: "result", session_id: "s1", result: "ok" },
    ],
    undefined,
  ],
])("claude reports the compaction check of output with %s", async (_name, output, unknown) => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: JSON.stringify(output), stderr: "" });

  const state = { kind: "claude", sessionId: "s1", model: null, effort: null };
  await runClaude(state, "p", { cwd: "/path" });

  expect(state.compactionUnknown).toBe(unknown);
});

// Usefulness: a timed-out turn with empty stdout reads the saved role session file for a new compaction boundary.
test("claude detects a compaction from the saved session file after a timeout with no stdout", async () => {
  vi.mocked(exec).mockImplementationOnce(async (_cmd, args) => {
    const id = args[args.indexOf("--session-id") + 1];
    const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-p");
    await mkdir(projects, { recursive: true });
    await writeFile(
      join(projects, `${id}.jsonl`),
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        isSidechain: false,
        sessionId: id,
        timestamp: new Date().toISOString(),
      }),
    );
    throw Object.assign(new Error("timed out"), { stdout: "", stderr: "", timedOut: true });
  });

  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow("timed out");

  expect(state.sessionId).toBeTruthy();
  expect(state.conversationCompacted).toBe(true);
});

// Usefulness: a session file boundary older than the turn does not count as a new compaction.
test("claude ignores a saved session file boundary from an earlier turn", async () => {
  vi.mocked(exec).mockImplementationOnce(async (_cmd, args) => {
    const id = args[args.indexOf("--session-id") + 1];
    const projects = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-p");
    await mkdir(projects, { recursive: true });
    await writeFile(
      join(projects, `${id}.jsonl`),
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        isSidechain: false,
        sessionId: id,
        timestamp: "2000-01-01T00:00:00.000Z",
      }),
    );
    throw Object.assign(new Error("timed out"), { stdout: "", stderr: "", timedOut: true });
  });

  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await expect(runClaude(state, "p", { cwd: "/path" })).rejects.toThrow("timed out");

  expect(state.conversationCompacted).toBeUndefined();
});

const BOUNDED_OUTPUT_BYTES = 300 * 1024;
const CLAUDE_FILLER = "CLAUDE-STDOUT-FILLER-2714";
const CLAUDE_STDERR_FILLER = "CLAUDE-STDERR-FILLER-2714";
const CLAUDE_NO_DETAIL = "no Claude error event in the output";

const boundedClaudeStdout = (events = [], filler = CLAUDE_FILLER) =>
  JSON.stringify([
    { type: "system", subtype: "init", session_id: "s-bounded" },
    {
      type: "assistant",
      session_id: "s-bounded",
      message: { content: filler + "x".repeat(BOUNDED_OUTPUT_BYTES) },
    },
    {
      type: "user",
      session_id: "s-bounded",
      message: { content: [{ type: "tool_result", content: filler }] },
    },
    ...events,
  ]);

const boundedClaudeFailure = (overrides = {}) =>
  new ExecError("claude exited with code 1.\n\nfull stream", {
    command: "claude",
    exitCode: 1,
    stdout: "",
    stderr: "",
    ...overrides,
  });

const runFailedClaude = async (failure, options = {}) => {
  vi.mocked(exec).mockRejectedValueOnce(failure);
  return runClaude(claudeState(), "p", { cwd: "/path", ...options }).catch((e) => e);
};

// Usefulness: verifies the base acceptance for 300 KB stdout, a gap no other Claude adapter test covers.
test("claude bounds a failed turn with 300 KB of stdout and keeps the terminal result", async () => {
  const stdout = boundedClaudeStdout([
    {
      type: "result",
      is_error: true,
      session_id: "s-bounded",
      result: "API Error: 401 authentication failed",
    },
  ]);
  const failure = boundedClaudeFailure({ stdout });

  const caught = await runFailedClaude(failure);

  expect(caught).toBe(failure);
  expect(caught.message).toContain("claude exited with code 1:");
  expect(caught.message).toContain("API Error: 401 authentication failed");
  expect(caught.message).toContain(`${Buffer.byteLength(stdout)} stdout bytes, 0 stderr bytes`);
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.message).not.toContain(CLAUDE_FILLER);
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe("");
  expect(caught.refusedModel).toBeUndefined();
});

// Usefulness: verifies 300 KB stderr yields a bounded start and end detail, which other tests do not check.
test("claude bounds a failed turn with 300 KB of stderr", async () => {
  const stderr = `${CLAUDE_STDERR_FILLER}${"s".repeat(BOUNDED_OUTPUT_BYTES)}\nError: Invalid API key\n`;
  const failure = boundedClaudeFailure({ stderr });

  const caught = await runFailedClaude(failure);
  const detail = caught.message.match(/^claude exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail).toContain(CLAUDE_STDERR_FILLER);
  expect(detail).toContain("Error: Invalid API key");
  expect(detail).toContain(" ... ");
  expect(detail.length).toBeLessThanOrEqual(500);
  expect(caught.message).toContain(`${Buffer.byteLength(stderr)} stderr bytes`);
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.stdout).toBe("");
  expect(caught.stderr).toBe(stderr);
});

// Usefulness: verifies a multiline secret in stderr is redacted before splitting, which single-line secret tests cannot show.
test("claude redacts a multiline stderr secret before splitting lines", async () => {
  const value = "CLAUDE-FIRST-SECRET-LINE\nCLAUDE-SECOND-SECRET-LINE";
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", value);
  try {
    const stderr = `Error: ${value}\n`;
    const caught = await runFailedClaude(boundedClaudeFailure({ stderr }));

    expect(caught.message).not.toContain("CLAUDE-FIRST-SECRET-LINE");
    expect(caught.message).not.toContain("CLAUDE-SECOND-SECRET-LINE");
    expect(caught.message).toContain("[redacted:AGENT_LOOP_TEST_SECRET]");
    expect(caught.stderr).toBe(stderr);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies whole-stderr detail keeps panic, login, and missing-session causes, which label choice loses.
test.each([
  [
    "a Go-style panic with a long stack",
    `panic: runtime error: invalid memory address ${Array.from(
      { length: 20 },
      (_, i) => `\ngoroutine ${i} [running]:\nmain.func${i}()\n\t/app/main.go:${i + 1} +0x123`,
    ).join("")}`,
    "panic: runtime error: invalid memory address",
  ],
  [
    "an unlabeled login failure before a telemetry warning",
    "Invalid API key. Run login.\nwarning: telemetry upload failed\n",
    "Invalid API key. Run login.",
  ],
  [
    "a cache error before the terminal missing-session line",
    "error: cache read failed\nNo conversation found with session ID: gone\n",
    "No conversation found with session ID: gone",
  ],
])("claude keeps the cause for %s", async (_name, stderr, cause) => {
  const caught = await runFailedClaude(boundedClaudeFailure({ stderr }));

  expect(caught.message).toContain(cause);
  expect(caught.message.length).toBeLessThan(700);
});

// Usefulness: verifies a long stderr keeps its start and its end inside the 500-character detail limit.
test("claude keeps the start and end of a long stderr", async () => {
  const stderr = `START-CAUSE-2714 ${"m".repeat(1000)} END-CAUSE-2714`;
  const caught = await runFailedClaude(boundedClaudeFailure({ stderr }));
  const detail = caught.message.match(/^claude exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail).toContain("START-CAUSE-2714");
  expect(detail).toContain("END-CAUSE-2714");
  expect(detail).toContain(" ... ");
  expect(detail.length).toBeLessThanOrEqual(500);
  expect(caught.message.length).toBeLessThan(700);
});

// Usefulness: verifies stderr cause wins over an error-naming subtype while empty stderr falls back to the subtype.
test("claude prefers a stderr cause over error_during_execution", async () => {
  const stdout = boundedClaudeStdout([
    {
      type: "result",
      is_error: true,
      session_id: "s-bounded",
      subtype: "error_during_execution",
    },
  ]);
  const withStderr = await runFailedClaude(
    boundedClaudeFailure({ stdout, stderr: "Error: real execution failure\n" }),
  );
  const withoutStderr = await runFailedClaude(boundedClaudeFailure({ stdout }));

  expect(withStderr.message).toContain("Error: real execution failure");
  expect(withStderr.message).not.toContain("error_during_execution");
  expect(withoutStderr.message).toContain("error_during_execution");
});

// Usefulness: verifies the detail stops at the 500-character limit with ellipsis, which smaller messages do not prove.
test("claude cuts terminal result text longer than 500 characters", async () => {
  const stdout = boundedClaudeStdout([
    { type: "result", is_error: true, session_id: "s-bounded", result: "E".repeat(2000) },
  ]);

  const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));
  const detail = caught.message.match(/^claude exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail).toBe(`${"E".repeat(497)}...`);
  expect(detail).toHaveLength(500);
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.message).not.toContain(CLAUDE_FILLER);
});

// Usefulness: verifies an output with no terminal failure text names the fixed no-detail text, not stdout content.
test("claude names the no-detail text when the output holds no terminal failure", async () => {
  const stdout = boundedClaudeStdout([]);

  const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

  expect(caught.message).toBe(
    `claude exited with code 1: ${CLAUDE_NO_DETAIL} (${Buffer.byteLength(stdout)} stdout bytes, 0 stderr bytes)`,
  );
  expect(caught.message).not.toContain(CLAUDE_FILLER);
});

// Usefulness: verifies the last complete result event decides, so an earlier result cannot name a later failure.
test("claude reads the last error result event and ignores an earlier one", async () => {
  const stdout = boundedClaudeStdout([
    { type: "result", is_error: true, session_id: "s-bounded", result: "earlier provider error" },
    { type: "result", is_error: true, session_id: "s-bounded", result: "terminal provider error" },
  ]);

  const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

  expect(caught.message).toContain("terminal provider error");
  expect(caught.message).not.toContain("earlier provider error");
});

// Usefulness: verifies an error result before a truncated tail stays decisive, so the shared read keeps the event.
test("claude keeps an earlier error result before a truncated tail", async () => {
  const complete = JSON.stringify([
    { type: "system", subtype: "init", session_id: "s-bounded" },
    { type: "result", is_error: true, session_id: "s-bounded", result: "error before truncation" },
  ]);
  const stdout = `${complete}{"type":"result"`;

  const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

  expect(caught.message).toContain("error before truncation");
  expect(caught.message.length).toBeLessThan(700);
});

// Usefulness: verifies a final successful result event never contributes model text, even after an error result.
test("claude ignores a final result event with is_error false", async () => {
  const stdout = boundedClaudeStdout([
    { type: "result", is_error: true, session_id: "s-bounded", result: "earlier provider error" },
    { type: "result", is_error: false, session_id: "s-bounded", result: "model answer text" },
  ]);

  const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

  expect(caught.message).toBe(
    `claude exited with code 1: ${CLAUDE_NO_DETAIL} (${Buffer.byteLength(stdout)} stdout bytes, 0 stderr bytes)`,
  );
  expect(caught.message).not.toContain("earlier provider error");
  expect(caught.message).not.toContain("model answer text");
});

// Usefulness: verifies string errors entries supply the detail when result is absent, which other cases do not cover.
test("claude reads the string errors entries when result is absent", async () => {
  const stdout = boundedClaudeStdout([
    {
      type: "result",
      is_error: true,
      session_id: "s-bounded",
      errors: ["first provider error", 7, null, "second provider error"],
    },
  ]);

  const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

  expect(caught.message).toContain("first provider error second provider error");
});

// Usefulness: verifies an error-naming subtype supplies the detail and a success subtype never does.
test.each([
  ["error_during_execution", "error_during_execution"],
  ["success", CLAUDE_NO_DETAIL],
])("claude reads subtype %s as %s", async (subtype, expected) => {
  const stdout = boundedClaudeStdout([
    { type: "result", is_error: true, session_id: "s-bounded", subtype },
  ]);

  const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

  expect(caught.message).toContain(`claude exited with code 1: ${expected} `);
});

// Usefulness: verifies malformed result fields never throw or hide the original error, which a happy-path test cannot.
test.each([
  ["a number result", { result: 42, errors: "not an array", subtype: {} }, CLAUDE_NO_DETAIL],
  [
    "null and mixed values",
    { result: null, errors: [1, null, { x: 1 }, []], subtype: ["error"] },
    CLAUDE_NO_DETAIL,
  ],
  ["an empty list", { result: "", errors: [], subtype: 200 }, CLAUDE_NO_DETAIL],
  [
    "one valid errors entry",
    { result: { text: "bad" }, errors: [{ x: 1 }, "valid provider error"], subtype: "success" },
    "valid provider error",
  ],
])("claude ignores malformed result fields: %s", async (_name, fields, expected) => {
  const stdout = boundedClaudeStdout([
    { type: "result", is_error: true, session_id: "s-bounded", ...fields },
  ]);
  const failure = boundedClaudeFailure({ stdout });

  const caught = await runFailedClaude(failure);

  expect(caught).toBe(failure);
  expect(caught.message).toContain(`claude exited with code 1: ${expected} `);
  expect(caught.message).not.toContain("[object Object]");
  expect(caught.message).not.toContain("undefined");
  expect(caught.stdout).toBe(stdout);
});

// Usefulness: verifies a timeout, cancel, signal, overflow, or start failure reports its cause alone, hiding 300 KB output.
test.each([
  ["a timeout", { timedOut: true, exitCode: undefined }, "claude timed out after 30 seconds."],
  ["a cancel", { isCanceled: true, exitCode: undefined }, "claude was canceled."],
  [
    "a signal",
    { isTerminated: true, signal: "SIGTERM", exitCode: undefined },
    "claude was killed by SIGTERM.",
  ],
  [
    "an overflow",
    { isMaxBuffer: true, exitCode: 0 },
    "claude output exceeded the buffer limit and was cut.",
  ],
  ["a start failure", { exitCode: undefined }, "claude failed to start."],
])("claude reports only the cause for %s with 300 KB of output", async (_name, flags, expected) => {
  const stdout = boundedClaudeStdout([
    {
      type: "result",
      is_error: true,
      session_id: "s-bounded",
      result: "ignored failure detail",
    },
  ]);
  const stderr = `${CLAUDE_STDERR_FILLER}${"s".repeat(BOUNDED_OUTPUT_BYTES)}`;

  const caught = await runFailedClaude(boundedClaudeFailure({ stdout, stderr, ...flags }), {
    timeout: 30,
  });

  expect(caught.message).toBe(expected);
  expect(caught.message).not.toContain(CLAUDE_FILLER);
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe(stderr);
});

// Usefulness: verifies a secret crossing the 500-character cut is redacted first, so no prefix leaks.
test("claude redacts a secret that crosses the 500-character cut", async () => {
  const value = "SYNTHETIC-VALUE-2714";
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", value);
  try {
    const stdout = boundedClaudeStdout([
      {
        type: "result",
        is_error: true,
        session_id: "s-bounded",
        result: `${"x".repeat(487)}${value} tail`,
      },
    ]);

    const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

    expect(caught.message).toContain("x".repeat(400));
    expect(caught.message).not.toContain(value);
    expect(caught.message).not.toContain(value.slice(0, 6));
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies local paths and the resolved Claude config root become [path], which the copilot test cannot prove.
test("claude replaces local paths and its config root in terminal text", async () => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", "/home/example user/.claude");
  try {
    const cwd = "/home/user/project";
    const configRoot = resolve(cwd, "/home/example user/.claude");
    for (const [text, expected] of [
      [
        "cannot read /home/user/project/a.json because access is denied",
        "cannot read [path] because access is denied",
      ],
      ["open /opt/example/lib/index.js failed", "open [path] failed"],
      ["open ~/x/y now", "open [path] now"],
      ["open file:///home/user/a.js:3 failed", "open [path] failed"],
      [`open "${configRoot}/Client Records/config.json" failed`, 'open "[path]" failed'],
    ]) {
      const stdout = boundedClaudeStdout([
        { type: "result", is_error: true, session_id: "s-bounded", result: text },
      ]);

      const caught = await runFailedClaude(boundedClaudeFailure({ stdout }), { cwd });

      expect(caught.message).toContain(`claude exited with code 1: ${expected} `);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies a non-ExecError keeps its message, so only the exec failure message is bounded.
test("claude leaves a non-ExecError message unchanged", async () => {
  const stdout = boundedClaudeStdout([
    { type: "result", is_error: true, session_id: "s-bounded", result: "provider failed" },
  ]);
  const failure = Object.assign(new Error("custom claude failure\n\nstream"), {
    stdout,
    stderr: "stderr text",
  });

  const caught = await runFailedClaude(failure);

  expect(caught).toBe(failure);
  expect(caught.message).toBe("custom claude failure\n\nstream");
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe("stderr text");
});

// Usefulness: verifies a missing-session ExecError keeps its mark while the message is bounded.
test("claude keeps the missing-session mark on a bounded ExecError", async () => {
  const failure = new ExecError("claude exited with code 1.\n\nfull stream", {
    command: "claude",
    exitCode: 1,
    stdout: "",
    stderr: `${MISSING}\n`,
  });
  vi.mocked(exec).mockRejectedValueOnce(failure);
  const state = { kind: "claude", sessionId: "gone", model: null, effort: null };

  const caught = await runClaude(state, "p", { cwd: "/path" }).catch((e) => e);

  expect(caught).toBe(failure);
  expect(caught.sessionMissing).toBe(true);
  expect(caught.message).toContain("claude exited with code 1:");
  expect(caught.message).toContain(MISSING);
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.refusedModel).toBeUndefined();
  expect(caught.stdout).toBe("");
  expect(caught.stderr).toBe(`${MISSING}\n`);
});

// Usefulness: verifies an in-use ExecError keeps its collision mark and cleared id while the message is bounded.
test("claude keeps the session-in-use mark on a bounded ExecError", async () => {
  const calls = [];
  vi.mocked(exec).mockImplementationOnce(async (_cmd, args) => {
    const id = args[args.indexOf("--session-id") + 1];
    throw new ExecError(`claude exited with code 1.\n\n${IN_USE(id)}`, {
      command: "claude",
      exitCode: 1,
      stdout: "",
      stderr: IN_USE(id),
    });
  });
  const state = { kind: "claude", sessionId: null, model: null, effort: null };

  const caught = await runClaude(state, "p", {
    cwd: "/path",
    onSessionAssigned: async (id) => calls.push(id),
  }).catch((e) => e);

  const rejected = preassignedId();
  expect(caught.message).toContain("claude exited with code 1:");
  expect(caught.message).toContain(IN_USE(rejected));
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.refusedModel).toBeUndefined();
  expect(calls).toEqual([rejected, null]);
  expect(state.sessionId).toBeNull();
});

// Usefulness: verifies a capacity ExecError keeps its transient mark while the message is bounded.
test("claude keeps the capacity mark on a bounded ExecError", async () => {
  const stdout = JSON.stringify([capacityInitEvent, CAPACITY_RESULT]);
  const failure = new ExecError("claude exited with code 1.\n\nfull stream", {
    command: "claude",
    exitCode: 1,
    stdout,
    stderr: "stderr note",
  });
  vi.mocked(exec).mockRejectedValueOnce(failure);

  const caught = await runClaude(claudeState(), "p", { cwd: "/path" }).catch((e) => e);

  expect(caught).toBe(failure);
  expect(caught.transient).toBe("capacity");
  expect(caught.quotaExhausted).toBeUndefined();
  expect(caught.refusedModel).toBeUndefined();
  expect(caught.message).toContain("claude exited with code 1:");
  expect(caught.message).toContain("API Error: Repeated 529 Overloaded errors.");
  expect(caught.message).toContain("stderr bytes");
  expect(caught.message).not.toContain("stderr note");
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe("stderr note");
});
const DOWNLOAD_TOKEN = "SYNTHETIC-DOWNLOAD-TOKEN-2714";
const downloadUrl = (separator) =>
  `https://raw.githubusercontent.com/acme/repo/main/${"p".repeat(300)}/file.txt?a=1${separator}token=${DOWNLOAD_TOKEN}`;
const structuredDownloadUrl = (separator) =>
  `https://raw.githubusercontent.com/acme/repo/main?a=1${separator}token=${DOWNLOAD_TOKEN}&file:///home/user/project/secret.txt`;

// Usefulness: verifies download-token redaction happens before the stderr cut, which plain secret tests cannot show.
test.each([
  ["raw ampersand", "&"],
  ["JSON-escaped separator", "\\u0026"],
])("claude redacts a download token at the kept stderr end for %s", async (_name, separator) => {
  const stderr = `${"w".repeat(320)} ${downloadUrl(separator)}`;

  const caught = await runFailedClaude(boundedClaudeFailure({ stderr }));

  expect(caught.message).not.toContain("SYNTHETIC-DOWNLOAD");
  expect(caught.message).not.toContain("TOKEN-2714");
  expect(caught.message).toContain("[redacted:token]");
});

// Usefulness: verifies a structured field near the cut masks its download token before path replacement and cut.
test.each([
  ["raw ampersand", "&", 417],
  ["JSON-escaped separator", "\\u0026", 412],
])(
  "claude masks a download token in a structured field near the cut for %s",
  async (_name, separator, prefixLength) => {
    const stdout = boundedClaudeStdout([
      {
        type: "result",
        is_error: true,
        session_id: "s-bounded",
        result: `${"z".repeat(prefixLength)} ${structuredDownloadUrl(separator)}`,
      },
    ]);

    const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));
    const serialized = JSON.stringify(
      { status: "error", error: caught.message },
      redactJsonReplacer,
    );

    expect(caught.message).toContain("raw.githubusercontent.com");
    expect(caught.message).toContain("[redacted:token]");
    expect(caught.message).toContain("[path]");
    expect(caught.message).not.toContain("SYNTHETIC-DOWNLOAD");
    expect(serialized).not.toContain("SYNTHETIC-DOWNLOAD");
    expect(serialized).not.toContain("TOKEN-2714");
  },
);

// Usefulness: verifies a surrogate pair split at the head stderr cut becomes well formed within the limit.
test("claude keeps stderr well formed when the head cut splits a surrogate pair", async () => {
  const stderr = `${"a".repeat(247)}😀${"b".repeat(300)}`;

  const caught = await runFailedClaude(boundedClaudeFailure({ stderr }));
  const detail = caught.message.match(/^claude exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail.isWellFormed()).toBe(true);
  expect(detail.length).toBeLessThanOrEqual(500);
  expect(caught.message.isWellFormed()).toBe(true);
});

// Usefulness: verifies a surrogate pair split at the tail stderr cut becomes well formed within the limit.
test("claude keeps stderr well formed when the tail cut splits a surrogate pair", async () => {
  const stderr = `${"a".repeat(300)}😀${"b".repeat(246)}`;

  const caught = await runFailedClaude(boundedClaudeFailure({ stderr }));
  const detail = caught.message.match(/^claude exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail.isWellFormed()).toBe(true);
  expect(detail.length).toBeLessThanOrEqual(500);
  expect(caught.message.isWellFormed()).toBe(true);
});
// Usefulness: verifies JSON-text structured fields redact literal backslash-n secrets before parsing.
test.each([
  [
    "result",
    (secret) => [{ type: "result", is_error: true, session_id: "s-bounded", result: secret }],
  ],
  [
    "errors",
    (secret) => [
      {
        type: "result",
        is_error: true,
        session_id: "s-bounded",
        errors: [secret, "other error"],
      },
    ],
  ],
  [
    "subtype",
    (secret) => [
      { type: "result", is_error: true, session_id: "s-bounded", subtype: `error_${secret}` },
    ],
  ],
])("claude redacts a JSON-text literal backslash-n secret in %s", async (_name, events) => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "PEM-A\\nPEM-B");
  try {
    const stdout = boundedClaudeStdout(events("PEM-A\nPEM-B"));
    const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

    expect(caught.message).not.toContain("PEM-A");
    expect(caught.message).not.toContain("PEM-B");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies JSON-text structured fields mask URL tokens joined across line breaks and hidden hosts.
test.each([
  [
    "line-break join",
    "UNRELATED-SECRET-2714",
    "https://raw.githubusercontent.com/acme/repo\nhttps://example.com/file?token=SYNTHETIC-URL-TOKEN-2714",
    "SYNTHETIC-URL-TOKEN-2714",
  ],
  [
    "hidden host",
    "raw.githubusercontent.com",
    "raw.githubusercontent.com/acme/repo\nhttps://example.com/file?token=SYNTHETIC-HIDDEN-TOKEN-2714",
    "SYNTHETIC-HIDDEN-TOKEN-2714",
  ],
])("claude redacts a JSON-text structured URL case: %s", async (_name, envValue, text, token) => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", envValue);
  try {
    const stdout = boundedClaudeStdout([
      { type: "result", is_error: true, session_id: "s-bounded", result: text },
    ]);
    const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

    expect(caught.message).not.toContain(token);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies Go-spelled original streams redact before parsing across Claude structured fields.
test.each([
  [
    "result bracket URL join",
    "UNRELATED-SECRET-2714",
    `[{"type":"result","is_error":true,"result":"https://raw.githubusercontent.com/acme/repo\\u003c\\nhttps://example.com/file?token=SYNTHETIC-GO-TOKEN-2714\\u003e"}]`,
    ["SYNTHETIC-GO-TOKEN-2714"],
  ],
  [
    "result hidden host",
    "raw.githubusercontent.com",
    `[{"type":"result","is_error":true,"result":"raw.githubusercontent.com/acme/repo\\u003c\\nhttps://example.com/file?token=SYNTHETIC-HIDDEN-TOKEN-2714\\u003e"}]`,
    ["SYNTHETIC-HIDDEN-TOKEN-2714"],
  ],
  [
    "errors literal ampersand secret",
    "LITERAL-\\u0026-SECRET-2714",
    `[{"type":"result","is_error":true,"errors":["LITERAL-\\u0026-SECRET-2714"]}]`,
    ["LITERAL-", "SECRET-2714"],
  ],
  [
    "subtype bracket URL join",
    "UNRELATED-SECRET-2714",
    `[{"type":"result","is_error":true,"subtype":"error_https://raw.githubusercontent.com/acme/repo\\u003c\\nhttps://example.com/file?token=SYNTHETIC-SUB-TOKEN-2714\\u003e"}]`,
    ["SYNTHETIC-SUB-TOKEN-2714"],
  ],
  [
    "result decoded-only ampersand secret",
    "SYNTH-&-SECRET-2714",
    `[{"type":"result","is_error":true,"result":"SYNTH-\\u0026-SECRET-2714"}]`,
    ["SYNTH-", "SECRET-2714"],
  ],
  [
    "result decoded-only token query",
    "UNRELATED-SECRET-2714",
    `[{"type":"result","is_error":true,"result":"https://raw.githubusercontent.com/acme/repo\\u003ftoken=SYNTHETIC-QUERY-TOKEN-2714"}]`,
    ["SYNTHETIC-QUERY-TOKEN-2714"],
  ],
])("claude redacts a Go-spelled structured field: %s", async (_name, envValue, stdout, parts) => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", envValue);
  try {
    const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));
    for (const part of parts) {
      expect(caught.message).not.toContain(part);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies a dropped result event returns [*] without an earlier event or stderr cause.
test("claude returns [*] when stream redaction drops a result event", async () => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "AAAAAAA\\");
  try {
    const stdout =
      '[{"type":"result","is_error":true,"session_id":"s","result":"AAAAAAA\\"EARLIER-EVENT-2714"},{"type":"result","is_error":true,"session_id":"s","result":"REAL-CAUSE-2714"}]';
    const caught = await runFailedClaude(
      boundedClaudeFailure({ stdout, stderr: "Error: STDERR-CAUSE-2714\n" }),
    );

    expect(caught.message).toContain("[*]");
    expect(caught.message).not.toContain("EARLIER-EVENT-2714");
    expect(caught.message).not.toContain("REAL-CAUSE-2714");
    expect(caught.message).not.toContain("STDERR-CAUSE-2714");
    expect(caught.message).not.toContain("AAAAAAA");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies ordinary Go-spelled diagnostics keep their cause without a [*] fallback.
test.each([
  ["canonical", (text) => JSON.stringify(text)],
  [
    "go",
    (text) =>
      JSON.stringify(text)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/&/g, "\\u0026")
        .replace(/\u2028/g, "\\u2028"),
  ],
  [
    "ascii",
    (text) =>
      JSON.stringify(text).replace(
        /[^\u0020-\u007E]/g,
        (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
  ],
  ["slash", (text) => JSON.stringify(text).replaceAll("/", "\\/")],
])("claude keeps an ordinary diagnostic cause for %s spelling", async (_name, encode) => {
  const diagnostic =
    'quote " backslash \\ line\nbreak 日本語 😀 C:\\Users\\Example\\file.txt CAUSE-2714 <tag>&';
  const stdout = `[{"type":"result","is_error":true,"result":${encode(diagnostic)}}]`;
  const caught = await runFailedClaude(boundedClaudeFailure({ stdout }));

  expect(caught.message).not.toContain("[*]");
  expect(caught.message).toContain("CAUSE-2714");
});

// Usefulness: acceptance (ADR 0391) — excerpt grant uses Claude's double-slash absolute path.
test("claude adds a read allow rule for the excerpt directory only", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  const state = { kind: "claude", sessionId: null, model: null, effort: null };
  await runClaude(state, "p", { cwd: "/path", readOnly: false, excerptDir: "/x/y" });
  expect(vi.mocked(exec).mock.calls.at(-1)[1]).toContain("Read(//x/y/**)");

  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  const win = { kind: "claude", sessionId: null, model: null, effort: null };
  await runClaude(win, "p", { cwd: "C:\\w", readOnly: false, excerptDir: "C:\\x\\y" });
  expect(vi.mocked(exec).mock.calls.at(-1)[1]).toContain("Read(//C:/x/y/**)");

  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  const plain = { kind: "claude", sessionId: null, model: null, effort: null };
  await runClaude(plain, "p", { cwd: "/path", readOnly: false });
  expect(vi.mocked(exec).mock.calls.at(-1)[1]).not.toContain("--allowedTools");
});

// Usefulness: acceptance (ADR 0391) — Claude escapes glob characters and keeps ordinary path chars.
test("claude escapes glob characters in the excerpt rule and keeps spaces and parentheses", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  await runClaude({ kind: "claude", sessionId: null, model: null, effort: null }, "p", {
    cwd: "/path",
    readOnly: false,
    excerptDir: "/x/star*dir",
  });
  expect(vi.mocked(exec).mock.calls.at(-1)[1]).toContain("Read(//x/star\\*dir/**)");

  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  await runClaude({ kind: "claude", sessionId: null, model: null, effort: null }, "p", {
    cwd: "/path",
    readOnly: false,
    excerptDir: "/Program Files (x86)/sub",
  });
  expect(vi.mocked(exec).mock.calls.at(-1)[1]).toContain("Read(//Program Files (x86)/sub/**)");
});

const ISOLATED_TOOLS = ["Bash", "Read", "Grep", "Glob"];

// Usefulness: verifies a turn without isolate keeps the exact arguments for worker and reviewer roles.
test("claude keeps its exact arguments without isolate on first and resumed turns", async () => {
  for (const role of ["worker", "reviewer"]) {
    for (const sessionId of [null, "sess-resumed"]) {
      vi.mocked(exec).mockImplementationOnce(async (_command, argv) => {
        const first = argv.indexOf("--session-id");
        return {
          stdout: JSON.stringify({
            session_id: first === -1 ? "sess-resumed" : argv[first + 1],
            result: "ok",
          }),
          stderr: "",
        };
      });
      const state = { kind: "claude", sessionId, model: null, effort: null };
      await runClaude(state, "test prompt", { cwd: "/path", readOnly: false, role });
      const args = vi.mocked(exec).mock.calls.at(-1)[1];
      if (sessionId === null) {
        expect(args[1]).toBe("--session-id");
        expect(args[3]).toBe("--output-format");
        expect([args[0], args[1], args[3], args[4], args[5]]).toEqual([
          "-p",
          "--session-id",
          "--output-format",
          "json",
          "--verbose",
        ]);
        expect(args).toHaveLength(6);
      } else {
        expect(args).toEqual([
          "-p",
          "--resume",
          "sess-resumed",
          "--output-format",
          "json",
          "--verbose",
        ]);
      }
    }
  }
});

// Usefulness: verifies isolated Claude roles receive the shared flags on first and resumed turns.
test("claude passes isolation flags for every role on first and resumed turns", async () => {
  const expectedTools =
    process.platform === "win32" ? [...ISOLATED_TOOLS, "PowerShell"] : ISOLATED_TOOLS;
  for (const role of ["orchestrator", "worker", "reviewer"]) {
    for (const sessionId of [null, "sess-resumed"]) {
      vi.mocked(exec).mockImplementationOnce(async (_command, argv) => {
        const first = argv.indexOf("--session-id");
        return {
          stdout: JSON.stringify({
            session_id: first === -1 ? "sess-resumed" : argv[first + 1],
            result: "ok",
          }),
          stderr: "",
        };
      });
      const state = { kind: "claude", sessionId, model: null, effort: null };
      await runClaude(state, "test prompt", { cwd: "/path", readOnly: false, role, isolate: true });
      const args = vi.mocked(exec).mock.calls.at(-1)[1];
      expect(args).toContain("--strict-mcp-config");
      expect(args).toContain("--disable-slash-commands");
      if (role === "worker") {
        expect(args).not.toContain("--tools");
      } else {
        const index = args.indexOf("--tools");
        expect(index).toBeGreaterThan(-1);
        expect(args[index + 1].split(",")).toEqual(expectedTools);
      }
      if (args.includes("--tools")) expect(args).toContain("--strict-mcp-config");
    }
  }
});

// Usefulness: verifies the tools value includes PowerShell only on Windows and never without strict config.
test("claude builds the isolated tool list for each platform", () => {
  expect(claudeIsolationArgs({ role: "reviewer", platform: "win32" })).toEqual([
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools",
    "Bash,Read,Grep,Glob,PowerShell",
  ]);
  expect(claudeIsolationArgs({ role: "orchestrator", platform: "linux" })).toEqual([
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools",
    "Bash,Read,Grep,Glob",
  ]);
  expect(claudeIsolationArgs({ role: "worker", platform: "win32" })).toEqual([
    "--strict-mcp-config",
    "--disable-slash-commands",
  ]);
  for (const role of ["orchestrator", "worker", "reviewer"]) {
    const args = claudeIsolationArgs({ role, platform: "win32" });
    if (args.includes("--tools")) expect(args).toContain("--strict-mcp-config");
  }
});

// Usefulness: verifies isolation combines with the shell and browser denials without losing a denied tool.
test("claude combines isolation with the shell and browser denials", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ session_id: "s1", result: "ok" }),
    stderr: "",
  });
  const state = { kind: "claude", sessionId: "s1", model: null, effort: null };
  await runClaude(state, "test prompt", {
    cwd: "/path",
    readOnly: false,
    role: "worker",
    isolate: true,
    noShell: true,
    noBrowser: true,
  });
  const args = vi.mocked(exec).mock.calls.at(-1)[1];
  const deny = args[args.indexOf("--disallowedTools") + 1];
  expect(deny.split(",")).toEqual([...DENIED_TOOLS, ...BROWSER_DENIED_TOOLS]);
  expect(args).toContain("--no-chrome");
  expect(args).toContain("--strict-mcp-config");
  expect(args).toContain("--disable-slash-commands");
  expect(args).not.toContain("--tools");
});
