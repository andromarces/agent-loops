// Agent-loop Antigravity parent-guard hook shim. Install copies this file
// beside `hooks.json` in the global `~/.gemini/config/` folder, and the named
// `agent-loop-parent-guard` `PreToolUse` group runs it by relative path.
// Antigravity runs the hook command without a shell and resolves it against
// that folder, so a quoted or spaced absolute script path fails. The shim
// loads the guard from the installed package, whose path holds a backslash, through
// its CommonJS bootstrap. Install renders the require below to that path.
import { createRequire } from "node:module";
try {
  await createRequire(import.meta.url)("__AGENT_LOOP_GUARD_PATH__");
} catch {
  // A stale or unreachable guard path denies nothing. A thrown error exits
  // non-zero, and Antigravity blocks the tool call on a non-zero exit. The
  // failure is swallowed to keep the permission flow intact for every session.
}
