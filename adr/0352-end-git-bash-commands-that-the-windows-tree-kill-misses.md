# 0352. End the Git Bash commands that the Windows tree kill of a turn misses

## Status

proposed

On acceptance, this ADR partially supersedes [ADR 0239](0239-end-a-timed-out-or-canceled-turn-command-tree-on-posix.md): decision 9, "Windows behavior is unchanged", for the timeout and the cancel of an agent turn.

## Date

2026-12-27

## Context

A timeout or a cancel ends the tree of an agent CLI on Windows with `taskkill /T /F`, which follows the parent links of live processes. MSYS2 (Git Bash) can leave a command, or a nested shell, whose Windows parent has exited. `taskkill` does not reach it, can report exit 0, and a nested shell then runs its next step ([issue #2641](https://github.com/andromarces/agent-loops/issues/2641)).

MSYS keeps its own parent pid and process group for each of its processes, and `ps -l` of the same install prints them with the Windows pid.

## Decision

1. **When.** Only the timeout or the first cancel of an agent turn on Windows runs the step. A turn with no timeout and no cancel reads nothing. `exec` owns the trigger, as ADR 0239 decision 2 does on POSIX, and classifies the result from the trigger, because the step ends the child before execa sees the abort.
2. **One process.** The step is one asynchronous `powershell.exe` from `<SystemRoot>\System32\WindowsPowerShell\v1.0`, with System32 as its current directory.
3. **Trusted `ps`.** `ps.exe` is `usr\bin\ps.exe` of the Git install that holds the `git.exe` of the runtime `PATH` ([ADR 0342](0342-leave-the-current-directory-out-of-windows-program-lookup.md)). A path inside the run work tree is refused. No path that a process of the turn supplies is run.
4. **Read.** One `Win32_Process` query reads pid, parent pid, creation time, and image path. Then one `ps -l` reads the MSYS pid, parent pid, group, and Windows pid.
5. **Links.** The walk starts at the root pid of the turn and goes breadth first. It takes a process for one of these links, and only when it was created at or after the process that links it:
   - its Windows parent is a taken process;
   - its MSYS parent is a taken process;
   - its MSYS process group is the MSYS pid of a taken process.
6. **Pin.** For each taken process, the step opens a process handle, then compares the creation time of the handle with the one of the query, to within 1 µs. It drops a process that differs. An open handle keeps the pid from reuse, so every later end acts on the pinned process.
7. **Tree kill.** The step runs `taskkill /pid <root> /T /F`. It ends every process with an intact Windows chain, also one that started after the read. The runtime records the result in the process-end log ([ADR 0301](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md) decision 3).
8. **Late rows.** A second `ps -l` finds each row, not yet known, whose MSYS parent or group is a held process. The step pins it when it was created at or after the root. A third `ps -l` runs only when such a row exists.
9. **End.** The step ends each held process that is still alive, in walk order, so a shell ends before its command. A process that only an MSYS link reached is ended only when the last `ps` still shows its Windows pid with the same MSYS pid. No process is selected by name or command line.
10. **Deadline.** One deadline of 7 s covers the step, from the trigger to the exit of the step process. The runtime ends a late step process. A failed, late, or unreadable step logs a warning, and the present kill runs. The deadline stays inside `KILL_GRACE_MS` (10 s), which counts from the cancel, and leaves 3 s for the present `taskkill` and the child exit. The force-kill delay of `exec` (5 s) starts at the abort, after the step, so it does not shrink. The batch waits 30 s before a hard kill.
11. **Warnings.** One warning names each held pid that was not ended. One names each `bash.exe` or `sh.exe` of the tree whose image is outside the trusted install, because its descendants are not covered. With no trusted `ps`, the step does not run, and one warning says so.
12. **Forced exits.** The second cancel, Ctrl+Break, console close, and the exit handler are unchanged. They do not run or await the step. A forced exit during the step can leave the commands that the step had not ended.

The relation to other ADRs: the accepted hard-kill limit of [ADR 0028](0028-end-the-windows-process-tree-when-the-runtime-exits.md) decision 4 stays. The creation-time filter extends the rule of [ADR 0213](0213-filter-windows-descendants-by-creation-time.md) and [ADR 0309](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md) to each link, with no change to the turn directory check. ADR 0301 decision 1 stays: `taskkill` gets no identity check.

## Probe (2026-12-27)

UTC date. Windows 11 10.0.26320, Git for Windows 2.56.1.windows.2, MSYS runtime 3.6.12, Node v27.0.0-alpha.0.5.0, Windows PowerShell 5.1.26100.10270, 16 logical processors. A script outside the repository held the steps of decisions 4 to 9. It did not hold the deadline, the warnings, or the runtime integration.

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

## Consequences

- A canceled or timed-out turn ends the Git Bash commands of the probe cases, at the added time above. A normal turn pays nothing.
- The turn keeps running during the read, so a step that completes in that time still runs its next step.
- known-limit: a process is not found when its Windows chain is broken, its MSYS parent has exited, and it left the process group (`setsid`, job control) or the group leader has exited.
- known-limit: a process that starts between the first `ps` and `taskkill`, under a parent that `taskkill` ends and outside a held process group, is not found.
- known-limit: a shell of another MSYS install is not covered. A second trusted `ps` is the upgrade.
- known-limit: a process of another user, for example under a sandbox account, is not expected in the `ps` output. It was not measured.
- known-limit: the MSYS process table is shared memory that processes of the same user can write. A forged row can name a process that started after its linking process. The step is no security boundary against such a process.
- A process that the step cannot find has no warning, for the reasons above.
- The hard-kill and forced-exit limits of ADR 0028 and [ADR 0339](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md) stay.

Not measured: a real agent CLI, a timeout trigger, a forced exit during the step, a sandboxed turn, and a host under memory or disk load.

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
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0213: Filter Windows descendants of a dead turn by process creation time](0213-filter-windows-descendants-by-creation-time.md)
- [ADR 0239: End a timed-out or canceled turn command tree on POSIX](0239-end-a-timed-out-or-canceled-turn-command-tree-on-posix.md)
- [ADR 0301: Keep the pid-targeted Windows tree end and record bounded process-end evidence](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md)
- [ADR 0309: Leave out a Windows descendant of a reused child pid](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md)
- [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)
- [ADR 0342: Leave the current directory out of Windows program lookup](0342-leave-the-current-directory-out-of-windows-program-lookup.md)
- [ADR Index](README.md)
