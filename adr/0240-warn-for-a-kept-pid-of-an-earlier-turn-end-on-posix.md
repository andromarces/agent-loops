# 0240. Warn for a kept pid of an earlier turn end on POSIX

## Status

accepted

## Extends

This ADR extends [ADR 0239](0239-end-a-timed-out-or-canceled-turn-command-tree-on-posix.md). ADR 0239 stays accepted and keeps every cleanup behavior.

## Date

2026-12-12

## Context

Issue #2288 reports a turn-end cleanup that named a pid it did not end. No later dispatch warned about that pid. ADR 0239 records the pids of a cleanup and warns about each pid it did not end. The record ends with the turn, so a survivor of one turn is invisible to the next turn of that role.

## Decision

1. The warning never refuses a turn. It uses the `logWarn` path of the ADR 0239 cleanup warning. No envelope field and no refusal is added.
2. A `turnEnd` cleanup keeps each pid that it names as not ended, with the start stamp of its table read. A pid with no recorded stamp is not kept.
3. The kept set is collected inside the cleanup and never throws out of it. A failure there logs a warning and keeps every ADR 0239 behavior.
4. The kept set is stored in the run state of that role, under `keptTurnEndPids`. The existing state save of the turn writes it, so no extra write happens.
5. The set holds at most 20 entries. The cap is checked before every insert, and one warning names the dropped count on overflow.
6. Before the child of the next dispatch of that role spawns, one bounded process-table read checks the set. A live pid with an equal stamp gets one warning that names the pid. Every compared stamp read runs `ps` under `TZ=UTC0` and `LC_ALL=C`, so two processes agree.
7. A missing pid, or a different stamp, counts as ended and leaves the set. A failed or timed-out read logs one warning and keeps the set unchanged. The check sends no signal.
8. After the turn, the kept set is the earlier pids still alive at the check plus the new pids of that turn. A state with no field reads as empty. Any other malformed value reads as empty and logs a warning.
9. The check runs in the one turn path that both `role dispatch` and the headless loop use. Windows records nothing and makes no read, as ADR 0239 decision 9 keeps Windows unchanged.
10. A real POSIX process test covers a kept live pid and its warning. In-process tests inject the table read for a reused pid, a failed read, an unchanged set, and the cap.

## Consequences

- A survivor that ADR 0239 did not end produces a warning before the next turn of its role.
- The check costs one bounded `ps` read before a turn whose role has a kept set.
- **Known limit:** a pid without a stamp from a cleanup read is not kept, so it gets no later warning.
- **Known limit:** the stamp has one-second resolution, so a pid reused inside that second counts as alive.
- **Known limit:** a continued run starts with an empty kept set.
- **Known limit:** the set is capped at 20 pids, and a dropped pid gets no later warning.
- A warning never ends a pid and never changes a turn result.

## Alternatives

1. **Refuse the next dispatch while a kept pid is alive.** Rejected. A refusal blocks work after a survivor, and the issue asks for a warning.
2. **Send a signal to the kept pid.** Rejected. A pid can be reused, and the window between the read and the signal is unbounded.
3. **Match the process by name or command line.** Rejected. It selects processes of other runs on the host (ADR 0007, ADR 0032 decision 4).

## Authors

Andro Marces

## Links

- [Issue #2288: Warn at the next dispatch for a turn-end survivor](https://github.com/andromarces/agent-loops/issues/2288)
- [Pull request #2289: Warn at the next turn for a kept turn-end pid](https://github.com/andromarces/agent-loops/pull/2289)
- [ADR 0239: End a timed-out or canceled turn command tree on POSIX](0239-end-a-timed-out-or-canceled-turn-command-tree-on-posix.md)
- [ADR 0007: Concurrent role runs from one parent session](0007-concurrent-session-runs.md)
- [ADR 0032: Detect a live session holder on interactive init, keep the headless gap](0032-detect-a-live-session-holder-on-interactive-init.md)
- Implementation: [`src/lib/turn-end-kept.mjs`](../src/lib/turn-end-kept.mjs), [`src/lib/exec-tree.mjs`](../src/lib/exec-tree.mjs), [`src/lib/exec.mjs`](../src/lib/exec.mjs), [`src/child-turn.mjs`](../src/child-turn.mjs), and [`src/role/dispatch.mjs`](../src/role/dispatch.mjs).
- Tests: [`tests/lib/turn-end-kept.test.mjs`](../tests/lib/turn-end-kept.test.mjs), [`tests/role/dispatch.kept-pids.test.mjs`](../tests/role/dispatch.kept-pids.test.mjs), and [`tests/lib/exec-tree.test.mjs`](../tests/lib/exec-tree.test.mjs).
- [ADR Index](README.md)
