import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isJsonObject, parseJsonLines } from "../lib/json.mjs";
import { exec } from "../lib/exec.mjs";
import { logWarn } from "../lib/log.mjs";
import { isUuid } from "../lib/session-record.mjs";
import {
  asSessionId,
  CAPACITY_STATUS,
  assertResumedSession,
  childRan,
  closingText,
  markCapacityFailure,
  recordResolvedModel,
  keepFailedSessionId,
  readSessionHead,
  requireHeldUnconfirmedSession,
  setMainLoopUsage,
  singleSessionId,
  turnExecOptions,
} from "./shared.mjs";

/**
 * The built-in browser tools of the installed Copilot CLI that a worker turn of a
 * `--worker-no-browser` run excludes (ADR 0244). The first three fetch a URL, search the web, or
 * fetch the CLI documentation over the network. The rest are the tools of the built-in Browser Use
 * and Computer Use plugins, which the CLI loads from its built-in set.
 * `--excluded-tools` removes a tool from the model's catalog, so an allow rule cannot add it back.
 * The list names tools rather than servers: `--disable-mcp-server` and `--disable-builtin-mcps`
 * both also disable an operator MCP server that uses one of the built-in names, and an operator
 * connector keeps its access (the live probe recorded a same-named operator server still callable).
 */
export const COPILOT_NO_BROWSER_EXCLUDED_TOOLS = [
  "web_fetch",
  "web_search",
  "fetch_copilot_cli_documentation",
  "browser-use-list_browser",
  "browser-use-list_tabs",
  "browser-use-manage_tab",
  "browser-use-manage_user_tab",
  "browser-use-run_javascript",
  "computer-use-exec_js",
  "computer-use-exec_js_reset",
];

// Text Copilot returns for a tool call that `--no-ask-user` leaves without an approval.
const SHELL_DENIAL_TEXT = "Permission denied because no interactive user response was available";

// The built-in Copilot tools that run or feed a shell command, so a refusal of one means the
// command did not run. ADR 0303 classifies them beside the session helpers.
const SHELL_COMMAND_TOOL_NAMES = new Set([
  "bash",
  "powershell",
  "shell",
  "write_bash",
  "write_powershell",
]);

// The built-in Copilot tools that read, list, or stop a shell session. They start no command, so a
// refusal of one is not a refused command, whatever marker the stream adds.
const SHELL_SESSION_TOOL_NAMES = new Set([
  "read_bash",
  "list_bash",
  "stop_bash",
  "read_powershell",
  "list_powershell",
  "stop_powershell",
]);

// Copilot CLI 1.0.106-2 writes the provider HTTP status on the terminal `session.error` event of
// a failed turn. A provider capacity reply is status 529.
/**
 * Marks a failed turn whose terminal failure is a provider capacity reply. The terminal failure is
 * the last `session.error` event, so an earlier retried failure followed by another cause is never
 * marked. A truncated tail loses only the line it cut, so an earlier event stays decisive.
 * @param {unknown} error the error `exec` threw
 * @param {unknown[]} events the failed turn's parsed output lines, in order
 */
function flagCapacityFailure(error, events) {
  const terminal = events.filter(isJsonObject).findLast((event) => event.type === "session.error");
  if (terminal?.data?.statusCode === CAPACITY_STATUS) {
    markCapacityFailure(error);
  }
}

/**
 * True when Copilot saved a turn under `id`: `events.jsonl` of the session is a regular file whose
 * first 256 KiB holds a `user.message` event. The session directory must be a real directory, and
 * neither it nor the file is followed through a link, as the Claude ownership check does. A first turn that fails before Copilot records the
 * prompt (a bad model, an unsupported effort, a kill at startup) leaves `workspace.yaml` only, and
 * a resume of that id holds nothing.
 * A relative `COPILOT_HOME` resolves against `cwd`, the role cwd that the CLI runs in.
 * known-limit: a session store outside `COPILOT_HOME` or `~/.copilot` reads as holding no turn, and
 * the next turn then starts a fresh session.
 */
async function holdsTurn(id, cwd) {
  if (!isUuid(String(id))) {
    return false;
  }
  const home = resolve(
    cwd ?? process.cwd(),
    process.env.COPILOT_HOME || join(homedir(), ".copilot"),
  );
  // A stored non-string that reads as a UUID, such as `[uuid]`, is refused by the native `TypeError` of `join`.
  const head = await readSessionHead(join(home, "session-state", id), "events.jsonl");
  return parseJsonLines(head ?? "").some((event) => event?.type === "user.message");
}

/**
 * Keeps the pre-assigned id of a failed first turn that saved a session, marked
 * `sessionUnconfirmed` because no output reported it. Nothing is kept when the process never
 * started, when the turn kept a reported id, or when no turn was saved. It also sets
 * `state.failedTurnSavedPrompt` so the runtime counts the task sent. The caller must not call it
 * when the output reported an id, valid or not: an invalid reported id stores nothing.
 */
async function keepSavedPreassignedId(state, sessionId, error, cwd) {
  if (!state.sessionId && childRan(error) && (await holdsTurn(sessionId, cwd))) {
    state.sessionId = sessionId;
    state.sessionUnconfirmed = true;
    state.failedTurnSavedPrompt = true;
  }
}

