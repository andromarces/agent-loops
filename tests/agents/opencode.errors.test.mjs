import { expect, test, vi } from "vite-plus/test";
import { runOpenCode } from "../../src/agents/opencode.mjs";
import { exec } from "../../src/lib/exec.mjs";
import { logDebug } from "../../src/lib/log.mjs";
import { errorEvent, textEvent } from "./opencode-helpers.mjs";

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

function stepFinishEvent({ input, output, reasoning, cacheRead = 0, cacheWrite = 0, cost }) {
  return JSON.stringify({
    type: "step_finish",
    sessionID: "sess-oc",
    part: {
      type: "step-finish",
      reason: "tool-calls",
      cost,
      tokens: { input, output, reasoning, cache: { read: cacheRead, write: cacheWrite } },
    },
  });
}

// Usefulness: verifies a failed turn rethrows the same error instance with its operational fields
// intact, so the caller keeps timeout, cancel, and exit-code detail. The message is rebuilt from
// those fields, so neither the raw stdout nor the stderr that exec appended reaches the caller.
test("opencode rethrows a failed turn with its operational fields", async () => {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  const failure = new ExecError(
    "opencode exited with code 1.\n\nprovider.internal: Internal server error (status 500)",
    {
      command: "opencode",
      exitCode: 1,
      stdout: "",
      stderr: "provider.internal: Internal server error (status 500)",
      timedOut: true,
      isCanceled: true,
      isTerminated: true,
      signal: "SIGKILL",
    },
  );
  vi.mocked(exec).mockRejectedValueOnce(failure);

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const error = await runOpenCode(state, "oc prompt", { cwd: "/dir", role: "worker" }).catch(
    (err) => err,
  );

  expect(error).toBe(failure);
  expect(error.message).not.toContain("provider.internal");
  expect(error.name).toBe("ExecError");
  expect(error.timedOut).toBe(true);
  expect(error.isCanceled).toBe(true);
  expect(error.isTerminated).toBe(true);
  expect(error.command).toBe("opencode");
  expect(error.exitCode).toBe(1);
});

// Usefulness: verifies a failed opencode turn names the provider error event instead of the
// generic missing-text error, and still records the session id for a retry.
test("opencode surfaces a provider error event", async () => {
  const stdout = JSON.stringify({
    type: "error",
    sessionID: "sess-oc",
    error: { type: "provider.internal", message: "Internal server error", status: 500 },
  });
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };

  await expect(runOpenCode(state, "oc prompt", { cwd: "/dir" })).rejects.toThrow(
    "opencode returned an error event: provider.internal: Internal server error (status 500)",
  );
  expect(state.sessionId).toBe("sess-oc");
});

// Usefulness: verifies an error event wins over partial text in the same turn, so a turn that
// streamed text before failing is not reported as a successful response.
test("opencode treats an error event as fatal even with partial text", async () => {
  const stdout = [
    JSON.stringify({ type: "text", sessionID: "sess-oc", part: { text: "partial" } }),
    JSON.stringify({ type: "error", sessionID: "sess-oc", error: { type: "provider.internal" } }),
  ].join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };

  await expect(runOpenCode(state, "oc prompt", { cwd: "/dir" })).rejects.toThrow(
    "opencode returned an error event: provider.internal",
  );
});

// Usefulness: verifies one step_finish part per completed step is summed into mainLoop tokens and
// totalCostUsd, so a multi-step opencode turn reports full usage on its invocation event (issue #83).
test("opencode sums step_finish token and cost usage across steps", async () => {
  const stdout = [
    JSON.stringify({ type: "step_start", sessionID: "sess-oc", part: { type: "step-start" } }),
    stepFinishEvent({
      input: 100,
      output: 10,
      reasoning: 5,
      cacheRead: 20,
      cacheWrite: 2,
      cost: 0.01,
    }),
    JSON.stringify({ type: "step_start", sessionID: "sess-oc", part: { type: "step-start" } }),
    stepFinishEvent({ input: 200, output: 20, reasoning: 0, cacheRead: 30, cost: 0.02 }),
    textEvent("final reply"),
  ].join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const response = await runOpenCode(state, "oc prompt", { cwd: "/dir" });

  expect(response).toBe("final reply");
  expect(state.usage).toEqual({
    mainLoop: {
      input: 300,
      output: 30,
      reasoning: 5,
      cache: { read: 50, write: 2 },
    },
    totalCostUsd: 0.03,
  });
});

// Usefulness: verifies a turn whose stream has no usage-carrying event still completes and leaves
// no usage key, so the invocation event stays clean (issue #83).
test("opencode leaves usage unset when the stream carries no step_finish usage", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: textEvent("plain reply"), stderr: "" });

  const state = {
    kind: "opencode",
    sessionId: null,
    model: null,
    effort: null,
    usage: { stale: 1 },
  };
  const response = await runOpenCode(state, "oc prompt", { cwd: "/dir" });

  expect(response).toBe("plain reply");
  expect(state.usage).toBeUndefined();
});

// Usefulness: verifies a turn that completed steps then failed still reports their usage, matching
// the Claude adapter and the runtime's error invocation event (issue #83).
test("opencode keeps step_finish usage when an error event follows", async () => {
  const stdout = [
    stepFinishEvent({ input: 50, output: 5, reasoning: 1, cost: 0.004 }),
    JSON.stringify({ type: "error", sessionID: "sess-oc", error: { type: "provider.internal" } }),
  ].join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };

  await expect(runOpenCode(state, "oc prompt", { cwd: "/dir" })).rejects.toThrow(
    "opencode returned an error event: provider.internal",
  );
  expect(state.usage).toEqual({
    mainLoop: { input: 50, output: 5, reasoning: 1, cache: { read: 0, write: 0 } },
    totalCostUsd: 0.004,
  });
});

// Usefulness: verifies a failed CLI call that still printed step_finish parts exposes their usage
// before the error propagates, so a failed invocation is not free in the transcript (issue #83).
test("opencode exposes usage from stdout when the CLI exits non-zero", async () => {
  const stdout = stepFinishEvent({ input: 10, output: 2, reasoning: 0, cost: 0.001 });
  vi.mocked(exec).mockRejectedValueOnce(
    Object.assign(new Error("opencode exited with code 1."), { exitCode: 1, stdout, stderr: "" }),
  );

  const state = {
    kind: "opencode",
    sessionId: null,
    model: null,
    effort: null,
    usage: { stale: 1 },
  };
  await expect(runOpenCode(state, "oc prompt", { cwd: "/dir" })).rejects.toThrow(
    "opencode exited with code 1",
  );
  expect(state.usage).toEqual({
    mainLoop: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    totalCostUsd: 0.001,
  });
});

/**
 * Rejects the turn with a real ExecError carrying `fields`, and returns the error the adapter threw.
 * `fields` sets the ExecError operational fields, `options` the adapter options for the turn, and
 * `state` the state the turn records usage on.
 */

