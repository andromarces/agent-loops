import { isJsonObject, parseJsonLines, tryParseJson } from "../lib/json.mjs";
import { redactEnvSecrets } from "../lib/redact.mjs";
import { exec } from "../lib/exec.mjs";
import { addContextLimit, addRemovalDeny, withoutOuterLimit } from "./opencode-context-limit.mjs";
import { StartupFileGuardError } from "../lib/startup-file-guard.mjs";
import { logDebug, logInfo, logWarn } from "../lib/log.mjs";
import {
  asSessionId,
  CAPACITY_STATUS,
  assertResumedSession,
  boundedDetail,
  byteLength,
  childRan,
  DETAIL_LIMIT,
  failedForAnotherReason,
  failureMessage as sharedFailureMessage,
  isNonEmptyString,
  isModelId,
  keepFailedSessionId,
  markCapacityFailure,
  markConnectionFailure,
  markContextLimit,
  markModelRefusal,
  markNoRouteFailure,
  markQuotaExhausted,
  markRateLimited,
  RATE_LIMIT_RETRY_BOUND_MS,
  recordResolvedModel,
  reportText,
  setResolvedModel,
  setUsageOrDelete,
  singleSessionId,
  throwIfCanceled,
  turnExecOptions,
} from "./shared.mjs";
import { joinTextParts, separateMessageTexts } from "./opencode-text.mjs";

// Bounds for a failure message, so a long provider message cannot reach the dispatch envelope or
// the state file. No part of stdout or stderr is allowed into the message: a stream
// carries model output, and stderr can carry a secret.
const NO_DETAIL = "no provider error event in the output";
const UNKNOWN_ERROR = "unknown error";

// opencode marks a provider capacity reply on these sourced signals.
// v0.0.0-dev-466 streams a provider overload as a `provider.internal` error whose structured
// `status` is the provider's HTTP status. A 529 is an overload, and a 503 states a temporary
// unavailability, so both are marked as capacity whatever the message says.
// v0.0.0-dev-973 streams a provider overload as a `provider.rate-limit` error with `status` 429
// and the provider error code `overloaded` in the structured response body. A plain rate limit
// carries another code, so it gets no transient class. A quota is a `provider.quota` event, which
// sets `quotaExhausted` instead.
const OVERLOAD_STATUS = 429;
const OVERLOAD_CODE = "overloaded";
// A 503 states a temporary unavailability. CAPACITY_STATUS is shared with the other adapters, so
// this status stays local to the OpenCode adapter (issue #2421).
const PROVIDER_UNAVAILABLE_STATUS = 503;

// opencode can also end a turn on a dropped provider connection (issue #2260). The fetch error
// carries the `ECONNRESET` code, and the message of a transport failure holds the reset form:
// `Transport: ECONNRESET: The socket connection was closed unexpectedly.`
const CONNECTION_RESET_TEXTS = ["ECONNRESET", "The socket connection was closed unexpectedly"];

// The pinned list is from anomalyco/opencode commit
// 933a2e313f92eb607d6c8bc4b294f20fe7b91a0f, packages/ai/src/provider-error.ts.
const CONTEXT_LIMIT_PATTERNS = [
  /prompt is too long/i,
  /input is too long for (?:the )?(?:requested|selected) model/i,
  /too large for the model'?s configured input limit/i,
  /input tokens exceeds? the model'?s? context limit/i,
  /exceeded this model context window limit/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
  /input token count.*exceeds the maximum/i,
  /number of input tokens exceeds maximum length/i,
  /tokens in request more than max tokens allowed/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /requested input length \d+ exceeds maximum input length/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
  /input(?: \(\d+ tokens\))? is longer than the model'?s context length/i,
  /exceeds the limit of \d+/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  /`inputs` tokens \+ `max_new_tokens` must be <= \d+/i,
  /context window exceeds limit/i,
  /context window exceeded/i,
  /exceeded model token limit/i,
  /context[_ ]length[_ ]exceeded/i,
  /context length is only \d+ tokens/i,
  /input length.*exceeds.*context length/i,
  /prompt (?:too long|exceeds max length|超长)/i,
  /too large for model with \d+ maximum context length/i,
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
  /model_context_window_exceeded/i,
  /range of input length should be/i,
  /too many tokens/i,
  /token limit exceeded/i,
];
const NO_BODY_OVERFLOW = /^4(?:00|13)\s*(status code)?\s*\(no body\)/i;
const CONTEXT_LIMIT_EXCLUSIONS = [
  /^(throttling error|service unavailable):/i,
  /rate limit/i,
  /too many requests/i,
  /\brequest size exceeds the limit of\b/i,
  /\brequest bodies must be at most\b/i,
  /max[_ ]tokens must be less than/i,
  /too many tokens(?: per day)?, please wait/i,
];
const MEDIA_LIMIT_CODES = new Set([
  "too_many_images",
  "too_many_videos",
  "too_many_pdfs",
  "too_many_audios",
]);
const MEDIA_LIMIT_PATTERNS = [
  /\btoo many (?:images?|pdfs?|videos?|audios?|media files?)\b(?!\s*(?:pages?|tokens?|pixels?|px|bytes?))/i,
  /\btoo much media\b/i,
  /\b(?:image|pdf|video|audio) count exceeds (?:the )?(?:max(?:imum)?|limit)\b/i,
  /\brequest contains \d+ (?:images?|pdfs?|videos?|audios?),?\s*exceeding (?:the )?(?:max(?:imum)?|limit)\b/i,
  /\b(?:total )?number of (?:the )?(?:input )?(?:images?|pdfs?|videos?|audios?)\b(?!\s*(?:pages?|tokens?|pixels?|px|bytes?)).{0,20}\bexceeds?\b.{0,25}\b(?:max(?:imum)?|limit)\b/i,
  /\bexceed(?:s|ed|ing) (?:the )?max(?:imum)? (?:allowed )?(?:number|count) of (?:images?|pdfs?|videos?|audios?)\b(?!\s*(?:pages?|tokens?|pixels?|px|bytes?))/i,
  /\bat most \d+ (?:new )?(?:image|pdf|video|audio)(?:s|\(s\))?\b(?!\s*(?:pixels?|px|mb|mib|kb|kib|gb|gib|bytes?|pages?|tokens?))/i,
  /\b(?:images?|pdfs?|videos?|audios?) exceed(?:s|ed)? the api limit\b/i,
  /\ba request may include (?:one|\d+) (?:images?|pdfs?|videos?|audios?)\b/i,
];
const PAYLOAD_TOO_LARGE_PATTERNS = [
  /request entity too large/i,
  /payload too large/i,
  /request too large/i,
  /\bdecoded body exceeds \d+ bytes\b/i,
  /\brequest bodies must be at most \d+(?:\.\d+)?\s*(?:b|bytes|kb|kib|mb|mib|gb|gib)\b/i,
  /\bmessage size \(\d+ bytes\) exceeds [\d.]+\s*mb limit\b/i,
  /\brequest body(?: is)? too large\b/i,
  /\brequest size exceeds the limit of\b/i,
  /\bexceeds the body size limit\b/i,
  /\brequest exceeds the maximum (?:size|number of bytes)\b/i,
  /\buse a smaller request size\b/i,
];

