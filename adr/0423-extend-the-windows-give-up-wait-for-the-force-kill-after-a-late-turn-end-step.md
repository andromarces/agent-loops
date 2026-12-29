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

The give-up wait of 10 s counts from the first trigger, so the step uses part of it. The run measured only step times. It observed no give-up and no force kill.

A possible sequence follows. A step of 8945 ms and the 2 s force-kill delay of a turn pass the 10 s. The call can then give up before its delayed force kill. With the execa default delay of 5 s, a step of 7 s is enough.

## Decision

1. **One give-up.** The first `timeoutMs` or `signal` trigger of a call arms its one give-up timer. A later trigger neither adds nor moves it. The first trigger still names the result.
2. **Time.** The give-up is the later of two times. One is `KILL_GRACE_MS` after the first trigger. The other is the present kill plus the force-kill delay of the call plus a 1 s margin.
3. **Scope.** The second time applies only to a live child with a turn end step. The margin lets a force-killed child exit.
4. **Delays.** An agent turn counts its `forceKillAfterDelay`, which defaults to 2 s. `--setup-cmd` counts 1 s. `--test-cmd` counts zero, because the runtime sends SIGKILL itself.
5. **Setup cancel.** A cancel of a setup command beside a step takes the 1 s delay of its timed path, not the execa default of 5 s.
6. **Order.** The step runs first, then the present kill, then the force kill. The step deadline stays 7 s.
7. **Backstop.** The runtime waits at most 12 s, the deadline plus 5 s, for the step. It then runs the present kill and warns. A step that rejects or throws also leads to the present kill, with a warning.

The deadline timer of the step is due before the backstop. So the backstop ends only a step that does not settle.

## Bound

A child that survives every kill gives these upper bounds, counted in timer time from the first trigger.

| Caller        | Force-kill delay | Upper bound |
| ------------- | ---------------- | ----------- |
| Agent turn    | 2 s              | 15 s        |
| `--setup-cmd` | 1 s              | 14 s        |
| `--test-cmd`  | 0                | 13 s        |

A call with no step stays at 10 s. These are not bounds on the whole call. `exec` still awaits the spawn hook, and a loaded host can delay each timer.

## Consequences

- A step that ends within its deadline keeps the 10 s give-up, for each delay that the runtime passes.
- A child that survives every kill settles later only after a late step. A step of 8945 ms gives 11.9 s for an agent turn.
- The batch hard kill comes 30 s after an interrupt. Before this decision, a call took at most 10 s of it, in timer time. An overrun can take up to 15 s, 5 s more. Then 15 s remain for cleanup and the final transcript.
- A held pipe of an exited child is checked at the one give-up. A later trigger adds no earlier check.
- A forced cancel still ends the step of a bounded call at once.

The new wait was not run on Windows. The Windows verification checklist ([issue #709](https://github.com/andromarces/agent-loops/issues/709)) holds that check.

## Alternatives

1. **Count the whole wait from the present kill.** Not taken. A step within its deadline then settles later, and more of the 30 s is used.
2. **One give-up timer for each trigger.** Not taken. A later timer can then cut a held pipe, and the result then reports both a timeout and a cancel.
3. **Raise `KILL_GRACE_MS`.** Not taken. A slow enough step passes any fixed wait from the trigger, and every other call waits longer.
4. **Send SIGKILL at the give-up.** Not taken. The step can still run then, so the force kill can come before the present kill.
5. **Shorten the step deadline.** Not taken. The deadline is not an elapsed limit, and a shorter one ends fewer processes.
6. **No backstop.** Not taken. The present kill and the give-up then depend on the step alone.

## Authors

Andro Marces

## Links

- [Issue #2807](https://github.com/andromarces/agent-loops/issues/2807)
- [Pull request #2808](https://github.com/andromarces/agent-loops/pull/2808)
- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md)
- [ADR 0367: End the Git Bash commands of a timed-out or canceled test or setup command on Windows](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md)
- Implementation: `settleWithin` and `windowsEnd` in `src/lib/exec.mjs`. Tests: `tests/lib/exec.windows-turn-end.test.mjs`
- [ADR Index](README.md)
