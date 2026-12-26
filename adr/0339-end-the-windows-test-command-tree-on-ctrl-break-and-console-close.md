# 0339. End the Windows test command tree on Ctrl+Break and console close

## Status

partially-superseded

Superseded by [ADR 0345: Skip a pending transcript rename after the forced write](0345-skip-a-pending-transcript-rename-after-the-forced-write.md): the known limit on a late asynchronous rename of the headless transcript no longer holds. In force: decisions 1 to 7, the rest of the consequences, the alternatives, the dated probe records, and the partial supersession of ADR 0028.

## Supersedes

This ADR partially supersedes [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md).

- Replaced: the recorded limit that Ctrl+Break and a console close leave the test command tree alive under `role dispatch` and the headless command, with no handler.
- In force: decisions 1 to 4, the rest of the consequences, the alternatives, and the dated probe records, which describe the code that they measured.

## Date

2026-12-26

## Context

On Windows, Ctrl+Break and a closed console window ended `role dispatch` and the headless command but left 6 processes of the test command tree alive (the console event probe of ADR 0028). Node reports Ctrl+Break as `SIGBREAK` and a console close as `SIGHUP`. Windows ends the process a few seconds after a close. `cancelOnSigInt` (ADR 0033, ADR 0036) already holds the forced exit path.

## Decision

1. **Callers.** `role dispatch` and the headless command opt in with `consoleEvents`. `batch`, `test-slot`, `body-lock`, `harness-check`, and the other `role` operations register no listener for these events.
2. **Platform.** The listeners exist on `win32` only. On POSIX, this decision registers no `SIGHUP` listener.
3. **Ctrl+Break.** `SIGBREAK` counts as a SIGINT. The first of either event cancels the run, and a later one forces the exit, with the deferral of ADR 0036 while an evidence read runs. Ctrl+Break has no close deadline. The runtime handles it as a SIGINT, with exit code 130.
4. **Console close.** `SIGHUP` runs the forced steps of ADR 0033 at once, also while an evidence read runs or an exit is deferred. It waits for no graceful cancel. The run signal aborts after the kill pass of the forced steps and before any forced write, because the abort can start another kill of the same trees by execa. The runtime then exits with code 130, unless Windows ends it first.
5. **One path.** The events add no cleanup path. The function that removes the SIGINT listener removes these listeners too.
6. **Text.** When Ctrl+Break or a close forces the exit, the log line names `SIGBREAK` or `SIGHUP`. A new cancel result of the forced steps holds the error `Interrupted by SIGINT`, for every event. The forced steps write no second `role dispatch` envelope: they keep a finished one, and they wait at most 2 s for one in flight. A headless run with no `--transcript` writes no error record. A `role dispatch` envelope of a canceled test command holds `test command canceled`, on Ctrl+Break as on Ctrl+C.
7. SIGINT keeps its result, exit code, and log text on every platform.

While a child lives, the `signal-exit` package (4.1.0, through execa) also listens for `SIGHUP` on Windows. It ends the process only when it is the only listener, so the listener of decision 4 keeps it from acting.

## Probe (2026-12-26)

UTC date. Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, PowerShell 7.6.11, pnpm 12.31.0, Claude Code 2.1.358. Product commit cff09946. The control is commit 68698f26, which has no application listener for either event. While the test child lives, `signal-exit` still registers a `SIGHUP` listener through execa. The headless runs requested the model `haiku`.

- Each run used its own `conhost.exe` window with `pwsh` as the shell. A helper process attached to that console sent the event: `GenerateConsoleCtrlEvent` for Ctrl+C and Ctrl+Break, and `WM_CLOSE` to the window for a close.
- The run held `--test-cmd "pnpm exec node tree.cjs"`, where `tree.cjs` starts three Node children, one of them detached. The test command tree has 7 processes: `cmd.exe` (the direct child), its `conhost.exe`, `pnpm.exe`, and four `node.exe`. None was in the process list of the probe console.
- The driver recorded the pid, creation time, and command line of each process that it started and of each process that its snapshots found under the probe console, before and after the event. A process that ended before the first snapshot has no record. It checked the tree 8 s after the event. The parent exit code and exit time came from a process handle. `AGENT_LOOP_KILL_LOG` named a new file for each run.
- The event under test was sent once, while the tree was live. `dispatch` means a `role dispatch --role reviewer` turn.

| Product  | Entry    | Event      | Runs | Exit code    | Tree alive 8 s after | Longest event to exit | Test slot file |
| -------- | -------- | ---------- | ---- | ------------ | -------------------- | --------------------- | -------------- |
| cff09946 | dispatch | Ctrl+Break | 6    | 130          | 0                    | 617 ms                | removed        |
| cff09946 | headless | Ctrl+Break | 6    | 130          | 0                    | 685 ms                | removed        |
| cff09946 | dispatch | close      | 6    | 130          | 0                    | 1070 ms               | stayed         |
| cff09946 | headless | close      | 6    | 130          | 0                    | 533 ms                | stayed         |
| cff09946 | dispatch | Ctrl+C     | 1    | 130          | 0                    | 581 ms                | removed        |
| cff09946 | headless | Ctrl+C     | 1    | 130          | 0                    | 571 ms                | removed        |
| control  | dispatch | Ctrl+Break | 1    | `0xC000013A` | 6                    | 16 ms                 | stayed         |
| control  | headless | Ctrl+Break | 1    | `0xC000013A` | 6                    | 2 ms                  | stayed         |
| control  | dispatch | close      | 1    | 1            | 6                    | 129 ms                | stayed         |
| control  | headless | close      | 1    | 1            | 6                    | 11 ms                 | stayed         |
| control  | dispatch | Ctrl+C     | 1    | 130          | 0                    | 620 ms                | removed        |
| control  | headless | Ctrl+C     | 1    | 130          | 0                    | 611 ms                | removed        |

