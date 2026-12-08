// `agent-loop role remove-state`: removes the state directory of a terminal run.
//
// The directory is derived by `statePaths`, so it is keyed by the lexical `--cwd` spelling that
// init hashed, and the work tree need not exist. A removed work tree keeps its key because
// `cwdHash` reads no path. A Windows 8.3 spelling (`RUNNER~1`) and a macOS `/var` path are keys
// distinct from their long and `/private/var` spellings, so the caller passes the init spelling.
// known-limit: a caller that names another spelling of the same work tree finds no state directory.
import { lstat, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { canonicalPath, samePath } from "../lib/canonical-path.mjs";
import { logInfo, logWarn } from "../lib/log.mjs";
import { ownerAlive } from "../lib/process-identity.mjs";
import { TERMINAL_LIFECYCLES, readState, statePaths } from "../lib/runstate.mjs";
import { withStateLock } from "../lib/state-lock.mjs";

const KEPT_EXIT = 1;

const keep = (reason, lifecycle) => ({
  exitCode: KEPT_EXIT,
  payload: {
    status: "kept",
    removed: false,
    reason,
    ...(lifecycle === undefined ? {} : { lifecycle }),
  },
});

/**
 * Removes the state directory of the run at `args.cwd` when its lifecycle is terminal.
 * `deps.paths` injects the state paths for a test.
 * @returns {Promise<{ exitCode: number, payload: object }>}
 */
export async function removeState(args, { paths = statePaths({ cwd: args.cwd }) } = {}) {
  // The lock would create the directory, so a missing directory returns before the lock.
  const present = await lstat(paths.stateDir).then(
    () => true,
    () => false,
  );
  if (!present) {
    return {
      exitCode: 0,
      payload: {
        status: "ok",
        removed: false,
        reason: "no state directory for --cwd: nothing to remove",
      },
    };
  }
  try {
    return await withStateLock(paths.lockFile, () => removeLocked(paths));
  } catch (err) {
    if (err?.lockBusy) {
      logWarn(`state directory kept: the state lock is held by another process: ${paths.stateDir}`);
      return keep("the state lock is held by another process");
    }
    throw err;
  }
}

// The lifecycle read and the delete run under the state lock that this call holds.
async function removeLocked(paths) {
  const child = await isDirectChildOfRunsRoot(paths);
  if (!child.ok) {
    logWarn(`state directory kept: ${child.reason}: ${paths.stateDir}`);
    return keep(child.reason);
  }
  let state;
  try {
    state = await readState(paths.stateFile);
  } catch {
    logWarn(`state directory kept: state.json is unreadable: ${paths.stateDir}`);
    return keep("state.json is unreadable");
  }
  if (state === null) {
    logWarn(`state directory kept: state.json is missing: ${paths.stateDir}`);
    return keep("state.json is missing");
  }
  const lifecycle = typeof state.lifecycle === "string" ? state.lifecycle : "unknown";
  if (!TERMINAL_LIFECYCLES.has(lifecycle)) {
    logWarn(`state directory kept: the run lifecycle is ${lifecycle}: ${paths.stateDir}`);
    return keep(`the run lifecycle is ${lifecycle}, not terminal`, lifecycle);
  }
  const childPid = state.lastDispatch?.turnTmpdir?.child?.pid;
  if (
    Number.isInteger(childPid) &&
    childPid > 0 &&
    (await ownerAlive({
      pid: childPid,
      startTime: state.lastDispatch.turnTmpdir.child.startTime,
    }))
  ) {
    logWarn(
      `state directory kept: a live child process is recorded (pid ${childPid}): ${paths.stateDir}`,
    );
    return keep(`the run records a live child process (pid ${childPid})`, lifecycle);
  }
  // `fs.rm` unlinks a symbolic link or a junction inside the directory as an entry and never
  // follows it. The check above resolved the directory itself, so the delete acts on the state
  // directory only.
  try {
    await rm(paths.stateDir, { recursive: true, force: true });
  } catch (err) {
    const reason = `the state directory removal failed: ${err?.code ?? "unknown error"}`;
    logWarn(`state directory kept: ${reason}: ${paths.stateDir}`);
    return keep(reason, lifecycle);
  }
  logInfo(`state directory removed (run ${lifecycle}): ${paths.stateDir}`);
  return { exitCode: 0, payload: { status: "ok", removed: true, lifecycle } };
}

// True when the state directory is a real directory directly below the runs root. A link, a
// junction, a file, or a nested path is refused, so the delete stays inside the runs root.
async function isDirectChildOfRunsRoot(paths) {
  const root = await canonicalPath(paths.root);
  const directory = await canonicalPath(paths.stateDir);
  if (!samePath(dirname(directory), root) || basename(directory) !== basename(paths.stateDir)) {
    return { ok: false, reason: "the state directory is not a direct child of the runs root" };
  }
  const entry = await lstat(paths.stateDir).catch(() => null);
  if (entry !== null && (entry.isSymbolicLink() || !entry.isDirectory())) {
    return {
      ok: false,
      reason: "the state directory is a symbolic link, a junction, or not a directory",
    };
  }
  return { ok: true };
}
