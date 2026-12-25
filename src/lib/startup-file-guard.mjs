// Fingerprints CLI startup files that can run code or start programs around worker turns of
// `--worker-no-shell` and `--worker-no-browser` runs (ADR 0317). Content is compared by SHA-256
// and never returned, logged, or stored.
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { normalizeAgent } from "./agent-kinds.mjs";
import { isSha256Hex, sha256 } from "./hash.mjs";
import { isJsonObject } from "./json.mjs";

const MISSING = null;

const CLAUDE_EXEC_KEYS = [
  "hooks",
  "disableAllHooks",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "statusLine",
  "apiKeyHelper",
  "otelHeadersHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "env",
  "mcpServers",
  "enableAllProjectMcpServers",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
];

const CLAUDE_PROJECT_EXEC_KEYS = [
  "mcpServers",
  "hooks",
  "disableAllHooks",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "enableAllProjectMcpServers",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
];

const EXEC_PROFILES = {
  "copilot-settings": {
    jsonc: true,
    keys: [
      "hooks",
      "disableAllHooks",
      "disabledHooks",
      "enabledPlugins",
      "extraKnownMarketplaces",
      "strictKnownMarketplaces",
      "enabledMcpServers",
      "disabledMcpServers",
      "env",
      "bashEnv",
      "powershellFlags",
      "statusLine",
      "extensions",
    ],
    telemetryHeadersProvider: true,
  },
  "copilot-config": {
    jsonc: true,
    keys: [
      "trustedFolders",
      "installed_plugins",
      "installedPlugins",
      "plugins",
      "marketplaces",
      "extraKnownMarketplaces",
      "enabledPlugins",
      "hooks",
      "mcpServers",
      "lspServers",
      "env",
      "statusLine",
    ],
    telemetryHeadersProvider: true,
  },
  "copilot-mcp": { jsonc: true, keys: ["mcpServers"] },
  "copilot-lsp": { jsonc: true, keys: ["lspServers"] },
  "claude-settings": { jsonc: false, keys: CLAUDE_EXEC_KEYS },
  "claude-json": { jsonc: false, keys: CLAUDE_EXEC_KEYS, claudeProjects: true },
  "opencode-config": {
    jsonc: true,
    keys: ["plugin", "plugins", "mcp", "lsp", "formatter", "tools", "hooks"],
  },
};

/** Raised when a startup path cannot be read or listed for a reason other than absence. */
export class StartupFileGuardError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "StartupFileGuardError";
  }
}

/** Whether `state` opts into the startup file guard or carries recorded guard state. */
export function startupGuardActive(state) {
  return (
    state?.workerNoShell === true ||
    state?.workerNoBrowser === true ||
    Boolean(state?.startupFileGuard)
  );
}

/** Whether a run holds either opt-in worker policy that captures startup file baselines. */
function policyEnabled(state) {
  return state?.workerNoShell === true || state?.workerNoBrowser === true;
}

function homeDir(env = process.env) {
  return env.HOME || (process.platform === "win32" ? env.USERPROFILE : "") || homedir();
}

function pathApi(platform = process.platform) {
  return platform === "win32" ? win32 : posix;
}

function envPath(value, base, p = pathApi()) {
  return typeof value === "string" && value !== "" ? p.resolve(base, value) : null;
}

/**
 * Returns every directory from `cwd` up to `root` inclusive when `cwd` sits inside `root`.
 * Otherwise returns `[root, cwd]` deduplicated.
 */
