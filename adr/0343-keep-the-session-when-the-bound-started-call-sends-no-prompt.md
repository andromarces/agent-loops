# 0343. Keep the session when the bound-started call sends no prompt

## Status

partially-superseded

Partially superseded by [ADR 0425](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) in decisions 1 and 2, as far as an adapter call alone counts a prompt. It also replaces the consequence that one write holds the sum of a resumed turn. The replaced parts cover a turn that reads first and a process whose error shows that it never started. In decision 4, it replaces the limit to prompts that the session received or is about to receive, for a turn that reads first. Every other part stays in force, including the second sentence of decision 4.

## Superseded by

[0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) partially supersedes this ADR, as the status states.

## Supersedes

Partially supersedes [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md): decision 6's fresh session and sum reset, decision 8's zero for a call with no session id, and decision 8's rule that every session set goes through the helper or `clearRoleSession`. Each is replaced only as far as it covers the case of decision 2 of this ADR.

Partially supersedes [ADR 0270: Send the worker body-edit rules once when the gate opens in a resumed session](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md): decision 1's rule that each full worker turn sets or removes the mark from the gate, and decision 4's removal of the mark at a session prompt-byte-bound checkpoint. Each is replaced only as far as it covers the case of decision 2 of this ADR.

Partially supersedes [ADR 0256: Send a delta on resumed worker and reviewer turns](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md): decision 5's rule that a failed or canceled turn keeps the pending full-rules state, only for the case of decision 2 of this ADR.

## Date

2026-12-26

## Context

`sessionPromptBytes` decides when a role gets a fresh session. The session prompt-byte bound clears the role session before the fresh call. That call can end before its adapter runs: a cancel or failure of the checkpoint read, a startup-file refusal, an unsupported agent kind, or a failed turn-directory record write. No prompt is then sent, and the earlier session stays usable.

`role dispatch` also writes the state before each CLI starts. A write of a later call in the same turn names the stored session id, which may not have received the prompt.

## Decision

1. **Count what reaches the adapter.** The sum holds the bytes of the prompts that reached the adapter in the present session. A call that ends before the adapter runs adds nothing. A call whose turn-directory record write fails adds nothing and counts as one that did not reach the adapter, also when the Codex adapter makes that write inside its own run.
2. **Restore the earlier session.** When the byte bound cleared the session and the first call after it did not reach the adapter, the role gets its earlier session fields back, the sum and the body-edit mark included. An absent field stays absent. The next allowed turn applies the bound again.
3. **Restore after the byte bound only.** A context-limit rerun and a missing-session rerun follow a session that is not usable, so the session stays cleared when the rerun sends nothing.
4. **Keep the sum of a stored session that did not receive the prompt.** A pre-spawn state write of `role dispatch` holds, for the stored session id, only the prompts that the runtime knows that session received or is about to receive. After another conversation ran the prompt, or after the CLI reported that the session is missing, the next write holds the sum from before the turn.

## Consequences

- A bound-started call that sends nothing keeps the usable session.
- `role dispatch` writes the sum of a resumed turn with the turn-directory record, before the CLI starts. A call whose private directory is not created has no such write, so a dispatcher crash in it keeps the sum of the last write.
- A dispatcher crash during the main call, before the CLI reports a replaced conversation, leaves the raised sum on the stored id.

## Alternatives

1. **Keep the session cleared.** Not taken. It drops a session that received nothing new.
2. **Clear the session after the adapter starts.** Not taken. The adapter and the fresh prompt both need the cleared id before the call.

## Authors

Andro Marces

## Links

- [Issue #2619: Correct the remaining session prompt byte counts](https://github.com/andromarces/agent-loops/issues/2619)
- [Pull request #2625: Count session prompt bytes only for prompts that reach the adapter](https://github.com/andromarces/agent-loops/pull/2625)
- [ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- [ADR 0317](0317-refuse-later-turns-after-a-startup-file-change-on-policy-runs.md)
- [Implementation: child turn](../src/child-turn.mjs)
- [Implementation: dispatch](../src/role/dispatch.mjs)
- [Tests](../tests/child-turn.context-limit.test.mjs)
- [ADR Index](README.md)
