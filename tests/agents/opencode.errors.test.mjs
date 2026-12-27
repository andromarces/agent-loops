import { expect, test, vi } from "vite-plus/test";
import { openCodeRateLimitResetAt, runOpenCode } from "../../src/agents/opencode.mjs";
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
// (issue #1017). The stream carries the provider HTTP status. A 503 is marked as capacity too,
// whatever its message says (issue #2421). No live provider reply confirmed the mark.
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

// Usefulness: verifies a terminal provider.internal 503 is marked capacity whatever its message
// says, so a parent retries a temporary unavailability without reading the error text (issue
// #2421). The recorded message names authentication, and the status, not the text, decides.
test.each([
  ["the recorded authentication wording", "Account authentication is unavailable"],
  ["a generic service wording", "Service unavailable"],
])("opencode marks a provider.internal 503 as capacity for %s", async (_name, message) => {
  vi.mocked(exec).mockRejectedValueOnce(
    failedTurn(errorEvent({ ...CAPACITY_ERROR, message, status: 503 })),
  );

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBe("capacity");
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
  [
    "an auth failure with the recorded 503 message",
    errorEvent({
      type: "provider.auth",
      message: "Account authentication is unavailable",
      status: 401,
    }),
    {},
  ],
  [
    "a 503 on another error type",
    errorEvent({ type: "provider.auth", message: "Service unavailable", status: 503 }),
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
// structured code or type gets no `transient` (issue #1614).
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

// Usefulness: verifies requirement "a provider.quota event gets no `transient`" (issue #1614),
// because a retry does not fix an exhausted quota.
test("opencode does not mark a provider quota failure transient", async () => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(errorEvent(QUOTA_ERROR)));

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(caught.transient).toBeUndefined();
});

const quotaRejection = async (stdout, overrides) => {
  vi.mocked(exec).mockRejectedValueOnce(failedTurn(stdout, overrides));
  return runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);
};

const classesOf = ({ quotaExhausted, transient, refusal, refusedModel, errorKind }) => ({
  quotaExhausted,
  transient,
  refusal,
  refusedModel,
  errorKind,
});

// Usefulness: verifies issue #2543: the provider.quota type alone sets quotaExhausted and no other
// class, also when its message reads as a context limit or a reset.
test.each([
  ["the recorded quota event", QUOTA_ERROR, {}],
  // A 429 status alone rules out a context limit, so the context-limit cases carry no status.
  [
    "context-limit text",
    { ...QUOTA_ERROR, status: undefined, message: "prompt is too long: 9 tokens > 1 maximum" },
    {},
  ],
  ["reset text", { ...QUOTA_ERROR, message: "read ECONNRESET" }, {}],
])("opencode marks quota exhausted for %s", async (_name, error, overrides) => {
  const caught = await quotaRejection(errorEvent(error), overrides);

  expect(classesOf(caught)).toEqual({ quotaExhausted: true });
});

// Usefulness: verifies issue #2543: a quota event on a handled shutdown exit sets no class, also when
// its message reads as a context limit, because the turn ended on a signal.
test.each([
  ["exit 130", QUOTA_ERROR, 130],
  ["exit 143", QUOTA_ERROR, 143],
  [
    "exit 143 with context-limit text",
    { ...QUOTA_ERROR, status: undefined, message: "prompt is too long: 9 tokens > 1 maximum" },
    143,
  ],
])("opencode sets no class for a quota event on %s", async (_name, error, exitCode) => {
  const caught = await quotaRejection(errorEvent(error), { exitCode });

  expect(classesOf(caught)).toEqual({});
});

// Usefulness: verifies issue #2543: a quota event on an exit 0 stream carries no exit code and is
// still marked.
test("opencode marks quota exhausted for a quota event on an exit 0 stream", async () => {
  vi.mocked(exec).mockResolvedValueOnce({ stdout: errorEvent(QUOTA_ERROR), stderr: "" });

  const caught = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);

  expect(classesOf(caught)).toEqual({ quotaExhausted: true });
});

// Usefulness: verifies issue #2543: a rate limit, an overload, and a quota event that a later error
// replaces are not quota stops.
test.each([
  ["a plain rate limit", errorEvent(PLAIN_RATE_LIMIT_ERROR)],
  ["an overload", errorEvent(OVERLOAD_ERROR)],
  ["a later error", [errorEvent(QUOTA_ERROR), errorEvent(PLAIN_RATE_LIMIT_ERROR)].join("\n")],
])("opencode does not mark quota exhausted for %s", async (_name, stdout) => {
  const caught = await quotaRejection(stdout);

  expect(caught.quotaExhausted).toBeUndefined();
});

