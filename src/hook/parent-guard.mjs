// PreToolUse hook. Claude Code registers it in ~/.claude/settings.json for
// Edit|Write|MultiEdit|NotebookEdit. Codex registers it in ~/.codex/hooks.json for
// apply_patch. Muse Code registers it in <XDG_CONFIG_HOME>/muse/settings.json for
// write_file|edit_file, and passes the runs root as the first argument because its
// hook environment omits AGENT_LOOP_RUNS_ROOT. It reads the hook JSON from stdin.
// It prints a deny decision on stdout only while the hook session is the parent of a
// non-terminal run.
//
// Every other outcome exits 0 with no output. Unparseable input, a malformed
// session id, or an unexpected lookup error all leave the normal permission flow
// intact. The hook never leaks an error to the session.
import { runParentGuard } from "./decision.mjs";

const runsRoot = process.argv[2];
if (runsRoot) {
  process.env.AGENT_LOOP_RUNS_ROOT = runsRoot;
}

await runParentGuard((reason) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
}));
