import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isJsonObject, parseJsonLines } from "../lib/json.mjs";
import { exec } from "../lib/exec.mjs";
import { logWarn } from "../lib/log.mjs";
import { recordRunWarning, runWarningRecorded } from "../lib/run-warnings.mjs";
import { withTurnTmpdir } from "../lib/turn-tmpdir.mjs";
import { findCodexRollout, rolloutCompactedThisTurn } from "./compaction.mjs";
import {
  asSessionId,
  assertResumedSession,
  boundedDetail,
  byteLength,
  childRan,
  closingText,
  DETAIL_LIMIT,
  failedForAnotherReason,
  failureMessage as sharedFailureMessage,
  flagMissingSession,
  isModelId,
  keepFailedSessionId,
  markCapacityFailure,
  markContextLimit,
  markModelRefusal,
  markProviderSafetyRefusal,
  setMainLoopUsage,
  turnExecOptions,
} from "./shared.mjs";

// Codex prints exactly this on stderr, exit 1, when `exec resume` names a thread it has no rollout for.
const missingSession = (id) =>
  `Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)`;

// Codex reports this model capacity reply in an `error` event and a `turn.failed` event.
const CAPACITY_MESSAGE = "Selected model is at capacity. Please try a different model.";

// Codex reports this provider safety refusal in a terminal `error` or `turn.failed` event.
const SAFETY_REFUSAL = "This content was flagged for possible cybersecurity risk";

// Codex reports a model it refuses in a `turn.failed` event, for example
// `The 'gpt-6.1' model is not supported when using Codex with a ChatGPT account.`
const MODEL_REFUSAL = /\bThe '([^']+)' model is not supported\b/;

// Codex reports context overflow as the ApiError display `context window exceeded` and as the
// provider code `context_length_exceeded` (codex-api/src/error.rs, 0.178.0-alpha.5).
const CONTEXT_LIMIT = /context_length_exceeded|context window exceeded|exceeds the context window/i;

// A failed Codex turn reports the exit cause and the last failure message only. It never reports
// the stream, so command output cannot reach the envelope or the state file. The
// detail is bounded to 500 characters including the ellipsis, and the whole message stays under 700.
const NO_DETAIL = "no Codex error event in the output";

/**
 * Returns the message of the last `error` or `turn.failed` event, or an empty string. That event
 * decides the capacity mark and the reported detail, so both read it here.
 */
function terminalFailureMessage(events) {
  const terminal = events.findLast(
    (event) => event?.type === "error" || event?.type === "turn.failed",
  );
  const message = terminal?.type === "error" ? terminal.message : terminal?.error?.message;
  return typeof message === "string" ? message : "";
}

/**
 * Marks a failed turn whose terminal failure is the model capacity reply, so a parent can tell the
 * transient failure from a reviewer fault without reading the error text. The terminal failure is
 * the last `error` or `turn.failed` event of the stream, so an earlier capacity event followed by
 * another cause is never marked. A timeout, cancel, or signal ends the turn for another reason, so
 * it is never marked either.
 */
function flagCapacityFailure(err, events) {
  if (terminalFailureMessage(events) === CAPACITY_MESSAGE) {
    markCapacityFailure(err);
  }
}

/**
 * Marks a failed turn whose terminal failure is the provider safety refusal with its own class, so a
 * parent asks about a reworded prompt instead of resending the same one. The class is never
 * `transient`. A timeout, cancel, or signal ends the turn for another reason, so it is never marked.
 */
function flagSafetyRefusal(err, events) {
  if (terminalFailureMessage(events).includes(SAFETY_REFUSAL)) {
    markProviderSafetyRefusal(err);
  }
}

/**
 * Marks a failed turn whose terminal failure is a model refusal with the refused model, so the
 * parent can replace it with `role set-model` without reading the error text. A timeout, cancel,
 * or signal ends the turn for another reason, so it is never marked.
 */
