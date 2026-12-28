// The context limit of an OpenCode turn (ADR 0414). OpenCode compacts below the model window, which
// `limit.input` sets, and a config override cannot say "at most". The adapter therefore reads the
// effective limits of the turn config first, and writes `limit.input` only for a larger window.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "../lib/exec.mjs";
import { isJsonObject } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { throwIfCanceled } from "./shared.mjs";

const PLUGIN_DIR = fileURLToPath(new URL("./opencode-limit-report", import.meta.url));
const DISCOVERY_TIMEOUT_SECONDS = 60;
const warned = new Set();

function warnOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  logWarn(`opencode: ${message}`);
}

/** Warns one time that `model` has no known window, so its limit stays as it is. */
export function warnUnknownWindow(model) {
  warnOnce(
    "unknown",
    `no known context limit for model ${model}, so the context limit is not set.`,
  );
}

const CANNOT_MERGE = "OPENCODE_CONFIG_CONTENT cannot take the context limit, so it is not set.";

// The window that OpenCode compacts below: the input limit, capped at the context limit.
function windowOf(limit) {
  const sizes = [limit?.input, limit?.context].filter((value) => value > 0);
  return sizes.length > 0 ? Math.min(...sizes) : null;
}

/** The effective model list of `config`, read by a `models` run with its own private server. */
async function listModels(config, { cwd, env, signal, role, timeout }) {
  const dir = await mkdtemp(join(tmpdir(), "agent-loop-opencode-limit-"));
  try {
    const out = join(dir, "models.json");
    const plugins = [...(config.plugins ?? []), { package: PLUGIN_DIR, options: { out } }];
    await exec("opencode", ["models", "--standalone"], {
      cwd,
      input: "",
      timeout:
        timeout > 0 ? Math.min(timeout, DISCOVERY_TIMEOUT_SECONDS) : DISCOVERY_TIMEOUT_SECONDS,
      signal,
      role,
      env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, plugins }) },
    });
    return JSON.parse(await readFile(out, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The object at `parent[key]`, made when absent. Throws for a value of another type.
function childObject(parent, key) {
  parent[key] ??= {};
  if (!isJsonObject(parent[key])) throw new TypeError(CANNOT_MERGE);
  return parent[key];
}

// Writes the limit of one model. The legacy `provider` form requires `context` and `output`, so it
// gets the effective values, which do not change.
function setInputLimit(config, legacy, model, tokens) {
  const providers = childObject(config, legacy ? "provider" : "providers");
  const models = childObject(childObject(providers, model.providerID), "models");
  const limit = childObject(childObject(models, model.id), "limit");
  if (legacy) {
    limit.context ??= model.limit.context;
    limit.output ??= model.limit.output;
  }
  limit.input = tokens;
}

function parseConfig(text) {
  if (text === undefined) return {};
  try {
    const config = JSON.parse(text);
    const usable = isJsonObject(config) && Array.isArray(config.plugins ?? []);
    return usable ? config : null;
  } catch {
    return null;
  }
}

/**
 * The config text of one turn with `limit.input` set to `tokens` for the model of the turn, or for
 * every enabled model when the turn names none. A window at or below `tokens` is never written. A
 * config that cannot take the setting, a failed model list, or an unknown window leaves `configText`
 * as it is, with one warning. Only a cancel throws.
 * @param {object} input
 * @param {string | null} input.configText the adapter config of the turn, or null for the operator one
 * @param {number} input.tokens the limit
 * @param {string | null | undefined} input.model `provider/model`, with an optional `#variant`
 * @param {object} input.execOptions the options of the turn process
 * @returns {Promise<{ configText: string | null, unknown: Set<string> }>} `unknown` names the models
 *   with no known window
 */
export async function limitOpenCodeConfig({ configText, tokens, model, execOptions }) {
  const unchanged = { configText, unknown: new Set() };
  const config = parseConfig(
    configText ?? execOptions.env?.OPENCODE_CONFIG_CONTENT ?? process.env.OPENCODE_CONFIG_CONTENT,
  );
  if (config === null) {
    warnOnce("merge", CANNOT_MERGE);
    return unchanged;
  }
  let models;
  try {
    models = await listModels(config, execOptions);
    if (!Array.isArray(models)) throw new TypeError("the model list is not a list.");
  } catch (err) {
    throwIfCanceled(execOptions.signal, "opencode");
    warnOnce("list", `the context limit is not set, because the model list failed: ${err.message}`);
    return unchanged;
  }
  const nameOf = (entry) => `${entry.providerID}/${entry.id}`;
  const unknown = new Set(models.filter((entry) => windowOf(entry.limit) === null).map(nameOf));
  const named = model ? model.split("#")[0] : null;
  const targets = models.filter((entry) =>
    named === null ? entry.enabled !== false : nameOf(entry) === named,
  );
  if (named !== null && !targets.some((entry) => windowOf(entry.limit) !== null)) {
    warnUnknownWindow(named);
  }
  const legacy = isJsonObject(config.provider) && config.providers === undefined;
  const larger = targets.filter(
    (entry) =>
      windowOf(entry.limit) > tokens &&
      (!legacy || (entry.limit.context > 0 && entry.limit.output > 0)),
  );
  if (larger.length === 0) return { configText, unknown };
  try {
    for (const entry of larger) setInputLimit(config, legacy, entry, tokens);
  } catch {
    warnOnce("merge", CANNOT_MERGE);
    return unchanged;
  }
  return { configText: JSON.stringify(config), unknown };
}
