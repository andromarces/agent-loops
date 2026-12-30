/**
 * The turn directory records that a run keeps after `lastDispatch` is replaced, in
 * `state.keptTurnTmpdirs`, oldest first (ADR 0429). Each entry is one `lastDispatch.turnTmpdir`
 * record. `recheckKeptTurnTmpdir` decides every removal.
 */
import { lstat } from "node:fs/promises";
import { logWarnFull } from "./log.mjs";
import { recheckKeptTurnTmpdir } from "./turn-tmpdir.mjs";

export const KEPT_TURN_DIRS_MAX = 5;

// True while the recorded directory is at its path with its device and inode. A read failure other
// than a missing path counts as true, so the record stays.
async function stays(record) {
  const { dir, device, inode } = record ?? {};
  if (![dir, device, inode].every((value) => typeof value === "string")) return false;
  try {
    const stat = await lstat(dir, { bigint: true });
    return stat.isDirectory() && String(stat.dev) === device && String(stat.ino) === inode;
  } catch (err) {
    return err?.code !== "ENOENT" && err?.code !== "ENOTDIR";
  }
}

const listOf = (state) => (Array.isArray(state.keptTurnTmpdirs) ? state.keptTurnTmpdirs : []);

// Re-checks the first record of each directory, without `skipDir`, and returns the records whose
// directory stays.
async function recheck(records, skipDir) {
  const seen = new Set([skipDir]);
  const kept = [];
  for (const record of records) {
    const dir = record?.dir;
    if (typeof dir === "string" && seen.has(dir)) continue;
    seen.add(dir);
    await recheckKeptTurnTmpdir(record);
    if (await stays(record)) kept.push(record);
  }
  return kept;
}

/**
 * Re-checks the kept list and drops each entry whose directory no longer stays, and the entry of the
 * directory that `lastDispatch` records. A value that is not a list is dropped. Returns true when
 * `state` changed, and the caller writes it.
 */
export async function recheckKeptTurnDirs(state) {
  const before = state.keptTurnTmpdirs;
  if (before === undefined) return false;
  const kept = await recheck(listOf(state), state.lastDispatch?.turnTmpdir?.dir);
  if (Array.isArray(before) && kept.length === before.length) return false;
  if (kept.length > 0) state.keptTurnTmpdirs = kept;
  else delete state.keptTurnTmpdirs;
  return true;
}

/**
 * Appends `record` to the kept list of `state` while its directory stays. The oldest entry above
 * `KEPT_TURN_DIRS_MAX` leaves with a warning. The caller writes `state`.
 */
export async function keepTurnDir(state, record) {
  if (!(await stays(record))) return;
  const list = listOf(state);
  if (list.some((entry) => entry?.dir === record.dir)) return;
  list.push(record);
  for (const oldest of list.splice(0, list.length - KEPT_TURN_DIRS_MAX)) {
    logWarnFull(
      `turn temporary directory record dropped, a run keeps at most ${KEPT_TURN_DIRS_MAX}, ` +
        `delete the directory by hand after its processes end: ${oldest.dir}`,
    );
  }
  state.keptTurnTmpdirs = list;
}

/**
 * For a run whose state is being removed: re-checks every recorded directory and names each one that
 * stays.
 */
export async function releaseTurnDirs(state) {
  const last = state.lastDispatch?.turnTmpdir;
  const records = (await stays(last)) ? [...listOf(state), last] : listOf(state);
  for (const { dir } of await recheck(records)) {
    logWarnFull(
      `turn temporary directory stays and the run is removed, ` +
        `delete it by hand after its processes end: ${dir}`,
    );
  }
}
