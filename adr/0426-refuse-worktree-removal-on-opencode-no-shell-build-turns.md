# 0426. Refuse worktree removal on OpenCode no-shell build turns

## Status

accepted

## Date

2026-12-30

## Context

[ADR 0420](0420-deny-worktree-creation-on-opencode-no-shell-turns.md) denies worktree creation on the OpenCode no-shell entries and leaves removal open. The `worktree_remove` tool can delete a whole worktree, and `force` discards uncommitted work. No worker task needs it, because the runtime removes the run work tree ([#2816](https://github.com/andromarces/agent-loops/issues/2816)).

The facts below come from a code reading of OpenCode v0.0.0-dev-1625 and from the permission records of live turns.

- `worktree_remove` asserts the action `edit` before it removes the worktree.
- The resource is the directory path. It is relative for a directory inside the project and absolute outside it.
- A file edit asserts the same action with a path of the same form.
- The tool catalog hides a tool only for a deny of its action. The action here is `edit`.

## Decision

1. **A worker `build` turn under `--worker-no-shell` loads a private plugin.** Its `execute.before` tool hook refuses the `opencode_worktree_remove` call. This applies with and without `--worker-no-browser`.
2. **The turn does not start without the plugin.** The adapter fails the turn when it has no private temporary directory or cannot write the plugin file.
3. **The plugin directory has the name prefix of the context limit plugin.** A nested run therefore drops an inherited entry, as [ADR 0414](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md) sets for that prefix.
4. **A read-only turn loads no such plugin.** Its `plan` agent denies `edit`, which by a code reading removes the tool.
5. **`worktree_list` and the entries that keep the shell stay unchanged.**

## Live probe

The probe ran on 2026-12-30 on macOS 27.4 arm64 with OpenCode v0.0.0-dev-1625 and `opencode/deepseek-v4.1-flash-free`. It used an isolated OpenCode home and a disposable repository, both outside every Git work tree. Each removal call passed `force` for a worktree that held an uncommitted file. The calls ran through the code tool, and each turn also edited a file.

| Turn                                      | Runtime config                              | Removal result                                                     | File edit |
| ----------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------ | --------- |
| Control, adapter without the plugin       | `NO_SHELL_CONFIG`                           | Removed a worktree that OpenCode created                           | Done      |
| Control, adapter without the plugin       | `NO_SHELL_NO_BROWSER_CONFIG`                | Removed a `git worktree add` worktree and one inside the project   | Done      |
| Deny of the tool name, hand-written       | `NO_SHELL_CONFIG` and a name deny           | Removed a worktree that OpenCode created                           | Done      |
| Final adapter                             | `NO_SHELL_CONFIG` and the plugin            | Refused for an OpenCode worktree and a `git worktree add` worktree | Done      |
| Final adapter                             | `NO_SHELL_NO_BROWSER_CONFIG` and the plugin | Refused for an OpenCode worktree and a `git worktree add` worktree | Done      |
| Final adapter, project removes the plugin | `NO_SHELL_CONFIG` and the plugin            | Refused for a `git worktree add` worktree                          | Done      |

A refused worktree stayed on disk and in `git worktree list`. A `git worktree add` worktree made after the project registration needed a worktree refresh before OpenCode accepted it.

In the last turn, the project `opencode.json` removed the plugin by its id. It also removed a probe logger of the global config. The logger recorded nothing, so OpenCode read the file.

## Consequences

- The hook refuses the call before the permission check. By a code reading, no permission rule restores it.
- A managed configuration layer that follows the inline config was not probed, and it can remove the plugin.
- A runtime that does not load the plugin can run the turn without the refusal. Only the version above ran, on macOS.
- A no-shell `build` turn without a private temporary directory now fails. [ADR 0068](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md) still warns and continues for other turns.
- File edit tools keep their access. A turn can still change or delete single files of a worktree that it can reach. No probe ran that case.
- A turn with the browser policy only, or with no worker policy, can still remove a worktree.

## Alternatives

1. **Deny the tool by name.** Rejected: the live turn under that deny removed a worktree.
2. **Deny `edit` for the resource of the tool.** Rejected: the resource is a plain path. A pattern that covers any worktree also matches file edits.
3. **Deny `edit` as a whole.** Rejected: a worker must edit files.
4. **Warn and continue when the plugin cannot be written, as the context limit does.** Rejected: the turn would run without the policy.

## Links

- [Issue #2816: Decide whether OpenCode no-shell build turns may remove worktrees](https://github.com/andromarces/agent-loops/issues/2816)
- [PR #2820](https://github.com/andromarces/agent-loops/pull/2820)
- Implementation: `src/agents/opencode-context-limit.mjs`, `src/agents/opencode.mjs`, the help text in `src/help.mjs`, and `docs/reference/role.md`
- Tests: `tests/agents/opencode.args.test.mjs` and `tests/agents/opencode.context-limit.test.mjs`
- [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md)
- [ADR 0243: Deny the shell of a worker turn on an opt-in run](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0414: Limit the context of every role with the compaction setting of its CLI](0414-limit-role-context-with-the-compaction-setting-of-each-cli.md)
- [ADR 0420: Deny worktree creation on OpenCode no-shell turns](0420-deny-worktree-creation-on-opencode-no-shell-turns.md)

## Authors

Andro Marces
