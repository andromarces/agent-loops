# 0325. Give a replaced headless conversation the latest worker report

## Status

accepted

Partially supersedes [ADR 0323: State the bound of an open-ended finding class at its first valid reject](0323-state-the-bound-of-an-open-ended-finding-class.md): the list in decision 2 of the ways a report reaches a restarted parent, and the third Consequences bullet.

Partially supersedes [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md): decision 8's sentence about a first-call orchestrator replacement, for a first call that the runtime reruns with a checkpoint.

## Date

2026-12-26

## Context

A resume can run a headless orchestrator turn in a new conversation. That conversation receives the instructions and the pending prompt. A repair turn, the turn after a refused `finish`, and the first prompt of a continued run hold no worker result. The new conversation then does not know the latest worker report: its stated bound of a finding class (ADR 0323), its open blockers, or its deferred items.

## Decision

1. **Add the checkpoint when the pending prompt holds no worker result.** The replacement conversation gets the context checkpoint of ADR 0255 for the latest worker report, with a cause sentence of its own. The code that builds the pending prompt states whether it holds a worker result. The runtime reads no prompt text for it. The result prompt of a worker turn holds one, whatever its status. Every other prompt holds none.
2. **Use the latest worker report.** A reviewer report never replaces it, and a worker model switch keeps it. A continued run takes it from the latest worker result event of the earlier transcript, else from the worker role record. With no worker report, the replacement gets no added text and no added turn.
3. **Cover the first prompt of a continued run.** With no orchestrator session id, or with a replaced mark from the earlier run, the first prompt holds the checkpoint. A first prompt that the resume then replaces is rerun once with the instructions and the checkpoint. A prompt that already holds the checkpoint is never rerun.
4. **Keep the mark after any failed turn.** While the replacement has not received its text, a cancel or another failure keeps `conversationReplaced` on a role that holds a session id. A continuation restores only that mark for the orchestrator, which has no pending full rules.
5. **Never end a run for the checkpoint.** A read that fails logs one warning, and the replacement gets its prompt with no checkpoint. A first prompt of a continued run is then not rerun. A cancel ends the run.
6. **Keep the context-limit recovery.** It keeps its report source, its text, and its one rerun.

## Consequences

- A turn in the same conversation gains no byte, and neither does a worker or reviewer turn.
- A replacement conversation gains the checkpoint text. A replaced first prompt of a continued run also costs one more orchestrator call.
- A checkpoint keeps `conclusion`, `blockers`, and `deferred`, and drops `notes`.
- A worker turn with no report adds no checkpoint to its own result prompt.
- The live replacement behavior has no new probe. The tests use agent doubles.

## Alternatives

1. **Search the pending prompt for a worker result.** Not taken. Report text is untrusted and can name any marker.
2. **Add the checkpoint to every replacement.** Not taken. A pending worker result then appears twice.
3. **Use the latest child report.** Not taken. It can be a reviewer report, which does not carry the worker's statements.

## Authors

Andro Marces

## Links

- [Issue #2562: Give a headless replacement conversation the latest worker report](https://github.com/andromarces/agent-loops/issues/2562)
- [Pull request #2570: Give a replaced headless conversation the latest worker report](https://github.com/andromarces/agent-loops/pull/2570)
- [ADR 0016](0016-resume-a-failed-first-turn-with-a-fallback.md)
- [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0323](0323-state-the-bound-of-an-open-ended-finding-class.md)
- [Implementation: runtime](../src/runtime.mjs)
- [Implementation: continuation](../src/lib/continuation.mjs)
- [Tests](../tests/runtime.replacement-checkpoint.test.mjs)
- [ADR Index](README.md)