// The built-in plan agent can launch explore and general subagents through the `subagent`
// action. They inherit the session model, so a read-only turn spends the role model budget
// invisibly. Deny the action for the read-only turn only; see docs/reference/reviewer-safety.md.
// A top-level `permissions` allow resolves after the plan agent's own `edit` deny and cancels it,
// so deny `edit` here too. OpenCode applies this agent entry after the global, `OPENCODE_CONFIG`,
// and project layers, the `permission` object, its string shorthand, and that file's own entry for
// the same agent, so an operator allow in those layers cannot cancel either deny (ADR 0245). An
// administrator-managed configuration is assembled after it, where a per-agent allow for the same
// agent can restore the action, which ADR 0245 records as a known limit. Shell stays available for
// read-only commands such as `git diff`.
//
// The entry also denies `opencode_api`. `fetch` on `opencode:///api/` asserts that action, and its
// routes can create and prompt a session (ADR 0421).
const OPENCODE_GLOB_CHAR = /[*?[\]{}\\]/;
let warnedGrantMerge = false;
let warnedGrantPath = false;

function warnGrantMergeSkipped() {
  if (warnedGrantMerge) return;
  warnedGrantMerge = true;
  logWarn("opencode: excerpt read grant skipped; OPENCODE_CONFIG_CONTENT cannot be merged safely.");
}

function warnGrantPathSkipped() {
  if (warnedGrantPath) return;
  warnedGrantPath = true;
  logWarn("opencode: excerpt read grant skipped; the excerpt directory holds a pattern character.");
}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function mergeGrant(config, agentName, pattern) {
  config.agent ??= {};
  config.agent[agentName] ??= {};
  config.agent[agentName].permission ??= {};
  config.agent[agentName].permission.external_directory = {
    ...config.agent[agentName].permission.external_directory,
    [pattern]: "allow",
  };
}

function mergeOperatorGrant(parsed, agentName, pattern) {
  if (!isPlainObject(parsed)) return "unmergeable";
  if (parsed.agent !== undefined && !isPlainObject(parsed.agent)) return "unmergeable";
  parsed.agent ??= {};
  if (parsed.agent[agentName] !== undefined && !isPlainObject(parsed.agent[agentName])) {
    return "unmergeable";
  }
  parsed.agent[agentName] ??= {};
  const agent = parsed.agent[agentName];
  if (agent.permission !== undefined && !isPlainObject(agent.permission)) return "unmergeable";
  agent.permission ??= {};
  const permission = agent.permission;
  if (
    permission.external_directory !== undefined &&
    !isPlainObject(permission.external_directory)
  ) {
    return "unmergeable";
  }
  if (
    permission.external_directory !== undefined &&
    Object.hasOwn(permission.external_directory, pattern)
  ) {
    return permission.external_directory[pattern] === "allow" ? "already" : "unmergeable";
  }
  permission.external_directory = {
    ...permission.external_directory,
    [pattern]: "allow",
  };
  return "added";
}

const READONLY_CONFIG =
  '{"agent":{"plan":{"permission":{"edit":"deny","opencode_api":"deny","subagent":"deny"}}}}';

// For a worker turn of a `--worker-no-shell` run, the adapter passes `--agent build`.
// The same turn passes a runtime agent entry in `OPENCODE_CONFIG_CONTENT`. It denies `bash`,
// `subagent`, `opencode_session_create`, `opencode_session_prompt`, `opencode_worktree_create`,
// `automation_create`, `automation_update`, `automation_resume`, and `opencode_api` (ADR 0245, ADR
// 0259, ADR 0420, ADR 0421).
// `bash` is the config name of the shell action, and the deny removes the code-mode process entry.
//
// Delegated turns and automations can run outside this entry, so it denies those actions too (ADR
// 0250, ADR 0259). Worktree creation runs the project start command (ADR 0420). Worktree removal is
// not in the entry, because no permission rule denies it and keeps file edits. A private plugin
// removes the tool on a worker `build` turn (ADR 0426).
//
// `opencode_api` is the action of `fetch` on `opencode:///api/`, so the deny covers its read and
// write routes. An ordinary web `fetch` asserts `webfetch`, which this deny leaves alone (ADR 0421).
// ADR 0245 records the later rule assembly, and a managed allow for the same agent can restore a
// denied action.
//
// File read and edit tools and connector tools keep access on a worker turn. A read-only worker turn
// keeps the plan agent and adds the `edit` deny to the same list (ADR 0247, ADR 0404).
const READONLY_NO_SHELL_CONFIG =
  '{"agent":{"plan":{"permission":{"edit":"deny","bash":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","opencode_worktree_create":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';

const NO_SHELL_CONFIG =
  '{"agent":{"build":{"permission":{"bash":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","opencode_worktree_create":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';

