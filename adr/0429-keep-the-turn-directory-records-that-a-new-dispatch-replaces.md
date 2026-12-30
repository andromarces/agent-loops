# 0429. Keep the turn directory records that a new dispatch replaces

## Status

accepted

## Date

2026-12-30

## Supersedes

This ADR partially supersedes [ADR 0088: Recover the killed turn when abort ends a dispatched run](0088-recover-the-killed-turn-when-abort-ends-a-dispatched-run.md). [ADR 0095](0095-report-inherited-tmpdir-names-as-diagnostics-not-open-items.md) already superseded the `recheck-tmpdir` sentence of decision 4. Every other part that this list does not name stays in force.

- Decision 4, for one case. `extend`, `finish`, `declare-pr`, `refresh-local`, and `set-model` now re-check the kept list on a `dispatched` run.
- One consequence. It says that no later call can remove a kept directory of a terminal run. An `init` over that run and `remove-state` can remove it.

## Context

A run records the private directory of a turn in `lastDispatch.turnTmpdir`. A dead dispatch keeps that directory while a process of its child group may run ([ADR 0058](0058-remove-the-turn-directory-of-a-dispatch-that-died-mid-turn.md), [ADR 0063](0063-close-the-limits-of-the-abandoned-turn-directory-removal-that-the-process-group-and-the-record-origin-cover.md)). A later call on the `interrupted` run re-checks it.

