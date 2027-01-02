import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  isJsonObject,
  parseJson,
  parseJsonLines,
  parseJsonObjects,
  tryParseJson,
} from "../lib/json.mjs";
import { exec } from "../lib/exec.mjs";
import { canonicalPath } from "../lib/canonical-path.mjs";
import { envSpellings } from "../lib/program-lookup.mjs";
import { claudeSessionCompactedSince } from "./compaction.mjs";
import { logWarn } from "../lib/log.mjs";
import { isUuid } from "../lib/session-record.mjs";
import {
  asSessionId,
  byteLength,
  CAPACITY_STATUS,
  assertResumedSession,
  childRan,
  failureMessage as sharedFailureMessage,
  redactDetailText,
  stderrDetail,
  structuredDetail,
  recordResolvedModel,
  failedWithLine,
  flagMissingSession,
  isModelId,
  isNonEmptyString,
  keepFailedSessionId,
  markCapacityFailure,
  readSessionHead,
  reportText,
  requireHeldUnconfirmedSession,
  setUsageOrDelete,
  singleSessionId,
  turnExecOptions,
} from "./shared.mjs";

// Claude Code prints exactly this on stderr, exit 1, when `--resume` names a session it does not have.
const missingSession = (id) => `No conversation found with session ID: ${id}`;

/**
 * The built-in browser tools of the installed Claude Code that a worker turn of a
 * `--worker-no-browser` run denies (ADR 0244): `WebFetch` fetches a URL and `WebSearch`
 * searches the web. Claude in Chrome is a dynamic MCP server that the CLI loads only with
 * `--chrome`, so the adapter switches it off with `--no-chrome` instead of naming its 20 tools.
 */
export const CLAUDE_NO_BROWSER_DENY_TOOLS = ["WebFetch", "WebSearch"];

/**
 * The built-in tools that an isolated orchestrator or reviewer turn keeps (ADR 0392). Windows also
 * keeps `PowerShell`, the platform command tool.
 */
export const CLAUDE_ISOLATED_TOOLS = ["Bash", "Read", "Grep", "Glob"];

/**
 * The isolation flags of a named Claude role turn (ADR 0392). One branch derives
 * `--strict-mcp-config` together with `--disable-slash-commands` and the optional `--tools` list,
 * so no path emits `--tools` without `--strict-mcp-config`. The worker keeps every built-in tool.
 * @param {{ role?: string, platform?: string }} options
 * @returns {string[]}
 */
export function claudeIsolationArgs({ role, platform = process.platform } = {}) {
  const args = ["--strict-mcp-config", "--disable-slash-commands"];
  if (role === "orchestrator" || role === "reviewer") {
    const tools =
      platform === "win32" ? [...CLAUDE_ISOLATED_TOOLS, "PowerShell"] : CLAUDE_ISOLATED_TOOLS;
    args.push("--tools", tools.join(","));
  }
  return args;
}

/**
 * The built-in tools of the installed Claude Code that start a local process, directly or through
 * a helper, and that a worker turn of a `--worker-no-shell` run denies (ADR 0243). The list is
 * every process-launch name of the tool list that the CLI reported for version 2.1.346:
 * A tool is on the list when it lets the model run a program or command of its choice, or when it
 * triggers a command the operator configured:
 * - `Bash` and `PowerShell` run a command of the model's choice.
 * - `EnterWorktree` and `ExitWorktree` run git on the work tree and trigger the worktree hook
 *   the operator configured.
 * - `Task` runs its worktree isolation, which runs Git and the worktree hook.
 * - `Monitor` starts the background process the model names.
 * - `LSP` starts the language-server command the operator configured.
 * - `CronCreate` schedules a run that starts a later agent process, and `ScheduleWakeup`
 *   re-invokes the session in a new process.
 * - `Workflow`, `PublishPlugin`, `DesignSync`, and `RemoteTrigger` hand work to a runner,
 *   host, or service whose local execution is not verified, so they stay denied. The remaining
 *   built-in tools read or edit files inside the CLI, search with a fixed program the CLI chooses,
 *   call the network, or manage a session, and a denied name stays unavailable (the probe recorded
 *   that a subagent inherits this list).
 */