// A `--worker-no-browser` worker turn denies the browser set in the runtime entry of the shell deny
// (ADR 0244, ADR 0250). `webfetch` fetches a URL, `websearch` searches the
// web, and `browser` governs the built-in browser namespace tools. The delegation actions are
// denied too: a subagent runs with its own permissions (ADR 0245), and a session created or
// prompted through the opencode session tools runs another agent with its own permissions; the
// live probe recorded a spawned plan session running `websearch` without those denies. Automation
// create, update, and resume are denied because an automation prompt can target another session or
// a new subagent; the probe recorded an automation prompt firing into a plan session that ran
// `websearch`.
//
// `opencode_api` is denied because its routes can do the same (ADR 0421). File read and edit tools,
// the shell unless `--worker-no-shell` also ran, and connector tools keep their access. A read-only
// worker probe keeps the plan agent and adds the browser denies to its entry.
const READONLY_NO_BROWSER_CONFIG =
  '{"agent":{"plan":{"permission":{"edit":"deny","webfetch":"deny","websearch":"deny","browser":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const NO_BROWSER_CONFIG =
  '{"agent":{"build":{"permission":{"webfetch":"deny","websearch":"deny","browser":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const READONLY_NO_SHELL_NO_BROWSER_CONFIG =
  '{"agent":{"plan":{"permission":{"edit":"deny","bash":"deny","webfetch":"deny","websearch":"deny","browser":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","opencode_worktree_create":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';
const NO_SHELL_NO_BROWSER_CONFIG =
  '{"agent":{"build":{"permission":{"bash":"deny","webfetch":"deny","websearch":"deny","browser":"deny","opencode_session_create":"deny","opencode_session_prompt":"deny","opencode_worktree_create":"deny","automation_create":"deny","automation_update":"deny","automation_resume":"deny","opencode_api":"deny","subagent":"deny"}}}}';

// A resource that covers every resource of an action.
const EVERY_RESOURCE = /^\*+(?: \*)?$/;
const RULE_EFFECTS = ["allow", "deny", "ask"];

function isStoredRule(rule) {
  return (
    isJsonObject(rule) &&
    typeof rule.action === "string" &&
    typeof rule.resource === "string" &&
    RULE_EFFECTS.includes(rule.effect)
  );
}

// The rule match of ADR 0425 decision 2.
function storedRulesExpose(rules, action) {
  let exposed = false;
  for (const rule of rules) {
    const pattern = rule.action
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")
      .replace(/ \.\*$/, "( .*)?");
    if (!new RegExp(`^${pattern}$`, "s").test(action)) continue;
    if (rule.effect !== "deny") exposed = true;
    else if (EVERY_RESOURCE.test(rule.resource)) exposed = false;
  }
  return exposed;
}

/**
 * Throws when the stored rules of a session refuse the resume for a `denied` action, or when the
 * read does not pass. ADR 0425 decisions 2 and 3 hold both rules. A missing session throws with
 * `sessionMissing` set (ADR 0430). Starts one process,
 * `opencode api get --standalone /api/session/<id>`, with the `launch` options of the model process.
 */
async function refuseStoredAllow(sessionId, denied, launch) {
  const refused = (reason) => new Error(`opencode did not resume session ${sessionId}: ${reason}`);
  let stdout;
  try {
    // `--standalone` keeps the read on a private server, as on the session export.
    ({ stdout } = await exec(
      "opencode",
      ["api", "get", "--standalone", `/api/session/${sessionId}`],
      launch,
    ));
  } catch (err) {
    throwIfCanceled(launch.signal, "opencode");
    const reply = tryParseJson(err?.stdout ?? "");
    // Only this reply asks for the first-turn rerun (ADR 0430).
    if (
      err?.exitCode === 1 &&
      !failedForAnotherReason(err) &&
      reply?._tag === "SessionNotFoundError" &&
      reply.sessionID === sessionId
    ) {
      throw Object.assign(new Error(`opencode has no session ${sessionId}.`), {
        sessionMissing: true,
      });
    }
    const cause = err?.timedOut ? "timeout" : `exit code ${err?.exitCode ?? "none"}`;
    const { timedOut, timeoutStartedAt, timeoutEndedAt } = err ?? {};
    throw Object.assign(
      refused(`the read of its stored permission rules failed (${cause}).`),
      timedOut && { timedOut, timeoutStartedAt, timeoutEndedAt },
    );
  }
  const data = tryParseJson(stdout)?.data;
  // OpenCode omits the field when the session holds no rule.
  const rules = data?.permissions === undefined ? [] : data.permissions;
  if (data?.id !== sessionId || !Array.isArray(rules) || !rules.every(isStoredRule)) {
    throw refused("its stored permission rules have an unknown shape.");
  }
  const allowed = denied.filter((action) => storedRulesExpose(rules, action));
  if (allowed.length > 0) {
    throw refused(
      `its stored permission rules allow ${allowed.join(", ")}, which this turn denies. Start a new run to use a session without them.`,
    );
  }
}

/**
 * The seconds that the turn deadline of `timeout` seconds leaves since `startedAt`. Throws the timeout
 * of the turn when the deadline has passed.
 */
function secondsLeft(sessionId, timeout, startedAt) {
  const left = Math.floor(timeout * 1000) - (Date.now() - startedAt);
  if (left > 0) return left / 1000;
  throw Object.assign(
    new Error(
      `opencode did not resume session ${sessionId}: the turn timeout passed before the model process could start.`,
    ),
    { timedOut: true, timeoutStartedAt: startedAt, timeoutEndedAt: startedAt + timeout * 1000 },
  );
}

/** True when a turn reads the stored session rules before the model process (ADR 0425 decision 1). */
export function readsStoredRules({ sessionId }, { readOnly, noShell, noBrowser }) {
  return Boolean(sessionId && (readOnly || noShell || noBrowser));
}

/**
 * Runs one opencode turn and returns the response text. Logs the effective model, or a line that
 * OpenCode selects its default when `state.model` is unset. A resume can first read the stored
 * rules (ADR 0425 decision 1), and a later `opencode session export <id>` can read the model that
 * ran. The export runs only when every stream event names one session, the requested one on a
 * resume. It also needs a message id on each stream part, at least one such id, no abort, and time
 * left on a bounded timeout (`exportedModels`).
 * Otherwise the model stays unresolved. Throws for a missing session id, an error event, or no
 * response text. Throws the cancel error when `options.signal` aborts.
 */