A resumed dispatch replaces `lastDispatch` and makes the run `active`. The record of the kept directory is then gone, so no later call can remove the directory ([#2827](https://github.com/andromarces/agent-loops/issues/2827)).

## Decision

1. **The state keeps a list.** `keptTurnTmpdirs` holds earlier `lastDispatch.turnTmpdir` records, oldest first. Each record holds its directory path, parent path, device, and inode. It holds a child identity when the dispatch recorded one.
2. **A replaced record enters the list while its directory stays.** The state write that replaces `lastDispatch` also saves the list. A crash therefore cannot lose the record between two writes. A rerun inside one dispatch follows the same rule when it records its own directory. When the rerun has no private directory, the first record enters the list with its own child, and `lastDispatch` holds no record.
3. **The existing re-check decides each removal.** Each record goes through the same function as `lastDispatch.turnTmpdir`, with every rule of ADR 0058 and ADR 0063. Each record is judged by its own child, never by the child of a newer dispatch. A record is valid when its two paths, device, and inode are strings. A child `pid` must be a number and a `startTime` a string, when present.
4. **Later calls re-check the list in every non-terminal lifecycle.** This covers `dispatch`, `finish`, `abort`, `extend`, `declare-pr`, `refresh-local`, and `set-model`. A resumed run is `active`, so the rule cannot depend on `interrupted`.
5. **A record leaves the list when its directory is gone.** A replaced directory, a symbolic link, or a malformed entry also leaves, and nothing is deleted for it. A value that is not a list is dropped. A malformed entry never hides a valid entry of the same directory. A directory has one entry, and the directory of a valid `lastDispatch` record has none.
6. **The state is written only when the list changes,** or when the call writes it for another reason.
7. **The list holds at most five records.** The bound applies when a record is added. The oldest record above the bound leaves. A warning names its directory after the state write succeeds.
8. **An `init` over a terminal run carries records forward.** It re-checks the list and `lastDispatch.turnTmpdir` of the ended run. It writes each valid record whose directory stays to the new list, up to the bound. The archive is the ended state file, unchanged, so it also holds each carried record.
9. **`remove-state` re-checks the records before it deletes them.** It reads the list and `lastDispatch.turnTmpdir` of each state file that it can read and will delete. This covers the current state, each archive, and each tombstone. It covers the first call, a retry, and both sweeps of leftover tombstones. A state file supplies records only when it is a regular file by `lstat`, so a link supplies none.
10. **For each recorded directory that stays after `remove-state`, a printed line holds its whole path.** Secret redaction still applies. When no warning of the re-check holds the path, `remove-state` prints a line that is not cut. A directory that several of those files record is re-checked one time. A directory that is gone or replaced before the re-check gets no warning. The keep rule for a live child still reads only `lastDispatch`, as [ADR 0209](0209-remove-the-state-directory-of-a-terminal-role-run.md) states.

## Consequences

- A directory that a resumed dispatch keeps can be removed by a later call, once no process of its turn runs.
- The removal can still be refused, for example under a different inherited temporary directory.
- A run that no later call touches still keeps its directories.
- A terminal run refuses each call of decision 4 other than an `init`, so only `init` and `remove-state` re-check its records.
- A record that leaves the current list at the bound can still be in an archive, and `remove-state` re-checks it there.
- A record that leaves at the bound with no archive copy gets only the warning. A person deletes its directory by hand.
- A directory that stays after `remove-state` is for a person to delete by hand.
- An `init` that fails or stops after the archive rename, and before it publishes the new state, leaves the records in the archive only. Of the later calls, only `remove-state` re-checks them there. `init` keeps its rename order.
- An unreadable archive or tombstone is handled as before. An unreadable archive gets no re-check and is deleted. An unreadable `state.json` of a tombstone keeps that tombstone.
- The list adds no schema check, and a state file with no list needs no migration. `remove-state` on such a file now re-checks its `lastDispatch` directory too.
- In a call other than `remove-state`, a warning of the re-check can cut a long path at 300 characters.
- Two failures in one rerun can lose information. After a failed state write, a later write can save the drop of decision 7 with no warning. A failed second record write and a failed cleanup together lose the record of that directory.
- A rerun that fails before its child starts, and gets no private directory, leaves the first record in `lastDispatch`. The next `dispatch` or `remove-state` handles it.
- The tests use no real agent CLI.

## Alternatives

1. **Document the limit only.** Rejected: the directory then stays for every resume that happens while the dead group runs.
2. **Sweep the inherited temporary directory for turn directories.** Rejected: a sweep has no record, so it can delete the directory of a concurrent run.
3. **Keep the records in a second file.** Rejected: two writes leave a crash window in which the record is lost.
4. **Keep a list with no bound.** Rejected: directories that never become removable would grow the state file and add warnings on every call.

## Links

- [Issue #2827: A resume while the dead child group runs drops the record of the kept turn directory](https://github.com/andromarces/agent-loops/issues/2827)
- [PR #2837: fix: keep the turn directory records that a new dispatch replaces](https://github.com/andromarces/agent-loops/pull/2837)
- [Implementation: `src/lib/kept-turn-dirs.mjs`](../src/lib/kept-turn-dirs.mjs)
- [Implementation: `src/lib/log.mjs`](../src/lib/log.mjs)
- [Implementation: `src/role/dispatch.mjs`](../src/role/dispatch.mjs)
- [Implementation: `src/role/index.mjs`](../src/role/index.mjs)
- [Implementation: `src/role/remove-state.mjs`](../src/role/remove-state.mjs)
- [Implementation: `docs/reference/role.md`](../docs/reference/role.md)
- [Implementation: `docs/reference/architecture.md`](../docs/reference/architecture.md)
- [Tests: `tests/lib/kept-turn-dirs.test.mjs`](../tests/lib/kept-turn-dirs.test.mjs)
- [Tests: `tests/lib/log.test.mjs`](../tests/lib/log.test.mjs)
- [Tests: `tests/role/index.dead-turn-tmpdir.test.mjs`](../tests/role/index.dead-turn-tmpdir.test.mjs)
- [Tests: `tests/role/remove-state.test.mjs`](../tests/role/remove-state.test.mjs)
- [ADR 0058: Remove the turn directory of a dispatch that died mid-turn](0058-remove-the-turn-directory-of-a-dispatch-that-died-mid-turn.md)
- [ADR 0063: Close the limits of the abandoned turn directory removal that the process group and the record origin cover](0063-close-the-limits-of-the-abandoned-turn-directory-removal-that-the-process-group-and-the-record-origin-cover.md)
- [ADR 0088: Recover the killed turn when abort ends a dispatched run](0088-recover-the-killed-turn-when-abort-ends-a-dispatched-run.md)
- [ADR 0209: Remove the state directory of a terminal role run](0209-remove-the-state-directory-of-a-terminal-role-run.md)

## Authors

Andro Marces