async function rejectTurnWith(
  { stdout = "", stderr = "", exitCode, ...fields },
  options = {},
  state = { kind: "opencode", sessionId: null, model: null, effort: null },
) {
  const { ExecError } = await vi.importActual("../../src/lib/exec.mjs");
  vi.mocked(exec).mockRejectedValueOnce(
    new ExecError(`opencode exited with code ${exitCode}.`, {
      command: "opencode",
      exitCode,
      stdout,
      stderr,
      ...fields,
    }),
  );
  return runOpenCode(state, "oc prompt", { cwd: "/dir", ...options }).catch((err) => err);
}

// A non-zero exit that names no provider error event reports this fixed line.
const NO_DETAIL = "opencode exited with code 1: no provider error event in the output";

// Usefulness: verifies an ordinary non-zero exit reports the exit code and the provider detail
// instead of the whole event stream, so the dispatch envelope names the cause and the exit code
// stays visible (issue #326). The message is asserted whole, so an implementation that appends the
// stream fails.
test("opencode reports the exit code and the last error event on a non-zero exit", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: [
      textEvent("work in progress"),
      errorEvent({
        type: "provider.invalid-output",
        message: "OpenAI Chat stream ended without finish_reason",
        status: 200,
      }),
    ].join("\n"),
  });

  expect(error.message).toBe(
    "opencode exited with code 1: provider.invalid-output: OpenAI Chat stream ended without finish_reason (status 200)",
  );
  expect(error.message).not.toContain("work in progress");
  expect(error.exitCode).toBe(1);
});

// Usefulness: verifies a stream that is truncated, unparseable, or free of error events yields a
// fixed message that still names the exit code, so a crash before the stream completes cannot dump
// a partial stream into the envelope or the state file (issue #326).
test("opencode bounds the message when a non-zero exit has no usable error event", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: [`{"type":"text","part":{"text":"${"X".repeat(5000)}`, "not json at all"].join("\n"),
  });

  expect(error.message).toBe(NO_DETAIL);
  expect(error.message).not.toContain("X".repeat(40));
});

// Usefulness: verifies stderr never reaches the envelope or the state file, because a CLI can print
// a secret there (issue #326).
test("opencode keeps stderr out of the message on a non-zero exit", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: "",
    stderr: `api key sk-secret-value rejected for project ${"E".repeat(2000)}`,
  });

  expect(error.message).toBe(NO_DETAIL);
  expect(error.message).not.toContain("sk-secret-value");
});

// Usefulness: verifies a provider error object whose fields are not strings or a number yields the
// fixed no-detail line rather than a coerced "[object Object]" detail or a throw that would replace
// the exit code, so a malformed provider payload cannot lose the exit code (issue #326).
test("opencode reports no detail for a malformed provider object", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: { name: "provider.internal" },
      message: { detail: "Internal server error" },
      status: { code: 500 },
    }),
  });

  expect(error.message).toBe(NO_DETAIL);
  expect(error.message).not.toContain("object Object");
});

// Usefulness: verifies no debug line carries stream or stderr content, because `logDebug` writes to
// stdout in the loop CLI, where a caller can persist it, and because a CLI can print a secret on
// either stream. The exit code and the byte counts stay, so an operator still sees the shape of the
// failure (issue #326).
test("opencode logs byte counts instead of stream or stderr content", async () => {
  vi.mocked(logDebug).mockClear();

  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: `token sk-stream-secret in the event stream ${"S".repeat(500)}`,
    stderr: "api key sk-stderr-secret rejected",
  });

  const logged = vi
    .mocked(logDebug)
    .mock.calls.map(([line]) => line)
    .join("\n");

  expect(logged).not.toContain("sk-stream-secret");
  expect(logged).not.toContain("sk-stderr-secret");
  expect(logged).toContain("opencode exited with code 1");
  expect(logged).toContain(`${Buffer.byteLength(error.stdout)} stdout bytes`);
  expect(logged).toContain(`${Buffer.byteLength(error.stderr)} stderr bytes`);
  expect(error.stdout).toContain("sk-stream-secret");
});

// Usefulness: verifies a signal-killed turn names the signal rather than a provider error event from
// the partial stream, because the signal is why the turn died (issue #326).
test("opencode reports a signal instead of a partial-stream error event", async () => {
  const error = await rejectTurnWith({
    exitCode: undefined,
    stdout: errorEvent({ type: "provider.invalid-output", message: "stream ended early" }),
    isTerminated: true,
    signal: "SIGTERM",
  });

  expect(error.message).toBe("opencode was killed by SIGTERM.");
  expect(error.message).not.toContain("stream ended early");
});

// Usefulness: verifies a timed-out turn names the timeout, so a slow provider cannot be misreported
// as a provider error from the stream it left behind (issue #326).
test("opencode reports a timeout instead of a partial-stream error event", async () => {
  const error = await rejectTurnWith(
    {
      exitCode: undefined,
      stdout: errorEvent({ type: "provider.invalid-output", message: "stream ended early" }),
      timedOut: true,
    },
    { timeout: 900 },
  );

  expect(error.message).toBe("opencode timed out after 900 seconds.");
  expect(error.message).not.toContain("stream ended early");
});

// Usefulness: verifies an error whose timedOut getter throws still reports the cause it carries, so a
// hostile error never replaces the original failure on the adapter error path.
test("opencode reports the original cause when a timedOut getter throws", async () => {
  const failure = Object.assign(new Error("opencode was canceled."), {
    stdout: "",
    stderr: "",
    isCanceled: true,
  });
  Object.defineProperty(failure, "timedOut", {
    get() {
      throw new Error("timedOut getter threw");
    },
  });
  vi.mocked(exec).mockRejectedValueOnce(failure);

  const error = await runOpenCode(
    { kind: "opencode", sessionId: null, model: null, effort: null },
    "oc prompt",
    { cwd: "/dir" },
  ).catch((err) => err);

  expect(error).toBe(failure);
  expect(error.message).toBe("opencode was canceled.");
});

// Usefulness: verifies a buffer overflow keeps its cause through the adapter, not an exit-code
// message that hides why the stream was cut (issue #578).
test("opencode reports a buffer overflow instead of an exit-code message", async () => {
  const error = await rejectTurnWith({
    exitCode: 0,
    stdout: "",
    isMaxBuffer: true,
  });

  expect(error.message).toBe("opencode output exceeded the buffer limit and was cut.");
});

// Usefulness: verifies a turn whose CLI never started names the spawn failure rather than reading an
// error event out of the empty output (issue #326).
test("opencode reports a spawn failure with no exit code", async () => {
  const error = await rejectTurnWith({ exitCode: undefined, stdout: "" });

  expect(error.message).toBe("opencode failed to start.");
});

// Usefulness: verifies the exit code survives a stream holding a `null` line and other non-object
// lines, so the message names the exit code whatever the stream contains (issue #326).
test("opencode reports the exit code when the stream holds a null event", async () => {
  const error = await rejectTurnWith({
    exitCode: 3,
    stdout: ["null", "42", '"a string"', errorEvent({ type: "provider.rate-limit" })].join("\n"),
  });

  expect(error.message).toBe("opencode exited with code 3: provider.rate-limit");
});