export async function runOpenCode(state, prompt, options = {}) {
  const { readOnly, noShell, noBrowser, timeout, signal, role, excerptDir, contextLimit } = options;
  const args = ["run", "--standalone", "--format", "json"];
  // A timeout or a cancel records the child's descendants before the signal and ends them after
  // the child settles (ADR 0239). A parent signal keeps the origin behavior. The export read keeps
  // its options.
  const execOptions = { ...turnExecOptions(options, prompt), turnEnd: true };

  // OpenCode opens its session in the inherited PWD when that variable is set, not in the process
  // working directory. A worker child inherits the operator shell's PWD, which names the main
  // checkout while `cwd` is the linked run work tree, so the session would start in the main work
  // tree.
  if (execOptions.cwd) {
    execOptions.env = { ...execOptions.env, PWD: execOptions.cwd };
  }

  // A nested run inherits the plugin entry of its outer run, which is not an operator value. The
  // override covers the turn process and the session export, and `undefined` removes the variable.
  const inheritedText = options.env?.OPENCODE_CONFIG_CONTENT ?? process.env.OPENCODE_CONFIG_CONTENT;
  const inlineText = withoutOuterLimit(inheritedText);
  const inlineEnv = inlineText !== inheritedText && { OPENCODE_CONFIG_CONTENT: inlineText };
  if (inlineEnv) {
    execOptions.env = { ...execOptions.env, ...inlineEnv };
  }

  if (state.sessionId) {
    args.push("--session", state.sessionId);
  }

  let configText = null;
  if (readOnly) {
    args.push("--agent", "plan");
    configText =
      noShell && noBrowser
        ? READONLY_NO_SHELL_NO_BROWSER_CONFIG
        : noShell
          ? READONLY_NO_SHELL_CONFIG
          : noBrowser
            ? READONLY_NO_BROWSER_CONFIG
            : READONLY_CONFIG;
  } else if (noShell || noBrowser) {
    // A reviewer turn passes `readOnly`, so the branch above gives it `READONLY_CONFIG`, with its
    // `edit`, `opencode_api`, and `subagent` denies. It receives neither worker policy (ADR 0243).
    // Each worker-only flag reaches a worker turn only, and the two policies merge into one runtime
    // agent entry (ADR 0244, ADR 0250).
    args.push("--agent", "build");
    configText =
      noShell && noBrowser
        ? NO_SHELL_NO_BROWSER_CONFIG
        : noShell
          ? NO_SHELL_CONFIG
          : NO_BROWSER_CONFIG;
  }
  // Read before the excerpt grant merge, which can carry the denies of an operator config. ADR 0425
  // decision 2 names the denied actions.
  const denied =
    configText === null
      ? []
      : Object.keys(JSON.parse(configText).agent[readOnly ? "plan" : "build"].permission).map(
          (action) => (action === "bash" ? "shell" : action),
        );
  if (excerptDir) {
    const normalizedDir = /^[A-Za-z]:[\\/]/.test(excerptDir)
      ? excerptDir.replaceAll("\\", "/")
      : String(excerptDir);
    const pattern = `${normalizedDir}/**`;
    if (OPENCODE_GLOB_CHAR.test(normalizedDir)) {
      warnGrantPathSkipped();
    } else if (configText !== null) {
      const config = JSON.parse(configText);
      mergeGrant(config, readOnly ? "plan" : "build", pattern);
      configText = JSON.stringify(config);
    } else {
      // known-limit: a custom default agent keeps its own policy, which can deny the excerpt read.
      if (inlineText === undefined) {
        const config = { agent: {} };
        mergeGrant(config, "build", pattern);
        configText = JSON.stringify(config);
      } else {
        let parsed = null;
        try {
          parsed = JSON.parse(inlineText);
        } catch {
          parsed = null;
        }
        const merged =
          parsed === null ? "unmergeable" : mergeOperatorGrant(parsed, "build", pattern);
        if (merged === "added") configText = JSON.stringify(parsed);
        else if (merged === "already") configText = null;
        else {
          warnGrantMergeSkipped();
          configText = null;
        }
      }
    }
  }
  // A no-shell `build` turn also loads the worktree removal deny (ADR 0426). The `plan` agent of a
  // read-only turn denies `edit`, which already removes the tool. After a failed directory creation,
  // `TMPDIR` can name a directory of the caller, which the turn does not own.
  if (noShell && !readOnly) {
    const turnDir = options.tmpdirNotCreated ? undefined : execOptions.env?.TMPDIR;
    configText = await addRemovalDeny(configText, turnDir);
  }
  if (configText !== null) {
    execOptions.env = { ...execOptions.env, OPENCODE_CONFIG_CONTENT: configText };
  }

  // Argument validation rejects an effort without a model; this guards a direct adapter call.
  if (state.effort && !state.model) {
    throw new Error(`opencode effort requires ${role ? `--${role}-model` : "an explicit model"}.`);
  }

  // state holds the requested model and effort, so null means the caller named nothing.
  if (state.model) {
    const resolved = state.effort ? `${state.model}#${state.effort}` : state.model;
    logInfo(`opencode effective model: ${resolved}`);
    args.push("--model", resolved);
  } else {
    // No --model: OpenCode selects its own default, which the JSON stream does not name.
    logInfo(
      "opencode model: OpenCode selects its CLI default; the session export records the model that ran.",
    );
  }

  // With a context limit, the turn process loads one plugin from its turn `TMPDIR`. The removal of
  // a private directory also removes the plugin (ADR 0414).
  const limited = contextLimit
    ? await addContextLimit(configText ?? inlineText, contextLimit.tokens, execOptions.env?.TMPDIR)
    : null;
  if (limited !== null) {
    execOptions.env = { ...execOptions.env, OPENCODE_CONFIG_CONTENT: limited };
  }

  const requestedSessionId = state.sessionId;
  // The turn deadline starts here, for a rule read, the model process, and the export.
  const startedAt = Date.now();
  let modelTimeout = timeout;
  if (readsStoredRules(state, options)) {
    try {
      const { input: _input, ...launch } = execOptions;
      await refuseStoredAllow(state.sessionId, denied, launch);
      throwIfCanceled(signal, "opencode");
      if (timeout > 0) secondsLeft(state.sessionId, timeout, startedAt);
      // Counts the prompt (ADR 0425 decision 8).
      await options.onPromptStart?.();
      // The compare after the prompt count (ADR 0425 decision 7).
      const check = await options.checkStartupFiles?.(role);
      if (check?.refused) throw new StartupFileGuardError(check.error);
      throwIfCanceled(signal, "opencode");
      if (timeout > 0) modelTimeout = secondsLeft(state.sessionId, timeout, startedAt);
    } catch (err) {
      // No model process started (ADR 0425 decision 8).
      throw Object.assign(err, { promptNotSent: true });
    }
  }
  let pendingLine = "";
  let rateLimitResetAt = null;
  const onStdoutData = (chunk) => {
    pendingLine += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    for (;;) {
      const newline = pendingLine.indexOf("\n");
      if (newline === -1) return false;
      const line = pendingLine.slice(0, newline);
      pendingLine = pendingLine.slice(newline + 1);
      const resetAt = openCodeRateLimitResetAt(line, Date.now());
      if (resetAt !== null) {
        rateLimitResetAt = resetAt;
        return true;
      }
    }
  };
  execOptions.onStdoutData = onStdoutData;
  let stdout;
  try {
    ({ stdout } = await exec("opencode", args, { ...execOptions, timeout: modelTimeout }));
  } catch (err) {
    const events = parseJsonLines(err?.stdout ?? "");
    // The failed stream names no model and the export is not read after a failure, so a turn that
    // ran is unresolved (ADR 0026).
    if (childRan(err)) setResolvedModel(state, []);
    // A non-zero exit, a timeout, or a cancel can still carry completed-step usage and the session
    // id. Expose both, then rethrow.
    setUsage(state, events);
    keepFailedSessionId(state, firstSessionId(events));
    // The stream carries model output and stderr can carry a secret, and `logDebug` writes to
    // stdout in the loop CLI, where a caller can persist it. The debug line therefore carries the
    // exit code and the byte counts only, and the full text stays on the error for a caller that
    // asks for it.
    logDebug(
      `opencode exited with code ${err?.exitCode ?? "none"}: ${byteLength(err?.stdout)} stdout bytes, ${byteLength(err?.stderr)} stderr bytes`,
    );

    const failure = err instanceof Error ? err : new Error(String(err));
    if (failure.streamEnded === true && rateLimitResetAt !== null) {
      failure.message = rateLimitMessage(state.model, rateLimitResetAt);
      markRateLimited(failure, rateLimitResetAt);
      throw failure;
    }
    failure.message = failureMessage(err, events, timeout);
    flagTerminalFailure(failure, events, state.model);
    throw failure;
  }

  // Every read below names a field of the event, so a line that parsed to another JSON value, such
  // as the `null` of a diagnostic line, is dropped first: reading it would throw a TypeError that
  // replaces the adapter error.
  const events = parseJsonLines(stdout).filter(isJsonObject);

  // Once the child has exited, an aborted signal at any point before this function returns ends the
  // turn as a cancel that landed while the child ran: the same fixed cancel error, the session id and
  // usage kept, and the model unresolved. One check covers every return path below, the early and the
  // validation throws and the export, and the error of a failed path never replaces the cancel.
  try {
    const text = await settleTurn(state, events, {
      requestedSessionId,
      execOptions,
      inlineEnv,
      startedAt,
      separateMessages: options.separateMessages === true,
      checkStartupFiles: options.checkStartupFiles,
    });
    if (!signal?.aborted) return text;
  } catch (err) {
    if (!signal?.aborted) throw err;
  }
  setResolvedModel(state, []);
  setUsage(state, events);
  keepFailedSessionId(state, firstSessionId(events));
  throwIfCanceled(signal, "opencode");
}

