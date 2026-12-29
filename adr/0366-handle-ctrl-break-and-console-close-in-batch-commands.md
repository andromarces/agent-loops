# 0366. Handle Ctrl+Break and console close in batch commands

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md).

- Replaced: the statements of decision 1 and the last consequence that `batch` handles neither event.
- In force: decision 1 for the other commands, decisions 2 to 7, the rest of the consequences, the alternatives, and the dated probe records.

It also partially supersedes [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md).

- Replaced: the statement of decision 13 that `batch audit` does not handle Ctrl+Break.
- In force: the rest of decision 13 and every other decision.

## Date

2026-12-26

## Context

On Windows, `batch start`, `batch resume`, and `batch audit` registered no listener for Ctrl+Break (`SIGBREAK`) or a console close (`SIGHUP`). Both events ended the runtime at once and left the agent processes alive ([issue #2664](https://github.com/andromarces/agent-loops/issues/2664)). `batch resume` then failed a loop that had a leftover agent and a clean work tree, with reason `exit-1`. The relaunch refused the session that the leftover process still held ([ADR 0032](0032-detect-a-live-session-holder-on-interactive-init.md)). `batch audit resume` still continued an audit, beside the leftover processes.

## Decision

1. **Callers.** The supervisor of `batch start` and `batch resume` handles both events. `batch audit start`, `resume`, and `approve` opt in to `cancelOnSigInt` with `consoleEvents`. The other `batch` commands register no listener for these events.
   - The listeners exist from the start of the supervisor or the audit run. An earlier Ctrl+Break or close ends the command by default, as Ctrl+C does.
   - That earlier phase reads Git, the stored batch or audit state, and sometimes the repository slug through `gh`. It writes no batch store, no audit state, and no claim.
   - `batch start` and `batch resume` can have started the idle-sleep helper in that phase.
2. **Platform.** The listeners exist on `win32` only. POSIX gets no new listener.
3. **Ctrl+Break.** `SIGBREAK` counts as a SIGINT. In a batch, the first of either event cancels the loops, and a later one attempts to end the child trees. In an audit, decision 3 of ADR 0339 applies. A first Ctrl+Break therefore also runs the turn end step of ADR 0352.
4. **Console close of a batch.** `SIGHUP` runs the SIGINT listener of the supervisor twice. The second run makes one synchronous, bounded `taskkill` attempt per registered headless child tree before the listener returns. A child still in its spawn gets the cooperative cancel at its registration. The batch waits for no graceful cancel, because Windows ends the process a few seconds after a close.
5. **Console close of an audit.** The forced steps of decision 4 of ADR 0339 apply.
6. **Ctrl+C.** Ctrl+C keeps its result, exit code, and log text.
7. **Recovery.** A close adds no recovery step. `batch resume` and `batch audit resume` continue from what the runtime left, within the known limits below.

## Probe (2026-12-26)

UTC date. GitHub Actions `windows-latest`, image `windows-2025-vs2026`, Windows 10.0.26100, Node v26.15.1, git 2.56.1.windows.2, PowerShell 7.6.11 and 5.1.26100.34029. "Before" is commit cdb85944. "After" is commit 8e9dff2a. Its `src` differs from that of this change only in comments, usage text, and help text, so the measured behavior code is the same. The record is [run 52019798673](https://github.com/andromarces/agent-loops/actions/runs/52019798673).

- The agent CLI and `gh` were fakes. Each agent started one tool process and then hung. The repository had a local `origin`.
- A batch held three task items in three loops: one `review-only` and two `work-first`. The worker of the third item left an uncommitted file. An audit held two reviewers.
- For Ctrl+C and Ctrl+Break, a helper attached to the console of the CLI and called `GenerateConsoleCtrlEvent`. Only the CLI was on that console.
- For a close, the CLI ran in a pseudoconsole, and `ClosePseudoConsole` closed it. That call sends `CTRL_CLOSE_EVENT` to the attached process.
- The probe listed the processes 8 s after the event. Then it ran `batch resume` or `batch audit resume` with agents that did not hang.
- "Call to exit" runs from the `GenerateConsoleCtrlEvent` or `ClosePseudoConsole` call to the recorded exit of the CLI.

| Code   | Command | Event      | Exit code    | Call to exit | Processes left | State after the event         | Resume                                    |
| ------ | ------- | ---------- | ------------ | ------------ | -------------- | ----------------------------- | ----------------------------------------- |
| before | batch   | Ctrl+C     | 130          | 1706 ms      | 0              | loops `interrupted`, 3 claims | a, b `succeeded`, c `needs-owner`         |
| before | batch   | Ctrl+Break | `0xC000013A` | 36 ms        | 9              | loops `running`, 3 claims     | a, b `failed` (`exit-1`), c `needs-owner` |
| before | batch   | close      | 1            | 40 ms        | 9              | loops `running`, 3 claims     | a, b `failed` (`exit-1`), c `needs-owner` |
| before | audit   | Ctrl+C     | 130          | 724 ms       | 0              | audit `interrupted`           | `created`                                 |
| before | audit   | Ctrl+Break | `0xC000013A` | 22 ms        | 3              | audit `running`, lock stays   | `created`                                 |
| before | audit   | close      | 1            | 24 ms        | 3              | audit `running`, lock stays   | `created`                                 |
| after  | batch   | Ctrl+C     | 130          | 1638 ms      | 0              | loops `interrupted`, 3 claims | a, b `succeeded`, c `needs-owner`         |
| after  | batch   | Ctrl+Break | 130          | 1635 ms      | 0              | loops `interrupted`, 3 claims | a, b `succeeded`, c `needs-owner`         |
| after  | batch   | close      | 130          | 316 ms       | 0              | loops `interrupted`, 3 claims | a, b `succeeded`, c `needs-owner`         |
| after  | audit   | Ctrl+C     | 130          | 721 ms       | 0              | audit `interrupted`           | `created`                                 |
| after  | audit   | Ctrl+Break | 130          | 702 ms       | 0              | audit `interrupted`           | `created`                                 |
| after  | audit   | close      | 130          | 145 ms       | 0              | audit `running`, lock stays   | `created`                                 |

- Item c stopped as `needs-owner` because its work tree held the uncommitted file. It did so after each event, Ctrl+C included.
- The claims of each batch row named a dead process after the event. One claim, of item c, stayed after the resume.
- Each leftover set of a batch was 3 agents, 3 tool processes, and 3 `conhost.exe`. Each leftover set of an audit was 1 of each. All of them were still alive after the resume.
- The `before` relaunches of items a and b printed `--continue-from: the <role> session <id> is held by process <pid>, a leftover of an earlier run.`
- In the `after` batch rows, each loop transcript held exit code 130 after Ctrl+C and Ctrl+Break. After a close it held 1 and no error.
- After Ctrl+Break, the `after` audit started the same processes as after Ctrl+C: `powershell.exe`, `taskkill.exe`, `node.exe`, and four `git`. The `before` audit started none. `powershell.exe` is the helper of the turn end step.
- The `after` close of an audit logged `SIGHUP: ending the child processes and exiting with code 130`.

A headless child that outlives its supervisor was built by hand, because no close of the table left one. The probe closed an `after` batch. Then it started the command of item b again and put its pid in the checkpoint of b. `batch resume` ran item a and did not run item b for 30 s. After the probe ended that child, the resume ran item b. So two processes did not work on one item.

An earlier run, [52016653041](https://github.com/andromarces/agent-loops/actions/runs/52016653041), posted `WM_CLOSE` to the console window. No close arrived, and the probe ended each CLI with `TerminateProcess` after 180 s. That hard end of the batch supervisor left agent processes alive, and `batch resume` failed the loops of items a and b.

## Consequences

- Within the known limits below, `batch resume` can continue a batch after a Ctrl+Break or a console close. No process stayed in the measured cases.
- A first Ctrl+Break gives each loop the graceful cancel of a first Ctrl+C.
- A close requests the cancel of each registered child and does not wait for it. A child can be killed before it finishes the cancel.
- known-limit: a close does not wait for the turn end step of ADR 0352, so that step can be missing or incomplete. A Git Bash command that `taskkill` misses can then stay, as after a second Ctrl+C. The fake agents used no Git Bash.
- An audit close leaves the audit `running` with its lock file. `batch audit resume` reclaims the lock of the dead process.
- known-limit: Windows can end the runtime before it writes the checkpoints of a close. A loop can then stay `running`. No run measured this case.
- known-limit: a canceled or killed child can end before it writes a transcript segment for its attempt. This covers a registered child that the kill ends, and a late child that reads its cancel file early. The step count is then unproved, and `batch resume` stops the loop as `needs-owner` with reason `unverified-steps`. The exit code of an earlier attempt can decide the loop first. A second Ctrl+C has the same result. The owner runs `batch answer` with `abandon` or `skip`, which keeps the work tree, releases the claim, and resumes nothing.
  - The kill stays. An agent process that survives its headless child holds the session, and the relaunch then fails, as the `before` rows show. A live headless child with a recorded pid and start time makes the resume wait instead.
  - Note, 2026-12-29 (issue #2796): the claim release of that `abandon` or `skip` answer is a request. `releaseOwnClaim` in `src/batch/store.mjs` can keep the claim, as the [note in ADR 0106](0106-foreground-batch-scheduling.md) states.
- known-limit: Windows can end the runtime before a late child registers, and that child then gets no cancel request. Its checkpoint stays `running`, with a charged attempt and no pid. `batch resume` waits only for a recorded pid, so it does not wait for that child. With no transcript, it stops the loop as `needs-owner` with reason `unverified-steps`. No run measured this case.
- known-limit: the close makes one `taskkill` attempt per registered headless child, each bounded at 5 s. An attempt that fails or times out can leave its tree. On a loaded host, Windows can end the runtime before the last attempt, and the processes of a missed child can then stay.
- known-limit: the run signal requests an asynchronous kill of a setup command or a `gh` call. A close can end the runtime before that kill completes.
- known-limit: a `TerminateProcess` or a crash of the runtime can still leave agent processes (decision 4 of ADR 0028). `batch resume` can then fail such a loop, as the `before` rows show.
- [ADR 0370](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md) narrows two of these limits. A proven interrupted worker turn can resume, because the transcript is written before the worker CLI starts. When a live process holds the Claude session of that turn, the resume stops the loop as `needs-owner` and spends no attempt. The probe rows were measured without ADR 0370.

Not measured: a close of a `conhost.exe` or Windows Terminal window, and a second Ctrl+Break on a real console. Also not measured: a real agent CLI, a loaded host, and an event during a child spawn, a setup command, or a batch wait. No run sent an event during an audit consolidation or an issue creation. The Windows verification checklist ([issue #709](https://github.com/andromarces/agent-loops/issues/709)) holds these cases.

Also not measured: a console event sent to an active `batch resume` or `batch audit resume`. No run measured a real recovery of a `running` checkpoint with a dead pid and no leftover process. `batch resume` runs the supervisor of `batch start`, and `batch audit resume` installs the listeners of `batch audit start`. That shared code path is the reason for the expected result, not a measurement. In-process tests cover a close of a resumed batch and a resume past a dead pid. The same checklist holds both cases.

## Alternatives

1. **No close handler for a batch.** Rejected. The old code left agent processes, and `batch resume` failed loops.
2. **A graceful cancel on a close.** Rejected. Windows ends the process a few seconds after a close, and a batch cancel waits up to 30 s.
3. **`cancelOnSigInt` in the batch supervisor.** Rejected. The supervisor already holds both steps in its SIGINT listener. A second SIGINT of `cancelOnSigInt` runs its forced exit. That changes a second Ctrl+C of a batch, which attempts to end the child trees and then writes the checkpoints.
4. **A resume that ends a leftover session holder.** Rejected. It ends a process that the resume did not start.
5. **A hard kill at registration.** Rejected. It can end a late child before its first transcript write. The cooperative cancel gives the child the chance to write its transcript. A late child already got it after a second Ctrl+C before this decision.

## Authors

Andro Marces

## Links

- [Issue #2664: Handle Ctrl+Break and a console close in batch commands on Windows](https://github.com/andromarces/agent-loops/issues/2664)
- [Pull request #2675](https://github.com/andromarces/agent-loops/pull/2675)
- [Issue #709: Verification checklist: Windows](https://github.com/andromarces/agent-loops/issues/709)
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0032: Detect a live session holder on interactive init, keep the headless gap](0032-detect-a-live-session-holder-on-interactive-init.md)
- [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md)
- [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)
- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md)
- Implementation: `runBatchWithListeners` in `src/batch/supervisor.mjs` and `runAuditCommand` in `src/batch/cli.mjs`. Tests: `tests/batch/supervisor.bounded-reads.test.mjs` and `tests/batch/cli.test.mjs`
- [ADR Index](README.md)