// Usefulness: verifies a stream with several error events names the last one, so a retried turn
// reports its most recent failure rather than the first (issue #326).
test("opencode reports the last error event when the stream holds several", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: [
      errorEvent({ type: "provider.rate-limit", message: "slow down" }),
      textEvent("retrying"),
      errorEvent({ type: "provider.invalid-output", message: "stream ended early", status: 200 }),
    ].join("\n"),
  });

  expect(error.message).toBe(
    "opencode exited with code 1: provider.invalid-output: stream ended early (status 200)",
  );
});

// Usefulness: verifies a trailing malformed error event does not mask an earlier well-formed one,
// so an unexpected trailing shape still leaves the reported cause readable (issue #326).
test("opencode reports the last well-formed error event", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: [
      errorEvent({ type: "provider.internal", message: "Internal server error", status: 500 }),
      errorEvent(`unreadable payload ${"R".repeat(5000)}`),
    ].join("\n"),
  });

  expect(error.message).toBe(
    "opencode exited with code 1: provider.internal: Internal server error (status 500)",
  );
  expect(error.message).not.toContain("R".repeat(40));
});

// Usefulness: verifies a live 401 event with `response.body` leaks no body, which no other fixture covers.
test("opencode omits the provider response body from an authentication failure", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.auth",
      message: "invalid x-api-key",
      status: 401,
      response: { body: '{"request_id":"BODYSENTINEL"}' },
    }),
  });

  expect(error.message).toBe(
    "opencode exited with code 1: provider.auth: invalid x-api-key (status 401)",
  );
  expect(error.message).not.toContain("BODYSENTINEL");
});

// Usefulness: verifies an error event whose payload is not the documented object yields the fixed
// bounded message rather than a crash or the raw event, so an unexpected CLI shape cannot break the
// turn (issue #326).
test("opencode bounds the message for a malformed error event", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent(`unreadable payload ${"M".repeat(5000)}`),
  });

  expect(error.message).toBe(NO_DETAIL);
  expect(error.message).not.toContain("M".repeat(40));
});

// Usefulness: verifies a well-formed error event with an oversized message is truncated at the fixed
// 500-character detail cap, ellipsis included, so a long provider message cannot fill the envelope
// or the state file the way the raw stream did (#326, #1407).
test("opencode caps the described detail at 500 characters", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({ type: "provider.internal", message: `D${"D".repeat(5000)}` }),
  });

  const prefix = "provider.internal: ";
  expect(error.message).toBe(
    `opencode exited with code 1: ${prefix}${"D".repeat(500 - prefix.length - 3)}...`,
  );
  expect(error.message.length).toBeLessThan(600);
});

// Usefulness: verifies a line that parses to a non-object value, such as the `null` of a diagnostic
// line, is skipped on the exit-0 path, so reading the event shape cannot throw a TypeError that
// replaces the adapter error the turn already produced (issue #335).
test("opencode reads an exit-0 stream that holds non-object lines", async () => {
  const stdout = ["null", "42", '"a string"', textEvent("final reply")].join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const response = await runOpenCode(state, "oc prompt", { cwd: "/dir" });

  expect(response).toBe("final reply");
  expect(state.sessionId).toBe("sess-oc");
});

// Usefulness: verifies an exit-0 error event detail is capped at the same 500 characters, ellipsis
// included, that the non-zero path applies, so a long provider message cannot reach the dispatch
// envelope or the state file the way the raw event did (issue #335, #1407).
test("opencode caps the described detail of an exit-0 error event at 500 characters", async () => {
  const stdout = errorEvent({ type: "provider.internal", message: `D${"D".repeat(5000)}` });
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const error = await runOpenCode(state, "oc prompt", { cwd: "/dir" }).catch((err) => err);

  const prefix = "provider.internal: ";
  expect(error.message).toBe(
    `opencode returned an error event: ${prefix}${"D".repeat(500 - prefix.length - 3)}...`,
  );
  expect(error.message.length).toBeLessThan(600);
});

// Usefulness: verifies an exit-0 stream holding several error events names the last one, the rule
// the non-zero path uses, so a turn that retried reports its most recent failure rather than the
// first (issue #335).
test("opencode reports the last error event on an exit-0 turn", async () => {
  const stdout = [
    errorEvent({ type: "provider.rate-limit", message: "slow down" }),
    errorEvent({ type: "provider.invalid-output", message: "stream ended early", status: 200 }),
  ].join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const error = await runOpenCode(state, "oc prompt", { cwd: "/dir" }).catch((err) => err);

  expect(error.message).toBe(
    "opencode returned an error event: provider.invalid-output: stream ended early (status 200)",
  );
});

// Usefulness: verifies an exit-0 error event whose payload fields are not strings reports the fixed
// `unknown error` detail, not a coerced "[object Object]: [object Object]" that the raw describeError
// on this path produces, so a malformed provider payload cannot put an unreadable detail in the
// envelope (issue #335). The object form is the case that discriminates: a non-object payload
// already described as `unknown error` before the change.
test("opencode reports no detail for a malformed exit-0 provider object", async () => {
  const stdout = errorEvent({
    type: { name: "provider.internal" },
    message: { detail: "Internal server error" },
    status: { code: 500 },
  });
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const error = await runOpenCode(state, "oc prompt", { cwd: "/dir" }).catch((err) => err);

  expect(error.message).toBe("opencode returned an error event: unknown error");
  expect(error.message).not.toContain("object Object");
});

// A stream cannot carry NaN: JSON.parse rejects the literal, so the stream-reachable non-finite
// number is an overflow to Infinity. Every entry is the raw JSON of one malformed usage value, and
// `output` and `cost` stay valid so a dropped value is not confused with a whole-part loss.
const MALFORMED_NUMBERS = ['"1200"', '{"count":1200}', "null", "-1200", "1e999", "true"];

