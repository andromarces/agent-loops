// The Antigravity guarded tools: every registered file-edit tool, plus the subagent
// start and message tools. `manage_subagents` stays allowed, so the parent can still
// list and terminate a child. The installer builds the `hooks.json` matcher from this set.
// This module has no side effect, because the hook file runs on import.
export const ANTIGRAVITY_GUARDED_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
  "invoke_subagent",
  "send_message",
]);

/** The Antigravity payload mapping and flat deny shape, shared with the hook and its tests. */
export const ANTIGRAVITY_GUARD = {
  deny: (reason) => ({ decision: "deny", reason }),
  readSessionId: (input) =>
    typeof input?.conversationId === "string" ? input.conversationId : null,
  isGuarded: (input) => ANTIGRAVITY_GUARDED_TOOLS.has(input?.toolCall?.name),
};
