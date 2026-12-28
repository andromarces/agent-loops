// Atomic file writes: a private temp file in the target directory is renamed over the destination.
import { randomUUID } from "node:crypto";
import { readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, link, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Monotonic suffix for state temp files, for the same reason as the lock temp
// counter: one pid writes several temps concurrently, and a cleanup must remove
// only the file its own call created.
let stateTempCounter = 0;

// On Windows, rename or read fails while another process holds the file open.
// EPERM is the observed code; EACCES and EBUSY join the retry set for the
// general Windows and network-mount failure set. `removeTemp`, `renameWithRetry`,
// and the batch store read share it.
export const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

// A missing file and a permission or path error are states of the path.
const PERSISTENT_READ_CODES = new Set(["ENOENT", "EACCES", "EISDIR", "ENOTDIR"]);

/** Runs one read, and runs it once more after a failure that can be transient (ADR 0405). */
export async function readWithOneRetry(read) {
  try {
    return await read();
  } catch (err) {
    if (PERSISTENT_READ_CODES.has(err?.code)) throw err;
    return read();
  }
}

/**
 * A transient unlink failure clears once the holder lets go, so a failed removal
 * is retried once. A persistent failure is swallowed, because this runs on the way out
 * of an already-failed operation. The leftover temp is a lesser problem than
 * replacing the error the caller must act on.
 */
export async function removeTemp(path) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rm(path, { force: true });
    } catch (err) {
      if (!RETRY_CODES.has(err.code) || attempt >= 1) {
        return;
      }
      await delay(10);
    }
  }
}

// `link` is the atomic create primitive, but FAT/exFAT and some network mounts
// have no hard links and report one of these codes. They fall back to an
// exclusive create, where the create/write window returns.
// EISDIR is the Windows mapping: libuv translates the ERROR_INVALID_FUNCTION
// from CreateHardLinkW on FAT/exFAT to EISDIR (nodejs/node#65817).
const LINK_UNSUPPORTED = new Set([
  "EPERM",
  "EACCES",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EINVAL",
  "ENOSYS",
  "EMLINK",
  "EXDEV",
  "EISDIR",
]);

/**
 * Creates `file` from `tempFile` with a hard link, which fails with `EEXIST` when `file` exists.
 * Where the filesystem has no hard links, the fallback writes `text` to `file` with `wx`.
 * @returns {Promise<boolean>} false when `file` exists, true when this call created it.
 */
