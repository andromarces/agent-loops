# 0031. Refuse --continue-from and --resume-interrupted while a live process holds a Claude session

## Status

partially-superseded

Superseded by [ADR 0032: Detect a live session holder on interactive init, keep the headless gap](0032-detect-a-live-session-holder-on-interactive-init.md): the match rule of decision 1 no longer holds. A process holds a session when its command line passes the id through `--session-id`, `--resume`, or `-r` (as `--flag <id>` or `--flag=<id>`), not when it names the id anywhere. The rule applies to the check of decision 5 as well. The other decisions remain in force.

Supersedes [ADR 0029: Refuse --continue-from while a live process holds a Claude session](0029-refuse-continue-from-while-a-live-process-holds-a-claude-session.md). ADR 0029 is `superseded` as a whole. This ADR carries every decision of ADR 0029 and changes decision 5.

## Date

2026-10-10

## Context

After a `SIGKILL` of the headless parent, the `claude` child of a worker turn stays alive with parent pid 1 and runs the turn to its end (ADR 0027, probe of issue #627). `--continue-from` then resumes the same session id, and the CLI prints no error. Two live processes write one session file, and the orphan can write to the work tree after the continued reviewer reports a clean tree (issue #647).

The adapter matches `Error: Session ID <id> is already in use.` only on a failed first turn. The code holds no check for a live holder of a resumed session.

The interactive `agent-loop role dispatch` path has the same exposure. On macOS, a `role dispatch` process that a hard kill ended left its `claude` child alive (probe below). On Windows, no `claude` process was found after such an end (Windows record in Consequences). The next dispatch marks the run `interrupted` and starts no child. `--resume-interrupted` then runs the turn with the kept session id, and the code held no check for a live holder. ADR 0029 read this from the code and left the path uncovered. The probe of issue #671 ran on macOS 27.2 (arm64), Node v26.11.1, Claude Code 2.1.296, with `haiku`, a scratch repository, and a separate `AGENT_LOOP_RUNS_ROOT` under the temporary directory. A `role dispatch --role worker` turn ran a Bash call that held for 70 seconds. `SIGKILL` to the dispatch pid only left the `claude` child alive with parent pid 1. The next dispatch printed `Previous turn ended uncertainly; state marked interrupted` and started no child. Before the check, `--resume-interrupted` exited 0 with the kept session id while the orphan was alive. The session file grew from 20 to 40 lines during the resumed turn. After the resumed turn, the orphan wrote its tool result and its last assistant message to the same file, which ended at 52 lines, and its Bash call wrote its marker file. Both processes wrote the session.

## Decision

1. `--continue-from` refuses to start when another live process names the session id of a Claude role in its command line. [ADR 0032](0032-detect-a-live-session-holder-on-interactive-init.md) replaced this match rule: a process holds a session only when its command line passes the id through `--session-id`, `--resume`, or `-r`. `refuseHeldSessions` in `src/lib/command-line.mjs` runs after `restoreSessions` and before any turn. The error names the role, the id, and the pid. The exit code is 1. The run writes no transcript, as for every other refusal of `--continue-from`.
2. The check reads the process table once per run, with `readProcessCommands` in `src/lib/process-ancestry.mjs`: `ps -eo pid=,command=` on macOS and Linux, and `Get-CimInstance Win32_Process` on Windows. Both are the mechanisms of the existing harness detection, but the read runs through `exec`. The read is bounded at 30 seconds, and a stall warns and lets the run continue (decision 4). On POSIX, a process that ignores SIGTERM ends about 5 seconds later, at the force-kill delay of execa, so the read ends at about 35 seconds at most. The read also ends on the cancel signal of the run, and a cancel is not a warning. It ends the run before any turn. The exit code is 130. [ADR 0033](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md) records the SIGINT decision. A first turn passes the id with `--session-id` and a resumed turn passes it with `--resume`, so a holder of either kind carries the id.
3. The check covers a Claude role whose id is a canonical UUID. A shorter id would match unrelated command lines. The process of the runtime is excluded.
4. A process table that cannot be read, or that is not read within the bound, logs a warning and lets the run continue. A refusal on that failure would block every `--continue-from` on a host without `ps` or PowerShell.
5. `agent-loop role dispatch --resume-interrupted` calls `refuseHeldSessions` with the dispatched role only. The call runs after the `interrupted` lifecycle check and before the step is charged and before `resumeDecision` is set. The messages name the flag with `deps.flag: "--resume-interrupted"`. A refusal exits 1, leaves the lifecycle `interrupted`, charges no step, and starts no child, so the same call runs again after the holder ends. Decisions 2, 3, 4, 6, and 7 apply to this path unchanged, and a cancel of the read still cancels the dispatch. The interactive instructions (`docs/orchestrator-instructions.md`) and the headless orchestrator prompt (`src/prompts/orchestrator.mjs`) state the rule that the parent does not end the live holder: the maintainer ends it or waits for it.
6. A failed read reports its reason class only: timeout, cancel, exit code, signal, spawn failure, or output that is not JSON. `ProcessReadError` carries no output of the read, and the warning prints only its reason. The process table holds the command lines of every process on the host, and those lines can carry the secrets of other programs. No error, warning, or log line holds process-table text.
7. The runtime does not wait for the holder and does not end it. A wait has no bound that fits an orphan whose turn length is unknown. An end signal would act on a process that the runtime did not start in this run, and ADR 0017 item 4 rejects that class of action. The operator ends the process or waits for it, and runs again.

## Consequences

- The reproduction of issue #647 now ends with exit 1 and a named holder, before any turn. The orphan is left alone.
- A process that passes the id through a session flag for another reason also refuses the run, for example a shell that runs `claude --resume <id>` or `grep -r <id> logs/` (ADR 0032). The error names the pid, so the operator can inspect it. The refusal is the safe side.
- A holder that does not carry a session flag with the id is not found. The check also does not cover a fresh run in the same work tree, because a fresh run holds no earlier id. An orphan from an earlier run can still write to that tree.
- The check does not run for the orchestrator or the reviewer of another CLI. Only the Claude orphan is observed (ADR 0027), so the other adapters are not verified to leave one.
- The check and the resume are not atomic. A holder that starts between them is not found.
- With the check on the interactive path, the probe sequence refused with exit 1 and `the worker session <id> is held by process <pid>`, and the orphan stayed alive. After the orphan ended, `--resume-interrupted` exited 0. A resume checks only the role that it dispatches. The Windows record below runs the Windows command on a Windows host.
- The real upper bound of the read on POSIX is about 35 seconds: the 30 second bound, then the SIGTERM, then the 5 second force-kill delay that `exec` leaves at the execa default, for a process that ignores SIGTERM. A test with a 1 second bound and a shell that ignores SIGTERM asserts that the read ends in under 12 seconds and that the process is gone. The Windows bound is not measured.
- The check costs one process-table read per continued run or resumed dispatch. On Windows, this is one PowerShell start.
- Verified on macOS 27.2 (arm64), Node v26.11.1, Claude Code 2.1.296, with `haiku` in a probe repository under the temporary directory. A real `claude -p --session-id <id>` child that ran a 40 s `Bash` call was found by `refuseHeldSessions` while alive, and was not found 1.5 s after `SIGKILL`. A full reproduction with an orphan of a killed runtime and a continued run is not repeated. Linux and Windows are not run. The Windows command is not run on a Windows host.
- Full reproduction of issue #647 on macOS (issue #708). Host: macOS 27.2 (arm64) and Node v27.0.0-alpha.0.0.0. CLI versions: Claude Code 2.1.316 and codex-cli 0.166.0. Tools: Git 2.56.0. Repository head: `4145e480`.
  - The command was the headless work-first command of ADR 0027, with `haiku` for every role and a transcript outside the work tree. The worker turn held `python3 -c 'import time; time.sleep(60)'`.
  - The driver sent `SIGKILL` to the parent 14256 ms after the spawn, and the parent exited with signal `SIGKILL` 4 ms later. At 1.5 s, the `claude` process (pid 6921) with the worker session id in its `--session-id` argument was alive with parent pid 1.
  - The continued run started 1648 ms after the signal and ended with exit code 1 in 124 ms. It dispatched no turn. The stderr holds `the worker session 3a5b370a-d254-4fc4-af7e-d535ea9abfae is held by process 6921, a leftover of an earlier run`.
  - It ends `End that process, or wait for it to finish, and run again`. The stdout held only the two lines of the process-table read, `ps started` and `ps finished in 23ms (exit 0)`.
  - The driver ended the six recorded processes by exact pid, and a later check found none alive.
- Windows record (issue #672, item of the Windows checklist of issue #709, probe on 2026-12-25 UTC). Host: Windows 11 Pro Insider Preview 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, Claude Code 2.1.358, Git 2.56.1.windows.1, `powershell.exe` 5.1.26100.10270, commit `fb722f48`. Each probe ran in a disposable Git repository under the temporary directory, with a separate `AGENT_LOOP_RUNS_ROOT` and `haiku` for every role. The driver removed the `CLAUDE*` variables of its own session from the probe environment.
  - `--continue-from` with a live holder. A headless work-first run wrote a transcript. The probe set its worker id to a fresh UUID, and started `claude -p --session-id <id> --model haiku --output-format json --verbose` with a 150 s `Bash` call and the role marker on stdin. `--continue-from` exited 1 with `--continue-from: the worker session <id> is held by process <pid>, a leftover of an earlier run. End that process, or wait for it to finish, and run again.`, with the pid of that holder. It finished no turn and wrote no transcript. The holder had the same pid and creation time before and after the call.
  - Control: after the holder ended, the same command exited 0, and its transcript kept that worker id.
  - The sequence of issue #671. A `role dispatch` worker turn ran a 150 s `Bash` call. `taskkill /F /PID <pid>` ended the dispatch process only. The first read after that end found no `claude` process with the id, and its record was logged 10.7 s after the logged `taskkill` result. The exit mechanism of the child is not established. The next call marked the run `interrupted` and exited 1. `--resume-interrupted` then exited 0, ran the turn, and left the lifecycle `active`, while the command processes of the `Bash` call still ran. The refusal of this sequence against an orphan is therefore not verified on Windows.
  - Supplementary sample with a holder that the probe started, not an orphan. On an `interrupted` run, a live `claude -p --resume <id>` made `--resume-interrupted` exit 1 with `the worker session <id> is held by process <pid>`. The lifecycle stayed `interrupted`, `stepsUsed` stayed 1, and the holder stayed alive. Control: after the holder ended, the same call exited 0 and `stepsUsed` read 2.
  - Process-table read time: one `readProcessCommands` call took 537 ms and listed 500 processes. Five calls took 488 to 548 ms. The time holds the `powershell.exe` start, the `Get-CimInstance Win32_Process` query, `ConvertTo-Json`, and the JSON parse. The 30 s bound is not measured.
- Live SIGINT during the process-table read of `--resume-interrupted` on macOS, 2026-11-02 (decision 2). Host: macOS 27.2 (Darwin 27.2.0, arm64), build 26B123, Node v27.0.0-alpha.0.0.0, agent-loop source `7274986`. The record holds `sw_vers -productVersion` 27.2, the build, the source revision, and the shell identity. It holds the environment fields `AGENT_LOOP_TEST_SLOT_HELD`, `AGENT_LOOP_RUNS_ROOT`, `AGENT_LOOP_SESSION_RECORDS_ROOT`, `AGENT_LOOP_TEST_SLOTS_ROOT`, `TMPDIR`, and `PATH_prefix`. A logging `ps` shim on `PATH` slept 6 s and wrote its pid, parent pid, start time, and arguments to a file. The probe waited for the shim line with `-eo pid=,command=`, the holder read, then sent one SIGINT to the dispatch pid.
  - A real `role dispatch` init ran in a disposable repository. A cancel of its first turn left the lifecycle `interrupted` and the Claude session id `c0d06c61-d46d-4108-9e46-da71ba4ed809`.
  - A real `role dispatch --resume-interrupted` ran on that state. The dispatch pid was 54283, and the shim pid 54512 was alive at the signal time `2026-11-01T21:15:54.120Z`.
  - The dispatch exited 130 with the stdout envelope `{"status":"error","error":"Interrupted by SIGINT"}`. The stderr held only `[agent-loop] info: ps started`.
  - The lifecycle stayed `interrupted`, `stepsUsed` stayed 1, and the state file kept its SHA-256.
  - The observed descendants were pids 54512 and 54514. Each had `alive: false` at a fresh check 300 ms after the exit.
  - Mutant: a source copy with the `isCanceled` branch of `errorResult` removed exited 1 with `process table read was canceled`. The check failed as required.

## Alternatives

1. **Wait for the holder**: rejected. The turn length of an orphan is unknown, and the run would hang on a stuck process.
2. **End the holder first**: rejected. The runtime would signal a process it did not start in this run, and a pid match on a command line can hit an unrelated process.
3. **Check on every resumed turn, in the adapter**: rejected. A resume inside one run follows a turn of the same run that has ended. The orphan appears only after a parent crash, so one check before the first turn covers it, and the check costs a PowerShell start per turn on Windows.
4. **A lock file per session id**: rejected. A hard kill leaves a stale lock, and ADR 0020 shows that a claim file needs a writer liveness check. The CLI owns the session file, so a lock of the runtime cannot stop its writers. The process table already answers the question.
5. **Use the transcript and `kill(pid, 0)` with a recorded child pid**: rejected. The transcript holds no child pid, and a pid can be reused.
6. **Check at every dispatch, not only `--resume-interrupted`**: rejected. Only `--resume-interrupted` reuses the id of a turn that ended uncertainly, so one check there covers the orphan, and a normal dispatch pays no process-table read.

## Authors

Andro Marces

## Links

- [Pull request #660](https://github.com/andromarces/agent-loops/pull/660)
- [Pull request #683](https://github.com/andromarces/agent-loops/pull/683)
- [Issue #671](https://github.com/andromarces/agent-loops/issues/671)
- [Issue #647](https://github.com/andromarces/agent-loops/issues/647)
- [Issue #627](https://github.com/andromarces/agent-loops/issues/627)
- [Issue #708: Verification checklist: macOS](https://github.com/andromarces/agent-loops/issues/708)
- [Issue #709: Verification checklist: Windows](https://github.com/andromarces/agent-loops/issues/709)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0029: Refuse --continue-from while a live process holds a Claude session](0029-refuse-continue-from-while-a-live-process-holds-a-claude-session.md)
- [ADR 0032: Detect a live session holder on interactive init, keep the headless gap](0032-detect-a-live-session-holder-on-interactive-init.md)
- [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md)
- Implementation: `refuseHeldSessions` in `src/lib/command-line.mjs`, `readProcessCommands` in `src/lib/process-ancestry.mjs`, the call in `src/cli.mjs`, and `dispatchLocked` in `src/role/dispatch.mjs`. Documented in [Continue a run](../docs/reference/usage.md#continue-a-run) and [Recovery after compaction or restart](../docs/orchestrator-instructions.md#recovery-after-compaction-or-restart).
- [Pull request #2554: Record the Windows orphan and held-session probes](https://github.com/andromarces/agent-loops/pull/2554)
- [ADR Index](README.md)
