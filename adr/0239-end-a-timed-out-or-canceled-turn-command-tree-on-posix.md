# 0239. End a timed-out or canceled turn command tree on POSIX

## Status

partially-superseded

- Superseded by [ADR 0352](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md): decision 9, "Windows behavior is unchanged", for the timeout and the cancel of an agent turn on Windows.
- In force: decisions 1 to 8 and 10, decision 9 for every other Windows path, the consequences, the alternatives, and the dated probe record.

## Extends

This ADR extends [ADR 0071](0071-end-the-codex-reviewer-command-tree-on-posix-after-a-parent-signal.md) to the timeout and cancel ends of a turn command. ADR 0071 stays accepted and keeps the parent-signal path.

## Date

2026-12-12

## Context

Issue #2286 reports a timed-out worker turn on macOS that leaves its `opencode serve` process running, and the resumed session then hangs. `exec` starts each child with execa `killDescendants: true` in `src/lib/exec.mjs`. A timeout or a cancel signals the process group of the child. A descendant in its own process group or session survives that signal.

ADR 0071 added `treeEnd` for the Codex reviewer, but its walk runs only on a parent SIGTERM or SIGINT. Only `src/agents/codex.mjs` set it, so the OpenCode turn command ran with no `treeEnd`. Issue #1992 covered the Windows case.

## Decision

1. The OpenCode turn command sets a new `turnEnd` option and no `treeEnd`. The short `opencode session export` read keeps its options.
2. `exec` owns the timeout and cancel trigger of a `turnEnd` child on POSIX. The first trigger makes one bounded process-table read, with each pid and its start stamp, before its signal. A failed read is not retried. The record runs before the controller that execa holds is aborted.
3. After the record, the existing signal sequence runs unchanged. Execa sends the group SIGTERM, then SIGKILL after `forceKillAfterDelay`.
4. After the child settles, `exec` ends the recorded descendants that are still alive, and their subtrees, with the freeze design of `endDescendantTrees`. It stops from the top and kills from the leaves up. One bounded read checks the start stamp of each stopped pid again. On a changed or missing stamp it sends SIGCONT and excludes that pid from every later round.
5. A timeout and a cancel keep the result classification, the `ExecError` fields, the messages, and the timeout window of the earlier behavior. A timeout or a cancel signal that execa rejects is rejected with the same error before the child starts. The trigger is disarmed when the child settles, so a spawn hook past the deadline never fails an exited child.
6. Every process-table read is bounded. One set holds every pid the cleanup knows: the snapshot pids and every pid a read discovered. On every exit path, it names each known pid it did not end and resumes each stopped pid it did not end. The warnings split the pid list, so the log bound never cuts a pid. No signal reaches pid 1 or lower, the runtime's own pid, or a pid outside the recorded tree. No process is matched by name or command line.
7. Codex sets both `treeEnd` and `turnEnd`. Its parent-signal walk and root signal sequence stay unchanged.
8. The OpenCode parent-signal behavior stays as in origin/main. A parent SIGINT or SIGTERM does not run the ADR 0071 walk for a child that sets only `turnEnd`.
9. Windows behavior is unchanged. Superseded for the timeout and the cancel of an agent turn on Windows by [ADR 0352](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md).
10. A real POSIX process test runs a `turnEnd` child that starts a detached grandchild and a great-grandchild. It covers a timeout and a cancel. In-process tests inject the table reads for the record, the stamp guard, the failed-read warning, and the failed stop. One test sends a parent SIGTERM to a `turnEnd`-only child and checks that no walk runs.

## Consequences

- A timed-out or canceled OpenCode turn on POSIX ends every recorded pid that is still alive, plus every descendant still attached to it. Codex gets the same cleanup.
- **Known limit:** a process that left the child's tree before the record has no parent link. The walk cannot find it.
- **Known limit, widened:** a process started by a descendant after the record that loses its parent link before the child settles is unreached.
- The issue's next-dispatch check is not built in this pull request. A survivor of either limit gets no later refusal or warning.
- A hard kill of the parent runs no handler, as ADR 0028 states.
- On every exit path, the recorded cleanup names each known pid it did not end and resumes each stopped pid it did not end.
- The cost is one synchronous `ps` read at the record, bounded at 2 s, plus the guard read and the walk reads.

### Linux probe of the nested test run, 2026-12-25