// Usefulness: verifies issue #2543: a timeout, cancel, or signal turn is never marked.
test.each([
  ["a timeout", { timedOut: true }],
  ["a cancel", { isCanceled: true }],
  ["a signal", { isTerminated: true }],
])("opencode does not mark a quota event on %s", async (_name, overrides) => {
  const caught = await quotaRejection(errorEvent(QUOTA_ERROR), overrides);

  expect(caught.quotaExhausted).toBeUndefined();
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

// Usefulness: verifies empty HTTP 400 and 413 replies are context overflow.
test("opencode marks empty 400 and 413 replies as context-limit", async () => {
  for (const [message, status] of [
    ["400 status code (no body)", 400],
    ["413 status code (no body)", 413],
  ]) {
    const error = await rejectTurnWith({
      exitCode: 1,
      stdout: errorEvent({ type: "provider.invalid", message, status }),
    });
    expect(error.errorKind).toBe("context-limit");
  }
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
  {
    name: "ContextOverflow 1",
    message: "Upstream request failed: [400003] Input tokens exceed the model context limit.",
    status: 400,
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: [400003] Input tokens exceed the model context limit."}}',
  },
  {
    name: "ContextOverflow 2",
    message: "Prompt 超长",
    status: 400,
    rawBody: '{"error":{"code":"1261","message":"Prompt 超长"}}',
  },
  {
    name: "ContextOverflow 3",
    message: "Prompt too long",
    status: 400,
    rawBody: '{"error":{"code":"1261","message":"Prompt too long"}}',
  },
  {
    name: "ContextOverflow 4",
    message: "[1261][Prompt too long][2026092913]",
    status: 400,
    rawBody:
      '{"type":"error","error":{"type":"invalid_request_error","code":"1261","message":"[1261][Prompt too long][2026092913]"}}',
  },
  {
    name: "ContextOverflow 5",
    message: "prompt is too long",
    status: 400,
    data: { code: "ValidationException" },
  },
  {
    name: "ContextOverflow 6",
    message:
      "AiError: Ai: The estimated number of input and maximum output tokens (900047) exceeded this model context window limit (32000). (17851589-f2e6-405d-b67c-5550e52ee1c1)",
    status: 413,
    rawBody:
      '{"errors":[{"message":"AiError: Ai: The estimated number of input and maximum output tokens (900047) exceeded this model context window limit (32000). (17851589-f2e6-405d-b67c-5550e52ee1c1)","code":5021}],"success":false,"result":{},"messages":[]}',
  },
  {
    name: "ContextOverflow 7",
    message:
      "The model returned the following errors: Input Tokens Exceeded: Number of input tokens exceeds maximum length. Please update the input to try again.",
    rawBody:
      '{"headers":{":exception-type":{"type":"string","value":"validationException"},":content-type":{"type":"string","value":"application/json"},":message-type":{"type":"string","value":"exception"}},"body":"{\\"message\\":\\"The model returned the following errors: Input Tokens Exceeded: Number of input tokens exceeds maximum length. Please update the input to try again.\\"}"}',
  },
  {
    name: "ContextOverflow 8",
    message:
      "too many tokens: size limit exceeded by 168512 tokens. Try using shorter or fewer inputs. The limit for this model is 132000 tokens.",
    status: 400,
    rawBody:
      '{"error_type":"TOO_MANY_TOKENS","message":"too many tokens: size limit exceeded by 168512 tokens. Try using shorter or fewer inputs. The limit for this model is 132000 tokens."}',
  },
  {
    name: "ContextOverflow 9",
    message: "Request failed",
    rawBody: '{"error":{"message":"This model\'s maximum context length is 40960 tokens"}}',
  },
];

const PINNED_NOT_OVERFLOW = [
  {
    name: "PayloadTooLarge 1",
    message: '{"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
    status: 400,
  },
  { name: "PayloadTooLarge 2", message: "request too large", status: 413 },
  { name: "PayloadTooLarge 3", message: "upstream request entity too large", status: 502 },
  {
    name: "PayloadTooLarge 4",
    message: "Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes",
    status: 400,
  },
  {
    name: "PayloadTooLarge 5",
    message: "The message size (30037042 bytes) exceeds 30.000MB limit.",
    status: 400,
  },
  {
    name: "PayloadTooLarge 6",
    message: "request body too large, must be less than 20MB",
    status: 400,
  },
  { name: "PayloadTooLarge 7", message: "Request size exceeds the limit of 20MB", status: 400 },
  {
    name: "PayloadTooLarge 8",
    message:
      "Request bodies must be at most 64 MiB. Please reduce the length of the messages or attachments.",
    status: 413,
    rawBody:
      '{"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"Request bodies must be at most 64 MiB. Please reduce the length of the messages or attachments."}}',
  },
  { name: "PayloadTooLarge 9", message: "Request exceeds the maximum size", status: 400 },
  {
    name: "PayloadTooLarge 10",
    message:
      "Request too large for model `qwen/qwen3.8-27b` on input tokens per minute (ITPM): Limit 7000, Requested 7362, please reduce your message size and try again.",
    status: 413,
  },
  {
    name: "PayloadTooLarge 11",
    message: "Timed out reading request body. Try again, or use a smaller request size.",
    status: 408,
    rawBody:
      '{"error":{"message":"Timed out reading request body. Try again, or use a smaller request size.","code":"user_request_timeout"}}',
  },
  {
    name: "PayloadTooLarge 12",
    message: "Request Timeout",
    status: 408,
    rawBody: '{"error":{"message":"Request Timeout","code":"user_request_timeout"}}',
  },
  {
    name: "PayloadTooLarge 13",
    message: "Timed out reading request body. Try again, or use a smaller request size.",
    status: 408,
  },
  { name: "Provider 14", message: "Request Timeout", status: 408 },
  {
    name: "MediaLimit 15",
    message: "Invalid data for image - reason too many images in request (max 32)",
    status: 400,
  },
  { name: "MediaLimit 16", message: "Too many images in request: 35 > 30", status: 400 },
  {
    name: "MediaLimit 17",
    message:
      "Upstream request failed: [invalid_request_error] request contains 52 images, exceeding the maximum of 50 allowed per request",
    status: 400,
  },
  {
    name: "MediaLimit 18",
    message: "Total number of images exceeds the maximum allowed of 20.",
    status: 400,
  },
  {
    name: "MediaLimit 19",
    message: "At most 8 image(s) may be provided in one prompt.",
    status: 400,
  },
  {
    name: "MediaLimit 20",
    message:
      "Upstream request failed: [invalid_parameter] Image count exceeds limit: 101 (max: 100)",
    status: 400,
  },
  {
    name: "MediaLimit 21",
    message: "Exceeded maximum number of images (50) allowed in the request.",
    status: 400,
  },
  {
    name: "MediaLimit 22",
    message:
      "Upstream request failed: [invalid_request_error] .messages[24]: Too many images: max 600 images per request, got 601",
    status: 400,
  },
  {
    name: "MediaLimit 23",
    message:
      "The request failed because the number of the input image (54) exceeds the limit (50).",
    status: 400,
  },
  {
    name: "MediaLimit 24",
    message:
      "Upstream request failed: [bad_request] This turn adds 111 images; this model takes at most 4 new images per turn.",
    status: 400,
  },
  {
    name: "MediaLimit 25",
    message: "Upstream request failed: [invalid_request_error] Too many PDFs in request: 6 > 3",
    status: 400,
  },
  {
    name: "MediaLimit 26",
    message:
      "Upstream request failed: [too_many_videos] A request may include one video, earlier messages included.",
    status: 400,
  },
  {
    name: "MediaLimit 27",
    message: "Too much media: 0 document pages + 102 images > 100",
    status: 400,
  },
  { name: "MediaLimit 28", message: "too many images and documents: 104 + 1 > 100", status: 400 },
  { name: "MediaLimit 29", message: "too much media", status: 400 },
  {
    name: "MediaLimit 30",
    message: "PDF has 501 pages, which exceeds the 100-page limit.",
    status: 400,
  },
  {
    name: "MediaLimit 31",
    message: "Image total pixels exceeds maximum allowed size (5242880px), actual: 5529600px",
    status: 400,
  },
  {
    name: "MediaLimit 32",
    message:
      "The image you provided requires 47628 patches after processing, exceeding the limit of 30000.",
    status: 400,
  },
  {
    name: "MediaLimit 33",
    message: "messages.12.content.1.image.source.base64: image exceeds 10 MB maximum",
    status: 400,
  },
  { name: "MediaLimit 34", message: "Image exceeds the maximum image size of 5MB", status: 400 },
  {
    name: "MediaLimit 35",
    message: "image exceeds the maximum allowed image dimensions of 8000x8000 pixels",
    status: 400,
  },
  {
    name: "MediaLimit 36",
    message: "The number of image tokens (9000) exceeds the maximum allowed",
    status: 400,
  },
  { name: "MediaLimit 37", message: "too many PDF pages: max 100", status: 400 },
  { name: "MediaLimit 38", message: "You've reached your image generation limit.", status: 400 },
  {
    name: "MediaLimit 39",
    message: "You have reached your daily limit of 10 images.",
    status: 400,
  },
  { name: "MediaLimit 40", message: "Model supports at most 8192 output tokens", status: 400 },
  { name: "RateLimit 41", message: "Request rate increased too quickly" },
  { name: "RateLimit 42", message: "Rate limit exceeded, please try again later" },
  { name: "RateLimit 43", message: "Too many requests, please slow down" },
  { name: "RateLimit 44", message: '{"type":"error","error":{"type":"too_many_requests"}}' },
  { name: "RateLimit 45", message: '{"type":"error","error":{"code":"rate_limit_exceeded"}}' },
  {
    name: "RateLimit 46",
    message: '{"code":"bad_request","error":{"code":"rate_limit_exceeded"}}',
  },
  {
    name: "RateLimit 47",
    message: '{"type":"error","error":{"code":"unknown","type":"too_many_requests"}}',
  },
  { name: "Provider 48", message: '{"code":"resource_exhausted"}' },
  { name: "Provider 49", message: '{"code":"service_unavailable"}' },
  { name: "Provider 50", message: '{"code":"slow_down"}' },
  {
    name: "Provider 51",
    message:
      "The model is currently at capacity due to high demand. Please try again in a few minutes, or use a higher service tier for priority processing.",
  },
  { name: "Provider 52", message: "Try again" },
  { name: "Provider 53", message: "Please retry your request shortly." },
  { name: "Provider 54", message: "You can retry the request." },
  { name: "Provider 55", message: "Try your request again." },
  { name: "Provider 56", message: "The service is temporarily at capacity." },
  { name: "Provider 57", message: "The model is overloaded." },
  { name: "Provider 58", message: "Service unavailable" },
  { name: "Provider 59", message: "Internal server error" },
  { name: "Provider 60", message: "The server is busy." },
  { name: "Provider 61", message: "Provider returned error" },
  { name: "Provider 62", message: "Provider returned an error" },
  { name: "Provider 63", message: "ResourceExhausted" },
  { name: "Provider 64", message: "Upstream connection failed" },
  { name: "Provider 65", message: "Exceeded request buffer limit while retrying upstream" },
  { name: "Provider 66", message: "Provider request failed", rawBody: "Please try again later." },
  { name: "Authentication 67", message: "Invalid credentials, try again", status: 401 },
  { name: "QuotaExceeded 68", message: "Quota exceeded, try again", status: 429 },
  { name: "RateLimit 69", message: "Rate limit exceeded, try again" },
  { name: "InvalidRequest 70", message: "Upstream request failed: validation failed", status: 400 },
  { name: "Provider 71", message: "Try again", status: 200 },
  {
    name: "ContentFilter 72",
    message: "The response was filtered",
    status: 400,
    rawBody:
      '{"error":{"message":"The response was filtered","type":null,"param":"prompt","code":"content_filter","status":400,"innererror":{"code":"ResponsibleAIPolicyViolation","content_filter_result":{}}}}',
  },
  {
    name: "ContentFilter 73",
    message: "The response was filtered",
    status: 400,
    rawBody:
      '{"error":{"message":"The response was filtered","code":null,"innererror":{"code":"ResponsibleAIPolicyViolation"}}}',
  },
  {
    name: "ContentFilter 74",
    message:
      "Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.",
    status: 400,
    rawBody:
      '{"error":{"message":"Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.","type":"invalid_request_error","param":null,"code":"invalid_prompt"}}',
  },
  {
    name: "ContentFilter 75",
    message: "Output blocked by content filtering policy",
    status: 400,
    rawBody:
      '{"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
  },
  {
    name: "ContentFilter 76",
    message: "Your input was flagged",
    status: 403,
    rawBody:
      '{"id":"gen-abc123","object":"chat.completion.chunk","error":{"code":403,"message":"Your input was flagged","metadata":{"error_type":"content_policy_violation","reasons":["violence"],"flagged_input":"..."}},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}',
  },
  {
    name: "ContentFilter 77",
    message: "Your input was flagged",
    rawBody:
      '{"type":"response.failed","response":{"id":"resp_abc123","status":"failed","error":{"code":"image_content_policy_violation","message":"Your input was flagged"},"error_type":"content_policy_violation"}}',
  },
  {
    name: "ContentFilter 78",
    message: "Claude refused to respond",
    rawBody:
      '{"type":"error","error":{"type":"invalid_request_error","message":"Claude refused to respond","error_type":"refusal"}}',
  },
  {
    name: "ContentFilter 79",
    message:
      "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
    status: 400,
    rawBody:
      '{"error":{"message":"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.","type":"invalid_request_error","param":null,"code":"cyber_policy"}}',
  },
  {
    name: "ContentFilter 80",
    message:
      "cyber_policy: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
    rawBody:
      '{"type":"error","sequence_number":1,"code":"cyber_policy","message":"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.","param":null}',
  },
  {
    name: "ContentFilter 81",
    message:
      "Green net check failed for text (input): Input data may contain inappropriate content.",
    status: 400,
    rawBody:
      '{"request_id":"1537ecc9-6873-93f7-9865-6fe4eb1d7851","code":"DataInspectionFailed","message":"Green net check failed for text (input): Input data may contain inappropriate content."}',
  },
  {
    name: "ContentFilter 82",
    message: "Generated video rejected by content moderation.",
    status: 400,
    rawBody:
      '{"code":"imagine:content-moderated","error":"Generated video rejected by content moderation.","usage":{"cost_in_usd_ticks":400000000}}',
  },
  {
    name: "ContentFilter 83",
    message: "video description contains sensitive content (1026)",
    status: 422,
    rawBody:
      '{"type":"error","error":{"type":"unprocessable_entity_error","message":"video description contains sensitive content (1026)","http_code":"422"}}',
  },
  {
    name: "ContentFilter 84",
    message:
      "Internal server error. Please try again later. (request id: 2026120116251656541766aDkhDqmh)",
    status: 500,
    rawBody:
      '{"error":{"message":"Internal server error. Please try again later. (request id: 2026120116251656541766aDkhDqmh)","type":"api_error","param":"","code":"sensitive_words_detected"},"id":33712,"org_id":"","role":1}',
  },
  {
    name: "ContentFilter 85",
    message:
      "Your request was rejected by the safety system. If you believe this is an error, contact us at help.openai.com and include the request ID req_123.",
    status: 400,
    rawBody:
      '{"error":{"message":"Your request was rejected by the safety system. If you believe this is an error, contact us at help.openai.com and include the request ID req_123.","type":"image_generation_user_error","param":null,"code":"moderation_blocked","moderation_details":{"moderation_stage":"input","categories":["other"]}}}',
  },
  {
    name: "ContentFilter 86",
    message:
      "Your request was rejected by the safety system. If you believe this is an error, contact us at help.openai.com and include the request ID req_123.",
    status: 400,
    rawBody:
      '{"error":{"message":"Your request was rejected by the safety system. If you believe this is an error, contact us at help.openai.com and include the request ID req_123.","type":"AI_APICallError","param":{"error":"Your request was rejected by the safety system. If you believe this is an error, contact us at help.openai.com and include the request ID req_123.","statusCode":400,"name":"AI_APICallError","message":"Your request was rejected by the safety system. If you believe this is an error, contact us at help.openai.com and include the request ID req_123.","isRetryable":false}}}',
  },
  {
    name: "ContentFilter 87",
    message: "Upstream request failed: [content_filter] The response was filtered",
    status: 400,
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: [content_filter] The response was filtered"}}',
  },
  {
    name: "ContentFilter 88",
    message: "Request rejected in accordance with our terms of use and policies.",
    status: 403,
    rawBody:
      '{"error":{"code":403,"message":"Request rejected in accordance with our terms of use and policies.","status":"PERMISSION_DENIED"}}',
  },
  {
    name: "ContentFilter 89",
    message:
      "Upstream request failed: [403] Request rejected in accordance with our terms of use and policies.",
    status: 403,
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: [403] Request rejected in accordance with our terms of use and policies."}}',
  },
  {
    name: "InvalidRequest 90",
    message:
      "SubmitRequestFailure: code=-32602, msg=219 validation errors for ResponsesRequest\ninput.list[union[EasyInputMessageParam,ResponseComputerToolCallParam]].2.ResponseComputerToolCallParam.pending_safety_checks\n  Field required [type=missing, input_value={'content': [...], 'role': 'assistant', 'type': 'message'}, input_type=dict]",
    status: 200,
    rawBody:
      '{"response":{"status":"failed","error":{"code":"invalid_prompt","message":"SubmitRequestFailure: code=-32602, msg=219 validation errors for ResponsesRequest\\ninput.list[union[EasyInputMessageParam,ResponseComputerToolCallParam]].2.ResponseComputerToolCallParam.pending_safety_checks\\n  Field required [type=missing, input_value={\'content\': [...], \'role\': \'assistant\', \'type\': \'message\'}, input_type=dict]"}}}',
  },
  {
    name: "InvalidRequest 91",
    message: "Provider request failed with HTTP 400",
    status: 400,
    rawBody: '{"error":{"message":"Unknown parameter: content_policy_id"}}',
  },
  { name: "Provider 92", message: "HTTP 408", status: 408 },
  { name: "Provider 93", message: "HTTP 409", status: 409 },
  { name: "InvalidRequest 94", message: "HTTP 400", status: 400 },
  { name: "InvalidRequest 95", message: "HTTP 404", status: 404 },
  { name: "InvalidRequest 96", message: "HTTP 418", status: 418 },
  { name: "InvalidRequest 97", message: "HTTP 422", status: 422 },
  { name: "InvalidRequest 98", message: "HTTP 451", status: 451 },
  { name: "QuotaExceeded 99", message: "Payment Required", status: 402 },
  {
    name: "QuotaExceeded 100",
    message: "Go usage limit exceeded",
    status: 429,
    rawBody:
      '{"type":"error","error":{"type":"GoUsageLimitError","message":"Go usage limit exceeded"}}',
  },
  {
    name: "QuotaExceeded 101",
    message: "A budget policy for this model has been reached.",
    status: 429,
    rawBody:
      '{"type":"error","error":{"type":"BudgetLimitError","message":"A budget policy for this model has been reached."}}',
  },
  {
    name: "QuotaExceeded 102",
    message: "A budget policy for this model has been reached.",
    status: 429,
    rawBody:
      '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"A budget policy for this model has been reached.","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"BudgetLimitError","domain":"opencode.ai","metadata":{"coverage":"models","resetsAt":"2026-11-01T00:00:00.000Z"}}]}}',
  },
  {
    name: "QuotaExceeded 103",
    message: "Rate limit exceeded. Please try again later.",
    status: 429,
    rawBody:
      '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}}',
  },
  {
    name: "QuotaExceeded 104",
    message: "Credit limit exceeded.",
    status: 402,
    rawBody:
      '{"type":"error","error":{"type":"CreditLimitExceeded","message":"Credit limit exceeded."}}',
  },
  {
    name: "QuotaExceeded 105",
    message: "Upstream request failed: Insufficient account funds",
    status: 402,
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: Insufficient account funds"}}',
  },
  {
    name: "QuotaExceeded 106",
    message: "Upstream request failed: Account invoice is overdue",
    status: 402,
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: Account invoice is overdue"}}',
  },
  {
    name: "QuotaExceeded 107",
    message: "Upstream request failed: Account budget exceeded",
    status: 429,
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: Account budget exceeded"}}',
  },
  {
    name: "QuotaExceeded 108",
    message: "Insufficient balance or no resource package. Please recharge.",
    status: 429,
    rawBody:
      '{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}',
  },
  {
    name: "QuotaExceeded 109",
    message: "Usage limit reached for 5 hours. Your limit will reset at 2026-10-01 00:00:00",
    status: 429,
    rawBody:
      '{"error":{"code":"1308","message":"Usage limit reached for 5 hours. Your limit will reset at 2026-10-01 00:00:00"}}',
  },
  {
    name: "QuotaExceeded 110",
    message:
      "Your GLM Coding Plan package has expired and is temporarily unavailable. You can resume using it after renewing the subscription on the official website.",
    status: 429,
    rawBody:
      '{"error":{"code":"1309","message":"Your GLM Coding Plan package has expired and is temporarily unavailable. You can resume using it after renewing the subscription on the official website."}}',
  },
  {
    name: "QuotaExceeded 111",
    message: "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-01 00:00:00",
    status: 429,
    rawBody:
      '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-01 00:00:00"}}',
  },
  {
    name: "QuotaExceeded 112",
    message: "Your current subscription plan does not yet include access to glm-5",
    status: 429,
    rawBody:
      '{"error":{"code":"1311","message":"Your current subscription plan does not yet include access to glm-5"}}',
  },
  {
    name: "QuotaExceeded 113",
    message: "Your enterprise package has expired. Please contact your enterprise administrator.",
    status: 429,
    rawBody:
      '{"error":{"code":"1314","message":"Your enterprise package has expired. Please contact your enterprise administrator."}}',
  },
  {
    name: "QuotaExceeded 114",
    message:
      "[1309][Your GLM Coding Plan package has expired and is temporarily unavailable. You can resume using it after renewing the subscription on the official website.][20260929132151e73af01340d54b58]",
    status: 429,
    rawBody:
      '{"type":"error","error":{"type":"rate_limit_error","code":"1309","message":"[1309][Your GLM Coding Plan package has expired and is temporarily unavailable. You can resume using it after renewing the subscription on the official website.][20260929132151e73af01340d54b58]"}}',
  },
  {
    name: "ContentFilter 115",
    message:
      "System detected potentially unsafe or sensitive content in input or generation. Please avoid using prompts that may generate sensitive content. Thank you for your cooperation.",
    status: 400,
    rawBody:
      '{"error":{"code":"1301","message":"System detected potentially unsafe or sensitive content in input or generation. Please avoid using prompts that may generate sensitive content. Thank you for your cooperation."}}',
  },
  {
    name: "RateLimit 116",
    message: "Rate limit reached for requests",
    status: 429,
    rawBody: '{"error":{"code":"1302","message":"Rate limit reached for requests"}}',
  },
  {
    name: "RateLimit 117",
    message: "The service may be temporarily overloaded, please try again later",
    status: 429,
    rawBody:
      '{"error":{"code":"1305","message":"The service may be temporarily overloaded, please try again later"}}',
  },
  {
    name: "RateLimit 118",
    message: "Too many tokens, please wait before trying again.",
    status: 429,
    rawBody: '{"message":"Too many tokens, please wait before trying again."}',
  },
  {
    name: "RateLimit 119",
    message: "Too many tokens per day, please wait before trying again.",
    status: 429,
    rawBody: '{"message":"Too many tokens per day, please wait before trying again."}',
  },
  {
    name: "RateLimit 120",
    message: "Tokens per minute limit exceeded - too many tokens processed.",
    status: 429,
    rawBody:
      '{"message":"Tokens per minute limit exceeded - too many tokens processed.","type":"too_many_tokens_error","param":"quota","code":"token_quota_exceeded"}',
  },
  {
    name: "RateLimit 121",
    message: "Token limit reached: too many tokens per minute for this model.",
    status: 429,
    rawBody: '{"message":"Token limit reached: too many tokens per minute for this model."}',
  },
  {
    name: "RateLimit 122",
    message: "User 10s request rate limit exhausted (3 of 3).",
    status: 429,
    rawBody:
      '{"error":{"message":"User 10s request rate limit exhausted (3 of 3).","type":"rate_limit_exceeded","code":null}}',
  },
  {
    name: "RateLimit 123",
    message: "Token limit exceeded",
    status: 429,
    data: { code: "ThrottlingException" },
  },
  {
    name: "RateLimit 124",
    message: "Too many tokens, please try again later",
    status: 429,
    data: { code: "ThrottlingException" },
  },
  {
    name: "RateLimit 125",
    message: "Token limit exceeded",
    status: 429,
    rawBody: '{"__type":"com.amazonaws.bedrock#ThrottlingException"}',
  },
  {
    name: "RateLimit 126",
    message: "Too many tokens, please try again later",
    status: 429,
    rawBody: '{"__type":"com.amazonaws.bedrock#ThrottlingException"}',
  },
  {
    name: "RateLimit 127",
    message: "Token limit exceeded",
    rawBody: '{"exception":{"type":"throttlingException"}}',
  },
  {
    name: "RateLimit 128",
    message: "Too many tokens, please try again later",
    rawBody: '{"exception":{"type":"throttlingException"}}',
  },
  {
    name: "RateLimit 129",
    message: "Token limit exceeded",
    status: 429,
    http: {
      url: "https://bedrock.test/model/example/converse-stream",
      status: 429,
      headers: { "x-amzn-errortype": "ThrottlingException:http://internal.amazon.com/coral/" },
    },
  },
  {
    name: "RateLimit 130",
    message: "Too many tokens, please try again later",
    status: 429,
    http: {
      url: "https://bedrock.test/model/example/converse-stream",
      status: 429,
      headers: { "x-amzn-errortype": "ThrottlingException:http://internal.amazon.com/coral/" },
    },
  },
  {
    name: "InvalidRequest 131",
    message: "Upstream request failed: Model is unavailable.",
    status: 400,
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: Model is unavailable."}}',
  },
  {
    name: "InvalidRequest 132",
    message: "Upstream request failed: Model is unavailable.",
    status: 400,
    rawBody:
      '{"type":"error","error":{"type":"api_error","message":"Upstream request failed: Model is unavailable."}}',
  },
  {
    name: "Provider 133",
    message: "Upstream request failed: Model is unavailable.",
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: Model is unavailable."}}',
  },
  {
    name: "Provider 134",
    message: "Upstream request failed: Model is unavailable.",
    status: 200,
    rawBody:
      '{"error":{"type":"server_error","message":"Upstream request failed: Model is unavailable."}}',
  },
  {
    name: "QuotaExceeded 135",
    message: '{"code":"bad_request","error":{"code":"usage_not_included"}}',
  },
  { name: "Provider 136", message: '{"code":"bad_request","error":{"code":"server_error"}}' },
  {
    name: "InvalidRequest 137",
    message: '{"code":"bad_request","error":{"type":"invalid_request_error"}}',
  },
  { name: "Provider 138", message: '{"error":{"message":"no_kv_space"}}' },
  { name: "Provider 139", message: '{"type":"error","error":{"code":123}}' },
  { name: "Provider 140", message: "not-json" },
  { name: "Provider 141", message: "network error" },
  {
    name: "Provider 142",
    message: "Request failed",
    rawBody: '{"type":"error","error":{"type":"overloaded_error","message":"Try again"}}',
  },
  {
    name: "QuotaExceeded 143",
    message: "Request failed",
    rawBody: '{"error":{"code":"insufficient_quota","message":"Request failed"}}',
  },
  {
    name: "Authentication 144",
    message: "Request failed",
    rawBody:
      '{"type":"response.failed","response":{"error":{"code":"authentication_error","message":"Denied"}}}',
  },
  {
    name: "Provider 145",
    message: "Request failed",
    rawBody: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Try again"}}',
  },
  {
    name: "RateLimit 146",
    message: "Request failed",
    rawBody: '{"exception":{"type":"throttlingException","details":{"message":"Try again"}}}',
  },
  {
    name: "Authentication 147",
    message: "Request failed",
    status: 400,
    rawBody: '{"message":"Request failed"}',
    data: { error: { code: "authentication_error" } },
  },
  {
    name: "Authentication 148",
    message: "Request failed",
    status: 400,
    rawBody: '{"message":"Request failed"}',
    data: '{"error":{"code":"authentication_error"}}',
  },
  {
    name: "InvalidRequest 149",
    message:
      "too many tokens: max tokens must be less than or equal to 4096, the maximum output length for this model - received 1000000.",
    status: 400,
    rawBody:
      '{"error_type":"TOO_MANY_TOKENS","message":"too many tokens: max tokens must be less than or equal to 4096, the maximum output length for this model - received 1000000."}',
  },
  {
    name: "Authentication 150",
    message: "API key not valid. Please pass a valid API key.",
    status: 400,
    rawBody:
      '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"API_KEY_INVALID","domain":"googleapis.com"},{"@type":"type.googleapis.com/google.rpc.LocalizedMessage","locale":"en-US","message":"API key not valid. Please pass a valid API key."}]}}',
  },
  {
    name: "Authentication 151",
    message: "Incorrect API key provided. You can obtain an API key from https://console.x.ai.",
    status: 400,
    rawBody: '{"code":"invalid-argument","error":"Incorrect API key provided."}',
  },
  {
    name: "QuotaExceeded 152",
    message: "Request failed",
    rawBody: '{"error":{"code":"insufficient_quota"}}',
  },
  {
    name: "InvalidRequest 153",
    message: "Unknown Model, please check the model code.",
    rawBody: '{"type":"response.failed","response":{"error":{"code":"model_not_found"}}}',
  },
  {
    name: "Authentication 154",
    message: "Your GLM Coding Plan package has expired and is temporarily unavailable.",
    rawBody: '{"type":"response.failed","response":{"error":{"code":"permission_denied"}}}',
  },
  {
    name: "QuotaExceeded 155",
    message:
      "Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model",
    status: 429,
    rawBody:
      '[{"error":{"code":429,"message":"Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model","status":"RESOURCE_EXHAUSTED"}}]',
  },
  {
    name: "Authentication 156",
    message: "API key not valid.",
    status: 400,
    rawBody:
      '[{"error":{"code":400,"message":"API key not valid.","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"API_KEY_INVALID"}]}}]',
  },
  { name: "Provider 157", message: "failed", rawBody: "[]" },
  { name: "Provider 158", message: "failed", rawBody: '[{"message":"outer"}]' },
  { name: "Provider 159", message: "failed", rawBody: '[{"error":"plain"}]' },
  {
    name: "Provider 160",
    message: "failed",
    rawBody: '[{"error":{"message":"a"}},{"error":{"message":"b"}}]',
  },
  {
    name: "InvalidRequest 161",
    message: "model not found",
    status: 404,
    rawBody:
      '{"error":{"message":"model not found","type":"invalid_request_error","code":"model_not_found"}}',
    http: { url: "https://api.test/v1", status: 404, headers: {} },
  },
  {
    name: "QuotaExceeded 162",
    message: "Free usage limit reached.",
    status: 429,
    rawBody:
      '{"type":"error","error":{"type":"FreeLimitGoActiveError","message":"Free usage limit reached."},"metadata":{"workspace":"wrk_go","reason":"go_active"}}',
  },
];

const PINNED_MESSAGE_OVERFLOW = [
  { name: "MessageOverflow 1", message: "tokens in request more than max tokens allowed" },
  {
    name: "MessageOverflow 2",
    message: "Requested token count exceeds the model's maximum context length of 131072 tokens.",
  },
  {
    name: "MessageOverflow 3",
    message: "Requested input length 600010 exceeds maximum input length 131071",
  },
  {
    name: "MessageOverflow 4",
    message: "Input length (265330) exceeds model's maximum context length (262144).",
  },
  {
    name: "MessageOverflow 5",
    message: "Input length 131393 exceeds the maximum allowed input length of 131040 tokens.",
  },
  {
    name: "MessageOverflow 6",
    message: "The input (516368 tokens) is longer than the model's context length (262144 tokens).",
  },
  {
    name: "MessageOverflow 7",
    message:
      "The input is longer than the model's context length trace_id: 39d8c3a5c6c91dbc8dd9055f0b37e084",
  },
  {
    name: "MessageOverflow 8",
    message: "Prompt has 5,958,968 tokens, but the configured context size is 256,000 tokens",
  },
  { name: "MessageOverflow 9", message: "Range of input length should be [1, 129024]" },
  { name: "MessageOverflow 10", message: "Too many tokens" },
  {
    name: "MessageOverflow 11",
    message:
      "Input validation error: `inputs` tokens + `max_new_tokens` must be <= 131073. Given: 600035 `inputs` tokens and 16 `max_new_tokens`",
  },
  { name: "MessageOverflow 12", message: "Token limit exceeded" },
  { name: "MessageOverflow 13", message: "Prompt exceeds max length" },
  { name: "MessageOverflow 14", message: "The input is too long for the selected model." },
  {
    name: "MessageOverflow 15",
    message: "This text request is too large for the model's configured input limit.",
  },
  { name: "MessageOverflow 16", message: "[400003] Input tokens exceed the model context limit." },
  {
    name: "MessageOverflow 17",
    message: "The number of input tokens exceeds the model's context limit.",
  },
  {
    name: "MessageOverflow 18",
    message:
      "litellm.ContextWindowExceededError: litellm.BadRequestError: litellm._pre_call_checks: Context Window exceeded for given call. No models have context window large enough for this call.",
  },
  { name: "MessageOverflow 19", message: "413 status code (no body)" },
  { name: "MessageOverflow 20", message: "Too many tokens" },
];

const PINNED_MESSAGE_NOT_OVERFLOW = [
  {
    name: "MessageNotOverflow 1",
    message: "Throttling error: Too many tokens, please wait before trying again.",
  },
  { name: "MessageNotOverflow 2", message: "Rate limit exceeded, please retry after 30 seconds." },
  { name: "MessageNotOverflow 3", message: "Too many requests. Please slow down." },
  { name: "MessageNotOverflow 4", message: "Too many tokens, please wait before trying again." },
  {
    name: "MessageNotOverflow 5",
    message: "Too many tokens per day, please wait before trying again.",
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
  for (const fixture of [...PINNED_OVERFLOW, ...PINNED_MESSAGE_OVERFLOW]) {
    const error = await rejectTurnWith({
      exitCode: 1,
      stdout: errorEvent(pinnedError(fixture)),
    });
    expect(error.errorKind, fixture.name).toBe("context-limit");
  }
});

// Usefulness: verifies every pinned non-overflow fixture stays outside context-limit.
test("opencode matches every pinned non-overflow fixture", async () => {
  for (const fixture of [...PINNED_NOT_OVERFLOW, ...PINNED_MESSAGE_NOT_OVERFLOW]) {
    const error = await rejectTurnWith({
      exitCode: 1,
      stdout: errorEvent(pinnedError(fixture)),
    });
    expect(error.errorKind, fixture.name).toBeUndefined();
  }
});

// Usefulness: verifies a terminal provider.no-route error is marked transient as no-route and
// names no refused model, so a parent retries it and does not report a retired model.
test("opencode marks a provider.no-route failure transient and names no refused model", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.no-route",
      message: "Model unavailable: opencode-go/no-such-model-xyz",
    }),
  });

  expect(error.transient).toBe("no-route");
  expect(error.refusedModel).toBeUndefined();
});

