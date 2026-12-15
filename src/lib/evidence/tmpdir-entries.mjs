import { execFile } from "node:child_process";
import { readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { DEFAULT_BATCH_SIZE, mapInBatches } from "../map-in-batches.mjs";
import { errorLine } from "../error-message.mjs";
import { logWarn } from "../log.mjs";
import { withTimeBound } from "../time-bound.mjs";
import { MAX_ENTRIES, reportedEntryNames } from "./entry-report.mjs";
import { isTurnTmpdirName } from "../turn-tmpdir.mjs";
import { isRegisteredTurnTmpdir } from "../turn-tmpdir-registry.mjs";

const REGISTERED_PREFIX = "registered/";
// A name of a literal system temporary directory that differs from the inherited one. No entry name
// can hold the slash, so the parent can tell the two reads apart.
const LITERAL_PREFIX = "literal-tmp/";
const DARWIN_USER_TEMP_LOOKUP_BOUND_MS = 5_000;
const execFileAsync = promisify(execFile);
const darwinUserTempRoots = new WeakMap();

/**
 * The literal system temporary directories that a child can name without an environment variable.
 * POSIX names `/tmp`, and macOS names the same directory behind `/private/tmp` plus the user temp
 * root from `getconf DARWIN_USER_TEMP_DIR`. Windows has none, because a Git Bash `/tmp` resolves to
 * the inherited directory, which the inherited read covers.
 * @param {{ platform?: string, readGetconf?: () => Promise<string> }} [options]
 * @returns {Promise<string[]>}
 */
export async function literalTmpdirRoots({
  platform = process.platform,
  readGetconf = readDarwinUserTempDir,
} = {}) {
  if (platform === "win32") return [];
  if (platform !== "darwin") return ["/tmp", "/private/tmp"];
  const darwinRoot = await darwinUserTempRoot(readGetconf);
  return darwinRoot === null ? ["/tmp", "/private/tmp"] : ["/tmp", "/private/tmp", darwinRoot];
}

/** Reads the macOS user temp directory from getconf under one bound. */
async function readDarwinUserTempDir() {
  return withTimeBound(
    DARWIN_USER_TEMP_LOOKUP_BOUND_MS,
    `the macOS user temporary directory lookup took over ${DARWIN_USER_TEMP_LOOKUP_BOUND_MS} ms`,
    async ({ signal, stopped }) => {
      const pending = execFileAsync("getconf", ["DARWIN_USER_TEMP_DIR"], {
        signal,
        timeout: DARWIN_USER_TEMP_LOOKUP_BOUND_MS,
        killSignal: "SIGKILL",
      });
      const { stdout } = await Promise.race([pending, stopped]);
      return stdout;
    },
  );
}

/**
 * Resolves and caches the macOS user temp root for one getconf reader. A failed, empty, or
 * unresolved read logs one warning and returns null, so only that root is dropped.
 * @param {() => Promise<string>} readGetconf
 * @returns {Promise<string | null>}
 */
function darwinUserTempRoot(readGetconf) {
  const cached = darwinUserTempRoots.get(readGetconf);
  if (cached !== undefined) return cached;
  const pending = (async () => {
    let output;
    try {
      output = await readGetconf();
    } catch (err) {
      logWarn(`macOS user temporary directory not read: ${errorLine(err)}`);
      return null;
    }
    const value = typeof output === "string" ? output.trim() : "";
    if (value === "") {
      logWarn("macOS user temporary directory not read: empty output");
      return null;
    }
    const resolved = await resolvedPath(value);
    if (resolved === null) {
      logWarn(`macOS user temporary directory not read: ${value}`);
      return null;
    }
    return resolved;
  })();
  darwinUserTempRoots.set(readGetconf, pending);
  return pending;
}

/**
 * The entry names of one temporary-directory read.
 * @typedef {object} TmpdirSnapshot
 * @property {Set<string> | null} inherited the names directly in the inherited temporary directory, or null when that read failed
 * @property {Map<string, Set<string>>} literal each resolved literal root and its names
 */

/** The resolved path of `path`, or null when it does not resolve. */
async function resolvedPath(path) {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

/** The names directly in `dir`, or null after a warning when the read fails for another reason than a missing directory. */
async function readRootNames(dir) {
  try {
    return new Set(await readdir(dir));
  } catch (err) {
    if (err?.code !== "ENOENT") {
      logWarn(`literal temporary directory not read: ${errorLine(err)}`);
    }
    return null;
  }
}

/** The names directly in the inherited temporary directory, or null after a warning. */
async function readInheritedNames() {
  try {
    return new Set(await readdir(tmpdir()));
  } catch (err) {
    logWarn(`inherited temporary directory not read: ${errorLine(err)}`);
    return null;
  }
}

/**
 * Reads each literal root, leaving out `skipDir` when it is set. A root that does not resolve or
 * that repeats a root already read is left out. A failed read adds no entry for that root.
 * @param {string[]} literalRoots
 * @param {string | undefined} [skipDir]
 * @returns {Promise<Map<string, Set<string>>>}
 */
async function readLiteralRoots(literalRoots, skipDir = undefined) {
  const literal = new Map();
  for (const root of literalRoots) {
    const resolved = await resolvedPath(root);
    if (resolved === null || resolved === skipDir) continue;
    if (literal.has(resolved)) continue;
    const rootNames = await readRootNames(resolved);
    if (rootNames !== null) literal.set(resolved, rootNames);
  }
  return literal;
}

/**
 * Reads the inherited directory, its resolved path, and the registered-turn identity lookup of
 * the entries that appeared, under one bound. Every filesystem call checks `isStopped` first, so
 * a branch that loses the bound starts no further inherited call. A bound that passes warns and
 * returns null, so the caller drops only inherited entries. Without a bound the step reads once
 * and returns null on a failed read.
 * @param {TmpdirSnapshot | null} before
 * @param {number | undefined} boundMs
 * @returns {Promise<{ names: Set<string>, dir: string, inheritedAppeared: string[] } | null>}
 */
async function readInheritedStepWithin(before, boundMs) {
  const run = async (isStopped) => {
    if (isStopped()) return null;
    const names = await readInheritedNames();
    if (names === null) return null;
    if (isStopped()) return null;
    const dir = (await resolvedPath(tmpdir())) ?? tmpdir();
    if (isStopped()) return null;
    if (before === null || before.inherited === null) {
      return { names, dir, inheritedAppeared: [] };
    }
    const appeared = appearedNames(before.inherited, names);
    const inheritedAppeared = await registeredInheritedNames(appeared, isStopped);
    if (isStopped()) return null;
    return { names, dir, inheritedAppeared };
  };
  if (boundMs === undefined) return run(() => false);
  try {
    return await withTimeBound(
      boundMs,
      `the inherited temporary directory read took over ${boundMs} ms`,
      ({ signal, stopped }) => {
        const step = run(() => signal.aborted);
        step.catch(() => {});
        return Promise.race([step, stopped]);
      },
    );
  } catch (err) {
    logWarn(`inherited temporary directory not read: ${errorLine(err)}`);
    return null;
  }
}

/**
 * Reads the entry names of a reviewer turn: the inherited directory, then each literal root of
 * `literalRoots`. It returns null, after a warning, when the inherited directory cannot be read,
 * as a reviewer read before the worker inherited read existed. A literal root that resolves to the
 * inherited directory is left out, so one write gives one name.
 * @param {{ literalRoots?: string[] }} [options]
 * @returns {Promise<TmpdirSnapshot | null>}
 */
export async function snapshotInheritedTmpdir({ literalRoots } = {}) {
  const inherited = await readInheritedNames();
  if (inherited === null) return null;
  // The inherited temporary directory is `os.tmpdir()` of this process.
  // `inherited-tmpdir.mjs` reads the `AGENT_LOOP_INHERITED_TMPDIR` list.
  const inheritedDir = (await resolvedPath(tmpdir())) ?? tmpdir();
  const literal = await readLiteralRoots(
    literalRoots ?? (await literalTmpdirRoots()),
    inheritedDir,
  );
  return { inherited, literal };
}

/**
 * Reads the entry names of a worker turn: the inherited directory and each literal root
 * independently, so a failed or slow inherited read leaves every literal root readable. The
 * literal roots are read first. A literal root that resolves to the inherited directory stays in
 * the literal map, and the post-turn compare leaves it out only while both inherited reads
 * succeed, so the reviewer equal-root rule holds without hiding a literal entry when the inherited
 * read fails.
 * @param {{ literalRoots?: string[], inheritedBoundMs?: number }} [options]
 * @returns {Promise<TmpdirSnapshot>}
 */
export async function snapshotWorkerTmpdir({ literalRoots, inheritedBoundMs } = {}) {
  const literal = await readLiteralRoots(literalRoots ?? (await literalTmpdirRoots()));
  const step = await readInheritedStepWithin(null, inheritedBoundMs);
  return { inherited: step?.names ?? null, literal };
}

/**
 * Names the combined inherited and literal entries of one child turn, sorted, at most 20, each
 * redacted like the test command output (ADR 0017), because a name is chosen by the turn. A
 * literal entry carries the prefix `literal-tmp/`, because a literal `/tmp` path on macOS is not
 * the inherited directory and no field named it. The directories that this process created for a
 * turn are left out by their exact name, because the runtime removes them. Every other entry is
 * listed, an `al-` name too. An entry that is the turn directory that another agent-loop process
 * registered carries the prefix `registered/`, which no entry name can hold, so the parent can
 * tell it apart. The mark is a hint and never a reason to leave an entry out: a turn can write a
 * registration too (ADR 0069). The names are diagnostics only: the directories are shared with
 * every other process on the host, so the runtime cannot attribute an entry to the turn and never
 * deletes one. An unattributed difference creates no automatic `open` item.
 * @param {{ inheritedAppeared: string[], literalAppeared: string[] }} parts
 * @returns {Promise<string[]>}
 */
async function registeredInheritedNames(inheritedAppeared, isStopped = () => false) {
  const parent = tmpdir();
  const registered = await mapInBatches(inheritedAppeared, DEFAULT_BATCH_SIZE, (name) => {
    if (isStopped()) return false;
    return isRegisteredTurnTmpdir(parent, name, { isStopped });
  });
  return inheritedAppeared.map((name, i) => (registered[i] ? `${REGISTERED_PREFIX}${name}` : name));
}

/** Reports a reviewer turn's combined list with the existing sort and cap. */
async function reportedTmpdirEntries({ inheritedAppeared, literalAppeared }) {
  if (inheritedAppeared.length === 0 && literalAppeared.length === 0) return [];
  return reportedEntryNames([
    ...(await registeredInheritedNames(inheritedAppeared)),
    ...literalAppeared,
  ]);
}

/**
 * Reports a worker turn's list with the literal-root entries first. The literal entries fill the
 * cap exactly as the worker read reported them before the inherited read existed, and inherited
 * entries fill only the remaining places.
 */
function reportedWorkerTmpdirEntries({ inheritedAppeared, literalAppeared }) {
  const literal = reportedEntryNames(literalAppeared);
  if (literal.length >= MAX_ENTRIES || inheritedAppeared.length === 0) return literal;
  const inherited = reportedEntryNames(inheritedAppeared);
  return [...literal, ...inherited.slice(0, MAX_ENTRIES - literal.length)];
}

/** The names that appeared in `after` since `before`, with this process's turn directories left out. */
function appearedNames(before, after) {
  return [...after].filter((name) => !before.has(name) && !isTurnTmpdirName(name));
}

/**
 * Names the entries that appeared in a reviewer turn's inherited temporary directory and literal
 * roots. The inherited read has no time bound: a reviewer read that completes after 5 seconds
 * still reports its entries. Returns [] when the pre-turn or post-turn read failed.
 * @param {TmpdirSnapshot | null} before
 * @returns {Promise<string[]>}
 */
export async function appearedInInheritedTmpdir(before) {
  if (before === null) return [];
  const after = await snapshotInheritedTmpdir({ literalRoots: [...before.literal.keys()] });
  if (after === null) return [];
  const inheritedAppeared = appearedNames(before.inherited, after.inherited);
  const literalAppeared = [];
  for (const [root, afterNames] of after.literal) {
    const beforeNames = before.literal.get(root);
    if (beforeNames === undefined) continue;
    for (const name of afterNames) {
      if (beforeNames.has(name) || isTurnTmpdirName(name)) continue;
      literalAppeared.push(`${LITERAL_PREFIX}${name}`);
    }
  }
  return reportedTmpdirEntries({ inheritedAppeared, literalAppeared });
}

/**
 * Names the entries that appeared in a worker turn's inherited temporary directory and literal
 * roots. The literal roots are read without the inherited bound, so a slow or failed inherited
 * read drops only inherited entries. A bound that passes warns and drops only inherited entries.
 * When both inherited reads succeed, a literal root that resolves to the inherited directory is
 * left out, because the inherited list covers it.
 * @param {TmpdirSnapshot | null} before
 * @param {{ inheritedBoundMs?: number }} [options]
 * @returns {Promise<string[]>}
 */
export async function appearedInWorkerTmpdir(before, { inheritedBoundMs } = {}) {
  if (before === null) return [];
  const literalAfter = await readLiteralRoots([...before.literal.keys()]);
  const inheritedStep = await readInheritedStepWithin(before, inheritedBoundMs);
  const inheritedAppeared = inheritedStep?.inheritedAppeared ?? [];
  // The equal-root suppression needs both inherited reads, so a failed inherited read keeps every
  // literal entry that the worker turn would have reported before the inherited read existed.
  const inheritedDir =
    inheritedStep !== null && before.inherited !== null ? inheritedStep.dir : null;
  const literalAppeared = [];
  for (const [root, afterNames] of literalAfter) {
    if (root === inheritedDir) continue;
    const beforeNames = before.literal.get(root);
    if (beforeNames === undefined) continue;
    for (const name of afterNames) {
      if (beforeNames.has(name) || isTurnTmpdirName(name)) continue;
      literalAppeared.push(`${LITERAL_PREFIX}${name}`);
    }
  }
  return reportedWorkerTmpdirEntries({ inheritedAppeared, literalAppeared });
}
