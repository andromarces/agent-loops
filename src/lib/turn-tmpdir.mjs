import { lstat, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runnableEntry } from "./entrypoint.mjs";
import { errorLine } from "./error-message.mjs";
import { execBounded } from "./exec.mjs";
import { INHERITED_TMPDIR_ENV, inheritedTmpdirsForChild } from "./inherited-tmpdir.mjs";
import { logDebug, logWarn } from "./log.mjs";
import { readProcessTableWithCreation } from "./process-ancestry.mjs";
import { ownerAlive } from "./process-identity.mjs";
import { redactAndClean } from "./redact.mjs";
import { rootPins } from "./root-pins.mjs";
import { recordRunWarning } from "./run-warnings.mjs";
import { withTimeBound } from "./time-bound.mjs";
import { TRACE2_DIR_NAME } from "./evidence/hook-outside-slot.mjs";
import { SLOT_LOG_FILE, slotLogEnv } from "./test-slot-log.mjs";
import {
  TURN_DIR_NAME,
  registerTurnTmpdir,
  unregisterTurnTmpdir,
} from "./turn-tmpdir-registry.mjs";

const REMOVER = runnableEntry(fileURLToPath(new URL("./turn-tmpdir-remove.mjs", import.meta.url)));
const REMOVER_REFUSED = 3;
// The removal helper normally ends in milliseconds. A turn waits this long at most, then 1 s more
// for the forced end that `execBounded` sends after a refused SIGTERM.
const REMOVAL_BOUND_MS = 30_000;

// What `redactAndClean` leaves that can still break or forge a log line.
const LINE_BREAKERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

// Short on purpose: a deep path fails some runtimes on Windows.
const PREFIX = "al-";

// Names of the directories that this process created and has not finished removing. Only these
// exact names are the runtime's own: the prefix alone is not, because a reviewer can create
// `al-probe`. A name leaves the set when the removal ends, whatever its outcome, or when a failed
// setup has no identity to remove by. The registry of `turn-tmpdir-registry.mjs` marks these
// directories for every other process on the host. A mark stays when the removal of that mark fails.
const createdNames = new Set();

/** True for the name of a turn directory that this process created and has not finished removing. */
export const isTurnTmpdirName = (name) => createdNames.has(name);

/**
 * Runs `run(env)` with a private temporary directory for one child turn and removes it afterward
 * on every outcome. `env` sets `TMPDIR`, `TEMP`, and `TMP` to the directory, which `mkdtemp`
 * creates under the inherited temporary directory with a unique name, so the child and its
 * commands leave nothing in the inherited one and a concurrent process never loses an entry.
 * `env` also pins the runs root, the test-slot directory, and the session-record
 * directory to the paths that the parent resolves, so the child shares them with every other
 * process on the host. A value that the user set for one of those overrides wins. `env` also
 * lists the inherited temporary directories in `AGENT_LOOP_INHERITED_TMPDIR`, for the installer
 * check of a package-runner root. `env` is undefined, after a warning, when the directory setup
 * fails, which can leave the directory (ADR 0428). A failed or refused removal warns and never
 * fails the turn. The caller awaits the child first, so no child of the turn is left to write
 * into the directory. The removal helper ends at `removalBoundMs`, so the turn never waits longer
 * for it. After a failed setup, the parent lookup and the helper share that bound. The removal of
 * the registry mark has no bound. `onCreated(record)` is awaited
 * after the creation and before `run`, with the record that `removeAbandonedTurnTmpdir` needs, so
 * a caller can persist it ahead of a process death. A failed `onCreated` is a precondition failure:
 * `run` never starts, the directory is removed, and the error is thrown to the caller.
 * `onTurnEvidence({ trace2Dir, slotLogPath })` is awaited after `run` and before the removal, so
 * the caller reads the turn-scoped Git trace2 files and the wrapper intervals while they exist. The
 * trace2 target is set in the child environment only when the caller asks for the evidence and the
 * runtime environment carries no GIT_TRACE2_EVENT, with the brief and max-file settings forced off.
 * A failed call warns and never changes the turn (ADR 0207).
 */
