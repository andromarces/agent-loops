import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../lib/exec.mjs";
import { isJsonObject, parseJsonLines } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { readProp, redactedText } from "../lib/error-message.mjs";
import {
  assertResumedSession,
  boundedDetail,
  childRan,
  DETAIL_LIMIT,
  failureMessage as sharedFailureMessage,
  isNonEmptyString,
  keepFailedSessionId,
  markModelRefusal,
  recordResolvedModel,
  reportText,
  setUsageOrDelete,
  singleSessionId,
  turnExecOptions,
} from "./shared.mjs";

const PROMPT_PREFIX = "muse-prompt-";
const NO_DETAIL = "no Muse terminal failure in the output";

function parseEvents(text) {
  return parseJsonLines(typeof text === "string" ? text : "").filter(isJsonObject);
}

function lastUsagePayload(events) {
  const event = events.findLast((entry) => entry.payload_type === "run.usage");
  return isJsonObject(event?.payload) ? event.payload : undefined;
}

function terminalEvent(events, terminal) {
  return events.findLast(
    (entry) =>
      entry.payload_type === `run.terminal.${terminal}` ||
      (entry.payload_type?.startsWith("run.terminal.") && entry.payload?.terminal === terminal),
  );
}

function sessionIdFromEvents(events) {
  const ids = [];
  for (const event of events) {
    const stream = event.stream;
    if (isJsonObject(stream) && stream.kind === "session" && Object.hasOwn(stream, "id")) {
      ids.push(stream.id);
    }
  }
  return singleSessionId(ids);
}

function confirmedModels(events) {
  const payload = lastUsagePayload(events);
  if (!Array.isArray(payload?.models)) return [];
  return payload.models.map((entry) => (isJsonObject(entry) ? entry.model : null));
}

/**
 * Sets state.usage from the last run.usage event, or clears it when the output has none. The
 * per-model usage array is also exposed as a map keyed by model id under models, while mainLoop
 * keeps the raw run.usage payload.
 */
function setUsage(state, events) {
  const payload = lastUsagePayload(events);
  if (payload === undefined) {
    setUsageOrDelete(state, undefined);
    return;
  }
  const usage = { mainLoop: payload };
  if (Array.isArray(payload.models) && payload.models.length > 0) {
    const models = {};
    for (const entry of payload.models) {
      if (!isJsonObject(entry) || !isNonEmptyString(entry.model)) continue;
      const { model, ...counts } = entry;
      models[model] = counts;
    }
    if (Object.keys(models).length > 0) usage.models = models;
  }
  setUsageOrDelete(state, usage);
}

function listExecOptions(options) {
  return {
    cwd: options.cwd,
    timeout: options.timeout,
    signal: options.signal,
    role: options.role,
    ...(options.env && { env: options.env }),
    windowsTurnEnd: true,
    turnEnd: true,
  };
}

function listFailureText(err) {
  for (const value of [err?.stderr, err?.stdout, err?.message]) {
    if (typeof value === "string" && value.trim() !== "") {
      return boundedDetail(redactedText(value), DETAIL_LIMIT);
    }
  }
  return "";
}

function listReadError(err) {
  const detail = listFailureText(err);
  return new Error(`Muse model list could not be read: ${detail || "no reason given"}`);
}

