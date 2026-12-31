# 0433. Order the later process and its direct child in microseconds

## Status

accepted

Partially supersedes [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md). Supersedes:

| Old text               | Replaced part                                                                                                                                    | Replaced by | In force                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- | --------------------------------------------------------------------------------------- |
| ADR 0309 decision 2    | the whole-second comparison between the later process and its direct child, and the clause that a child created in the same second stays counted | 0433        | a child created before the later process and a child with no readable time stay counted |
| ADR 0309 consequence 2 | the words on a same-second child                                                                                                                 | 0433        | the rest                                                                                |
| ADR 0309 alternative 2 | the reason that whole seconds cannot order two processes                                                                                         | 0433        | nothing else in it                                                                      |

## Date

2026-12-31

## Context

ADR 0309 keeps a direct child that is created in the same second as the later process at the recorded child pid. A `git.exe` with the recorded child pid and its `conhost.exe` can be created in one second, and the `conhost.exe` then keeps the turn directory. #1544 section 14 holds the run data. `Win32_Process.CreationDate` holds a finer time than a whole second. On one Windows 11 host, `conhost.exe` was created 3 to 5 ms after its `git.exe` in 5 of 5 starts (issue #2437).

## Decision

1. **Finer time.** The Windows read of `readProcessTableWithCreation` adds `createdMicros`, the Unix microseconds of `CreationDate`, as an integer. It adds no process and no query. A count of 100 ns ticks exceeds the safe integer range of JavaScript, and a count of microseconds does not. The time-zone handling is the one of `created`.
2. **Direct child of a later process.** A direct child of the recorded pid is left out only when its `createdMicros` is strictly after the one of the later process. An equal, absent, or unreadable value on either row keeps the child counted. No whole-second comparison backs it up: both values come from one property.
3. **Whole seconds.** `created` keeps its meaning for the child stamp compare, the proof of a later process, the exclusion of a row older than the child, and the warning text.
4. **Test copy.** The `liveBelow` copy of `tests/role/index.dead-turn-tmpdir.test.mjs` applies the same rule.

## Consequences

- A child created after the later process in the same second no longer keeps the turn directory, and neither does a process that only that child reaches.
- A child whose finer time does not order it keeps the directory: the change can leak a directory, never delete one that a live process uses.

## Alternatives

1. **Count 100 ns ticks**: not taken. The count exceeds the safe integer range.
2. **Fall back to whole seconds when a finer time is absent**: not taken. Both values come from one property, so a real row has both or neither.

## Authors

Andro Marces

## Links

- [Issue #2437](https://github.com/andromarces/agent-loops/issues/2437)
- [Issue #1544](https://github.com/andromarces/agent-loops/issues/1544)
- [Pull request #2854](https://github.com/andromarces/agent-loops/pull/2854)
- Partially supersedes [ADR 0309](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md)
- Implementation: `readProcessTableWithCreation` in `src/lib/process-ancestry.mjs` and `liveBelow` in `src/lib/turn-tmpdir.mjs`
- Tests: `tests/lib/turn-tmpdir.test.mjs`, `tests/lib/process-ancestry.test.mjs`, and `tests/role/index.dead-turn-tmpdir.test.mjs`
- [ADR Index](README.md)
