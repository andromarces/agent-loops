// The start of a user command: `--setup-cmd`, `--test-cmd`, `test-slot`, and `body-lock`
// (adr/0354-keep-the-hook-commands-and-name-cmd-exe-by-its-system-path.md).
import { win32 } from "node:path";
import { system32File } from "./exec-tree.mjs";
import { envSpellings, withCallerLookup } from "./program-lookup.mjs";

/** The `code` of the error of a start that has no shell to name. */
export const NO_SYSTEM_SHELL = "AGENT_LOOP_NO_SYSTEM_SHELL";

/**
 * Runs `start` with the lookup environment of the caller (see `withCallerLookup`) and returns its
 * result. On Windows with `ComSpec` unset or empty, `env` names `cmd.exe` below the system root in
 * `ComSpec` while `start` runs, so a shell or a batch file never starts a `cmd.exe` of the current
 * directory. Node and execa read that value from the environment of this process, and the child
 * inherits it. `start` must spawn before it returns.
 * @throws {Error & { code: typeof NO_SYSTEM_SHELL }} before `start` runs, when `ComSpec` is unset
 * or empty and neither `SystemRoot` nor `windir` names an absolute root
 */
export function startUserCommand(start, options = {}) {
  const { platform = process.platform, env = process.env } = options;
  const run = () => withCallerLookup(start, options);
  if (platform !== "win32") return run();
  const held = envSpellings(env, "ComSpec").map((name) => [name, env[name]]);
  if (held.some(([, value]) => value)) return run();
  const read = (name) => env[envSpellings(env, name)[0]];
  const shell = system32File(
    "cmd.exe",
    { SystemRoot: read("SystemRoot"), windir: read("windir") },
    win32,
  );
  if (shell === undefined) {
    const message =
      "ComSpec is unset or empty, and neither SystemRoot nor windir names an absolute system " +
      "root, so no cmd.exe can be named";
    throw Object.assign(new Error(message), { code: NO_SYSTEM_SHELL });
  }
  const names = held.length > 0 ? held.map(([name]) => name) : ["ComSpec"];
  for (const name of names) env[name] = shell;
  try {
    return run();
  } finally {
    if (held.length === 0) delete env.ComSpec;
    for (const [name, value] of held) env[name] = value;
  }
}
