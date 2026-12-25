import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const CLI_HOME_VARS = [
  "HOME",
  "USERPROFILE",
  "COPILOT_HOME",
  "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG",
  "CLAUDE_CODE_PLUGIN_CACHE_DIR",
  "CLAUDE_CODE_PLUGIN_DIRS",
  "CLAUDE_CODE_PLUGIN_SEED_DIR",
];

/**
 * Returns an environment dictionary isolating Copilot, Claude Code, and OpenCode user-profile
 * and plugin variables under `baseDir`.
 */
export function isolateCliHomesEnv(baseDir) {
  const home = join(baseDir, "home");
  return {
    HOME: home,
    USERPROFILE: home,
    COPILOT_HOME: join(baseDir, "copilot-home"),
    CLAUDE_CONFIG_DIR: join(baseDir, "claude-home"),
    XDG_CONFIG_HOME: join(baseDir, "xdg-config"),
    OPENCODE_CONFIG_DIR: join(baseDir, "opencode-config"),
    OPENCODE_CONFIG: undefined,
    CLAUDE_CODE_PLUGIN_CACHE_DIR: undefined,
    CLAUDE_CODE_PLUGIN_DIRS: undefined,
    CLAUDE_CODE_PLUGIN_SEED_DIR: undefined,
  };
}

let activeCliHomesSaved = null;

/**
 * Points `process.env` at isolated CLI user-profile subdirectories under `baseDir` and returns the
 * first captured snapshot for `restoreCliHomes`. Repeated calls without an intervening restore keep
 * that original snapshot so callers cannot overwrite it.
 */
export async function isolateCliHomes(baseDir) {
  const env = isolateCliHomesEnv(baseDir);
  await Promise.all(
    Object.values(env)
      .filter((v) => typeof v === "string")
      .map((dir) => mkdir(dir, { recursive: true })),
  );
  if (activeCliHomesSaved === null) {
    const saved = {};
    for (const key of CLI_HOME_VARS) saved[key] = process.env[key];
    activeCliHomesSaved = saved;
  }
  for (const key of CLI_HOME_VARS) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  return { env, saved: activeCliHomesSaved };
}

/** Restores the CLI user-profile variables captured by `isolateCliHomes`. */
export function restoreCliHomes(saved) {
  const target = saved ?? activeCliHomesSaved;
  if (!target) return;
  for (const key of CLI_HOME_VARS) {
    if (target[key] === undefined) delete process.env[key];
    else process.env[key] = target[key];
  }
  if (target === activeCliHomesSaved) activeCliHomesSaved = null;
}

/**
 * Puts AGENT_LOOP_RUNS_ROOT back to the isolated state, which is unset, so the
 * default runs root follows the per-file temp directory. The inherited pin is
 * never reinstated (issue #1022); a test that needs a root sets it explicitly.
 */
export function restoreRunsRoot() {
  delete process.env.AGENT_LOOP_RUNS_ROOT;
}

// Captured at import, before any test overrides the install home.
const originalAgentLoopHome = process.env.AGENT_LOOP_HOME;

/**
 * Puts AGENT_LOOP_HOME back to the value it had before the tests overrode it:
 * set when it existed, deleted only when it did not.
 */
export function restoreAgentLoopHome() {
  if (originalAgentLoopHome === undefined) {
    delete process.env.AGENT_LOOP_HOME;
  } else {
    process.env.AGENT_LOOP_HOME = originalAgentLoopHome;
  }
}
