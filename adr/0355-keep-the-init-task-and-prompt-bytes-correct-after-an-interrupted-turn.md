# 0355. Keep the init task and prompt bytes correct after an interrupted turn

## Status

partially-superseded

Partially superseded by [ADR 0370](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md). It replaces decision 4's rule of no write before a resumed turn, and alternative 2. That applies only to a worker turn with a transcript outside the work tree. No write runs between the byte count and the adapter call. Every other part stays in force.

Partially superseded by [ADR 0425: Refuse an OpenCode resume whose stored rules allow a denied action](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) in decisions 1, 2, and 4, as far as an adapter call alone counts a prompt. The replaced parts cover a turn that reads first and a process whose error shows that it never started.

## Superseded by

[adr/0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md) partially supersedes this ADR. It writes the transcript before each worker turn, when the transcript is outside the work tree. Every other decision stays in force.

[0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md](0425-refuse-an-opencode-resume-whose-stored-rules-allow-a-denied-action.md) partially supersedes this ADR in decisions 1, 2, and 4, as the status states.

## Supersedes

Partially supersedes [ADR 0256: Send a delta on resumed worker and reviewer turns](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md): decisions 5 and 9, as far as any cancel counts a carried task delivered. The saved-prompt order of decision 9 stays in force, and so does the rest of both decisions.

Partially supersedes [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md): decision 7, as far as the record fields do not list the prompt byte sum.

Partially supersedes [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md): decision 6, as far as it names only the role state and the transcript role record as the places that hold the sum.

Partially supersedes [ADR 0270: Send the worker body-edit rules once when the gate opens in a resumed session](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md): decision 5's statement that the crash session record holds only pre-assigned ids, as far as it leaves out `sessionPromptBytes`. The orchestrator and reviewer record can also hold `pendingFullRules` ([ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)). It holds no worker id and no body-edit mark.

## Date

2026-12-27

## Context

A rule that counts a carried init task delivered on any cancel ([ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md), decisions 5 and 9) also counts a turn refused before the adapter call. That turn sends no prompt, so its session can miss the task.

With a session record that holds no `sessionPromptBytes`, a continuation after a parent crash in a first turn gets no sum from the record, so the session prompt-byte bound of [ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md) can apply late.

In a headless run, no write runs between the count of a resumed prompt and its adapter call.

## Decision

1. **A cancel counts only a prompt that reached the adapter call.** This decision and decision 2 cover a cancel that `runChild` settles, that is, a cancel up to the end of the child turn with its failed-turn reads. A canceled turn with no saved-prompt signal records the init task for its session only when its prompt reached the adapter call. A turn refused before that call records no delivery, with or without a later cancel. This covers a startup-file refusal, an unsupported agent kind, and a failed turn-directory record write of an adapter that the runtime runs in a private directory. The preamble-only turn and the task-only turn follow the same rule.
2. **Such a cancel can record a carried task whose prompt reached the adapter call**, also when it is not known whether the CLI read the prompt. It records the task for the session of that prompt, and only when that session has a known id.
3. **The session record can hold the sum.** The record takes an optional `sessionPromptBytes`, a non-negative safe integer, from the live sum of the role, which includes the prompt of the turn. A valid record gives it to the role with the id. Any other value refuses the whole record. A record without the field stays valid. The record version stays 1.
4. **Add no write before a resumed headless turn.** The sum grows only in `invoke()`, directly before the adapter call. No write runs between that point and a resumed adapter call: `onSessionAssigned` is called only for a pre-assigned id, and the headless loop passes no `onTurnTmpdir`. A parent crash during a resumed headless turn loses the bytes of that prompt and each sum newer than the last write. The only effect of that loss is that a continuation which resumes the session can start a fresh session later than the bound asks. A new disk write before each turn is not worth that.

## Consequences

- A refused turn that is then canceled records no delivery.
- An agent-loop version that does not know `sessionPromptBytes` refuses a record that holds it, and then continues with no saved id.
- A prompt that counts as delivered and that the CLI dropped can leave its conversation without the task.

## Probe record

- 2026-12-27, resumed headless turn. Host: Windows 11 Pro 10.0.26320, Node v27.0.0-alpha.0.5.0, source `2ed5176d` with the change of this ADR, which leaves `src/cli.mjs` and `src/runtime.mjs` unchanged. A script ran `main` of `src/cli.mjs` with injected agents and two worker turns, and read the transcript file and the session records directory inside each worker adapter call. The second call resumed the worker session and its in-memory sum had grown from 15570 to 16892 bytes. With the transcript outside the work tree, no transcript file and no session record existed in either call. With the transcript inside the work tree, both calls read the same file, with the same modification time, no events, and a null worker id, and no session record existed.
- The Claude adapter calls `onSessionAssigned` only when it pre-assigns an id, which it does only for a role with no session id (code read, `runClaude`). No Claude CLI ran in this probe.

## Alternatives

1. **Record the task from the prompt byte count.** Not taken. The count also runs in the turn-directory record callback, before the adapter call.
2. **Write the transcript before each turn.** Not taken. It adds a disk write on every turn only to move a fresh session earlier.

## Authors

Andro Marces

## Links

- [Issue #2644: Keep the init task and prompt bytes correct after an interrupted turn](https://github.com/andromarces/agent-loops/issues/2644)
- [Pull request #2653: Keep the init task and prompt bytes correct after an interrupted turn](https://github.com/andromarces/agent-loops/pull/2653)
- [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- [ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md)
- [Implementation: child turn](../src/child-turn.mjs)
- [Implementation: session record](../src/lib/session-record.mjs)
- [Tests: dispatch](../tests/role/index.first-turn-task.test.mjs)
- [Tests: headless](../tests/runtime.session-replace.test.mjs)
- [Tests: session record](../tests/lib/session-record.test.mjs)
- [ADR Index](README.md)
