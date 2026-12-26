import { realpathSync } from "node:fs";

/**
 * Reports whether the module at modulePath is the process entry point.
 *
 * Compares real paths, so a bin shim that reaches the file through a symlinked
 * package directory (pnpm, npm on POSIX) still matches. A plain path compare
 * fails there, and the CLI exits without running.
 */
export function isEntryPoint(modulePath) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(modulePath);
  } catch {
    return false;
  }
}

/**
 * The path that starts the `.mjs` entry at `modulePath` as its own Node process: the sibling
 * `.bootstrap.cjs` for a POSIX path that holds a backslash, which Node rejects in an ESM entry
 * (ADR 0254), and `modulePath` otherwise. The entry needs that sibling file.
 */
export function runnableEntry(modulePath, platform = process.platform) {
  if (platform === "win32" || !modulePath.includes("\\")) return modulePath;
  return modulePath.replace(/\.mjs$/, ".bootstrap.cjs");
}
