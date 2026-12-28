// The context limit of an OpenCode turn (ADR 0414). OpenCode compacts below the model window, which
// `limit.input` sets. The turn process loads one plugin whose model transform lowers that value. The
// plugin text is a value of this module. Each turn writes it into a new temporary directory, so no
// plugin file lasts from one turn to the next.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJsonObject } from "../lib/json.mjs";
import { logWarn } from "../lib/log.mjs";
import { parseStrictJson } from "../lib/startup-file-guard.mjs";

let warnedMerge = false;

// OpenCode loads one plugin for each id, so the limit is part of the id.
const pluginSource = (tokens) => `export default {
  id: "agent-loop.context-limit-${tokens}",
  async setup(ctx) {
    await ctx.model.transform((models) => {
      for (const { providerID, id, limit } of models.list()) {
        const sizes = [limit?.input, limit?.context].filter((size) => size > 0);
        if (sizes.length === 0 || Math.min(...sizes) <= ${tokens}) continue;
        models.update(providerID, id, (model) => {
          model.limit.input = ${tokens};
        });
      }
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
 * Adds the limit plugin to the inline config of one turn. Every key and plugin entry of the config
 * stays. A config that cannot take an entry gives null, with one warning that holds none of its text.
 * @param {string | undefined} configText the inline config of the turn, which may be JSONC
 * @param {number} tokens the limit
 * @returns {Promise<{ configText: string, remove: () => Promise<void> } | null>} `remove` deletes
 *   the plugin directory after the turn process
 */
export async function addContextLimit(configText, tokens) {
  const config = parseConfig(configText);
  if (config === null) {
    if (!warnedMerge) {
      warnedMerge = true;
      logWarn("opencode: context limit skipped; OPENCODE_CONFIG_CONTENT cannot be merged safely.");
    }
    return null;
  }
  const dir = await mkdtemp(join(tmpdir(), "agent-loop-opencode-limit-"));
  await writeFile(join(dir, "index.js"), pluginSource(tokens), "utf8");
  return {
    configText: JSON.stringify({ ...config, plugins: [...(config.plugins ?? []), dir] }),
    remove: () =>
      rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((err) => {
        logWarn(`opencode: could not remove the context limit plugin: ${err.code}`);
      }),
  };
}