Item "Nested isolation tree kill" of [issue #707](https://github.com/andromarces/agent-loops/issues/707), sources #602, #617, #612, and #513.

- Host: Ubuntu 26.04.1 LTS on GitHub Actions `ubuntu-latest`, runner image `ubuntu26` version `20261214.36.1`, kernel `7.0.0-1024-azure`, Node `v24.24.0`, pnpm `12.21.0`, git `2.56.1`, execa `10.2.1`, vite-plus `1.12.0`, vitest `5.1.2`, product commit `140133d6464de99512496a5ca3302cba3f6855f1`.
- Method: a Node parent ran `pnpm exec vp test run` on a hanging test with the options of `tests/setup-tmpdir.test.mjs` (60 s timeout, `forceKillAfterDelay: 1000`, `cleanup: true`, `killDescendants: true`, `killTreeOnExit`). The descendants were listed from `/proc` by pid and start time, and by a marker in the environment, before the end and 8 s after the parent exit. The control had `killDescendants: false` and no `killTreeOnExit`.
- Alive 8 s after the parent exit, in [run 51847075204](https://github.com/andromarces/agent-loops/actions/runs/51847075204):

| Case                                                                       | Listed before | Alive | Alive in the control |
| -------------------------------------------------------------------------- | ------------- | ----- | -------------------- |
| 1. Hang, 60 s timeout                                                      | 6             | 0     | 0                    |
| 2. Detached grandchild, its parent alive, 60 s timeout                     | 7             | 1     | 1                    |
| 3. Detached grandchild, its parent exited first, 60 s timeout              | 7             | 1     | 1                    |
| 4. Parent `process.exit(0)` at 20 s                                        | 6             | 0     | 0                    |
| 5. Parent `SIGKILL` at 20 s                                                | 6             | 6     | 6                    |
| 6. `node` in place of `pnpm`, a grandchild in the same group, 60 s timeout | 2             | 0     | 1                    |
| 7. Case 6 with parent `process.exit(0)` at 20 s                            | 2             | 0     | 1                    |

- The one process alive in cases 2 and 3 was the detached grandchild.
- Each timeout case recorded, for the direct command, `timedOut=true`, `isTerminated=true`, `isForcefullyTerminated=false`, and signal `SIGTERM`, and settled 60052 ms to 60089 ms after the start.
- With the mechanism on in cases 1 to 5, `pnpm`, its `sh` helper, and `vp` each had their own process group, and the vitest processes shared the group of `vp`. After a timeout or `process.exit`, the `sh`, `vp`, and vitest processes were gone in the run and in the control. The step that ended the rest of the `pnpm` subtree is not established. In cases 6 and 7, the run with `killDescendants` and `killTreeOnExit` left no process alive, and the control without both left one. The comparison changes both options together and does not separate them.
- Real file: with a temporary hanging test in `tests/install/installer.lock.test.mjs`, `tests/setup-tmpdir.test.mjs` failed with `Command timed out after 60000 milliseconds`. 11 descendants were listed at 40 s, and none was alive 8 s after the run exit.
- The survivors of cases 2, 3, and 5 match the limits of this ADR: a descendant in its own session survives the group signal, and a hard kill of the parent runs no handler ([ADR 0028](0028-end-the-windows-process-tree-when-the-runtime-exits.md)).
- Runs: two, each one attempt. In the first, [run 51845804027](https://github.com/andromarces/agent-loops/actions/runs/51845804027), the probe script stopped in the control of case 5 with `kill ESRCH` while it ended survivors. Its cases 1 to 5 and the controls of cases 1 to 4 gave the same alive counts.
- Limits: one run of each case in the quoted run, and a probe script stands in for the test runner in cases 1 to 7. In the real file case and cases 1 to 5, the hanging tests ran in the disposable checkout of the runner, because the probe needs the test suite of the product.

## Alternatives

1. **Keep the group signal only.** Rejected. The surviving `opencode serve` process runs in another process group.
2. **Record the descendants with a periodic snapshot.** Rejected. It costs repeated reads, and a process can still reparent between the reads.
3. **Match the process by name or command line.** Rejected. It ends processes of other runs on the host (ADR 0007, ADR 0032 decision 4).

## Authors

Andro Marces

## Links

- [Issue #2286: End a timed-out OpenCode turn tree on POSIX](https://github.com/andromarces/agent-loops/issues/2286)
- [Pull request #2287: End a timed-out or canceled OpenCode turn tree on POSIX](https://github.com/andromarces/agent-loops/pull/2287)
- [ADR 0240: Warn for a kept pid of an earlier turn end on POSIX](0240-warn-for-a-kept-pid-of-an-earlier-turn-end-on-posix.md)
- [ADR 0071: End the Codex reviewer command tree on POSIX after a parent signal](0071-end-the-codex-reviewer-command-tree-on-posix-after-a-parent-signal.md)
- [ADR 0028: End the Windows process tree when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- Implementation: [`src/lib/exec.mjs`](../src/lib/exec.mjs), [`src/lib/exec-tree.mjs`](../src/lib/exec-tree.mjs), [`src/agents/opencode.mjs`](../src/agents/opencode.mjs), and [`src/agents/codex.mjs`](../src/agents/codex.mjs).
- Tests: [`tests/lib/exec.test.mjs`](../tests/lib/exec.test.mjs) and [`tests/lib/exec-tree.test.mjs`](../tests/lib/exec-tree.test.mjs).
- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md)
- [ADR Index](README.md)
