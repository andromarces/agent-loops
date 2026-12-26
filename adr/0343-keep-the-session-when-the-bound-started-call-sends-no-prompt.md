# 0343. Keep the session when the bound-started call sends no prompt

## Status

accepted

Partially supersedes [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md): decision 6's fresh session and sum reset, decision 8's zero for a call with no session id, and decision 8's rule that every session set goes through the helper or `clearRoleSession`. Each is replaced only as far as it covers the case of decision 2 of this ADR.

Partially supersedes [ADR 0270: Send the worker body-edit rules once when the gate opens in a resumed session](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md): decision 4's removal of the mark at a session prompt-byte-bound checkpoint, only for the case of decision 2 of this ADR.

## Date

2026-12-26

## Context

`sessionPromptBytes` decides when a role gets a fresh session. The session prompt-byte bound clears the role session before the fresh call. That call can end before its adapter runs: a cancel or failure of the checkpoint read, a startup-file refusal, an unsupported agent kind, or a failed turn-directory record write. No prompt is then sent, and the earlier session stays usable.

## Decision

1. **Count what reaches the adapter.** The sum holds the bytes of the prompts that reached the adapter in the present session. A call that ends before the adapter runs adds nothing. A call whose turn-directory record write fails adds nothing and counts as one that did not reach the adapter, also when the Codex adapter makes that write inside its own run.
2. **Restore the earlier session.** When the byte bound cleared the session and the first call after it did not reach the adapter, the role gets its earlier session fields back, the sum and the body-edit mark included. An absent field stays absent. The next allowed turn applies the bound again.
3. **Restore after the byte bound only.** A context-limit rerun and a missing-session rerun follow a session that is not usable, so the session stays cleared when the rerun sends nothing.

## Consequences

- A refused or failed launch never discards a usable session.
- `role dispatch` writes the sum of a resumed turn with the turn-directory record, before the CLI starts. A turn whose private directory is not created has no such write, so a dispatcher crash in it loses the bytes of that prompt.

## Alternatives

1. **Keep the session cleared.** Not taken. It drops a session that received nothing new.
2. **Clear the session after the adapter starts.** Not taken. The adapter and the fresh prompt both need the cleared id before the call.

## Authors

Andro Marces

## Links

- [Issue #2619: Correct the remaining session prompt byte counts](https://github.com/andromarces/agent-loops/issues/2619)
- [Pull request #2625: Count session prompt bytes only for prompts that reach the adapter](https://github.com/andromarces/agent-loops/pull/2625)
- [ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- [ADR 0317](0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md)
- [Implementation: child turn](../src/child-turn.mjs)
- [Implementation: dispatch](../src/role/dispatch.mjs)
- [Tests](../tests/child-turn.context-limit.test.mjs)
- [ADR Index](README.md)