// Usefulness: verifies a malformed token value is dropped instead of summed or stringified into the
// recorded usage, and that the exit-code message still reaches the envelope, because the usage is
// read before the message is built (issue #326).
test.each(MALFORMED_NUMBERS)(
  "opencode drops the token value %s on a non-zero exit",
  async (raw) => {
    const state = { kind: "opencode", sessionId: null, model: null, effort: null };
    const stdout = `{"type":"step_finish","sessionID":"sess-oc","part":{"tokens":{"input":${raw},"output":3},"cost":0.01}}`;

    const error = await rejectTurnWith({ exitCode: 1, stdout }, {}, state);

    expect(error.message).toBe(NO_DETAIL);
    expect(state.usage).toEqual({
      mainLoop: { input: 0, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
      totalCostUsd: 0.01,
    });
  },
);

// Usefulness: verifies a malformed cost leaves `totalCostUsd` unset rather than recording a string, a
// negative, or an infinite total, so the usage a transcript reads stays a number the caller can sum
// (issue #326).
test.each(MALFORMED_NUMBERS)("opencode drops the cost value %s on a non-zero exit", async (raw) => {
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const stdout = `{"type":"step_finish","sessionID":"sess-oc","part":{"tokens":{"input":5},"cost":${raw}}}`;

  const error = await rejectTurnWith({ exitCode: 1, stdout }, {}, state);

  expect(error.message).toBe(NO_DETAIL);
  expect(state.usage).toEqual({
    mainLoop: { input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  expect(state.usage.totalCostUsd).toBeUndefined();
});

// Usefulness: verifies a total that overflows to Infinity is dropped rather than recorded, because
// two large finite values are the only way a validated sum can stop being a count, and the
// invocation event reads the recorded usage as a number a caller can sum (issue #326). The two step
// parts prove the overflow needs a sum, and the cost proves the second total is checked.
test("opencode drops a usage total that overflows on a non-zero exit", async () => {
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  const stdout = [
    `{"type":"step_finish","sessionID":"sess-oc","part":{"tokens":{"input":1e308},"cost":1e308}}`,
    `{"type":"step_finish","sessionID":"sess-oc","part":{"tokens":{"input":1e308},"cost":1e308}}`,
  ].join("\n");

  const error = await rejectTurnWith({ exitCode: 1, stdout }, {}, state);

  expect(error.message).toBe(NO_DETAIL);
  expect(state.usage).toEqual({
    mainLoop: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  expect(state.usage.totalCostUsd).toBeUndefined();
});

// The provider error that opencode v0.0.0-dev-466 streamed for a 529 from a local probe server
// (issue #1017). The stream carries the provider HTTP status, and a 503 reports a generic
// service failure, so only 529 counts. No live provider reply confirmed it.
const CAPACITY_ERROR = {
  type: "provider.internal",
  message: "Overloaded",
  status: 529,
  response: {
    body: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  },
};

const CAPACITY_TEXT = "Overloaded";

const failedTurn = (stdout, overrides) =>
  Object.assign(new Error("opencode exited with code 1."), {
    exitCode: 1,
    stdout,
    stderr: "",
    ...overrides,
  });

const ocState = () => ({ kind: "opencode", sessionId: null, model: null, effort: null });

// Usefulness: verifies requirement "each adapter with a sourced capacity signal is marked transient" (issue #1017), so a parent retries without reading the error text.
test("opencode marks a provider capacity failure transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(errorEvent(CAPACITY_ERROR)));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies a provider 503 "Service unavailable" stays unmarked (issue #1017): only the sourced 529 status is a capacity failure.
test("opencode does not mark a provider 503 failure transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(errorEvent({ ...CAPACITY_ERROR, message: "Service unavailable", status: 503 })),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies requirement "consecutive capacity failures stay marked" (issue #1017): the last error event decides, so two capacity events still mark the turn.
test("opencode keeps the mark when consecutive error events are capacity", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn([errorEvent(CAPACITY_ERROR), errorEvent(CAPACITY_ERROR)].join("\n")),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies requirement "a non-capacity failure is never marked" (issue #1017), because a wrong mark makes a parent retry a real fault.
test.each([
  ["another internal status", errorEvent({ ...CAPACITY_ERROR, status: 500 }), {}],
  [
    "a rate limit",
    errorEvent({ type: "provider.rate-limit", message: CAPACITY_TEXT, status: 429 }),
    {},
  ],
  [
    "an auth failure",
    errorEvent({ type: "provider.auth", message: CAPACITY_TEXT, status: 401 }),
    {},
  ],
  ["the wording in response text", textEvent(`the provider said ${CAPACITY_TEXT}`), {}],
  ["a timeout", errorEvent(CAPACITY_ERROR), { timedOut: true }],
  ["a cancel", errorEvent(CAPACITY_ERROR), { isCanceled: true }],
  ["a signal", errorEvent(CAPACITY_ERROR), { isTerminated: true }],
  ["no events", "", {}],
])("opencode does not mark %s transient", async (_name, stdout, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(stdout, overrides));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies requirement "only the terminal failure decides" (issue #1017): a later error must not make a parent retry a real fault.
test("opencode does not mark a capacity error that a later error replaces", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(
      [
        errorEvent(CAPACITY_ERROR),
        errorEvent({ type: "provider.internal", message: "Internal server error", status: 500 }),
      ].join("\n"),
    ),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies requirement "a malformed or truncated final line keeps an earlier decisive event" (issue #1017), so a broken tail cannot hide an overload.
test("opencode keeps the mark when the final line is truncated", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(`${errorEvent(CAPACITY_ERROR)}\n{"type":"error","error":{"type":"provider`),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies the exit-0 error-event path marks the same capacity failure (issue #1017), so the parent gets the field on both paths.
test("opencode marks a capacity error event on an exit-0 turn", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: errorEvent(CAPACITY_ERROR), stderr: "" });

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// The terminal event that opencode v0.0.0-dev-973 streamed for a 429 overload reply from a local
// probe server (issue #1614). The structured provider error code is `overloaded`. The live turn
// on v0.0.0-dev-919 printed the same type, status, and message, and no live reply confirmed the code.
const OVERLOAD_ERROR = {
  type: "provider.rate-limit",
  message: "Upstream request failed: [overloaded] the server is overloaded; retry shortly",
  status: 429,
  response: {
    body: '{"error":{"message":"Upstream request failed: [overloaded] the server is overloaded; retry shortly","type":"overloaded_error","code":"overloaded"}}',
  },
};

// The plain rate limit and the quota that the same probe server answered, so a 429 with another
// structured code or type stays unmarked (issue #1614).
const PLAIN_RATE_LIMIT_ERROR = {
  type: "provider.rate-limit",
  message: "Too many requests, please slow down.",
  status: 429,
  response: {
    body: '{"error":{"message":"Too many requests, please slow down.","type":"rate_limit_error","code":"rate_limit_exceeded"}}',
  },
};

const QUOTA_ERROR = {
  type: "provider.quota",
  message: "You exceeded your current quota, please check your plan and billing details.",
  status: 429,
  response: {
    body: '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}',
  },
};

// Usefulness: verifies requirement "a terminal overload provider.rate-limit event marks the turn
// transient" (issue #1614), so a parent retries a provider overload without reading the error text.
test("opencode marks a provider overload rate limit transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(errorEvent(OVERLOAD_ERROR)));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// Usefulness: verifies requirement "a provider.quota event stays unmarked" (issue #1614), because a
// retry does not fix an exhausted quota.
test("opencode does not mark a provider quota failure transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(errorEvent(QUOTA_ERROR)));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies requirement "a 429 that is not an overload stays unmarked" (issue #1614), so
// a plain rate limit still needs operator approval.
test("opencode does not mark a plain rate limit transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(errorEvent(PLAIN_RATE_LIMIT_ERROR)));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies the mark reads the structured provider code, not the message text (issue
// #1614), so a plain rate limit whose message names an overload is not retried.
test("opencode does not mark a rate limit whose message names an overload", async () => {
  const wordingOnly = {
    ...OVERLOAD_ERROR,
    response: {
      body: '{"error":{"message":"the server is overloaded; retry shortly","type":"rate_limit_error"}}',
    },
  };
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(errorEvent(wordingOnly)));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies requirement "only the terminal failure decides" (issue #1614): a later
// error must not make a parent retry a real fault.
test("opencode does not mark an overload error that a later error replaces", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn([errorEvent(OVERLOAD_ERROR), errorEvent(PLAIN_RATE_LIMIT_ERROR)].join("\n")),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies requirement "a truncated final line keeps an earlier decisive event" (issue
// #1614), so a broken tail cannot hide an overload.
test("opencode keeps the overload mark when the final line is truncated", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(`${errorEvent(OVERLOAD_ERROR)}\n{"type":"error","error":{"type":"provider`),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
});

// The terminal error event that issue #2260 captured on opencode 0.0.0-dev-1427 for a dropped
// provider connection. OpenCode wrote the error type `unknown` and the fetch error in the message,
// as ADR 0105 also observed on a SIGTERM shutdown. The message carries the reset code.
const CONNECTION_RESET_ERROR = {
  type: "unknown",
  message:
    "Transport: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
};

// Usefulness: verifies the captured transport reset marks the turn as a connection failure (issue
// #2260), so a parent retries the turn without reading the error text.
test("opencode marks a provider connection reset transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(errorEvent(CONNECTION_RESET_ERROR)));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("connection");
});

// Usefulness: verifies a reset that OpenCode reports in a structured transport code marks the turn
// (issue #2260), so the mark reads the code rather than trusting the message text alone.
test("opencode marks a structured connection reset transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(
      errorEvent({
        type: "provider.transport",
        code: "ECONNRESET",
        message: "Unable to reach the provider.",
      }),
    ),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("connection");
});

// Usefulness: verifies a non-transport failure stays unmarked (issue #2260), because a wrong mark
// makes a parent retry a real fault.
test("opencode does not mark a non-transport failure transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(errorEvent({ type: "provider.auth", message: "Invalid API key.", status: 401 })),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies a reset that arrives on a timed-out or canceled turn stays unmarked (issue
// #2260), because the turn did not fail on the provider connection.
test.each([
  ["a timeout", { timedOut: true }],
  ["a cancel", { isCanceled: true }],
])("opencode does not mark a connection reset on %s", async (_name, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(errorEvent(CONNECTION_RESET_ERROR), overrides));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// ADR 0105 observed this stream on macOS when OpenCode handled SIGTERM: one error event with type
// `unknown`, the socket-closure text, and exit code 130 with no OS-reported signal.
const HANDLED_SHUTDOWN_ERROR = {
  type: "unknown",
  message:
    "Transport: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
};

// Usefulness: verifies a handled shutdown signal stays unmarked (issue #2260, ADR 0105), because
// OpenCode writes the socket-closure text on SIGTERM and the parent must not retry that turn.
test("opencode does not mark a handled shutdown signal that carries the socket-closure text", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(errorEvent(HANDLED_SHUTDOWN_ERROR), { exitCode: 130 }),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies only exit code 1 marks a reset (issue #2260), so a reset-shaped text on
// another exit code, 143 included, still needs the parent's judgment.
test("opencode does not mark a connection reset on exit code 143", async () => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(errorEvent(CONNECTION_RESET_ERROR), { exitCode: 143 }),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

// Usefulness: verifies an OpenCode context-overflow error maps to the context-limit error kind.
test("opencode marks a terminal context-overflow error as context-limit", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.invalid",
      message: "prompt is too long: 300000 tokens > 200000 maximum",
      status: 400,
    }),
  });

  expect(error.errorKind).toBe("context-limit");
});

// Usefulness: verifies a 429 too-many-tokens reply stays throttling and not a context limit.
test("opencode does not mark a 429 too-many-tokens reply as context-limit", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.rate-limit",
      message: "Too many tokens processed",
      status: 429,
    }),
  });

  expect(error.errorKind).toBeUndefined();
});

// Usefulness: verifies a 413 payload-too-large reply stays payload-too-large even with a context code.
test("opencode does not mark a 413 payload-too-large reply as context-limit", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.invalid",
      code: "context_length_exceeded",
      message: "payload too large: request entity too large",
      status: 413,
    }),
  });

  expect(error.errorKind).toBeUndefined();
});

// Usefulness: verifies a DeepInfra input overflow maps to the context-limit error kind.
test("opencode marks a DeepInfra input overflow as context-limit", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.invalid",
      message: "requested input length 300000 exceeds maximum input length 200000",
      status: 400,
    }),
  });

  expect(error.errorKind).toBe("context-limit");
});

// Usefulness: verifies the remaining pinned overflow patterns map to the context-limit kind.
test.each([
  ["input length", "input (300000 tokens) is longer than the model's context length"],
  ["range", "range of input length should be [1, 200000]"],
  ["configured size", "prompt has 300000 tokens, but the configured context size is 200000 tokens"],
  ["only tokens", "context length is only 200000 tokens"],
])("opencode marks the pinned %s overflow pattern as context-limit", async (_name, message) => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({ type: "provider.invalid", message, status: 400 }),
  });

  expect(error.errorKind).toBe("context-limit");
});

