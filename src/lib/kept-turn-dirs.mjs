/**
 * The turn directory records that a run keeps after `lastDispatch` is replaced, in
 * `state.keptTurnTmpdirs`, oldest first (ADR 0429). Each entry is one `lastDispatch.turnTmpdir`
 * record. `recheckKeptTurnTmpdir` decides every removal.
 */
import { lstat } from "node:fs/promises";
import { logWarnFull, warnLinesOf } from "./log.mjs";
import { recheckKeptTurnTmpdir } from "./turn-tmpdir.mjs";

export const KEPT_TURN_DIRS_MAX = 5;

// True when each field that the removal and the group check read has its type. A record with no child
// identity is valid, because the removal keeps its directory, as for `lastDispatch`.
function isTurnDirRecord(record) {
  const { dir, parentReal, device, inode, child } = record ?? {};
  return (
    [dir, parentReal, device, inode].every((value) => typeof value === "string") &&
    (child?.pid == null || typeof child.pid === "number") &&
    (child?.startTime == null || typeof child.startTime === "string")
  );
}

// True while the directory of a valid record is at its path with its device and inode. A read
// failure other than a missing path counts as true, so the record stays.
async function stays(record) {
  if (!isTurnDirRecord(record)) return false;
  try {
    const stat = await lstat(record.dir, { bigint: true });
    return (
      stat.isDirectory() && String(stat.dev) === record.device && String(stat.ino) === record.inode
    );
  } catch (err) {
    return err?.code !== "ENOENT" && err?.code !== "ENOTDIR";
  }
}

const listOf = (state) => (Array.isArray(state?.keptTurnTmpdirs) ? state.keptTurnTmpdirs : []);

// Re-checks the first valid record of each directory, without `skipDir`, and returns the records
// whose directory stays.
async function recheck(records, skipDir) {
  const seen = new Set([skipDir]);
  const kept = [];
  for (const record of records.filter(isTurnDirRecord)) {
    if (seen.has(record.dir)) continue;
    seen.add(record.dir);
    await recheckKeptTurnTmpdir(record);
    if (await stays(record)) kept.push(record);
  }
  return kept;
}

/**
 * Re-checks the kept list and drops each malformed entry, each entry whose directory no longer
 * stays, and the entry of the directory that `lastDispatch` records. A value that is not a list is
 * dropped. Returns true when `state` changed, and the caller writes it.
 */
export async function recheckKeptTurnDirs(state) {
  const before = state.keptTurnTmpdirs;
  if (before === undefined) return false;
  const last = state.lastDispatch?.turnTmpdir;
  const kept = await recheck(listOf(state), isTurnDirRecord(last) ? last.dir : undefined);
  if (Array.isArray(before) && kept.length === before.length) return false;
  if (kept.length > 0) state.keptTurnTmpdirs = kept;
  else delete state.keptTurnTmpdirs;
  return true;
}

/**
 * Appends a valid `record` to the kept list of `state` while its directory stays. The oldest entry
 * above `KEPT_TURN_DIRS_MAX` leaves. The caller writes `state`, then calls the returned function,
 * which warns for each entry that left.
 */
export async function keepTurnDir(state, record) {
  const list = listOf(state).filter(isTurnDirRecord);
  if (!(await stays(record)) || list.some((entry) => entry.dir === record.dir)) return () => {};
  list.push(record);
  const dropped = list.splice(0, list.length - KEPT_TURN_DIRS_MAX);
  state.keptTurnTmpdirs = list;
  return () => {
    for (const { dir } of dropped) {
      logWarnFull(
        `turn temporary directory record dropped, a run keeps at most ${KEPT_TURN_DIRS_MAX}, ` +
          `delete the directory by hand after its processes end: ${dir}`,
      );
    }
  };
}

/**
 * Re-checks the records of state files that are about to be deleted. For each directory that stays,
 * at least one printed line holds its whole path, after secret redaction. This function prints that
 * line when no `logWarn` line of the re-check holds the path. A null state has no record.
 */
export async function releaseTurnDirs(states) {
  const seen = new Set();
  const records = states.flatMap((state) => [...listOf(state), state?.lastDispatch?.turnTmpdir]);
  for (const record of records) {
    // A directory that is gone is passed over here, because the re-check can warn for it.
    if (!(await stays(record)) || seen.has(record.dir)) continue;
    seen.add(record.dir);
    const lines = await warnLinesOf(() => recheckKeptTurnTmpdir(record));
    if ((await stays(record)) && !lines.some((line) => line.includes(record.dir))) {
      logWarnFull(
        `turn temporary directory stays after the re-check of remove-state, ` +
          `delete it by hand after its processes end: ${record.dir}`,
      );
    }
  }
}
