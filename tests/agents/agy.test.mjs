import { expect, test, vi } from "vite-plus/test";
import { runAgy } from "../../src/agents/agy.mjs";
import { exec, ExecError } from "../../src/lib/exec.mjs";
import { redactJsonReplacer } from "../../src/lib/redact.mjs";
import { logWarn } from "../../src/lib/log.mjs";

vi.mock("../../src/lib/exec.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, exec: vi.fn() };
});
vi.mock("../../src/lib/log.mjs", () => ({
  logWarn: vi.fn(),
}));

// Usefulness: verifies agy adapter adds --mode plan when readOnly is true and passes input-format text.
test("agy sends --mode plan when readOnly is true", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-1", response: "agy ok" }),
    stderr: "",
  });

  const state = { kind: "agy", sessionId: null, model: null, effort: null };
  const response = await runAgy(state, "agy prompt", {
    cwd: "/dir",
    readOnly: true,
  });

  expect(response).toBe("agy ok");
  expect(state.sessionId).toBe("conv-1");
  expect(exec).toHaveBeenCalledWith(
    "agy",
    ["--input-format", "text", "--output-format", "json", "--mode", "plan"],
    {
      cwd: "/dir",
      input: "agy prompt",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      windowsTurnEnd: true,
    },
  );
});

// Usefulness: verifies agy resumes conversation without --mode plan when readOnly is false.
test("agy resumes conversation with model and effort", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-1", response: "agy resumed" }),
    stderr: "",
  });

  const state = { kind: "agy", sessionId: "conv-1", model: "gemini-pro", effort: "high" };
  const response = await runAgy(state, "follow up", {
    cwd: "/dir",
    readOnly: false,
  });

  expect(response).toBe("agy resumed");
  expect(exec).toHaveBeenCalledWith(
    "agy",
    [
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--model",
      "gemini-pro",
      "--effort",
      "high",
      "--conversation",
      "conv-1",
    ],
    {
      cwd: "/dir",
      input: "follow up",
      timeout: undefined,
      signal: undefined,
      role: undefined,
      windowsTurnEnd: true,
    },
  );
});

// Usefulness: verifies the adapter exposes main-loop token usage from the result as state.usage (issue #84).
test("agy exposes result usage on state", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({
      conversation_id: "conv-1",
      response: "agy ok",
      usage: {
        input_tokens: 18839,
        output_tokens: 106,
        thinking_tokens: 97,
        cache_read_tokens: 0,
        total_tokens: 18945,
      },
    }),
    stderr: "",
  });

  const state = { kind: "agy", sessionId: null, model: null, effort: null };
  await runAgy(state, "p", { cwd: "/dir", readOnly: false });

  expect(state.usage).toEqual({
    mainLoop: {
      input_tokens: 18839,
      output_tokens: 106,
      thinking_tokens: 97,
      cache_read_tokens: 0,
      total_tokens: 18945,
    },
  });
});

// Usefulness: verifies a result without usage fields leaves no stale usage on state (issue #84).
test("agy clears state.usage when the result carries no usage", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-1", response: "done" }),
    stderr: "",
  });

  const state = {
    kind: "agy",
    sessionId: "conv-1",
    model: null,
    effort: null,
    usage: { stale: 1 },
  };
  await runAgy(state, "p", { cwd: "/dir", readOnly: false });

  expect(state.usage).toBeUndefined();
});

// Usefulness: verifies a failed first turn that printed a non-empty conversation id keeps it, and
// an empty id (the model-error output) keeps nothing (issue #360).
test("agy keeps a non-empty conversation id from a failed first turn", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("agy exited with code 1."), {
      stdout: JSON.stringify({ conversation_id: "conv-failed", status: "ERROR", error: "boom" }),
      stderr: "",
    }),
  );
  const state = { kind: "agy", sessionId: null, model: null, effort: null };
  await expect(runAgy(state, "p", { cwd: "/dir" })).rejects.toThrow("exited");
  expect(state.sessionId).toBe("conv-failed");

  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("agy exited with code 1."), {
      stdout: JSON.stringify({ conversation_id: "", status: "ERROR", error: "bad model" }),
      stderr: "",
    }),
  );
  const empty = { kind: "agy", sessionId: null, model: null, effort: null };
  await expect(runAgy(empty, "p", { cwd: "/dir" })).rejects.toThrow("exited");
  expect(empty.sessionId).toBeNull();
});

// Usefulness: verifies a failure with unparseable stdout, such as a timeout, rethrows the exec error.
test("agy rethrows a failure with no parseable stdout", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("agy timed out after 5 seconds."), { stdout: "", stderr: "" }),
  );
  const state = { kind: "agy", sessionId: "conv-1", model: null, effort: null };
  await expect(runAgy(state, "p", { cwd: "/dir" })).rejects.toThrow("timed out");
  expect(state.sessionId).toBe("conv-1");
});

// Usefulness: verifies that a resumed turn whose stderr reports a missing conversation, with exit 0
// and a new conversation id in the result, stores the new id, warns, and marks the state so the
// runtime can give the new conversation the role preamble (issues #360, #396).
test("agy adopts the new conversation when the resumed one is missing", async () => {
  vi.mocked(logWarn).mockClear();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-new", response: "ok" }),
    stderr: 'warning: conversation "conv-old" not found',
  });
  const state = { kind: "agy", sessionId: "conv-old", model: null, effort: null };
  await expect(runAgy(state, "p", { cwd: "/dir" })).resolves.toBe("ok");
  expect(state.sessionId).toBe("conv-new");
  expect(state.conversationReplaced).toBe(true);
  expect(logWarn).toHaveBeenCalledOnce();
  expect(vi.mocked(logWarn).mock.calls[0][0]).toContain("conv-old");
});

