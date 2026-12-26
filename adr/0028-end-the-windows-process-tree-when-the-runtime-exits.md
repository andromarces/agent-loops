# 0028. End the Windows process tree of a child when the runtime exits

## Status

partially-superseded

- Superseded by [ADR 0339](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md): the recorded limit that Ctrl+Break and a console close leave the test command tree alive under `role dispatch` and the headless command, with no handler.
- In force: decisions 1 to 4, the rest of the consequences, the alternatives, and the dated probe records.

## Date

2026-10-10

## Context

Every runtime child (`exec`, `runGh`, `assertGitWorkTree`, and the test command of ADR 0017) starts with execa `cleanup: true` and `killDescendants: true`. On Windows, a parent that called `process.exit` while a nested `pnpm exec` run was live left that run alive. Only the direct `cmd.exe` child ended (issue #612, probe of issue #602).

Cause, from the execa 10.1.0 source and the probes below: `cleanup` runs `taskkill /pid <pid> /T /F` through an asynchronous `execFile` inside the exit handler, and `taskkill /T` cannot find the descendants of a process that exited. The tree survived that path.

Probes on 2026-10-10 (Windows 11 Pro 10.0.26220, Node v26.8.1, pnpm 12.10.1, execa 10.1.0). Parent runs `pnpm exec node hang.cjs` with the options above, then exits after 4 s to 12 s. A script outside the repository counted the processes with the `hang.cjs` path in the command line 4 s to 5 s after the parent exit.

| Parent exit                            | Handler                                                                | Alive after                                       |
| -------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------- |
| `process.exit(0)`                      | execa `cleanup` only                                                   | 2 (`pnpm.exe`, `node.exe`) in every run, 5 delays |
| `process.exit(0)`                      | execa `cleanup` and a synchronous `taskkill /T /F` in the `exit` event | 0                                                 |
| `process.kill(process.pid, "SIGKILL")` | the same synchronous `taskkill`                                        | 2                                                 |

A parent that the Vitest runner spawned lost its nested run at once with or without the handler. The runner tree cleans up there, so the test starts the parent outside it.

## Decision

1. `killTreeOnExit` in `src/lib/exec-tree.mjs` wraps each `execa` call that sets `killDescendants`. `exec` and `execBounded` in `src/lib/exec.mjs` call it directly, as do the nested run of `tests/setup-tmpdir.test.mjs` and the child of `tests/lib/sigint.test.mjs`. `runGh`, `assertGitWorkTree`, and the `--test-cmd` run reach it through `execBounded`. On Windows it records the run and registers one `process.on("exit")` handler. Off Windows it changes nothing: execa signals the process group in its own exit handler. A spawn with no pid, or a pid that is not a positive integer, is not recorded.
2. For each recorded run, the handler runs `taskkill /pid <pid> /T /F` with `spawnSync`, so the call finishes before the parent ends. It skips a run that settled, and a child that exited (read from the Node child process that execa wraps), because the OS can reassign the pid of an exited child. It never signals by name, by environment, or by a host-wide scan (ADR 0017 item 4).
3. The handler runs `taskkill.exe` from `<SystemRoot>\System32` only, where `SystemRoot` or `windir` is a drive-absolute path, as execa does. It never uses a relative path or a `PATH` lookup. If neither variable is valid, it logs a warning and kills the direct child only. Each call has a 5 s bound. The log depends on the result. Exit code 0 logs `debug` that the tree ended. Exit code 128 (no process has the pid) logs `debug` that taskkill found no process and did not check descendants: it is neither a failure nor a confirmed kill, because `taskkill /T` walks the parent links of a live root only. Any other result, including an error or a timeout, logs at `warn` level. The handler never throws, so the remaining runs still get their kill.
4. **Accepted limit.** A parent that a hard kill ends (`TerminateProcess`, Task Manager, `taskkill /F` on the parent) runs no handler, and processes of its nested run can survive (Windows worker record in [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)). Neither Node nor execa exposes a Windows job object, and a native addon or helper process would add a dependency for a rare case. The repository owner accepted this limit (issue #635).

## Consequences

- Cleanup is conditional. A runtime that exits through `process.exit`, a fatal error, or a normal end ends the tree of each recorded run whose root is alive at exit, if `taskkill` runs and succeeds within its 5 s bound. It reports nothing for a descendant of a root that already exited, and it does not check that a tree ended beyond the `taskkill` exit code.
- A hard kill of the runtime, and a signal that ends it with no `exit` event, can still leave a tree. The operator ends it by hand. In the [console event probe](#console-event-probe-2026-12-25), Ctrl+Break and a console close left 6 processes of a test command tree alive. Superseded by [ADR 0339](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md) for `role dispatch` and the headless command, which handle both events.
- The exit handler blocks the exit for the length of one `taskkill` per live child, up to 5 s each. No total deadline spans the live runs, so n live runs can delay the exit by up to 5 s times n. The runtime has few concurrent children, so the limit stays unmitigated, and a total deadline is the upgrade if that changes. A run that `taskkill` fails to end, or whose bound expires, can leave its tree, and the `warn` line names it.
- A run that no wrapped call started has no handler. The `git` calls of `src/lib/local-files.mjs` and the `copilot` launcher set no `killDescendants` and stay out of scope.
- The repository owner approved the hard-kill limit of decision 4 (issue #635).

## Console event probe (2026-12-25)

UTC date. Windows 11 Pro Insider Preview 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, PowerShell 7.6.11, pnpm 12.31.0, Claude Code 2.1.358, product commit 140133d6 ([issue #709](https://github.com/andromarces/agent-loops/issues/709), [issue #636](https://github.com/andromarces/agent-loops/issues/636)). The headless runs requested the model `haiku`, and the saved history of each records `claude-sonnet-5-6`.

- Each run used its own `conhost.exe` window with `pwsh` as the shell. A helper process attached to that console sent the event: `GenerateConsoleCtrlEvent` for Ctrl+C and Ctrl+Break, and `WM_CLOSE` to the window for a close.
- The run held `--test-cmd "pnpm exec node tree.cjs"`, where `tree.cjs` starts three Node children, one of them detached. The test command tree has 7 processes: `cmd.exe` (the direct child), its `conhost.exe`, `pnpm.exe`, and four `node.exe`. None was in the process list of the probe console.
- Every descendant was listed before the event and checked 8 s after it. `AGENT_LOOP_KILL_LOG` named a new file for each run.
- The control ran the same command under a Node parent with no `SIGINT` listener and no exit handler.

| Parent          | Event      | Runs | Parent exit code | Test command tree 8 s after | Kill record     |
| --------------- | ---------- | ---- | ---------------- | --------------------------- | --------------- |
| `role dispatch` | Ctrl+C     | 1    | 130              | ended                       | `requested`     |
| headless        | Ctrl+C     | 3    | 130              | ended in 3                  | `requested` (3) |
| control         | Ctrl+C     | 1    | `0xC000013A`     | 6 alive                     | empty           |
| `role dispatch` | Ctrl+Break | 1    | `0xC000013A`     | 6 alive                     | empty           |
| headless        | Ctrl+Break | 1    | `0xC000013A`     | 6 alive                     | empty           |
| control         | Ctrl+Break | 1    | `0xC000013A`     | 6 alive                     | empty           |
| `role dispatch` | close      | 4    | 1                | 6 alive in 4                | empty           |
| headless        | close      | 3    | 1                | 6 alive in 3                | empty           |
| control         | close      | 1    | `0xC000013A`     | 6 alive                     | empty           |

- After Ctrl+C under the loop, each process of the tree ended with exit code 1. The kill record holds one `requested` line, for the direct `cmd.exe`, and no `taskkill` result line. It does not show which call ended the tree.
- The 6 survivors are every process of the tree but the direct `cmd.exe`, which ended with exit code 0: `conhost.exe`, `pnpm.exe`, and the four `node.exe`.
- Earlier `role dispatch` close runs, which have no kill record, differ: the whole tree ended in 1 of 3, and in one more run with no recorded send time.

**Recorded limits.** The operator ends these survivors by hand. No handler is added.

- Ctrl+Break: 6 processes of the tree stayed alive under `role dispatch` and under the headless command.
- Console close: the same 6 processes stayed alive in all 7 runs under the loop.
- The test slot file of the run stayed after each Ctrl+Break and close run under the loop. The next wrapper reclaims it as stale ([ADR 0039](0039-machine-wide-test-slot.md)).

## Alternatives

1. **A job object with kill-on-close**: it covers a hard kill, but Node has no API, and a helper binary or a native addon is a new dependency. Rejected for the cost.
2. **Rely on execa `cleanup`**: it leaves the tree alive on `process.exit`, as probed. Rejected.
3. **A host-wide scan for survivors**: it selects processes the runtime does not own (ADR 0017 item 4). Rejected.

## Authors

Andro Marces

## Links

- [Pull request #623: fix: end the Windows process tree of a child when the runtime exits](https://github.com/andromarces/agent-loops/pull/623)
- [Issue #612: Windows: nested process tree outlives a parent that exits before the execa timeout](https://github.com/andromarces/agent-loops/issues/612)
- [Issue #602: Verify the nested isolation tree kill](https://github.com/andromarces/agent-loops/issues/602)
- [Issue #635: Decide the ADR 0028 hard-kill limit for the Windows process tree](https://github.com/andromarces/agent-loops/issues/635)
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [Pull request #2554: Record the Windows orphan and held-session probes](https://github.com/andromarces/agent-loops/pull/2554)
- [Pull request #2576: docs(adr): record the Windows console event probes](https://github.com/andromarces/agent-loops/pull/2576)
- Implementation: `killTreeOnExit` in `src/lib/exec-tree.mjs`, called directly in `src/lib/exec.mjs` (`exec` and `execBounded`), `tests/setup-tmpdir.test.mjs`, and `tests/lib/sigint.test.mjs`. Other modules reach it through `exec` and `execBounded`: `src/lib/checks/gh-api.mjs` (`runGh`), `src/lib/snapshot.mjs`, `src/lib/test-cmd.mjs`, and `src/lib/test-slot.mjs`. The test is in `tests/lib/exec-tree.test.mjs`
- [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)
- [ADR Index](README.md)