/**
 * Runs one Copilot turn, and a first turn pre-assigns the session id.
 * The role state keeps a reported id or one that a failed turn saved, marked
 * `state.sessionUnconfirmed` (ADR 0030).
 * A resume of an unconfirmed id checks for a saved turn, and a missing one reruns the turn as a
 * first turn. A result or a reported id clears the mark.
 * A refused shell call in the event stream, or the denial text in the assistant message as a
 * fallback, sets `state.shellDenied` (ADR 0035, ADR 0303).
 * A turn that is not read-only passes `--allow-tool write` (ADR 0141).
 */
export async function runCopilot(state, prompt, options = {}) {
  const { cwd, readOnly, noShell, noBrowser } = options;
  delete state.failedTurnSavedPrompt;
  const requestedSessionId = state.sessionId;
  // A missing saved turn raises `sessionMissing` before any CLI starts, so the turn reruns as a
  // first turn.
  await requireHeldUnconfirmedSession(
    state,
    requestedSessionId,
    (id) => holdsTurn(id, cwd),
    `Copilot session ${requestedSessionId} holds no saved turn.`,
  );
  const sessionId = requestedSessionId ?? randomUUID();

  const args = ["--session-id", sessionId, "-s", "--no-ask-user", "--output-format", "json"];

  if (readOnly) {
    args.push("--deny-tool", "write");
  } else {
    // A non-interactive Copilot turn denies a write request that no allow rule approves, and a
    // worker needs file edits (ADR 0141). known-limit: the rule is verified for a file creation
    // and for a modification of an existing file.
    args.push("--allow-tool", "write");
  }

  // A worker turn of an opt-in run denies the built-in tools of that policy (ADR 0243, ADR 0244),
  // and a deny rule wins over every allow rule. `shell` runs a command the model chooses, and
  // `lsp` starts the language server the operator configured. The CLI has a `shell` permission
  // kind and no `lsp` kind, so the shell is denied by rule and the language-server tool is
  // excluded by name; the probe recorded a configured server whose marker stayed absent. The write
  // rule above keeps file edits.
  const excludedTools = [
    ...(noShell ? ["lsp"] : []),
    ...(noBrowser ? COPILOT_NO_BROWSER_EXCLUDED_TOOLS : []),
  ];
  if (noShell) {
    args.push("--deny-tool", "shell");
  }
  if (excludedTools.length > 0) {
    args.push("--excluded-tools", ...excludedTools);
  }

  if (state.model) {
    args.push("--model", state.model);
  }

  if (state.effort) {
    args.push("--reasoning-effort", state.effort);
  }

  let stdout;
  try {
    ({ stdout } = await exec("copilot", args, turnExecOptions(options, prompt)));
  } catch (error) {
    const failedEvents = parseJsonLines(error?.stdout ?? "");
    const failedResult = findResultEvent(failedEvents);
    // The kept session ran on whatever the failed output names for it, or on an unknown model, so
    // the record follows that unless the process never started.
    if (childRan(error)) {
      recordResolvedModel(
        state,
        reportedModels(failedEvents),
        requestedSessionId,
        streamSession(failedEvents),
      );
    }
    setMainLoopUsage(state, objectUsage(failedResult));
    flagCapacityFailure(error, failedEvents);
    // An id the CLI reported wins. Otherwise the pre-assigned id stays only when Copilot saved a
    // turn under it: a failed first turn that ran a tool leaves such a session, and
    // one that fails before the prompt is recorded does not, so keeping its id would skip the role
    // preamble for nothing.
    const rawId = resultSessionId(failedResult);
    const reportedId = asSessionId(rawId);
    keepFailedSessionId(state, reportedId);
    if (rawId == null) {
      // A failure that saved no turn keeps no id, so the next worker turn carries its preamble.
      await keepSavedPreassignedId(state, sessionId, error, cwd);
    } else if (reportedId === state.sessionId) {
      // Only the id that the result confirms loses the mark.
      delete state.sessionUnconfirmed;
      if (!requestedSessionId && (await holdsTurn(state.sessionId, cwd))) {
        state.failedTurnSavedPrompt = true;
      }
    }
    throw error;
  }

  const events = parseJsonLines(stdout).filter(isJsonObject);
  const resultEvent = findResultEvent(events);
  setMainLoopUsage(state, objectUsage(resultEvent));

  const rawReturnedId = resultSessionId(resultEvent);
  const returnedId = asSessionId(rawReturnedId);
  // Set before the checks below, so a turn that fails them records unresolved when its output is
  // not the session the role keeps.
  recordResolvedModel(state, reportedModels(events), requestedSessionId, streamSession(events));
  if (!returnedId) {
    if (rawReturnedId == null) {
      await keepSavedPreassignedId(state, sessionId, null, cwd);
    }
    throw new Error("Copilot did not return a session ID.");
  }

  // A first turn keeps the reported id before any later check can fail the turn, so the next
  // turn resumes that session. A resumed turn keeps its id, and the check below
  // refuses a changed one.
  keepFailedSessionId(state, returnedId);
  if (state.sessionId === returnedId) {
    delete state.sessionUnconfirmed;
    if (!requestedSessionId && (await holdsTurn(state.sessionId, cwd))) {
      state.failedTurnSavedPrompt = true;
    }
  }

  assertResumedSession("Copilot", "session", requestedSessionId, returnedId);

  const messages = events
    .filter((event) => event.type === "assistant.message")
    .map((event) => readAssistantMessage(event))
    .filter(Boolean);

  if (messages.length === 0) {
    throw new Error("Copilot did not return response text.");
  }

  if (
    streamRefusedShell(events) ||
    messages.some((message) => message.includes(SHELL_DENIAL_TEXT))
  ) {
    // The runtime reports this flag on the result. The event stream is the first source and the
    // assistant text is a fallback, and one log line covers a turn that has both.
    state.shellDenied = true;
    logWarn("Copilot refused a tool call: no interactive approval, or a deny rule");
  }

  if (returnedId !== sessionId) {
    logWarn(`Copilot reported session ${returnedId}, not the pre-assigned ${sessionId}`);
  }

  delete state.failedTurnSavedPrompt;
  if (options.separateMessages === true) state.assistantMessages = messages;
  return closingText(messages);
}

