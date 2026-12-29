# 0423. Count the Windows give-up wait from the kill that follows the turn end step

## Status

accepted

## Supersedes

This ADR partially supersedes two ADRs. Every part that this list does not name stays in force.

- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md): decision 11, its sentences that count `KILL_GRACE_MS` from the cancel and fit the force kill before that give-up.
- [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md): decision 5, the give-up bound of 10 s from the trigger.

## Date

2026-12-29

## Context

The turn end step has a 7 s deadline, which is not an elapsed limit. On a loaded `windows-latest` runner, steps ran for up to 8945 ms ([issue #2807](https://github.com/andromarces/agent-loops/issues/2807), run 52497198008).

The give-up wait of 10 s counted from the trigger. A step of 8945 ms and the 2 s force-kill delay of a turn pass it. So the call gave up before its delayed force kill. A call with the execa default delay of 5 s passed it after a 7 s step.

## Decision

1. **Origin.** For a live child with a turn end step, the wait of `KILL_GRACE_MS` starts at the present kill that follows the step. The first trigger still names the result. An exited child, a call with no step, and POSIX keep the wait from the trigger.
2. **Order.** The step runs first, then the present kill, then the force kill. The force-kill delays stay. The step deadline stays 7 s.
3. **Backstop.** The runtime waits at most 14 s, twice the step deadline, for the step. It then runs the present kill and warns. A step that rejects or throws also leads to the present kill, with a warning.
4. **Bound.** A call whose child survives every kill settles at most 24 s after the first trigger, 14 s and then 10 s. A call with no step stays at 10 s.

The force kill lands before the give-up only when its delay is under `KILL_GRACE_MS`. Each default delay is under it. The two waits count in timer time, so a loaded host can add to the 24 s.

The deadline timer of the step is due before the backstop. So the backstop ends only a step that does not settle.

## Consequences

- A child that survives every kill now settles later when its step is slow.
- The batch hard kill comes 30 s after an interrupt, which is 6 s above the new bound.
- A forced cancel still ends the step of a bounded call at once.

The new order was not run on Windows. The Windows verification checklist ([issue #709](https://github.com/andromarces/agent-loops/issues/709)) holds that check.

## Alternatives

1. **Raise `KILL_GRACE_MS`.** Not taken. A slow enough step passes any fixed wait from the trigger, and every other call waits longer.
2. **Send SIGKILL at the give-up.** Not taken. The step can still run then, so the force kill can come before the present kill.
3. **Shorten the step deadline.** Not taken. The deadline is not an elapsed limit, and a shorter one ends fewer processes.
4. **No backstop.** Not taken. The present kill and the give-up then depend on the step alone.

## Authors

Andro Marces

## Links

- [Issue #2807](https://github.com/andromarces/agent-loops/issues/2807)
- [Pull request #2808](https://github.com/andromarces/agent-loops/pull/2808)
- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md)
- [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md)
- Implementation: `settleWithin` and `windowsEnd` in `src/lib/exec.mjs`. Tests: `tests/lib/exec.windows-turn-end.test.mjs`
- [ADR Index](README.md)
