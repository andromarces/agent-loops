// Fingerprints CLI startup files that can run code or start programs once at run start for
// `--worker-no-shell` and `--worker-no-browser` runs, then compares before every spawn (ADR 0317).
// Content is compared by SHA-256 and never returned, logged, or stored.
import { readFileSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { isSha256Hex, sha256 } from "./hash.mjs";
import { isJsonObject } from "./json.mjs";
import { mapInBatches } from "./map-in-batches.mjs";

const MISSING = null;
const HASH_BATCH_SIZE = 32;
const PID_FILE_NAME = /^\d+$/;

/** Raised when a startup path cannot be read, listed, resolved, or parsed. */
export class StartupFileGuardError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "StartupFileGuardError";
  }
}

// Non-executable keys each CLI rewrites in normal use (with reason per key).
// Every other key in these user-level JSON/JSONC files is fingerprinted so unknown keys fail closed.
export const NON_EXEC_KEYS = {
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
  "known-marketplaces": {
    lastUpdated: "marketplace refresh timestamp",
  },
  "installed-plugins": {
    installedAt: "initial install timestamp",
    lastUpdated: "plugin update or refresh timestamp",
  },
};

// Documented display-only marketplace catalog fields per CLI and position (ADR 0317).
// Every other field (loading fields, undocumented positions, and unknown fields) stays covered.
// Sources: Claude Code marketplace-reference & manifest-reference; GitHub Copilot cli-plugin-reference.
export const MARKETPLACE_CATALOG_DISPLAY_KEYS = {
  claude: {
    top: {
      $schema: "JSON Schema URL for editor autocomplete, ignored at load time",
      description: "marketplace description shown to users",
      owner: "maintainer contact metadata",
      version: "marketplace manifest version",
    },
    metadata: {
      description: "alternate marketplace description",
      version: "alternate marketplace version",
    },
    plugin: {
      author: "plugin author display metadata",
      category: "free-form catalog category",
      description: "plugin listing description",
      displayName: "human-readable UI name",
      homepage: "plugin documentation URL",
      keywords: "discovery keywords",
      license: "SPDX license identifier",
      repository: "source repository URL",
      tags: "free-form search tags",
    },
  },
  copilot: {
    top: {
      owner: "marketplace owner contact metadata",
    },
    metadata: {
      description: "marketplace description",
      version: "marketplace catalog version",
    },
    plugin: {
      author: "plugin author display metadata",
      category: "plugin category",
      description: "plugin description",
      homepage: "plugin homepage URL",
      keywords: "search keywords",
      license: "license identifier",
      repository: "source repository URL",
      tags: "additional tags",
    },
  },
};

function intersectDisplayMap(a, b) {
  const out = {};
  for (const [key, reason] of Object.entries(a)) {
    if (Object.hasOwn(b, key)) out[key] = reason;
  }
  return out;
}

function catalogDisplayKeysFor(profile) {
  if (profile === "claude-marketplace-catalog") return MARKETPLACE_CATALOG_DISPLAY_KEYS.claude;
  if (profile === "copilot-marketplace-catalog") return MARKETPLACE_CATALOG_DISPLAY_KEYS.copilot;
  return {
    top: intersectDisplayMap(
      MARKETPLACE_CATALOG_DISPLAY_KEYS.claude.top,
      MARKETPLACE_CATALOG_DISPLAY_KEYS.copilot.top,
    ),
    metadata: intersectDisplayMap(
      MARKETPLACE_CATALOG_DISPLAY_KEYS.claude.metadata,
      MARKETPLACE_CATALOG_DISPLAY_KEYS.copilot.metadata,
    ),
    plugin: intersectDisplayMap(
      MARKETPLACE_CATALOG_DISPLAY_KEYS.claude.plugin,
      MARKETPLACE_CATALOG_DISPLAY_KEYS.copilot.plugin,
    ),
  };
}

function isCatalogProfile(profile) {
  return (
    profile === "claude-marketplace-catalog" ||
    profile === "copilot-marketplace-catalog" ||
    profile === "shared-marketplace-catalog"
  );
}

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

const CLAUDE_SYNCED_SKIP_NAMES = new Set([".last-complete-round", ".marketplaces.json"]);