// Usefulness: verifies a different id without the missing-conversation text is adopted, warned, and
// marked like the missing case, because the new conversation has no preamble either way (issue #396).
test("agy adopts and warns on a different conversation id with no warning text", async () => {
  vi.mocked(logWarn).mockClear();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-new", response: "ok" }),
    stderr: "",
  });
  const state = { kind: "agy", sessionId: "conv-old", model: null, effort: null };
  await expect(runAgy(state, "p", { cwd: "/dir" })).resolves.toBe("ok");
  expect(state.sessionId).toBe("conv-new");
  expect(state.conversationReplaced).toBe(true);
  expect(logWarn).toHaveBeenCalledOnce();
});

// Usefulness: verifies a resumed turn that keeps its conversation id logs nothing, marks nothing,
// and clears a mark left by an earlier turn, so only a replaced conversation triggers the preamble.
test("agy leaves a resumed conversation unmarked", async () => {
  vi.mocked(logWarn).mockClear();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-1", response: "ok" }),
    stderr: "",
  });
  const state = {
    kind: "agy",
    sessionId: "conv-1",
    conversationReplaced: true,
    model: null,
    effort: null,
  };
  await runAgy(state, "p", { cwd: "/dir" });
  expect(state.sessionId).toBe("conv-1");
  expect(state.conversationReplaced).toBeUndefined();
  expect(logWarn).not.toHaveBeenCalled();
});

// Usefulness: verifies a first turn has no conversation to lose, so its new id is never a replacement.
test("agy does not mark a first turn as a replaced conversation", async () => {
  vi.mocked(logWarn).mockClear();
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-1", response: "ok" }),
    stderr: "",
  });
  const state = { kind: "agy", sessionId: null, model: null, effort: null };
  await runAgy(state, "p", { cwd: "/dir" });
  expect(state.conversationReplaced).toBeUndefined();
  expect(logWarn).not.toHaveBeenCalled();
});

// Usefulness: verifies a first turn whose result names a conversation but carries no response keeps
// the conversation id, as issue #360 requires of every adapter error path. agy has no later
// validation that fails the turn, so the id and an empty response both reach the caller.
test("agy keeps the conversation id of a first turn with no response text", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-empty", status: "SUCCESS" }),
    stderr: "",
  });

  const state = { kind: "agy", sessionId: null, model: null, effort: null };
  await expect(runAgy(state, "p", { cwd: "/dir" })).resolves.toBe("");
  expect(state.sessionId).toBe("conv-empty");
});

// Usefulness: verifies a successful result whose session id is truthy but not a string, such as a
// number or an object, fails the turn with a clear error instead of returning success with no
// stored id. A first turn keeps no id, and a resumed turn keeps its stored id (issue #360).
test.each([
  ["a number", 42],
  ["an object", { id: "x" }],
])("agy rejects %s as the reported session id", async (_name, id) => {
  const stdout = JSON.stringify({ conversation_id: id, response: "ok" });
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const first = { kind: "agy", sessionId: null, model: null, effort: null };
  await expect(runAgy(first, "p", { cwd: "/dir" })).rejects.toThrow(
    "Antigravity did not return a conversation_id.",
  );
  expect(first.sessionId).toBeNull();

  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });
  const resumed = { kind: "agy", sessionId: "stored", model: null, effort: null };
  await expect(runAgy(resumed, "p", { cwd: "/dir" })).rejects.toThrow(
    "Antigravity did not return a conversation_id.",
  );
  expect(resumed.sessionId).toBe("stored");
});

// Usefulness: verifies the reviewer-only Codex sandbox input changes no agy invocation, so the
// opt-in reaches Codex alone (issue #421).
test("agy invocation is identical with the reviewer sandbox input on and off", async () => {
  vi.mocked(exec).mockClear();
  const reply = {
    stdout: JSON.stringify({ conversation_id: "conv-1", response: "ok" }),
    stderr: "",
  };
  vi.mocked(exec).mockResolvedValueOnce(reply).mockResolvedValueOnce(reply);
  const turn = (extra) =>
    runAgy({ kind: "agy", sessionId: null, model: null, effort: null }, "p", {
      cwd: "/dir",
      readOnly: true,
      ...extra,
    });

  await turn({});
  await turn({ sandbox: "workspace-write" });

  const [off, on] = vi.mocked(exec).mock.calls;
  expect(on).toEqual(off);
});

// The machine line that agy 1.4.12 printed on stderr of a failed turn against a local 529 server
// (issue #1323). The `short_error` prefix is the CLI's own text, and the provider message follows
// it. No live capacity reply confirmed the line.
const agyErrorLine = (shortError, extra = {}) =>
  `AGY_ERROR: ${JSON.stringify({
    short_error: shortError,
    retryable: false,
    error_id: "e-1",
    ...extra,
  })}`;

const agyCapacityLine = agyErrorLine(
  "UNAVAILABLE (code 529): The model API is currently overloaded.",
);

