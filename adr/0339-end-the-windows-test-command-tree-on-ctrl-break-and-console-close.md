# 0339. End the Windows test command tree on Ctrl+Break and console close

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md).

- Replaced: the recorded limit that Ctrl+Break and a console close leave the test command tree alive under `role dispatch` and the headless command, with no handler.
- In force: decisions 1 to 4, the rest of the consequences, the alternatives, and the dated probe records, which describe the code that they measured.

## Date

2026-12-26

## Context

On Windows, Ctrl+Break and a closed console window ended `role dispatch` and the headless command but left 6 processes of the test command tree alive (the console event probe of ADR 0028). Node reports Ctrl+Break as `SIGBREAK` and a console close as `SIGHUP`. Windows ends the process a few seconds after a close. `cancelOnSigInt` (ADR 0033, ADR 0036) already holds an exit path that ends every recorded tree.

## Decision

1. **Callers.** `role dispatch` and the headless command opt in with `consoleEvents`. `batch`, `test-slot`, `body-lock`, `harness-check`, and the other `role` operations register no listener for these events.
2. **Platform.** The listeners exist on `win32` only. POSIX `SIGHUP` keeps its default action.
3. **Ctrl+Break.** `SIGBREAK` counts as a SIGINT. The first of either event cancels the run, and a later one forces the exit, with the deferral of ADR 0036 while an evidence read runs. Ctrl+Break has no close deadline. Exit code 130.
4. **Console close.** `SIGHUP` cancels the run and runs the forced steps of ADR 0033 at once, also while an evidence read runs or an exit is deferred. It waits for no graceful cancel. Exit code 130.
5. **One path.** The events add no cleanup path. The function that removes the SIGINT listener removes these listeners too.
6. **Text.** The log line of a forced exit names its event (`SIGBREAK` or `SIGHUP`). The recorded error stays `Interrupted by SIGINT`, the one cancel text of every event.
7. SIGINT keeps its result, exit code, and log text on every platform.

While a child lives, the `signal-exit` package (4.1.0, through execa) also listens for `SIGHUP` on Windows. It ends the process only when it is the only listener, so the listener of decision 4 keeps it from acting.

## Probe (2026-12-26)

UTC date. Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, PowerShell 7.6.11, pnpm 12.31.0, Claude Code 2.1.358. Product commit 08c5f10d. The control is commit 68698f26, which has no listener for either event. The headless runs requested the model `haiku`.

- Each run used its own `conhost.exe` window with `pwsh` as the shell. A helper process attached to that console sent the event: `GenerateConsoleCtrlEvent` for Ctrl+C and Ctrl+Break, and `WM_CLOSE` to the window for a close.
- The run held `--test-cmd "pnpm exec node tree.cjs"`, where `tree.cjs` starts three Node children, one of them detached. The test command tree has 7 processes: `cmd.exe` (the direct child), its `conhost.exe`, `pnpm.exe`, and four `node.exe`. None was in the process list of the probe console.
- Each process was recorded by pid and creation time before the event and checked 8 s after it. The parent exit code and exit time came from a process handle. `AGENT_LOOP_KILL_LOG` named a new file for each run.
- The event under test was sent once, while the tree was live. `dispatch` means a `role dispatch --role reviewer` turn.

