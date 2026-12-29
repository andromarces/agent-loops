# 0352. End the Git Bash commands that the Windows tree kill of a turn misses

## Status

partially-superseded

- Superseded by [ADR 0367](0367-end-git-bash-commands-of-a-timed-out-or-canceled-test-or-setup-command.md): decision 1, the limit of the step to agent turns. `--test-cmd` and `--setup-cmd` run it too.
- Superseded by [ADR 0366: Handle Ctrl+Break and console close in batch commands](0366-handle-ctrl-break-and-console-close-in-batch-commands.md): decision 13, the statement that `batch audit` does not handle Ctrl+Break.
- Superseded by [ADR 0423](0423-extend-the-windows-give-up-wait-for-the-force-kill-after-a-late-turn-end-step.md): decision 11, the fit of the step and the force kill before the give-up at `KILL_GRACE_MS`.
- In force: decision 1 for agent turns and for every other read, and decisions 2 to 10. Also the rest of decision 11, decision 12, and the rest of decision 13.

Partially supersedes [ADR 0239](0239-end-a-timed-out-or-canceled-turn-command-tree-on-posix.md): decision 9, "Windows behavior is unchanged", for the timeout and the cancel of an agent turn.

## Date

2026-12-27

## Context

A timeout or a cancel ends the tree of an agent CLI on Windows with `taskkill /T /F`, which follows the parent links of live processes. MSYS2 (Git Bash) can leave a command, or a nested shell, whose Windows parent has exited. `taskkill` does not reach it, can report exit 0, and a nested shell then runs its next step ([issue #2641](https://github.com/andromarces/agent-loops/issues/2641)).

MSYS keeps its own parent pid and process group for each of its processes, and `ps -l` of the same install prints them with the Windows pid.

## Decision

1. **When.** Every agent turn on Windows (`claude`, `codex`, `copilot`, `opencode`, `agy`) sets `windowsTurnEnd` through `turnExecOptions`. The step runs only at the timeout or the first cancel of such a turn whose child has not exited. A turn with no timeout and no cancel starts no process and reads nothing. A read that is not a turn, such as the OpenCode session export, does not set the option.
2. **Trigger and result.** `exec` owns the trigger, as ADR 0239 decision 2 does on POSIX. It aborts execa only after the step, and settles only after the step ended or gave up. The first trigger classifies the result: a timeout gives `timedOut`, and a cancel of a live child gives `isCanceled`, also when the step ended the child first. A cancel of an exited child keeps the classification of execa.
3. **Thin helper.** The step starts one `powershell.exe` from `<SystemRoot>\System32\WindowsPowerShell\v1.0`, with System32 as its current directory and without `PSModulePath`. It answers one command line at a time on stdin: read a table, pin a pid, tell whether a held process exited, or end a held handle. It ends when stdin closes, at a `pin` or an end that arrives after its copy of the deadline, or 1 s after that deadline. It is not a `killTreeOnExit` child. JavaScript makes every decision, and the runtime runs `taskkill`. Each of these is a helper failure, and the earliest one counts: a start error, an error of stdin, stdout, or its line reader, a closed output, the exit of the process, or an error reply.
4. **Trusted `ps`.** `ps.exe` is `usr\bin\ps.exe` of the Git install that holds the `git.exe` of the first absolute `PATH` entry that has one. A `git.com`, a `.cmd` shim, and a relative entry are not taken. Paths are resolved to their real form. A `git.exe` or a `ps` inside the work tree that holds the working directory of the turn, the nearest directory with `.git`, is refused. Every read of the lookup is asynchronous, so a slow `PATH` entry holds no signal back. No path that a process of the turn supplies is run.
5. **One read.** One `Win32_Process` query reads pid, parent pid, creation time, and image path. The step goes on only when the child has still not exited and the root row names the runtime as its parent, and otherwise gives up. Those two facts tie the root row to the child. A child that exits after the root is held (decision 7) does not stop the step. Then one `ps -l` reads the MSYS pid, parent pid, group, and Windows pid. The step reads both tables before `taskkill`, and no table after it.
6. **Links.** A process is ended only when a chain of parent links from the root reaches it, and every process of that chain, the root included, has a creation time in the query and is held (decision 7). A link holds only when the linked process was created at or after the linking process. A Windows parent link and an MSYS parent link both leave only a held process: a pid that is gone, or that changed, can name another process.

   A process group ends nothing. MSYS can reuse a pid while an old member of its group lives, so a group number proves no ownership. A process is named by pid in one warning, is not taken, and extends no link, in these cases:

   - only the MSYS group of a held process links it;
   - a held process links it, and the query holds no creation time for it, as for a process that started after the query;
   - a reached process that is not held links it, and its creation time is readable and not older than that of the linking process.

7. **Pin.** For each reached process, the helper opens a process handle and returns the creation time of the handle. The runtime holds the process only when the query has a creation time for it and the time of the handle matches, to within 1 µs. An open handle keeps the pid from reuse, so every later end acts on the pinned process. The query, the later `ps` row, and a pin with the creation time of the query prove that one process existed at all three points, so no later `ps` read compares the rows. The root must be held. A root with no creation time, or with a pin that finds no process, is denied, or has another creation time, makes the step give up with one warning, whether the child still runs or not. The root is looked up by pid.
8. **Tree kill.** With the child not exited, the runtime runs `taskkill /pid <root> /T /F` as its own child. `taskkill` walks the Windows parent links from the root, so it can also reach a process that started after the read. The runtime records its exit code, or its error code when it does not start, in the process-end log ([ADR 0301](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md) decision 3). A child that exited by itself after the root pin skips only `taskkill`.

   A `taskkill` failed when its status is not 0 and not 128, or when it did not start. The present kill must then still find the tree from the root. So decision 10 leaves out the root and each held process that a chain of Windows parent links through running held processes ties to the root. The helper tells whether such a process exited. An exited one breaks the chain: after a failed `taskkill` that did end the tree, decision 10 ends every held process. Status 255 is a failure of this kind. In the [probe of this status](#this-design-2026-12-27) it came with the report that a process had no running instance, and nothing of the tree stayed.

9. **No read after the tree kill.** The task bounds the step to one read before the `taskkill`. After the `taskkill`, the parents that prove a link have ended and their MSYS pids can be reused, so a row of a later read proves no link. A process that starts after the read is therefore not found by the step.
10. **End order.** The step ends each held process that decision 8 does not leave to the present kill. Each process follows its MSYS parent, or else its Windows parent, so a shell ends before its command. The order of the `ps` rows does not decide it. No process is selected by name or command line.
11. **Deadline.** One deadline of 7 s covers the step. It is taken at the trigger, before the lookup of `ps`. The runtime checks it after the lookup, after the start of the helper, after each table, each pin, the image check of the shells, and the `taskkill`, and after each answer of an end or of an exit check, the last one included. A passed deadline gives up and starts nothing more. The helper checks its copy at a `pin` and at an end. Two things can still finish at the deadline: an end that the helper has already begun, which acts on a held handle of a proven process, and the process-end record of a `taskkill` that really ran. Both stay, because the record is evidence of a real attempt. Each give-up logs one warning that names the reason, as the child that ended before the read, no root row, a root that is not held, a helper failure, or the deadline. The runtime then ends the helper and a `taskkill` that still runs, and runs the present kill at once. The helper holds the handle of the root, so a failed or closed helper also kills a running `taskkill`. That kill is asynchronous and can follow the end of the helper, so a `taskkill` can act briefly without the pin. This is the race that [ADR 0301](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md) decision 1 accepts. A `ps` that the helper started can outlive the step: it only reads the process table. `taskkill` is a direct child of the runtime, so it also ends when the runtime exits ([live checks](#live-checks-2026-12-27)). The deadline stays inside `KILL_GRACE_MS` (10 s), which counts from the cancel. The force-kill delay of such a call is 2 s when the caller passes no `forceKillAfterDelay`, so the force kill follows a full step before the call gives up. execa validates a passed value, `null` included. The batch waits 30 s before a hard kill.
12. **Warnings.** `pids not ended` names each held pid whose end call failed. `pids not known to have ended` names each other pid that, before the deadline, the runtime held (decision 7) or a pin was denied, and that the step did not end, also one that decision 8 leaves to the present kill. A root that is not held is named only in the reason of its give-up. A reached process whose pin finds no process, or returns another creation time, is not taken and not named. One warning names the processes of decision 6 that are not taken. One names each held `bash.exe` or `sh.exe` whose image is outside the trusted install, because its descendants are not covered. The warnings of decision 6 and of the shells are logged only when the walk ends, so a step that gives up in the walk logs neither. With no trusted `ps`, the step does not run, and one warning says so. A warning holds no command line, no environment value, and no path. A failure that the module did not word itself, as a spawn or stream error, is named by its error code, or else by its error name.
13. **Forced exits.** The forced exit paths are left as they are: the second cancel (a second Ctrl+C or Ctrl+Break), console close, and the exit handler neither run nor await the step. `role dispatch` and the headless command handle Ctrl+Break ([ADR 0339](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)): there a first one is a cancel, as a first Ctrl+C is, and runs the step. `batch audit` does not handle it: there Ctrl+Break ends the process, and no step runs. A trigger whose forced signal is already aborted, as on a console close, takes the present kill at once. So does a call whose signal is aborted at its start, so that its child does no work while a step reads. A forced exit during the step can leave the commands that the step had not ended.

The relation to other ADRs: the accepted hard-kill limit of [ADR 0028](0028-end-the-windows-process-tree-when-the-runtime-exits.md) decision 4 stays. The creation-time filter extends the rule of [ADR 0213](0213-filter-windows-descendants-by-creation-time.md) and [ADR 0309](0309-leave-out-a-windows-descendant-of-a-reused-child-pid.md) to each link, with no change to the turn directory check. ADR 0301 decision 1 stays: `taskkill` gets no identity check. [ADR 0339](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md) stays unchanged.

## Probe (2026-12-27)

This record measured a design that also ended a process that only its process group linked; its decision numbers are of that design.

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

The records before the subsection "Design with one read" measured a design that read the MSYS table again after `taskkill` and ended processes that only a process group linked.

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

The timing table of the probe holds the measures of the probe script under load. [Loaded host](#loaded-host-2026-12-29) holds measures of the implementation.

### Design with one read (2026-12-27)

These records measured a design in which a Windows parent link also left a process that was not held, and the end pass ran for every held process after any `taskkill` status.

UTC date, same host and versions. Throwaway scripts called the implementation, two runs at once at most, with a cancel or a timeout 4 s after the start. Each unrelated Git Bash command finished.

- **Nested shell and marker, through `exec`.** 5 cancels and 5 timeouts: 0 markers, 0 survivors, each classified by its trigger, settled 0.9 to 1.2 s after the trigger. CPU was at 80% before the runs.
- **`&` orphan** (`( sleep N; echo x > marker ) &` in an inner shell that exits), 4 runs: the next step ran in 4. In each run 2 processes survived, and the warning named exactly those 2.
- **Loop** that starts a nested shell each 0.3 s, 10 runs: 0 left a survivor or a later line. 9 runs warned of 1 or 2 processes without a creation time or a proven link, and none of them was alive afterwards.
- **Job-control orphan** (the `&` case under `set -m`), 3 runs: missed. No warning, 2 survivors and the marker in each.
- **`setsid` orphan**, 3 runs: missed. No warning, and the marker in each. Git Bash has no `setsid` program, so its `perl` called setsid(2). These calls settled 5.1 to 5.5 s after the trigger. In 2 further direct runs the step itself took 0.9 to 1.1 s.
- **Step time, 12 runs** of the nested case (ms): median 821, maximum 1054, no warning.

### This design (2026-12-27)

UTC date, same host and versions. Throwaway scripts called the implementation, two runs at once at most, with a cancel or a timeout 4 s after the start. CPU was at 8% before the runs through `exec`. Each unrelated Git Bash command finished.

- **Nested shell and marker, through `exec`.** 5 cancels and 5 timeouts: 0 markers, 0 survivors, each classified by its trigger, settled 0.9 s after the trigger, no warning.
- **Loop** that starts a nested shell each 0.3 s, through `exec`, 10 cancels: 0 processes of the loop were listed after the call settled. 9 runs wrote one more line after the call settled, and 1 wrote none. 1 run warned of 1 process that it did not take. In 6 further timed runs, each run wrote that line 0.2 to 0.3 s after the call settled. 6 runs of the design with one read, timed the same way, each wrote it 0.3 to 0.4 s after.
- **Step time, 10 runs** of the nested case (ms): median 752, maximum 829, no warning, 0 survivors.
- **`taskkill` status.** 12 runs of `taskkill /T /F` alone on a `node` root with the loop case: status 0 in 8, 128 in 3, 255 in 1. Each run with 128 or 255 reported `There is no running instance of the task`, the child had exited, and no process of the listed tree was left.
- **Helper clock.** A helper that got a `pin` 200 ms after its deadline ended with no answer.

### Loaded host (2026-12-29)

UTC date. GitHub `windows-latest`, Windows Server 2025 10.0.26100, Git for Windows 2.56.1.windows.2, Node v26.15.1, 4 logical processors. A fake Codex CLI, a Node script, was the agent. In [run 52497198008](https://github.com/andromarces/agent-loops/actions/runs/52497198008), probe code also logged the duration and the result of each step.

- **Load.** Outside the tree of the turn, 8 busy processes, one memory process, and 2 disk writers ran. The memory process allocated 10240 or 10752 MiB of about 16378 MiB. In each loaded step, median CPU use was 100%. Median disk traffic was 113 to 170 MB/s, and the lowest available memory of a step was 709 to 2151 MiB. Each sample window also holds one second on each side of its step. The runs of ADR 0367 had their own runner and load, and these figures cover both.
- **Cases.** A `role dispatch` of a worker turn ended at its `--timeout` or by its cancel file. Each turn held a nested Git Bash shell that waited before a marker write.
- **Idle control.** One run of each case ended the shell, with no marker. The steps took 868 ms (timeout) and 614 ms (cancel).
- **Loaded.** All 12 runs, 6 of each case, passed the deadline and logged the warning of the tree kill. Their steps took 7.0 to 8.9 s, and no step finished the hold of its processes. Each shell survived the tree kill and wrote its marker, as the known limit of a busy host states. The slowest step, 8945 ms, left less than the 2 s force-kill delay of decision 11 before the 10 s give-up ([issue #2807](https://github.com/andromarces/agent-loops/issues/2807)).

## Consequences

- A canceled or timed-out turn ends the Git Bash commands that a chain of Windows or MSYS parent links through held processes reaches, as in the nested-shell cases. A cancel or a timeout takes about 1 s longer on an idle host. A turn with neither pays nothing.
- The turn keeps running during the read, so a command that completes in that time still runs its next step.
- known-limit: a process that only a process group links, as a `&` subshell whose parent shell exited, is not ended (decision 6). Its next step can run. It is named by pid when a held process leads its group and the walk ends.
- known-limit: a process is not found, and so not named, when its Windows chain is broken, its MSYS parent has exited, and it is in a group of its own, as under `setsid` or `set -m`. No link to the turn remains.
- known-limit: a process that starts after the read is not ended by the step. `taskkill` reaches it when its Windows chain is intact. Otherwise it survives. It is named only when the `ps` read lists it and a held process links it. In neither read, it cannot be found. In the loop case of the [live checks](#this-design-2026-12-27), one more line was written after the call settled.
- known-limit: a process whose parent, Windows or MSYS, ended or changed between the query and the pin of that parent is not taken, also when it runs on. So its next step can run. The parent link names it only when its creation time is readable and not older than that of the parent, and the query shows it as a Windows child, or the `ps` rows show it as an MSYS child, of that parent. Its group names it when a held process leads the group. Both need the walk to end. Otherwise no warning names it, unless another held process links it.
- known-limit: a process that was created before the Windows process that now holds the MSYS pid of its parent, as after an `exec` of that shell, is not linked, and so not named by that link.
- known-limit: a turn whose child has exited at the trigger gets no step. A child that exits before its root is held gets one warning and no walk.
- known-limit: after a failed `taskkill`, a shell that is left to the present kill can run its next step, when a command of it that the step ends, as one whose Windows parent exited, ends first. A process that exits after its exit check can leave children that neither the step nor the present kill reaches.
- known-limit: after a give-up, a command that the present kill misses can stay. After a give-up in the walk, the pid warnings list only pids that a pin had held or was denied. A later give-up can also follow the warnings of decision 6 and of the shells.
- known-limit: on a busy host the step can pass its 7 s deadline, which is such a give-up.
- known-limit: a shell of another MSYS install is not covered. A warning names it only when it is held and the walk ends. A second trusted `ps` is the upgrade.
- known-limit: a process of another user is not expected in the `ps` output. It was not measured.
- known-limit: the MSYS process table is shared memory that processes of the same user can write. A forged row can name a process that started after its linking process. The step is no security boundary against such a process.
- A host with no trusted `ps` logs one warning at each cancel or timeout that runs the step.
- The hard-kill and forced-exit limits of ADR 0028 and ADR 0339 stay.

Not measured, and held by the Windows verification checklist ([issue #709](https://github.com/andromarces/agent-loops/issues/709)):

- A live turn of Copilot, OpenCode, or Antigravity, and a Codex turn outside its sandbox.
- A real console second Ctrl+C or console close during the step.
- A failed `taskkill` that leaves its root running.

## Alternatives

1. **Environment marker of the turn, read from `/proc/<pid>/environ`.** Not measured. The MSYS links reach every case of the table, the `&` case by its group alone, and this form reads the environment of each MSYS process of the user.
2. **Windows job object.** Rejected. Node has no API for it. A job must hold the child from its start, so every turn pays, and a helper must call the Windows API through code that is compiled at run time.
3. **End the walked processes before `taskkill`.** Rejected without measurement. A parent that ends first breaks the Windows chain that `taskkill` needs for a process that started after the read.
4. **Report only.** Not taken. The read costs most of the step, and the end adds 33 ms (median, idle).
5. **Keep the limit.** Not taken. Each nested-shell, native, and `&` case ran its next step without the step.
6. **End a process that only its group links.** Rejected. It ends the `&` orphan, and it can also end a process of another owner, because MSYS can reuse the pid of a group whose old member lives.
7. **Read the tables again after `taskkill`.** Rejected (decision 9).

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
- Partially superseded by [ADR 0366](0366-handle-ctrl-break-and-console-close-in-batch-commands.md) (the `batch audit` statement of decision 13)
- Partially superseded by [ADR 0423](0423-extend-the-windows-give-up-wait-for-the-force-kill-after-a-late-turn-end-step.md) (the give-up bound of decision 11)
- Implementation: `endWindowsTurn` in `src/lib/windows-turn-end.mjs`, `exec` in `src/lib/exec.mjs`, `turnExecOptions` in `src/agents/shared.mjs`. Tests: `tests/lib/windows-turn-end.test.mjs` and `tests/lib/exec.windows-turn-end.test.mjs`
- [ADR Index](README.md)
