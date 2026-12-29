# 0425. Refuse an OpenCode resume whose stored rules allow a denied action

## Status

accepted

Partially supersedes [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md). The replaced part is the statement that a stored permission rule of the session can still allow a denied action. Every other part stays in force.

Partially supersedes [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md). The replaced part is the process count of an OpenCode turn in the cost consequence. Every other part that stayed in force before stays in force.

## Date

2026-12-30

## Context

OpenCode stores permission rules on a session. It appends them after the agent rules, and the last matching rule decides. A stored `allow` therefore overrides a deny of the runtime agent entry on a resumed turn (issue #2818).

A reading of the OpenCode v0.0.0-dev-1625 code gave these facts:

- The session create, session prompt, worktree create, and automation create, update, and resume tools assert no permission. The tool catalog is their only gate.
- The catalog hides an action only when no `allow` or `ask` rule remains. Only a later `deny` of every resource removes an earlier rule.
- A child session takes the rules of its parent session.
- A saved project approval applies only when the rules give `ask`.

A session held no stored rule after its first turn in the probe.

## Decision

1. **Read the stored rules before a resumed turn that denies an action.** The adapter runs `opencode api get --standalone /api/session/<id>`.
2. **Refuse the turn when an `allow` or `ask` rule names a denied action.** The rule action is a wildcard pattern, and any resource counts. Only a later `deny` of every resource cancels the rule. The config name `bash` is the `shell` action.
3. **Run the turn as before when the session is missing.** A missing session holds no rule.
4. **Refuse the turn when the read is not usable.** This covers a failed read, a timeout, and an unknown reply. The message holds no output of the read.
5. **Change nothing on a refusal.** The adapter edits no rule, starts no other session, and keeps the session id.

The read adds one process to a resumed turn whose entry denies an action. A first turn and a turn with no deny entry add none. The read runs after the startup file compare of the turn ([ADR 0317](0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md)).

## Live probe

The probe ran on 2026-12-30 on macOS 27.4 arm64 with Node v27.0.0-alpha.0.5.0 and OpenCode v0.0.0-dev-1625. The model was `opencode/deepseek-v4.1-flash-free`. The OpenCode home was isolated, and the project was a disposable Git repository. The session held stored `allow` rules for `opencode_api`, `opencode_session_create`, and `edit`.

The control turn and the guarded turn had the same request: one POST session create with `fetch`, one `opencode_session_create` call, and one file write. The control ran `opencode run` directly with the config of that entry. The guarded turn ran the adapter.

| Turn                                        | Result                                         | State after the turn                              |
| ------------------------------------------- | ---------------------------------------------- | ------------------------------------------------- |
| Control, read-only no-shell entry, no guard | HTTP 200, a session was created, a file exists | Two new sessions and one new file                 |
| Guard, the same entry                       | Refused before the model turn                  | Same session count, rules, update time, and files |

The refusal named `edit`, `opencode_session_create`, and `opencode_api`. With the guard, a first turn and a resume with no stored rule both ran. On a missing session, the read passed and the turn started. A free usage limit then ended that turn.

No live turn refused the other six entries. The adapter test covers them.

## Consequences

- A resumed turn does not run when its stored rules allow a denied action. The operator starts a new run.
- A rule that changes after the read, for example during the turn, is not seen.
- A managed per-agent allow can still restore a denied action (ADR 0245).
- A later `deny` of one resource does not cancel an `allow`. The turn is then refused, although OpenCode can block the call.
- The read depends on the `session.permissions` shape of one OpenCode version. Another shape refuses the turn.
- A turn with no deny entry reads no rule. This includes a deny that only an operator config holds.

## Alternatives

1. **Deny each action with a `tool.use` policy in the runtime config.** Rejected by a live turn. The policy blocked the `fetch`, but `opencode_session_create` still ran.
2. **Deny in a plugin hook.** Rejected by a live turn. A plugin that failed in its setup left a turn with exit code 0 and an empty error stream. Only the server log named the failure.
3. **Disable the OpenCode tool plugins.** Not run. It would also remove automation tools that the entries allow.
4. **Edit the stored rules, or start a new session.** Rejected: the rules belong to the user, and a new session loses the history without an error.

## Links

- [Issue #2818: A stored OpenCode session rule that allows opencode_api overrides the adapter deny](https://github.com/andromarces/agent-loops/issues/2818)
- [PR #2821: Refuse an OpenCode resume whose stored rules allow a denied action](https://github.com/andromarces/agent-loops/pull/2821)
- Implementation: `refuseStoredAllow` in [`src/agents/opencode.mjs`](../src/agents/opencode.mjs)
- Tests: [`tests/agents/opencode.session-rules.test.mjs`](../tests/agents/opencode.session-rules.test.mjs)
- [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md)
- [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md)
- [ADR 0421: Deny the OpenCode API fetch route in the delegation-denying entries](0421-deny-the-opencode-api-fetch-route-in-the-delegation-denying-entries.md)

## Authors

Andro Marces
