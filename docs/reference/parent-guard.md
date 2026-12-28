# Parent guard: hard read-only for the parent session

The parent rule ("the orchestrator never edits files") is prompt-only, so a drifting parent session can still edit. Six harnesses add a hard guard for the file-edit tools: Claude Code through a `PreToolUse` entry in `~/.claude/settings.json`, Codex CLI through a `PreToolUse` entry in `~/.codex/hooks.json`, OpenCode through a `permission` `evaluate` plugin hook, GitHub Copilot CLI through a user `PreToolUse` hook file in `~/.copilot/hooks/parent-guard.json`, Antigravity CLI through a named `PreToolUse` group in `~/.gemini/config/hooks.json`, and Muse Code through a `PreToolUse` entry in `<config home>/muse/settings.json`. All share the decision logic in `src/hook/decision.mjs`, so they deny and release under the same rule.

- Matchers: Claude Code uses
  `Edit|Write|MultiEdit|NotebookEdit`. Codex CLI uses
  `apply_patch`, which its hook input reports as `tool_name: "apply_patch"`.
  Copilot CLI uses `Edit|Write`, which covers the current built-in edit and create
  tools. Muse Code uses `write_file|edit_file`, the built-in workspace file-edit
  tools of Muse Code 1.5.5. Antigravity CLI uses
  `write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|notebook_edit|invoke_subagent|send_message`,
  which `src/install/targets.mjs` builds from `ANTIGRAVITY_GUARDED_TOOLS` in
  `src/hook/antigravity-guarded-tools.mjs` and adds to the group of
  `src/install/templates/antigravity/hooks.json`.
  `Bash` stays allowed because the parent needs it to run `agent-loop role`;
  a shell-based edit bypasses all guards. Full enforcement needs a harness that
  exposes only orchestration tools.