/** True when the text events hold more than one part with no valid message id. */
function hasMultipleUnidentifiedParts(events) {
  return events.filter((event) => !isNonEmptyString(event.part?.messageID)).length > 1;
}

function firstSessionId(events) {
  return events.map((event) => event?.sessionID).find(Boolean);
}

// OpenCode handles a shutdown signal itself and then exits with one of these codes, so such a turn
// ended on a signal.
const SHUTDOWN_EXIT_CODES = new Set([130, 143]);

/**
 * Marks a failed turn by the class of its terminal failure: an exhausted quota, a context limit, a
 * provider overload, a dropped provider connection, a go-active free-limit reply, a missing route,
 * or a retired model. A `provider.quota` event decides by its type alone and comes first, because
 * the later classes can match its message or body. On a shutdown exit it sets no class.
 * The terminal failure is the last `error` event of the stream, so an earlier mark followed by
 * another error never applies. A truncated final line is dropped by the line reader, so an earlier
 * event stays decisive. A connection, no-route, or retirement mark also needs exit code 1, the exit
 * code of the captured failure: OpenCode writes the same socket-closure text when it handles a
 * shutdown signal and exits 130, and that turn is not a reset.
 * A go-active reply is capacity when its retryAfterMs is bounded, and otherwise a refusal of the
 * configured model, because the reply names no model.
 * @param {unknown} err the error the adapter throws
 * @param {object[]} events the parsed stream events, in order
 * @param {string | null | undefined} configuredModel the model configured for the turn
 */
function flagTerminalFailure(err, events, configuredModel) {
  const terminal = events.findLast((event) => event?.type === "error");
  const error = terminal?.error;
  if (isJsonObject(error) && error.type === "provider.quota") {
    if (!SHUTDOWN_EXIT_CODES.has(err?.exitCode)) {
      markQuotaExhausted(err);
    }
  } else if (isContextLimitError(error)) {
    markContextLimit(err);
  } else if (isCapacityError(error)) {
    markCapacityFailure(err);
  } else if (err?.exitCode === 1 && isConnectionReset(error)) {
    markConnectionFailure(err);
  } else if (isGoActiveError(error)) {
    if (isBoundedRetry(goActiveRetryAfterMs(error))) {
      markCapacityFailure(err);
    } else if (err?.exitCode === 1 && configuredModel) {
      markModelRefusal(err, configuredModel);
    }
  } else if (err?.exitCode === 1) {
    if (isNoRouteError(error)) {
      markNoRouteFailure(err);
    } else {
      const refusedModel = refusedModelFromError(error);
      if (refusedModel !== undefined) {
        markModelRefusal(err, refusedModel);
      }
    }
  }
}

/** Returns the ISO reset time of a long rate-limit retry line, or null. */
export function openCodeRateLimitResetAt(line, now) {
  const event = tryParseJson(line.trim());
  if (!isJsonObject(event) || event.type !== "retry") return null;
  const error = event.error;
  if (!isJsonObject(error)) return null;
  if (error.type !== "provider.rate-limit" || error.status !== 429) return null;
  const wait = error.retryAfterMs;
  if (typeof wait !== "number" || !Number.isFinite(wait) || wait <= RATE_LIMIT_RETRY_BOUND_MS) {
    return null;
  }
  const time = now + wait;
  if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) return null;
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  return /^\d{4}-/.test(iso) ? iso : null;
}