// Usefulness: verifies the retirement message names its refused model, with the ModelDeprecated
// name in the message prefix or in a structured code or type field.
test("opencode names the refused model on a ModelDeprecated failure", async () => {
  const fromMessage = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.unknown",
      message:
        "ModelDeprecated: Model opencode-go/gpt-old has been deprecated. Use opencode-go/gpt-new instead.",
    }),
  });
  expect(fromMessage.refusedModel).toBe("opencode-go/gpt-old");

  const fromCode = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "provider.unknown",
      code: "ModelDeprecated",
      message: "Model opencode-go/gpt-old has been deprecated. Use opencode-go/gpt-new instead.",
    }),
  });
  expect(fromCode.refusedModel).toBe("opencode-go/gpt-old");

  const fromType = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent({
      type: "ModelDeprecated",
      message: "Model opencode-go/gpt-old has been deprecated. Use opencode-go/gpt-new instead.",
    }),
  });
  expect(fromType.refusedModel).toBe("opencode-go/gpt-old");
});

// Usefulness: verifies only the last error event decides the refused model, so an earlier
// refusal that a later failure replaced sets no model.
test("opencode reads the refused model from the last error event only", async () => {
  const retirement = errorEvent({
    type: "provider.unknown",
    message:
      "ModelDeprecated: Model opencode-go/old has been deprecated. Use opencode-go/new instead.",
  });
  const replaced = await rejectTurnWith({
    exitCode: 1,
    stdout: [
      retirement,
      errorEvent({ type: "provider.internal", message: "Internal server error", status: 500 }),
    ].join("\n"),
  });
  expect(replaced.refusedModel).toBeUndefined();

  const terminal = await rejectTurnWith({
    exitCode: 1,
    stdout: [
      errorEvent({ type: "provider.internal", message: "Internal server error", status: 500 }),
      retirement,
    ].join("\n"),
  });
  expect(terminal.refusedModel).toBe("opencode-go/old");
});

