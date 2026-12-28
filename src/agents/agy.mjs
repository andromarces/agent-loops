import { parseJson, tryParseJson } from "../lib/json.mjs";
import { exec } from "../lib/exec.mjs";
import { logWarn } from "../lib/log.mjs";
import {
  asSessionId,
  keepFailedSessionId,
  markCapacityFailure,
  markQuotaExhausted,
  reportText,
  setMainLoopUsage,
  turnExecOptions,
} from "./shared.mjs";

// agy 1.4.12 writes one machine line to stderr for a failed turn: `AGY_ERROR: {...}`. Its
// `short_error` field opens with the provider status and code, for example
// `UNAVAILABLE (code 529): ...`. A provider capacity reply carries code 529. A quota reply carries
// `status` `RESOURCE_EXHAUSTED` and `retryable` false.
const AGY_ERROR_PREFIX = "AGY_ERROR: ";
const CAPACITY_SHORT_ERROR = /^(?:[A-Z_]+ )?\(code 529\): /;

/**
 * Marks a failed turn whose terminal failure is an exhausted quota or a provider capacity reply.
 * The terminal failure is the last complete `AGY_ERROR` line, so an earlier failure followed by
 * another cause is never marked. A truncated or malformed line is dropped, so an earlier line stays
 * decisive. The quota check comes first, so one turn never gets both marks.
 * @param {unknown} err the error `exec` threw
 */
function flagTerminalFailure(err) {
  const payloads = String(err?.stderr ?? "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith(AGY_ERROR_PREFIX))
    .flatMap((line) => {
      const text = line.slice(AGY_ERROR_PREFIX.length);
      const payload = tryParseJson(text);
      // A parsed `null` is the terminal line. Only text that does
      // not parse is dropped, so an earlier capacity line never becomes decisive.
      return payload === null && text.trim() !== "null" ? [] : [payload];
    });
  const terminal = payloads.at(-1);
  const shortError = terminal?.short_error;
  if (terminal?.status === "RESOURCE_EXHAUSTED" && terminal.retryable === false) {
    markQuotaExhausted(err);
  } else if (typeof shortError === "string" && CAPACITY_SHORT_ERROR.test(shortError)) {
    markCapacityFailure(err);
  }
}

/**
 * Runs one Antigravity turn and stores the returned conversation id on `state`.
 * Clears `state.conversationReplaced` before the turn. A resumed turn that returns a different
 * conversation id sets it, because that conversation never received the role preamble.
 */
export async function runAgy(state, prompt, options = {}) {
  const { readOnly, excerptDir } = options;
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
