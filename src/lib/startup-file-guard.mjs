// Fingerprints CLI startup files that can run code or start programs around every child process
// of `--worker-no-shell` and `--worker-no-browser` runs (ADR 0317). Content is compared by SHA-256
// and never returned, logged, or stored.
import { readFileSync } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeAgent } from "./agent-kinds.mjs";
import { isSha256Hex, sha256 } from "./hash.mjs";
import { isJsonObject } from "./json.mjs";
import { mapInBatches } from "./map-in-batches.mjs";

const MISSING = null;
const HASH_BATCH_SIZE = 32;

/** Raised when a startup path cannot be read, listed, resolved, or parsed. */
export class StartupFileGuardError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "StartupFileGuardError";
  }
}

// Non-executable keys that each CLI rewrites in normal use (with the reason per key).
// Every other key in these user-level JSON/JSONC files IS fingerprinted so unknown keys fail closed.
const NON_EXEC_KEYS = {
  "copilot-settings": {
    askUser: "UI prompt preference",
    autoUpdate: "CLI update preference",
    autoUpdatesChannel: "update channel preference",
    banner: "startup banner frequency",
    bannerStyle: "startup banner artwork",
    beep: "terminal bell toggle",
    beepOnSchedule: "scheduled prompt bell toggle",
    colorMode: "legacy theme alias",
    commandHistoryMaxSize: "prompt history capacity",
    compactPaste: "paste display toggle",
    contextTier: "context window tier",
    continueOnAutoMode: "rate-limit auto-mode toggle",
    copyOnCodeBlockClick: "UI copy toggle",
    copyOnSelect: "UI copy toggle",
    defaultMode: "interactive startup mode",
    defaultPermissionMode: "interactive permission default",
    effortLevel: "reasoning effort level",
    footer: "footer visibility toggles",
    fusionTier: "auto-routing tier",
    includeCoAuthoredBy: "commit trailer preference",
    inlineImageLiveWindow: "terminal image cache limit",
    inlineImages: "terminal image rendering toggle",
    keepAlive: "keep-alive display preference",
    memory: "memory toggle",
    model: "selected model id",
    mouse: "mouse capture toggle",
    notifications: "OS notification toggle",
    pinnedPrompts: "UI prompt pinning toggle",
    renderHexColors: "hex swatch display toggle",
    renderMarkdown: "markdown rendering toggle",
    respectGitignore: "file picker filter toggle",
    screenReader: "accessibility toggle",
    scrollbar: "scrollbar display toggle",
    showReasoning: "reasoning visibility toggle",
    showTimelineTimestamps: "timeline timestamp toggle",
    showTimestamps: "message timestamp toggle",
    showToolDurations: "tool duration toggle",
    sidebar: "sidebar UI state",
    stayInAutopilot: "autopilot UI preference",
    stream: "streaming output toggle",
    terminalNotifications: "OSC 777 notification toggle",
    terminalProgress: "OSC 9;4 progress toggle",
    theme: "color theme",
    timelineExpansion: "timeline fold state",
    transparentBackground: "terminal background toggle",
    updateTerminalTitle: "terminal title toggle",
  },
  "copilot-config": {
    appInstallNudgeResponded: "one-time install nudge flag",
    appTipShown: "one-time UI tip flag",
    askedSetupTerminals: "terminal setup prompt flag",
    banner: "startup banner state",
    firstLaunchAt: "first-launch timestamp",
    lastLoggedInUser: "last signed-in account metadata",
    lastUsedAt: "usage timestamp",
    loggedInUsers: "signed-in account metadata",
    reasoningSummariesCleanupDone: "one-time cleanup flag",
    recentModelIds: "recent model history",
    staff: "account flag",
  },
  "copilot-mcp": {},
  "copilot-lsp": {},
  "claude-settings": {
    autoUpdatesChannel: "update channel preference",
    effortLevel: "reasoning effort level",
    feedbackSurveyState: "survey prompt timestamp state",
    model: "selected model id",
    theme: "UI color theme",
  },
  "opencode-config": {
    model: "selected model id",
    share: "session sharing preference",
    small_model: "selected small model id",
    theme: "UI color theme",
    update: "auto-update mode",
  },
};

// `~/.claude.json` stores extensive per-session state rewritten on every turn, so it is the one
// exception that fingerprints only executable keys.
const CLAUDE_JSON_EXEC_KEYS = [
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "disableAllHooks",
  "disabledMcpjsonServers",
  "enableAllProjectMcpServers",
  "enabledMcpjsonServers",
  "enabledPlugins",
  "env",
  "extraKnownMarketplaces",
  "hooks",
  "mcpServers",
  "otelHeadersHelper",
  "statusLine",
];

const CLAUDE_PROJECT_EXEC_KEYS = [
  "disableAllHooks",
  "disabledMcpjsonServers",
  "enableAllProjectMcpServers",
  "enabledMcpjsonServers",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "hooks",
  "mcpServers",
];

const JSONC_PROFILES = new Set([
  "copilot-settings",
  "copilot-config",
  "copilot-mcp",
  "copilot-lsp",
  "opencode-config",
]);

const VALID_PROFILES = new Set([...Object.keys(NON_EXEC_KEYS), "claude-json"]);

// Bookkeeping entries that Claude Code rewrites inside `~/.claude/plugins/synced/<org>/`.
const CLAUDE_SYNCED_SKIP_NAMES = new Set([".last-complete-round", ".marketplaces.json"]);