// Usefulness: verifies only the last error event decides the no-route mark, so an earlier
// no-route that a later failure replaced is not retried as a provider failure.
test("opencode reads the no-route mark from the last error event only", async () => {
  const noRoute = errorEvent({
    type: "provider.no-route",
    message: "Model unavailable: opencode-go/old",
  });
  const replaced = await rejectTurnWith({
    exitCode: 1,
    stdout: [
      noRoute,
      errorEvent({ type: "provider.internal", message: "Internal server error", status: 500 }),
    ].join("\n"),
  });
  expect(replaced.transient).toBeUndefined();

  const terminal = await rejectTurnWith({
    exitCode: 1,
    stdout: [
      errorEvent({ type: "provider.internal", message: "Internal server error", status: 500 }),
      noRoute,
    ].join("\n"),
  });
  expect(terminal.transient).toBe("no-route");
});

// Usefulness: verifies a capacity failure, a dropped connection, a quota, a context limit, and a
// stopped turn never set refusedModel, so only a real model refusal changes the worker model.
test("opencode sets no refused model for a capacity, connection, quota, context, or stopped turn", async () => {
  const cases = [
    ["capacity", errorEvent(CAPACITY_ERROR), {}],
    ["connection", errorEvent(CONNECTION_RESET_ERROR), { exitCode: 1 }],
    ["quota", errorEvent(QUOTA_ERROR), {}],
    ["context", errorEvent({ type: "provider.invalid", message: "Prompt is too long" }), {}],
    [
      "timeout",
      errorEvent({
        type: "provider.no-route",
        message: "Model unavailable: opencode-go/old",
      }),
      { timedOut: true },
    ],
    [
      "cancel",
      errorEvent({
        type: "provider.no-route",
        message: "Model unavailable: opencode-go/old",
      }),
      { isCanceled: true },
    ],
    [
      "signal",
      errorEvent({
        type: "provider.no-route",
        message: "Model unavailable: opencode-go/old",
      }),
      { isTerminated: true },
    ],
  ];
  for (const [name, stdout, overrides] of cases) {
    const error = await rejectTurnWith({ exitCode: 1, stdout, ...overrides });
    expect(error.refusedModel, name).toBeUndefined();
  }
});