export async function withTurnTmpdir(
  run,
  { removalBoundMs = REMOVAL_BOUND_MS, onCreated, onTurnEvidence } = {},
) {
  let created = null;
  let trace2Dir = null;
  const pins = rootPins();
  const inherited = inheritedTmpdirsForChild(tmpdir());
  try {
    created = await createTurnTmpdir(removalBoundMs);
    logDebug(`turn temporary directory created: ${created.dir}`);
  } catch (err) {
    logWarn(`turn temporary directory setup failed: ${errorLine(err)}`);
  }
  // Git writes one trace2 file per process into an existing directory. A target that the runtime
  // environment already sets is never overridden, because that target belongs to the caller.
  if (created !== null && onTurnEvidence && !process.env.GIT_TRACE2_EVENT) {
    trace2Dir = join(created.dir, TRACE2_DIR_NAME);
    try {
      await mkdir(trace2Dir);
    } catch (err) {
      logWarn(`turn trace2 directory not created: ${errorLine(err)}`);
      trace2Dir = null;
    }
  }
  try {
    if (created !== null && onCreated) await onCreated({ ...created });
    const dir = created?.dir;
    return await run(
      created === null
        ? undefined
        : {
            ...pins,
            [INHERITED_TMPDIR_ENV]: inherited,
            TMPDIR: dir,
            TEMP: dir,
            TMP: dir,
            ...slotLogEnv(dir),
            // Full records and no file limit, whatever the inherited environment or the trace2
            // config sets: a brief record loses the event time, and a file limit hides hook runs.
            ...(trace2Dir
              ? {
                  GIT_TRACE2_EVENT: `${trace2Dir}/`,
                  GIT_TRACE2_EVENT_BRIEF: "0",
                  GIT_TRACE2_MAX_FILES: "0",
                }
              : {}),
          },
    );
  } finally {
    if (onTurnEvidence) {
      // The files live in the directory that the removal ends, so they are read first.
      try {
        await onTurnEvidence({
          trace2Dir,
          slotLogPath: created === null ? null : join(created.dir, SLOT_LOG_FILE),
        });
      } catch (err) {
        logWarn(`turn evidence not read: ${errorLine(err)}`);
      }
    }
    if (created !== null) await removeTurnTmpdir(created, removalBoundMs);
  }
}

/**
 * Creates the directory and records what the removal needs to recognize it: the real path of the
 * parent and the device and inode of the directory.
 * known-limit: a replacement between `mkdtemp` and the `lstat` is recorded as the directory. The
 * name is random and exists only after `mkdtemp`, and Node cannot create a directory and read its
 * identity in one call.
 * A later step that fails runs the removal for that identity. With no identity read, nothing
 * is deleted, because a later read can describe a replacement (ADR 0428).
 */
async function createTurnTmpdir(boundMs) {
  // Absolute, so the child reads the same path from any working directory.
  const dir = await mkdtemp(join(resolve(tmpdir()), PREFIX));
  createdNames.add(basename(dir));
  let identity = null;
  try {
    const stat = await lstat(dir, { bigint: true });
    if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
    identity = { device: String(stat.dev), inode: String(stat.ino) };
    await registerTurnTmpdir(basename(dir), stat);
    return { dir, parentReal: dirname(await realpath(dir)), ...identity };
  } catch (err) {
    if (identity !== null) {
      await removeTurnTmpdir({ dir, ...identity }, boundMs);
    } else {
      createdNames.delete(basename(dir));
      logWarn(`turn temporary directory not removed, its identity is not known: ${dir}`);
    }
    throw err;
  }
}

/**
 * Removes the directory that `withTurnTmpdir` created, in a short-lived helper process
 * (`turn-tmpdir-remove.mjs`) that `execBounded` ends by `boundMs`, by SIGTERM and then SIGKILL, or
 * by `taskkill` on Windows, and that `killTreeOnExit` registers for the end of this process. The
 * helper acts only on a directory with the recorded device and inode, and refuses, deleting
 * nothing, on any other. A replacement before or during the removal loses nothing, and a swap of
 * a parent path component cannot steer a delete. A refusal, a failure, a timeout, and a kill warn
 * and never throw.
 * known-limit: a directory nested below the target can still be swapped during the delete, and a
 * replacement between the final identity check and the `rmdir` loses at most an empty directory,
 * because Node has no directory-handle delete. The identity check relies on the device and inode
 * that the platform reports, which is not verified on Windows. A mismatch there
 * refuses and leaves the directory in place.
 */
