import { homedir } from "node:os";
import { isJsonObject, parseJson, tryParseJson } from "../lib/json.mjs";
import { exec } from "../lib/exec.mjs";
import { logWarn } from "../lib/log.mjs";
import {
  asSessionId,
  byteLength,
  failureMessage as sharedFailureMessage,
  isNonEmptyString,
  keepFailedSessionId,
  markCapacityFailure,
  markQuotaExhausted,
  redactDetailText,
  reportText,
  setMainLoopUsage,
  stderrDetail,
  structuredDetail,
  turnExecOptions,
} from "./shared.mjs";

// agy 1.4.12 writes one machine line to stderr for a failed turn: `AGY_ERROR: {...}`. Its
// `short_error` field opens with the provider status and code, for example
// `UNAVAILABLE (code 529): ...`. A provider capacity reply carries code 529. A quota reply carries
// `status` `RESOURCE_EXHAUSTED` and `retryable` false.
const AGY_ERROR_PREFIX = "AGY_ERROR: ";
const CAPACITY_SHORT_ERROR = /^(?:[A-Z_]+ )?\(code 529\): /;

/**
 * Returns every parsed `AGY_ERROR` payload in order. A malformed line is dropped, and a literal
 * JSON `null` stays.
 * @param {unknown} stderr the failed turn's stderr text
 */