function projectDirs(cwd, root, p = pathApi()) {
  const resolvedCwd = p.resolve(cwd);
  const resolvedRoot = p.resolve(root ?? cwd);
  const rel = p.relative(resolvedRoot, resolvedCwd);
  const inside =
    rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
  if (!inside) {
    return resolvedCwd === resolvedRoot ? [resolvedRoot] : [resolvedRoot, resolvedCwd];
  }
  const dirs = [];
  let current = resolvedCwd;
  while (true) {
    dirs.push(current);
    if (current === resolvedRoot) break;
    const parent = p.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

function pushUnique(list, seen, entry, platform) {
  const key = `${entry.kind}:${pathKey(entry.path, platform)}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(entry);
}

/**
 * Returns the startup files and directories that can start a program or run code for `agentKind`.
 * Sources are documented in ADR 0317.
 * @param {{ cwd: string, root?: string, agentKind: string, env?: NodeJS.ProcessEnv, platform?: string }} options
 * @returns {Array<{ path: string, kind: "file" | "dir" }>}
 */
export function startupFilePaths({
  cwd,
  root,
  agentKind,
  env = process.env,
  platform = process.platform,
}) {
  const p = pathApi(platform);
  const kind = normalizeAgent(agentKind ?? "");
  const base = p.resolve(cwd);
  const home = homeDir(env);
  const dirs = projectDirs(cwd, root ?? cwd, p);
  const list = [];
  const seen = new Set();
  const addFile = (path, profile) =>
    pushUnique(
      list,
      seen,
      { path: p.resolve(path), kind: "file", ...(profile ? { profile } : {}) },
      platform,
    );
  const addDir = (path) => pushUnique(list, seen, { path: p.resolve(path), kind: "dir" }, platform);

  if (kind === "copilot") {
    for (const dir of dirs) {
      addDir(p.join(dir, ".github", "hooks"));
      addDir(p.join(dir, ".github", "extensions"));
      addDir(p.join(dir, ".github", "agents"));
      addDir(p.join(dir, ".claude", "agents"));
      addFile(p.join(dir, ".github", "copilot", "settings.json"));
      addFile(p.join(dir, ".github", "copilot", "settings.local.json"));
      addFile(p.join(dir, ".claude", "settings.json"));
      addFile(p.join(dir, ".claude", "settings.local.json"));
      addFile(p.join(dir, ".mcp.json"));
      addFile(p.join(dir, ".github", "mcp.json"));
      addFile(p.join(dir, ".github", "lsp.json"));
    }
    const copilotHome = envPath(env.COPILOT_HOME, base, p) ?? p.join(home, ".copilot");
    addDir(p.join(copilotHome, "hooks"));
    addDir(p.join(copilotHome, "extensions"));
    addDir(p.join(copilotHome, "installed-plugins"));
    addDir(p.join(copilotHome, "agents"));
    addFile(p.join(copilotHome, "settings.json"), "copilot-settings");
    addFile(p.join(copilotHome, "config.json"), "copilot-config");
    addFile(p.join(copilotHome, "mcp-config.json"), "copilot-mcp");
    addFile(p.join(copilotHome, "lsp-config.json"), "copilot-lsp");
  } else if (kind === "claude") {
    for (const dir of dirs) {
      addFile(p.join(dir, ".claude", "settings.json"));
      addFile(p.join(dir, ".claude", "settings.local.json"));
      addFile(p.join(dir, ".mcp.json"));
      addDir(p.join(dir, ".claude", "agents"));
    }
    const claudeDir = envPath(env.CLAUDE_CONFIG_DIR, base, p);
    const claudeHome = claudeDir ?? p.join(home, ".claude");
    addFile(p.join(claudeHome, "settings.json"), "claude-settings");
    addFile(p.join(claudeHome, "settings.local.json"), "claude-settings");
    addFile(
      claudeDir ? p.join(claudeDir, ".claude.json") : p.join(home, ".claude.json"),
      "claude-json",
    );
    // Track Claude Code's executable plugin manifests and trees while skipping CLI-managed sync
    // and cache files (`signed-required-list.json`, `store/`, `synced/`, `.last_inuse_sweep`, etc.).
    addFile(p.join(claudeHome, "plugins", "installed_plugins.json"));
    addFile(p.join(claudeHome, "plugins", "known_marketplaces.json"));
    addFile(p.join(claudeHome, "plugins", "config.json"));
    addDir(p.join(claudeHome, "plugins", "cache"));
    addDir(p.join(claudeHome, "plugins", "marketplaces"));
    addDir(p.join(claudeHome, "plugins", "repos"));
    addDir(p.join(claudeHome, "agents"));
  } else if (kind === "opencode") {
    for (const dir of dirs) {
      addFile(p.join(dir, "opencode.json"));
      addFile(p.join(dir, "opencode.jsonc"));
      addFile(p.join(dir, ".opencode", "opencode.json"));
      addFile(p.join(dir, ".opencode", "opencode.jsonc"));
      addDir(p.join(dir, ".opencode", "plugins"));
      addDir(p.join(dir, ".opencode", "plugin"));
      addDir(p.join(dir, ".opencode", "tools"));
      addDir(p.join(dir, ".opencode", "tool"));
    }
    const xdgConfigHome = envPath(env.XDG_CONFIG_HOME, base, p) ?? p.join(home, ".config");
    const configDirs = [p.join(xdgConfigHome, "opencode")];
    const overrideDir = envPath(env.OPENCODE_CONFIG_DIR, base, p);
    if (overrideDir) configDirs.push(overrideDir);
    for (const configDir of configDirs) {
      addFile(p.join(configDir, "opencode.json"), "opencode-config");
      addFile(p.join(configDir, "opencode.jsonc"), "opencode-config");
      addDir(p.join(configDir, "plugins"));
      addDir(p.join(configDir, "plugin"));
      addDir(p.join(configDir, "tools"));
      addDir(p.join(configDir, "tool"));
    }
    const overrideFile = envPath(env.OPENCODE_CONFIG, base, p);
    if (overrideFile) addFile(overrideFile, "opencode-config");
  }
  return list;
}

/**
 * Resolves `targetPath` through `realpath`, walking up missing tail segments so short names
 * (`RUNNER~1`) and symlinked parents (`/var` -> `/private/var`) normalize even for absent files.
 * Throws on any error other than `ENOENT` or `ENOTDIR` so unreadable paths fail closed.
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

function pathKey(canonical, platform = process.platform) {
  return platform === "win32" ? canonical.toLowerCase() : canonical;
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
    lstatFn: deps.lstatFn ?? lstat,
    readFileFn: deps.readFileFn ?? readFile,
    readdirFn: deps.readdirFn ?? readdir,
    readlinkFn: deps.readlinkFn ?? readlink,
  };
}

/** Strips JSONC line comments, block comments, and trailing commas outside string literals. */
function stripJsonc(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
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
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

/** Deterministic JSON encoding with sorted object keys and preserved array order. */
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

function projectExecutableKeys(parsed, spec) {
  const projected = {};
  for (const key of spec.keys) {
    if (Object.hasOwn(parsed, key)) {
      projected[key] = parsed[key];
    }
  }
  if (spec.telemetryHeadersProvider && isJsonObject(parsed.telemetry)) {
    if (Object.hasOwn(parsed.telemetry, "headersProvider")) {
      projected.telemetry = { headersProvider: parsed.telemetry.headersProvider };
    }
  }
  if (spec.claudeProjects && isJsonObject(parsed.projects)) {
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

function hashJsonProfile(bytes, entryPath, profile) {
  const spec = EXEC_PROFILES[profile];
  if (!spec) {
    throw new StartupFileGuardError(
      `Startup file guard has an unknown JSON profile for path: ${entryPath}.`,
    );
  }
  let parsed;
  try {
    const raw = (Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes)).replace(
      /^\uFEFF/,
      "",
    );
    parsed = JSON.parse(spec.jsonc ? stripJsonc(raw) : raw);
  } catch {
    throw new StartupFileGuardError(
      `Startup file guard could not parse JSON config file: ${entryPath}.`,
    );
  }
  if (!isJsonObject(parsed)) {
    throw new StartupFileGuardError(
      `Startup file guard expected a JSON object in config file: ${entryPath}.`,
    );
  }
  const projected = projectExecutableKeys(parsed, spec);
  if (Object.keys(projected).length === 0) {
    return MISSING;
  }
  return sha256(canonicalJson(projected));
}

/**
 * Reads one startup file path as a SHA-256 hex digest, or `null` when absent.
 * When `profile` is set, hashes only the canonical executable keys of the JSON/JSONC object so
 * unrelated session-state rewrites do not refuse later turns.
 * Any non-absence failure or parse error throws `StartupFileGuardError` without including content.
 */
async function hashEntry(entryPath, deps, profile) {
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
    try {
      const target = await deps.readlinkFn(entryPath);
      return sha256(`symlink:${target}`);
    } catch (err) {
      if (isAbsentError(err)) return MISSING;
      throw new StartupFileGuardError(
        `Startup file guard could not read link (${err?.code ?? "error"}): ${entryPath}.`,
        { cause: err },
      );
    }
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
  if (profile) {
    return hashJsonProfile(bytes, entryPath, profile);
  }
  return sha256(bytes);
}

async function walkDir(dirPath, files, deps) {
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
  for (const entry of entries) {
    const childPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await walkDir(childPath, files, deps);
      continue;
    }
    const canon = await deps.canonicalizeFn(childPath);
    const hash = await hashEntry(childPath, deps);
    if (hash !== MISSING) {
      files[pathKey(canon, deps.platform)] = { path: canon, hash };
    }
  }
}

async function snapshotPaths(paths, deps) {
  const files = {};
  for (const item of paths) {
    if (item.kind === "dir") {
      await walkDir(item.path, files, deps);
    } else {
      const canon = await deps.canonicalizeFn(item.path);
      const hash = await hashEntry(item.path, deps, item.profile);
      if (hash !== MISSING) {
        files[pathKey(canon, deps.platform)] = {
          path: canon,
          hash,
          ...(item.profile ? { profile: item.profile } : {}),
        };
      }
    }
  }
  return files;
}

/**
 * Merges every path that differs between `beforeFiles` and `afterFiles` into `changes`, keeping
 * any already-recorded `expectedHash` so a later dirty edit never replaces the original baseline.
 */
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
      changes[key] = {
        path: after?.path ?? before?.path ?? key,
        expectedHash: beforeHash,
        ...(profile ? { profile } : {}),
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
 * Captures the pre-turn fingerprint of all startup paths for `agentKind` and stores it under
 * `state.startupFileGuard.pending` before spawning a worker turn. Does nothing when neither
 * `--worker-no-shell` nor `--worker-no-browser` is active.
 */
export async function captureStartupFilesBeforeWorkerTurn({
  state,
  cwd,
  root,
  agentKind,
  env = process.env,
  deps: rawDeps,
}) {
  if (!policyEnabled(state)) {
    return { stateChanged: false };
  }
  const deps = resolveDeps(rawDeps);
  const paths = startupFilePaths({ cwd, root, agentKind, env, platform: deps.platform });
  const files = await snapshotPaths(paths, deps);
  const guard = normalizeGuard(state.startupFileGuard);
  guard.pending = { paths, files };
  pruneGuard(state, guard);
  return { stateChanged: true };
}

/**
 * Compares the current startup paths against `state.startupFileGuard.pending`, records any added,
 * changed, or removed path with its pre-turn hash, and clears `pending`. Removes
 * `state.startupFileGuard` completely when no diff remains.
 */
export async function recordStartupFilesAfterWorkerTurn({ state, deps: rawDeps }) {
  const pending = state?.startupFileGuard?.pending;
  if (!pending) {
    return { stateChanged: false, changedPaths: [] };
  }
  const deps = resolveDeps(rawDeps);
  const afterFiles = await snapshotPaths(pending.paths, deps);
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
 * Settles any `pending` baseline left by a hard-killed worker turn, then verifies every recorded
 * path matches its pre-change hash. Returns `{ refused, paths, error, stateChanged }` and writes
 * nothing to disk. Never leaks file content.
 */
export async function checkStartupFilesBeforeTurn({ state, roleName = "child", deps: rawDeps }) {
  if (!state?.startupFileGuard) {
    return { refused: false, paths: [], error: null, stateChanged: false };
  }
  const deps = resolveDeps(rawDeps);
  const guard = normalizeGuard(state.startupFileGuard);
  let stateChanged = false;

  if (guard.pending) {
    const afterFiles = await snapshotPaths(guard.pending.paths, deps);
    mergeDiffs(guard.changes, guard.pending.files ?? {}, afterFiles);
    delete guard.pending;
    stateChanged = true;
  }

  const remaining = [];
  for (const key of Object.keys(guard.changes).sort()) {
    const entry = guard.changes[key];
    const currentHash = await hashEntry(entry.path, deps, entry.profile);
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
 * Returns `null` when absent or null; throws on malformed fields.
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
          (typeof entry.profile !== "string" || !Object.hasOwn(EXEC_PROFILES, entry.profile)))
      ) {
        throw new Error(`${label} has an invalid startupFileGuard change entry.`);
      }
      changes[key] = {
        path: entry.path,
        expectedHash: entry.expectedHash,
        ...(entry.profile ? { profile: entry.profile } : {}),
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
