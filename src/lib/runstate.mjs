// Lifecycle state file shared by the role subcommand and the parent
// guard hook. The state file lives at a fixed path derived from the
// resolved work tree cwd, never passed as a flag; tests override the runs
// root with AGENT_LOOP_RUNS_ROOT.
//
// One parent session can drive several concurrent runs, one per work tree. Init
// registers each run as its own entry file at
// `<root>/session-runs/<parent-session>/<cwd hash>` (the state directory name),
// so simultaneous inits in different work trees never overwrite each other. The
// guard reads every entry under that directory and denies if any resolves to a
// non-terminal run owned by the hook session. The reader also unions the legacy
// single-file index at `<root>/sessions/<parent-session>`; init never writes it,
// and the directory name avoids a file-versus-directory clash at that path.
import { mkdir, readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_BATCH_SIZE, mapInBatches } from "./map-in-batches.mjs";
import { sha256 } from "./hash.mjs";
import { rootPath } from "./root-pins.mjs";
import { isJsonObject } from "./json.mjs";
import { writeFileAtomic } from "./atomic-write.mjs";
import { redactJsonReplacer } from "./redact.mjs";
import { logWarn } from "./log.mjs";
import { setTimeout as delay } from "node:timers/promises";

export const TERMINAL_LIFECYCLES = new Set(["halted", "finished", "aborted"]);

/**
 * Resolve the state paths for one run. `cwd` derives the per-work-tree state
 * directory; `parentSession` derives the session-run entry directory and the
 * legacy index file that the hook reads back. Both are optional so a caller
 * with only one of them still resolves the half it needs. `sessionEntryFile` is
 * present only when both are given, and `sessionEntryLockFile` only with a parent session.
 * @param {{ cwd?: string, parentSession?: string }} args
 * @returns {{ root: string, stateDir?: string, stateFile?: string, lockFile?: string, sessionEntryFile?: string, sessionRunsDir?: string, legacyIndexFile?: string, sessionEntryLockFile?: string }}
 */
export function statePaths({ cwd, parentSession } = {}) {
  const root = stateRoot();
  const paths = { root };

  if (parentSession !== undefined) {
    assertSessionId(parentSession);
  }

  if (cwd !== undefined) {
    const stateDirName = cwdHash(cwd);
    const stateDir = join(root, stateDirName);
    paths.stateDir = stateDir;
    paths.stateFile = join(stateDir, "state.json");
    paths.lockFile = join(stateDir, "state.lock");
    if (parentSession !== undefined) {
      paths.sessionEntryFile = join(root, "session-runs", parentSession, stateDirName);
    }
  }

  if (parentSession !== undefined) {
    paths.sessionRunsDir = join(root, "session-runs", parentSession);
    paths.legacyIndexFile = join(root, "sessions", parentSession);
    paths.sessionEntryLockFile = sessionEntryLockFile(root, parentSession);
  }

  return paths;
}

/** The directory of all run state: `AGENT_LOOP_RUNS_ROOT`, else `<os tmpdir>/agent-loops/runs`. */
export const stateRoot = () => rootPath("runs");

/**
 * The lock file that serializes one parent session's entry publication with its cleanup. It sits
 * beside the entry directories, so it is never read as an entry and never blocks their removal.
 * known-limit: one lock covers every work tree of a parent session for the entry write and the
 * initial state write; a turn and later state updates stay on the per-work-tree lock.
 */
export function sessionEntryLockFile(root, parentSession) {
  assertSessionId(parentSession);
  return join(root, `.session-entry-${parentSession}.lock`);
}

// The wait covers one cleanup or one init publication, both a few filesystem calls.
const SESSION_ENTRY_LOCK_WAIT_MS = 1000;
const SESSION_ENTRY_LOCK_POLL_MS = 10;

/**
 * Runs `fn` under one parent session's entry lock. A short wait lets simultaneous inits in
 * different work trees take turns instead of refusing, and lets cleanup finish before a later
 * init takes over. Init writes the entry before the active state under this lock. A busy lock
 * past the bound throws before the caller writes a state that the entry would have to name.
 */
export async function withSessionEntryLock(
  lockFile,
  fn,
  { waitMs = SESSION_ENTRY_LOCK_WAIT_MS, tryLock } = {},
) {
  // Load the lock module on first use so read-only state readers do not load the process command module.
  const lock = tryLock ?? (await import("./state-lock.mjs")).tryStateLock;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = await lock(lockFile, {
      label: "Session entry",
      noun: "session entry",
      createParent: false,
    });
    if (release) {
      try {
        return await fn();
      } finally {
        // The lock file is internal: a failed release leaves it for the stale-owner reaper and
        // never fails the publication or cleanup that already finished.
        await release().catch((err) => {
          logWarn(
            `session entry lock kept: it was not released (${err?.code ?? "unknown error"}): ${lockFile}`,
          );
        });
      }
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error("Session entry is locked by a live process; retry shortly."), {
        sessionEntryLockBusy: true,
      });
    }
    await delay(SESSION_ENTRY_LOCK_POLL_MS);
  }
}

/**
 * The name of the state directory of the run in one work tree, which is also the key that binds
 * a spawned child to its run. It hashes the lexical path, so a path spelling that
 * the state lookup treats as another run is another key and finds no state.
 */
export function cwdHash(cwd) {
  return sha256(canonicalCwd(cwd)).slice(0, 12);
}

function canonicalCwd(cwd) {
  const resolved = resolve(cwd);
  // Windows drive letters compare case-insensitively in the filesystem but
  // not in the hash; normalize the letter so `c:\repo` and `C:\repo` share one
  // state directory.
  return resolved.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase());
}

