import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { exec } from "../lib/exec.mjs";
import { isJsonObject, parseJsonLines } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { readProp, redactedText } from "../lib/error-message.mjs";
import { rootPath } from "../lib/root-pins.mjs";
import { workTreeRoot } from "../lib/snapshot.mjs";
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
 * Checks one requested Muse model against muse exec --list-models before a turn that uses it.
 * A model already in state.museListedModels from a saved result is not checked again; a crash or
 * interruption before the result is saved can check it again. A missing model throws a refusedModel
 * error naming the listed models; an unreadable list throws without refusedModel and carries the
 * bounded, redacted Muse reason.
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

/**
 * Canonical path with every existing ancestor resolved by the native realpath, so symlinks and
 * Windows 8.3 short names match their on-disk spelling. A missing tail stays joined to the resolved
 * existing ancestor.
 */
function canonicalPath(path) {
  const normalized = resolve(path);
  let current = normalized;
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...tail.reverse());
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return normalized;
    }
    const parent = dirname(current);
    if (parent === current) return normalized;
    tail.push(basename(current));
    current = parent;
  }
}

// True when the canonical child is the canonical parent or lies below it. Native realpath returns
// the on-disk case of existing components, and an exact prefix comparison keeps two distinct
// directories that differ only in case on a case-sensitive file system separate.
function isInsideCanonical(parent, child) {
  const parentPath = canonicalPath(parent);
  const childPath = canonicalPath(child);
  if (childPath === parentPath) return true;
  const prefix = parentPath.endsWith(sep) ? parentPath : `${parentPath}${sep}`;
  return childPath.startsWith(prefix);
}

function promptRunsRoot(options) {
  const override = options.env?.AGENT_LOOP_RUNS_ROOT || process.env.AGENT_LOOP_RUNS_ROOT;
  return override ? resolve(override) : rootPath("runs");
}

async function promptBoundaryRoot(options, invocationDir) {
  try {
    const root = await workTreeRoot(invocationDir, { signal: options.signal });
    return root === "" ? invocationDir : root;
  } catch (err) {
    if (err?.isCanceled) throw err;
    return invocationDir;
  }
}

async function createPromptFile(prompt, options) {
  const invocationDir = options.cwd ?? process.cwd();
  const workTree = await promptBoundaryRoot(options, invocationDir);
  const turnDir = options.env?.TMPDIR ?? tmpdir();
  const candidates = [
    { kind: "turn", path: turnDir },
    { kind: "runs", path: promptRunsRoot(options), create: true },
    { kind: "home", path: homedir() },
  ];
  const outside = candidates.filter((candidate) => !isInsideCanonical(workTree, candidate.path));
  if (outside.length === 0) {
    throw new Error(
      `Muse prompt file cannot be written outside the work tree: the turn temporary directory, ` +
        `runs root, and home directory are all inside ${canonicalPath(workTree)}.`,
    );
  }

  if (outside[0].kind === "turn") {
    const path = join(turnDir, `${PROMPT_PREFIX}${randomUUID()}.txt`);
    await writeFile(path, String(prompt), { encoding: "utf8", mode: 0o600, flag: "wx" });
    return { path, tempDir: null };
  }

  let privateDir = null;
  let lastError = null;
  for (const candidate of outside) {
    if (candidate.kind === "turn") continue;
    const prefix = candidate.kind === "runs" ? `${PROMPT_PREFIX}dir-` : ".agent-loops-muse-";
    try {
      if (candidate.create) await mkdir(candidate.path, { recursive: true, mode: 0o700 });
      privateDir = await mkdtemp(join(candidate.path, prefix));
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (privateDir === null) {
    const reason = lastError === null ? "" : `: ${lastError.message ?? lastError}`;
    throw new Error(`Muse prompt directory outside the work tree could not be created${reason}`);
  }
  const path = join(privateDir, `${PROMPT_PREFIX}${randomUUID()}.txt`);
  try {
    await writeFile(path, String(prompt), { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (err) {
    await rm(privateDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return { path, tempDir: privateDir };
}

async function removePromptFile(promptFile) {
  let failure = null;
  try {
    await rm(promptFile.path, { force: true });
  } catch (err) {
    failure = err;
  }
  if (promptFile.tempDir !== null) {
    try {
      await rm(promptFile.tempDir, { recursive: true, force: true });
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure !== null) {
    logWarn(`Muse prompt file not removed: ${promptFile.path}: ${failure?.message ?? failure}`);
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
 * directory, or in a private directory under the runs root when the turn directory resolves inside
 * the work tree, and that file and private directory are removed on every outcome. Every turn sets
 * the unrestricted permission profile, and a read-only turn adds --disable-write. The requested
 * model is checked against Muse's model list before a turn, and a passing check is stored on the
 * role state so a later saved result skips the check.
 */
export async function runMuse(state, prompt, options = {}) {
  const { readOnly } = options;
  let promptFile = null;
  try {
    promptFile = await createPromptFile(prompt, options);
    await ensureModelListed(state, options);
    const requestedSessionId = state.sessionId;
    const args = ["exec", "--json", "--permission-profile", ":unrestricted"];
    if (readOnly) args.push("--disable-write");
    if (state.model) args.push("--model", state.model);
    if (state.effort) args.push("--reasoning-effort", state.effort);
    if (requestedSessionId) args.push("--session-id", requestedSessionId);
    args.push("--prompt-file", promptFile.path);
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
