# 0352. End the Git Bash commands that the Windows tree kill of a turn misses

## Status

accepted

Partially supersedes [ADR 0239](0239-end-a-timed-out-or-canceled-turn-command-tree-on-posix.md): decision 9, "Windows behavior is unchanged", for the timeout and the cancel of an agent turn.

## Date

2026-12-27

## Context

A timeout or a cancel ends the tree of an agent CLI on Windows with `taskkill /T /F`, which follows the parent links of live processes. MSYS2 (Git Bash) can leave a command, or a nested shell, whose Windows parent has exited. `taskkill` does not reach it, can report exit 0, and a nested shell then runs its next step ([issue #2641](https://github.com/andromarces/agent-loops/issues/2641)).

MSYS keeps its own parent pid and process group for each of its processes, and `ps -l` of the same install prints them with the Windows pid.

## Decision

1. **When.** Every agent turn on Windows (`claude`, `codex`, `copilot`, `opencode`, `agy`) sets `windowsTurnEnd` through `turnExecOptions`. The step runs only at the timeout or the first cancel of such a turn whose child has not exited. A turn with no timeout and no cancel starts no process and reads nothing. A read that is not a turn, such as the OpenCode session export, does not set the option.
2. **Trigger and result.** `exec` owns the trigger, as ADR 0239 decision 2 does on POSIX. It aborts execa only after the step, and settles only after the step ended or gave up. The first trigger classifies the result: a timeout gives `timedOut`, and a cancel of a live child gives `isCanceled`, also when the step ended the child first. A cancel of an exited child keeps the classification of execa.
3. **Thin helper.** The step starts one `powershell.exe` from `<SystemRoot>\System32\WindowsPowerShell\v1.0`, with System32 as its current directory and without `PSModulePath`. It answers one command line at a time on stdin: read a table, pin a pid, end a held handle, or report its exit. It ends when stdin closes, or 1 s after its copy of the deadline, and it ends nothing after the deadline. It is not a `killTreeOnExit` child. JavaScript makes every decision, and the runtime runs `taskkill`.
4. **Trusted `ps`.** `ps.exe` is `usr\bin\ps.exe` of the Git install that holds the `git.exe` of the runtime `PATH` ([ADR 0342](0342-leave-the-current-directory-out-of-windows-program-lookup.md)). Paths are resolved to their real form. A `ps` inside the run work tree is refused. No path that a process of the turn supplies is run.
5. **Read.** One `Win32_Process` query reads pid, parent pid, creation time, and image path. The step goes on only when the child has still not exited and the root row names the runtime as its parent, and otherwise gives up. Those two facts prove the root, so a child that exits by itself later does not stop the step. Then one `ps -l` reads the MSYS pid, parent pid, group, and Windows pid.
6. **Links.** The walk starts at the root pid of the turn. It takes a process for one of these links, and only when it was created at or after the process that links it:
   - its Windows parent is a taken process;
   - its MSYS parent is a taken process;
   - its MSYS process group is the MSYS pid of a taken process.
7. **Pin.** For each taken process, the helper opens a process handle and returns the creation time of the handle. The runtime holds the process only when that time matches the query, to within 1 µs. An open handle keeps the pid from reuse, so every later end acts on the pinned process.
8. **Tree kill.** With the root held and the child not exited, the runtime runs `taskkill /pid <root> /T /F` as its own child. `taskkill` ends every process with an intact Windows chain, also one that started after the read. The runtime records its exit code, or its error code when it does not start, in the process-end log ([ADR 0301](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md) decision 3). A child that exited by itself, or a root pin that finds no process, skips only `taskkill`: decisions 9 and 10 still run for the other held processes. A live child whose root is not held, as after a denied pin, makes the step give up. The root is looked up by pid, because an MSYS link can order another process before it.
9. **Late rows.** A second `ps -l` finds each row, not yet known, whose MSYS parent or group is a held process. The runtime holds it when it was created at or after that process. A third `ps -l` runs only when such a row exists.
10. **End order.** The step ends each held process that is still alive. Each process follows its MSYS parent, or else its Windows parent, so a shell ends before its command. The order of the `ps` rows does not decide it. A process that only an MSYS link reached is ended only when the last `ps` still shows its Windows pid with the same MSYS pid. No process is selected by name or command line.
11. **Deadline.** One deadline of 7 s covers the step, from the trigger. Each give-up before the end of decision 10 logs one warning that names the reason: the child ended before the read, no root row, a root that is not held, a helper failure, or the deadline. The runtime then ends the helper and a `taskkill` that still runs, and runs the present kill at once. A failure of the helper also ends that `taskkill`, so it does not outlive the handle of the root. A `ps` that the helper started can outlive both: it only reads the process table, so it ends no process. `taskkill` is a direct child of the runtime, so it also ends when the runtime exits ([live checks](#live-checks-2026-12-27)). The deadline stays inside `KILL_GRACE_MS` (10 s), which counts from the cancel, and leaves 3 s for the present `taskkill` and the child exit. The force-kill delay of `exec` (5 s) starts at the abort, after the step. The batch waits 30 s before a hard kill.
12. **Warnings.** A warning names each pid that a pin reached and that is not known to have ended. One names each `bash.exe` or `sh.exe` of the tree whose image is outside the trusted install, because its descendants are not covered. With no trusted `ps`, the step does not run, and one warning says so. A warning holds no command line and no environment value.
13. **Forced exits.** The forced exit paths are left as they are: the second cancel (a second Ctrl+C or Ctrl+Break), console close, and the exit handler neither run nor await the step. `role dispatch` and the headless command handle Ctrl+Break ([ADR 0339](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)): there a first one is a cancel, as a first Ctrl+C is, and runs the step. `batch audit` does not handle it: there Ctrl+Break ends the process, and no step runs. A trigger whose forced signal is already aborted, as on a console close, takes the present kill at once. A forced exit during the step can leave the commands that the step had not ended.

The relation to other ADRs: the accepted hard-kill limit of [ADR 0028](0028-end-the-windows-process-tree-when-the-runtime-exits.md) decision 4 stays. The creation-time filter extends the rule of [ADR 0213](0213-filter-windows-descendants-by-creation-time.md) and [ADR 0309](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md) to each link, with no change to the turn directory check. ADR 0301 decision 1 stays: `taskkill` gets no identity check. [ADR 0339](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md) stays unchanged.

## Probe (2026-12-27)

UTC date. Windows 11 10.0.26320, Git for Windows 2.56.1.windows.2, MSYS runtime 3.6.12, Node v27.0.0-alpha.0.5.0, Windows PowerShell 5.1.26100.10270, 16 logical processors. A script outside the repository held the links, the pin, the tree kill, and the end of decisions 5 to 10. It did not hold the deadline, the warnings, or the runtime integration. The [live checks](#live-checks-2026-12-27) measured the implementation.

### Cases

A Node parent started Git Bash with `-c`, or started a Node child that did (`node` root). 2 s later it ran `taskkill /T /F` on that child (without), or the step (with). "Next step" is a marker file that the command writes after its wait. Survivors were listed 0.5 s later. Each run also held an unrelated Git Bash command outside the tree. Four runs ran at once, three for the loop case.

| Case                                                                             | Root | Runs each | Survivors without | Next step without | Survivors with | Next step with |
| -------------------------------------------------------------------------------- | ---- | --------- | ----------------- | ----------------- | -------------- | -------------- |
| `sleep N; echo x`                                                                | bash | 5         | 5                 | no marker         | 0              | no marker      |
| `sleep N \| cat`                                                                 | bash | 5         | 5                 | no marker         | 0              | no marker      |
| `sleep N; echo x > marker`                                                       | bash | 5         | 5                 | 0                 | 0              | 0              |
| `bash -c "sleep N; echo x > marker"; true`                                       | bash | 5         | 5                 | 5                 | 0              | 0              |
| the same                                                                         | node | 5         | 5                 | 5                 | 0              | 0              |
| nested shell, a native `node` below it, then the marker                          | node | 5         | 5                 | 5                 | 0              | 0              |
| `( sleep N; echo x > marker ) &` in an inner shell that exits, outer shell waits | node | 5         | 5                 | 5                 | 0              | 0              |
| loop that starts a nested shell each 0.3 s                                       | node | 20        | 20                | 20                | 0              | 0              |

- In the loop case, "next step" is a line that the loop appends after the end.
- The unrelated command wrote its marker in every run of the table.
- With the MSYS parent link alone, the `&` case survived 5 of 5 and wrote its marker 5 of 5. The process group link ended it.
- Of 5 runs of each case with a shell of a second MSYS2 install in the tree, `bash.exe` and `sleep.exe` survived 5 of 5: the `ps` of Git does not list them.
- After a hard kill of a tree, `ps -l` listed 0 of the 3 rows that it listed before, in 5 of 5 runs.

### Timing

12 runs of each, on the nested case with a `node` root. "Step" is the wall time of the step process, its start included, with its `taskkill`. The loaded host ran 16 busy `node` processes.

| Measure (ms, median / maximum) | Idle        | Loaded      |
| ------------------------------ | ----------- | ----------- |
| `taskkill` alone, from Node    | 211 / 380   | 830 / 1237  |
| Step                           | 1179 / 1886 | 4657 / 5955 |
| `Win32_Process` query          | 373 / 563   | 715 / 1043  |
| first `ps -l`                  | 42 / 75     | 215 / 321   |
| handles                        | 43 / 69     | 67 / 112    |
| `taskkill` inside the step     | 222 / 364   | 930 / 1161  |
| after `taskkill`               | 33 / 72     | 194 / 270   |
| script total                   | 710 / 1114  | 2245 / 2477 |

The added time of a cancel, step median less `taskkill` median, is 1.0 s idle and 3.8 s loaded.

### Pid pin and creation time

- 300 short processes ran, then 1500 more. With the 300 handles held, 0 of the 1500 reused one of the 300 pids. With the handles released, 49 did.
- The creation time of a handle and of the query differed by at most 9 ticks of 100 ns.

## Live checks (2026-12-27)

UTC date, same host and versions, with Claude Code 2.1.358. Scripts outside the repository called the implementation.

- **Through `exec`, `node` root, nested shell and marker.** 15 cancels and 15 timeouts: 0 markers written, 0 survivors, the unrelated Git Bash command finished in 30, and each result was classified by its trigger. Two ran at once. The call settled 1.0 to 4.3 s after the trigger.
- **End order.** With members of a process group ended in `ps` row order, 2 of 10 runs wrote the marker. Decision 10 orders by parent.
- **Claude Code, model `haiku`.** One cancel and one timeout while the command ran in its shell: no marker, 0 survivors, the unrelated command finished. The call settled 2286 ms after the cancel and 827 ms after the timeout.
- **Second cancel during the step.** The time from a second `SIGINT`, raised in process 60 ms after the first, to the exit, 6 runs each (median / maximum): 1109 / 1387 ms with the step, 1075 / 1177 ms without. Every run of both left 2 survivors: the forced exit ends the same processes with and without the step.
- **Step time, idle, 12 runs** (ms, median / maximum): step 908 / 3015; `Win32_Process` query 663 / 2237; `ps -l` 23 / 111; pin 1 / 9; `taskkill` 168 / 555; end 1 / 16. A step made 14 round trips, and a pin or an end took 1 ms (median).
- **Parent shell.** The helper worked under a Git Bash parent and under a PowerShell 7 parent (3 runs: 1037 / 1276 ms).
- **Codex Windows sandbox** (`workspace-write`). Git Bash did not start: `CreateFileMapping ... Win32 error 5`.
- **Through `exec`, with `taskkill` run by the runtime (2026-12-27).** The nested shell and marker case, 5 cancels and 5 timeouts, two at once, on a host that ran other work. The unrelated Git Bash command finished in 10, and each result was classified by its trigger. 9 runs: no marker, 0 survivors, settled 1.0 to 6.4 s after the trigger. 1 cancel: the step passed its 7 s deadline and warned, 2 processes survived the tree kill, and the marker was written. That call settled 7.0 s after the trigger.
- **Step operations on the same host (2026-12-27), 8 runs, one at a time.** 7 runs took 0.9 to 6.2 s and 1 passed the deadline. In the 4 runs over 3 s, the `Win32_Process` query took 1.9 to 4.2 s, `ps -l` 0.4 to 0.9 s, and `taskkill` 0.9 to 1.7 s.
- **`taskkill` and the runtime exit (2026-12-27).** A Node runtime exited, or was killed, while an `execFile` child ran: the child was gone 0.5 s later in 3 of 3 runs of each. A detached child stayed in 6 of 6.

The timing table of the probe holds the measures under load. The implementation was not measured under a set load.

## Consequences

- A canceled or timed-out turn ends the Git Bash commands of the cases above. A cancel or a timeout takes about 1 s longer on an idle host. A turn with neither pays nothing.
- The turn keeps running during the read, so a command that completes in that time still runs its next step.
- known-limit: a process is not found when its Windows chain is broken, its MSYS parent has exited, and it left the process group (`setsid`, job control) or the group leader has exited.
- known-limit: a process that starts between the first `ps` and `taskkill`, under a parent that `taskkill` ends and outside a held process group, is not found.
- known-limit: a turn whose child has exited at the trigger gets no step. A child that exits before the step has read the Windows table gets one warning and no walk.
- known-limit: after a give-up, a command that the present kill misses can stay. A warning names only the pids that a pin had reached.
- known-limit: on a busy host the step can pass its 7 s deadline, which is such a give-up.
- known-limit: a shell of another MSYS install is not covered. A second trusted `ps` is the upgrade.
- known-limit: a process of another user is not expected in the `ps` output. It was not measured.
- known-limit: the MSYS process table is shared memory that processes of the same user can write. A forged row can name a process that started after its linking process. The step is no security boundary against such a process.
- A process that the step cannot find has no warning, for the reasons above.
- A host with no trusted `ps` logs one warning at each cancel or timeout of an agent turn.
- The hard-kill and forced-exit limits of ADR 0028 and ADR 0339 stay.

Not measured: a live turn of Copilot, OpenCode, or Antigravity; a Codex turn outside its sandbox; a real console second Ctrl+C or console close during the step; a `setsid` or job-control orphan; the implementation under a set load; and memory or disk load. The Windows verification checklist ([issue #709](https://github.com/andromarces/agent-loops/issues/709)) holds the live turns, the console case, and the loaded host.

## Alternatives

1. **Environment marker of the turn, read from `/proc/<pid>/environ`.** Not measured. The MSYS links ended every case of the table, and this form reads the environment of each MSYS process of the user.
2. **Windows job object.** Rejected. Node has no API for it. A job must hold the child from its start, so every turn pays, and a helper must call the Windows API through code that is compiled at run time.
3. **End the walked processes before `taskkill`.** Rejected without measurement. A parent that ends first breaks the Windows chain that `taskkill` needs for a process that started after the read.
4. **Report only.** Not taken. The read costs most of the step, and the end adds 33 ms (median, idle).
5. **Keep the limit.** Not taken. Each nested-shell, native, and `&` case ran its next step without the step.

## Authors

Andro Marces

## Links

- [Issue #2641](https://github.com/andromarces/agent-loops/issues/2641)
- [Pull request #2655](https://github.com/andromarces/agent-loops/pull/2655)
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0213: Filter Windows descendants of a dead turn by process creation time](0213-filter-windows-descendants-by-creation-time.md)
- [ADR 0239: End a timed-out or canceled turn command tree on POSIX](0239-end-a-timed-out-or-canceled-turn-command-tree-on-posix.md)
- [ADR 0301: Keep the pid-targeted Windows tree end and record bounded process-end evidence](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md)
- [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md)
- [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)
- [ADR 0342: Leave the current directory out of Windows program lookup](0342-leave-the-current-directory-out-of-windows-program-lookup.md)
- Implementation: `endWindowsTurn` in `src/lib/windows-turn-end.mjs`, `exec` in `src/lib/exec.mjs`, `turnExecOptions` in `src/agents/shared.mjs`. Tests: `tests/lib/windows-turn-end.test.mjs` and `tests/lib/exec.windows-turn-end.test.mjs`
- [ADR Index](README.md)