async function removeTurnTmpdir({ dir, parentReal, device, inode }, boundMs, logKept = () => {}) {
  // `logKept` runs after each warning of a directory that stays.
  const failure = (reason) => {
    const message = `turn temporary directory not removed, delete it by hand: ${dir}: ${reason}`;
    logWarn(message);
    logKept();
    recordRunWarning(message);
  };
  try {
    let parent = parentReal;
    let helperMs = boundMs;
    // A failed setup passes no `parentReal`. The lookup and the helper share the bound.
    if (parent === undefined) {
      const start = performance.now();
      const late = `the parent lookup passed its bound of ${boundMs} ms`;
      parent = await withTimeBound(boundMs, late, ({ stopped }) =>
        Promise.race([realpath(dirname(dir)), stopped]),
      );
      // At least 1 ms, because 0 gives `execBounded` no bound.
      helperMs = Math.max(1, Math.floor(boundMs - (performance.now() - start)));
    }
    const result = await execBounded(
      process.execPath,
      [REMOVER, parent, basename(dir), device, inode],
      { cwd: dirname(dir), timeoutMs: helperMs },
    );
    if (result.exitCode === 0 && result.timedOut) {
      // Exit code 0 proves the removal, so no delete by hand is asked for.
      logWarn(
        `turn temporary directory removed, but the removal helper run passed its bound of ${helperMs} ms: ${dir}`,
      );
    } else if (result.exitCode === 0) {
      logDebug(`turn temporary directory removed: ${dir}`);
    } else if (result.timedOut) {
      failure(`the removal helper run passed its bound of ${helperMs} ms`);
    } else if (result.exitCode === REMOVER_REFUSED) {
      logWarn(`turn temporary directory not removed, it is not the directory created: ${dir}`);
      logKept();
    } else {
      failure(errorLine(result.stderr || result.shortMessage || "the removal helper failed"));
    }
  } catch (err) {
    failure(errorLine(err));
  } finally {
    // A directory that the removal refused or failed on stays in place, and its name is no longer
    // the runtime's own, so a report can list it.
    createdNames.delete(basename(dir));
    await unregisterTurnTmpdir(basename(dir));
  }
}

/**
 * Removes the turn directory of a process that died before it could, from the record that
 * `onCreated` of `withTurnTmpdir` received, plus `child`, the `{ pid, startTime }` of the child of
 * the turn that the dispatcher added after the spawn. The directory stays, with a warning, while a
 * process of the dead turn may still use it: a record with no child, a child that `ownerAlive`
 * reads as running or cannot read, on POSIX, a live process group that the child led, and, on
 * Windows, a live process below the recorded pid whose creation time does not precede the child
 * start time. When the row that now has the recorded pid was created strictly after the child, the
 * pid was reused, and a direct child of it is left out only when it was created strictly after that
 * later process. A row of the table that carries no readable creation time, a direct child created
 * in the same second as the later process, and a child without a valid `win32-creation` stamp,
 * keep the row as a possible descendant. The group is the one that
 * `exec` makes with `killDescendants`: its id is the pid of the child and stays reserved while
 * any member runs, so the group names a descendant that was reparented. A Windows `.cmd` shim ends with its dispatcher
 * while the CLI that it started keeps running, and the table keeps the parent pid of that CLI. A
 * process table that cannot be read keeps the directory too. Otherwise the removal is the one of a
 * normal turn: it acts only on a directory with the recorded device and inode, so a directory that is gone or
 * that something replaced is not followed. A record that is not the shape of a created turn
 * directory is refused without a removal, and so is a record whose parent is not the real path of
 * the temporary directory that this call inherited, because a turn directory is created there only.
 * Every outcome other than a removal warns and never throws.
 *
 * known-limit: a POSIX descendant that left the group of the child, and a Windows descendant below
 * a chain with no live link, are not found. A Codex shell command runs in its own process group
 * (codex-cli 0.166.0 on macOS). The group of the dead CLI does not name its descendant. A group id
 * that the OS reused for a new group after the old one ended keeps the directory, with the warning.
 */
