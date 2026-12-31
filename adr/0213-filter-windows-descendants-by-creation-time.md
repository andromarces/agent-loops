# 0213. Filter Windows descendants of a dead turn by process creation time

## Status

partially-superseded

Partially supersedes [ADR 0063: Close the limits of the abandoned turn directory removal that the process group and the record origin cover](0063-close-the-limits-of-the-abandoned-turn-directory-removal-that-the-process-group-and-the-record-origin-cover.md). Supersedes: the Windows process-table rule of decision 1. In force: the POSIX portion of decision 1, and decisions 2 to 5.

Superseded by: the exclusion clause of decision 2, replaced by [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md). In force: the whole-second filter of decision 2 for a row created before the child, and decisions 1 and 3 to 6.

## Date

2026-12-09

## Context

`removeAbandonedTurnTmpdir` and `recheckKeptTurnTmpdir` keep a turn directory while a Windows process may still use it. The check walked the parent pids of the process table from the recorded child pid, without a creation time (ADR 0063 decision 1).

Windows reuses pids. A boot-time process can carry the pid of the dead child as its parent after the child pid was reused, and the walk then reports a process such as `csrss.exe` as a live descendant of the dead child. The directory stays forever, and `tests/role/index.dead-turn-tmpdir.test.mjs` times out on the wait. Issue #2195 records the run.

ADR 0020 already records a `win32-creation:<epoch seconds>` start-time stamp from a source that is fixed at process creation. The dispatch records that stamp for the turn child.

## Decision

1. **Creation time in the Windows read.** A Windows-only process-table read adds `CreationSeconds`, the epoch seconds of `Win32_Process.CreationDate`, through a calculated PowerShell property. The value is a number, so it does not depend on how Windows PowerShell serializes a CIM datetime. `readProcessTable` keeps its pid, parent pid, and name columns, and the POSIX read is unchanged.
2. **Whole-second filter.** A candidate row is excluded as a descendant only when its creation second is strictly less than the child start second, parsed from a valid `win32-creation` stamp. The `only when` exclusion is partially superseded by [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md): a direct child of a later process at the recorded child pid is also left out when ~~its creation second is strictly after that later process~~ its sub-second creation time is strictly after the one of that later process. The struck words and their replacement are recorded in [ADR 0433: Order the later process and its direct child in microseconds](0433-order-the-later-process-and-its-direct-child-in-microseconds.md). A descendant created in the start second of the recorded child still matches, because the stamp has whole-second resolution.
3. **Fail safe.** A missing or unparseable candidate creation time keeps the row. A child without a valid `win32-creation` stamp keeps every row. The directory then stays as it does today.
4. **Every link.** The filter applies at each step of the descendant walk. A process created before the child started cannot descend from it, and neither can a process below it.
5. **Turn check only.** Only the turn-tmpdir descendant check requests the creation column. The ancestry walk, `nearestHarness`, and the POSIX `ps` path keep their columns and behavior.
6. **Test helper.** `tests/role/index.dead-turn-tmpdir.test.mjs` reads the same creation column and applies the same filter when it waits on Windows descendants and reports `descendants alive`.

## Consequences

- A reused parent pid whose row predates the child no longer keeps the turn directory, so the directory is removed after the child has ended.
- A genuine descendant created at or after the child start second still keeps the directory, including one created in the same second.
- A process-table row with no readable creation time, or a child with no valid start-time stamp, keeps the directory: the change can leak a directory, never delete one that a live process uses.
- The Windows descendant read carries one more property per process and no extra process.

## Alternatives

1. **Compare a raw CIM datetime string**: not taken. Windows PowerShell 5.1 can serialize it as a `/Date(ms)/` string or as an object, so a parse would depend on the host's serialization.
2. **Treat a same-second descendant as reused**: not taken. The child stamp has whole-second resolution, so a genuine descendant can start in the same second.

## Authors

Andro Marces

## Links

- [Issue #2195](https://github.com/andromarces/agent-loops/issues/2195)
- Depends on [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- Partially supersedes [ADR 0063](0063-close-the-limits-of-the-abandoned-turn-directory-removal-that-the-process-group-and-the-record-origin-cover.md)
- [PR #2200](https://github.com/andromarces/agent-loops/pull/2200)
- Implementation: `readProcessTableWithCreation` in `src/lib/process-ancestry.mjs`; `removeAbandonedTurnTmpdir`, `recheckKeptTurnTmpdir`, and `liveBelow` in `src/lib/turn-tmpdir.mjs`; tests in `tests/lib/turn-tmpdir.test.mjs` and `tests/role/index.dead-turn-tmpdir.test.mjs`
- [ADR Index](README.md)