function flagModelRefusal(err, events) {
  if (failedForAnotherReason(err)) {
    return;
  }
  const model = MODEL_REFUSAL.exec(terminalFailureMessage(events))?.[1];
  if (isModelId(model)) {
    markModelRefusal(err, model);
  }
}

/** Marks a failed turn whose terminal failure reports a context-window overflow. */
function flagContextLimit(err, events) {
  if (CONTEXT_LIMIT.test(terminalFailureMessage(events))) {
    markContextLimit(err);
  }
}

/**
 * Builds the message for a failed turn. A killed, timed-out, or cut turn reports the cause alone,
 * because a stream it left behind names a failure that is not why it died. An ordinary non-zero
 * exit reports the last failure message and the stream byte counts, both bounded.
 */
function failureMessage(err, events, timeout) {
  const detail = boundedDetail(terminalFailureMessage(events), DETAIL_LIMIT);
  const stdoutBytes = byteLength(err?.stdout);
  const stderrBytes = byteLength(err?.stderr);
  return sharedFailureMessage({
    agent: "codex",
    err,
    timeout,
    detail,
    noDetail: NO_DETAIL,
    note: ` (${stdoutBytes} stdout bytes, ${stderrBytes} stderr bytes)`,
  });
}

const codexHome = (env) => env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), ".codex");

function warnRolloutReadFailure(latch) {
  const message = "codex: the rollout file read failed, so compaction is not detected";
  if (latch) {
    if (latch.warned) return;
    latch.warned = true;
  } else if (runWarningRecorded(message)) {
    return;
  }
  logWarn(message);
  recordRunWarning(message);
}

async function detectCodexCompaction(state, { env, latch, threadId, turnStartedAt, startOffset }) {
  if (!threadId) return;
  let path = null;
  try {
    path = await findCodexRollout(codexHome(env), threadId);
  } catch {
    path = null;
  }
  if (path === null) {
    state.compactionUnknown = true;
    warnRolloutReadFailure(latch);
    return;
  }
  try {
    const compacted = await rolloutCompactedThisTurn({ path, turnStartedAt, startOffset });
    if (compacted) state.conversationCompacted = true;
    if (compacted === null) state.compactionUnknown = true;
  } catch {
    state.compactionUnknown = true;
    warnRolloutReadFailure(latch);
  }
}

/**
 * Runs one Codex turn in a private temporary directory when creation succeeds. A failed creation
 * warns and the turn uses the inherited temporary directory. The runtime removes the private
 * directory after the turn. A failed, refused, or timed-out removal only warns.
 * A failed `ExecError` gets a bounded `message`: the exit cause, or the exit code and last
 * failure event. Any other error reaches the caller unchanged.
 */
