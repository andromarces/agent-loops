# 0309. Leave out a Windows descendant of a reused child pid

## Status

partially-superseded

Partially supersedes [ADR 0213: Filter Windows descendants of a dead turn by process creation time](0213-filter-windows-descendants-by-creation-time.md). Supersedes: the exclusion clause of decision 2, "A candidate row is excluded as a descendant only when its creation second is strictly less than the child start second". In force: the whole-second filter of decision 2 for a row created before the child, and decisions 1 and 3 to 6.

Superseded by [ADR 0411](0411-print-the-recorded-pid-row-in-each-warning-that-keeps-a-dead-turn-directory.md), which replaces the last sentence of decision 5 and the last consequence. In force: decisions 1 to 4 and 6, the rest of decision 5, the other consequences, and both alternatives.

Superseded by [ADR 0433: Order the later process and its direct child in microseconds](0433-order-the-later-process-and-its-direct-child-in-microseconds.md), which replaces the whole-second comparison between the later process and its direct child in decision 2, the clause of that decision that a child created in the same second stays counted, the words on a same-second child in consequence 2, and the reason in alternative 2 that whole seconds cannot order two processes. In force: in decision 2, a child created before the later process and a child with no readable time stay counted; the rest of consequence 2; and the rest of alternative 2.

## Date

2026-12-23

## Context

`removeAbandonedTurnTmpdir` and `recheckKeptTurnTmpdir` keep a Windows turn directory while a live process descends from the recorded child pid. Windows reuses pids. When the row that now has the child pid belongs to a later process, each process that the later one started counts as a descendant of the dead turn, and the directory stays. Issue #2499 records the probe: with an injected table, the recorded child was gone, the row of its pid was created 60 s after the child, and one process below it was created 61 s after. ADR 0213 decision 2 excludes only a row created before the child, so it cannot exclude these.

ADR 0020 records a `win32-creation:<epoch seconds>` start-time stamp from a source that is fixed at process creation. The dispatch records that stamp for the turn child.

## Decision

1. **Later process.** The row of the recorded child pid is a later process only when the recorded child has a valid `win32-creation` stamp and that row's readable creation second is strictly after the child start second. No row, no valid stamp, or no readable creation second proves nothing.
2. **Direct child.** When the row is a later process, a direct child of the recorded pid is left out only when ~~its own readable creation second is strictly after the creation second of the later process~~ (replaced by [ADR 0433](0433-order-the-later-process-and-its-direct-child-in-microseconds.md): its sub-second creation time is strictly after the one of the later process). A child created before it, ~~a child created in the same second,~~ and a child with no readable creation second stay counted.
3. **Below a left-out row.** A left-out row is never reached, so nothing below it counts unless another counted row reaches it.
4. **Existing filters.** The exclusion of a row created before the child start second stays unchanged, and the POSIX path stays unchanged.
5. **Warning.** The kept-directory warning for a found process names its pid, its parent pid, and its creation second, or states that the creation time is unreadable. `recheckKeptTurnTmpdir` gives the same warning. The warning is diagnostic evidence only: it does not show whether the pid was reused, because the same orphan gives the same values either way. ADR 0411 supersedes the last sentence.
6. **Test copy.** The `liveBelow` copy of `tests/role/index.dead-turn-tmpdir.test.mjs` applies the same rule, with no wait bound raised and no assertion weakened.

## Consequences

- A reused child pid whose later process started a child after it no longer keeps the turn directory.
- An orphan of the dead child, ~~a same-second child,~~ (replaced by [ADR 0433](0433-order-the-later-process-and-its-direct-child-in-microseconds.md)) and a row with no readable creation time keep it: the change can leak a directory, never delete one that a live process uses.
- The warning carries the parent pid and the creation time as diagnostic evidence only. It cannot show whether the pid was reused: the same orphan gives the same pid, parent pid, and creation time when the recorded pid is free and when it is reused. ADR 0411 supersedes this consequence.

## Alternatives

1. **Trust every child of the later process as reused**: not taken. A child created before the later process can be an orphan of the dead child, and a child with no readable time may be one too.
2. **Leave out a child created in the same second**: not taken. ~~Whole seconds cannot order two processes of one second~~ (this reason is replaced by [ADR 0433](0433-order-the-later-process-and-its-direct-child-in-microseconds.md)), so the row stays.

## Authors

Andro Marces

## Links

- [Issue #2499](https://github.com/andromarces/agent-loops/issues/2499)
- [Issue #2437](https://github.com/andromarces/agent-loops/issues/2437)
- [Issue #1544](https://github.com/andromarces/agent-loops/issues/1544)
- [Pull request #2500](https://github.com/andromarces/agent-loops/pull/2500)
- Partially supersedes [ADR 0213](0213-filter-windows-descendants-by-creation-time.md)
- Depends on [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- Implementation: `liveBelow`, `laterProcessSecond`, and `foundProcessText` in `src/lib/turn-tmpdir.mjs`; tests in `tests/lib/turn-tmpdir.test.mjs` and `tests/role/index.dead-turn-tmpdir.test.mjs`
- Partially superseded by [ADR 0411: Print the recorded-pid row after each warning that keeps a dead turn directory](0411-print-the-recorded-pid-row-in-each-warning-that-keeps-a-dead-turn-directory.md)
- Partially superseded by [ADR 0433: Order the later process and its direct child in microseconds](0433-order-the-later-process-and-its-direct-child-in-microseconds.md)
- [ADR Index](README.md)
