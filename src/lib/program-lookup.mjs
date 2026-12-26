// Keeps a same-named file in the current directory from running in place of a program that is
// started by bare name on Windows (adr/0342-leave-the-current-directory-out-of-windows-program-lookup.md).
// It has no dependency, because `.vite-hooks/install.mjs` and the Markdown lint config import it.
import { statSync } from "node:fs";
import { win32 } from "node:path";

/** With this variable set, Windows lookups leave out the current directory. */
export const NO_CWD_VARIABLE = "NoDefaultCurrentDirectoryInExePath";
/** Set beside `NO_CWD_VARIABLE` when the runtime set that variable, and inherited with it. */
export const NO_CWD_MARKER = "AGENT_LOOP_SET_NO_CWD";
// The one value that the runtime sets. Any other value of the variable is the caller's.
const RUNTIME_VALUE = "1";

/**
 * The names in `env` that spell `name` in any case. Windows environment names are case-insensitive,
 * and a copy of `process.env` is not.
 */
export const envSpellings = (env, name) =>
  Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase());

/**
 * Sets the variable and its marker in `env` on Windows. With an existing value of the variable, of
 * any content, `env` does not change. Every JavaScript entry point that starts a program calls this
 * before its first start. A module that runs inside another program never calls it.
 */
export function protectProgramLookup({ platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32" || envSpellings(env, NO_CWD_VARIABLE).length > 0) return;
  env[NO_CWD_VARIABLE] = RUNTIME_VALUE;
  env[NO_CWD_MARKER] = "1";
}

/**
 * Runs `start`, the start of a user command, with the lookup environment of the caller, and
 * returns its result. On Windows with the marker in `env`, the marker is absent from `env` while
 * `start` runs, and so is a variable whose value is exactly `1`, the runtime's. A variable of any
 * other value is the caller's and stays. Without the marker, and off Windows, `env` does not
 * change. `start` must spawn before it returns. The lookup of Node and of execa reads the
 * environment of this process, so a child environment alone does not restore the caller's lookup.
 */
export function withCallerLookup(start, { platform = process.platform, env = process.env } = {}) {
  const markers = platform === "win32" ? envSpellings(env, NO_CWD_MARKER) : [];
  if (markers.length === 0) return start();
  const runtime = envSpellings(env, NO_CWD_VARIABLE).filter((key) => env[key] === RUNTIME_VALUE);
  const held = [...runtime, ...markers].map((key) => [key, env[key]]);
  for (const [key] of held) delete env[key];
  try {
    return start();
  } finally {
    for (const [key, value] of held) env[key] = value;
  }
}

const isFile = (file) => statSync(file, { throwIfNoEntry: false })?.isFile() === true;

/**
 * The program to start for the bare name `name` from a module that runs inside another program. On
 * Windows it is the `.com` or `.exe` file of the first `PATH` directory that holds one. A name that
 * `PATH` does not hold throws an error with `code: "ENOENT"`. Elsewhere it is `name`.
 */
export function programOnPath(
  name,
  { platform = process.platform, env = process.env, exists = isFile } = {},
) {
  if (platform !== "win32") return name;
  const path = env[envSpellings(env, "PATH").sort()[0]] ?? "";
  for (const entry of path.split(";")) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (directory === "") continue;
    for (const extension of [".com", ".exe"]) {
      const file = win32.join(directory, `${name}${extension}`);
      if (exists(file)) return file;
    }
  }
  throw Object.assign(new Error(`spawn ${name} ENOENT`), { code: "ENOENT" });
}