const agyFailedTurn = (overrides = {}) =>
  Object.assign(new Error("agy exited with code 3."), {
    exitCode: 3,
    stdout: JSON.stringify({
      conversation_id: "conv-cap",
      status: "ERROR",
      response: "",
      error: "The model API is currently overloaded.",
      finished_reason: "error",
    }),
    stderr: `error: The model API is currently overloaded.\n${agyCapacityLine}\n`,
    timedOut: false,
    isCanceled: false,
    isTerminated: false,
    ...overrides,
  });

const agyState = () => ({ kind: "agy", sessionId: null, model: null, effort: null });

// Usefulness: verifies requirement "each adapter with a sourced capacity signal is marked transient" (issue #1323), so a parent retries without reading the error text.
test("agy marks a provider capacity failure transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(agyFailedTurn());

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies "consecutive capacity failures stay marked" (issue #1323): two capacity lines still mark the turn.
test("agy keeps the mark when consecutive lines are capacity", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    agyFailedTurn({ stderr: `${agyCapacityLine}\n${agyCapacityLine}\n` }),
  );

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies requirement "only the terminal failure decides" (issue #1323): a later error with another cause must not make a parent retry a real fault.
test("agy does not mark a capacity line that a later error replaces", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    agyFailedTurn({
      stderr: `${agyCapacityLine}\n${agyErrorLine("UNAVAILABLE (code 401): bad key")}\n`,
    }),
  );

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a parsed JSON `null` is the terminal AGY_ERROR line, so a capacity line before it never marks the turn (issue #1323).
test("agy does not mark a capacity line that a JSON null replaces", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    agyFailedTurn({ stderr: `${agyCapacityLine}\nAGY_ERROR: null\n` }),
  );

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a non-capacity reply is never marked (issue #1323), because a wrong mark makes a parent retry a real fault.
test.each([
  ["a provider 503", agyErrorLine("UNAVAILABLE (code 503): service unavailable")],
  ["an auth failure", agyErrorLine("UNAVAILABLE (code 401): bad key")],
  [
    "the code inside the provider message",
    agyErrorLine("UNAVAILABLE (code 503): retry (code 529)"),
  ],
])("agy does not mark %s transient", async (_name, line) => {
  vi.mocked(exec).mockRejectedValueOnce(agyFailedTurn({ stderr: `${line}\n` }));

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a capacity reply on a turn that fails for another reason is never marked (issue #1323). A timeout, a cancel, and a signal fail the turn for another reason.
test.each([
  ["a timeout", { timedOut: true }],
  ["a cancel", { isCanceled: true }],
  ["a signal", { isTerminated: true }],
])("agy does not mark a capacity line on %s", async (_name, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(agyFailedTurn(overrides));

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a broken final AGY_ERROR line keeps the earlier capacity line decisive (issue #1323), so a truncated tail cannot hide an overload.
test("agy keeps the mark when the final line is truncated", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    agyFailedTurn({ stderr: `${agyCapacityLine}\nAGY_ERROR: {"short_error":"UNAVAIL` }),
  );

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies the adapter reads stderr only (issue #1323): model output that quotes the capacity line never marks a turn.
test("agy does not mark a capacity line that only the model output holds", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    agyFailedTurn({
      stdout: JSON.stringify({ conversation_id: "conv-cap", status: "ERROR", error: "boom" }),
      stderr: `error: boom\n${agyCapacityLine}\n`.replace("AGY_ERROR:", "note AGY_ERROR:"),
    }),
  );

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// The quota line that issue #2543 recorded on agy 1.6.4.
const quotaLine = (extra = {}) =>
  agyErrorLine("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).", {
    status: "RESOURCE_EXHAUSTED",
    error_code: 429,
    code_kind: "http",
    ...extra,
  });

const agyRejection = async (stderr, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(agyFailedTurn({ stderr, ...overrides }));
  return runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);
};

// Usefulness: verifies issue #2543: the recorded quota line sets quotaExhausted and no transient,
// so a parent does not send the turn again.
test("agy marks the recorded quota line as quota exhausted", async () => {
  const caught = await agyRejection(`${quotaLine()}\n`);

  expect(caught.quotaExhausted).toBe(true);
  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies issue #2543: only RESOURCE_EXHAUSTED with a boolean false retryable counts,
// so a retryable or unknown reply is never a quota stop.
test.each([
  ["a retryable 429", quotaLine({ retryable: true })],
  ["no retryable field", quotaLine({ retryable: undefined })],
  ["a string retryable", quotaLine({ retryable: "false" })],
  ["another status", quotaLine({ status: "UNAVAILABLE" })],
])("agy does not mark quota exhausted for %s", async (_name, line) => {
  const caught = await agyRejection(`${line}\n`);

  expect(caught.quotaExhausted).toBeUndefined();
});

// Usefulness: verifies issue #2543: only the terminal AGY_ERROR line decides a quota stop.
test("agy does not mark a quota line that a later error replaces", async () => {
  const caught = await agyRejection(`${quotaLine()}\n${agyErrorLine("x (code 401): bad key")}\n`);

  expect(caught.quotaExhausted).toBeUndefined();
});

// Usefulness: verifies issue #2543: a truncated last line keeps the earlier quota line decisive.
test("agy keeps the quota mark when the final line is truncated", async () => {
  const caught = await agyRejection(`${quotaLine()}\nAGY_ERROR: {"status":"RESOURCE`);

  expect(caught.quotaExhausted).toBe(true);
});

// Usefulness: verifies issue #2543: one turn never gets the quota and the capacity mark together.
test("agy marks a quota line with a 529 short_error as quota only", async () => {
  const caught = await agyRejection(
    `${agyErrorLine("RESOURCE_EXHAUSTED (code 529): x", { status: "RESOURCE_EXHAUSTED" })}\n`,
  );

  expect(caught.quotaExhausted).toBe(true);
  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies issue #2543: a timeout, cancel, or signal turn is never marked.
test.each([
  ["a timeout", { timedOut: true }],
  ["a cancel", { isCanceled: true }],
  ["a signal", { isTerminated: true }],
])("agy does not mark a quota line on %s", async (_name, overrides) => {
  const caught = await agyRejection(`${quotaLine()}\n`, overrides);

  expect(caught.quotaExhausted).toBeUndefined();
});

// Usefulness: verifies agy leaves contextTokens unset because result usage aggregates the turn.
test("agy leaves contextTokens unset from result usage", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({
      conversation_id: "conv-1",
      response: "ok",
      usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 20 },
    }),
    stderr: "",
  });

  const state = agyState();
  await runAgy(state, "p", { cwd: "/dir" });

  expect(state.contextTokens).toBeUndefined();
});
const BOUNDED_OUTPUT_BYTES = 300 * 1024;
const AGY_FILLER = "AGY-STDOUT-FILLER-2714";
const AGY_STDERR_FILLER = "AGY-STDERR-FILLER-2714";
const AGY_NO_DETAIL = "no Antigravity error in the output";

const agyLargeStdout = (overrides = {}) =>
  JSON.stringify({
    conversation_id: "conv-bounded",
    status: "ERROR",
    response: AGY_FILLER + "x".repeat(BOUNDED_OUTPUT_BYTES),
    error: "backend request failed",
    ...overrides,
  });

const boundedAgyFailure = (overrides = {}) =>
  new ExecError("agy exited with code 1.\n\nfull stream", {
    command: "agy",
    exitCode: 1,
    stdout: "",
    stderr: "",
    ...overrides,
  });

const runFailedAgy = async (failure, options = {}) => {
  vi.mocked(exec).mockRejectedValueOnce(failure);
  return runAgy(agyState(), "p", { cwd: "/dir", ...options }).catch((e) => e);
};

// Usefulness: verifies the base acceptance for 300 KB stdout, a gap no other Antigravity adapter test covers.
test("agy bounds a failed turn with 300 KB of stdout and keeps the terminal error", async () => {
  const stdout = agyLargeStdout();
  const failure = boundedAgyFailure({ stdout });

  const caught = await runFailedAgy(failure);

  expect(caught).toBe(failure);
  expect(caught.message).toContain("agy exited with code 1:");
  expect(caught.message).toContain("backend request failed");
  expect(caught.message).toContain(`${Buffer.byteLength(stdout)} stdout bytes, 0 stderr bytes`);
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.message).not.toContain(AGY_FILLER);
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe("");
  expect(caught.refusedModel).toBeUndefined();
});

// Usefulness: verifies 300 KB stderr yields a bounded start and end detail, which other tests do not check.
test("agy bounds a failed turn with 300 KB of stderr", async () => {
  const stderr = `${AGY_STDERR_FILLER}${"s".repeat(BOUNDED_OUTPUT_BYTES)}\nerror: invalid credentials\n`;
  const failure = boundedAgyFailure({ stderr });

  const caught = await runFailedAgy(failure);
  const detail = caught.message.match(/^agy exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail).toContain(AGY_STDERR_FILLER);
  expect(detail).toContain("error: invalid credentials");
  expect(detail).toContain(" ... ");
  expect(detail.length).toBeLessThanOrEqual(500);
  expect(caught.message).toContain(`${Buffer.byteLength(stderr)} stderr bytes`);
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.stdout).toBe("");
  expect(caught.stderr).toBe(stderr);
});

// Usefulness: verifies the AGY_ERROR short_error wins over stdout error text and stderr, which precedence tests require.
test("agy uses the terminal AGY_ERROR short_error before other error text", async () => {
  const stdout = agyLargeStdout({ error: "stdout error text" });
  const stderr = `error: stderr fallback\n${agyErrorLine("UNAVAILABLE (code 503): provider busy")}\n`;
  const caught = await runFailedAgy(boundedAgyFailure({ stdout, stderr }));

  expect(caught.message).toContain("agy exited with code 1:");
  expect(caught.message).toContain("UNAVAILABLE (code 503): provider busy");
  expect(caught.message).not.toContain("stdout error text");
  expect(caught.message).not.toContain("stderr fallback");
  expect(caught.message).not.toContain("AGY_ERROR:");
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.message).not.toContain(AGY_FILLER);
});

// Usefulness: verifies the last complete AGY_ERROR line supplies the detail, which the earlier-line test does not prove.
test("agy uses the last complete AGY_ERROR short_error", async () => {
  const stderr = `${agyErrorLine("earlier short error")}\n${agyErrorLine("later short error")}\n`;

  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));

  expect(caught.message).toContain("later short error");
  expect(caught.message).not.toContain("earlier short error");
});

// Usefulness: verifies a truncated final AGY_ERROR line keeps the earlier payload, which the capacity test only covers for marking.
test("agy keeps an earlier short_error before a truncated AGY_ERROR line", async () => {
  const stderr = `${agyErrorLine("earlier short error")}\nAGY_ERROR: {"short_error":"trunc`;

  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));

  expect(caught.message).toContain("earlier short error");
  expect(caught.message).not.toContain("trunc");
});

// Usefulness: verifies a multiline secret in stderr is redacted before splitting, which single-line secret tests cannot show.
test("agy redacts a multiline stderr secret before splitting lines", async () => {
  const value = "AGY-FIRST-SECRET-LINE\nAGY-SECOND-SECRET-LINE";
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", value);
  try {
    const stderr = `Error: ${value}\n`;
    const caught = await runFailedAgy(boundedAgyFailure({ stderr }));

    expect(caught.message).not.toContain("AGY-FIRST-SECRET-LINE");
    expect(caught.message).not.toContain("AGY-SECOND-SECRET-LINE");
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
])("agy keeps the cause for %s", async (_name, stderr, cause) => {
  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));

  expect(caught.message).toContain(cause);
  expect(caught.message.length).toBeLessThan(700);
});

// Usefulness: verifies a long stderr keeps its start and its end inside the 500-character detail limit.
test("agy keeps the start and end of a long stderr", async () => {
  const stderr = `START-CAUSE-2714 ${"m".repeat(1000)} END-CAUSE-2714`;
  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));
  const detail = caught.message.match(/^agy exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail).toContain("START-CAUSE-2714");
  expect(detail).toContain("END-CAUSE-2714");
  expect(detail).toContain(" ... ");
  expect(detail.length).toBeLessThanOrEqual(500);
  expect(caught.message.length).toBeLessThan(700);
});

// Usefulness: verifies raw AGY_ERROR lines never reach the stderr detail, which a structured-field test cannot show.
test("agy drops raw AGY_ERROR lines from the stderr detail", async () => {
  const stderr = `Error: readable failure\nAGY_ERROR: {"other":1}\n`;
  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));

  expect(caught.message).toContain("Error: readable failure");
  expect(caught.message).not.toContain("AGY_ERROR:");
  expect(caught.message).not.toContain('"other":1');
});

