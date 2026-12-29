import { realpath } from "node:fs/promises";
import * as hostPath from "node:path";
import { dirname, resolve } from "node:path";

/**
 * The real path of `path`, or its resolved form when `realpath` fails, for example because the
 * path is missing.
 */
export async function canonicalPath(path) {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * True when `child` is `parent` or lies below it, judged on the path text. `paths` is the path
 * flavor of both paths, for Windows paths that another host also judges.
 */
export function isInside(parent, child, paths = hostPath) {
  const rel = paths.relative(parent, child);
  return (
    rel === "" || (rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel))
  );
}

/** True when the two paths are equal, ignoring only case on Windows. */
export function samePath(left, right) {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** The `dev:ino` identity string of a `bigint` stat. */
export const fileIdentity = (info) => `${info.dev}:${info.ino}`;

/**
 * The first value `probe` returns other than `undefined` along `start` and its ancestors, or
 * `undefined` at the filesystem root. Each step visits one ancestor, so a caller that needs every
 * ancestor gets one. A caller that stops at the first existing path returns there.
 */
export async function firstAncestorMatch(start, probe) {
  for (let current = start; ;) {
    const found = await probe(current);
    if (found !== undefined) return found;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}