// Usefulness: verifies a server error that carries overflow text stays outside the client branch.
test("opencode does not mark a 500 overflow-shaped reply as context-limit", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.internal",
      message: "prompt is too long: 300000 tokens > 200000 maximum",
      status: 500,
    }),
  });

  expect(error.errorKind).toBeUndefined();
});

// Usefulness: verifies OpenCode records the last step token count as current context use.
test("opencode records contextTokens from the last step", async () => {
  const stdout = [
    JSON.stringify({ type: "step_start", sessionID: "sess-oc", part: { type: "step-start" } }),
    stepFinishEvent({ input: 100, output: 10, reasoning: 0, cacheRead: 20, cost: 0.01 }),
    JSON.stringify({ type: "step_start", sessionID: "sess-oc", part: { type: "step-start" } }),
    stepFinishEvent({ input: 200, output: 20, reasoning: 0, cacheRead: 30, cost: 0.02 }),
    textEvent("final reply"),
  ].join("\n");
  vi.mocked(exec).mockResolvedValueOnce({ stdout, stderr: "" });

  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  await runOpenCode(state, "oc prompt", { cwd: "/dir" });

  expect(state.contextTokens).toBe(230);
});

const PINNED_OVERFLOW = [
  { name: "max tokens allowed", message: "tokens in request more than max tokens allowed" },
  {
    name: "requested token count",
    message: "Requested token count exceeds the model's maximum context length of 131072 tokens.",
  },
  {
    name: "DeepInfra input length",
    message: "Requested input length 600010 exceeds maximum input length 131071",
  },
  {
    name: "input length context",
    message: "Input length (265330) exceeds model's maximum context length (262144).",
  },
  {
    name: "maximum allowed input length",
    message: "Input length 131393 exceeds the maximum allowed input length of 131040 tokens.",
  },
  {
    name: "input tokens longer",
    message: "The input (516368 tokens) is longer than the model's context length (262144 tokens).",
  },
  {
    name: "input longer trace id",
    message:
      "The input is longer than the model's context length trace_id: 39d8c3a5c6c91dbc8dd9055f0b37e084",
  },
  {
    name: "configured context size",
    message: "Prompt has 5,958,968 tokens, but the configured context size is 256,000 tokens",
  },
  { name: "range input length", message: "Range of input length should be [1, 129024]" },
  { name: "too many tokens", message: "Too many tokens" },
  {
    name: "inputs max new tokens",
    message:
      "Input validation error: `inputs` tokens + `max_new_tokens` must be <= 131073. Given: 600035 `inputs` tokens and 16 `max_new_tokens`",
  },
  { name: "token limit exceeded", message: "Token limit exceeded" },
  { name: "prompt exceeds max length", message: "Prompt exceeds max length" },
  { name: "input too long selected", message: "The input is too long for the selected model." },
  {
    name: "text request too large",
    message: "This text request is too large for the model's configured input limit.",
  },
  { name: "Tencent 400003", message: "[400003] Input tokens exceed the model context limit." },
  {
    name: "input tokens context limit",
    message: "The number of input tokens exceeds the model's context limit.",
  },
  {
    name: "litellm context",
    message:
      "litellm.ContextWindowExceededError: litellm.BadRequestError: litellm._pre_call_checks: Context Window exceeded for given call. No models have context window large enough for this call.",
  },
  { name: "400 no body", message: "400 status code (no body)", status: 400 },
  { name: "413 no body", message: "413 status code (no body)", status: 413 },
  { name: "Z.ai Prompt 超长", message: "Prompt 超长", status: 400 },
  { name: "Z.ai Prompt too long", message: "Prompt too long", status: 400 },
  {
    name: "Z.ai labelled prompt too long",
    message: "[1261][Prompt too long][2026092913]",
    status: 400,
  },
  {
    name: "Workers AI 413",
    message:
      "AiError: Ai: The estimated number of input and maximum output tokens (900047) exceeded this model context window limit (32000).",
    status: 413,
  },
  {
    name: "Amazon Nova tokens",
    message:
      "The model returned the following errors: Input Tokens Exceeded: Number of input tokens exceeds maximum length. Please update the input to try again.",
  },
  {
    name: "Cohere prompt overflow",
    message:
      "too many tokens: size limit exceeded by 168512 tokens. Try using shorter or fewer inputs. The limit for this model is 132000 tokens.",
    status: 400,
    rawBody: JSON.stringify({ error_type: "TOO_MANY_TOKENS" }),
  },
  {
    name: "buried raw body",
    message: "Request failed",
    rawBody: JSON.stringify({
      error: { message: "This model's maximum context length is 40960 tokens" },
    }),
  },
  {
    name: "validation exception prompt too long",
    message: "prompt is too long",
    status: 400,
    data: { code: "ValidationException" },
  },
];