// Usefulness: verifies a color-formatted AGY_ERROR line, which the structured parser rejects, stays in the detail.
test("agy keeps a color-formatted AGY_ERROR line that the parser rejects", async () => {
  const stderr = '\x1b[31mAGY_ERROR: {"short_error":"COLORED-CAUSE-2762"}\x1b[0m\n';
  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));

  expect(caught.message).toContain('AGY_ERROR: {"short_error":"COLORED-CAUSE-2762"}');
});

// Usefulness: verifies the detail stops at the 500-character limit with ellipsis, which smaller messages do not prove.
test("agy cuts terminal error text longer than 500 characters", async () => {
  const stdout = agyLargeStdout({ error: "E".repeat(2000) });

  const caught = await runFailedAgy(boundedAgyFailure({ stdout }));
  const detail = caught.message.match(/^agy exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail).toBe(`${"E".repeat(497)}...`);
  expect(detail).toHaveLength(500);
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.message).not.toContain(AGY_FILLER);
});

// Usefulness: verifies the response field never supplies error text and no terminal text names the fixed fallback.
test("agy names the no-detail text when the output holds no terminal failure", async () => {
  const stdout = JSON.stringify({
    conversation_id: "conv-bounded",
    status: "ERROR",
    response: AGY_FILLER + "x".repeat(BOUNDED_OUTPUT_BYTES),
    finished_reason: "error",
  });

  const caught = await runFailedAgy(boundedAgyFailure({ stdout }));

  expect(caught.message).toBe(
    `agy exited with code 1: ${AGY_NO_DETAIL} (${Buffer.byteLength(stdout)} stdout bytes, 0 stderr bytes)`,
  );
  expect(caught.message).not.toContain(AGY_FILLER);
});

