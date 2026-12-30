import { randomBytes } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { lstat, mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileIdentity } from "./canonical-path.mjs";
import { errorLine } from "./error-message.mjs";
import { logDebug, logWarn } from "./log.mjs";
import { recordRunWarning } from "./run-warnings.mjs";
import { workTreeRoot } from "./snapshot.mjs";
import { lstatOrNull } from "./work-tree-layout.mjs";

// Short on purpose: a deep path fails some test runtimes on Windows.
const SCRATCH_PARENT = join(".agent-loop", "rev");

/**
 * Creates one reviewer scratch folder, `.agent-loop/rev/<id>` in the work tree, and returns its
 * path, or null with a warning on a failed setup. A failed setup deletes only the folder that the
 * call created, under ADR 0428, and no parent folder. A folder that existed before the call fails
 * the setup and stays untouched.
 *
 * Its `.gitignore` with `*` ignores the folder, with no rule in the target repository, also in a
 * linked work tree. Git lists no directory whose files are all ignored, so the mutation check sees
 * none of it.
 */
export async function createReviewerScratch(cwd, { signal } = {}) {
  let created = null;
  let identity = null;
  try {
    const root = await workTreeRoot(cwd, { signal });
    const dir = join(root, SCRATCH_PARENT, randomBytes(4).toString("hex"));
    // A recursive `mkdir` returns undefined when the folder exists already.
    if ((await mkdir(dir, { recursive: true })) === undefined) {
      throw new Error(`${dir} exists already`);
    }
    created = dir;
    identity = await lstat(dir, { bigint: true });
    await writeFile(join(dir, ".gitignore"), "*\n");
    logDebug(`reviewer scratch folder created: ${dir}`);
    return dir;
  } catch (err) {
    logWarn(`reviewer scratch folder setup failed: ${errorLine(err)}`);
    if (created !== null) removeFailedScratch(created, identity);
    return null;
  }
}

// `null` marks no entry, and `undefined` a read that failed for another reason. `lstat` never
// follows the entry, and Node reports a Windows junction as a symbolic link.
function readNow(path, options) {
  try {
    return lstatSync(path, options);
  } catch (err) {
    return err.code === "ENOENT" || err.code === "ENOTDIR" ? null : undefined;
  }
}

// Deletes the folder of a failed setup only under parents that are directories. The folder must be
// a directory with the device and inode of the first read after `mkdir`. Inode 0 identifies
// nothing, as in `turn-tmpdir-remove.mjs`. Every call is synchronous, so no other task of this
// process runs between a check and the delete.
// known-limit: another process can swap an entry after its check.
function removeFailedScratch(dir, identity) {
  const rev = dirname(dir);
  // Read before the parents, so a link that a parent became by this read is refused below.
  const entry = readNow(dir, { bigint: true });
  for (const component of [dirname(rev), rev]) {
    const parent = readNow(component);
    if (parent?.isDirectory()) continue;
    if (parent !== null) {
      const state = parent ? "is a link or not a directory" : "cannot be read";
      logWarn(`reviewer scratch folder not removed, ${component} ${state}: ${dir}`);
    }
    return;
  }
  if (entry === null) return;
  const known = identity !== null && identity.ino !== 0n;
  if (!(known && entry?.isDirectory() && fileIdentity(entry) === fileIdentity(identity))) {
    logWarn(
      `reviewer scratch folder not removed, it cannot be confirmed as the folder created: ${dir}`,
    );
    return;
  }
  try {
    rmSync(dir, { recursive: true, force: true });
    logDebug(`reviewer scratch folder removed: ${dir}`);
  } catch (err) {
    warnNotDeleted(dir, err);
  }
}

function warnNotDeleted(dir, err) {
  const message = `reviewer scratch folder not removed, delete it by hand: ${dir}: ${errorLine(err)}`;
  logWarn(message);
  recordRunWarning(message);
}

/**
 * Removes a scratch folder and then each empty parent up to the work tree. A parent that is a link
 * or a file warns, and nothing is deleted. `fs.rm` removes a symbolic link or a junction inside the
 * folder as an entry and never follows it. A refused delete warns and never throws, so it does not
 * fail or halt the run. The caller runs this after the post-turn snapshot, so the removal
 * cannot hide a mutation.
 * known-limit: a swap of a parent between the check and `fs.rm` is not prevented.
 */
export async function removeReviewerScratch(dir) {
  const rev = dirname(dir);
  const parent = dirname(rev);
  for (const component of [parent, rev]) {
    // `undefined` marks a read that failed for another reason, which warns below as a link does.
    // `lstatOrNull` never follows the entry, and Node reports a Windows junction as a symbolic link.
    const entry = await lstatOrNull(component).catch(() => undefined);
    if (entry?.isDirectory()) continue;
    if (entry === null) return;
    logWarn(
      `reviewer scratch folder not removed, ${component} is a link or not a directory: ${dir}`,
    );
    return;
  }
  try {
    await rm(dir, { recursive: true, force: true });
    logDebug(`reviewer scratch folder removed: ${dir}`);
  } catch (err) {
    warnNotDeleted(dir, err);
    return;
  }
  // `rmdir` fails on a folder that still holds an entry, so another turn's folder stays.
  for (const emptyParent of [rev, parent]) {
    try {
      await rmdir(emptyParent);
    } catch {
      return;
    }
  }
}
