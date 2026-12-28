# 0411. Print the recorded-pid row in each warning that keeps a dead turn directory

## Status

accepted

Partially supersedes [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md). Supersedes: the last sentence of decision 5 and the last consequence, both about pid reuse. In force: decisions 1 to 4 and 6, the rest of decision 5, the other consequences, and both alternatives.

## Date

2026-12-28

## Context

A warning that keeps the turn directory of a dead turn names the pid that the check used. It does not show the process table row of the recorded child pid. A reader cannot tell whether the operating system reused that pid. Issue #2437 needs that fact on the next test failure.

## Decision

1. **Scope.** Each warning that keeps a dead turn directory ends with the recorded child row, or the reason that no row was read. This covers `removeAbandonedTurnTmpdir`, its refused or failed removal, and a failed `recheckKeptTurnTmpdir`.
2. **Row.** The row gives the pid, the parent pid, the creation second, the image name, and the recorded child start second. An unreadable field is stated as such. The row holds no command line and no executable path.
3. **Same snapshot.** The row comes from the table that the check already read. The check adds no table read, no wait, and no longer bound.
4. **Reasons.** No row is read for one of four reasons: no recorded pid, a check that reads no table, an unreadable table, or a failed re-check. A read table with no row for the pid is a result, and the warning states it.
5. **Full line.** These warnings print in full, so the 300-character log bound cuts no field.
6. **No behavior change.** The keep decision, the exit code, the envelope, and the run warnings stay the same. A normal turn records no dead child, so its removal warnings stay unchanged.

## Consequences

- A creation second after the recorded child start shows that a later process holds the pid. The image name and parent pid show which process it is.
- A missing row shows only that the pid was absent at the table read.
- A POSIX check reads no process table. The Windows warning for a live recorded child reads none. Those warnings cannot show pid reuse.
- A warning line can pass 300 characters.

## Alternatives

1. **Read a table on the paths that hold none**: not taken. It adds a process read and a wait to the keep decision.
2. **Print the row on a second line**: not taken. A reader must then pair two lines.

## Authors

Andro Marces

## Links

- [Issue #2437](https://github.com/andromarces/agent-loops/issues/2437)
- [Issue #1544](https://github.com/andromarces/agent-loops/issues/1544)
- [Pull request #2774](https://github.com/andromarces/agent-loops/pull/2774)
- Partially supersedes [ADR 0309](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md)
- Depends on [ADR 0058: Remove the turn directory of a dispatch that died mid-turn](0058-remove-the-turn-directory-of-a-dispatch-that-died-mid-turn.md)
- Implementation: `recordedChildText` and `removeAbandonedTurnTmpdir` in `src/lib/turn-tmpdir.mjs`
- Tests: `tests/lib/turn-tmpdir.test.mjs`, `tests/lib/turn-tmpdir.helper-bound.test.mjs`, and `tests/role/index.dead-turn-tmpdir.test.mjs`
- [ADR Index](README.md)