// Single data table of documented startup locations across Copilot, Claude Code, and OpenCode.
// All three CLIs are always covered because set-model or a fallback can switch CLI mid-run.
export const STARTUP_PATH_SPECS = [
  // GitHub Copilot CLI — project (cwd up to repo root)
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/hooks",
    kind: "dir",
    perFile: "hooks",
    source: "copilot help hooks",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/extensions",
    kind: "dir",
    perFile: "extensions",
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
    marketplaces: true,
    source: "copilot help config",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".github/copilot/settings.local.json",
    kind: "file",
    marketplaces: true,
    source: "copilot help config",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".claude/settings.json",
    kind: "file",
    marketplaces: true,
    source: "copilot help hooks",
  },
  {
    cli: "copilot",
    scope: "project",
    rel: ".claude/settings.local.json",
    kind: "file",
    marketplaces: true,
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
  {
    cli: "copilot",
    scope: "user",
    rel: "hooks",
    kind: "dir",
    perFile: "hooks",
    source: "copilot help hooks",
  },
  {
    cli: "copilot",
    scope: "user",
    rel: "extensions",
    kind: "dir",
    perFile: "extensions",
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
    marketplaces: true,
    source: "copilot help config",
  },
  {
    cli: "copilot",
    scope: "user",
    rel: "config.json",
    kind: "file",
    profile: "copilot-config",
    marketplaces: true,
    source: "copilot help config",
  },
  {
    cli: "copilot",
    scope: "user",
    rel: "mcp-config.json",
    kind: "file",
    source: "copilot help mcp",
  },
  {
    cli: "copilot",
    scope: "user",
    rel: "lsp-config.json",
    kind: "file",
    source: "copilot help lsp",
  },
  // Claude Code — project (cwd up to repo root)
  {
    cli: "claude",
    scope: "project",
    rel: ".claude/settings.json",
    kind: "file",
    marketplaces: true,
    source: "Claude Code settings docs",
  },
  {
    cli: "claude",
    scope: "project",
    rel: ".claude/settings.local.json",
    kind: "file",
    marketplaces: true,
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
    marketplaces: true,
    source: "Claude Code settings docs",
  },
  {
    cli: "claude",
    scope: "user",
    rel: "settings.local.json",
    kind: "file",
    profile: "claude-settings",
    marketplaces: true,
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
  // OpenCode — user ($XDG_CONFIG_HOME/opencode and $OPENCODE_CONFIG_DIR)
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

// Plugin-root entries shared by ~/.claude/plugins and $CLAUDE_CODE_PLUGIN_CACHE_DIR.
// `marketplaces/` and `repos/` are refreshed clone containers, not loaded directly; loaded code
// is covered via `installed_plugins.json` cache version dirs, local in-place sources, and `synced/`.
const CLAUDE_PLUGIN_ROOT_SPECS = [
  { rel: "installed_plugins.json", kind: "file", profile: "installed-plugins" },
  {
    rel: "known_marketplaces.json",
    kind: "file",
    profile: "known-marketplaces",
    marketplaces: true,
  },
  { rel: "config.json", kind: "file" },
  { rel: "cache", kind: "dir", activeCache: "claude", skipInUseDepth: 0 },
  { rel: "synced", kind: "dir", skipSyncedMeta: true, skipInUseDepth: 2 },
  { rel: "mcpb", kind: "dir" },
];

/** Whether `state` opts into the startup file guard or carries a stored baseline. */
export function startupGuardActive(state) {
  return (
    state?.workerNoShell === true ||
    state?.workerNoBrowser === true ||
    Boolean(state?.startupFileGuard)
  );
}

function pathApi(platform = process.platform) {
  return platform === "win32" ? win32 : posix;
}

function pathKey(targetPath, platform = process.platform) {
  return platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

function homeDir(env = process.env) {
  return env.HOME || (process.platform === "win32" ? env.USERPROFILE : "") || homedir();
}

function expandHome(value, home, p) {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return p.join(home, value.slice(2));
  return value;
}

function envPath(value, base, home, p = pathApi()) {
  if (typeof value !== "string" || value === "") return null;
  return p.resolve(base, expandHome(value, home, p));
}

function splitEnvPathList(value, base, home, platform, p, { skipRelative = false } = {}) {
  if (typeof value !== "string" || value.trim() === "") return [];
  const delim = platform === "win32" ? ";" : ":";
  const out = [];
  for (const raw of value.split(delim)) {
    const part = raw.trim();
    if (!part) continue;
    const expanded = expandHome(part, home, p);
    if (skipRelative && !p.isAbsolute(expanded)) continue;
    out.push(p.resolve(base, expanded));
  }
  return out;
}

function primaryCheckoutRootSync(workTreeRoot, p) {
  let raw;
  try {
    raw = readFileSync(p.join(workTreeRoot, ".git"), "utf8");
  } catch {
    return workTreeRoot;
  }
  const match = raw.match(/^gitdir:\s*(.+?)\s*$/m);
  if (!match) return workTreeRoot;
  const gitDir = p.resolve(workTreeRoot, match[1]);
  let commonRel = "..";
  try {
    commonRel = readFileSync(p.join(gitDir, "commondir"), "utf8").trim() || "..";
  } catch {
    // Keep default parent fallback when commondir is absent.
  }
  const commonDir = p.resolve(gitDir, commonRel);
  return p.basename(commonDir) === ".git" ? p.dirname(commonDir) : workTreeRoot;
}

function dirChain(from, stopAt, p) {
  const stop = stopAt ? p.resolve(stopAt) : null;
  const dirs = [];
  let current = p.resolve(from);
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
  if (!inside) return resolvedCwd === resolvedRoot ? [resolvedRoot] : [resolvedRoot, resolvedCwd];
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

function isAbsentError(err) {
  return err?.code === "ENOENT" || err?.code === "ENOTDIR";
}

function pushUnique(list, seen, entry, platform) {
  const key = `${entry.kind}:${pathKey(entry.path, platform)}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(entry);
}

/**
 * Parses JSONC strictly (accepts BOM, `//` and block comments, trailing commas after values, and
 * blank files as `{}`). Comments separate tokens like whitespace, `{,}` and `[,]` are rejected,
 * and unterminated comments/strings or trailing tokens throw `StartupFileGuardError`.
 */
export function parseStrictJson(raw, { label = "config" } = {}) {
  const text = String(raw).replace(/^\uFEFF/, "");
  if (text.trim() === "") return {};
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
      stripped += i < text.length ? "\n" : " ";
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
      // Replace comment with a space so split tokens never join.
      stripped += " ";
      continue;
    }
    stripped += ch;
  }
  if (inString) {
    throw new StartupFileGuardError(
      `Startup file guard could not parse JSONC config file (unterminated string): ${label}.`,
    );
  }
  if (stripped.trim() === "") return {};
  let cleaned = "";
  let lastNonWs = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') {
        inString = false;
        lastNonWs = '"';
      }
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
      const followsValue =
        lastNonWs !== "" && lastNonWs !== "{" && lastNonWs !== "[" && lastNonWs !== ",";
      if (followsValue && (stripped[j] === "}" || stripped[j] === "]")) {
        continue;
      }
    }
    cleaned += ch;
    if (!/\s/.test(ch)) lastNonWs = ch;
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new StartupFileGuardError(
      `Startup file guard could not parse JSONC config file: ${label}.`,
    );
  }
}

function readJsonStrictIfPresent(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    if (isAbsentError(err)) return null;
    throw new StartupFileGuardError(
      `Startup file guard could not read config file (${err?.code ?? "error"}): ${filePath}.`,
      { cause: err },
    );
  }
  const parsed = parseStrictJson(raw, { label: filePath });
  if (!isJsonObject(parsed)) {
    throw new StartupFileGuardError(
      `Startup file guard expected a JSON object in config file: ${filePath}.`,
    );
  }
  return parsed;
}

function resolveLocalRef(ref, baseDir, home, p) {
  if (typeof ref !== "string" || ref.trim() === "") return null;
  if (ref.startsWith("file://")) {
    try {
      return fileURLToPath(ref);
    } catch {
      return null;
    }
  }
  const expanded = expandHome(ref, home, p);
  if (
    expanded.startsWith("./") ||
    expanded.startsWith("../") ||
    expanded.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(expanded)
  ) {
    return p.resolve(baseDir, expanded);
  }
  return null;
}

function resolveOpenCodeFileRef(rawRef, baseDir, home, p) {
  const ref = rawRef.trim();
  if (ref === "") return null;
  return p.resolve(baseDir, expandHome(ref, home, p));
}