function rateLimitMessage(model, resetAt) {
  const label = typeof model === "string" && model !== "" ? model : "the CLI default";
  return `opencode rate limit on model ${label}: resets at ${resetAt}.`;
}

/** True when a terminal opencode error is the 429 free-limit reply. */
function isGoActiveError(error) {
  return (
    isJsonObject(error) && error.type === "provider.go-active" && error.status === OVERLOAD_STATUS
  );
}

/** True when a terminal opencode error reports that the provider has no route to the model. */
function isNoRouteError(error) {
  return isJsonObject(error) && error.type === "provider.no-route";
}

/**
 * Reads retryAfterMs from the first container that holds it: the error object, its data, its
 * nested data.error, the JSON response body, or the body's error. A present but invalid value
 * decides too, so a later container is never a fallback.
 * @param {Record<string, unknown>} error the `error` field of the terminal event
 */
function goActiveRetryAfterMs(error) {
  const responseBody = error.response?.body;
  const body = typeof responseBody === "string" ? tryParseJson(responseBody) : undefined;
  for (const container of [error, error.data, error.data?.error, body, body?.error]) {
    if (isJsonObject(container) && Object.hasOwn(container, "retryAfterMs")) {
      return container.retryAfterMs;
    }
  }
  return undefined;
}

/** True when a retryAfterMs value is a finite wait from 0 through the five-minute bound. */
function isBoundedRetry(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= RATE_LIMIT_RETRY_BOUND_MS
  );
}

// A retirement names the deprecated model in an anchored message, with ModelDeprecated in the
// message or in a structured code or type field.
const MODEL_DEPRECATED_MESSAGE = /^Model (\S+) has been deprecated\. Use (\S+) instead\.$/;
const MODEL_DEPRECATED_PREFIX = "ModelDeprecated: ";

function refusedModelFromError(error) {
  if (!isJsonObject(error)) {
    return undefined;
  }
  const message = typeof error.message === "string" ? error.message : "";
  const prefixed = message.startsWith(MODEL_DEPRECATED_PREFIX);
  const named =
    prefixed ||
    message.includes("ModelDeprecated") ||
    error.code === "ModelDeprecated" ||
    error.type === "ModelDeprecated" ||
    openCodeErrorCodes(error).includes("ModelDeprecated");
  if (!named) {
    return undefined;
  }
  const body = prefixed ? message.slice(MODEL_DEPRECATED_PREFIX.length) : message;
  const match = MODEL_DEPRECATED_MESSAGE.exec(body);
  return match && isModelId(match[1]) ? match[1] : undefined;
}

/** True when a terminal opencode error takes the cited context-overflow branch. */
function isContextLimitError(error) {
  if (!isJsonObject(error)) {
    return false;
  }
  const status = typeof error.status === "number" ? error.status : undefined;
  if (status === 429) {
    return false;
  }
  if (typeof error.type === "string" && /rate[-_]?limit/i.test(error.type)) {
    return false;
  }
  const codes = openCodeErrorCodes(error).map((code) => code.toLowerCase());
  if (
    codes.some(
      (code) =>
        code === "throttlingexception" ||
        code.includes("rate_limit") ||
        code === "too_many_requests",
    )
  ) {
    return false;
  }
  const message = typeof error.message === "string" ? error.message : "";
  const body = typeof error.response?.body === "string" ? error.response.body : "";
  const text = [message, body].filter((value) => value.length > 0).join("\n");
  const clientScoped = status === undefined || (status >= 400 && status < 500);
  const mediaStatus = status === undefined || status === 400 || status === 413 || status === 422;
  if (
    mediaStatus &&
    !codes.includes("throttlingexception") &&
    (codes.some((code) => MEDIA_LIMIT_CODES.has(code)) ||
      MEDIA_LIMIT_PATTERNS.some((pattern) => pattern.test(text)))
  ) {
    return false;
  }
  if (
    status !== 429 &&
    !codes.includes("throttlingexception") &&
    (codes.includes("request_too_large") ||
      codes.includes("user_request_timeout") ||
      PAYLOAD_TOO_LARGE_PATTERNS.some((pattern) => pattern.test(text)))
  ) {
    return false;
  }
  if (
    clientScoped &&
    (codes.includes("context_length_exceeded") ||
      codes.includes("model_context_window_exceeded") ||
      NO_BODY_OVERFLOW.test(message) ||
      (status !== 429 &&
        !codes.includes("throttlingexception") &&
        !CONTEXT_LIMIT_EXCLUSIONS.some((pattern) => pattern.test(text)) &&
        CONTEXT_LIMIT_PATTERNS.some((pattern) => pattern.test(text))))
  ) {
    return true;
  }
  return false;
}

/** Provider error codes that the structured error object and response body name. */
function openCodeErrorCodes(error) {
  const codes = [];
  const body = typeof error.response?.body === "string" ? tryParseJson(error.response.body) : null;
  for (const value of [
    error.code,
    error.data?.code,
    error.data?.error?.code,
    body?.error?.code,
    body?.code,
    body?.__type,
    body?.exception?.type,
    body?.headers?.[":exception-type"]?.value,
    error.http?.headers?.["x-amzn-errortype"],
  ]) {
    if (typeof value === "string") {
      codes.push(value);
    }
  }
  const gateway = /^[^:\n]+: \[([A-Za-z0-9_.-]+)\]/.exec(
    typeof error.message === "string" ? error.message : "",
  )?.[1];
  if (gateway) {
    codes.push(gateway);
  }
  return codes;
}

/**
 * True when a terminal opencode error event is a reset of the provider connection: a structured
 * `ECONNRESET` code or name, or a message that holds the reset form `ECONNRESET` or
 * `The socket connection was closed unexpectedly`. Any other error is a real fault or a quota,
 * which a retry does not fix.
 * @param {unknown} error the `error` field of the terminal event
 */
function isConnectionReset(error) {
  if (!isJsonObject(error)) {
    return false;
  }
  if (error.code === "ECONNRESET" || error.name === "ECONNRESET") {
    return true;
  }
  const message = typeof error.message === "string" ? error.message : "";
  return CONNECTION_RESET_TEXTS.some((text) => message.includes(text));
}

