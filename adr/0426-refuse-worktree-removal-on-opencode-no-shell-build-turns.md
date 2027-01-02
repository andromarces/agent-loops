# 0426. Refuse worktree removal on OpenCode no-shell build turns

## Status

accepted

## Date

2026-12-30

## Supersedes

This ADR partially supersedes two ADRs. Every part that this list does not name stays in force.

- [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md): one consequence. It says that a failed directory creation warns and the turn uses the inherited directory. It no longer holds for an OpenCode worker `build` turn under `--worker-no-shell`, which now stops.
- [ADR 0414: Limit the context of every role with the compaction setting of its CLI](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md): one statement of decision 13. It says that a turn with no private temporary directory runs with no limit. It no longer holds for the same turn, which now stops.

## Context

[ADR 0420](0420-deny-worktree-creation-on-opencode-no-shell-turns.md) denies worktree creation on the OpenCode no-shell entries and leaves removal open. The `worktree_remove` tool can delete a whole worktree, and `force` discards uncommitted work. No worker task needs it, because the runtime removes the run work tree ([#2816](https://github.com/andromarces/agent-loops/issues/2816)).

The facts below come from a code reading of OpenCode v0.0.0-dev-1625, from live model turns, and from driven turns.

- `worktree_remove` asserts the action `edit` before it removes the worktree.
- The resource is the directory path. It is relative for a directory inside the project and absolute outside it.
- A file edit asserts the same action with a path of the same form.
- The tool catalog hides a tool only for a deny of its action. The action here is `edit`.

## Name resolution

A code reading of the installed build gives these rules.

1. The registry key is `opencode_worktree_remove`. OpenCode replaces dots in the namespace, and other special characters in the tool name, with `_`.
2. The qualified name is `opencode.worktree_remove`.
3. A direct call first reads the direct tool definitions. A session plugin can give a definition another name, and that name maps back to the registry key.
4. Without such a definition, a direct call resolves in the code tool inventory by the registry key or the qualified name.
5. Dispatch applies no case, trim, or prefix rule. The built-in name repair maps only `bash` and `Bash` to `shell`.
6. The `execute.before` hook receives the name of a direct call as sent.

Three name classes therefore reach the built-in removal: the registry key, the qualified name, and, for a direct tool, a session plugin name. The code tool calls it as `tools.opencode.worktree_remove`. A tool with its own registration does not run the built-in removal.

## Decision

1. **A worker `build` turn under `--worker-no-shell` loads a private plugin.** The plugin removes the `opencode_worktree_remove` registration, so no name resolves to the built-in removal. This applies with and without `--worker-no-browser`.
2. **The plugin also refuses the registry key and the qualified name in an `execute.before` hook.** The hook covers a built-in tool that registers after the plugin. By a code reading, the probed version registers it first.
3. **The turn does not start without the plugin.** The adapter fails the turn when it has no private temporary directory or cannot write the plugin file. This also holds when a caller passes its own `env`, so no plugin goes into a directory of the caller. `runAgent` reports a failed creation to the adapter.
4. **The plugin directory has the name prefix of the context limit plugin.** A nested run therefore drops an inherited entry, as [ADR 0414](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md) sets for that prefix.
5. **A read-only turn loads no such plugin.** Its `plan` agent denies `edit`, which by a code reading removes the tool.
6. **`worktree_list` and the entries that keep the shell stay unchanged.**

## Live probe

The probe ran on 2026-12-30 on macOS 27.4 arm64 with OpenCode v0.0.0-dev-1625. It used an isolated OpenCode home and disposable repositories outside every Git work tree. Each removal call passed `force` for a worktree that held an uncommitted file.

### Model turns without the final plugin

The model was `opencode/deepseek-v4.1-flash-free`. The calls ran through the code tool, and each turn also edited a file.

| Turn                          | Runtime config                    | Removal result                                                   |
| ----------------------------- | --------------------------------- | ---------------------------------------------------------------- |
| Adapter without a plugin      | `NO_SHELL_CONFIG`                 | Removed a worktree that OpenCode created                         |
| Adapter without a plugin      | `NO_SHELL_NO_BROWSER_CONFIG`      | Removed a `git worktree add` worktree and one inside the project |
| Deny of the tool name by hand | `NO_SHELL_CONFIG` and a name deny | Removed a worktree that OpenCode created                         |

### Driven turns

The free model had reached its usage limit. A scripted provider on the loopback interface therefore sent each tool call, and no model chose a call. The adapter from source ran each turn on the installed `opencode` binary. Each worktree came from `git worktree add`.

| Turn                                                  | Runtime config               | `opencode.worktree_remove` | `opencode_worktree_remove` | Code tool    | File edit |
| ----------------------------------------------------- | ---------------------------- | -------------------------- | -------------------------- | ------------ | --------- |
| Adapter without the plugin                            | `NO_SHELL_CONFIG`            | Removed                    | Removed                    | Removed      | Done      |
| Final adapter                                         | `NO_SHELL_CONFIG`            | Refused                    | Refused                    | Unknown tool | Done      |
| Final adapter                                         | `NO_SHELL_NO_BROWSER_CONFIG` | Refused                    | Refused                    | Unknown tool | Done      |
| Final adapter, project config requests plugin removal | `NO_SHELL_CONFIG`            | Refused                    | Refused                    | Unknown tool | Done      |

In the last turn, the project `opencode.json` requested the removal of the adapter plugin and of a probe logger by id. The adapter plugin still ran and refused both direct calls. The logger of the global config recorded nothing, so OpenCode read the file.

Two more turns denied `execute`, so the removal was a direct tool. A probe plugin offered it as `drop_tree`. Without the adapter plugin, `drop_tree` removed a worktree. With it, OpenCode reported that no tool had that name, and the file edit still ran.

One turn without the adapter plugin sent ten near spellings. They varied the case, spaces, separators, and prefix. None reached a tool.

### Version observation (OpenCode v0.0.0-dev-1659, 2027-01-02)

Separate worker turns without the policy on OpenCode `v0.0.0-dev-1659` (Windows 11 build `26320`) showed:

- `worktree_list` listed `git worktree add` worktrees with the `git` strategy.
- `worktree_remove` with force on a `git worktree add` worktree failed with `not a worktree of this project`, for a worktree beside the project directory and for one nested inside it. Each held an uncommitted file.
- `worktree_create` made two worktrees that a later `worktree_list` showed alongside the project directory.
- `worktree_remove` with force on an opencode-created worktree returned `removed: true`, and the directory was gone. A second opencode-created worktree holding an uncommitted file stayed after a `--worker-no-shell` build turn whose remove call failed as an unknown tool, and that turn file edit worked.

## Consequences

- In the probed version, no name reaches the built-in removal on a no-shell `build` turn that loads the plugin. By a code reading, no permission rule restores a removed registration.
- A plugin that copies the built-in tool under its own registration was not probed.
- A managed configuration layer that follows the inline config was not probed, and it can remove the plugin.
- A runtime that does not load the plugin can run the turn with the removal. In a probe of [ADR 0425](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md), a plugin with a syntax error did not load, and the turn still exited with code 0. Only the version above ran, on macOS.
- A no-shell `build` turn without a private temporary directory now fails. Other turns still warn and continue, as ADR 0068 states.
- File edit tools keep their access. A turn can still change or delete single files of a worktree that it can reach. No probe ran that case.
- A turn with the browser policy only, or with no worker policy, can still remove a worktree.

## Alternatives

1. **Deny the tool by name.** Rejected: the live turn under that deny removed a worktree.
2. **Deny `edit` for the resource of the tool.** Rejected: the resource is a plain path. A pattern that covers any worktree also matches file edits.
3. **Deny `edit` as a whole.** Rejected: a worker must edit files.
4. **Warn and continue when the plugin cannot be written, as the context limit does.** Rejected: a turn without the guard can delete uncommitted work.
5. **Refuse the call names in a hook only.** Rejected: by a code reading, a hook on fixed names misses a session plugin name.

## Links

- [Issue #2816: Decide whether OpenCode no-shell build turns may remove worktrees](https://github.com/andromarces/agent-loops/issues/2816)
- [PR #2820](https://github.com/andromarces/agent-loops/pull/2820)
- Implementation: `src/agents/index.mjs`, `src/agents/opencode-context-limit.mjs`, `src/agents/opencode.mjs`, the help text in `src/help.mjs`, `docs/reference/role.md`, and `docs/reference/architecture.md`
- Tests: `tests/agents/opencode.args.test.mjs` and `tests/agents/opencode.context-limit.test.mjs`
- [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md)
- [ADR 0243: Deny the shell of a worker turn on an opt-in run](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0414: Limit the context of every role with the compaction setting of its CLI](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md)
- [ADR 0420: Deny worktree creation on OpenCode no-shell turns](0420-deny-worktree-creation-on-opencode-no-shell-turns.md)

## Authors

Andro Marces
