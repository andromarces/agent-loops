# 0387. Leave out a lone later Windows console host below a dead child

## Status

accepted

Partially supersedes [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md). In force: decisions 1 and 3 to 6, and the rest of decision 2.

It supersedes decision 2's condition "When the row is a later process" for a direct child named exactly `conhost.exe`. For `conhost.exe`, it supersedes decision 2's keep clause. That clause reads: "A child created before it, a child created in the same second, and a child with no readable creation second stay counted."

## Date

2026-12-28

## Context

On Windows, `removeAbandonedTurnTmpdir` and `recheckKeptTurnTmpdir` keep a turn directory while a process below the recorded child can run. A later process that reuses the child pid can leave a console host as a direct child of the recorded pid. ADR 0309 decision 2 leaves that direct child out only when a later row exists and the child was created strictly after it.

Run 52091639687 named `conhost.exe` pid 1184, parent pid 4656, and creation second 1798365654. The recorded child pid was 4656 with start second 1798365647, so the console host was 7 s later. Runs 51936465769 and 52018317597 printed a process 4 s and 5 s after the child start, but no name. No log prints the row of the recorded pid, so a reused child pid is an inference, not a proven cause. A dead process starts no child; a later process with the reused pid fits the observed row.

## Decision

1. **Leave out a lone later console host.** On Windows, a row is left out only when five conditions hold. Its image name is exactly `conhost.exe`, and its parent pid is the recorded child pid. The recorded child has a valid `win32-creation` stamp and its own creation second is readable. That second is more than `START_TIME_TOLERANCE_S` after the child start second.
2. **Keep every other process.** The rule applies only when each process found below the recorded pid is such a console host. Any other counted process, including one below the console host, keeps the directory. The warning names that process, not the console host.
3. **Fail closed.** A console host created inside the tolerance keeps the directory. So does a console host with no readable creation time. A child with no valid stamp, another image name, another letter case, and an unreadable table keep it too.
4. **Scope.** The final selection in `liveBelow` applies the rule; the descendant walk is unchanged. The POSIX path, the ADR 0213 filter, and the ADR 0309 filter stay unchanged.
5. **Test copy.** The `liveBelow` copy in `tests/role/index.dead-turn-tmpdir.test.mjs` stays unchanged and stricter: it still waits for a lone console host.

## Consequences

- A directory whose only process below the dead child is a direct later `conhost.exe` is removed.
- A console host with any other counted process still keeps the directory, and the warning names that process.
- A console host created inside `START_TIME_TOLERANCE_S` of the child keeps the directory.
- The change can leak a directory for a conservative case, never delete one that another counted process uses.

## Hazards

A console host stays alive while a client is attached to its console. `liveBelow` cannot find a client below a chain with no live link. A console host that the recorded child started can then be the only visible sign of such a client. The narrow tolerance rule limits this hazard to a console host created more than `START_TIME_TOLERANCE_S` after the child start.

## Alternatives

1. **Ignore every lone `conhost.exe` below a dead child**: refused. A console host that the dead child started can be the only sign of a live console client.
2. **Use only the later pid row and its creation second**: refused. The row can be absent or in the same second as the console host.
3. **Change the walk instead of the final selection**: refused. Another process below a left-out console host must stay counted.

## Remaining limits

- A dead child can start a console host more than `START_TIME_TOLERANCE_S` after its own start. A live console client not below it makes this host the only sign. The rule then leaves the host out.
- A process that reuses the child pid after the read, or a client outside the table, is not covered.
- Runs 51936465769 and 52018317597 name no process, so this rule is not claimed as their cause.

## Authors

Andro Marces

## Links

- [Issue #2437](https://github.com/andromarces/agent-loops/issues/2437)
- [Issue #1544](https://github.com/andromarces/agent-loops/issues/1544)
- [Pull request #2731](https://github.com/andromarces/agent-loops/pull/2731)
- Partially supersedes [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md)
- Related: [ADR 0213: Filter Windows descendants of a dead turn by process creation time](0213-filter-windows-descendants-by-creation-time.md)
- Implementation: `liveBelow` and `laterConsoleHost` in `src/lib/turn-tmpdir.mjs`; tests in `tests/lib/turn-tmpdir.test.mjs`
- [ADR Index](README.md)