/**
 * True when a terminal opencode error event is a sourced provider capacity reply: a
 * `provider.internal` 529 or 503, or a `provider.rate-limit` 429 whose JSON response body carries
 * the provider error code `overloaded`. A 503 states a temporary unavailability, so its message
 * does not decide, even when it names authentication. Any other type, status, or code is a real
 * fault or a quota, which a retry does not fix.
 * @param {unknown} error the `error` field of the terminal event
 */
function isCapacityError(error) {
  if (!isJsonObject(error)) {
    return false;
  }
  if (
    error.type === "provider.internal" &&
    (error.status === CAPACITY_STATUS || error.status === PROVIDER_UNAVAILABLE_STATUS)
  ) {
    return true;
  }
  return (
    error.type === "provider.rate-limit" &&
    error.status === OVERLOAD_STATUS &&
    providerErrorCode(error) === OVERLOAD_CODE
  );
}

/**
 * Returns the provider error code from the structured response body of an opencode error event, or
 * `undefined` when the event carries no body or the body is not the documented JSON object.
 * @param {Record<string, unknown>} error the `error` field of the terminal event
 */
function providerErrorCode(error) {
  const body = error.response?.body;
  if (typeof body !== "string") {
    return undefined;
  }
  const code = tryParseJson(body)?.error?.code;
  return typeof code === "string" ? code : undefined;
}

/** Validates the stream of a turn whose child exited 0, records its session, usage, and model, and returns its text. */
async function settleTurn(
  state,
  events,
  {
    requestedSessionId,
    execOptions,
    inlineEnv,
    startedAt,
    separateMessages = false,
    checkStartupFiles,
  },
) {
  // Select the first truthy id, so an empty id is skipped, then require it to be a non-empty
  // string: a later valid id never rescues a truthy invalid or mismatched first one.
  const sessionId = asSessionId(firstSessionId(events));

  // Unresolved until the turn has passed every check below, so a turn that fails one records `null`
  // and never reads the export.
  setResolvedModel(state, []);

  if (!sessionId) {
    throw new Error("opencode did not return a session ID.");
  }

  assertResumedSession("opencode", "session", requestedSessionId, sessionId);

  state.sessionId = sessionId;

  // Record usage before the error check so a turn that failed after completing steps still reports
  // what it spent, matching the Claude adapter and the runtime's error invocation event.
  setUsage(state, events);

  // Defense-in-depth: if the CLI ever exits 0 with an error event, surface its detail instead of
  // falling through to the missing-text error. The session is recorded first, as it is on any turn.
  // The detail is the last well-formed one, described and capped as on the non-zero path, so a long
  // provider message cannot reach the envelope here either.
  const errorDetail = lastErrorDetail(events);

  if (errorDetail || events.some((event) => event.type === "error")) {
    const failure = new Error(`opencode returned an error event: ${errorDetail || UNKNOWN_ERROR}`);
    flagTerminalFailure(failure, events, state.model);
    throw failure;
  }

  const textEvents = events.filter(
    (event) => event.type === "text" && typeof event.part?.text === "string",
  );
  if (separateMessages) state.assistantMessages = separateMessageTexts(textEvents);
  const text = separateMessages ? state.assistantMessages.join("\n") : joinTextParts(textEvents);
  if (hasMultipleUnidentifiedParts(textEvents)) {
    state.multiPartUnidentified = true;
  }

  if (!text.trim()) {
    throw new Error("opencode did not return response text.");
  }

  // The export reads only the session that every stream event confirms and the role keeps.
  const confirmedId = streamSession(events);
  const kept = confirmedId && (!requestedSessionId || confirmedId === requestedSessionId);
  const exported = kept
    ? await exportedModels(
        confirmedId,
        events,
        execOptions,
        startedAt,
        checkStartupFiles,
        inlineEnv,
      )
    : { models: [], compacted: false, unknown: true };
  recordResolvedModel(state, exported.models, requestedSessionId, confirmedId);
  if (exported.compacted) state.conversationCompacted = true;
  if (exported.unknown) state.compactionUnknown = true;

  return reportText(text);
}

/**
 * Returns the one session id that every stream event names, or undefined. Each event must carry a
 * valid `sessionID`, and a part that carries one must name the same id, so a partial or mixed
 * stream never ties the export to a guessed session.
 */
function streamSession(events) {
  const values = [];
  for (const event of events) {
    values.push(event.sessionID);
    const part = event.part?.sessionID;
    if (part !== undefined) values.push(part);
  }
  return singleSessionId(values);
}

/**
 * Reads the `provider/model` of each streamed assistant message from
 * `opencode session export <id>`, because no stream event names the model. The export holds the
 * whole session, so only the messages whose id the stream names count. A streamed message that the
 * export lacks, or whose model is malformed or holds a secret environment value (ADR 0017),
 * contributes `undefined`, which makes the turn unresolved. An empty list, a failed or timed-out
 * export, a spent timeout, or output that is not JSON also makes it unresolved. So does a stream
 * part with no valid message id, and an export with a message that has no valid id or a repeated
 * id, because neither side then proves which assistant message belongs to the turn.
 * It also returns `compacted`, true when the export holds a `compaction` message created in this
 * turn (ADR 0383). `unknown` is true when the export does not prove that it holds every message of
 * this turn, so the compaction check did not complete. No failure of the export reaches the caller, because its output can hold session
 * content. Only the model values and the two compaction flags leave this function. `runOpenCode`
 * ends the turn as canceled when the signal is aborted, whatever this function returned.
 * known-limit: the export prints the whole session, so a long session enlarges the buffered output.
 * @param {number} startedAt `Date.now()` at the start of the invocation
 */
