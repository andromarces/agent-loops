# 0423. Extend the Windows give-up wait for the force kill after a late turn end step

## Status

accepted

## Supersedes

This ADR partially supersedes two ADRs. Every part that this list does not name stays in force.

- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md): decision 11, its sentences that fit the step and the force kill before the give-up at `KILL_GRACE_MS`.
- [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md): decision 5, the settle of a live child at the 10 s give-up bound.

## Date

2026-12-29

## Context

The turn end step has a 7 s deadline, which is not an elapsed limit. On a loaded `windows-latest` runner, steps ran for up to 8945 ms ([issue #2807](https://github.com/andromarces/agent-loops/issues/2807), run 52497198008).

A call gives up on a live child `KILL_GRACE_MS`, 10 s, after its timeout or cancel time. A late step can leave the delayed force kill too little of that wait. The run measured only step times. It observed no give-up and no force kill.

## Decision

1. **Give-up.** The give-up of a live child keeps its time, its warning, and its pipe ends. It ends the checks of the call and fixes the result.
2. **Deferral.** Only the settle can wait. It waits while the step runs, and until the force-kill delay plus 1 s after the present kill. A child exit ends the wait earlier.
3. **Later events.** A later exit, timeout, cancel, or rejection does not change the result. A later cancel stays on the signal of the caller, which then stops.
4. **Callers that read their signal.** `execBounded` calls `onFixed` at the step end of a deferred give-up. `--test-cmd` then removes its timer and listener. `--setup-cmd` then reads its signal. Each status stays as before this decision.
5. **Scope.** An exited child, a call with no step, and each POSIX call get no deferral. Their give-up times, pipe checks, and flags do not change.
6. **Delays.** An agent turn counts its `forceKillAfterDelay`, which defaults to 2 s. A bounded call counts the delay that execa applies, which is 5 s when absent or `true`. `--setup-cmd` sets 1 s with its timeout. `--test-cmd` counts zero, because the runtime sends SIGKILL itself.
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

The `--setup-cmd` row holds for its production call, which sets a timeout. For these three callers, a step that ends within 7 s of an on-time trigger keeps the give-up time.

A bounded call with a cancel and no timeout keeps the 5 s default of execa. With it, a 7 s step settles 13 s after the cancel. No production caller has that shape.

## Consequences

- Before this decision, a call for a child that survives every kill returned no earlier than its give-up and the step end.
- The deferral ends by the step end, or the backstop, plus the force-kill delay plus 1 s. It applies only when that time is later than the give-up.
- The batch supervisor force-kills a loop 30 s after it asks the loop to stop. That clock starts before the worker observes the cancel. A later return leaves less of that time for cleanup.

The new wait was not run on Windows. The Windows verification checklist ([issue #709](https://github.com/andromarces/agent-loops/issues/709)) holds that check.

## Alternatives

1. **One timer from the first trigger.** Not taken. A held pipe can then be cut one round later, and a result can lose a flag.
2. **Raise `KILL_GRACE_MS`.** Not taken. A slow enough step passes any fixed wait from the trigger, and every other call waits longer.
3. **Send SIGKILL at the give-up.** Not taken. The step can still run then, so the force kill can come before the present kill.
4. **No backstop.** Not taken. The present kill and the give-up then depend on the step alone.
5. **Keep the checks during the deferral.** Not taken. A later trigger or exit then changes the result of the call.

## Authors

Andro Marces

## Links

- [Issue #2807](https://github.com/andromarces/agent-loops/issues/2807)
- [Pull request #2808](https://github.com/andromarces/agent-loops/pull/2808)
- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md)
- [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md)
- Implementation: `settleWithin` and `windowsEnd` in `src/lib/exec.mjs`, `runTestCmd` in `src/lib/test-cmd.mjs`, and `runSetup` in `src/batch/worker.mjs`
- Tests: `tests/lib/exec.windows-turn-end.test.mjs`, `tests/lib/test-cmd.kill-bound.test.mjs`, and `tests/batch/worker.test.mjs`
- [ADR Index](README.md)