// Usefulness: verifies the no-route type alone decides the mark, whatever the message says, and
// only a plain exit code 1 turn without timeout, cancel, or signal is marked.
test("opencode marks no-route by type only on a plain exit code 1 turn", async () => {
  const noRoute = () =>
    errorEvent({ type: "provider.no-route", message: "Model unavailable: old" });
  const byType = await rejectTurnWith({ exitCode: 1, stdout: noRoute() });
  expect(byType.transient).toBe("no-route");
  expect(byType.refusedModel).toBeUndefined();

  for (const [name, fields] of [
    ["timeout", { timedOut: true }],
    ["cancel", { isCanceled: true }],
    ["signal", { isTerminated: true }],
    ["exit 130", { exitCode: 130 }],
  ]) {
    const error = await rejectTurnWith({ exitCode: 1, stdout: noRoute(), ...fields });
    expect(error.transient, name).toBeUndefined();
    expect(error.refusedModel, name).toBeUndefined();
  }
});

// Usefulness: verifies an exit-0 turn with a terminal no-route error event sets neither mark, so
// a stream error on a successful exit is not retried or reported as a retirement.
test("opencode sets no no-route mark on an exit-0 error event", async () => {
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: errorEvent({ type: "provider.no-route", message: "Model unavailable: p/m" }),
    stderr: "",
  });
  const error = await runOpenCode(ocState(), "oc prompt", { cwd: "/dir" }).catch((e) => e);
  expect(error.transient).toBeUndefined();
  expect(error.refusedModel).toBeUndefined();
});