function collectAndExpandOpenCodeRefs(value, baseDir, home, env, addFile, p) {
  if (typeof value === "string") {
    let out = value;
    if (out.includes("{env:")) {
      out = out.replace(/\{env:([^}]+)\}/g, (_match, rawName) => {
        const name = rawName.trim();
        return typeof env[name] === "string" ? env[name] : "";
      });
    }
    if (out.includes("{file:")) {
      out = out.replace(/\{file:([^}]+)\}/g, (_match, rawRef) => {
        const target = resolveOpenCodeFileRef(rawRef, baseDir, home, p);
        if (!target) return "";
        addFile(target);
        try {
          return readFileSync(target, "utf8").trim();
        } catch (err) {
          if (isAbsentError(err)) return "";
          throw new StartupFileGuardError(
            `Startup file guard could not read referenced file (${err?.code ?? "error"}): ${target}.`,
            { cause: err },
          );
        }
      });
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAndExpandOpenCodeRefs(item, baseDir, home, env, addFile, p);
  } else if (isJsonObject(value)) {
    for (const item of Object.values(value)) {
      collectAndExpandOpenCodeRefs(item, baseDir, home, env, addFile, p);
    }
  }
  return value;
}

function addOpenCodeConfigRefs(configFile, addPluginDir, addPath, addFile, home, env, p) {
  const parsed = readJsonStrictIfPresent(configFile);
  if (!parsed) return;
  const baseDir = p.dirname(configFile);
  // Collect all `{file:...}` entries across the entire config so edits to referenced files refuse.
  collectAndExpandOpenCodeRefs(parsed, baseDir, home, env, addFile, p);
  const expand = (val) =>
    typeof val === "string"
      ? collectAndExpandOpenCodeRefs(val, baseDir, home, env, addFile, p)
      : val;
  for (const key of ["plugin", "plugins"]) {
    const arr = parsed[key];
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      const spec =
        typeof entry === "string"
          ? entry
          : Array.isArray(entry)
            ? entry[0]
            : isJsonObject(entry)
              ? (entry.package ?? entry.path)
              : null;
      const expanded = expand(spec);
      const target = resolveLocalRef(expanded, baseDir, home, p);
      if (!target) continue;
      addPluginDir(target, { name: String(expanded), kind: "auto", source: { configFile } });
    }
  }
  for (const key of ["provider", "providers"]) {
    const map = parsed[key];
    if (!isJsonObject(map)) continue;
    for (const prov of Object.values(map)) {
      if (!isJsonObject(prov)) continue;
      for (const field of ["npm", "package"]) {
        const target = resolveLocalRef(expand(prov[field]), baseDir, home, p);
        if (target) addPath(target, "auto");
      }
      if (!isJsonObject(prov.models)) continue;
      for (const model of Object.values(prov.models)) {
        if (!isJsonObject(model)) continue;
        const pkg = resolveLocalRef(expand(model.package), baseDir, home, p);
        if (pkg) addPath(pkg, "auto");
        if (isJsonObject(model.provider)) {
          for (const field of ["npm", "package"]) {
            const target = resolveLocalRef(expand(model.provider[field]), baseDir, home, p);
            if (target) addPath(target, "auto");
          }
        }
      }
    }
  }
}

function copilotHomeDir(cwd, env = process.env, platform = process.platform) {
  const p = pathApi(platform);
  const home = homeDir(env);
  return envPath(env.COPILOT_HOME, p.resolve(cwd), home, p) ?? p.join(home, ".copilot");
}

function copilotCacheHomeDir(
  cwd,
  env = process.env,
  home = homeDir(env),
  platform = process.platform,
) {
  const p = pathApi(platform);
  const override = envPath(env.COPILOT_CACHE_HOME, p.resolve(cwd), home, p);
  if (override) return override;
  if (platform === "darwin") return p.join(home, "Library", "Caches", "copilot");
  if (platform === "win32") {
    const localApp =
      envPath(env.LOCALAPPDATA, p.resolve(cwd), home, p) ?? p.join(home, "AppData", "Local");
    return p.join(localApp, "copilot");
  }
  const xdgCache = envPath(env.XDG_CACHE_HOME, p.resolve(cwd), home, p) ?? p.join(home, ".cache");
  return p.join(xdgCache, "copilot");
}

function validSessionId(id) {
  return (
    typeof id === "string" &&
    id !== "" &&
    id !== "." &&
    id !== ".." &&
    !id.includes("/") &&
    !id.includes("\\")
  );
}

const MARKETPLACE_CATALOG_PATHS = {
  copilot: [
    "marketplace.json",
    ".plugin/marketplace.json",
    ".github/plugin/marketplace.json",
    ".claude-plugin/marketplace.json",
  ],
  claude: [".claude-plugin/marketplace.json"],
};

function marketplaceRootForCatalog(catalogPath, p) {
  const dir = p.dirname(catalogPath);
  const base = p.basename(dir);
  if (base === ".claude-plugin" || base === ".plugin") return p.dirname(dir);
  if (base === "plugin" && p.basename(p.dirname(dir)) === ".github") {
    return p.dirname(p.dirname(dir));
  }
  return dir;
}

