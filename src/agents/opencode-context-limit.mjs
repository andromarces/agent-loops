// The private plugins of an OpenCode turn: the context limit (ADR 0414) and the worktree removal
// deny (ADR 0426). Each plugin text is a value of this module. A turn writes it into its private
// temporary directory, whose removal ends the file. Only the limit plugin can go to a caller
// `TMPDIR`, after a failed creation, and it stays there.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isJsonObject } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { parseStrictJson } from "../lib/startup-file-guard.mjs";

const DIR_PREFIX = "agent-loop-opencode-limit-";
// The name of each plugin directory, of both plugins, which `mkdtemp` ends with six characters.
const DIR_NAME = /^agent-loop-opencode-limit-[A-Za-z0-9]{6}$/;

let warnedMerge = false;

// `worktree_remove` asserts `edit` on the directory path, the form that a file edit asserts, and a
// deny of its tool name does not stop it. The plugin therefore removes the built-in registration, so
// no name resolves to it. The hook refuses the two names that OpenCode resolves to it, in case the
// built-in registers after this plugin.
const REMOVAL_DENY_SOURCE = `export default {
  id: "agent-loop.deny-worktree-remove",
  async setup(ctx) {
    await ctx.tool.transform((tools) => tools.remove("opencode_worktree_remove"));
    await ctx.tool.hook("execute.before", ({ tool }) => {
      // OpenCode resolves the registry key and the dotted name to one tool.
      if (tool.replaceAll(".", "_") === "opencode_worktree_remove") {
        throw new Error("The run owns worktree removal. This turn cannot remove a worktree.");
      }
    });
  },
};
`;

// OpenCode compacts below the model window, which `limit.input` sets, so the limit plugin lowers
// that value. OpenCode loads one plugin for each id, so the limit is part of the id. A runtime has
// the hooks of its version only: `model` and `provider` from 2.0.4, and `catalog` before it. The provider hook
// runs before an operator alias copies its base model, so the alias copies the lower value.
const pluginSource = (tokens) => `const over = (limit) => {
  const sizes = [limit?.input, limit?.context].filter((size) => size > 0);
  return sizes.length > 0 && Math.min(...sizes) > ${tokens};
};
const cap = (model) => {
  model.limit.input = ${tokens};
};
const capRecords = (records, update) => {
  for (const { provider, models } of records) {
    for (const [id, { limit }] of models) if (over(limit)) update(provider.id, id, cap);
  }
};

export default {
  id: "agent-loop.context-limit-${tokens}",
  async setup(ctx) {
    await ctx.provider?.transform?.((providers) => {
      capRecords(providers.list(), (...args) => providers.models.update(...args));
    });
    await ctx.model?.transform?.((models) => {
      for (const { providerID, id, limit } of models.list()) {
        if (over(limit)) models.update(providerID, id, cap);
      }
    });
    await ctx.catalog?.transform?.((catalog) => {
      capRecords(catalog.provider.list(), (...args) => catalog.model.update(...args));
    });
  },
};
`;

// The inline config as an object, or null when a plugin entry cannot be added to it.
function parseConfig(text) {
  if (text === undefined) return {};
  try {
    const config = parseStrictJson(text);
    return isJsonObject(config) && Array.isArray(config.plugins ?? []) ? config : null;
  } catch {
    return null;
  }
}

/**
 * The inline config without the plugin entries of an outer run, which a nested run inherits. The
 * text stays unchanged when it holds none. The result is undefined when the entry was the only key.
 * @param {string | undefined} configText
 * @returns {string | undefined}
 */
export function withoutOuterLimit(configText) {
  const config = parseConfig(configText);
  const plugins = config?.plugins ?? [];
  const kept = plugins.filter(
    (entry) => !(typeof entry === "string" && DIR_NAME.test(basename(entry))),
  );
  if (kept.length === plugins.length) return configText;
  if (kept.length > 0) config.plugins = kept;
  else delete config.plugins;
  return Object.keys(config).length > 0 ? JSON.stringify(config) : undefined;
}

// Writes one plugin into a new directory under `turnDir`. A failed write leaves no directory.
async function writePlugin(source, turnDir) {
  let dir;
  try {
    dir = await mkdtemp(join(turnDir, DIR_PREFIX));
    await writeFile(join(dir, "index.js"), source, "utf8");
    return dir;
  } catch (err) {
    // A removal that fails leaves the directory to the removal of the turn directory.
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

const withPlugin = (config, dir) =>
  JSON.stringify({ ...config, plugins: [...(config.plugins ?? []), dir] });

/**
 * Adds the plugin that denies `worktree_remove` to the inline config of a no-shell `build` turn
 * (ADR 0426). Throws when the plugin cannot be written, so no such turn runs without the deny.
 * @param {string} configText the inline config that the adapter built
 * @param {string | undefined} turnDir the private temporary directory of the turn
 * @returns {Promise<string>} the inline config with the plugin entry
 */
export async function addRemovalDeny(configText, turnDir) {
  const refuse = (cause) =>
    new Error(`opencode: the turn did not start without its worktree removal deny: ${cause}`);
  if (turnDir === undefined) throw refuse("the turn has no private temporary directory.");
  let dir;
  try {
    dir = await writePlugin(REMOVAL_DENY_SOURCE, turnDir);
  } catch (err) {
    throw refuse(`the plugin file was not written: ${err.code}`);
  }
  return withPlugin(JSON.parse(configText), dir);
}

/**
 * Adds the limit plugin to the inline config of one turn, as a new directory under `turnDir`. Every
 * key and plugin entry of the config stays. The result is null, with one warning that holds no
 * config text, when the config cannot take an entry or the plugin cannot be written.
 * @param {string | undefined} configText the inline config of the turn, which may be JSONC
 * @param {number} tokens the limit
 * @param {string | undefined} turnDir the private temporary directory of the turn
 * @returns {Promise<string | null>} the inline config with the plugin entry
 */
export async function addContextLimit(configText, tokens, turnDir) {
  const config = parseConfig(configText);
  if (config === null) {
    if (!warnedMerge) {
      warnedMerge = true;
      logWarn("opencode: context limit skipped; OPENCODE_CONFIG_CONTENT cannot be merged safely.");
    }
    return null;
  }
  if (turnDir === undefined) {
    logWarn("opencode: context limit skipped; the turn has no private temporary directory.");
    return null;
  }
  try {
    return withPlugin(config, await writePlugin(pluginSource(tokens), turnDir));
  } catch (err) {
    logWarn(`opencode: context limit skipped; the plugin file was not written: ${err.code}`);
    return null;
  }
}