// The go-active reply was seen once. Only its type, status, error name, and retryAfterMs are
// recorded, so the tests place retryAfterMs at each container the adapter reads.
const goActiveError = (fields = {}) => ({
  type: "provider.go-active",
  status: 429,
  name: "FreeLimitGoActiveError",
  message: "The free usage limit is reached",
  ...fields,
});
const freeState = () => ({ ...ocState(), model: "opencode-go/free" });

// Usefulness: verifies a go-active reply with a short retryAfterMs is a capacity failure, so the
// parent waits and retries instead of switching the model.
test("opencode marks a go-active reply with a bounded retryAfterMs as capacity", async () => {
  for (const retryAfterMs of [0, 300000]) {
    const error = await rejectTurnWith(
      { exitCode: 1, stdout: errorEvent(goActiveError({ retryAfterMs })) },
      {},
      freeState(),
    );
    expect(error.transient, String(retryAfterMs)).toBe("capacity");
    expect(error.refusedModel, String(retryAfterMs)).toBeUndefined();
  }
});

// Usefulness: verifies a go-active reply with a longer, absent, or invalid retryAfterMs names the
// configured model as refused, so the loop can continue with the paid model.
test("opencode names the configured model for an unbounded go-active reply", async () => {
  for (const [name, retryAfterMs] of [
    ["over the bound", 300001],
    ["negative", -1],
    ["a string", "1000"],
    ["absent", undefined],
  ]) {
    const error = await rejectTurnWith(
      {
        exitCode: 1,
        stdout: errorEvent(goActiveError(retryAfterMs === undefined ? {} : { retryAfterMs })),
      },
      {},
      freeState(),
    );
    expect(error.transient, name).toBeUndefined();
    expect(error.refusedModel, name).toBe("opencode-go/free");
  }
});

