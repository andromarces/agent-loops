# 0423. Extend the Windows give-up wait for the force kill after a late turn end step

## Status

accepted

## Supersedes

This ADR partially supersedes two ADRs. Every part that this list does not name stays in force.

- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md): decision 11, its sentences that fit the step and the force kill before the give-up at `KILL_GRACE_MS`.
- [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md): decision 5, the fixed give-up bound of 10 s from the trigger.

## Date

2026-12-29

## Context

The turn end step has a 7 s deadline, which is not an elapsed limit. On a loaded `windows-latest` runner, steps ran for up to 8945 ms ([issue #2807](https://github.com/andromarces/agent-loops/issues/2807), run 52497198008).

A call gives up on a live child `KILL_GRACE_MS`, 10 s, after its timeout or cancel time. A late step can leave the delayed force kill too little of that wait. The run measured only step times. It observed no give-up and no force kill.

## Decision

1. **Timers.** The give-up timers, their origins, the pipe checks of an exited child, and the result flags do not change.
2. **Deferral.** A give-up timer can fire for a live child before the force-kill time plus 1 s. The call then defers that give-up to that time. The force-kill time is the present kill plus the force-kill delay of the call. While the step runs, the call first waits for it.
3. **Once.** A call has at most one deferral. Another give-up of the live child does not add, move, or shorten it. At its end, the give-up check runs.
4. **Scope.** An exited child, a call with no step, and each POSIX call get no deferral.
5. **Delays.** An agent turn counts its `forceKillAfterDelay`, which defaults to 2 s. `--setup-cmd` counts 1 s. `--test-cmd` counts zero, because the runtime sends SIGKILL itself.
6. **Setup cancel.** A cancel of a setup command beside a step takes the 1 s delay of its timed path, not the execa default of 5 s.
7. **Order.** The step runs first, then the present kill, then the force kill. The step deadline stays 7 s.
8. **Backstop.** The runtime waits at most 12 s, the deadline plus 5 s, for the step. It then runs the present kill and warns. A step that rejects or throws also leads to the present kill, with a warning.

The deadline timer of the step is due before the backstop. So the backstop ends only a step that does not settle.

## Bound

A child that survives every kill gives these upper bounds, counted in timer time from the first trigger.

| Caller        | Force-kill delay | Upper bound |
| ------------- | ---------------- | ----------- |
| Agent turn    | 2 s              | 15 s        |
| `--setup-cmd` | 1 s              | 14 s        |
| `--test-cmd`  | 0                | 13 s        |

A call with no step keeps its give-up time. These are not bounds on the whole call. `exec` still awaits the spawn hook, and a loaded host can delay each timer.

For these three callers, a step that ends within 7 s of an on-time trigger keeps the give-up time. No production caller passes `forceKillAfterDelay: true`. With that value, a 7 s step settles 13 s after the trigger.

## Consequences

- Before this decision, a call for a child that survives every kill returned no earlier than its give-up and the step end.
- The deferral ends by the step end, or the backstop, plus the force-kill delay plus 1 s. It applies only when that time is later than the give-up.
- The batch supervisor force-kills a loop 30 s after it asks the loop to stop. That clock starts before the worker observes the cancel. A later return leaves less of that time for cleanup.
- A root that exits during the deferral takes the pipe checks of an exited child. A paused pipe, or one with unread data, is then checked again each 10 s. The bounds above do not cover that case.

The new wait was not run on Windows. The Windows verification checklist ([issue #709](https://github.com/andromarces/agent-loops/issues/709)) holds that check.

## Alternatives

1. **One timer from the first trigger.** Not taken. A held pipe can then be cut one round later, and a result can lose a flag.
2. **Raise `KILL_GRACE_MS`.** Not taken. A slow enough step passes any fixed wait from the trigger, and every other call waits longer.
3. **Send SIGKILL at the give-up.** Not taken. The step can still run then, so the force kill can come before the present kill.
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