// Usefulness: verifies malformed payload fields never throw or hide the original error, which a happy-path test cannot.
test.each([
  ["a number short_error", { error: 42 }, 'AGY_ERROR: {"short_error":42}', AGY_NO_DETAIL],
  [
    "an object short_error",
    { error: { x: 1 } },
    'AGY_ERROR: {"short_error":{"x":1}}',
    AGY_NO_DETAIL,
  ],
  ["a null short_error", { error: null }, 'AGY_ERROR: {"short_error":null}', AGY_NO_DETAIL],
  [
    "a mixed array short_error",
    { error: ["x"] },
    'AGY_ERROR: {"short_error":["a",2]}',
    AGY_NO_DETAIL,
  ],
  [
    "a parsed null payload",
    { error: "stdout error after null" },
    "AGY_ERROR: null\n",
    "stdout error after null",
  ],
  [
    "a primitive payload",
    { error: "stdout error after text" },
    'AGY_ERROR: "text"\n',
    "stdout error after text",
  ],
  [
    "a truncated payload",
    { error: "stdout error after truncation" },
    'AGY_ERROR: {"short_error":',
    "stdout error after truncation",
  ],
])("agy ignores malformed payload fields: %s", async (_name, fields, stderr, expected) => {
  const stdout = JSON.stringify({ conversation_id: "conv-bounded", ...fields });
  const failure = boundedAgyFailure({ stdout, stderr });

  const caught = await runFailedAgy(failure);

  expect(caught).toBe(failure);
  expect(caught.message).toContain(`agy exited with code 1: ${expected} `);
  expect(caught.message).not.toContain("[object Object]");
  expect(caught.message).not.toContain("undefined");
  expect(caught.message).not.toContain("AGY_ERROR:");
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe(stderr);
});