export const CLAUDE_NO_SHELL_DENY_TOOLS = [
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

const WINDOW_VARIABLE = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
// The window that a run set, then a colon and the operator value that it replaced. A nested run
// then reads the window of its outer run as unset.
const MARKER_VARIABLE = "AGENT_LOOP_CLAUDE_COMPACT_WINDOW";

/**
 * The window and marker changes of one turn environment, where `undefined` removes a variable. An
 * operator window wins over a limit that no flag named. A window equal to the one in the marker
 * counts as the value of the outer run, also when the operator exported it. Windows reads each name
 * in any case.
 */
function windowChanges(env, contextLimit, platform) {
  const merged = { ...process.env, ...env };
  const read = (name) =>
    platform === "win32" ? merged[envSpellings(merged, name).sort()[0]] : merged[name];
  const inherited = read(WINDOW_VARIABLE);
  const marker = read(MARKER_VARIABLE);
  const [outer, ...replaced] = marker?.split(":") ?? [];
  const operator =
    inherited !== undefined && inherited === outer
      ? replaced.length > 0
        ? replaced.join(":")
        : undefined
      : inherited;
  const sets = contextLimit && (contextLimit.named || operator === undefined);
  const window = sets ? String(contextLimit.tokens) : operator;
  const nextMarker = sets
    ? [window, operator].filter((part) => part !== undefined).join(":")
    : undefined;
  return {
    ...(window !== inherited && { [WINDOW_VARIABLE]: window }),
    ...(nextMarker !== marker && { [MARKER_VARIABLE]: nextMarker }),
  };
}

/** Returns every complete `result` event of a failed turn's stdout, in order. */
function resultEvents(stdout) {
  return parseJsonObjects(typeof stdout === "string" ? stdout : "")
    .filter(isJsonObject)
    .filter((event) => event.type === "result");
}

/**
 * Returns the last complete `result` event of a failed turn's stdout, or undefined. A truncated
 * tail loses only the events it cut, so an earlier result stays decisive.
 * @param {unknown} stdout failed turn output, a JSON array or object, possibly truncated
 */
function terminalResultEvent(stdout) {
  return resultEvents(stdout).at(-1);
}

// Claude Code 2.1.316 writes `api_error_status: 529` on the result event of a provider overload.
// The `result` text carries an environment suffix, so only the structured status is matched.
/**
 * Marks a failed turn whose terminal failure is a provider overload. The terminal failure is the
 * last `result` event of the output, so an earlier overload followed by another cause is never
 * marked. A truncated tail loses only the events it cut, so an earlier result stays decisive.
 * @param {unknown} err the error `exec` threw
 * @param {string} stdout the failed turn's output, a JSON array or object, possibly truncated
 */
function flagCapacityFailure(err, stdout) {
  const terminal = terminalResultEvent(stdout);
  if (terminal?.is_error === true && terminal.api_error_status === CAPACITY_STATUS) {
    markCapacityFailure(err);
  }
}

const NO_DETAIL = "no Claude error event in the output";

/**
 * Returns the raw structured error fields of one result event. A non-error result supplies no
 * fields. The fields are `result`, `errors`, and `subtype`.
 * @param {unknown} event the last complete result event
 */
function resultErrorFields(event) {
  if (event?.is_error !== true) return { result: "", errors: "", subtype: "" };
  return {
    result: isNonEmptyString(event.result) ? event.result : "",
    errors: Array.isArray(event.errors) ? event.errors.filter(isNonEmptyString).join("\n") : "",
    subtype: isNonEmptyString(event.subtype) && /error/i.test(event.subtype) ? event.subtype : "",
  };
}

function claudeRoots(cwd) {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return [cwd, homedir(), resolve(cwd ?? process.cwd(), configDir)].filter(
    (root) => typeof root === "string" && root !== "",
  );
}

/**
 * Builds the message for a failed turn from the result text, errors entries, stderr detail,
 * error-naming subtype, or fixed text, in that order. Source text comes from the redacted
 * original stream, then a decoded redaction, path replacement, and end cut. The detail is `[*]`
 * when redaction breaks the result event count.
 * @param {unknown} err the error `exec` threw
 * @param {number | undefined} timeout timeout of the turn
 * @param {string | undefined} cwd role cwd
 */
function failureMessage(err, timeout, cwd) {
  const roots = claudeRoots(cwd);
  const stdout = typeof err?.stdout === "string" ? err.stdout : "";
  const fields = resultErrorFields(terminalResultEvent(stdout));
  const stderr = stderrDetail(err?.stderr, roots);
  const redactedResultDetail = (field) => {
    const redactedStdout = redactDetailText(stdout);
    if (resultEvents(stdout).length !== resultEvents(redactedStdout).length) {
      return "[*]";
    }
    const redactedEvent = terminalResultEvent(redactedStdout);
    return structuredDetail(resultErrorFields(redactedEvent)[field], roots);
  };
  let detail;
  if (fields.result) {
    detail = redactedResultDetail("result");
  } else if (fields.errors) {
    detail = redactedResultDetail("errors");
  } else if (stderr) {
    detail = stderr;
  } else if (fields.subtype) {
    detail = redactedResultDetail("subtype");
  } else {
    detail = NO_DETAIL;
  }
  const stdoutBytes = byteLength(err?.stdout);
  const stderrBytes = byteLength(err?.stderr);
  return sharedFailureMessage({
    agent: "claude",
    err,
    timeout,
    detail,
    noDetail: NO_DETAIL,
    note: ` (${stdoutBytes} stdout bytes, ${stderrBytes} stderr bytes)`,
  });
}

// Claude Code prints exactly this on stderr, exit 1, when `--session-id` names an existing session.
const sessionInUse = (id) => `Error: Session ID ${id} is already in use.`;

/**
 * The line appended to the prompt of a first turn. It names the pre-assigned id, a fresh random
 * value that only this run's state records, and the role, so the first user record of the saved
 * session shows that this adapter started the session for this id and role.
 */
const sessionMarker = (id, role) => `[agent-loop session ${id} role ${role ?? ""}]`;

/**
 * True when Claude Code holds a regular session file for `id` whose first user record names `cwd`
 * as the work tree and `id` as the session, and whose prompt carries the marker for `id` and
 * `role`. An unconfirmed pre-assigned id passes this check before it is resumed, because another
 * session can hold the same UUID, even in this work tree, and `resumeMismatchError` cannot catch
 * it: that session reports the same id. Only the marker match reads session content, from the
 * first 256 KiB, and nothing of it is logged.
 * An id that is not a canonical UUID is refused before any path is built. A symlinked project
 * directory or session file is not followed, and only a regular file counts.
 * known-limit: a session store outside `CLAUDE_CONFIG_DIR` or `~/.claude` reads as not owned, and
 * the turn then starts a fresh session.
 */
async function ownsSession(id, cwd, role) {
  if (!isUuid(id)) {
    return false;
  }
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  const wanted = await canonicalPath(cwd ?? process.cwd());
  const wantedMarker = sessionMarker(id, role);
  let dirs;
  try {
    dirs = await readdir(projects);
  } catch {
    return false;
  }
  for (const dir of dirs) {
    const head = await readSessionHead(join(projects, dir), `${id}.jsonl`);
    for (const record of parseJsonLines(head ?? "")) {
      if (record?.type === "user") {
        return (
          record.sessionId === id &&
          typeof record.cwd === "string" &&
          (await canonicalPath(record.cwd)) === wanted &&
          JSON.stringify(record.message?.content ?? "").includes(wantedMarker)
        );
      }
    }
  }
  return false;
}

const compactBoundary = (event, sessionId) =>
  isJsonObject(event) &&
  event.type === "system" &&
  event.subtype === "compact_boundary" &&
  asSessionId(event.session_id ?? event.sessionId) === sessionId &&
  (event.parent_tool_use_id === undefined || event.parent_tool_use_id === null) &&
  event.isSidechain !== true;

// Output without the init and result events of the session can miss a boundary event, so it proves
// no absence of one.
const isWholeTurn = (events, sessionId) =>
  events.some((event) => event?.type === "result") &&
  events.some(
    (event) =>
      event?.type === "system" &&
      event.subtype === "init" &&
      asSessionId(event.session_id) === sessionId,
  );

const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

/**
 * Runs one Claude turn. A first turn pre-assigns its session id and reports it through
 * `options.onSessionAssigned` before the CLI starts, so a dispatcher can persist the id ahead of a
 * crash. A rejected callback stops the turn before any CLI runs. A later call with `null` withdraws
 * an id that the CLI rejected as in use.
 * `state.sessionUnconfirmed` marks an id that no CLI output has confirmed yet: a pre-assigned id
 * sets it, and a result or a reported id clears it. A resume of an unconfirmed id first checks
 * that the session belongs to `options.cwd` and carries the marker for this id and `options.role`, and an id that fails the check raises a
 * `sessionMissing` error before any CLI starts, so the runtime reruns the turn as a first turn.
 */
export async function runClaude(state, prompt, options = {}) {
  const {
    cwd,
    readOnly,
    role,
    onSessionAssigned,
    onInitModel,
    env,
    noShell,
    noBrowser,
    excerptDir,
    isolate,
    contextLimit,
    platform = process.platform,
  } = options;
  const turnStartedAt = Date.now();
  const args = ["-p"];
  const execOptions = turnExecOptions(options, prompt);
  const requestedSessionId = state.sessionId;
  await requireHeldUnconfirmedSession(
    state,
    requestedSessionId,
    (id) => ownsSession(id, cwd, role),
    `Claude Code session ${requestedSessionId} is not verified as owned by this work tree.`,
  );
  // A first turn pre-assigns its id, so a kill that leaves stdout empty still names the session
  // the CLI saved. A resumed turn passes no `--session-id`.
  const preassignedId = requestedSessionId ? null : randomUUID();

  args.push(
    ...(requestedSessionId ? ["--resume", requestedSessionId] : ["--session-id", preassignedId]),
  );

  if (readOnly) {
    args.push("--permission-mode", "plan");
    // Plan mode is a write guard here, not a planning workflow. Without this variable it
    // delegates research to the built-in Explore and Plan subagents, which inherit the role
    // model (Explore capped at Opus on the Claude API). Requires Claude Code v2.1.198+.
    execOptions.env = { ...env, CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS: "1" };
  }

  // The environment variable reaches a CLI version that ignores `--autocompact` (ADR 0414).
  const windowEnv = windowChanges(env, contextLimit, platform);
  if (Object.keys(windowEnv).length > 0) {
    execOptions.env = { ...execOptions.env, ...windowEnv };
  }

  // A worker turn of an opt-in run denies the built-in tools of that policy by name (ADR 0243,
  // ADR 0244). The two policies share one flag, so turning one on never drops the other's names.
  // The deny names the tools, so the file and connector tools keep their access, and the live
  // probe recorded that a subagent inherits it.
  const deniedTools = [
    ...(noShell ? CLAUDE_NO_SHELL_DENY_TOOLS : []),
    ...(noBrowser ? CLAUDE_NO_BROWSER_DENY_TOOLS : []),
  ];
  if (deniedTools.length > 0) {
    args.push("--disallowedTools", deniedTools.join(","));
  }
  if (excerptDir) {
    // Claude Code absolute paths use a double leading slash, including Windows drive paths.
    // Note (issue #2866): on Windows the `//C:/` drive form did not match in
    // `dontAsk` mode for the plain, spaced, and parenthesized folders, nor in
    // `manual` mode for the plain folder (the POSIX form and the other folders
    // were not tested there); the POSIX drive form `//c/` matched in `dontAsk`
    // mode. The adapter still emits the drive form until that issue is fixed.
    const slashPath = /^[A-Za-z]:[\\/]/.test(excerptDir)
      ? excerptDir.replaceAll("\\", "/")
      : String(excerptDir);
    const rulePath = slashPath.replace(/^\/+/, "").replace(/[*?[\]{}\\]/g, (char) => `\\${char}`);
    args.push("--allowedTools", `Read(//${rulePath}/**)`);
  }
  if (noBrowser) {
    // Claude in Chrome is a dynamic MCP server the CLI loads only with `--chrome`; the live probe
    // recorded its 20 browser tools with that flag and none without it (ADR 0244).
    args.push("--no-chrome");
  }
  if (isolate) {
    args.push(...claudeIsolationArgs({ role }));
  }

  if (state.model) {
    args.push("--model", state.model);
  }

  if (state.effort) {
    args.push("--effort", state.effort);
  }

  // `--verbose` makes the `json` output an array of events, so it carries the `init` event and
  // its model.
  args.push("--output-format", "json", "--verbose");

  if (preassignedId) {
    execOptions.input = `${prompt}\n\n${sessionMarker(preassignedId, role)}`;
    state.sessionUnconfirmed = true;
    try {
      await onSessionAssigned?.(preassignedId);
    } catch (err) {
      delete state.sessionUnconfirmed;
      throw err;
    }
  }

  let stdout;
  try {
    ({ stdout } = await exec("claude", args, execOptions));
  } catch (err) {
    // A non-zero exit can still carry a result event with usage and the session id. Expose
    // both, then rethrow.
    const failed = tryParseJson(err?.stdout ?? "") ?? undefined;
    setUsage(state, findResultEvent(failed), failed);
    // The kept session ran on whatever the failed output names for it, or on an unknown model, so
    // the record follows that unless the process never started.
    if (childRan(err)) recordTurnModel(state, failed, requestedSessionId, onInitModel);
    // An id the CLI printed wins. Otherwise the pre-assigned id stays: a kill before the CLI
    // saved a session leaves an id that names none, and the next resume then reaches the
    // missing-session fallback below. An id that the CLI rejects as in use names another
    // session, so it is never kept and the next turn starts with a fresh id.
    if (findSessionId(failed)) {
      delete state.sessionUnconfirmed;
    }
    const collided = preassignedId && failedWithLine(err, sessionInUse(preassignedId));
    keepFailedSessionId(state, findSessionId(failed) ?? (collided ? null : preassignedId));
    if (collided) {
      delete state.sessionUnconfirmed;
      // Drop the id that the dispatcher persisted before the spawn, so a crash after this point
      // leaves no id for `--resume-interrupted` to resume. A failed write leaves the result write
      // to clear it.
      try {
        await onSessionAssigned?.(null);
      } catch (writeError) {
        logWarn(`Claude Code: could not clear the rejected session id: ${writeError?.message}`);
      }
    }
    const failedEvents = Array.isArray(failed)
      ? failed
      : failed && typeof failed === "object"
        ? [failed]
        : parseJsonObjects(typeof err?.stdout === "string" ? err.stdout : "");
    if (state.sessionId && failedEvents.some((event) => compactBoundary(event, state.sessionId))) {
      state.conversationCompacted = true;
    } else if (!err?.stdout && state.sessionId) {
      const compacted = await claudeSessionCompactedSince({
        configDir: claudeConfigDir(),
        sessionId: state.sessionId,
        turnStartedAt,
      });
      if (compacted) state.conversationCompacted = true;
    }
    flagMissingSession(err, requestedSessionId, missingSession);
    flagCapacityFailure(err, err?.stdout);
    if (err instanceof Error && err.name === "ExecError") {
      err.message = failureMessage(err, options.timeout, cwd);
    }
    throw err;
  }
  let parsed;
  try {
    parsed = parseJson(stdout, "Claude Code");
  } catch (err) {
    recordTurnModel(state, undefined, requestedSessionId, onInitModel);
    throw err;
  }
  const resultEvent = findResultEvent(parsed);
  const sessionId = findSessionId(parsed);
  // Set before the session checks below, so a turn that fails them records unresolved when its
  // output is not the session the role keeps.
  recordTurnModel(state, parsed, requestedSessionId, onInitModel);

  if (!sessionId) {
    throw new Error("Claude Code did not return a session_id.");
  }

  assertResumedSession("Claude Code", "session", requestedSessionId, sessionId);

  if (preassignedId && sessionId !== preassignedId) {
    logWarn(`Claude Code reported session ${sessionId}, not the pre-assigned ${preassignedId}`);
  }

  state.sessionId = sessionId;
  delete state.sessionUnconfirmed;
  const events = Array.isArray(parsed) ? parsed : [parsed];
  if (events.some((event) => compactBoundary(event, sessionId))) {
    state.conversationCompacted = true;
  } else if (!isWholeTurn(events, sessionId)) {
    state.compactionUnknown = true;
  }
  setUsage(state, resultEvent, parsed);

  return reportText(resultEvent?.result ?? "");
}

function findSessionId(parsed) {
  return Array.isArray(parsed)
    ? asSessionId(parsed.map((event) => event?.session_id).find(Boolean))
    : asSessionId(parsed?.session_id);
}

function findResultEvent(parsed) {
  if (Array.isArray(parsed)) {
    return parsed.find((event) => event?.type === "result");
  }
  return parsed && typeof parsed === "object" ? parsed : undefined;
}

/**
 * Sets `state.usage` from a result event, or removes it when the event carries no usage.
 * `usage` covers the top-level loop only; `modelUsage` and `total_cost_usd` include subagents.
 */
function setUsage(state, resultEvent, parsed) {
  const usage = {};
  if (resultEvent?.modelUsage) usage.models = resultEvent.modelUsage;
  if (resultEvent?.usage) usage.mainLoop = resultEvent.usage;
  if (typeof resultEvent?.total_cost_usd === "number") {
    usage.totalCostUsd = resultEvent.total_cost_usd;
  }
  setUsageOrDelete(state, Object.keys(usage).length > 0 ? usage : undefined);
  setContextTokens(state, parsed);
}

/**
 * Records the current context size from the final assistant message only. Result usage aggregates
 * every request of the turn, so it never supplies this value (ADR 0255).
 */
function setContextTokens(state, parsed) {
  const events = Array.isArray(parsed) ? parsed : [parsed];
  const lastAssistant = events.findLast((event) => event?.type === "assistant");
  const usage = isJsonObject(lastAssistant?.message?.usage) ? lastAssistant.message.usage : null;
  const values = [
    usage?.input_tokens,
    usage?.cache_read_input_tokens,
    usage?.cache_creation_input_tokens,
  ];
  const counts = values.filter(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  if (counts.length === 0) {
    delete state.contextTokens;
    return;
  }
  state.contextTokens = counts.reduce((sum, value) => sum + value, 0);
}

/**
 * Lists the model ids one result event names, the keys of `modelUsage`. Several distinct keys alone
 * name no role model. With no `init` event, such a turn is unresolved, and a valid `init` event can
 * still supply the recorded model. A `modelUsage` that is missing, empty, or not an object is
 * reported as `null`. So is an entry that is not an object. A `null` is malformed evidence, and with
 * no `init` event it leaves the turn unresolved.
 */
function reportedModels(resultEvent) {
  const usage = resultEvent?.modelUsage;
  if (!isJsonObject(usage) || Object.keys(usage).length === 0) return [null];
  return Object.entries(usage).map(([model, entry]) => (isJsonObject(entry) ? model : null));
}

/**
 * True for a `system` `init` event. An `init` event without a model reports `undefined`, which is
 * malformed evidence and is unresolved.
 */
const isInitEvent = (event) =>
  isJsonObject(event) && event.type === "system" && event.subtype === "init";

/** A model id without the `[1m]` context-window suffix. */
const baseModelId = (model) => model.replace(/\[1m\]$/, "");

/**
 * The model values and source that one Claude output names. The `init` model is taken as the
 * main-loop model, and a helper or subagent model beside it in a multi-key `modelUsage` does not
 * change that. Several distinct `modelUsage` models that omit the `init` model are unresolved
 * (ADR 0419). A turn whose one result event holds a single, valid `modelUsage` entry records that
 * model when the single valid `init` model differs. An output with no `init` event reads
 * `modelUsage`. The source names the evidence for a resolved model.
 * @param {object[]} inits the `init` events of the output
 * @param {object[]} results the result events of the output
 */
function turnModels(inits, results) {
  const usage = results.flatMap(reportedModels);
  if (inits.length === 0) return { models: usage, source: "modelUsage" };
  const initModels = inits.map((event) => event.model);
  const [init] = initModels;
  if (
    initModels.length === 1 &&
    isModelId(init) &&
    usage.length === 1 &&
    isModelId(usage[0]) &&
    usage[0] !== init
  ) {
    return { models: usage, source: "modelUsage" };
  }
  const named = new Set(usage.filter(isModelId).map(baseModelId));
  if (named.size > 1 && !initModels.some((id) => isModelId(id) && named.has(baseModelId(id)))) {
    return { models: [], source: undefined };
  }
  return { models: initModels, source: "init" };
}

/**
 * Records the resolved model of a turn that ran, from one consistent source. The model is the one
 * `init` event names, or the one key of `modelUsage` when no `init` event exists (limit: ADR 0026,
 * exceptions: `turnModels`).
 * The record also names the source of a resolved model. It records unresolved unless the output
 * names exactly one valid session, and every result and `init` event names it.
 * @param {object} state role state; mutated
 * @param {unknown} parsed the parsed output: one result object, an array of events, or nothing
 * @param {string | null} requestedSessionId the session id the turn asked the CLI to resume
 * @param {((model: string | undefined) => void) | undefined} onInitModel receives the valid `init` model
 */
function recordTurnModel(state, parsed, requestedSessionId, onInitModel) {
  const events = Array.isArray(parsed) ? parsed : [parsed];
  const named = events.filter((event) => isJsonObject(event) && event.session_id !== undefined);
  const session = singleSessionId(named.map((event) => event.session_id)) ?? null;
  const results = (
    Array.isArray(parsed) ? events.filter((e) => e?.type === "result") : events
  ).filter(isJsonObject);
  const inits = events.filter(isInitEvent);
  const sourced =
    session &&
    results.length > 0 &&
    results.every((e) => asSessionId(e.session_id) === session) &&
    inits.every((e) => asSessionId(e.session_id) === session);
  onInitModel?.(
    sourced && inits.length === 1 && isModelId(inits[0].model) ? inits[0].model : undefined,
  );
  const evidence = sourced ? turnModels(inits, results) : { models: [], source: undefined };
  recordResolvedModel(state, evidence.models, requestedSessionId, sourced ? session : null);
  if (typeof state.resolvedModel === "string") {
    state.resolvedModelSource = evidence.source;
  } else {
    delete state.resolvedModelSource;
  }
}