| Product  | Entry    | Event      | Runs | Exit code    | Tree alive 8 s after | Longest event to exit | Test slot file |
| -------- | -------- | ---------- | ---- | ------------ | -------------------- | --------------------- | -------------- |
| 08c5f10d | dispatch | Ctrl+Break | 6    | 130          | 0                    | 2201 ms               | removed        |
| 08c5f10d | headless | Ctrl+Break | 6    | 130          | 0                    | 1096 ms               | removed        |
| 08c5f10d | dispatch | close      | 6    | 130          | 0                    | 1580 ms               | stayed         |
| 08c5f10d | headless | close      | 6    | 130          | 0                    | 1749 ms               | stayed         |
| 08c5f10d | dispatch | Ctrl+C     | 1    | 130          | 0                    | 1362 ms               | removed        |
| 08c5f10d | headless | Ctrl+C     | 1    | 130          | 0                    | 633 ms                | removed        |
| control  | dispatch | Ctrl+Break | 1    | `0xC000013A` | 6                    | 3 ms                  | stayed         |
| control  | headless | Ctrl+Break | 1    | `0xC000013A` | 6                    | 45 ms                 | stayed         |
| control  | dispatch | close      | 1    | 1            | 6                    | 15 ms                 | stayed         |
| control  | headless | close      | 1    | 1            | 6                    | 13 ms                 | stayed         |
| control  | dispatch | Ctrl+C     | 1    | 130          | 0                    | 1088 ms               | removed        |
| control  | headless | Ctrl+C     | 1    | 130          | 0                    | 632 ms                | removed        |

- In 5 of the 6 runs of each Ctrl+Break and close cell of 08c5f10d, stderr stayed on the console. In the sixth, it went to a file. Stdout always went to a file.
- Each headless run of 08c5f10d wrote its transcript with `exitCode` 130. Each headless Ctrl+Break and close control left a transcript with `exitCode` 1.
- Each `dispatch` Ctrl+Break run of 08c5f10d printed an error envelope with `test command canceled`, and each `dispatch` close run printed one with `Interrupted by SIGINT`. The controls printed no envelope on either event.
- The kill record of a Ctrl+Break run holds `requested` lines only. That of a close run also holds `taskkill` results of 128 (no process has the pid).
- The two close runs with stderr in a file logged `SIGHUP: ending the child processes and exiting with code 130`.

Not measured: a second Ctrl+Break, a close during a deferred exit or after a Ctrl+C (in-process tests cover these), an event during an agent turn, and a loaded host.

## Consequences

- Ctrl+Break and a console close end the recorded trees under `role dispatch` and the headless command.
- A close keeps and drops what a second SIGINT does (ADR 0033, decisions 4 to 8). The test slot file can stay, and the next wrapper reclaims it as stale ([ADR 0039](0039-machine-wide-test-slot.md)).
- known-limit: the forced steps run one `taskkill` per live child, each bounded at 5 s. Windows can end the runtime before they finish when a `taskkill` is slow or many children are live.
- A hard kill of the runtime still leaves a tree (ADR 0028, decision 4).
- Nothing reaches the descendants of a root that already exited.
- `batch`, `test-slot`, `body-lock`, `harness-check`, and the other `role` operations have no handler for these events.

## Alternatives

1. **No handler.** Rejected. The handler is small, reuses the exit path, and ended the tree in every run.
2. **Cancel first on a close, as on Ctrl+C.** Rejected. Windows ends the process a few seconds after a close, and the graceful cancel has no such bound.
3. **A job object.** Rejected in ADR 0028 for its cost.
4. **A handler for every entry point.** Rejected here. `test-slot`, `body-lock`, and `batch` have their own signal paths.

## Authors

Andro Marces

## Links

- [Issue #2588: End the test command tree on Ctrl+Break and console close on Windows](https://github.com/andromarces/agent-loops/issues/2588)
- [Pull request #2608](https://github.com/andromarces/agent-loops/pull/2608)
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md)
- [ADR 0036: Bound every snapshot path read and end the evidence snapshot on a second cancel](0036-bound-every-snapshot-path-read-and-end-the-evidence-snapshot-on-a-second-cancel.md)
- Implementation: `cancelOnSigInt` in `src/lib/sigint.mjs`, with its callers in `src/cli.mjs` and `src/role/index.mjs`. Tests: `tests/lib/sigint.test.mjs`, `tests/role/index.sigint.test.mjs`, and `tests/cli.sigint.test.mjs`
- [ADR Index](README.md)
