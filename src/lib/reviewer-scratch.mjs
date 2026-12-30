import { randomBytes } from "node:crypto";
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
 * Creates the scratch folder of one reviewer turn at `<work tree root>/.agent-loop/rev/<id>` and
 * returns its path, or null after a warning when the setup fails. A run never fails for it. A
 * failed setup recursively deletes only a folder that the call created, under the checks of
 * ADR 0428. A folder that existed before the call fails the setup and stays untouched. That cleanup
 * has no time bound.
 *
 * The folder holds a `.gitignore` with `*`, which ignores the folder and that file, so it needs no
 * rule in the target repository and holds in a linked work tree, where `.git` is a file. Git lists
 * no directory whose files are all ignored, so the mutation check sees none of it.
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
    if (created !== null) await removeScratch(created, () => isCreatedScratch(created, identity));
    return null;
  }
}

// True only while `dir` is a directory with the device and inode of the first read after `mkdir`.
// Inode 0 identifies nothing, as in `turn-tmpdir-remove.mjs`. A folder that is gone gives false
// with no warning. `identity` is null after a failed first read.
async function isCreatedScratch(dir, identity) {
  // `undefined` marks a failed read. `null` marks a folder that is gone.
  const entry = await lstatOrNull(dir, { bigint: true }).catch(() => undefined);
  if (entry === null) return false;
  const known = identity !== null && identity.ino !== 0n;
  if (known && entry?.isDirectory() && fileIdentity(entry) === fileIdentity(identity)) return true;
  logWarn(
    `reviewer scratch folder not removed, it cannot be confirmed as the folder created: ${dir}`,
  );
  return false;
}

/**
 * Removes a scratch folder and then each empty parent up to the work tree. It first refuses, with a
 * warning and no deletion, when `.agent-loop` or `.agent-loop/rev` is not a real directory, because
 * a path through a link deletes content outside the folder. A missing parent means nothing is
 * left to remove. A link at the folder itself is unlinked as an entry. `fs.rm` removes a symbolic
 * link or a junction inside the folder as an entry and never follows it. A failure warns and never
 * throws, so a refused delete does not fail or halt the run. A turn removes its folder after the
 * post-turn snapshot, so the removal cannot hide a mutation.
 * known-limit: a swap of a parent between the check and `fs.rm` is not prevented, because Node has
 * no directory-handle delete. The check runs immediately before `fs.rm` to keep that window short.
 */
export async function removeReviewerScratch(dir) {
  await removeScratch(dir, () => true);
}

// The removal of `removeReviewerScratch`, which deletes `dir` only when `mayDelete`, asked after
// the parent checks, gives true. It then tries to remove each empty parent, unless a delete failed.
async function removeScratch(dir, mayDelete) {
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
  if (await mayDelete()) {
    try {
      await rm(dir, { recursive: true, force: true });
      logDebug(`reviewer scratch folder removed: ${dir}`);
    } catch (err) {
      const message = `reviewer scratch folder not removed, delete it by hand: ${dir}: ${errorLine(err)}`;
      logWarn(message);
      recordRunWarning(message);
      return;
    }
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
