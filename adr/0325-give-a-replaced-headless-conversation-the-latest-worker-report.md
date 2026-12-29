# 0325. Give a replaced headless conversation the latest worker report

## Status

partially-superseded

Partially superseded by [ADR 0383](0383-refresh-the-rules-and-init-task-after-a-cli-compaction.md) in part.
The replaced part is decision 5's continuation rule: a continuation restores only the replaced mark for the orchestrator, which has no pending full rules.
The continuation also restores `compactedInstructionsPending` with the session id.
The rest of decision 5 and every other decision stay in force.

Partially supersedes [ADR 0323: State the bound of an open-ended finding class at its first valid reject](0323-state-the-bound-of-an-open-ended-finding-class.md): the list in decision 2 of the ways a report reaches a restarted parent, and the third Consequences bullet.

Partially supersedes [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md): decision 8's two sentences about orchestrator replacement sums, as far as they contradict decision 6 of this ADR. The rest of both sentences stays in force.

Partially superseded by [ADR 0415](0415-send-each-headless-orchestrator-rule-once-per-conversation.md) in part. The replaced part is the no-checkpoint limit on a rerun in decisions 2, 4, and 7, only for a short continuation prompt. Every other part stays in force.

## Date

2026-12-26

## Context

A resume can run a headless orchestrator turn in a new conversation. That conversation receives the instructions and the pending prompt. A repair turn, the turn after a refused `finish`, and the first prompt of a continued run hold no worker result. The new conversation then does not know the latest worker report: its stated bound of a finding class (ADR 0323), its open blockers, or its deferred items.

## Decision

1. **Add the checkpoint when the pending prompt holds no worker result.** The replacement conversation gets the context checkpoint of ADR 0255 for the latest worker report, with a cause sentence of its own. It gets it only when a worker report exists and its read succeeds, and otherwise gets its prompt with no checkpoint. The code that builds the pending prompt states whether it holds a worker result. The runtime reads no prompt text for it. The result prompt of a worker turn holds one, whatever its status. Every other prompt holds none.
2. **Use the latest worker report.** A reviewer report never replaces it, and a worker model switch keeps it. A continued run takes it from the later of the latest worker result event with a report and the latest `worker-report` event of the earlier transcript, else from the worker role record. A report whose `conclusion`, `blockers`, or `deferred` is present and is neither null nor a string counts as none. With no worker report, no replacement prompt gains text, and a replaced first prompt is not rerun.
3. **Record the report in a continued run.** A continued run with `--transcript` and an earlier worker report writes one `worker-report` event with the checkpoint form of that report. It does so when the continuation checks have passed, so a run that fails later still records it. A separate transcript and a model change, which clears the role record, then keep the report.
4. **Cover the first prompt of a continued run.** With no orchestrator session id, or with a replaced mark from the earlier run, the conversation is known to be new. Its first prompt holds the checkpoint under the condition of decision 1, is otherwise the instructions alone, and is never rerun as a replacement. Another first prompt that the resume replaces is rerun with the instructions and the checkpoint, only under the same condition. A turn has at most one replacement rerun.
5. **Keep the mark only while the replacement text is not delivered.** The replacement text is a rerun, a context-limit retry, or the first prompt to a conversation known to be new, with or without a checkpoint. After a failed or canceled turn, `conversationReplaced` stays on a role that holds a session id whose conversation has not received that text. A call delivers its text when the adapter returns, also when a cancel or a changed work tree then fails the turn. A mark from the earlier run is pending until delivered. A first prompt to a session with no id is pending until delivered only when a worker report exists. A plain prompt that another conversation answered, for a conversation not known to be new before the call, is not replacement text and stays pending until a rerun is delivered. A turn that succeeds keeps no mark. A continuation restores only that mark for the orchestrator, which has no pending full rules.
6. **Count only the conversation that answered.** After a call that lands in another conversation, `sessionPromptBytes` holds the prompt of that call, and each further call in that conversation adds its prompt. This rule replaces the two sentences of ADR 0255 decision 8 about orchestrator replacement sums as far as they contradict it.
7. **Never end a run for the checkpoint.** A failed read of this checkpoint logs one warning, and the replacement gets its prompt with no checkpoint. A replaced first prompt is then not rerun. A cancel ends the run.
8. **Keep the context-limit recovery.** It keeps its report source, its text, and its own single retry, also after a replacement rerun. One turn therefore makes at most three calls.

## Consequences

- A turn in the same conversation gains no byte, and neither does a worker or reviewer turn.
- Under the condition of decision 1, a replacement conversation gains the checkpoint text. A first prompt that decision 4 reruns also costs one more orchestrator call.
- A checkpoint keeps `conclusion`, `blockers`, and `deferred`, and drops `notes`.
- A replacement whose pending prompt is the result of a worker turn with no report gets no checkpoint.
- The context-limit recovery carries the latest child report, which can be a reviewer report. It does not read a `worker-report` event.
- A process kill runs no handler, so it records no mark.
- The live replacement behavior has no new probe. The tests use agent doubles. Issue #710 holds the live check.

## Alternatives

1. **Search the pending prompt for a worker result.** Not taken. Report text is untrusted and can name any marker.
2. **Add the checkpoint to every replacement.** Not taken. A pending worker result then appears twice.
3. **Use the latest child report.** Not taken. It can be a reviewer report, which does not carry the worker's statements.

## Authors

Andro Marces

## Links

- [Issue #2562: Give a headless replacement conversation the latest worker report](https://github.com/andromarces/agent-loops/issues/2562)
- [Pull request #2570: Give a replaced headless conversation the latest worker report](https://github.com/andromarces/agent-loops/pull/2570)
- [Issue #710: Live verification checklist](https://github.com/andromarces/agent-loops/issues/710)
- [ADR 0016](0016-resume-a-failed-first-turn-with-a-fallback.md)
- [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0323](0323-state-the-bound-of-an-open-ended-finding-class.md)
- [Implementation: runtime](../src/runtime.mjs)
- [Implementation: continuation](../src/lib/continuation.mjs)
- [Implementation: CLI](../src/cli.mjs)
- [Tests](../tests/runtime.replacement-checkpoint.test.mjs)
- [ADR Index](README.md)