export async function runCodex(state, prompt, options = {}) {
  const { readOnly, sandbox, onTurnTmpdir, contextLimit } = options;
  const turnStartedAt = Date.now();
  let preOffset = 0;
  if (state.sessionId) {
    try {
      const path = await findCodexRollout(codexHome(options.env), state.sessionId);
      if (path !== null) {
        const info = await lstat(path);
        if (info.isFile()) preOffset = info.size;
      }
    } catch {
      preOffset = 0;
    }
  }
  const configArgs = [];

  // `sandbox` is the reviewer-only mode input (ADR 0038): `none`, `read-only`, or `workspace-write`.
  // `exec` and `exec resume` both accept the `-c sandbox_mode` form, so one form serves every turn.
  // Network access is set off explicitly for `workspace-write`, because the user config can turn it on.
  // With no sandbox, a GitHub app connector write runs without approval, so the app connectors are
  // turned off. The sandboxed modes refuse that write already.
  if (sandbox === "none") {
    configArgs.push("-c", 'sandbox_mode="danger-full-access"', "-c", "features.apps=false");
  } else if (sandbox === "workspace-write") {
    configArgs.push(
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      "sandbox_workspace_write.network_access=false",
    );
  } else if (readOnly) {
    configArgs.push("-c", 'sandbox_mode="read-only"');
  }
  if (contextLimit) {
    configArgs.push("-c", `model_auto_compact_token_limit=${contextLimit.tokens}`);
  }

  const modelArgs = [];
  if (state.model) {
    modelArgs.push("-m", state.model);
  }

  if (state.effort) {
    modelArgs.push("-c", `model_reasoning_effort=${state.effort}`);
  }

  let args;
  if (state.sessionId) {
    args = ["exec", "resume", state.sessionId, ...configArgs, "--json", ...modelArgs, "-"];
  } else {
    args = ["exec", ...configArgs, "--json", ...modelArgs];
  }

  const requestedSessionId = state.sessionId;
  let stdout;
  try {
    // The CLI creates two empty `.tmp*` directories in its temporary directory on every turn, so it
    // gets a private one that the runtime removes, or its usual temporary directory when creation
    // fails.
    ({ stdout } = await withTurnTmpdir(
      // A command of the turn can leave the group of the child. A parent signal walks the child's
      // descendants by pid (ADR 0071), and a timeout or a cancel ends the recorded tree (ADR 0239).
      (env) =>
        exec("codex", args, {
          ...turnExecOptions({ ...options, env }, prompt),
          treeEnd: true,
          turnEnd: true,
        }),
      { onCreated: onTurnTmpdir, onTurnEvidence: options.onTurnEvidence },
    ));
  } catch (err) {
    if (!(err instanceof Error)) {
      throw err;
    }
    // A failed first turn still emits `thread.started` before the failure. Keep that id, then rethrow.
    const failedEvents = parseJsonLines(err?.stdout ?? "");
    const started = failedEvents.find((event) => event?.type === "thread.started");
    keepFailedSessionId(state, started?.thread_id);
    flagMissingSession(err, requestedSessionId, missingSession);
    const cliRan =
      err.name === "ExecError"
        ? childRan(err)
        : typeof err.stdout === "string" || typeof err.stderr === "string";
    if (cliRan && err.sessionMissing !== true) {
      await detectCodexCompaction(state, {
        env: options.env,
        latch: options.runWarningLatch,
        threadId: asSessionId(started?.thread_id) ?? asSessionId(state.sessionId),
        turnStartedAt,
        startOffset: preOffset,
      });
    }
    flagCapacityFailure(err, failedEvents);
    flagSafetyRefusal(err, failedEvents);
    flagModelRefusal(err, failedEvents);
    flagContextLimit(err, failedEvents);
    // Only an `exec` failure carries the message that this adapter bounds. Any other error, such
    // as a failed turn-directory callback, reaches the caller unchanged.
    if (err.name === "ExecError") {
      err.message = failureMessage(err, failedEvents, options.timeout);
    }
    throw err;
  }
  const events = parseJsonLines(stdout).filter(isJsonObject);

  const started = events.find((event) => event.type === "thread.started");
  const returnedId = asSessionId(started?.thread_id);

  if (!returnedId) {
    throw new Error("Codex did not return a thread ID.");
  }

  assertResumedSession("Codex", "thread", state.sessionId, returnedId);

  state.sessionId = returnedId;
  setMainLoopUsage(state, events.find((event) => event.type === "turn.completed")?.usage);
  await detectCodexCompaction(state, {
    env: options.env,
    latch: options.runWarningLatch,
    threadId: returnedId,
    turnStartedAt,
    startOffset: preOffset,
  });

  const messages = events
    .filter((event) => event.type === "item.completed" && event.item?.type === "agent_message")
    .map((event) => event.item.text)
    .filter(Boolean);

  if (messages.length === 0) {
    throw new Error("Codex did not return an agent message.");
  }

  if (options.separateMessages === true) state.assistantMessages = messages;
  return closingText(messages);
}