function agyErrorPayloads(stderr) {
  return String(stderr ?? "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith(AGY_ERROR_PREFIX))
    .flatMap((line) => {
      const text = line.slice(AGY_ERROR_PREFIX.length);
      const payload = tryParseJson(text);
      // A parsed `null` is the terminal line. Only text that does
      // not parse is dropped, so an earlier capacity line never becomes decisive.
      return payload === null && text.trim() !== "null" ? [] : [payload];
    });
}

/**
 * Returns the payload of the last complete `AGY_ERROR` line, or undefined. A line that does not
 * parse is dropped, and a literal JSON `null` is a payload. A truncated tail keeps an earlier line.
 * @param {unknown} stderr the failed turn's stderr text
 */
function terminalAgyPayload(stderr) {
  return agyErrorPayloads(stderr).at(-1);
}

/**
 * Marks a failed turn whose terminal failure is an exhausted quota or a provider capacity reply.
 * The terminal failure is the last complete `AGY_ERROR` line, so an earlier failure followed by
 * another cause is never marked. A truncated or malformed line is dropped, so an earlier line stays
 * decisive. The quota check comes first, so one turn never gets both marks.
 * @param {unknown} err the error `exec` threw
 */
function flagTerminalFailure(err) {
  const terminal = terminalAgyPayload(err?.stderr);
  const shortError = terminal?.short_error;
  if (terminal?.status === "RESOURCE_EXHAUSTED" && terminal.retryable === false) {
    markQuotaExhausted(err);
  } else if (typeof shortError === "string" && CAPACITY_SHORT_ERROR.test(shortError)) {
    markCapacityFailure(err);
  }
}

const NO_DETAIL = "no Antigravity error in the output";
const AGY_ERROR_LINE = /^\s*AGY_ERROR\b/;

function resultErrorField(stdout) {
  const result = tryParseJson(stdout ?? "");
  return isJsonObject(result) && isNonEmptyString(result.error) ? result.error : "";
}

/**
 * Builds the message for a failed turn from `short_error`, the stdout `error` field, the stderr
 * detail, or fixed text, in that order. Source text comes from the redacted original stream, then
 * a decoded redaction, path replacement, and end cut. The detail is `[*]` when redaction breaks
 * the parsed source.
 * @param {unknown} err the error `exec` threw
 * @param {number | undefined} timeout timeout of the turn
 * @param {string | undefined} cwd role cwd
 */
function failureMessage(err, timeout, cwd) {
  const roots = [cwd, homedir()].filter((root) => typeof root === "string" && root !== "");
  const stderr = typeof err?.stderr === "string" ? err.stderr : "";
  const stdout = typeof err?.stdout === "string" ? err.stdout : "";
  const terminal = terminalAgyPayload(stderr);
  const shortError =
    isJsonObject(terminal) && isNonEmptyString(terminal.short_error) ? terminal.short_error : "";
  const stdoutError = resultErrorField(stdout);
  let detail;
  if (shortError) {
    const redactedStderr = redactDetailText(stderr);
    if (agyErrorPayloads(stderr).length !== agyErrorPayloads(redactedStderr).length) {
      detail = "[*]";
    } else {
      const redactedTerminal = terminalAgyPayload(redactedStderr);
      const redactedShortError =
        isJsonObject(redactedTerminal) && isNonEmptyString(redactedTerminal.short_error)
          ? redactedTerminal.short_error
          : "";
      detail = structuredDetail(redactedShortError, roots);
    }
  } else if (stdoutError) {
    const redactedStdout = redactDetailText(stdout);
    const originalParses = isJsonObject(tryParseJson(stdout));
    const redactedParses = isJsonObject(tryParseJson(redactedStdout));
    if (originalParses !== redactedParses) {
      detail = "[*]";
    } else {
      detail = structuredDetail(resultErrorField(redactedStdout), roots);
    }
  } else {
    detail = stderrDetail(stderr, roots, (line) => AGY_ERROR_LINE.test(line)) || NO_DETAIL;
  }
  const stdoutBytes = byteLength(err?.stdout);
  const stderrBytes = byteLength(err?.stderr);
  return sharedFailureMessage({
    agent: "agy",
    err,
    timeout,
    detail,
    noDetail: NO_DETAIL,
    note: ` (${stdoutBytes} stdout bytes, ${stderrBytes} stderr bytes)`,
  });
}

/**
 * Runs one Antigravity turn and stores the returned conversation id on `state`.
 * Clears `state.conversationReplaced` before the turn. A resumed turn that returns a different
 * conversation id sets it, because that conversation never received the role preamble.
 */
export async function runAgy(state, prompt, options = {}) {
  const { cwd, readOnly, excerptDir } = options;
  // --input-format text reads the prompt from stdin; -p is omitted because it consumes the next arg as the prompt value.
  const args = ["--input-format", "text", "--output-format", "json"];

  if (readOnly) {
    args.push("--mode", "plan");
  }
  if (excerptDir) {
    // The CLI exposes only a workspace directory grant. In plan mode the turn stays read-only.
    // On a worker turn this grants workspace access to the excerpt directory only.
    args.push("--add-dir", excerptDir);
  }

  if (state.model) {
    args.push("--model", state.model);
  }

  if (state.effort) {
    args.push("--effort", state.effort);
  }

  if (state.sessionId) {
    args.push("--conversation", state.sessionId);
  }

  const requestedSessionId = state.sessionId;
  delete state.conversationReplaced;
  let stdout;
  try {
    ({ stdout } = await exec("agy", args, turnExecOptions(options, prompt)));
  } catch (err) {
    // A failed turn can print a result object with an empty `conversation_id`. Keep a non-empty one on a
    // first turn; keepFailedSessionId never replaces an id already on the state.
    keepFailedSessionId(state, tryParseJson(err?.stdout ?? "")?.conversation_id);
    flagTerminalFailure(err);
    if (err instanceof Error && err.name === "ExecError") {
      err.message = failureMessage(err, options.timeout, cwd);
    }
    throw err;
  }
  const result = parseJson(stdout, "Antigravity CLI");

  const conversationId = asSessionId(result.conversation_id);
  if (!conversationId) {
    throw new Error("Antigravity did not return a conversation_id.");
  }

  // agy 1.2.13 prints a not-found warning on stderr for a resumed id it does not have, exits 0, and
  // runs the turn in a new conversation. The turn already ran, so a rerun would
  // repeat its edits. The new id is adopted, and `conversationReplaced` tells the runtime that the
  // conversation never received the role preamble. The stderr text is not matched: any different id
  // means a new conversation.
  if (requestedSessionId && conversationId !== requestedSessionId) {
    logWarn(
      `agy did not resume conversation ${requestedSessionId}; the turn ran in new conversation ${conversationId} without the role preamble`,
    );
    state.conversationReplaced = true;
  }
  state.sessionId = conversationId;
  setMainLoopUsage(state, result?.usage);

  return reportText(result.response ?? "");
}