// Single data table of documented startup locations per CLI (ADR 0317).
export const STARTUP_PATH_SPECS = [
  // GitHub Copilot CLI — project (cwd up to repo root)
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/hooks",
    kind: "dir",
    source: "copilot help hooks",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/extensions",
    kind: "dir",
    source: "copilot help extensions",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/agents",
    kind: "dir",
    source: "copilot help agents",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".claude/agents",
    kind: "dir",
    source: "copilot help agents",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/copilot/settings.json",
    kind: "file",
    source: "copilot help config",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/copilot/settings.local.json",
    kind: "file",
    source: "copilot help config",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".claude/settings.json",
    kind: "file",
    source: "copilot help hooks",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".claude/settings.local.json",
    kind: "file",
    source: "copilot help config",
  },
  { cli: "copilot", scope: "project", rel: ".mcp.json", kind: "file", source: "copilot help mcp" },
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/mcp.json",
    kind: "file",
    source: "copilot help mcp",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/lsp.json",
    kind: "file",
    source: "copilot help lsp",
  },
  // GitHub Copilot CLI — user ($COPILOT_HOME or ~/.copilot)
  { cli: "copilot", scope: "user", rel: "hooks", kind: "dir", source: "copilot help hooks" },
  {
    cli: "copilot",
    scope: "user",
    rel: "extensions",
    kind: "dir",
    source: "copilot help extensions",
  },
  {
    cli: "copilot",
    scope: "user",
    rel: "installed-plugins",
    kind: "dir",
    activeCache: "copilot",
    source: "copilot help config",
  },
  { cli: "copilot", scope: "user", rel: "agents", kind: "dir", source: "copilot help agents" },
  {
    cli: "copilot",
    scope: "user",
    rel: "settings.json",
    kind: "file",
    profile: "copilot-settings",
    source: "copilot help config",
  },
  {
    cli: "copilot",
    scope: "user",
    rel: "config.json",
    kind: "file",
    profile: "copilot-config",
    source: "copilot help config",
  },
  {
    cli: "copilot",
    scope: "user",
    rel: "mcp-config.json",
    kind: "file",
    profile: "copilot-mcp",
    source: "copilot help mcp",
  },
  {
    cli: "copilot",
    scope: "user",
    rel: "lsp-config.json",
    kind: "file",
    profile: "copilot-lsp",
    source: "copilot help lsp",
  },
  // Claude Code — project (cwd up to repo root)
  {
    cli: "claude",
    scope: "project",
    rel: ".claude/settings.json",
    kind: "file",
    source: "Claude Code settings docs",
  },
  {
    cli: "claude",
    scope: "project",
    rel: ".claude/settings.local.json",
    kind: "file",
    source: "Claude Code settings docs",
  },
  {
    cli: "claude",
    scope: "project",
    rel: ".mcp.json",
    kind: "file",
    source: "Claude Code MCP docs",
  },
  {
    cli: "claude",
    scope: "project",
    rel: ".claude/agents",
    kind: "dir",
    source: "Claude Code subagents docs",
  },
  {
    cli: "claude",
    scope: "project",
    rel: ".claude/skills",
    kind: "dir",
    source: "Claude Code skills docs",
  },
  {
    cli: "claude",
    scope: "project",
    rel: ".agents/skills",
    kind: "dir",
    source: "Claude Code skills docs",
  },
  // Claude Code — user ($CLAUDE_CONFIG_DIR or ~/.claude)
  {
    cli: "claude",
    scope: "user",
    rel: "settings.json",
    kind: "file",
    profile: "claude-settings",
    source: "Claude Code settings docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "settings.local.json",
    kind: "file",
    profile: "claude-settings",
    source: "Claude Code settings docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: ".claude.json",
    kind: "file",
    profile: "claude-json",
    claudeRootJson: true,
    source: "Claude Code MCP docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "agents",
    kind: "dir",
    source: "Claude Code subagents docs",
  },
  { cli: "claude", scope: "user", rel: "skills", kind: "dir", source: "Claude Code skills docs" },
  {
    cli: "claude",
    scope: "user",
    rel: "plugins/installed_plugins.json",
    kind: "file",
    source: "Claude Code plugins docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "plugins/known_marketplaces.json",
    kind: "file",
    source: "Claude Code plugins docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "plugins/config.json",
    kind: "file",
    source: "Claude Code plugins docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "plugins/cache",
    kind: "dir",
    activeCache: "claude",
    skipInUse: true,
    source: "Claude Code plugins docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "plugins/marketplaces",
    kind: "dir",
    source: "Claude Code plugins docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "plugins/repos",
    kind: "dir",
    source: "Claude Code plugins docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "plugins/synced",
    kind: "dir",
    skipSyncedMeta: true,
    skipInUse: true,
    source: "Claude Code plugins docs",
  },
  // OpenCode — ancestors (cwd up to filesystem root, including above Git root)
  {
    cli: "opencode",
    scope: "ancestors",
    rel: "opencode.json",
    kind: "file",
    source: "OpenCode config docs",
  },
  {
    cli: "opencode",
    scope: "ancestors",
    rel: "opencode.jsonc",
    kind: "file",
    source: "OpenCode config docs",
  },
  {
    cli: "opencode",
    scope: "ancestors",
    rel: ".opencode/opencode.json",
    kind: "file",
    source: "OpenCode config docs",
  },
  {
    cli: "opencode",
    scope: "ancestors",
    rel: ".opencode/opencode.jsonc",
    kind: "file",
    source: "OpenCode config docs",
  },
  {
    cli: "opencode",
    scope: "ancestors",
    rel: ".opencode/plugins",
    kind: "dir",
    source: "OpenCode plugins docs",
  },
  {
    cli: "opencode",
    scope: "ancestors",
    rel: ".opencode/plugin",
    kind: "dir",
    source: "OpenCode plugins docs",
  },
  {
    cli: "opencode",
    scope: "ancestors",
    rel: ".opencode/tools",
    kind: "dir",
    source: "OpenCode tools docs",
  },
  {
    cli: "opencode",
    scope: "ancestors",
    rel: ".opencode/tool",
    kind: "dir",
    source: "OpenCode tools docs",
  },
  // OpenCode — user ($XDG_CONFIG_HOME/opencode or $OPENCODE_CONFIG_DIR)
  {
    cli: "opencode",
    scope: "user",
    rel: "opencode.json",
    kind: "file",
    profile: "opencode-config",
    source: "OpenCode config docs",
  },
  {
    cli: "opencode",
    scope: "user",
    rel: "opencode.jsonc",
    kind: "file",
    profile: "opencode-config",
    source: "OpenCode config docs",
  },
  { cli: "opencode", scope: "user", rel: "plugins", kind: "dir", source: "OpenCode plugins docs" },
  { cli: "opencode", scope: "user", rel: "plugin", kind: "dir", source: "OpenCode plugins docs" },
  { cli: "opencode", scope: "user", rel: "tools", kind: "dir", source: "OpenCode tools docs" },
  { cli: "opencode", scope: "user", rel: "tool", kind: "dir", source: "OpenCode tools docs" },
];