// Usefulness: verifies a timeout, cancel, signal, overflow, or start failure reports its cause alone, hiding 300 KB output.
test.each([
  ["a timeout", { timedOut: true, exitCode: undefined }, "agy timed out after 30 seconds."],
  ["a cancel", { isCanceled: true, exitCode: undefined }, "agy was canceled."],
  [
    "a signal",
    { isTerminated: true, signal: "SIGTERM", exitCode: undefined },
    "agy was killed by SIGTERM.",
  ],
  [
    "an overflow",
    { isMaxBuffer: true, exitCode: 0 },
    "agy output exceeded the buffer limit and was cut.",
  ],
  ["a start failure", { exitCode: undefined }, "agy failed to start."],
])("agy reports only the cause for %s with 300 KB of output", async (_name, flags, expected) => {
  const stdout = agyLargeStdout();
  const stderr = `${AGY_STDERR_FILLER}${"s".repeat(BOUNDED_OUTPUT_BYTES)}`;

  const caught = await runFailedAgy(boundedAgyFailure({ stdout, stderr, ...flags }), {
    timeout: 30,
  });

  expect(caught.message).toBe(expected);
  expect(caught.message).not.toContain(AGY_FILLER);
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe(stderr);
});

// Usefulness: verifies a secret crossing the 500-character cut is redacted first, so no prefix leaks.
test("agy redacts a secret that crosses the 500-character cut", async () => {
  const value = "SYNTHETIC-AGY-VALUE-2714";
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", value);
  try {
    const stdout = agyLargeStdout({ error: `${"x".repeat(487)}${value} tail` });

    const caught = await runFailedAgy(boundedAgyFailure({ stdout }));

    expect(caught.message).toContain("x".repeat(400));
    expect(caught.message).not.toContain(value);
    expect(caught.message).not.toContain(value.slice(0, 6));
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies local paths become [path] in Antigravity terminal text, which no existing agy test checks.
test("agy replaces local paths in terminal text", async () => {
  for (const [text, expected] of [
    [
      "cannot read /home/user/project/a.json because access is denied",
      "cannot read [path] because access is denied",
    ],
    ["open /opt/example/lib/index.js failed", "open [path] failed"],
    ["open ~/x/y now", "open [path] now"],
    ["open file:///home/user/a.js:3 failed", "open [path] failed"],
  ]) {
    const stdout = agyLargeStdout({ error: text });

    const caught = await runFailedAgy(boundedAgyFailure({ stdout }));

    expect(caught.message).toContain(`agy exited with code 1: ${expected} `);
  }
});

// Usefulness: verifies a non-ExecError keeps its message, so only the exec failure message is bounded.
test("agy leaves a non-ExecError message unchanged", async () => {
  const stdout = agyLargeStdout();
  const failure = Object.assign(new Error("custom agy failure\n\nstream"), {
    stdout,
    stderr: "stderr text",
  });

  const caught = await runFailedAgy(failure);

  expect(caught).toBe(failure);
  expect(caught.message).toBe("custom agy failure\n\nstream");
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe("stderr text");
});

// Usefulness: verifies a capacity ExecError keeps its transient mark while the message is bounded.
test("agy keeps the capacity mark on a bounded ExecError", async () => {
  const stdout = JSON.stringify({
    conversation_id: "conv-cap",
    status: "ERROR",
    response: "",
    error: "The model API is currently overloaded.",
  });
  const stderr = `error: The model API is currently overloaded.\n${agyCapacityLine}\n`;
  const failure = new ExecError("agy exited with code 3.\n\nfull stream", {
    command: "agy",
    exitCode: 3,
    stdout,
    stderr,
  });
  vi.mocked(exec).mockRejectedValueOnce(failure);

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught).toBe(failure);
  expect(caught.transient).toBe("capacity");
  expect(caught.quotaExhausted).toBeUndefined();
  expect(caught.refusedModel).toBeUndefined();
  expect(caught.message).toContain("agy exited with code 3:");
  expect(caught.message).toContain(
    "UNAVAILABLE (code 529): The model API is currently overloaded.",
  );
  expect(caught.message).not.toContain("AGY_ERROR:");
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe(stderr);
});

// Usefulness: verifies a quota ExecError keeps its quota mark while the message is bounded.
test("agy keeps the quota mark on a bounded ExecError", async () => {
  const stdout = JSON.stringify({
    conversation_id: "conv-quota",
    status: "ERROR",
    response: "",
    error: "quota",
  });
  const stderr = `${quotaLine()}\n`;
  const failure = new ExecError("agy exited with code 3.\n\nfull stream", {
    command: "agy",
    exitCode: 3,
    stdout,
    stderr,
  });
  vi.mocked(exec).mockRejectedValueOnce(failure);

  const caught = await runAgy(agyState(), "p", { cwd: "/dir" }).catch((e) => e);

  expect(caught).toBe(failure);
  expect(caught.quotaExhausted).toBe(true);
  expect(caught.transient).toBeUndefined();
  expect(caught.refusedModel).toBeUndefined();
  expect(caught.message).toContain("agy exited with code 3:");
  expect(caught.message).toContain("RESOURCE_EXHAUSTED (code 429)");
  expect(caught.message).not.toContain("AGY_ERROR:");
  expect(caught.message.length).toBeLessThan(700);
  expect(caught.stdout).toBe(stdout);
  expect(caught.stderr).toBe(stderr);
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
])("agy redacts a download token at the kept stderr end for %s", async (_name, separator) => {
  const stderr = `${"w".repeat(320)} ${downloadUrl(separator)}`;

  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));

  expect(caught.message).not.toContain("SYNTHETIC-DOWNLOAD");
  expect(caught.message).not.toContain("TOKEN-2714");
  expect(caught.message).toContain("[redacted:token]");
});