export async function removeAbandonedTurnTmpdir(
  record,
  boundMs = REMOVAL_BOUND_MS,
  { readTable = readProcessTableWithCreation } = {},
) {
  if (record === undefined || record === null) return;
  const { dir, parentReal, device, inode, child } = record;
  const wellFormed =
    [dir, parentReal, device, inode].every((value) => typeof value === "string") &&
    isAbsolute(dir) &&
    isAbsolute(parentReal) &&
    TURN_DIR_NAME.test(basename(dir));
  if (!wellFormed) {
    logWarn("turn temporary directory not removed, the recorded directory is not a turn directory");
    logRecordedChild(record);
    return;
  }
  if (!(await inInheritedTmpdir(parentReal))) {
    logWarn(
      `turn temporary directory not removed, the recorded parent is not the temporary directory of this call: ${dir}`,
    );
    logRecordedChild(record);
    return;
  }
  if (!Number.isInteger(child?.pid) || child.pid <= 0) {
    logWarn(
      `turn temporary directory kept, no child of the dead turn is recorded and one may still run: ${dir}`,
    );
    logRecordedChild(record);
    return;
  }
  if (await ownerAlive(child)) {
    logWarn(
      `turn temporary directory kept, a child of the dead turn may still run (pid ${child.pid}): ${dir}`,
    );
    logRecordedChild(record);
    return;
  }
  if (process.platform !== "win32" && processGroupAlive(child.pid)) {
    logWarn(
      `turn temporary directory kept, a process in the group of the dead child may still run (group ${child.pid}): ${dir}`,
    );
    logRecordedChild(record);
    return;
  }
  let table;
  if (process.platform === "win32") {
    let below;
    try {
      table = await readTable();
      below = liveBelow(child.pid, table, child.startTime);
    } catch (err) {
      logWarn(
        `turn temporary directory kept, the process table cannot be read: ${dir}: ${errorLine(err)}`,
      );
      logRecordedChild(record, undefined, "the process table cannot be read");
      return;
    }
    if (below !== null) {
      logWarn(
        `turn temporary directory kept, a process of the dead turn may still run (${foundProcessText(below)}): ${dir}`,
      );
      logRecordedChild(record, table);
      return;
    }
  }
  await removeTurnTmpdir({ dir, parentReal, device, inode }, boundMs, () =>
    logRecordedChild(record, table),
  );
}

// True unless no process runs in the POSIX process group `pgid`. A signal 0 reaches no process
// and fails with ESRCH only when the group is empty. Any other error keeps the group as alive.
function processGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

/**
 * Re-checks the turn directory that a call kept after an interrupted turn and removes it when no
 * process of the dead child runs. Every guard of the first removal holds. A failure
 * warns and never throws, so the later call keeps its exit code and envelope.
 */
export async function recheckKeptTurnTmpdir(record, options) {
  try {
    await removeAbandonedTurnTmpdir(record, undefined, options);
  } catch (err) {
    logWarn(`turn temporary directory not re-checked: ${errorLine(err)}`);
    logRecordedChild(record, undefined, "the re-check failed");
  }
}

// Logs the recorded child row of a kept dead-turn directory on its own line (issue #2437), or why no
// row was read. `table` is the one that the check already read. This guard covers the reads of the
// record and the table for the line, so the line never throws.
function logRecordedChild(record, table, reason) {
  let text;
  try {
    text = recordedChildText(record?.child, table, reason);
  } catch {
    text = "not read, the record or the process table cannot be read";
  }
  logWarn(`recorded child row: ${text}`);
}