// Usefulness: verifies retryAfterMs is read from the response body and the nested containers, so
// a structured field the adapter already reads is not missed.
test("opencode reads go-active retryAfterMs from the response body and nested fields", async () => {
  const inBody = await rejectTurnWith(
    {
      exitCode: 1,
      stdout: errorEvent(
        goActiveError({ response: { body: JSON.stringify({ error: { retryAfterMs: 1000 } }) } }),
      ),
    },
    {},
    freeState(),
  );
  expect(inBody.transient).toBe("capacity");

  const inDataError = await rejectTurnWith(
    {
      exitCode: 1,
      stdout: errorEvent(goActiveError({ data: { error: { retryAfterMs: 2000 } } })),
    },
    {},
    freeState(),
  );
  expect(inDataError.transient).toBe("capacity");
});

// Usefulness: verifies a go-active reply with no configured model sets no field, so it names no
// model that did not run.
test("opencode sets no field for an unbounded go-active reply with no configured model", async () => {
  const error = await rejectTurnWith({
    exitCode: 1,
    stdout: errorEvent(goActiveError({ retryAfterMs: 300001 })),
  });
  expect(error.transient).toBeUndefined();
  expect(error.refusedModel).toBeUndefined();
});

// Usefulness: verifies only a complete long 429 OpenCode retry event yields a reset time.
// Not redundant: the bounded wait, invalid waits, other event types, and text lines stay present.
test.each([
  [
    "bounded wait",
    JSON.stringify({
      type: "retry",
      error: { type: "provider.rate-limit", status: 429, retryAfterMs: 300000 },
    }),
  ],
  [
    "negative wait",
    JSON.stringify({
      type: "retry",
      error: { type: "provider.rate-limit", status: 429, retryAfterMs: -1 },
    }),
  ],
  [
    "string wait",
    JSON.stringify({
      type: "retry",
      error: { type: "provider.rate-limit", status: 429, retryAfterMs: "600000" },
    }),
  ],
  [
    "missing wait",
    JSON.stringify({ type: "retry", error: { type: "provider.rate-limit", status: 429 } }),
  ],
  [
    "other status",
    JSON.stringify({
      type: "retry",
      error: { type: "provider.rate-limit", status: 500, retryAfterMs: 600000 },
    }),
  ],
  [
    "other type",
    JSON.stringify({
      type: "retry",
      error: { type: "provider.internal", status: 429, retryAfterMs: 600000 },
    }),
  ],
  [
    "year above 9999",
    JSON.stringify({
      type: "retry",
      error: { type: "provider.rate-limit", status: 429, retryAfterMs: 4e14 },
    }),
  ],
  [
    "text event",
    JSON.stringify({
      type: "text",
      error: { type: "provider.rate-limit", status: 429, retryAfterMs: 600000 },
    }),
  ],
  [
    "truncated line",
    '{"type":"retry","error":{"type":"provider.rate-limit","status":429,"retryAfterMs":55525000',
  ],
  [
    "model text",
    JSON.stringify({
      type: "text",
      part: {
        text: '{"type":"retry","error":{"type":"provider.rate-limit","status":429,"retryAfterMs":55525000}}',
      },
    }),
  ],
])("opencode ignores a rate-limit line with %s", (_name, line) => {
  expect(openCodeRateLimitResetAt(line, 1000)).toBeNull();
});