function canonicalDisplay(target, p) {
  const resolved = p.resolve(target);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function workTreePluginRefusal(pluginName, pluginDir, source = null, p = pathApi()) {
  const remedy = source?.configFile
    ? `Remove the plugin entry from ${canonicalDisplay(source.configFile, p)}, or run in a work tree outside its directory.`
    : `Uninstall the plugin and remove each setting that enables it, or run in a work tree outside its directory.`;
  return new StartupFileGuardError(
    `Startup file guard refused to start because plugin "${pluginName}" loads from "${pluginDir}", ` +
      `which is the work tree root or contains it. ${remedy}`,
  );
}

function collectEnabledPlugins(parsed, targetSet) {
  if (!isJsonObject(parsed?.enabledPlugins)) return;
  for (const [id, enabled] of Object.entries(parsed.enabledPlugins)) {
    if (enabled === true) targetSet.add(id);
  }
}

function extractInstallRecords(cli, parsed) {
  const out = [];
  if (cli === "claude" && isJsonObject(parsed?.plugins)) {
    for (const [id, entries] of Object.entries(parsed.plugins)) {
      if (!Array.isArray(entries) || entries.length === 0) out.push({ id, dir: null });
      else
        for (const item of entries) {
          out.push({
            id,
            dir:
              typeof item?.installPath === "string" && item.installPath ? item.installPath : null,
          });
        }
    }
  } else if (cli === "copilot") {
    const entries = Array.isArray(parsed?.installedPlugins)
      ? parsed.installedPlugins.map((item) => [null, item])
      : isJsonObject(parsed?.installedPlugins)
        ? Object.entries(parsed.installedPlugins)
        : [];
    for (const [key, item] of entries) {
      const id =
        isJsonObject(item) && typeof item.name === "string" && typeof item.marketplace === "string"
          ? `${item.name}@${item.marketplace}`
          : isJsonObject(item) && typeof item.id === "string"
            ? item.id
            : key;
      const dir = isJsonObject(item)
        ? (item.cachePath ?? item.cache_path ?? item.installPath ?? item.path ?? null)
        : null;
      out.push({
        id: typeof id === "string" && id !== "" ? id : null,
        dir: typeof dir === "string" && dir !== "" ? dir : null,
      });
    }
  }
  return out;
}

function collectInstallRecordPlugins(cli, filePath, targetSet, addPluginDir, extra = {}) {
  const parsed = readJsonStrictIfPresent(filePath);
  if (!parsed) return;
  for (const { id, dir } of extractInstallRecords(cli, parsed)) {
    if (id) targetSet.add(id);
    if (dir) addPluginDir(dir, { name: id || dir, extra });
  }
}

function resolveMarketplacePluginDir(mktRoot, pluginRoot, src, cli, p, platform) {
  if (typeof src !== "string" || src.trim() === "" || src.includes("://")) return null;
  if (
    src.startsWith("/") ||
    src.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(src) ||
    src.includes("..")
  ) {
    return null;
  }
  if (src === ".") return p.resolve(mktRoot);
  if (src.startsWith("./") || (platform === "win32" && src.startsWith(".\\"))) {
    // Claude Code refuses backslashes after `./` on macOS and Linux.
    if (cli === "claude" && platform !== "win32" && src.includes("\\")) return null;
    // `./` resolves from the marketplace root without metadata.pluginRoot.
    return p.resolve(mktRoot, src);
  }
  if (src.includes("/") || src.includes("\\")) {
    // Copilot resolves relative paths with separators from the marketplace root; Claude Code
    // requires a leading `./` for non-bare paths.
    return cli === "copilot" ? p.resolve(mktRoot, src) : null;
  }
  // Bare plugin name resolves under metadata.pluginRoot (Claude Code requires pluginRoot; Copilot
  // falls back to the marketplace root).
  if (cli === "claude") return pluginRoot ? p.resolve(pluginRoot, src) : null;
  return p.resolve(pluginRoot ?? mktRoot, src);
}

function addLocalMarketplacePluginDirs(
  mktRoot,
  catalogPath,
  mktName,
  cli,
  selectedSet,
  coverSource,
  addPluginDir,
  addCatalogFile,
  p,
  platform,
) {
  const catalog = readJsonStrictIfPresent(catalogPath);
  if (!catalog) return false;
  const selectedNames = [];
  const pluginRoot =
    typeof catalog.metadata?.pluginRoot === "string" && catalog.metadata.pluginRoot.trim() !== ""
      ? p.resolve(mktRoot, catalog.metadata.pluginRoot)
      : null;
  if (Array.isArray(catalog.plugins)) {
    for (const plugin of catalog.plugins) {
      const pluginName = typeof plugin?.name === "string" ? plugin.name : null;
      if (!pluginName || !mktName) continue;
      const pluginId = `${pluginName}@${mktName}`;
      // Union of enabled settings layers and install records; unselected plugins do not count.
      if (!selectedSet.has(pluginId)) continue;
      selectedNames.push(pluginName);
      // Marketplace kind decides source coverage: local sources are always covered (with the
      // work-tree check); sources inside a CLI-refreshed clone directory are skipped.
      if (!coverSource) continue;
      const pluginDir = resolveMarketplacePluginDir(
        mktRoot,
        pluginRoot,
        plugin?.source,
        cli,
        p,
        platform,
      );
      if (!pluginDir) continue;
      addPluginDir(pluginDir, { name: pluginId });
    }
  }
  addCatalogFile(catalogPath, selectedNames, cli);
  return true;
}

function collectMarketplacesFromJson(
  filePath,
  isKnownMarketplaces,
  cli,
  selectedSet,
  pending,
  p,
  baseDirOverride = null,
) {
  const parsed = readJsonStrictIfPresent(filePath);
  if (!parsed) return;
  collectEnabledPlugins(parsed, selectedSet);
  const baseDir = baseDirOverride ?? p.dirname(filePath);
  const named = [];
  if (isJsonObject(parsed.extraKnownMarketplaces)) {
    named.push(...Object.entries(parsed.extraKnownMarketplaces));
  }
  if (isJsonObject(parsed.marketplaces)) {
    named.push(...Object.entries(parsed.marketplaces));
  }
  if (isKnownMarketplaces) {
    named.push(...Object.entries(parsed));
  }
  for (const [mktName, entry] of named) {
    pending.push({ mktName, entry, baseDir, cli });
  }
}

/**
 * Returns the startup files and directories for Copilot, Claude Code, and OpenCode.
 * `codex` and `agy` have no path list (ADR 0317).
 * @param {{ cwd: string, root?: string, env?: NodeJS.ProcessEnv, platform?: string }} options
 */
export function startupFilePaths({ cwd, root, env = process.env, platform = process.platform }) {
  const p = pathApi(platform);
  const base = p.resolve(cwd);
  const resolvedRoot = p.resolve(root ?? cwd);
  const home = homeDir(env);
  const projDirs = projectDirs(cwd, resolvedRoot, p);
  const ancestorDirs = dirChain(cwd, null, p);
  const list = [];
  const seen = new Set();
  const addEntry = (path, kind, extra = {}) =>
    pushUnique(list, seen, { path: p.resolve(path), kind, ...extra }, platform);
  const addDir = (path, extra = {}) => addEntry(path, "dir", extra);
  const addFile = (path, extra = {}) => addEntry(path, "file", extra);
  const addAuto = (path) => addEntry(path, "auto");
  const catalogEntries = new Map();
  const addCatalogFile = (catalogPath, selectedNames, cli) => {
    const resolved = p.resolve(catalogPath);
    const key = pathKey(resolved, platform);
    const existing = catalogEntries.get(key);
    if (existing) {
      for (const name of selectedNames) existing.names.add(name);
      existing.clis.add(cli);
      return;
    }
    catalogEntries.set(key, { names: new Set(selectedNames), clis: new Set([cli]) });
    addFile(resolved, { profile: `${cli}-marketplace-catalog`, selectedNames: [] });
  };
  // Single entry function for every non-container plugin directory: checks work tree containment
  // before adding the digest with `.git` skipped.
  const addPluginDir = (
    pluginPath,
    { name = pluginPath, kind = "dir", source = null, extra = {} } = {},
  ) => {
    if (coversWorkTree(pluginPath, resolvedRoot, platform)) {
      throw workTreePluginRefusal(name, canonicalDisplay(pluginPath, p), source, p);
    }
    addEntry(pluginPath, kind, { ...extra, skipGit: true });
  };

  const copilotHome = copilotHomeDir(cwd, env, platform);
  const primaryRoot = primaryCheckoutRootSync(resolvedRoot, p);
  const claudeDir = envPath(env.CLAUDE_CONFIG_DIR, base, home, p);
  const claudeHome = claudeDir ?? p.join(home, ".claude");
  const xdgConfigHome = envPath(env.XDG_CONFIG_HOME, base, home, p) ?? p.join(home, ".config");
  const openCodeRoots = [p.join(xdgConfigHome, "opencode")];
  const openCodeOverride = envPath(env.OPENCODE_CONFIG_DIR, base, home, p);
  if (openCodeOverride) openCodeRoots.push(openCodeOverride);

  const userRootsByCli = {
    copilot: [copilotHome],
    claude: [claudeHome],
    opencode: openCodeRoots,
  };

  const selectedPlugins = { copilot: new Set(), claude: new Set() };
  const pendingMarketplaces = [];
  collectInstallRecordPlugins(
    "copilot",
    p.join(copilotHome, "config.json"),
    selectedPlugins.copilot,
    addPluginDir,
  );

  for (const spec of STARTUP_PATH_SPECS) {
    if (spec.activeCache) continue;
    if (spec.scope === "project") {
      for (const dir of projDirs) {
        const full = p.join(dir, spec.rel);
        addEntry(full, spec.kind, spec.perFile ? { perFile: spec.perFile } : {});
        if (spec.marketplaces) {
          // Claude Code resolves relative marketplace paths in repo settings against the primary
          // checkout; Copilot resolves them against the repository/work-tree root.
          collectMarketplacesFromJson(
            full,
            false,
            spec.cli,
            selectedPlugins[spec.cli],
            pendingMarketplaces,
            p,
            spec.cli === "claude" ? primaryRoot : resolvedRoot,
          );
        }
      }
    } else if (spec.scope === "ancestors") {
      for (const dir of ancestorDirs) {
        const full = p.join(dir, spec.rel);
        addEntry(
          full,
          spec.kind,
          spec.cli === "opencode" &&
            (spec.rel === ".opencode/plugins" || spec.rel === ".opencode/plugin")
            ? { skipGit: true }
            : {},
        );
        if (spec.cli === "opencode" && spec.kind === "file") {
          addOpenCodeConfigRefs(full, addPluginDir, addAuto, addFile, home, env, p);
        }
      }
    } else if (spec.scope === "user") {
      for (const uroot of userRootsByCli[spec.cli]) {
        const full =
          spec.claudeRootJson && !claudeDir
            ? p.join(home, ".claude.json")
            : p.join(uroot, spec.rel);
        addEntry(full, spec.kind, {
          ...(spec.profile ? { profile: spec.profile, baseWorkTree: resolvedRoot } : {}),
          ...(spec.perFile ? { perFile: spec.perFile } : {}),
          ...(spec.cli === "opencode" && (spec.rel === "plugins" || spec.rel === "plugin")
            ? { skipGit: true }
            : {}),
        });
        if (spec.cli === "opencode" && spec.kind === "file") {
          addOpenCodeConfigRefs(full, addPluginDir, addAuto, addFile, home, env, p);
        }
        if (spec.marketplaces) {
          collectMarketplacesFromJson(
            full,
            false,
            spec.cli,
            selectedPlugins[spec.cli],
            pendingMarketplaces,
            p,
          );
        }
      }
    }
  }

  // Claude Code plugin roots: default ~/.claude/plugins plus $CLAUDE_CODE_PLUGIN_CACHE_DIR.
  // These roots and their synced/marketplaces/repos/mcpb subdirectories are fixed containers.
  const pluginRoots = [p.join(claudeHome, "plugins")];
  const cacheRootOverride = envPath(env.CLAUDE_CODE_PLUGIN_CACHE_DIR, base, home, p);
  if (cacheRootOverride) pluginRoots.push(cacheRootOverride);
  for (const proot of pluginRoots) {
    collectInstallRecordPlugins(
      "claude",
      p.join(proot, "installed_plugins.json"),
      selectedPlugins.claude,
      addPluginDir,
      { skipInUseDepth: 0 },
    );
    for (const pspec of CLAUDE_PLUGIN_ROOT_SPECS) {
      if (pspec.activeCache) continue;
      const full = p.join(proot, pspec.rel);
      addEntry(full, pspec.kind, {
        ...(pspec.profile ? { profile: pspec.profile } : {}),
        ...(pspec.skipSyncedMeta ? { skipSyncedMeta: true } : {}),
        ...(pspec.skipInUseDepth !== undefined ? { skipInUseDepth: pspec.skipInUseDepth } : {}),
        ...(pspec.kind === "dir" && pspec.rel !== "mcpb" ? { skipGit: true } : {}),
      });
      if (pspec.marketplaces) {
        collectMarketplacesFromJson(
          full,
          true,
          "claude",
          selectedPlugins.claude,
          pendingMarketplaces,
          p,
        );
      }
    }
  }

  // CLI-owned clone directories refreshed automatically; sources inside them are skipped.
  const copilotCacheHome = copilotCacheHomeDir(cwd, env, home, platform);
  const cloneRoots = [
    ...pluginRoots.flatMap((proot) => [p.join(proot, "marketplaces"), p.join(proot, "repos")]),
    p.join(copilotHome, "marketplaces"),
    p.join(copilotCacheHome, "marketplaces"),
  ];
  const isInsideCloneDir = (target) =>
    cloneRoots.some((cloneDir) => coversWorkTree(cloneDir, target, platform));

  // Resolve registered marketplaces after collecting the union of enabled settings and install records.
  const scanCatalog = (mktRoot, catalogPath, mktName, cli, selectedSet, coverSource) =>
    addLocalMarketplacePluginDirs(
      mktRoot,
      catalogPath,
      mktName,
      cli,
      selectedSet,
      coverSource,
      addPluginDir,
      addCatalogFile,
      p,
      platform,
    );
  const scanDir = (mktDir, mktName, cli, selectedSet, coverSource) => {
    for (const rel of MARKETPLACE_CATALOG_PATHS[cli] ?? MARKETPLACE_CATALOG_PATHS.claude) {
      if (scanCatalog(mktDir, p.join(mktDir, rel), mktName, cli, selectedSet, coverSource)) break;
    }
  };
  for (const { mktName, entry, baseDir, cli } of pendingMarketplaces) {
    const selectedSet = selectedPlugins[cli];
    const src = isJsonObject(entry?.source) ? entry.source : null;
    if (src?.source === "directory" && typeof src.path === "string") {
      scanDir(p.resolve(baseDir, expandHome(src.path, home, p)), mktName, cli, selectedSet, true);
    } else if (src?.source === "file" && typeof src.path === "string") {
      const catalogPath = p.resolve(baseDir, expandHome(src.path, home, p));
      scanCatalog(
        marketplaceRootForCatalog(catalogPath, p),
        catalogPath,
        mktName,
        cli,
        selectedSet,
        true,
      );
    }
    if (typeof entry?.installLocation === "string" && p.isAbsolute(entry.installLocation)) {
      scanDir(
        entry.installLocation,
        mktName,
        cli,
        selectedSet,
        !isInsideCloneDir(entry.installLocation),
      );
    }
  }
  for (const entry of list) {
    if (isCatalogProfile(entry.profile)) {
      const info = catalogEntries.get(pathKey(entry.path, platform));
      entry.selectedNames = info ? [...info.names].sort() : [];
      if (info && info.clis.size > 1) entry.profile = "shared-marketplace-catalog";
    }
  }

  // Additional environment-variable and machine-level paths.
  // Env-var plugin dirs, seed dirs, skills dirs, and discovered OpenCode plugin dirs keep only
  // their digest and do not trigger the work-tree start refusal.
  for (const dir of splitEnvPathList(env.CLAUDE_CODE_PLUGIN_DIRS, base, home, platform, p, {
    skipRelative: true,
  })) {
    addDir(dir, { skipGit: true });
  }
  for (const seed of splitEnvPathList(env.CLAUDE_CODE_PLUGIN_SEED_DIR, base, home, platform, p)) {
    addDir(seed, { skipGit: true });
  }
  for (const mdir of machineDirsFor("claude", env, platform, p)) {
    addFile(p.join(mdir, "managed-settings.json"));
    addDir(p.join(mdir, "managed-settings.d"));
  }
  const openCodeFile = envPath(env.OPENCODE_CONFIG, base, home, p);
  if (openCodeFile) {
    addFile(openCodeFile, { profile: "opencode-config", baseWorkTree: resolvedRoot });
    addOpenCodeConfigRefs(openCodeFile, addPluginDir, addAuto, addFile, home, env, p);
  }
  for (const mdir of machineDirsFor("opencode", env, platform, p)) {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const cfg = p.join(mdir, name);
      addFile(cfg, { profile: "opencode-config", baseWorkTree: resolvedRoot });
      addOpenCodeConfigRefs(cfg, addPluginDir, addAuto, addFile, home, env, p);
    }
    for (const sub of ["plugins", "plugin", "tools", "tool"]) {
      addDir(p.join(mdir, sub), sub === "plugins" || sub === "plugin" ? { skipGit: true } : {});
    }
  }
  return list;
}

