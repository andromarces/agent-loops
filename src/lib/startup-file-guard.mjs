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
  const addFile = (path) =>
    pushUnique(list, seen, { path: p.resolve(path), kind: "file" }, platform);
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
    addFile(p.join(copilotHome, "settings.json"));
    addFile(p.join(copilotHome, "config.json"));
    addFile(p.join(copilotHome, "mcp-config.json"));
    addFile(p.join(copilotHome, "lsp-config.json"));
  } else if (kind === "claude") {
    for (const dir of dirs) {
      addFile(p.join(dir, ".claude", "settings.json"));
      addFile(p.join(dir, ".claude", "settings.local.json"));
      addFile(p.join(dir, ".mcp.json"));
      addDir(p.join(dir, ".claude", "agents"));
    }
    const claudeDir = envPath(env.CLAUDE_CONFIG_DIR, base, p);
    const claudeHome = claudeDir ?? p.join(home, ".claude");
    addFile(p.join(claudeHome, "settings.json"));
    addFile(p.join(claudeHome, "settings.local.json"));
    addFile(claudeDir ? p.join(claudeDir, ".claude.json") : p.join(home, ".claude.json"));
    addDir(p.join(claudeHome, "plugins"));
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
      addFile(p.join(configDir, "opencode.json"));
      addFile(p.join(configDir, "opencode.jsonc"));
      addDir(p.join(configDir, "plugins"));
      addDir(p.join(configDir, "plugin"));
      addDir(p.join(configDir, "tools"));
      addDir(p.join(configDir, "tool"));
    }
    const overrideFile = envPath(env.OPENCODE_CONFIG, base, p);
    if (overrideFile) addFile(overrideFile);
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

/**
 * Reads one startup file path as a SHA-256 hex digest, or `null` when absent.
 * Any non-absence failure throws `StartupFileGuardError` without including file content.
 */
async function hashEntry(entryPath, deps) {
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
  try {
    const bytes = await deps.readFileFn(entryPath);
    return sha256(bytes);
  } catch (err) {
    if (isAbsentError(err)) return MISSING;
    throw new StartupFileGuardError(
      `Startup file guard could not read file (${err?.code ?? "error"}): ${entryPath}.`,
      { cause: err },
    );
  }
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
      const hash = await hashEntry(item.path, deps);
      if (hash !== MISSING) {
        files[pathKey(canon, deps.platform)] = { path: canon, hash };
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
      changes[key] = {
        path: after?.path ?? before?.path ?? key,
        expectedHash: beforeHash,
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
    `Restore each listed path to continue. The user or another process can also have made the change, because the runtime cannot prove the actor.`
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
    const currentHash = await hashEntry(entry.path, deps);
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
        (entry.expectedHash !== null && !isSha256Hex(entry.expectedHash))
      ) {
        throw new Error(`${label} has an invalid startupFileGuard change entry.`);
      }
      changes[key] = { path: entry.path, expectedHash: entry.expectedHash };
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