function findResultEvent(events) {
  return events.findLast((event) => event?.type === "result");
}

/** The session id that a Copilot event reports under either spelling. */
function resultSessionId(result) {
  return result?.sessionId ?? result?.session_id;
}

function readAssistantMessage(event) {
  const content = event?.data?.content;
  return typeof content === "string" ? content : "";
}

/**
 * True when the turn stream reports a refused shell call. A `tool.execution_complete` whose
 * `data.success` is false and whose `data.error.code` is `denied` is matched to its own call by
 * `data.toolCallId`, never by position (ADR 0303). A call is a shell call when a start event names
 * a shell command tool, or when a `permission.requested` of kind `shell` names it. A start event
 * that names a session helper stays out, whatever marker it carries. A start with an absent or
 * non-string tool name registers nothing, and so does an event with an absent or non-string id. A
 * malformed event and a non-object field are ignored.
 * @param {unknown[]} events the turn's parsed output lines, in order
 */
function streamRefusedShell(events) {
  const shellCalls = new Set();
  const sessionHelpers = new Set();
  for (const event of events) {
    if (!isJsonObject(event)) continue;
    const data = event.data;
    if (!isJsonObject(data)) continue;
    if (event.type === "tool.execution_start") {
      const id = data.toolCallId;
      const name = data.toolName;
      if (typeof id !== "string" || id === "" || typeof name !== "string") continue;
      if (SHELL_SESSION_TOOL_NAMES.has(name)) sessionHelpers.add(id);
      else if (SHELL_COMMAND_TOOL_NAMES.has(name)) shellCalls.add(id);
    } else if (event.type === "permission.requested") {
      const request = data.permissionRequest;
      if (!isJsonObject(request) || request.kind !== "shell") continue;
      if (typeof request.toolCallId === "string" && request.toolCallId !== "") {
        shellCalls.add(request.toolCallId);
      }
    }
  }
  for (const id of sessionHelpers) shellCalls.delete(id);
  return events.some((event) => {
    if (!isJsonObject(event) || event.type !== "tool.execution_complete") return false;
    const data = event.data;
    if (!isJsonObject(data) || data.success !== false) return false;
    if (!isJsonObject(data.error) || data.error.code !== "denied") return false;
    return typeof data.toolCallId === "string" && shellCalls.has(data.toolCallId);
  });
}

/** Copilot reports usage as an object; any other shape counts as absent. */
function objectUsage(resultEvent) {
  const usage = resultEvent?.usage;
  return usage && typeof usage === "object" ? usage : undefined;
}

/**
 * Lists the `model` of every assistant message that has the field, malformed values included. Messages
 * that name different models, or a malformed value, are unresolved (the gap: a turn that used a second
 * model).
 */
function reportedModels(events) {
  return events
    .filter((event) => event?.type === "assistant.message" && isJsonObject(event.data))
    .filter((event) => Object.hasOwn(event.data, "model"))
    .map((event) => event.data.model);
}

/**
 * Returns the one session id the whole stream names, or undefined. The assistant messages that carry
 * the model name no session, so their model is tied to a session only through the stream: every
 * event that carries a session id (`sessionId` or `session_id`, at the top level or in `data`) must
 * name the same valid one, and the last `result` event, from which the adapter reads the session it
 * keeps, must name it. A stream that names two sessions, a malformed one, or none cannot tie the
 * model to the session the role keeps.
 */
function streamSession(events) {
  const values = [];
  for (const event of events) {
    if (!isJsonObject(event)) continue;
    const data = isJsonObject(event.data) ? event.data : {};
    for (const value of [event.sessionId, event.session_id, data.sessionId, data.session_id]) {
      if (value !== undefined) values.push(value);
    }
  }
  const session = singleSessionId(values);
  const resultId = asSessionId(resultSessionId(findResultEvent(events)));
  return session && resultId === session ? session : undefined;
}