async function exportedModels(
  sessionId,
  events,
  { cwd, timeout, signal, role },
  startedAt,
  checkStartupFiles,
  inlineEnv,
) {
  const none = { models: [], compacted: false, unknown: true };
  const ids = new Set();
  for (const { part } of events) {
    if (part === undefined) continue;
    if (!isJsonObject(part) || !isNonEmptyString(part.messageID)) return none;
    ids.add(part.messageID);
  }
  if (ids.size === 0) return none;
  if (signal?.aborted) return none;
  if (typeof checkStartupFiles === "function") {
    try {
      const check = await checkStartupFiles();
      if (check?.refused) {
        logWarn(`opencode: skipping session export because startup files changed: ${check.error}`);
        return none;
      }
    } catch (err) {
      logWarn(
        `opencode: skipping session export because the startup file check failed: ${err?.message ?? err}`,
      );
      return none;
    }
  }
  const bounded = typeof timeout === "number" && timeout > 0;
  const remaining = bounded ? timeout - (Date.now() - startedAt) / 1000 : undefined;
  if (bounded && remaining <= 0) return none;
  let messages;
  try {
    // `--standalone` keeps the export on a private server. Without it the export starts the shared
    // background service, and that `opencode serve --service` process outlives the turn (issue #1992).
    const { stdout } = await exec("opencode", ["session", "export", "--standalone", sessionId], {
      cwd,
      timeout: remaining,
      signal,
      role,
      ...(inlineEnv && { env: inlineEnv }),
    });
    messages = JSON.parse(stdout)?.messages;
  } catch {
    return none;
  }
  if (!Array.isArray(messages)) return none;
  let compacted = false;
  for (const message of messages) {
    if (
      isJsonObject(message) &&
      message.type === "compaction" &&
      typeof message.time?.created === "number" &&
      message.time.created >= startedAt
    ) {
      compacted = true;
    }
  }
  const byId = new Map();
  for (const message of messages) {
    if (!isJsonObject(message) || !isNonEmptyString(message.id) || byId.has(message.id)) {
      return { models: [], compacted, unknown: true };
    }
    byId.set(message.id, message);
  }
  const models = [...ids].map((id) => {
    const message = byId.get(id);
    const model = message?.type === "assistant" ? message.model : undefined;
    if (
      !isJsonObject(model) ||
      !isNonEmptyString(model.providerID) ||
      !isNonEmptyString(model.id)
    ) {
      return undefined;
    }
    const value = `${model.providerID}/${model.id}`;
    return redactEnvSecrets(value) === value ? value : undefined;
  });
  // An export without a message of this turn is cut short or stale.
  const unknown = [...ids].some((id) => !byId.has(id));
  return { models, compacted, unknown };
}

/**
 * Sets `state.usage` from the `step_finish` parts of the stream, or removes it when the stream
 * carries none. Each completed step emits one `step_finish` part with `tokens` and `cost`, so
 * both fields sum across steps. No stream event names the model, so `models` is omitted. The read runs
 * before the failure message on the non-zero path, so it drops any value that is not a count
 * rather than letting a malformed one throw and cost the caller its exit code.
 */
function setUsage(state, events) {
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  let cost = 0;
  let hasTokens = false;
  let hasCost = false;
  let lastTokens;

  for (const event of events) {
    // A line can parse to a non-event value, such as the `null` of a diagnostic line, so the type
    // read must survive it.
    if (event?.type !== "step_finish") {
      continue;
    }

    const part = event.part ?? {};

    if (part.tokens && typeof part.tokens === "object") {
      hasTokens = true;
      lastTokens = part.tokens;
      tokens.input += usageNumber(part.tokens.input);
      tokens.output += usageNumber(part.tokens.output);
      tokens.reasoning += usageNumber(part.tokens.reasoning);
      tokens.cache.read += usageNumber(part.tokens.cache?.read);
      tokens.cache.write += usageNumber(part.tokens.cache?.write);
    }

    if (isUsageNumber(part.cost)) {
      hasCost = true;
      cost += part.cost;
    }
  }

  const contextTokens = currentContextTokens(lastTokens);
  if (contextTokens === null) {
    delete state.contextTokens;
  } else {
    state.contextTokens = contextTokens;
  }

  // Two large finite values can sum to Infinity, which is not a count, so each total is dropped the
  // same way a malformed input value is.
  if (hasTokens) {
    tokens.input = usageNumber(tokens.input);
    tokens.output = usageNumber(tokens.output);
    tokens.reasoning = usageNumber(tokens.reasoning);
    tokens.cache.read = usageNumber(tokens.cache.read);
    tokens.cache.write = usageNumber(tokens.cache.write);
  }

  const usage = {};
  if (hasTokens) usage.mainLoop = tokens;
  if (hasCost && isUsageNumber(cost)) usage.totalCostUsd = cost;

  setUsageOrDelete(state, Object.keys(usage).length > 0 ? usage : undefined);
}

/**
 * Builds the message for a failed turn. Only an ordinary non-zero exit reads the stream: a signal,
 * a timeout, and a spawn failure are reported as themselves, because the output a killed process
 * left behind names a provider error that is not why the turn died.
 */
function failureMessage(err, events, timeout) {
  return sharedFailureMessage({
    agent: "opencode",
    err,
    timeout,
    detail: lastErrorDetail(events),
    noDetail: NO_DETAIL,
  });
}

function isUsageNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Current context size of the last completed step, or null when it names no token count. */
function currentContextTokens(tokens) {
  if (!tokens || typeof tokens !== "object") {
    return null;
  }
  const values = [tokens.input, tokens.cache?.read, tokens.cache?.write];
  const counts = values.filter(isUsageNumber);
  if (counts.length === 0) {
    return null;
  }
  return counts.reduce((sum, value) => sum + value, 0);
}

function usageNumber(value) {
  return isUsageNumber(value) ? value : 0;
}

/**
 * Returns the described detail of the last well-formed `error` event, or an empty string when the
 * stream names none. A payload this adapter cannot read contributes no detail, and a non-object
 * line is not an event at all, so neither reaches the message.
 */
function lastErrorDetail(events) {
  const event = events.findLast(
    (entry) => entry?.type === "error" && providerDetail(entry.error) !== "",
  );
  return event ? providerDetail(event.error) : "";
}

/**
 * Returns the described detail of a provider error object, or an empty string when the object is
 * not one this adapter can read. Only the string fields and a string or number status reach
 * the format, so it cannot throw on the payload, and a field of any other type is a malformed
 * detail rather than a coerced one.
 */
function providerDetail(error) {
  if (!isJsonObject(error)) {
    return "";
  }

  const type = typeof error.type === "string" ? error.type : "";
  const message = typeof error.message === "string" ? error.message : "";
  const status =
    typeof error.status === "number" || typeof error.status === "string" ? error.status : undefined;

  if (!type && !message) {
    return "";
  }

  const detail = [type, message].filter(Boolean).join(": ");
  return boundedDetail(
    status === undefined ? detail : `${detail} (status ${status})`,
    DETAIL_LIMIT,
  );
}