/** Whether `state` opts into the startup file guard or carries recorded guard state. */
export function startupGuardActive(state) {
  return (
    state?.workerNoShell === true ||
    state?.workerNoBrowser === true ||
    Boolean(state?.startupFileGuard)
  );
}

function policyEnabled(state) {
  return state?.workerNoShell === true || state?.workerNoBrowser === true;
}

function pathApi(platform = process.platform) {
  return platform === "win32" ? win32 : posix;
}

function homeDir(env = process.env) {
  return env.HOME || (process.platform === "win32" ? env.USERPROFILE : "") || homedir();
}

function envPath(value, base, p = pathApi()) {
  return typeof value === "string" && value !== "" ? p.resolve(base, value) : null;
}

function splitEnvPathList(value, base, platform, p) {
  if (typeof value !== "string" || value.trim() === "") return [];
  const delim = platform === "win32" ? ";" : ":";
  return value
    .split(delim)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => p.resolve(base, part));
}

function dirChain(from, stopAt, p) {
  const start = p.resolve(from);
  const stop = stopAt ? p.resolve(stopAt) : null;
  const dirs = [];
  let current = start;
  while (true) {
    dirs.push(current);
    if (stop && current === stop) break;
    const parent = p.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

function projectDirs(cwd, root, p) {
  const resolvedCwd = p.resolve(cwd);
  const resolvedRoot = p.resolve(root ?? cwd);
  const rel = p.relative(resolvedRoot, resolvedCwd);
  const inside =
    rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
  if (!inside) {
    return resolvedCwd === resolvedRoot ? [resolvedRoot] : [resolvedRoot, resolvedCwd];
  }
  return dirChain(resolvedCwd, resolvedRoot, p);
}

function machineDirsFor(cli, env, platform, p) {
  if (cli === "claude") {
    if (platform === "darwin") return ["/Library/Application Support/ClaudeCode"];
    if (platform === "win32")
      return [p.join(env.ProgramFiles || "C:\\Program Files", "ClaudeCode")];
    return ["/etc/claude-code"];
  }
  if (cli === "opencode") {
    if (platform === "darwin") return ["/Library/Application Support/opencode"];
    if (platform === "win32") return [p.join(env.ProgramData || "C:\\ProgramData", "opencode")];
    return ["/etc/opencode"];
  }
  return [];
}

function pathKey(targetPath, platform = process.platform) {
  return platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

function pushUnique(list, seen, entry, platform) {
  const key = `${entry.kind}:${pathKey(entry.path, platform)}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(entry);
}

/**
 * Parses JSON strictly, optionally allowing JSONC comments and trailing commas.
 * Rejects unterminated block comments, unterminated strings, and trailing tokens.
 */
export function parseStrictJson(raw, { jsonc = false, label = "config" } = {}) {
  const text = String(raw).replace(/^\uFEFF/, "");
  if (!jsonc) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StartupFileGuardError(
        `Startup file guard could not parse JSON config file: ${label}.`,
      );
    }
    return parsed;
  }
  let stripped = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      stripped += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) stripped += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === "*" && text[i + 1] === "/") {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new StartupFileGuardError(
          `Startup file guard could not parse JSONC config file (unterminated comment): ${label}.`,
        );
      }
      continue;
    }
    stripped += ch;
  }
  if (inString) {
    throw new StartupFileGuardError(
      `Startup file guard could not parse JSONC config file (unterminated string): ${label}.`,
    );
  }
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) j += 1;
      if (stripped[j] === "}" || stripped[j] === "]") continue;
    }
    cleaned += ch;
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new StartupFileGuardError(
      `Startup file guard could not parse JSONC config file: ${label}.`,
    );
  }
}

function readJsonIfPresent(filePath, { jsonc = false } = {}) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    return null;
  }
  try {
    const parsed = parseStrictJson(raw, { jsonc, label: filePath });
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveLocalRef(ref, baseDir, p) {
  if (typeof ref !== "string" || ref.trim() === "") return null;
  if (ref.startsWith("file://")) {
    try {
      return fileURLToPath(ref);
    } catch {
      return null;
    }
  }
  if (
    ref.startsWith("./") ||
    ref.startsWith("../") ||
    ref.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(ref)
  ) {
    return p.resolve(baseDir, ref);
  }
  return null;
}

function addOpenCodeConfigPlugins(configFile, addPath, p) {
  const parsed = readJsonIfPresent(configFile, { jsonc: true });
  if (!parsed) return;
  const baseDir = p.dirname(configFile);
  for (const key of ["plugin", "plugins"]) {
    const arr = parsed[key];
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      const target = resolveLocalRef(entry, baseDir, p);
      if (target) addPath(target, "auto");
    }
  }
}

function addLocalMarketplacesFromJson(filePath, addDir, p) {
  const parsed = readJsonIfPresent(filePath, { jsonc: true });
  if (!parsed) return;
  const baseDir = p.dirname(filePath);
  const sources = [];
  if (isJsonObject(parsed.extraKnownMarketplaces)) {
    sources.push(...Object.values(parsed.extraKnownMarketplaces));
  }
  if (filePath.endsWith("known_marketplaces.json")) {
    sources.push(...Object.values(parsed));
  }
  for (const entry of sources) {
    const src = isJsonObject(entry?.source) ? entry.source : null;
    if (src?.source === "directory" && typeof src.path === "string") {
      addDir(p.resolve(baseDir, src.path));
    }
    if (typeof entry?.installLocation === "string" && p.isAbsolute(entry.installLocation)) {
      addDir(entry.installLocation);
    }
  }
}

/**
 * Returns the startup files and directories for every CLI in `agentKinds` (or `[agentKind]`).
 * `codex` and `agy` have no path list (ADR 0317).
 * @param {{ cwd: string, root?: string, agentKind?: string, agentKinds?: string[], env?: NodeJS.ProcessEnv, platform?: string }} options
 */
export function startupFilePaths({
  cwd,
  root,
  agentKind,
  agentKinds,
  env = process.env,
  platform = process.platform,
}) {
  const p = pathApi(platform);
  const base = p.resolve(cwd);
  const home = homeDir(env);
  const kinds = [
    ...new Set(
      (Array.isArray(agentKinds) && agentKinds.length > 0 ? agentKinds : [agentKind])
        .filter((k) => typeof k === "string" && k !== "")
        .map((k) => normalizeAgent(k)),
    ),
  ];
  const projDirs = projectDirs(cwd, root ?? cwd, p);
  const ancestorDirs = dirChain(cwd, null, p);
  const list = [];
  const seen = new Set();
  const addEntry = (path, kind, extra = {}) =>
    pushUnique(list, seen, { path: p.resolve(path), kind, ...extra }, platform);
  const addDir = (path, extra = {}) => addEntry(path, "dir", extra);
  const addFile = (path, extra = {}) => addEntry(path, "file", extra);
  const addAuto = (path) => addEntry(path, "auto");

  for (const kind of kinds) {
    const specs = STARTUP_PATH_SPECS.filter((s) => s.cli === kind);
    if (specs.length === 0) continue;

    let userRoots = [];
    const copilotHome = envPath(env.COPILOT_HOME, base, p) ?? p.join(home, ".copilot");
    const claudeDir = envPath(env.CLAUDE_CONFIG_DIR, base, p);
    const claudeHome = claudeDir ?? p.join(home, ".claude");
    if (kind === "copilot") {
      userRoots = [copilotHome];
    } else if (kind === "claude") {
      userRoots = [claudeHome];
    } else if (kind === "opencode") {
      const xdgConfigHome = envPath(env.XDG_CONFIG_HOME, base, p) ?? p.join(home, ".config");
      userRoots = [p.join(xdgConfigHome, "opencode")];
      const overrideDir = envPath(env.OPENCODE_CONFIG_DIR, base, p);
      if (overrideDir) userRoots.push(overrideDir);
    }

    for (const spec of specs) {
      if (spec.scope === "project") {
        for (const dir of projDirs) {
          addEntry(p.join(dir, spec.rel), spec.kind);
        }
      } else if (spec.scope === "ancestors") {
        for (const dir of ancestorDirs) {
          const full = p.join(dir, spec.rel);
          addEntry(full, spec.kind);
          if (kind === "opencode" && spec.kind === "file") {
            addOpenCodeConfigPlugins(full, addAuto, p);
          }
        }
      } else if (spec.scope === "user") {
        for (const uroot of userRoots) {
          const full =
            spec.claudeRootJson && !claudeDir
              ? p.join(home, ".claude.json")
              : p.join(uroot, spec.rel);
          const extra = {
            ...(spec.profile ? { profile: spec.profile } : {}),
            ...(spec.skipSyncedMeta ? { skipSyncedMeta: true } : {}),
            ...(spec.skipInUse ? { skipInUse: true } : {}),
            ...(spec.activeCache ? { activeCache: spec.activeCache } : {}),
            ...(spec.profile ? { baseWorkTree: p.resolve(root ?? cwd) } : {}),
          };
          addEntry(full, spec.kind, extra);
          if (kind === "opencode" && spec.kind === "file") {
            addOpenCodeConfigPlugins(full, addAuto, p);
          }
          if (
            (spec.rel === "settings.json" ||
              spec.rel === "settings.local.json" ||
              spec.rel === "plugins/known_marketplaces.json") &&
            spec.kind === "file"
          ) {
            addLocalMarketplacesFromJson(full, addDir, p);
          }
        }
      }
    }

    // Environment-variable and machine-level paths per CLI (Class D).
    if (kind === "claude") {
      for (const dir of splitEnvPathList(env.CLAUDE_CODE_PLUGIN_DIRS, base, platform, p)) {
        addDir(dir);
      }
      const cacheOverride = envPath(env.CLAUDE_CODE_PLUGIN_CACHE_DIR, base, p);
      if (cacheOverride) addDir(cacheOverride, { activeCache: "claude", skipInUse: true });
      for (const seed of splitEnvPathList(env.CLAUDE_CODE_PLUGIN_SEED_DIR, base, platform, p)) {
        addDir(seed);
      }
      for (const mdir of machineDirsFor("claude", env, platform, p)) {
        addFile(p.join(mdir, "managed-settings.json"));
        addDir(p.join(mdir, "managed-settings.d"));
      }
    } else if (kind === "opencode") {
      const overrideFile = envPath(env.OPENCODE_CONFIG, base, p);
      if (overrideFile) {
        addFile(overrideFile, { profile: "opencode-config" });
        addOpenCodeConfigPlugins(overrideFile, addAuto, p);
      }
      for (const mdir of machineDirsFor("opencode", env, platform, p)) {
        addFile(p.join(mdir, "opencode.json"), { profile: "opencode-config" });
        addFile(p.join(mdir, "opencode.jsonc"), { profile: "opencode-config" });
        addDir(p.join(mdir, "plugins"));
        addDir(p.join(mdir, "plugin"));
        addDir(p.join(mdir, "tools"));
        addDir(p.join(mdir, "tool"));
      }
    }
  }
  return list;
}

/**
 * Resolves `targetPath` through `realpath`, walking up missing tail segments so short names
 * (`RUNNER~1`) and symlinked parents (`/var` -> `/private/var`) normalize even for absent files.
 */
async function canonicalTargetPath(targetPath, { realpathFn = realpath } = {}) {
  let current = resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = await realpathFn(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        throw new StartupFileGuardError(
          `Startup file guard could not resolve path (${err?.code ?? "error"}): ${targetPath}.`,
          { cause: err },
        );
      }
      const parent = dirname(current);
      if (parent === current) {
        return resolve(targetPath);
      }
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Normalizes ONLY the existing base prefix (to collapse Windows RUNNER~1 and macOS /var),
 * keeping symlink segments intact so entries remain keyed by the path the CLI reads (Class E).
 */
async function readPathCanonical(targetPath, deps) {
  const dir = dirname(resolve(targetPath));
  const name = basename(resolve(targetPath));
  // Only canonicalize ancestors that are NOT symlinks inside the target itself: call canonicalizeFn
  // directly only when the path is not itself a symlink, otherwise resolve its parent dir.
  let isLink = false;
  try {
    isLink = (await deps.lstatFn(targetPath)).isSymbolicLink();
  } catch (err) {
    if (!isAbsentError(err)) {
      throw new StartupFileGuardError(
        `Startup file guard could not stat path (${err?.code ?? "error"}): ${targetPath}.`,
        { cause: err },
      );
    }
  }
  if (!isLink) {
    return deps.canonicalizeFn(targetPath);
  }
  const parentReal = await deps.canonicalizeFn(dir);
  return join(parentReal, name);
}

function isAbsentError(err) {
  return err?.code === "ENOENT" || err?.code === "ENOTDIR";
}

function resolveDeps(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const realpathFn = deps.realpathFn ?? realpath;
  const canonicalizeFn =
    deps.canonicalizeFn ?? ((target) => canonicalTargetPath(target, { realpathFn }));
  return {
    platform,
    canonicalizeFn,
    realpathFn,
    lstatFn: deps.lstatFn ?? lstat,
    readFileFn: deps.readFileFn ?? readFile,
    readdirFn: deps.readdirFn ?? readdir,
    readlinkFn: deps.readlinkFn ?? readlink,
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isJsonObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function coversWorkTree(entry, baseWorkTree, platform) {
  if (typeof entry !== "string" || !baseWorkTree) return false;
  const p = pathApi(platform);
  const norm = (s) => (platform === "win32" ? p.resolve(s).toLowerCase() : p.resolve(s));
  const folder = norm(entry);
  const wt = norm(baseWorkTree);
  const rel = p.relative(folder, wt);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

function projectUserJson(parsed, profile, { baseWorkTree, platform }) {
  if (profile === "claude-json") {
    const projected = {};
    for (const key of CLAUDE_JSON_EXEC_KEYS) {
      if (Object.hasOwn(parsed, key)) projected[key] = parsed[key];
    }
    if (isJsonObject(parsed.projects)) {
      const projects = {};
      for (const [projKey, projVal] of Object.entries(parsed.projects)) {
        if (!isJsonObject(projVal)) continue;
        const entry = {};
        for (const k of CLAUDE_PROJECT_EXEC_KEYS) {
          if (Object.hasOwn(projVal, k)) entry[k] = projVal[k];
        }
        if (Object.keys(entry).length > 0) projects[projKey] = entry;
      }
      if (Object.keys(projects).length > 0) projected.projects = projects;
    }
    return projected;
  }

  const ignored = NON_EXEC_KEYS[profile] ?? {};
  const projected = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (Object.hasOwn(ignored, key)) continue;
    if (profile === "copilot-config" && key === "trustedFolders" && Array.isArray(value)) {
      const matching = value.filter((item) => coversWorkTree(item, baseWorkTree, platform));
      if (matching.length > 0) projected.trustedFolders = matching.sort();
      continue;
    }
    projected[key] = value;
  }
  return projected;
}

function hashJsonProfile(bytes, entryPath, profile, { baseWorkTree, platform }) {
  if (!VALID_PROFILES.has(profile)) {
    throw new StartupFileGuardError(
      `Startup file guard has an unknown JSON profile for path: ${entryPath}.`,
    );
  }
  const raw = Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes);
  const parsed = parseStrictJson(raw, { jsonc: JSONC_PROFILES.has(profile), label: entryPath });
  if (!isJsonObject(parsed)) {
    throw new StartupFileGuardError(
      `Startup file guard expected a JSON object in config file: ${entryPath}.`,
    );
  }
  const projected = projectUserJson(parsed, profile, { baseWorkTree, platform });
  if (Object.keys(projected).length === 0) return MISSING;
  return sha256(canonicalJson(projected));
}

async function hashSymlinkTarget(linkPath, deps, seen = new Set()) {
  let targetText;
  try {
    targetText = await deps.readlinkFn(linkPath);
  } catch (err) {
    if (isAbsentError(err)) return MISSING;
    throw new StartupFileGuardError(
      `Startup file guard could not read link (${err?.code ?? "error"}): ${linkPath}.`,
      { cause: err },
    );
  }
  const resolved = resolve(dirname(linkPath), targetText);
  let targetDigest = "missing";
  if (!seen.has(resolved)) {
    seen.add(resolved);
    try {
      const info = await deps.lstatFn(resolved);
      if (info.isSymbolicLink()) {
        targetDigest = (await hashSymlinkTarget(resolved, deps, seen)) ?? "missing";
      } else if (info.isDirectory()) {
        const sub = {};
        await walkDir(resolved, sub, deps, {});
        targetDigest = sha256(
          canonicalJson(
            Object.entries(sub)
              .sort()
              .map(([k, v]) => [k, v.hash]),
          ),
        );
      } else {
        targetDigest = sha256(await deps.readFileFn(resolved));
      }
    } catch (err) {
      if (!isAbsentError(err)) {
        throw new StartupFileGuardError(
          `Startup file guard could not read link target (${err?.code ?? "error"}): ${linkPath}.`,
          { cause: err },
        );
      }
    }
  } else {
    targetDigest = "cycle";
  }
  return sha256(`symlink:${targetText}\0${targetDigest}`);
}

async function hashEntry(entryPath, deps, meta = {}) {
  let stat;
  try {
    stat = await deps.lstatFn(entryPath);
  } catch (err) {
    if (isAbsentError(err)) return MISSING;
    throw new StartupFileGuardError(
      `Startup file guard could not stat path (${err?.code ?? "error"}): ${entryPath}.`,
      { cause: err },
    );
  }
  if (stat.isSymbolicLink()) {
    return hashSymlinkTarget(entryPath, deps);
  }
  if (stat.isDirectory()) {
    return sha256("dir");
  }
  let bytes;
  try {
    bytes = await deps.readFileFn(entryPath);
  } catch (err) {
    if (isAbsentError(err)) return MISSING;
    throw new StartupFileGuardError(
      `Startup file guard could not read file (${err?.code ?? "error"}): ${entryPath}.`,
      { cause: err },
    );
  }
  if (meta.profile) {
    return hashJsonProfile(bytes, entryPath, meta.profile, {
      baseWorkTree: meta.baseWorkTree,
      platform: deps.platform,
    });
  }
  return sha256(bytes);
}

async function walkDir(
  dirPath,
  files,
  deps,
  { skipSyncedMeta = false, skipInUse = false, visitedDirs = new Set() } = {},
) {
  const dirKey = pathKey(resolve(dirPath), deps.platform);
  if (visitedDirs.has(dirKey)) return;
  visitedDirs.add(dirKey);
  let entries;
  try {
    entries = await deps.readdirFn(dirPath, { withFileTypes: true });
  } catch (err) {
    if (isAbsentError(err)) return;
    throw new StartupFileGuardError(
      `Startup file guard could not list directory (${err?.code ?? "error"}): ${dirPath}.`,
      { cause: err },
    );
  }
  const subdirs = [];
  const leafEntries = [];
  for (const entry of entries) {
    if (skipInUse && entry.name === ".in_use") {
      continue;
    }
    if (
      skipSyncedMeta &&
      (CLAUDE_SYNCED_SKIP_NAMES.has(entry.name) || entry.name.endsWith(".meta.json"))
    ) {
      continue;
    }
    const childPath = join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      leafEntries.push({ childPath, isLink: true });
    } else if (entry.isDirectory()) {
      subdirs.push(childPath);
    } else {
      leafEntries.push({ childPath, isLink: false });
    }
  }
  await mapInBatches(leafEntries, HASH_BATCH_SIZE, async ({ childPath, isLink }) => {
    const canon = await readPathCanonical(childPath, deps);
    const key = pathKey(canon, deps.platform);
    if (Object.hasOwn(files, key)) return;
    const hash = isLink
      ? await hashSymlinkTarget(childPath, deps)
      : await hashEntry(childPath, deps);
    if (hash !== MISSING) {
      files[key] = { path: canon, hash };
    }
  });
  for (const sub of subdirs) {
    await walkDir(sub, files, deps, { skipSyncedMeta, skipInUse, visitedDirs });
  }
}

async function activePluginDirs(kind, cacheDir, deps) {
  const dirs = [];
  if (kind === "claude") {
    const manifestPath = join(dirname(cacheDir), "installed_plugins.json");
    let raw;
    try {
      raw = await deps.readFileFn(manifestPath, "utf8");
    } catch (err) {
      if (isAbsentError(err)) return [];
      throw new StartupFileGuardError(
        `Startup file guard could not read plugin manifest (${err?.code ?? "error"}): ${manifestPath}.`,
        { cause: err },
      );
    }
    const parsed = parseStrictJson(raw, { jsonc: false, label: manifestPath });
    if (isJsonObject(parsed?.plugins)) {
      for (const entries of Object.values(parsed.plugins)) {
        if (!Array.isArray(entries)) continue;
        for (const item of entries) {
          if (typeof item?.installPath === "string" && item.installPath !== "") {
            dirs.push(item.installPath);
          }
        }
      }
    }
    return dirs;
  }
  if (kind === "copilot") {
    const configPath = join(dirname(cacheDir), "config.json");
    let raw;
    try {
      raw = await deps.readFileFn(configPath, "utf8");
    } catch (err) {
      if (isAbsentError(err)) return [];
      throw new StartupFileGuardError(
        `Startup file guard could not read plugin manifest (${err?.code ?? "error"}): ${configPath}.`,
        { cause: err },
      );
    }
    const parsed = parseStrictJson(raw, { jsonc: true, label: configPath });
    const records = Array.isArray(parsed?.installedPlugins)
      ? parsed.installedPlugins
      : isJsonObject(parsed?.installedPlugins)
        ? Object.values(parsed.installedPlugins)
        : [];
    for (const item of records) {
      const target = item?.cachePath ?? item?.cache_path ?? item?.installPath ?? item?.path;
      if (typeof target === "string" && target !== "") dirs.push(target);
    }
    return dirs;
  }
  return dirs;
}

async function fingerprintPaths(paths, deps) {
  const files = {};
  const visitedDirs = new Set();
  for (const item of paths) {
    if (item.activeCache) {
      const activeDirs = await activePluginDirs(item.activeCache, item.path, deps);
      for (const adir of activeDirs) {
        await walkDir(adir, files, deps, { skipInUse: item.skipInUse === true, visitedDirs });
      }
      continue;
    }
    if (item.kind === "auto") {
      let info;
      try {
        info = await deps.lstatFn(item.path);
      } catch (err) {
        if (isAbsentError(err)) continue;
        throw new StartupFileGuardError(
          `Startup file guard could not stat path (${err?.code ?? "error"}): ${item.path}.`,
          { cause: err },
        );
      }
      if (info.isDirectory()) {
        await walkDir(item.path, files, deps, { visitedDirs });
        continue;
      }
    } else if (item.kind === "dir") {
      await walkDir(item.path, files, deps, {
        skipSyncedMeta: item.skipSyncedMeta === true,
        skipInUse: item.skipInUse === true,
        visitedDirs,
      });
      continue;
    }
    const canon = await readPathCanonical(item.path, deps);
    const hash = await hashEntry(item.path, deps, {
      profile: item.profile,
      baseWorkTree: item.baseWorkTree,
    });
    if (hash !== MISSING) {
      files[pathKey(canon, deps.platform)] = {
        path: canon,
        hash,
        ...(item.profile ? { profile: item.profile } : {}),
        ...(item.baseWorkTree ? { baseWorkTree: item.baseWorkTree } : {}),
      };
    }
  }
  return files;
}

function mergeDiffs(changes, beforeFiles, afterFiles) {
  const allKeys = new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)]);
  let changed = false;
  for (const key of allKeys) {
    const before = Object.hasOwn(beforeFiles, key) ? beforeFiles[key] : null;
    const after = Object.hasOwn(afterFiles, key) ? afterFiles[key] : null;
    const beforeHash = before?.hash ?? MISSING;
    const afterHash = after?.hash ?? MISSING;
    if (beforeHash === afterHash) continue;
    if (!Object.hasOwn(changes, key)) {
      const profile = after?.profile ?? before?.profile;
      const baseWorkTree = after?.baseWorkTree ?? before?.baseWorkTree;
      changes[key] = {
        path: after?.path ?? before?.path ?? key,
        expectedHash: beforeHash,
        ...(profile ? { profile } : {}),
        ...(baseWorkTree ? { baseWorkTree } : {}),
      };
      changed = true;
    }
  }
  return changed;
}

function normalizeGuard(guard) {
  return {
    changes: isJsonObject(guard?.changes) ? { ...guard.changes } : {},
    ...(guard?.pending ? { pending: guard.pending } : {}),
  };
}

function pruneGuard(state, guard) {
  const hasChanges = Object.keys(guard.changes).length > 0;
  const hasPending = Boolean(guard.pending);
  if (!hasChanges && !hasPending) {
    const had = Object.hasOwn(state, "startupFileGuard");
    delete state.startupFileGuard;
    return had;
  }
  state.startupFileGuard = {
    ...(hasChanges ? { changes: guard.changes } : {}),
    ...(hasPending ? { pending: guard.pending } : {}),
  };
  return true;
}

function refusalMessage(roleName, paths) {
  const list = paths.join(", ");
  return (
    `Startup file guard refused the ${roleName} turn because startup files changed: ${list}. ` +
    `Restore each listed path to its pre-change state to clear this refusal (an added file must be removed), ` +
    `or abort and rerun without --worker-no-shell or --worker-no-browser if the change is intended. ` +
    `The user or another process can also have made the change, because the runtime cannot prove the actor.`
  );
}

/**
 * Captures the pre-spawn fingerprint of all startup paths for every CLI in `agentKinds` (or `agentKind`)
 * and stores it under `state.startupFileGuard.pending`. Does nothing when neither policy flag is set.
 */
export async function captureStartupFilesBeforeWorkerTurn({
  state,
  cwd,
  root,
  agentKind,
  agentKinds,
  env = process.env,
  deps: rawDeps,
}) {
  if (!policyEnabled(state)) {
    return { stateChanged: false };
  }
  const deps = resolveDeps(rawDeps);
  const paths = startupFilePaths({
    cwd,
    root,
    agentKind,
    agentKinds,
    env,
    platform: deps.platform,
  });
  const files = await fingerprintPaths(paths, deps);
  const guard = normalizeGuard(state.startupFileGuard);
  guard.pending = { paths, files };
  pruneGuard(state, guard);
  return { stateChanged: true };
}

/**
 * Compares the current startup paths against `state.startupFileGuard.pending`, records any added,
 * changed, or removed path with its pre-change hash, and clears `pending`. Removes
 * `state.startupFileGuard` completely when no diff remains.
 */
export async function recordStartupFilesAfterWorkerTurn({ state, deps: rawDeps }) {
  const pending = state?.startupFileGuard?.pending;
  if (!pending) {
    return { stateChanged: false, changedPaths: [] };
  }
  const deps = resolveDeps(rawDeps);
  const afterFiles = await fingerprintPaths(pending.paths, deps);
  const guard = normalizeGuard(state.startupFileGuard);
  mergeDiffs(guard.changes, pending.files ?? {}, afterFiles);
  delete guard.pending;
  pruneGuard(state, guard);
  return {
    stateChanged: true,
    changedPaths: Object.values(guard.changes)
      .map((entry) => entry.path)
      .sort(),
  };
}

/**
 * Settles any `pending` baseline when `canSettlePending` is true, then verifies every recorded
 * path matches its pre-change hash. Refuses to settle or clear `pending` when `canSettlePending`
 * is false (for example, while the previous turn process may still be alive).
 */
export async function checkStartupFilesBeforeTurn({
  state,
  roleName = "child",
  canSettlePending = true,
  deps: rawDeps,
}) {
  if (!state?.startupFileGuard) {
    return { refused: false, paths: [], error: null, stateChanged: false };
  }
  const guard = normalizeGuard(state.startupFileGuard);
  if (guard.pending && !canSettlePending) {
    return {
      refused: true,
      paths: [],
      error: `Startup file guard refused the ${roleName} turn because the previous turn process may still be running and its pending startup file baseline cannot be settled.`,
      stateChanged: false,
    };
  }
  const deps = resolveDeps(rawDeps);
  let stateChanged = false;

  if (guard.pending) {
    const afterFiles = await fingerprintPaths(guard.pending.paths, deps);
    mergeDiffs(guard.changes, guard.pending.files ?? {}, afterFiles);
    delete guard.pending;
    stateChanged = true;
  }

  const remaining = [];
  for (const key of Object.keys(guard.changes).sort()) {
    const entry = guard.changes[key];
    const currentHash = await hashEntry(entry.path, deps, {
      profile: entry.profile,
      baseWorkTree: entry.baseWorkTree,
    });
    if (currentHash === entry.expectedHash) {
      delete guard.changes[key];
      stateChanged = true;
    } else {
      remaining.push(entry.path);
    }
  }

  if (stateChanged) {
    pruneGuard(state, guard);
  }

  if (remaining.length > 0) {
    return {
      refused: true,
      paths: remaining,
      error: refusalMessage(roleName, remaining),
      stateChanged,
    };
  }
  return { refused: false, paths: [], error: null, stateChanged };
}

/**
 * Validates a persisted `startupFileGuard` object loaded from a transcript for `--continue-from`.
 */
export function validateStartupFileGuard(value, label) {
  if (value === undefined || value === null) return null;
  if (!isJsonObject(value)) {
    throw new Error(`${label} has an invalid startupFileGuard field.`);
  }
  const out = {};
  if (value.changes !== undefined) {
    if (!isJsonObject(value.changes)) {
      throw new Error(`${label} has an invalid startupFileGuard.changes field.`);
    }
    const changes = {};
    for (const [key, entry] of Object.entries(value.changes)) {
      if (
        !isJsonObject(entry) ||
        typeof entry.path !== "string" ||
        entry.path === "" ||
        (entry.expectedHash !== null && !isSha256Hex(entry.expectedHash)) ||
        (entry.profile !== undefined &&
          (typeof entry.profile !== "string" || !VALID_PROFILES.has(entry.profile)))
      ) {
        throw new Error(`${label} has an invalid startupFileGuard change entry.`);
      }
      changes[key] = {
        path: entry.path,
        expectedHash: entry.expectedHash,
        ...(entry.profile ? { profile: entry.profile } : {}),
        ...(typeof entry.baseWorkTree === "string" ? { baseWorkTree: entry.baseWorkTree } : {}),
      };
    }
    if (Object.keys(changes).length > 0) out.changes = changes;
  }
  if (value.pending !== undefined) {
    if (
      !isJsonObject(value.pending) ||
      !Array.isArray(value.pending.paths) ||
      !isJsonObject(value.pending.files)
    ) {
      throw new Error(`${label} has an invalid startupFileGuard.pending field.`);
    }
    out.pending = value.pending;
  }
  return Object.keys(out).length > 0 ? out : null;
}
