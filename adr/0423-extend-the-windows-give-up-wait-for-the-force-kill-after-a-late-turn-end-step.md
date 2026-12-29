# 0423. Extend the Windows give-up wait for the force kill after a late turn end step

## Status

accepted

## Supersedes

This ADR partially supersedes two ADRs. Every part that this list does not name stays in force.

- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md): decision 11, its sentences that fit the step and the force kill before the give-up at `KILL_GRACE_MS`.
- [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md): decision 5, the settle of a live setup child at the 10 s give-up bound.

## Date

2026-12-29

## Context

The turn end step has a 7 s deadline, which is not an elapsed limit. On a loaded `windows-latest` runner, steps ran for up to 8945 ms ([issue #2807](https://github.com/andromarces/agent-loops/issues/2807), run 52497198008).

A call gives up on a live child `KILL_GRACE_MS`, 10 s, after its timeout or cancel time. A late step can leave the delayed force kill too little of that wait. The [loaded host record of ADR 0352](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md#loaded-host-2026-12-29) holds the step times and outcomes. The run did not observe the give-up of a live child or the delayed force kill.

## Decision

1. **Give-up.** The give-up of a live child keeps its time, its warning, and its pipe ends. It ends the checks of the call and fixes the flags that `exec` and `execBounded` return. Before the step ends, `runSetup` also counts a cancel, and the test-command runner counts a cancel or its timeout, as before this decision.
2. **Deferral.** Only the settle can wait. The wait needs a turn end step and a delayed force kill that execa arms at the abort. The call settles after the step, at the root exit, or else the force-kill delay plus 1 s after the present kill. The root exit counts while another process holds a pipe. The rule does not cover the execa option `gracefulCancel`, which arms that kill later and has no production caller.
3. **Later events.** A later exit, timeout, cancel, or rejection does not change those flags. A later cancel stays on the signal of the caller.
4. **Signal state for `--setup-cmd`.** A later settle adds `canceledAtStep` to the result, the signal state at the later of the step end and the give-up. `runSetup` reads it, so a cancel after both does not rename the outcome.
5. **Scope.** An exited child, a call with no step, each POSIX call, and each call that sends its own kill get no deferral. `--test-cmd` sends its own kill, so it settles at the give-up, or at the end of a later step. The give-up times, pipe checks, and flags of these calls do not change.
6. **Delays.** An agent turn counts its `forceKillAfterDelay`, which defaults to 2 s. A bounded call with a positive `timeoutMs`, such as `--setup-cmd`, counts 1 s. Another bounded call that lets execa kill counts 5 s when the value is absent or `true`. Where execa receives `false`, it arms no force kill, so no deferral follows.
7. **Order.** The step runs first, then the present kill or the kill of the caller. An execa force kill, where armed, follows the present kill. The step deadline stays 7 s.
8. **Backstop.** The runtime waits at most 12 s of timer time, the deadline plus 5 s, for the step. If the step has not ended then, it runs the present kill and warns. A step that rejects or throws also leads to the present kill, with a warning.

The deadline timer of the step is due before the backstop. So the backstop ends only a step that does not settle.

## Bound

A child that survives every kill gives these upper bounds, counted in timer time from the first trigger.

| Caller        | Force-kill delay | Upper bound |
| ------------- | ---------------- | ----------- |
| Agent turn    | 2 s              | 15 s        |
| `--setup-cmd` | 1 s              | 14 s        |
| `--test-cmd`  | none             | 12 s        |

A `--test-cmd` command settles at its give-up, or at the end of a later step, which the backstop limits to 12 s. A call with no step keeps its give-up time. These are not bounds on the whole call. `exec` still awaits the spawn hook, and a loaded host can delay each timer.

The `--setup-cmd` row holds because each production call sets a timeout. For these three callers, a step that ends within 7 s of an on-time trigger keeps the give-up time.

A bounded call with a cancel, no timeout, and no `forceKillAfterDelay` keeps the 5 s default of execa. With a 7 s step, that call settles 13 s after the cancel. No production caller has that shape.

## Consequences

- Before this decision, a call for a child that survives every kill returned no earlier than its give-up and the step end.
- The deferral ends by the step end, or the backstop, plus the force-kill delay plus 1 s. It applies only when that time is later than the give-up.
- A second `SIGINT` can force the exit during the wait of an agent turn or a setup command. The added exposure starts only at the later of the give-up and the step end, when the call would have settled before this decision.
- The batch supervisor force-kills a loop that still runs 30 s after it asks the loop to stop. That clock starts before the worker observes the cancel. A later return leaves less of that time for cleanup.

Windows ran the new wait on 2026-12-29 UTC, with a fake Codex CLI on a loaded `windows-latest` runner. An injected failure of the present `taskkill` left the root child alive. Five cancel turns and one timeout turn each had a step past 8 s. In those turns, the delayed force kill was dispatched before the call rejected. The events do not show a completed end of the child before that point in all six turns. [Issue #709](https://github.com/andromarces/agent-loops/issues/709) holds the result and the run links.

## Alternatives

1. **One timer from the first trigger.** Not taken. A held pipe can then be cut one round later, and a result can lose a flag.
2. **Raise `KILL_GRACE_MS`.** Not taken. Every call with a surviving child then waits longer, POSIX calls included.
3. **Send SIGKILL at the give-up.** Not taken. The step can still run then, so the force kill can come before the present kill.
4. **No backstop.** Not taken. The present kill and the settle then depend on the step alone.
5. **Keep the checks during the deferral.** Not taken. A later trigger or exit can then change the flags that the call returns.
6. **Defer `--test-cmd` too.** Not taken. No force kill follows its SIGKILL. The wait also delays its evidence read, and a second `SIGINT` before that read forces the exit.

## Authors

Andro Marces

## Links

- [Issue #2807](https://github.com/andromarces/agent-loops/issues/2807)
- [Pull request #2808](https://github.com/andromarces/agent-loops/pull/2808)
- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md)
- [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md)
- Implementation: `settleWithin` and `windowsEnd` in `src/lib/exec.mjs`, `runTestCmd` in `src/lib/test-cmd.mjs`, and `runSetup` in `src/batch/worker.mjs`
- Tests: `tests/lib/exec.windows-turn-end.test.mjs`, `tests/lib/test-cmd.kill-bound.test.mjs`, `tests/batch/worker.test.mjs`, and `tests/cli.sigint.test.mjs`
- [ADR Index](README.md)
