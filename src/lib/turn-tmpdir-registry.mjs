import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileIdentity } from "./canonical-path.mjs";
import { errorLine } from "./error-message.mjs";
import { logWarn } from "./log.mjs";
import { stateRoot } from "./runstate.mjs";

// The turn directories of every agent-loop process on the host, as one small file per directory
// under the runs root (ADR 0069). The file is named for the directory and holds its
// device and inode, so an entry counts as registered only while it is the directory that was
// created. The file is untrusted input, because a turn can write to the runs root too: the report
// only marks a registered entry and never leaves one out.

// The suffix of a `mkdtemp` name is six characters of this set.
export const TURN_DIR_NAME = /^al-[A-Za-z0-9]{6}$/;

const MAX_BYTES = 64;
const IDENTITY = /^\d{1,20}:\d{1,20}$/;

const registryDir = () => join(stateRoot(), "turn-tmpdirs");

/**
 * Registers the turn directory `name`, which has the device and inode of `stat` (read with
 * `bigint`). A failed write warns and never throws: the process still leaves out its own names.
 */
export async function registerTurnTmpdir(name, stat) {
  try {
    await mkdir(registryDir(), { recursive: true, mode: 0o700 });
    await writeFile(join(registryDir(), name), fileIdentity(stat));
  } catch (err) {
    logWarn(
      `turn temporary directory not registered, a concurrent report can list it: ${name}: ${errorLine(err)}`,
    );
  }
}

/** Removes the registration of `name`. A failure warns and never throws: a stale file only adds the `registered/` prefix to a listed entry with its identity. */
export async function unregisterTurnTmpdir(name) {
  try {
    await rm(join(registryDir(), name), { force: true });
  } catch (err) {
    logWarn(`turn temporary directory registration not removed: ${name}: ${errorLine(err)}`);
  }
}

/**
 * True when `name`, an entry of the inherited temporary directory `parent`, is the directory that
 * an agent-loop process registered: the name has the shape of a turn directory, a registration of
 * it exists, and the entry now has the recorded device and inode. Any unreadable or malformed
 * registration reads as not registered. `isStopped` is checked before each filesystem call, so a
 * step that passes its deadline starts no further call.
 * @param {string} parent
 * @param {string} name
 * @param {{ isStopped?: () => boolean }} [options]
 */
export async function isRegisteredTurnTmpdir(parent, name, { isStopped = () => false } = {}) {
  if (!TURN_DIR_NAME.test(name)) return false;
  try {
    if (isStopped()) return false;
    const file = join(registryDir(), name);
    const info = await lstat(file);
    if (isStopped()) return false;
    if (!info.isFile() || info.size > MAX_BYTES) return false;
    const recorded = (await readFile(file, "utf8")).trim();
    if (isStopped()) return false;
    if (!IDENTITY.test(recorded)) return false;
    const entry = await lstat(join(parent, name), { bigint: true });
    return entry.isDirectory() && recorded === fileIdentity(entry);
  } catch {
    return false;
  }
}