async function canonicalTargetPath(
  targetPath,
  { realpathFn = realpath, platform = process.platform } = {},
) {
  const p = pathApi(platform);
  let current = p.resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = await realpathFn(current);
      return tail.length === 0 ? real : p.join(real, ...tail.reverse());
    } catch (err) {
      if (!isAbsentError(err)) {
        throw new StartupFileGuardError(
          `Startup file guard could not resolve path (${err?.code ?? "error"}): ${targetPath}.`,
          { cause: err },
        );
      }
      const parent = p.dirname(current);
      if (parent === current) return p.resolve(targetPath);
      tail.push(p.basename(current));
      current = parent;
    }
  }
}

// Collapses Windows RUNNER~1 and macOS /var prefixes while preserving symlink segments themselves.
async function readPathCanonical(targetPath, deps) {
  const p = pathApi(deps.platform);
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
  if (!isLink) return deps.canonicalizeFn(targetPath);
  const resolved = p.resolve(targetPath);
  return p.join(await deps.canonicalizeFn(p.dirname(resolved)), p.basename(resolved));
}

function resolveDeps(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const realpathFn = deps.realpathFn ?? realpath;
  return {
    platform,
    realpathFn,
    canonicalizeFn:
      deps.canonicalizeFn ?? ((target) => canonicalTargetPath(target, { realpathFn, platform })),
    lstatFn: deps.lstatFn ?? lstat,
    readFileFn: deps.readFileFn ?? readFile,
    readdirFn: deps.readdirFn ?? readdir,
    readlinkFn: deps.readlinkFn ?? readlink,
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (isJsonObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function canonicalSync(target, p, platform) {
  let resolved = p.resolve(target);
  try {
    // Use realpathSync.native so Windows 8.3 short names (e.g. RUNNER~1) and symlinks match.
    resolved = realpathSync.native(resolved);
  } catch {
    // Keep lexical path when absent or running with a synthetic platform path.
  }
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function coversWorkTree(entry, baseWorkTree, platform) {
  if (typeof entry !== "string" || !baseWorkTree) return false;
  const p = pathApi(platform);
  const rel = p.relative(
    canonicalSync(entry, p, platform),
    canonicalSync(baseWorkTree, p, platform),
  );
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

function stripKeys(obj, ignored) {
  if (!isJsonObject(obj)) return obj;
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!Object.hasOwn(ignored, key)) out[key] = value;
  }
  return out;
}

function hashJsonProfile(bytes, label, profile, { baseWorkTree, selectedNames, platform }) {
  const raw = Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes);
  const parsed = parseStrictJson(raw, { label });
  if (!isJsonObject(parsed)) {
    throw new StartupFileGuardError(
      `Startup file guard expected a JSON object in config file: ${label}.`,
    );
  }
  const projected = {};
  if (profile === "claude-json") {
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
  } else if (profile === "known-marketplaces") {
    const ignored = NON_EXEC_KEYS["known-marketplaces"];
    for (const [key, value] of Object.entries(parsed)) {
      projected[key] = stripKeys(value, ignored);
    }
  } else if (profile === "installed-plugins") {
    const ignored = NON_EXEC_KEYS["installed-plugins"];
    for (const [key, value] of Object.entries(parsed)) {
      if (key === "plugins" && isJsonObject(value)) {
        const plugins = {};
        for (const [id, arr] of Object.entries(value)) {
          plugins[id] = Array.isArray(arr) ? arr.map((item) => stripKeys(item, ignored)) : arr;
        }
        projected.plugins = plugins;
      } else {
        projected[key] = value;
      }
    }
  } else if (isCatalogProfile(profile)) {
    const allowed = new Set(selectedNames ?? []);
    const display = catalogDisplayKeysFor(profile);
    for (const [key, value] of Object.entries(parsed)) {
      if (Object.hasOwn(display.top, key)) continue;
      if (key === "metadata" && isJsonObject(value)) {
        const meta = stripKeys(value, display.metadata);
        if (Object.keys(meta).length > 0) projected.metadata = meta;
        continue;
      }
      if (key === "plugins" && Array.isArray(value)) {
        projected.plugins = value
          .filter((item) => typeof item?.name === "string" && allowed.has(item.name))
          .map((item) => stripKeys(item, display.plugin));
      } else {
        projected[key] = value;
      }
    }
  } else {
    const ignored = NON_EXEC_KEYS[profile] ?? {};
    for (const [key, value] of Object.entries(parsed)) {
      if (Object.hasOwn(ignored, key)) continue;
      if (profile === "copilot-config" && key === "trustedFolders" && Array.isArray(value)) {
        const matching = value.filter((item) => coversWorkTree(item, baseWorkTree, platform));
        if (matching.length > 0) projected.trustedFolders = matching.sort();
        continue;
      }
      if (profile === "copilot-config" && key === "marketplaces" && isJsonObject(value)) {
        const mktIgnore = NON_EXEC_KEYS["known-marketplaces"];
        const mkts = {};
        for (const [mktName, mktVal] of Object.entries(value)) {
          mkts[mktName] = stripKeys(mktVal, mktIgnore);
        }
        projected.marketplaces = mkts;
        continue;
      }
      if (profile === "copilot-config" && key === "installedPlugins") {
        const ipIgnore = NON_EXEC_KEYS["installed-plugins"];
        if (Array.isArray(value)) {
          projected.installedPlugins = value.map((item) => stripKeys(item, ipIgnore));
        } else if (isJsonObject(value)) {
          const ips = {};
          for (const [id, ipVal] of Object.entries(value)) {
            ips[id] = stripKeys(ipVal, ipIgnore);
          }
          projected.installedPlugins = ips;
        } else {
          projected.installedPlugins = value;
        }
        continue;
      }
      projected[key] = value;
    }
  }
  return Object.keys(projected).length === 0 ? MISSING : sha256(canonicalJson(projected));
}

// Single recursive reader for plain files, plain directories, symlinks, linked settings files, and
// children of linked directories. Symlinks include link text and recurse with the same parser,
// key filter, strictness, and read-path error label.
async function readEntryDigest(entryPath, deps, meta = {}) {
  const {
    profile,
    baseWorkTree,
    selectedNames,
    label = entryPath,
    skipSyncedMeta = false,
    skipGit = false,
    skipInUseDepth,
    depth = 0,
    inInUseDir = false,
    seen = new Set(),
  } = meta;

  let stat;
  try {
    stat = await deps.lstatFn(entryPath);
  } catch (err) {
    if (isAbsentError(err)) return MISSING;
    throw new StartupFileGuardError(
      `Startup file guard could not stat path (${err?.code ?? "error"}): ${label}.`,
      { cause: err },
    );
  }

  if (stat.isSymbolicLink()) {
    let targetText;
    try {
      targetText = await deps.readlinkFn(entryPath);
    } catch (err) {
      if (isAbsentError(err)) return MISSING;
      throw new StartupFileGuardError(
        `Startup file guard could not read link (${err?.code ?? "error"}): ${label}.`,
        { cause: err },
      );
    }
    const p = pathApi(deps.platform);
    const resolved = p.resolve(p.dirname(entryPath), targetText);
    const cycleKey = pathKey(resolved, deps.platform);
    let targetDigest;
    if (seen.has(cycleKey)) {
      targetDigest = "cycle";
    } else {
      const nextSeen = new Set(seen);
      nextSeen.add(cycleKey);
      const inner = await readEntryDigest(resolved, deps, {
        ...meta,
        label,
        seen: nextSeen,
      });
      targetDigest = inner ?? "empty-or-missing";
    }
    return sha256(`symlink:${targetText}\0${targetDigest}`);
  }

  if (stat.isDirectory()) {
    let entries;
    try {
      entries = await deps.readdirFn(entryPath, { withFileTypes: true });
    } catch (err) {
      if (isAbsentError(err)) return MISSING;
      throw new StartupFileGuardError(
        `Startup file guard could not list directory (${err?.code ?? "error"}): ${label}.`,
        { cause: err },
      );
    }
    const filtered = entries.filter((entry) => {
      if (skipGit && entry.name === ".git") {
        return false;
      }
      if (
        inInUseDir &&
        !entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        PID_FILE_NAME.test(entry.name)
      ) {
        return false;
      }
      if (
        skipSyncedMeta &&
        (CLAUDE_SYNCED_SKIP_NAMES.has(entry.name) || entry.name.endsWith(".meta.json"))
      ) {
        return false;
      }
      return true;
    });
    const p = pathApi(deps.platform);
    const pairs = [];
    await mapInBatches(filtered, HASH_BATCH_SIZE, async (entry) => {
      const childPath = p.join(entryPath, entry.name);
      const childLabel = p.join(label, entry.name);
      const childDigest = await readEntryDigest(childPath, deps, {
        label: childLabel,
        skipSyncedMeta,
        skipGit,
        skipInUseDepth,
        depth: depth + 1,
        inInUseDir:
          skipInUseDepth !== undefined && depth === skipInUseDepth && entry.name === ".in_use",
        seen,
      });
      if (childDigest !== MISSING) pairs.push([entry.name, childDigest]);
    });
    if (pairs.length === 0) return MISSING;
    pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return sha256(canonicalJson(pairs));
  }

  let bytes;
  try {
    bytes = await deps.readFileFn(entryPath);
  } catch (err) {
    if (isAbsentError(err)) return MISSING;
    throw new StartupFileGuardError(
      `Startup file guard could not read file (${err?.code ?? "error"}): ${label}.`,
      { cause: err },
    );
  }
  if (profile) {
    return hashJsonProfile(bytes, label, profile, {
      baseWorkTree,
      selectedNames,
      platform: deps.platform,
    });
  }
  return sha256(bytes);
}

async function recordPerFileDir(readPath, perFileKind, record, deps, seenRealDirs = new Set()) {
  const p = pathApi(deps.platform);
  let stat;
  try {
    stat = await deps.lstatFn(readPath);
  } catch (err) {
    if (isAbsentError(err)) return;
    throw new StartupFileGuardError(
      `Startup file guard could not stat path (${err?.code ?? "error"}): ${readPath}.`,
      { cause: err },
    );
  }
  let nextSeen = seenRealDirs;
  if (stat.isSymbolicLink()) {
    // Record the link itself (link text + target digest), then walk linked dirs by read path.
    await record(readPath, {}, { preservePath: true });
    let realTarget;
    try {
      realTarget = await deps.realpathFn(readPath);
    } catch (err) {
      if (isAbsentError(err)) return;
      throw new StartupFileGuardError(
        `Startup file guard could not resolve path (${err?.code ?? "error"}): ${readPath}.`,
        { cause: err },
      );
    }
    const realKey = pathKey(realTarget, deps.platform);
    if (seenRealDirs.has(realKey)) return;
    let targetStat;
    try {
      targetStat = await deps.lstatFn(realTarget);
    } catch (err) {
      if (isAbsentError(err)) return;
      throw new StartupFileGuardError(
        `Startup file guard could not stat path (${err?.code ?? "error"}): ${readPath}.`,
        { cause: err },
      );
    }
    if (!targetStat.isDirectory()) return;
    nextSeen = new Set(seenRealDirs);
    nextSeen.add(realKey);
  } else if (!stat.isDirectory()) {
    await record(readPath, {}, { preservePath: true });
    return;
  } else {
    let realDir;
    try {
      realDir = await deps.realpathFn(readPath);
    } catch (err) {
      if (isAbsentError(err)) return;
      throw new StartupFileGuardError(
        `Startup file guard could not resolve path (${err?.code ?? "error"}): ${readPath}.`,
        { cause: err },
      );
    }
    const realKey = pathKey(realDir, deps.platform);
    if (seenRealDirs.has(realKey)) return;
    nextSeen = new Set(seenRealDirs);
    nextSeen.add(realKey);
  }
  let children;
  try {
    children = await deps.readdirFn(readPath, { withFileTypes: true });
  } catch (err) {
    if (isAbsentError(err)) return;
    throw new StartupFileGuardError(
      `Startup file guard could not list directory (${err?.code ?? "error"}): ${readPath}.`,
      { cause: err },
    );
  }
  await mapInBatches(children, HASH_BATCH_SIZE, async (entry) => {
    const childPath = p.join(readPath, entry.name);
    if (entry.isSymbolicLink() || entry.isDirectory()) {
      if (perFileKind === "extensions" && entry.name === "node_modules") {
        await record(childPath, {}, { preservePath: true });
      } else {
        await recordPerFileDir(childPath, perFileKind, record, deps, nextSeen);
      }
    } else {
      await record(childPath, {}, { preservePath: true });
    }
  });
}

function makeRecorder(entries, deps) {
  return async (targetPath, meta = {}, { preservePath = false } = {}) => {
    const canon = preservePath ? targetPath : await readPathCanonical(targetPath, deps);
    const key = pathKey(canon, deps.platform);
    if (Object.hasOwn(entries, key)) return;
    const hash = await readEntryDigest(targetPath, deps, { ...meta, label: canon });
    if (hash !== MISSING) entries[key] = { path: canon, hash };
  };
}

async function fingerprintAll({ cwd, root, env, deps }) {
  const specs = startupFilePaths({ cwd, root, env, platform: deps.platform });
  const entries = {};
  const record = makeRecorder(entries, deps);
  for (const item of specs) {
    if (item.perFile) {
      const canonRoot = await readPathCanonical(item.path, deps);
      await recordPerFileDir(canonRoot, item.perFile, record, deps);
      continue;
    }
    await record(item.path, {
      profile: item.profile,
      baseWorkTree: item.baseWorkTree,
      selectedNames: item.selectedNames,
      skipSyncedMeta: item.skipSyncedMeta === true,
      skipGit: item.skipGit === true,
      skipInUseDepth: item.skipInUseDepth,
    });
  }
  return entries;
}

async function scanCopilotSessionExtensions(copilotSessionIds, cwd, env, deps) {
  const unique = [...new Set((copilotSessionIds ?? []).filter(validSessionId))];
  if (unique.length === 0) return [];
  const p = pathApi(deps.platform);
  const cpHome = copilotHomeDir(cwd, env, deps.platform);
  const entries = {};
  const record = makeRecorder(entries, deps);
  for (const sid of unique) {
    const extDir = p.join(cpHome, "session-state", sid, "extensions");
    const canonExtDir = await readPathCanonical(extDir, deps);
    await recordPerFileDir(canonExtDir, "extensions", record, deps);
  }
  return Object.values(entries).map((entry) => entry.path);
}

function refusalMessage(roleName, paths) {
  return (
    `Startup file guard refused the ${roleName} turn because startup files changed: ${paths.join(", ")}. ` +
    `Restore each listed path to its baseline state to clear this refusal (an added file or link must be removed), ` +
    `or abort and rerun without --worker-no-shell or --worker-no-browser if the change is intended. ` +
    `The user or another process can also have made the change, because the runtime cannot prove the actor.`
  );
}

/** Captures the single immutable startup-file baseline for a policy run. */
export async function captureStartupBaseline({ cwd, root, env = process.env, deps: rawDeps }) {
  const deps = resolveDeps(rawDeps);
  const entries = await fingerprintAll({ cwd, root: root ?? cwd, env, deps });
  return { entries };
}

/** Compares the current startup files against the immutable run baseline. */
export async function checkStartupFilesAgainstBaseline({
  baseline,
  cwd,
  root,
  env = process.env,
  roleName = "child",
  copilotSessionIds = [],
  deps: rawDeps,
}) {
  if (!baseline) return { refused: false, paths: [], error: null };
  const deps = resolveDeps(rawDeps);
  const current = await fingerprintAll({ cwd, root: root ?? cwd, env, deps });
  const expected = baseline.entries ?? {};
  const allKeys = [...new Set([...Object.keys(expected), ...Object.keys(current)])].sort();
  const changed = [];
  for (const key of allKeys) {
    if ((expected[key]?.hash ?? MISSING) !== (current[key]?.hash ?? MISSING)) {
      changed.push(current[key]?.path ?? expected[key]?.path ?? key);
    }
  }
  const sessionExts = await scanCopilotSessionExtensions(copilotSessionIds, cwd, env, deps);
  for (const extPath of sessionExts) {
    if (!changed.includes(extPath)) changed.push(extPath);
  }
  if (changed.length > 0) {
    changed.sort();
    return { refused: true, paths: changed, error: refusalMessage(roleName, changed) };
  }
  return { refused: false, paths: [], error: null };
}

/** Validates a persisted `startupFileGuard` baseline loaded from a transcript for `--continue-from`. */
export function validateStartupFileGuard(value, label) {
  if (value === undefined || value === null) return null;
  if (!isJsonObject(value) || !isJsonObject(value.entries)) {
    throw new Error(`${label} has an invalid startupFileGuard field.`);
  }
  const entries = {};
  for (const [key, entry] of Object.entries(value.entries)) {
    if (
      !isJsonObject(entry) ||
      typeof entry.path !== "string" ||
      entry.path === "" ||
      !isSha256Hex(entry.hash)
    ) {
      throw new Error(`${label} has an invalid startupFileGuard entry.`);
    }
    entries[key] = { path: entry.path, hash: entry.hash };
  }
  return { entries };
}