// A parent session id is one path segment under <root>/session-runs and under
// the legacy <root>/sessions, and is matched verbatim against the harness
// session id by the guard. Real harness ids
// are opaque tokens, but an unexpanded template (`${CLAUDE_SESSION_ID}`,
// `%CODEX_THREAD_ID%`, `<parent-session-id>`), a path separator, or whitespace
// can only come from a caller that failed to expand its placeholder. Any of
// them would register a run whose parent never matches, so refuse all of them
// before a state file exists. A bare placeholder name with no punctuation
// (`CLAUDE_SESSION_ID`) is indistinguishable from a real token here; only a
// harness-id allowlist would catch it, which ADR 0006 rejects.
const SESSION_ID_FORBIDDEN = /[\\/\0\s$`{}%<>]/;

function assertSessionId(sessionId) {
  if (
    !sessionId ||
    sessionId === "." ||
    sessionId === ".." ||
    SESSION_ID_FORBIDDEN.test(sessionId)
  ) {
    throw new Error(`Invalid session id: ${JSON.stringify(sessionId ?? null)}`);
  }
}

/**
 * Reads every state file registered by a parent session id and returns the
 * parsed states that are readable. Unions the per-run entry directory with the
 * legacy single-path index. A missing, unreadable, or corrupt entry or state
 * file is skipped, never thrown: the hook treats an empty list as
 * unguarded, and one corrupt run never hides another active run.
 * @returns {Promise<object[]>}
 */
export async function readStatesForSession(parentSession) {
  const { sessionRunsDir, legacyIndexFile } = statePaths({ parentSession });
  const stateFiles = await readSessionEntryPaths(sessionRunsDir, legacyIndexFile);
  const states = await mapInBatches(stateFiles, DEFAULT_BATCH_SIZE, (stateFile) =>
    readState(stateFile).catch(() => null),
  );
  // An absent, unreadable, corrupt, or non-object state file reads as null and never denies on its own.
  return states.filter((state) => state !== null);
}

// Collects the state file path from every entry file in the new directory and
// from the legacy single-path index. An entry that cannot be read is skipped,
// and a temp file left by an interrupted atomic write is not an entry.
async function readSessionEntryPaths(sessionRunsDir, legacyIndexFile) {
  const stateFiles = [];
  try {
    const names = (await readdir(sessionRunsDir)).filter((name) => !name.endsWith(".tmp"));
    const texts = await mapInBatches(names, DEFAULT_BATCH_SIZE, (name) =>
      readFile(join(sessionRunsDir, name), "utf8").catch(() => null),
    );
    // An unreadable entry reads as null and is skipped.
    stateFiles.push(...texts.filter((text) => text !== null).map((text) => text.trim()));
  } catch {
    // No entry directory: every run predates the new format or none registered.
  }
  try {
    stateFiles.push((await readFile(legacyIndexFile, "utf8")).trim());
  } catch {
    // No legacy entry.
  }
  return stateFiles.filter((stateFile) => stateFile !== "");
}

/**
 * Reads and parses the state file. Returns null when absent; a corrupt file
 * throws so the caller exits instead of guessing the lifecycle.
 */
export async function readState(stateFile) {
  let text;
  try {
    text = await readFile(stateFile, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`State file is not valid JSON: ${stateFile}`);
  }
  if (!isJsonObject(value)) {
    throw new Error(`State file is not a JSON object: ${stateFile}`);
  }
  return value;
}

/** The names of the current state file and of the archived `state.<timestamp>.json` files. */
export const STATE_FILE_NAME = /^state(\..+)?\.json$/;

/**
 * The claude role sessions that the current and the archived state files of one work tree record,
 * as `{ role, sessionId }` entries. The pre-spawn write of a turn puts the id there before
 * the CLI starts, so a hard kill still leaves it. An unreadable or malformed file is skipped.
 * known-limit: every archived file is read, so a work tree with many earlier runs reads them all.
 */
export async function readClaudeSessions(stateDir) {
  let names;
  try {
    names = await readdir(stateDir);
  } catch {
    return [];
  }
  const entries = [];
  const files = names.filter((n) => STATE_FILE_NAME.test(n));
  const rolesOfFiles = await mapInBatches(files, DEFAULT_BATCH_SIZE, (name) =>
    readState(join(stateDir, name)).then(
      (state) => state?.roles,
      () => undefined,
    ),
  );
  for (const roles of rolesOfFiles) {
    for (const [role, state] of Object.entries(isJsonObject(roles) ? roles : {})) {
      if (isJsonObject(state) && state.kind === "claude" && typeof state.sessionId === "string") {
        entries.push({ role, sessionId: state.sessionId });
      }
    }
  }
  return entries;
}

export async function writeState(stateFile, state) {
  await writeFileAtomic(stateFile, `${JSON.stringify(state, redactJsonReplacer, 2)}\n`);
}

/**
 * Writes one run's entry under the parent session's entry directory. The entry
 * name is the state directory name, so a re-init in the same work tree
 * overwrites its own entry while a concurrent init in another work tree writes
 * a different file. The callers hold the per-cwd state lock and
 * `sessionEntryLockFile` around this write and the state write that follows it,
 * so an entry removal cannot take the entry between publication and the active
 * state. The atomic rename keeps a concurrent guard from reading a partial
 * entry.
 */
export async function writeSessionEntry(entryFile, stateFile) {
  await mkdir(dirname(entryFile), { recursive: true });
  return writeFileAtomic(entryFile, `${stateFile}\n`);
}
