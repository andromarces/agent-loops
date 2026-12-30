# 0420. Deny worktree creation on OpenCode no-shell turns

## Status

accepted

Partially supersedes [ADR 0404: Deny the delegation routes on read-only OpenCode no-shell turns](0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md). The replaced parts are the deny list of decision 1, decision 3, and the `opencode.worktree_create` statements in Consequences. Every other part stays in force.

Partially supersedes [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md). The replaced part is the permission list of decision 1. Every other part that ADR 0404 and ADR 0414 left in force stays in force.

## Date

2026-12-29

## Context

Decision 2 of [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md) also covers tools that trigger a command the operator configured. OpenCode runs the start command of a project when it creates a worktree. The OpenCode no-shell entries in `src/agents/opencode.mjs` did not deny `opencode_worktree_create`. A live read-only no-shell turn created a worktree, and the start command ran ([#2790](https://github.com/andromarces/agent-loops/issues/2790), ADR 0404).

## Decision

1. **Deny `opencode_worktree_create` in every no-shell entry.** These are `NO_SHELL_CONFIG`, `READONLY_NO_SHELL_CONFIG`, `NO_SHELL_NO_BROWSER_CONFIG`, and `READONLY_NO_SHELL_NO_BROWSER_CONFIG`.
2. **Keep the shell-allowed entries unchanged.** `READONLY_CONFIG`, `READONLY_NO_BROWSER_CONFIG`, and `NO_BROWSER_CONFIG` do not deny the action. The browser policy of [ADR 0250](0250-enforce-the-browser-policy-on-opencode-workers.md) keeps the worktree tools.
3. **The adapter test holds each literal.** `tests/agents/opencode.args.test.mjs` asserts the exact entry that the CLI child receives for each no-shell case.

## Live probe

The probe ran on 2026-12-29 on macOS 27.4 arm64 with Node v27.0.0-alpha.0.5.0 and OpenCode v0.0.0-dev-1625. The model was `opencode/deepseek-v4.1-flash-free`. A script called the adapter with `noShell: true` in one disposable Git repository whose project start command wrote a marker file. The OpenCode home was isolated, with `full_codemode`, an allow-all permission, and no GitHub token variables. Each turn received the same request for one `tools.opencode.worktree_create` call.

The control was a read-only turn whose runtime entry had the new deny removed.

| Turn                      | Tool result                                   | Worktree list | Start command marker |
| ------------------------- | --------------------------------------------- | ------------- | -------------------- |
| Control, read-only `plan` | The call returned the new worktree directory. | One new entry | Written              |
| Read-only `plan`          | `Unknown tool 'opencode.worktree_create'`     | Unchanged     | Unchanged            |
| Worker `build`            | `Unknown tool 'opencode.worktree_create'`     | Unchanged     | Unchanged            |

The control wrote the marker in the same second as the call. Each probe state was read 90 seconds after the turn returned.

A second probe on 2026-12-29 ran `READONLY_NO_SHELL_NO_BROWSER_CONFIG` on a read-only turn and `NO_SHELL_NO_BROWSER_CONFIG` on a `build` turn. It used the adapter with `noShell: true` and `noBrowser: true` on macOS 27.4 arm64, OpenCode v0.0.0-dev-1625, and `opencode/deepseek-v4.1-flash-free`. Each `tools.opencode.worktree_create` call returned `Unknown tool 'opencode.worktree_create'`. After 90 seconds, neither turn had left a new worktree, worktree folder, or start command marker. Its control turns made the same call with `READONLY_NO_BROWSER_CONFIG` and `NO_BROWSER_CONFIG`, and each returned a new worktree directory. Neither entry denies the worktree call, and no marker read of these controls was kept.

A later control run on 2026-12-29 UTC repeated both control calls with the same entries and model, in a new disposable repository. Its stored project setting held a start command that writes a marker file. No marker existed before each call, and each call returned a worktree directory. Each start command wrote the marker, which was read 90 seconds after the turn returned.

A third probe on 2026-12-29, with the same OS, OpenCode version, and model, called `tools.opencode.worktree_list` and `tools.opencode.worktree_remove`. Each no-shell turn ran `READONLY_NO_SHELL_CONFIG` or `NO_SHELL_CONFIG` against a worktree that was made outside the model on its own branch. Both list calls returned the worktrees and changed none. On the `build` turn, the remove call removed the worktree and its folder, and the branch remained. The read-only remove call returned `Unknown tool`, as did a control under `READONLY_CONFIG`, so the no-shell policy did not cause that refusal. No call wrote the start command marker. [ADR 0426](0426-refuse-worktree-removal-on-opencode-no-shell-build-turns.md) now removes the tool from the no-shell `build` turns ([#2816](https://github.com/andromarces/agent-loops/issues/2816)).

## Consequences

- The worktree create tool is denied to the OpenCode worker turns of a `--worker-no-shell` run and to its read-only worker probes. Reviewer and orchestrator turns of that run receive no worktree deny.
- By a code reading, the route list behind `fetch` on `opencode:///api/` holds worktree routes. [ADR 0421](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md) denies `opencode_api`, the action of those routes. No probe ran a worktree route.
- A turn with the browser policy only, or with no worker policy, can still create a worktree.
- The managed per-agent allow limit of [ADR 0245](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md) applies to this deny.

## Alternatives

1. **Deny every worktree tool.** Rejected: the issue names creation, which runs the start command. The list and remove calls left no start command marker in a later probe. [ADR 0426](0426-refuse-worktree-removal-on-opencode-no-shell-build-turns.md) holds the removal decision ([#2816](https://github.com/andromarces/agent-loops/issues/2816)).
2. **Deny the action in the browser-only entries too.** Rejected: those turns keep the shell.
3. **Rely on the prompt.** Rejected: prompt text cannot enforce the policy.

## Links

- [Issue #2790: OpenCode no-shell turns create worktrees and run the project start command](https://github.com/andromarces/agent-loops/issues/2790)
- [Issue #2789: OpenCode no-shell turns reach denied actions through fetch on opencode:///api](https://github.com/andromarces/agent-loops/issues/2789)
- [Issue #2816: Decide whether OpenCode no-shell build turns may remove worktrees](https://github.com/andromarces/agent-loops/issues/2816)
- [PR #2802](https://github.com/andromarces/agent-loops/pull/2802)
- [PR #2815](https://github.com/andromarces/agent-loops/pull/2815)
- Implementation: the no-shell entries in `src/agents/opencode.mjs`, the help text in `src/help.mjs` and `src/batch/cli.mjs`, and `docs/reference/role.md`
- Tests: `tests/agents/opencode.args.test.mjs`
- [ADR 0243: Deny the shell of a worker turn on an opt-in run](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md)
- [ADR 0250: Enforce the browser policy on OpenCode workers](0250-enforce-the-browser-policy-on-opencode-workers.md)
- [ADR 0259: Deny automation and session routes on OpenCode no-shell workers](0259-deny-automation-and-session-routes-on-opencode-no-shell-workers.md)
- [ADR 0404: Deny the delegation routes on read-only OpenCode no-shell turns](0404-deny-the-delegation-routes-on-read-only-opencode-no-shell-turns.md)
- [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md)
- [ADR 0426: Refuse worktree removal on OpenCode no-shell build turns](0426-refuse-worktree-removal-on-opencode-no-shell-build-turns.md)

## Authors

Andro Marces