- Attempts of this table: 32 valid runs, the number of runs of each row, and no attempt that failed before the event.
- In 5 of the 6 runs of each Ctrl+Break and close cell of cff09946, stderr stayed on the console. In the sixth, it went to a file. Stdout always went to a file.
- Each headless run of cff09946 wrote its transcript with `exitCode` 130 and the error `Interrupted by SIGINT`. Each headless Ctrl+Break and close control left a transcript with `exitCode` 1.
- Each `dispatch` Ctrl+Break and Ctrl+C run of cff09946 printed an error envelope with `test command canceled`, and each `dispatch` close run printed one with `Interrupted by SIGINT`. The controls printed no envelope on Ctrl+Break or close.
- Each kill record line names the test command `cmd.exe`. A Ctrl+Break or Ctrl+C record holds one `requested` line. In 11 of the 12 close runs, the record holds `0`, `requested`, `128`: the `taskkill` of the forced steps ended the tree (exit code 0) before the abort recorded `requested`. The other close run, a `dispatch` run, holds `128`, `requested`, `128`, and its record does not show which call ended the tree. The Ctrl+Break and close controls hold no record.
- The two close runs of cff09946 with stderr in a file logged `SIGHUP: ending the child processes and exiting with code 130`.

Other sets of runs:

- At cff09946, one set had 32 valid runs with the same exit codes and tree results. Its records hold a shortened command line for `conhost.exe`.
- At cff09946, a driver error on the process table stopped one set of close runs: 7 runs started, 3 recorded a valid result with an ended tree, and 4 recorded no result.
- At 08c5f10d: 32 valid runs with the same exit codes and tree results, 2 `role dispatch` Ctrl+Break attempts that failed before the event, and a close order that aborted the run before the tree end.

Not measured: a second Ctrl+Break, a close during a deferred exit or after a Ctrl+C (in-process tests cover these), an event during an agent turn, and a loaded host.

## Consequences

- On Ctrl+Break and a console close, `role dispatch` and the headless command kill the test command tree before they exit. The limits below state when a tree can survive.
- A close keeps and drops what the immediate forced exit of a second SIGINT does (ADR 0033, decisions 4 to 8). It does not use the deferral of ADR 0036 during an evidence read.
- A test slot that the runtime still holds at its exit keeps its file, which is then stale ([ADR 0039](0039-machine-wide-test-slot.md)).
- known-limit: the kill pass runs one `taskkill` per live child, each bounded at 5 s. A `taskkill` that fails or times out can leave its tree. On a close, Windows can end the runtime before the kill pass completes, and the exit code is then not 130.
- known-limit: the forced write of the headless transcript is synchronous. An asynchronous transcript write that the OS already took can finish its rename after it, which leaves the earlier content. A second SIGINT has the same window, through the same write (ADR 0033).
- A hard kill of the runtime can still leave a tree (ADR 0028, decision 4).
- Nothing reaches the descendants of a root that already exited.
- `batch`, `test-slot`, `body-lock`, `harness-check`, and the other `role` operations have no handler for these events.

## Alternatives

1. **No handler.** Rejected. The handler is small, reuses the exit path, and ended the tree in every cff09946 run of the table.
2. **Cancel first on a close, as on Ctrl+C.** Rejected. Windows ends the process a few seconds after a close, and the graceful cancel has no such bound.
3. **Abort before the kill pass on a close.** Rejected. The abort starts a kill by execa that competes with the kill pass.
4. **A job object.** Rejected in ADR 0028 for its cost.
5. **A handler for every entry point.** Rejected here. `test-slot` and `body-lock` wrap another command, and `batch` forwards a cancel to its child loops, so each needs its own decision.

## Authors

Andro Marces

## Links

- Partially superseded by [ADR 0345](0345-skip-a-pending-transcript-rename-after-the-forced-write.md) (the late-rename known limit)
- [Issue #2588: End the test command tree on Ctrl+Break and console close on Windows](https://github.com/andromarces/agent-loops/issues/2588)
- [Pull request #2608](https://github.com/andromarces/agent-loops/pull/2608)
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md)
- [ADR 0036: Bound every snapshot path read and end the evidence snapshot on a second cancel](0036-bound-every-snapshot-path-read-and-end-the-evidence-snapshot-on-a-second-cancel.md)
- Implementation: `cancelOnSigInt` in `src/lib/sigint.mjs`, with its callers in `src/cli.mjs` and `src/role/index.mjs`. Tests: `tests/lib/sigint.test.mjs`, `tests/role/index.sigint.test.mjs`, and `tests/cli.sigint.test.mjs`
- [ADR Index](README.md)