// Usefulness: verifies a structured field near the cut masks its download token before path replacement and cut.
test.each([
  ["raw ampersand", "&", 417],
  ["JSON-escaped separator", "\\u0026", 412],
])(
  "agy masks a download token in a structured field near the cut for %s",
  async (_name, separator, prefixLength) => {
    const stdout = agyLargeStdout({
      error: `${"z".repeat(prefixLength)} ${structuredDownloadUrl(separator)}`,
    });

    const caught = await runFailedAgy(boundedAgyFailure({ stdout }));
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
test("agy keeps stderr well formed when the head cut splits a surrogate pair", async () => {
  const stderr = `${"a".repeat(247)}😀${"b".repeat(300)}`;

  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));
  const detail = caught.message.match(/^agy exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail.isWellFormed()).toBe(true);
  expect(detail.length).toBeLessThanOrEqual(500);
  expect(caught.message.isWellFormed()).toBe(true);
});

// Usefulness: verifies a surrogate pair split at the tail stderr cut becomes well formed within the limit.
test("agy keeps stderr well formed when the tail cut splits a surrogate pair", async () => {
  const stderr = `${"a".repeat(300)}😀${"b".repeat(246)}`;

  const caught = await runFailedAgy(boundedAgyFailure({ stderr }));
  const detail = caught.message.match(/^agy exited with code 1: (.*) \(\d+ stdout bytes/)?.[1];

  expect(detail.isWellFormed()).toBe(true);
  expect(detail.length).toBeLessThanOrEqual(500);
  expect(caught.message.isWellFormed()).toBe(true);
});
// Usefulness: verifies Antigravity JSON-text fields redact literal backslash-n secrets before parsing.
test.each([
  [
    "short_error",
    (secret) => ({
      stdout: agyLargeStdout(),
      stderr: `${agyErrorLine(secret)}\n`,
    }),
  ],
  [
    "error",
    (secret) => ({
      stdout: JSON.stringify({
        conversation_id: "conv-bounded",
        status: "ERROR",
        response: "",
        error: secret,
      }),
      stderr: "",
    }),
  ],
])("agy redacts a JSON-text literal backslash-n secret in %s", async (_name, makeFailure) => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "PEM-A\\nPEM-B");
  try {
    const { stdout, stderr } = makeFailure("PEM-A\nPEM-B");
    const caught = await runFailedAgy(boundedAgyFailure({ stdout, stderr }));

    expect(caught.message).not.toContain("PEM-A");
    expect(caught.message).not.toContain("PEM-B");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies Antigravity JSON-text fields mask URL tokens joined across line breaks and hidden hosts.
test.each([
  [
    "error line-break join",
    "error",
    "UNRELATED-SECRET-2714",
    "https://raw.githubusercontent.com/acme/repo\nhttps://example.com/file?token=SYNTHETIC-URL-TOKEN-2714",
    "SYNTHETIC-URL-TOKEN-2714",
  ],
  [
    "short_error hidden host",
    "short_error",
    "raw.githubusercontent.com",
    "raw.githubusercontent.com/acme/repo\nhttps://example.com/file?token=SYNTHETIC-HIDDEN-TOKEN-2714",
    "SYNTHETIC-HIDDEN-TOKEN-2714",
  ],
])(
  "agy redacts a JSON-text structured URL case: %s",
  async (_name, field, envValue, text, token) => {
    vi.stubEnv("AGENT_LOOP_TEST_SECRET", envValue);
    try {
      const stdout =
        field === "error"
          ? JSON.stringify({
              conversation_id: "conv-bounded",
              status: "ERROR",
              response: "",
              error: text,
            })
          : agyLargeStdout();
      const stderr = field === "short_error" ? `${agyErrorLine(text)}\n` : "";
      const caught = await runFailedAgy(boundedAgyFailure({ stdout, stderr }));

      expect(caught.message).not.toContain(token);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

// Usefulness: verifies Go-spelled original streams redact before parsing across Antigravity structured fields.
test.each([
  [
    "short_error bracket URL join",
    "UNRELATED-SECRET-2714",
    {
      stdout: "",
      stderr: `AGY_ERROR: {"short_error":"https://raw.githubusercontent.com/acme/repo\\u003c\\nhttps://example.com/file?token=SYNTHETIC-GO-TOKEN-2714\\u003e"}\n`,
    },
    ["SYNTHETIC-GO-TOKEN-2714"],
  ],
  [
    "short_error hidden host",
    "raw.githubusercontent.com",
    {
      stdout: "",
      stderr: `AGY_ERROR: {"short_error":"raw.githubusercontent.com/acme/repo\\u003c\\nhttps://example.com/file?token=SYNTHETIC-HIDDEN-TOKEN-2714\\u003e"}\n`,
    },
    ["SYNTHETIC-HIDDEN-TOKEN-2714"],
  ],
  [
    "error bracket URL join",
    "UNRELATED-SECRET-2714",
    {
      stdout: `{"conversation_id":"conv","status":"ERROR","response":"","error":"https://raw.githubusercontent.com/acme/repo\\u003c\\nhttps://example.com/file?token=SYNTHETIC-ERR-TOKEN-2714\\u003e"}`,
      stderr: "",
    },
    ["SYNTHETIC-ERR-TOKEN-2714"],
  ],
  [
    "error literal ampersand secret",
    "LITERAL-\\u0026-SECRET-2714",
    {
      stdout: `{"conversation_id":"conv","status":"ERROR","response":"","error":"LITERAL-\\u0026-SECRET-2714"}`,
      stderr: "",
    },
    ["LITERAL-", "SECRET-2714"],
  ],
  [
    "error decoded-only ampersand secret",
    "SYNTH-&-SECRET-2714",
    {
      stdout: `{"conversation_id":"conv","status":"ERROR","response":"","error":"SYNTH-\\u0026-SECRET-2714"}`,
      stderr: "",
    },
    ["SYNTH-", "SECRET-2714"],
  ],
  [
    "error decoded-only token query",
    "UNRELATED-SECRET-2714",
    {
      stdout: `{"conversation_id":"conv","status":"ERROR","response":"","error":"https://raw.githubusercontent.com/acme/repo\\u003ftoken=SYNTHETIC-QUERY-TOKEN-2714"}`,
      stderr: "",
    },
    ["SYNTHETIC-QUERY-TOKEN-2714"],
  ],
])("agy redacts a Go-spelled structured field: %s", async (_name, envValue, streams, parts) => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", envValue);
  try {
    const caught = await runFailedAgy(boundedAgyFailure(streams));
    for (const part of parts) {
      expect(caught.message).not.toContain(part);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies a dropped AGY_ERROR payload returns [*] without earlier or other causes.
test("agy returns [*] when stream redaction drops an AGY_ERROR payload", async () => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "AAAAAAA\\");
  try {
    const stderr =
      'AGY_ERROR: {"short_error":"AAAAAAA\\"EARLIER-AGY-2714"}\n' +
      'AGY_ERROR: {"short_error":"REAL-AGY-CAUSE-2714"}\n' +
      "Error: STDERR-OTHER-2714\n";
    const stdout =
      '{"conversation_id":"conv","status":"ERROR","response":"","error":"STDOUT-OTHER-2714"}';
    const caught = await runFailedAgy(boundedAgyFailure({ stdout, stderr }));

    expect(caught.message).toContain("[*]");
    expect(caught.message).not.toContain("EARLIER-AGY-2714");
    expect(caught.message).not.toContain("REAL-AGY-CAUSE-2714");
    expect(caught.message).not.toContain("STDOUT-OTHER-2714");
    expect(caught.message).not.toContain("STDERR-OTHER-2714");
    expect(caught.message).not.toContain("AAAAAAA");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Usefulness: verifies a broken stdout object returns [*] without its error field or stderr cause.
test("agy returns [*] when stream redaction breaks the stdout object", async () => {
  vi.stubEnv("AGENT_LOOP_TEST_SECRET", "AAAAAAA\\");
  try {
    const stdout =
      '{"conversation_id":"conv","status":"ERROR","response":"AAAAAAA\\"EARLIER-RESPONSE-2714","error":"REAL-AGY-CAUSE-2714"}';
    const caught = await runFailedAgy(
      boundedAgyFailure({ stdout, stderr: "Error: STDERR-OTHER-2714\n" }),
    );

    expect(caught.message).toContain("[*]");
    expect(caught.message).not.toContain("REAL-AGY-CAUSE-2714");
    expect(caught.message).not.toContain("EARLIER-RESPONSE-2714");
    expect(caught.message).not.toContain("STDERR-OTHER-2714");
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
])("agy keeps an ordinary diagnostic cause for %s spelling", async (_name, encode) => {
  const diagnostic =
    'quote " backslash \\ line\nbreak 日本語 😀 C:\\Users\\Example\\file.txt CAUSE-2714 <tag>&';
  const stdout = `{"conversation_id":"conv","status":"ERROR","response":"","error":${encode(diagnostic)}}`;
  const caught = await runFailedAgy(boundedAgyFailure({ stdout }));

  expect(caught.message).not.toContain("[*]");
  expect(caught.message).toContain("CAUSE-2714");
});

// Usefulness: acceptance (ADR 0391) — agy grants the excerpt directory with --add-dir.
test("agy adds the excerpt directory to its workspace", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: JSON.stringify({ conversation_id: "conv-1", response: "ok" }),
    stderr: "",
  });
  const state = { kind: "agy", sessionId: null, model: null, effort: null };
  await runAgy(state, "p", { cwd: "/dir", readOnly: false, excerptDir: "/x/y" });
  const args = vi.mocked(exec).mock.calls.at(-1)[1];
  expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 2)).toEqual([
    "--add-dir",
    "/x/y",
  ]);
});
