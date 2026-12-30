# 0429. Keep the turn directory records that a new dispatch replaces

## Status

accepted

## Date

2026-12-30

## Supersedes

This ADR partially supersedes [ADR 0088: Recover the killed turn when abort ends a dispatched run](0088-recover-the-killed-turn-when-abort-ends-a-dispatched-run.md). Every part that this list does not name stays in force.

- Decision 4, for one case. `extend`, `finish`, `declare-pr`, `refresh-local`, and `set-model` now re-check the kept list on a `dispatched` run.
- One consequence. It says that no later call can remove a kept directory of a terminal run. An `init` over that run and `remove-state` can remove it.

## Context

A run records the private directory of a turn in `lastDispatch.turnTmpdir`. A dead dispatch keeps that directory while a process of its child group may run ([ADR 0058](0058-remove-the-turn-directory-of-a-dispatch-that-died-mid-turn.md), [ADR 0063](0063-close-the-limits-of-the-abandoned-turn-directory-removal-that-the-process-group-and-the-record-origin-cover.md)). A later call on the `interrupted` run re-checks it.

A resumed dispatch replaces `lastDispatch` and makes the run `active`. The record of the kept directory is then gone, so no later call can remove the directory ([#2827](https://github.com/andromarces/agent-loops/issues/2827)).

## Decision

1. **The state keeps a list.** `keptTurnTmpdirs` holds earlier `lastDispatch.turnTmpdir` records, oldest first. Each record holds its own directory path, device, inode, and child identity.
2. **A replaced record enters the list while its directory stays.** The state write that replaces `lastDispatch` also saves the list. A crash therefore cannot lose the record between two writes.
3. **The existing re-check decides each removal.** Each record goes through the same function as `lastDispatch.turnTmpdir`, with every rule of ADR 0058 and ADR 0063. Each record is judged by its own child, never by the child of a newer dispatch.
4. **Later calls re-check the list in every non-terminal lifecycle.** This covers `dispatch`, `finish`, `abort`, `extend`, `declare-pr`, `refresh-local`, and `set-model`. A resumed run is `active`, so the rule cannot depend on `interrupted`.
5. **A record leaves the list when its directory is gone.** A replaced directory, a symbolic link, or an entry that is not a record also leaves, and nothing is deleted for it. A value that is not a list is dropped. A directory has one entry, and the directory of `lastDispatch` has none.
6. **The state is written only when the list changes,** or when the call writes it for another reason.
7. **The list holds at most five records.** The oldest record above the bound leaves, and one warning names its directory.
8. **An `init` over a terminal run carries the records forward.** It re-checks the list and `lastDispatch.turnTmpdir` of the ended run. Each record whose directory stays moves to the list of the new run.
9. **`remove-state` releases the records.** After the state directory leaves its path, the command re-checks the list and `lastDispatch.turnTmpdir`. One warning names each directory that stays. The keep rule for a live child still reads only `lastDispatch`, as [ADR 0209](0209-remove-the-state-directory-of-a-terminal-role-run.md) states.

## Consequences

- A directory that a resumed dispatch keeps can be removed by a later call, once no process of its turn runs.
- A run that no later call touches still keeps its directories.
- A terminal run refuses the end commands, so only `init` and `remove-state` re-check its records.
- A directory that leaves at the bound, or that stays after `remove-state`, is for a person to delete by hand.
- A `remove-state` retry from a tombstone does not re-check the records.
- The list adds no schema check. A state file with no list behaves as before.
- The tests run the list in process. No live run of the issue steps covered it on any OS.

## Alternatives

1. **Document the limit only.** Rejected: the directory then stays for every resume that happens while the dead group runs.
2. **Sweep the inherited temporary directory for turn directories.** Rejected: a sweep has no record, so it can delete the directory of a concurrent run.
3. **Keep the records in a second file.** Rejected: two writes leave a crash window in which the record is lost.
4. **Keep a list with no bound.** Rejected: directories that never become removable would grow the state file and add warnings on every call.

## Links

- [Issue #2827: A resume while the dead child group runs drops the record of the kept turn directory](https://github.com/andromarces/agent-loops/issues/2827)
- Implementation: `src/lib/kept-turn-dirs.mjs`, `src/role/dispatch.mjs`, `src/role/index.mjs`, `src/role/remove-state.mjs`, `docs/reference/role.md`, and `docs/reference/architecture.md`
- Tests: `tests/lib/kept-turn-dirs.test.mjs`, `tests/role/index.dead-turn-tmpdir.test.mjs`, and `tests/role/remove-state.test.mjs`
- [ADR 0058: Remove the turn directory of a dispatch that died mid-turn](0058-remove-the-turn-directory-of-a-dispatch-that-died-mid-turn.md)
- [ADR 0063: Close the limits of the abandoned turn directory removal that the process group and the record origin cover](0063-close-the-limits-of-the-abandoned-turn-directory-removal-that-the-process-group-and-the-record-origin-cover.md)
- [ADR 0088: Recover the killed turn when abort ends a dispatched run](0088-recover-the-killed-turn-when-abort-ends-a-dispatched-run.md)
- [ADR 0209: Remove the state directory of a terminal role run](0209-remove-the-state-directory-of-a-terminal-role-run.md)

## Authors

Andro Marces