function parseModelList(stdout) {
  return String(stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Checks one requested Muse model against muse exec --list-models before its first turn in this
 * run per role. A model already in state.museListedModels is not checked again. A missing model
 * throws a refusedModel error naming the listed models; an unreadable list throws without
 * refusedModel and carries the bounded, redacted Muse reason.
 */
async function ensureModelListed(state, options) {
  const model = state.model;
  if (!model) return;
  const listed = Array.isArray(state.museListedModels)
    ? state.museListedModels.filter((value) => typeof value === "string" && value !== "")
    : [];
  if (listed.includes(model)) return;

  let stdout;
  try {
    ({ stdout } = await exec("muse", ["exec", "--list-models"], listExecOptions(options)));
  } catch (err) {
    if (readProp(err, "isCanceled")) throw err;
    throw listReadError(err);
  }
  const models = parseModelList(stdout);
  if (models.length === 0) {
    throw new Error("Muse model list could not be read: no model ids were listed.");
  }
  if (!models.includes(model)) {
    const error = new Error(
      `Muse does not offer model "${model}". Available models: ${models.join(", ")}.`,
    );
    markModelRefusal(error, model);
    throw error;
  }
  state.museListedModels = [...new Set([...listed, model])];
}

async function writePromptFile(prompt, options) {
  const dir = options.env?.TMPDIR ?? tmpdir();
  const path = join(dir, `${PROMPT_PREFIX}${randomUUID()}.txt`);
  await writeFile(path, String(prompt), { encoding: "utf8", mode: 0o600, flag: "wx" });
  return path;
}

async function removePromptFile(path) {
  try {
    await rm(path, { force: true });
  } catch (err) {
    logWarn(`Muse prompt file not removed: ${path}: ${err?.message ?? err}`);
  }
}

function failureDetail(events, err) {
  const failed = terminalEvent(events, "failed");
  const payload = failed?.payload;
  for (const value of [payload?.reason, payload?.text, err?.stderr, err?.message]) {
    if (typeof value === "string" && value.trim() !== "") {
      return boundedDetail(redactedText(value), DETAIL_LIMIT);
    }
  }
  return "";
}

function failureMessage(err, events, timeout) {
  return sharedFailureMessage({
    agent: "muse",
    err,
    timeout,
    detail: failureDetail(events, err),
    noDetail: NO_DETAIL,
  });
}

/**
 * Runs one Muse turn. The prompt goes through --prompt-file in the private turn temporary
 * directory and that file is removed on every outcome. Every turn sets the unrestricted permission
 * profile, and a read-only turn adds --disable-write. The requested model is checked against Muse's
 * model list before the first turn of each role, and a passing check is stored on the role state
 * so a later turn or a resumed process skips the check.
 */
export async function runMuse(state, prompt, options = {}) {
  const { readOnly } = options;
  await ensureModelListed(state, options);

  const requestedSessionId = state.sessionId;
  const args = ["exec", "--json", "--permission-profile", ":unrestricted"];
  if (readOnly) args.push("--disable-write");
  if (state.model) args.push("--model", state.model);
  if (state.effort) args.push("--reasoning-effort", state.effort);
  if (requestedSessionId) args.push("--session-id", requestedSessionId);

  let promptFile = null;
  try {
    promptFile = await writePromptFile(prompt, options);
    args.push("--prompt-file", promptFile);
    const execOptions = { ...turnExecOptions(options, prompt), turnEnd: true };
    delete execOptions.input;

    let stdout;
    try {
      ({ stdout } = await exec("muse", args, execOptions));
    } catch (err) {
      const events = parseEvents(err?.stdout);
      setUsage(state, events);
      const returnedId = sessionIdFromEvents(events);
      if (childRan(err)) {
        recordResolvedModel(state, confirmedModels(events), requestedSessionId, returnedId);
      }
      keepFailedSessionId(state, returnedId);
      if (err instanceof Error && err.name === "ExecError") {
        err.message = failureMessage(err, events, options.timeout);
      }
      throw err;
    }

    const events = parseEvents(stdout);
    setUsage(state, events);
    const returnedId = sessionIdFromEvents(events);
    recordResolvedModel(state, confirmedModels(events), requestedSessionId, returnedId);
    if (!returnedId) {
      throw new Error("Muse did not return a session ID.");
    }
    assertResumedSession("Muse", "session", requestedSessionId, returnedId);
    state.sessionId = returnedId;

    const completed = terminalEvent(events, "completed");
    if (!completed) {
      throw new Error("Muse did not return a completed turn.");
    }
    const text = completed.payload?.text;
    return reportText(typeof text === "string" ? text : "");
  } finally {
    if (promptFile !== null) await removePromptFile(promptFile);
  }
}
