import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Canonical identity key for an installer target path. The key is the native real path of the
 * path's nearest existing ancestor with the remaining segments appended as spelled. Native
 * realpath returns the on-disk case of every existing component, so two spellings of one existing
 * directory or file share a key, while two distinct directories that differ only in case on a
 * case-sensitive file system keep separate keys. A path whose tail does not exist keeps that tail
 * as spelled. Hard links, separate mounts of one volume under two names, and a link retargeted
 * between two installs are outside this identity.
 * @param {string} path
 * @returns {string}
 */
export function targetPathKey(path) {
  const normalized = resolve(path);
  let current = normalized;
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length === 0 ? real : join(real, ...[...tail].reverse());
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return normalized;
    }
    const parent = dirname(current);
    if (parent === current) return normalized;
    tail.push(basename(current));
    current = parent;
  }
}

/** True when two installer target paths name the same canonical target identity. */
export function sameTargetPath(left, right) {
  return targetPathKey(left) === targetPathKey(right);
}