export async function linkExclusive(tempFile, file, text) {
  try {
    await link(tempFile, file);
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    if (!LINK_UNSUPPORTED.has(err.code)) throw err;
    try {
      await writeFile(file, text, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (openErr) {
      if (openErr.code === "EEXIST") return false;
      throw openErr;
    }
  }
}

// Same hop limit as the common kernel symlink limit.
const MAX_LINK_HOPS = 40;

const ASYNC_FS = { realpath, readlink };
// `realpathSync.native`, not `realpathSync`: the JS `realpathSync` folds `dir-link/..` away before it
// resolves the link, while `fs.promises.realpath` and the native call apply the link first, as the OS does.
const SYNC_FS = { realpath: realpathSync.native, readlink: readlinkSync };

// The one traversal behind `resolveWriteTarget` and `resolveWriteTargetSync`. It yields each fs
// step as `{ op, path }`. The driver runs the step and sends back the result, or throws the error
// into the generator, so only the fs calls differ between the async and the sync resolver.
function* traverseWriteTarget(file) {
  // A rename over a link replaces the link instead of the file it names.
  let current = resolve(file);
  for (let hops = 0; hops <= MAX_LINK_HOPS; hops += 1) {
    let dir;
    try {
      dir = yield { op: "realpath", path: dirname(current) };
    } catch {
      dir = resolve(dirname(current));
    }
    current = join(dir, basename(current));
    let target;
    try {
      target = yield { op: "readlink", path: current };
    } catch (err) {
      if (["EINVAL", "ENOENT", "ENOTDIR"].includes(err.code)) {
        return current;
      }
      throw err;
    }
    current = isAbsolute(target) ? target : `${dir}${sep}${target}`;
  }
  // A loop fails with `ELOOP`.
  throw Object.assign(new Error(`Too many levels of symbolic links: ${file}`), { code: "ELOOP" });
}

/**
 * The path that a write to `file` lands at: the final target of a chain of file symlinks.
 * Each hop resolves the real directory of the link first, and joins a relative target to it
 * without normalizing. The next hop then resolves the directory part of the target with `realpath`.
 * A directory link that the target passes through applies before a `..` that follows it, as the OS
 * applies it. `readlink` works on a dangling link, where `realpath` fails, and a path that is no link
 * or does not exist resolves to itself. Every guard that judges where a write lands must use this
 * path, so the guard and the writer agree.
 */
export async function resolveWriteTarget(file) {
  const steps = traverseWriteTarget(file);
  let step = steps.next();
  while (!step.done) {
    try {
      step = steps.next(await ASYNC_FS[step.value.op](step.value.path));
    } catch (err) {
      step = steps.throw(err);
    }
  }
  return step.value;
}

/**
 * Writes `text` to `file` atomically: a private temp file in the same directory
 * is renamed over the destination. A concurrent reader then sees the old content
 * or the new content, never a partial write. Node rename replaces an existing
 * destination on Windows and POSIX, and a file symlink keeps its link. The write
 * then goes to the final target, with the temp beside it. A failed write or
 * rename removes the temp on a best-effort basis and rethrows the original error.
 * With `mode`, the temp is created with those permission bits and chmod-ed
 * to them before the rename, so the destination is never briefly more open.
 * With `superseded`, each rename attempt is synchronous and runs only while it returns false, in the
 * same tick as that check, so no rename is pending while other code runs. Once it returns true, the
 * call removes the temp on the same best-effort basis and resolves false.
 */
export async function writeFileAtomic(file, text, { mode, exclusive = false, superseded } = {}) {
  const destination = await resolveWriteTarget(file);
  // `mode` as a function receives the resolved destination, so a caller reads the mode of the
  // replaced file. The mode is not read from a path that a link can retarget, and the function
  // returns the mode or `undefined`.
  const targetMode = typeof mode === "function" ? await mode(destination) : mode;
  // The default temp name is `<pid>.<counter>`, and an existing file of that name is overwritten.
  // `exclusive` adds a random token and creates the temp with `wx`, so a taken name fails with `EEXIST`.
  const temp = exclusive
    ? `${destination}.${process.pid}.${randomUUID()}.tmp`
    : `${destination}.${process.pid}.${stateTempCounter++}.tmp`;
  try {
    // Without `mode`, the file gets the default mode of a new file.
    await writeFile(temp, text, {
      encoding: "utf8",
      mode: targetMode,
      flag: exclusive ? "wx" : "w",
    });
    if (targetMode !== undefined && process.platform !== "win32") {
      await chmod(temp, targetMode);
    }
    if (!(await renameWithRetry(temp, destination, superseded))) {
      await removeTemp(temp);
      return false;
    }
  } catch (err) {
    // `removeTemp` retries once on `EPERM`, `EACCES`, and `EBUSY`, and it can leave the temp in place.
    if (!(exclusive && err.code === "EEXIST" && err.syscall === "open")) {
      await removeTemp(temp);
    }
    // The cleanup leaves a taken `exclusive` name alone, because this call did not create it.
    throw err;
  }
}

// Synchronous twin of `resolveWriteTarget`, driven by the same traversal.
function resolveWriteTargetSync(file) {
  const steps = traverseWriteTarget(file);
  let step = steps.next();
  while (!step.done) {
    try {
      step = steps.next(SYNC_FS[step.value.op](step.value.path));
    } catch (err) {
      step = steps.throw(err);
    }
  }
  return step.value;
}

/**
 * Synchronous `writeFileAtomic` for a forced exit, where no event loop turn is left. It
 * resolves the target as the async write does, so a file symlink, dangling or not, keeps its link.
 * A rename that Windows refuses because a reader holds the destination fails: there is no retry
 * and no async wait. A write that stalls in the OS blocks the caller, because a sync call cannot
 * be bounded.
 */
export function writeFileAtomicSync(file, text) {
  const destination = resolveWriteTargetSync(file);
  const temp = `${destination}.${process.pid}.${stateTempCounter++}.tmp`;
  try {
    writeFileSync(temp, text, "utf8");
    renameSync(temp, destination);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file never existed or is gone.
    }
    throw err;
  }
}

// Rename is the atomic replace step, but a continuous reader can hold the
// destination past a fixed short delay, so the wait grows across attempts. The
// budget is about 400 ms, enough to outlast the observed hold while a real
// failure still surfaces quickly: the original error is rethrown once the
// schedule is spent.
// Wait before each retry, in order. Six attempts total wait 385 ms. The rename
// and the batch store read share the schedule.
export const RETRY_DELAYS_MS = [10, 25, 50, 100, 200];

/** Resolves false, with no rename, when `superseded` returns true before an attempt. */
async function renameWithRetry(from, to, superseded) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      if (!superseded) {
        await rename(from, to);
      } else if (superseded()) {
        return false;
      } else {
        renameSync(from, to);
      }
      return true;
    } catch (err) {
      if (!RETRY_CODES.has(err.code) || attempt >= RETRY_DELAYS_MS.length) {
        throw err;
      }
      await delay(RETRY_DELAYS_MS[attempt]);
    }
  }
}