// The line text after its label. It holds numbers, fixed text, and the image name. The name comes
// last, so the length bound of the line can cut only the name. It holds no command line.
function recordedChildText(child, table, reason = "this check reads no process table") {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return "not read, no pid is recorded";
  if (table === undefined) return `not read for pid ${pid}, ${reason}`;
  const row = table.find((entry) => entry.pid === pid);
  if (row === undefined) return `none, the process table lists no pid ${pid}`;
  const parent = Number.isInteger(row.ppid) ? row.ppid : "unknown";
  const created = rowCreationSecond(row);
  const creation = created === null ? "creation time unreadable" : `created ${created}`;
  const start = childCreationSecond(child.startTime) ?? "unreadable";
  const readable = typeof row.name === "string" && row.name.trim() !== "";
  const name = readable ? redactAndClean(row.name).replace(LINE_BREAKERS, "?") : "unreadable";
  return `pid ${pid}, parent pid ${parent}, ${creation}, recorded child start ${start}, name ${name}`;
}

// True when `parentReal` is the real path of the temporary directory that this process inherited.
async function inInheritedTmpdir(parentReal) {
  try {
    return (await realpath(resolve(tmpdir()))) === parentReal;
  } catch {
    return false;
  }
}

const WIN32_CREATION = /^win32-creation:(\d{1,15})$/;

// The whole second of a `win32-creation` child stamp, or null when the stamp is absent or invalid.
function childCreationSecond(startTime) {
  if (typeof startTime !== "string") return null;
  const match = WIN32_CREATION.exec(startTime);
  return match === null ? null : Number(match[1]);
}

// The whole creation second of a process-table row, or null when it is absent or unparseable.
function rowCreationSecond(row) {
  const created =
    typeof row.created === "string" && /^\d+$/.test(row.created)
      ? Number(row.created)
      : row.created;
  return Number.isInteger(created) ? created : null;
}

// True only when the creation second of `row` is readable and strictly precedes the child start
// second. A missing or unparseable creation time never excludes a row.
function predatesChild(row, childSecond) {
  if (childSecond === null) return false;
  const created = rowCreationSecond(row);
  return created !== null && created < childSecond;
}

// The creation second of the live row that now has `rootPid` when it is proven to be a later
// process than the recorded child, or null. Only a readable second strictly after the child start
// second proves that the pid was reused.
function laterProcessSecond(rootPid, table, childSecond) {
  if (childSecond === null) return null;
  const row = table.find((entry) => entry.pid === rootPid);
  if (row === undefined) return null;
  const created = rowCreationSecond(row);
  return created !== null && created > childSecond ? created : null;
}

/**
 * The first live process that descends from `rootPid` through the parent pids of `table`, with
 * the pid, parent pid, creation time, and name of its row, or null.
 * Each link of the walk applies the creation filter: a process created before the child started
 * cannot descend from it. When the row of `rootPid` is proven to be a later process, a direct
 * child of `rootPid` is also left out only when it was created strictly after that later process;
 * a row with no readable creation time, or one created in the same second, stays. A left-out row
 * is never reached, so nothing below it counts unless another counted row reaches it.
 */
function liveBelow(rootPid, table, childStartTime) {
  const childSecond = childCreationSecond(childStartTime);
  const laterSecond = laterProcessSecond(rootPid, table, childSecond);
  const reached = new Set([rootPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of table) {
      const { pid, ppid } = row;
      if (!reached.has(ppid) || reached.has(pid) || predatesChild(row, childSecond)) {
        continue;
      }
      if (ppid === rootPid && laterSecond !== null) {
        const created = rowCreationSecond(row);
        if (created !== null && created > laterSecond) continue;
      }
      reached.add(pid);
      grew = true;
    }
  }
  reached.delete(rootPid);
  const pid = reached.values().next().value;
  if (pid === undefined) return null;
  const row = table.find((entry) => entry.pid === pid);
  return { pid, ppid: row?.ppid, created: row?.created, name: row?.name };
}

// The warning text for one found process: its pid, parent pid, creation time, and image name. An
// unreadable creation time or name is stated as such.
function foundProcessText(found) {
  const created = rowCreationSecond({ created: found.created });
  const creation = created === null ? "creation time unreadable" : `created ${created}`;
  const readable = typeof found.name === "string" && found.name.trim() !== "";
  const name = readable ? `name ${found.name}` : "name unreadable";
  return `pid ${found.pid}, parent pid ${found.ppid ?? "unknown"}, ${creation}, ${name}`;
}
