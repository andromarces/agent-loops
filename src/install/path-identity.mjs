import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Canonical identity key for an installer target path. The key is the native real path of the
 * path's nearest existing ancestor with the remaining segments appended, folded to lower case on
 * Windows. Two spellings of one existing directory or file therefore share a key. Hard links,
 * separate mounts of one volume under two names, and a link retargeted between two installs are
 * outside this identity.
 * @param {string} path
 * @returns {string}
 */
export function targetPathKey(path) {
  const normalized = resolve(path);
  const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  let current = normalized;
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      const full = tail.length === 0 ? real : join(real, ...[...tail].reverse());
      return fold(full);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return fold(normalized);
    }
    const parent = dirname(current);
    if (parent === current) return fold(normalized);
    tail.push(basename(current));
    current = parent;
  }
}

/** True when two installer target paths name the same canonical target identity. */
export function sameTargetPath(left, right) {
  return targetPathKey(left) === targetPathKey(right);
}
