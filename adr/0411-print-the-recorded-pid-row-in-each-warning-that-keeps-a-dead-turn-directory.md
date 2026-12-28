# 0411. Print the recorded-pid row after each warning that keeps a dead turn directory

## Status

accepted

Partially supersedes [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md). Supersedes: the last sentence of decision 5 and the last consequence, both about pid reuse. In force: decisions 1 to 4 and 6, the rest of decision 5, the other consequences, and both alternatives.

## Date

2026-12-28

## Context

A warning that keeps the turn directory of a dead turn names the pid that the check used. It does not show the process table row of the recorded child pid. Issue #2437 needs that row on the next test failure, to test whether the operating system reused the pid.

## Decision

1. **Scope.** Each warning that keeps a dead turn directory is followed by the recorded child row, or why no row was read. This covers `removeAbandonedTurnTmpdir`, its refused or failed removal, and a failed `recheckKeptTurnTmpdir`.
2. **Separate line.** The earlier warning keeps its text and its 300-character bound. The row is a second warning line with the same bound.
3. **Fields.** The line gives the pid, parent pid, creation second, recorded child start second, and image name, in that order. An unreadable field is stated as such. It holds no command line and no executable path.
4. **Image name.** The name is redacted, and its control characters and line separators are removed or replaced. It comes last, so the bound can cut only the name.
5. **Same snapshot.** The row comes from the table that the check already read. The check adds no table read, no wait, and no longer bound.
6. **Reasons.** No row is read for no recorded pid, no table read, an unreadable table or record, or a failed re-check. A read table with no row for the pid is a result, and the line states it.
7. **Never fails.** One guard covers the reads of the record and the table, so the line never throws and never changes the result.
8. **No behavior change.** The keep decision, the exit code, the envelope, and the run warnings stay the same. A normal turn records no dead child, so its removal warnings stay unchanged.

## Consequences

- A creation second more than 2 seconds after the recorded child start shows a reused pid. The image name and parent pid show which process holds it.
- A difference within 2 seconds, equal seconds included, does not settle it. The stamps hold whole seconds, and the identity check tolerates 2 seconds ([ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md)). The name and parent pid are then supporting evidence only.
- A missing row shows only that the pid was absent at the table read.
- A POSIX check reads no process table. The Windows warning for a live recorded child reads none. Those warnings cannot show pid reuse.
- Each warning that keeps a dead turn directory adds one warning line.

## Alternatives

1. **Read a table on the paths that hold none**: not taken. It adds a process read and a wait to the keep decision.
2. **Append the row to the earlier warning line**: not taken. That line then needs a larger bound, and the larger bound also applies to the unrestricted text before the row.

## Authors

Andro Marces

## Links

- [Issue #2437](https://github.com/andromarces/agent-loops/issues/2437)
- [Issue #1544](https://github.com/andromarces/agent-loops/issues/1544)
- [Pull request #2774](https://github.com/andromarces/agent-loops/pull/2774)
- Depends on [ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md)
- Partially supersedes [ADR 0309](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md)
- Depends on [ADR 0058: Remove the turn directory of a dispatch that died mid-turn](0058-remove-the-turn-directory-of-a-dispatch-that-died-mid-turn.md)
- Implementation: `logRecordedChild`, `recordedChildText`, and `removeAbandonedTurnTmpdir` in `src/lib/turn-tmpdir.mjs`
- Tests: `tests/lib/turn-tmpdir.test.mjs` and `tests/lib/turn-tmpdir.helper-bound.test.mjs`
- [ADR Index](README.md)