- Prompt passing: the guard denies the file-edit tools for every path, including
  a path outside every work tree, so the parent never stages a file while any run
  of its session is active. The parent passes every dispatch prompt on stdin from
  a shell heredoc. An init with `--task-file -` needs a `--prompt-file` staged
  before the first init of the session. No run is active then, so the guard
  allows the normal file-write tool of the harness for that file.
  - A later init
    in the session passes `--task` (or a `--task-file <path>` staged earlier) and
    the prompt on stdin. A shell write remains a bypass, and no instruction relies
    on it. See
    [Starting a run](../orchestrator/starting-a-run.md#starting-a-run).
- Subagent containment: Antigravity runs a subagent's tool calls under its own
  `conversationId`, and the hook payload names no parent. While guarded, the
  registered parent is denied on `invoke_subagent` (start a child) and
  `send_message` (message a child); `manage_subagents` stays allowed, so the
  parent can still list and terminate a child. A child active before the init
  call is outside the guard, because it runs under its own id.
- The hooks read the hook input on stdin and map the harness session field:
  `session_id` for Claude Code, Codex CLI, Copilot CLI, and Muse Code, and
  `conversationId` for Antigravity CLI. Claude Code, Codex CLI, and Muse Code run
  `src/hook/parent-guard.mjs`, Copilot CLI runs
  `src/hook/copilot-parent-guard.mjs`, and Antigravity CLI runs
  `src/hook/antigravity-parent-guard.mjs`. They resolve the state file through
  the session-run entries written by the init call — one entry per run under
  `<runs root>/session-runs/<parent-session>/`, named after the work tree's
  state directory — never through the hook `cwd`, so a parent whose run targets
  a different `--cwd` stays guarded wherever it edits. Init publishes the entry
  before the active state under the session entry lock, so the guard, which reads
  without that lock, never sees an active state before its entry. When the first
  state save fails and leaves no active state, init rolls that entry back under
  the same lock, preserving a pre-existing entry and pruning only a session
  directory it emptied. The reader unions that
  directory with the legacy single-path `<runs root>/sessions/<parent-session>`
  file; init writes only the per-run entries. A later init call from the same
  session in the same work tree overwrites only its own entry, so simultaneous
  inits in different work trees each keep their entry.
  No environment variable is required at parent start-up; the harness entry
  points (#56) pass their session id as `--parent-session` on init.
- Deny only when the hook session id equals `parentSession` in any registered
  state for that session and the lifecycle is non-terminal (`active`,
  `dispatched`, `interrupted`). One active run among several denies even when
  another run is terminal; the guard releases only after every registered run is
  terminal. During `interrupted` it stays engaged, and
  `dispatch --resume-interrupted` keeps it engaged because the resumed run is
  non-terminal again.
- Everything else allows: a worker dispatched by `role` in the same cwd (a different session id), a second interactive session in the same cwd, a state without `parentSession`, and a missing or corrupt entry or state file. One corrupt entry never hides another active run, and a missing, unreadable, or corrupt record never denies on its own. The guard fails open by design: it supplements the prompt-only rule, so an unknown record never blocks a tool call.
- Without a registered run the hook reads the per-run entry directory and the legacy index, finds nothing, prints nothing, and exits 0; the normal permission flow applies. The deny reason names orchestrator mode and points at `role dispatch` / `finish` / `abort`.
- The installed Claude entry is a shell-form `command` with no `args`,
  `node "<installed guard path>"`. Claude Code runs it through a shell. The user
  settings file is Claude-only: Copilot CLI reads the shared subset of a
  _repository_ `.claude/settings.json`, not a user one, so Copilot gets its own
  user hook file.
- Every installed guard path is the package root that `install` resolves. A bunx
  install whose root is Bun 1.5.0's default `.bunx-<uid>` cache under
  `<home>/.bun/install/cache` on Linux is not refused
  ([#2478](https://github.com/andromarces/agent-loops/issues/2478));
  `BUN_INSTALL_CACHE_DIR` changes the location, and Bun 1.5.0 was not observed on
  macOS. One pnpm layout resolves the package into a version-named virtual store
  entry, and a pnpm upgrade replaces that entry, so `install` writes a
  version-independent path
  instead, and checks that the path resolves to the installed package before
  using it. pnpm 12 puts the store entry in an install directory and keeps a
  hash-named symlink beside that directory, which the `agent-loop` bin shim calls,
  so `install` writes it. pnpm 10 puts its store directory beside the global
  `node_modules` and links the package under that `node_modules`, which
  `pnpm root -g` reports, so `install` writes that link.
  - An upgrade repoints both.
    An npm global install, a clone, and a linked package carry no version in their
    root and render unchanged, and so does any layout with no link that resolves to
    the package. An install written by a version that recorded a replaced path still
    names the deleted directory until `agent-loop install` runs again.
- On OpenCode, `~/.config/opencode/plugins/parent-guard.ts` registers a `permission` `evaluate` hook. It reads `PermissionEvaluation.sessionID`, resolves the state through the same session-run entries, and sets `effect: "deny"` with the same reason under the same rule. A live probe against OpenCode v0.0.0-dev-19933 showed the `edit`, `write`, and `apply_patch` tools all raise the `edit` action, so the guard's action set (one set entry, `edit`) covers every built-in file-edit tool; a tool served by an MCP server raises its own action name and passes the guard. `shell` raises a different action and stays allowed, as `Bash` does on Claude Code. The guard exists only while the plugin is loaded, so a session that disables it stays unguarded.
- The plugin runs inside the OpenCode server process, so it resolves `AGENT_LOOP_RUNS_ROOT` from that process's environment; the Claude Code hook inherits the parent shell's environment instead. The override is test-only, but using it outside tests would point the plugin and the `agent-loop` CLI at different roots and disable the guard silently.
- On Muse Code, the `PreToolUse` entry in `<config home>/muse/settings.json`
  runs `src/hook/parent-guard.mjs` with the runs root resolved at install time
  as its first argument. Muse clears the hook environment to a small allowlist
  (`COMSPEC`, `HOME`, `MUSE_SESSION_ID`, `MUSE_THREAD_ID`, `NO_PROXY`,
  `PATH`, `PATHEXT`, `PROMPT`, `SHELL`, `SYSTEMROOT`, `TEMP`, `TERM`,
  `TMP`, `TMPDIR`, `TRACEPARENT`, and `WINDIR`), and `AGENT_LOOP_RUNS_ROOT`
  is not among them. The guard sets `AGENT_LOOP_RUNS_ROOT` from that argument
  before it reads session entries. Changing `AGENT_LOOP_RUNS_ROOT` after install
  therefore requires `agent-loop install --harness muse` again to render the new
  root. On Windows the hook command carries no double quotes, because Muse runs
  it through `cmd.exe /C` wrapped in quotes and an inner double quote becomes a
  literal argument character: the command is a plain unquoted
  `node <guard> <runsRoot>` when both paths hold only safe path characters, and
  otherwise a quote-free Node loader whose base64 argument holds the guard URL
  and the runs-root assignment.
- On Antigravity CLI, `src/hook/antigravity-parent-guard.mjs` reads `conversationId` and `toolCall.name`, reuses `decideParentGuard`, and prints `{"decision":"deny","reason":...}` only for a guarded tool call from the registered parent. Antigravity blocks a tool call when a hook prints `{}`, prints an empty decision, or exits non-zero, so every allow path prints nothing and exits 0 and keeps the normal permission flow. The global `~/.gemini/config/hooks.json` group runs a shim in that folder by a flat relative path, and the shim imports the guard by `file:///` URL, because a quoted or spaced absolute script path fails in every quoting form tested. A stale or unreachable guard URL is swallowed, so a moved package or deleted file does not fail closed. The parent learns its id from the undocumented `ANTIGRAVITY_CONVERSATION_ID`, which child processes inherit.

## Pre-tool hook availability by harness

On Windows, a hook command starts `node` by name, so in some setups a `node` file in the current directory of the hook can run in place of Node ([ADR 0354](https://github.com/andromarces/agent-loops/blob/main/adr/0354-keep-the-hook-commands-and-name-cmd-exe-by-its-system-path.md)).

A session-keyed guard needs both a pre-tool hook and a way for the parent to learn its own session id at init time. The guard ships only where both exist. The survey of the harnesses it covers and its dated results are in [ADR 0105](https://github.com/andromarces/agent-loops/blob/main/adr/0105-keep-probe-evidence-in-the-linked-issue-or-adr.md#parent-guard-hook-survey).

| Harness            | Pre-tool hook                                                                                                                       | Guard                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Claude Code        | `PreToolUse`, deny supported, `session_id` in input                                                                                 | Implemented (user scope)  |
| Codex CLI          | `PreToolUse`, deny supported, `session_id` in input; entry point depends on undocumented `CODEX_THREAD_ID`                          | Implemented (best effort) |
| Antigravity CLI    | Global named `PreToolUse` group in `~/.gemini/config/hooks.json`, deny supported, `conversationId` and `toolCall.name` in input     | Implemented (user scope)  |
| GitHub Copilot CLI | PascalCase `PreToolUse`, deny supported, `session_id` and `tool_name` in input; user `~/.copilot/hooks/*.json` loads in current CLI | Implemented (user scope)  |
| OpenCode           | `permission` `evaluate` plugin hook can set `deny`; event carries `PermissionEvaluation.sessionID`                                  | Implemented (user scope)  |
| Muse Code          | `PreToolUse` hook in `<config home>/muse/settings.json`, deny supported, `session_id` and `tool_name` in input                      | Implemented (user scope)  |

Codex CLI uses its `PreToolUse` hook with the session id in hook input. Its
entry point relies on `CODEX_THREAD_ID` from the shell environment. That
variable is not documented and can break on upgrade. The entry point also
relies on the installed CLI's `harness-check codex` command to confirm the
running harness. The guard fails open when the variable is absent or unusable.

Antigravity CLI has a user-scope skill and a global `PreToolUse` group. Both
are keyed on the undocumented `ANTIGRAVITY_CONVERSATION_ID`. The guard fails
open when the variable is absent or unusable.

Copilot uses the documented session-keyed launcher and its user hook file
described above. OpenCode has both: a command reads
`CommandInvocation.sessionID`, and the permission hook reads
`PermissionEvaluation.sessionID`.

The guard path blocked `apply_patch` on Codex CLI 0.156.0-alpha.14 for this
Windows check. This is a known-good runtime, not a stable minimum version.
Codex hook denial was not enforced in CLI 0.133.0 or Desktop 0.138.0-alpha.7.
See [openai/codex#27833](https://github.com/openai/codex/issues/27833). Verify
that the installed Codex version blocks `apply_patch` before relying on this
guard. The hook is a best-effort guardrail, not a complete enforcement boundary.

The Codex guard pass is in issue #86: the skill registered the thread as the parent. `apply_patch` was denied, and `role abort` released the guard. The check ran with `sandbox_mode = "danger-full-access"`. The `role finish` release path is covered by `tests/hook/parent-guard.test.mjs`.

The `workspace-write` leg stays unverified on Windows: Codex's unelevated Windows sandbox blocks the child `git` spawn (`EPERM`) before run initialization ([openai/codex#37415](https://github.com/openai/codex/issues/37415)). The same sandbox blocks `harness-check codex`, which runs through the installed CLI. Its process ancestry read spawns `powershell.exe` and hits `spawn EPERM`. The check exits 1, so the skill stops with a check that did not run.

That stop is
safe, and it is a second blocker
beside the init `git` spawn. Run that leg on macOS or Linux, or under the
elevated Windows sandbox.

The `ps` ancestry read under the macOS Codex sandbox is not tested.