const PINNED_NOT_OVERFLOW = [
  {
    name: "Anthropic request too large",
    message: '{"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
    status: 400,
  },
  { name: "request too large", message: "request too large", status: 413 },
  { name: "upstream entity too large", message: "upstream request entity too large", status: 502 },
  {
    name: "decoded body",
    message: "Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes",
    status: 400,
  },
  {
    name: "message size",
    message: "The message size (30037042 bytes) exceeds 30.000MB limit.",
    status: 400,
  },
  {
    name: "request body too large",
    message: "request body too large, must be less than 20MB",
    status: 400,
  },
  { name: "request size limit", message: "Request size exceeds the limit of 20MB", status: 400 },
  {
    name: "request bodies max",
    message:
      "Request bodies must be at most 64 MiB. Please reduce the length of the messages or attachments.",
    status: 413,
    rawBody: JSON.stringify({ error: { code: "context_length_exceeded" } }),
  },
  { name: "request maximum size", message: "Request exceeds the maximum size", status: 400 },
  {
    name: "Groq ITPM 413",
    message:
      "Request too large for model `qwen/qwen3.8-27b` on input tokens per minute (ITPM): Limit 7000, Requested 7362, please reduce your message size and try again.",
    status: 413,
  },
  {
    name: "Copilot timeout hint",
    message: "Timed out reading request body. Try again, or use a smaller request size.",
    status: 408,
  },
  {
    name: "Copilot timeout code",
    message: "Request Timeout",
    status: 408,
    rawBody: JSON.stringify({
      error: { code: "user_request_timeout", message: "Request Timeout" },
    }),
  },
  {
    name: "Copilot timeout hint no code",
    message: "Timed out reading request body. Try again, or use a smaller request size.",
    status: 408,
  },
  { name: "plain 408", message: "Request Timeout", status: 408 },
  {
    name: "rate limit throttle",
    message: "Throttling error: Too many tokens, please wait before trying again.",
  },
  { name: "rate limit exceeded", message: "Rate limit exceeded, please retry after 30 seconds." },
  { name: "too many requests", message: "Too many requests. Please slow down." },
  { name: "request rate increased", message: "Request rate increased too quickly" },
  { name: "rate limit retry", message: "Rate limit exceeded, please try again later" },
  { name: "too many requests slow", message: "Too many requests, please slow down" },
  {
    name: "json too many requests",
    message: '{"type":"error","error":{"type":"too_many_requests"}}',
  },
  {
    name: "json rate limit code",
    message: '{"type":"error","error":{"code":"rate_limit_exceeded"}}',
  },
  {
    name: "json nested rate limit",
    message: '{"code":"bad_request","error":{"code":"rate_limit_exceeded"}}',
  },
  {
    name: "json unknown rate limit",
    message: '{"type":"error","error":{"code":"unknown","type":"too_many_requests"}}',
  },
  { name: "json resource exhausted", message: '{"code":"resource_exhausted"}' },
  { name: "json service unavailable", message: '{"code":"service_unavailable"}' },
  { name: "json slow down", message: '{"code":"slow_down"}' },
  {
    name: "server capacity",
    message:
      "The model is currently at capacity due to high demand. Please try again in a few minutes, or use a higher service tier for priority processing.",
  },
  { name: "try again", message: "Try again" },
  { name: "retry shortly", message: "Please retry your request shortly." },
  { name: "retry request", message: "You can retry the request." },
  { name: "try request again", message: "Try your request again." },
  { name: "temporary capacity", message: "The service is temporarily at capacity." },
  { name: "overloaded", message: "The model is overloaded." },
  { name: "service unavailable", message: "Service unavailable" },
  { name: "internal server error", message: "Internal server error" },
  { name: "server busy", message: "The server is busy." },
  { name: "provider returned error", message: "Provider returned error" },
  { name: "resource exhausted text", message: "ResourceExhausted" },
  { name: "upstream connection failed", message: "Upstream connection failed" },
  { name: "buffer limit retry", message: "Exceeded request buffer limit while retrying upstream" },
  {
    name: "provider request failed body",
    message: "Provider request failed",
    rawBody: "Please try again later.",
  },
  { name: "auth priority", message: "Invalid credentials, try again", status: 401 },
  { name: "quota priority", message: "Quota exceeded, try again", status: 429 },
  { name: "rate priority", message: "Rate limit exceeded, try again" },
  {
    name: "invalid request priority",
    message: "Upstream request failed: validation failed",
    status: 400,
  },
  { name: "try again status 200", message: "Try again", status: 200 },
  {
    name: "azure filter",
    message: "The response was filtered",
    status: 400,
    rawBody: JSON.stringify({ error: { code: "content_filter" } }),
  },
  {
    name: "openai policy",
    message: "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
    status: 400,
    rawBody: JSON.stringify({ error: { code: "invalid_prompt" } }),
  },
  { name: "anthropic policy", message: "Output blocked by content filtering policy", status: 400 },
  {
    name: "openrouter policy",
    message: "Your input was flagged",
    status: 403,
    rawBody: JSON.stringify({ error: { code: "content_policy_violation" } }),
  },
  {
    name: "openrouter responses policy",
    message: "Your input was flagged",
    rawBody: JSON.stringify({ response: { error: { code: "image_content_policy_violation" } } }),
  },
  {
    name: "openrouter refusal",
    message: "Claude refused to respond",
    rawBody: JSON.stringify({ error: { error_type: "refusal" } }),
  },
  {
    name: "cyber policy",
    message: "This content was flagged for possible cybersecurity risk.",
    status: 400,
    rawBody: JSON.stringify({ error: { code: "cyber_policy" } }),
  },
  {
    name: "alibaba inspection",
    message: "Input data may contain inappropriate content.",
    status: 400,
    rawBody: JSON.stringify({ code: "DataInspectionFailed" }),
  },
  {
    name: "xai moderation",
    message: "Generated video rejected by content moderation.",
    status: 400,
    rawBody: JSON.stringify({ code: "imagine:content-moderated" }),
  },
  {
    name: "minimax moderation",
    message: "video description contains sensitive content (1026)",
    status: 422,
  },
  {
    name: "newapi word filter",
    message: "Internal server error. Please try again later.",
    status: 500,
    rawBody: JSON.stringify({ error: { code: "sensitive_words_detected" } }),
  },
  {
    name: "openai moderation",
    message: "Your request was rejected by the safety system.",
    status: 400,
    rawBody: JSON.stringify({ error: { code: "moderation_blocked" } }),
  },
  {
    name: "zen policy label",
    message: "Upstream request failed: [content_filter] The response was filtered",
    status: 400,
  },
  {
    name: "gemini terms",
    message: "Request rejected in accordance with our terms of use and policies.",
    status: 403,
  },
  { name: "invalid prompt schema", message: "validation errors for ResponsesRequest", status: 200 },
  {
    name: "unknown content policy id",
    message: "Provider request failed with HTTP 400",
    status: 400,
    rawBody: JSON.stringify({ error: { message: "Unknown parameter: content_policy_id" } }),
  },
  { name: "transient 408", message: "HTTP 408", status: 408 },
  { name: "transient 409", message: "HTTP 409", status: 409 },
  { name: "remaining 400", message: "HTTP 400", status: 400 },
  { name: "remaining 404", message: "HTTP 404", status: 404 },
  { name: "remaining 418", message: "HTTP 418", status: 418 },
  { name: "remaining 422", message: "HTTP 422", status: 422 },
  { name: "remaining 451", message: "HTTP 451", status: 451 },
  { name: "payment required", message: "Payment Required", status: 402 },
  { name: "zen quota go", message: "Go usage limit exceeded", status: 429 },
  {
    name: "zen quota budget",
    message: "A budget policy for this model has been reached.",
    status: 429,
  },
  { name: "zen quota free", message: "Rate limit exceeded. Please try again later.", status: 429 },
  { name: "zen quota credit", message: "Credit limit exceeded.", status: 402 },
  { name: "zen quota funds", message: "Insufficient account funds", status: 402 },
  { name: "zen quota invoice", message: "Account invoice is overdue", status: 402 },
  { name: "zen quota account", message: "Account budget exceeded", status: 429 },
  {
    name: "zai balance",
    message: "Insufficient balance or no resource package. Please recharge.",
    status: 429,
  },
  {
    name: "zai usage limit",
    message: "Usage limit reached for 5 hours. Your limit will reset at 2026-10-01 00:00:00",
    status: 429,
  },
  {
    name: "zai package expired",
    message: "Your GLM Coding Plan package has expired and is temporarily unavailable.",
    status: 429,
  },
  {
    name: "zai weekly limit",
    message: "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-01 00:00:00",
    status: 429,
  },
  {
    name: "zai plan model",
    message: "Your current subscription plan does not yet include access to glm-5",
    status: 429,
  },
  {
    name: "zai enterprise expired",
    message: "Your enterprise package has expired. Please contact your enterprise administrator.",
    status: 429,
  },
  {
    name: "zai sensitive",
    message: "System detected potentially unsafe or sensitive content in input or generation.",
    status: 400,
  },
  { name: "zai throttle", message: "Rate limit reached for requests", status: 429 },
  {
    name: "zai overload",
    message: "The service may be temporarily overloaded, please try again later",
    status: 429,
  },
  {
    name: "bedrock tok throttle",
    message: "Too many tokens, please wait before trying again.",
    status: 429,
  },
  {
    name: "bedrock day throttle",
    message: "Too many tokens per day, please wait before trying again.",
    status: 429,
  },
  {
    name: "cerebras rate",
    message: "Tokens per minute limit exceeded - too many tokens processed.",
    status: 429,
  },
  {
    name: "token per minute",
    message: "Token limit reached: too many tokens per minute for this model.",
    status: 429,
  },
  {
    name: "request rate exhausted",
    message: "User 10s request rate limit exhausted (3 of 3).",
    status: 429,
  },
  {
    name: "throttling data",
    message: "Token limit exceeded",
    status: 429,
    data: { code: "ThrottlingException" },
  },
  {
    name: "throttling raw body",
    message: "Token limit exceeded",
    status: 429,
    rawBody: '{"__type":"com.amazonaws.bedrock#ThrottlingException"}',
  },
  {
    name: "throttling exception body",
    message: "Too many tokens, please try again later",
    rawBody: '{"exception":{"type":"throttlingException"}}',
  },
  {
    name: "substituted server openai",
    message: "Upstream request failed: Model is unavailable.",
    status: 400,
    rawBody: JSON.stringify({ error: { type: "server_error" } }),
  },
  {
    name: "substituted server anthropic",
    message: "Upstream request failed: Model is unavailable.",
    status: 400,
    rawBody: JSON.stringify({ error: { type: "api_error" } }),
  },
  { name: "nested quota", message: '{"code":"bad_request","error":{"code":"usage_not_included"}}' },
  { name: "nested server", message: '{"code":"bad_request","error":{"code":"server_error"}}' },
  {
    name: "nested invalid",
    message: '{"code":"bad_request","error":{"type":"invalid_request_error"}}',
  },
  { name: "unrecognized kv", message: '{"error":{"message":"no_kv_space"}}' },
  { name: "unrecognized numeric code", message: '{"type":"error","error":{"code":123}}' },
  { name: "unrecognized text", message: "network error" },
  {
    name: "raw overloaded",
    message: "Request failed",
    rawBody: '{"type":"error","error":{"type":"overloaded_error","message":"Try again"}}',
  },
  {
    name: "raw quota",
    message: "Request failed",
    rawBody: '{"error":{"code":"insufficient_quota","message":"Request failed"}}',
  },
  {
    name: "raw auth",
    message: "Request failed",
    rawBody:
      '{"type":"response.failed","response":{"error":{"code":"authentication_error","message":"Denied"}}}',
  },
  {
    name: "raw 429",
    message: "Request failed",
    rawBody: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Try again"}}',
  },
  {
    name: "raw throttling",
    message: "Request failed",
    rawBody: '{"exception":{"type":"throttlingException","details":{"message":"Try again"}}}',
  },
  {
    name: "data auth",
    message: "Request failed",
    status: 400,
    rawBody: '{"message":"Request failed"}',
    data: { error: { code: "authentication_error" } },
  },
  {
    name: "invalid api key google",
    message: "API key not valid. Please pass a valid API key.",
    status: 400,
  },
  {
    name: "invalid api key xai",
    message: "Incorrect API key provided.",
    status: 400,
    rawBody: '{"code":"invalid-argument","error":"Incorrect API key provided."}',
  },
  {
    name: "nested quota code",
    message: "Request failed",
    rawBody: '{"error":{"code":"insufficient_quota"}}',
  },
  {
    name: "nested model not found",
    message: "Unknown Model",
    rawBody: '{"type":"response.failed","response":{"error":{"code":"model_not_found"}}}',
  },
  {
    name: "nested permission",
    message: "Package expired",
    rawBody: '{"type":"response.failed","response":{"error":{"code":"permission_denied"}}}',
  },
  {
    name: "throttling http header",
    message: "Token limit exceeded",
    status: 429,
    http: {
      headers: { "x-amzn-errortype": "ThrottlingException:http://internal.amazon.com/coral/" },
    },
  },
  {
    name: "media too many images",
    message: "Invalid data for image - reason too many images in request (max 32)",
    status: 400,
  },
  { name: "media images count", message: "Too many images in request: 35 > 30", status: 400 },
  {
    name: "media request contains",
    message:
      "Upstream request failed: [invalid_request_error] request contains 52 images, exceeding the maximum of 50 allowed per request",
    status: 400,
  },
  {
    name: "media total images",
    message: "Total number of images exceeds the maximum allowed of 20.",
    status: 400,
  },
  {
    name: "media at most images",
    message: "At most 8 image(s) may be provided in one prompt.",
    status: 400,
  },
  {
    name: "media image count limit",
    message:
      "Upstream request failed: [invalid_parameter] Image count exceeds limit: 101 (max: 100)",
    status: 400,
  },
  {
    name: "media exceeded images",
    message: "Exceeded maximum number of images (50) allowed in the request.",
    status: 400,
  },
  {
    name: "media too many images max",
    message:
      "Upstream request failed: [invalid_request_error] .messages[24]: Too many images: max 600 images per request, got 601",
    status: 400,
  },
  {
    name: "media input image count",
    message:
      "The request failed because the number of the input image (54) exceeds the limit (50).",
    status: 400,
  },
  {
    name: "media turn adds images",
    message:
      "Upstream request failed: [bad_request] This turn adds 111 images; this model takes at most 4 new images per turn.",
    status: 400,
  },
  {
    name: "media too many pdfs",
    message: "Upstream request failed: [invalid_request_error] Too many PDFs in request: 6 > 3",
    status: 400,
  },
  {
    name: "media one video",
    message:
      "Upstream request failed: [too_many_videos] A request may include one video, earlier messages included.",
    status: 400,
  },
  {
    name: "media too much media",
    message: "Too much media: 0 document pages + 102 images > 100",
    status: 400,
  },
  {
    name: "media images documents",
    message: "too many images and documents: 104 + 1 > 100",
    status: 400,
  },
  { name: "media too much", message: "too much media", status: 400 },
  {
    name: "non-media pdf pages",
    message: "PDF has 501 pages, which exceeds the 100-page limit.",
    status: 400,
  },
  {
    name: "non-media image pixels",
    message: "Image total pixels exceeds maximum allowed size (5242880px), actual: 5529600px",
    status: 400,
  },
  {
    name: "non-media patches",
    message:
      "The image you provided requires 47628 patches after processing, exceeding the limit of 30000.",
    status: 400,
  },
  {
    name: "non-media image size",
    message: "messages.12.content.1.image.source.base64: image exceeds 10 MB maximum",
    status: 400,
  },
  {
    name: "non-media image 5mb",
    message: "Image exceeds the maximum image size of 5MB",
    status: 400,
  },
  {
    name: "non-media dimensions",
    message: "image exceeds the maximum allowed image dimensions of 8000x8000 pixels",
    status: 400,
  },
  {
    name: "non-media image tokens",
    message: "The number of image tokens (9000) exceeds the maximum allowed",
    status: 400,
  },
  { name: "non-media pdf pages max", message: "too many PDF pages: max 100", status: 400 },
  {
    name: "non-media generation limit",
    message: "You've reached your image generation limit.",
    status: 400,
  },
  {
    name: "non-media daily limit",
    message: "You have reached your daily limit of 10 images.",
    status: 400,
  },
  {
    name: "non-media output tokens",
    message: "Model supports at most 8192 output tokens",
    status: 400,
  },
];

function pinnedError(fixture) {
  return {
    type: "provider.invalid",
    message: fixture.message,
    ...(fixture.status === undefined ? {} : { status: fixture.status }),
    ...(fixture.rawBody === undefined ? {} : { response: { body: fixture.rawBody } }),
    ...(fixture.data === undefined ? {} : { data: fixture.data }),
    ...(fixture.http === undefined ? {} : { http: fixture.http }),
  };
}

// Usefulness: verifies every pinned context-overflow fixture maps to context-limit.
test("opencode matches every pinned context-overflow fixture", async () => {
  for (const fixture of PINNED_OVERFLOW) {
    const error = await rejectTurnWith({
      exitCode: 1,
      stdout: errorEvent(pinnedError(fixture)),
    });
    expect(error.errorKind, fixture.name).toBe("context-limit");
  }
});

// Usefulness: verifies every pinned non-overflow fixture stays outside context-limit.
test("opencode matches every pinned non-overflow fixture", async () => {
  for (const fixture of PINNED_NOT_OVERFLOW) {
    const error = await rejectTurnWith({
      exitCode: 1,
      stdout: errorEvent(pinnedError(fixture)),
    });
    expect(error.errorKind, fixture.name).toBeUndefined();
  }
});