// Usefulness: verifies a bounded retry event line keeps the present result of a completed stream.
// Not redundant: the real-child case covers only a wait above the bound.
test("opencode keeps the present result for a bounded retry event", async () => {
  const bounded = JSON.stringify({
    type: "retry",
    error: { type: "provider.rate-limit", status: 429, retryAfterMs: 120000 },
  });
  vi.mocked(exec).mockResolvedValueOnce({
    stdout: [bounded, textEvent("open ok")].join("\n"),
    stderr: "",
  });
  const state = { kind: "opencode", sessionId: null, model: null, effort: null };
  expect(await runOpenCode(state, "oc prompt", { cwd: "/dir" })).toBe("open ok");
});

// Usefulness: a wait outside the JavaScript date range is invalid, and later lines still scan.
// Not redundant: this guards both the RangeError and the chunk scan loop.
test("opencode ignores an out-of-range wait and scans later lines in the chunk", async () => {
  const huge = JSON.stringify({
    type: "retry",
    error: { type: "provider.rate-limit", status: 429, retryAfterMs: 1e300 },
  });
  const valid = JSON.stringify({
    type: "retry",
    error: { type: "provider.rate-limit", status: 429, retryAfterMs: 55525000 },
  });
  expect(openCodeRateLimitResetAt(huge, 1000)).toBeNull();
  vi.mocked(exec).mockImplementationOnce(async (command, args, options) => {
    expect(options.onStdoutData(Buffer.from(`${huge}\n${valid}\n`))).toBe(true);
    throw new (await vi.importActual("../../src/lib/exec.mjs")).ExecError("stopped", {
      command: "opencode",
      streamEnded: true,
      isCanceled: false,
    });
  });
  const state = { kind: "opencode", sessionId: null, model: "p/m1", effort: null };
  const caught = await runOpenCode(state, "oc prompt", { cwd: "/dir" }).catch((err) => err);
  expect(caught.quotaExhausted).toBe(true);
  expect(typeof caught.quotaResetAt).toBe("string");
});
