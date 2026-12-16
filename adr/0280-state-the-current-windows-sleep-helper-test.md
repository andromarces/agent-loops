# 0280. State the current Windows sleep helper test

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md), decision 3 only.

The replaced rule is decision 3's description of the Windows helper test: the call with the real spawn, the fixed 1500 ms dwell before the stand-in parent ends, the separate bound of each wait, the statement that it is the one end-to-end run of the entry point, and the teardown that covers only the two direct children.

The contract stays in force: the helper is alive while the parent runs, and it closes with code 0 within 5000 ms after the parent ends. The case stays end-to-end, with one stand-in parent and one helper.

Every other decision and consequence of ADR 0189 stays in force as already limited by [ADR 0273: Limit the role sleep helper and leave no Windows helper file](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md).

## Date

2026-12-17

## Context

ADR 0189 decision 3 described the earlier Windows helper test. It called `holdSleepAssertion` with the real spawn, waited a fixed 1500 ms, ended the stand-in parent, and then required the helper to close with code 0 within 5000 ms. Each wait had its own bound.

Issue #1544 section 29 records two CI recurrences in which the helper had not exited 5000 ms after the wait began; the first case took 6619 ms. The likely cause is an inference, not a proven one: the fixed dwell could end while `powershell.exe` was still starting, so the 5000 ms post-kill wait had to cover the rest of the helper start as well as the exit. Helper start time under load must not sit inside the post-kill exit wait.

[PR #2395](https://github.com/andromarces/agent-loops/pull/2395) changed the test to wait for a marker from the helper before it ends the parent. [PR #2407](https://github.com/andromarces/agent-loops/pull/2407) changed the Windows helper to start through `cmd.exe`, and [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md) left the text of decision 3 to issue #2399. The test now observes the `cmd.exe` child and the `powershell.exe` grandchild.

## Decision

1. **One end-to-end case keeps the liveness and exit-code contract.** `the real Windows helper stays alive until the parent ends` in `tests/lib/sleep-assertion.test.mjs` is the one end-to-end case for that contract on Windows, with one stand-in parent and one helper. Another Windows-only case in the same file, the policy-file case of ADR 0273, also calls the real `holdSleepAssertion`. The helper is alive while the parent runs, and it closes with code 0 within 5000 ms after the parent ends. Any other exit code, a signal, an error, or a timeout fails. The case has no separate assertion on the success path that PowerShell has already ended before teardown.

2. **The test injects the spawn and inserts a ready marker.** It calls `holdSleepAssertion` with `platform: "win32"`, the stand-in parent pid, a fresh `state`, and an injected spawn. That spawn starts the same command and arguments with a changed script and with stdout as a pipe. The inserted statement sits directly before `$parent.WaitForExit()`. It reads `$parent.Handle`, then writes and flushes a ready marker that names the PowerShell process id. The case fails when the script no longer holds that single-line text.

3. **The helper is a `cmd.exe` child with a `powershell.exe` grandchild.** `sleepAssertionCommand` returns `cmd.exe`, which starts `powershell.exe`. The test observes the `cmd.exe` child for liveness, close, and exit code. The marker names the PowerShell process, which must differ from the child pid and be alive.

4. **The parent ends after the marker on the normal path.** On the normal path, the test ends the parent only after the marker arrives and the liveness checks pass. When the case fails earlier, for example on an early helper close or a marker timeout, teardown ends the parent when it still runs. No fixed dwell remains.

5. **Deadlines are absolute from the start of the case.** They are 6500 ms for the parent spawn and the marker, 11500 ms for the helper exit, and 14500 ms for teardown. The exit wait starts right after the test requests the parent end with `parent.kill()`, not after the parent close. It ends at 5000 ms after that request or at the 11500 ms deadline, whichever comes first. The final teardown wait is capped at 3000 ms and also ends at the 14500 ms deadline. A wait with less than 1 ms left starts no wait.

6. **Teardown ends the known processes.** Teardown uses the PowerShell pid from the marker when the marker arrived. When no marker arrived and the pid of the `cmd.exe` child is known, it tries one process-table read for the descendants of that child, capped at 2000 ms and at the teardown deadline. A failed read is tolerated, so PowerShell can stay unknown to teardown. Teardown ends the known processes that still run: the PowerShell process, the `cmd.exe` child, and the parent. It fails when a direct child does not settle or a known PowerShell process or descendant stays alive.

## Consequences

- On the normal path, the helper start time no longer sits inside the post-kill exit wait, because the parent ends only after the marker arrives.
- The ready deadline is not a larger allowance: 6500 ms equals the earlier 1500 ms dwell plus the 5000 ms exit wait. The case's last deadline is 14500 ms for teardown.
- A script that loses its single-line `WaitForExit` text fails the insertion assertion, with no case data. A synchronous spawn throw, or a spawn return that `holdSleepAssertion` cannot use, makes it return null, and that fails the null-helper assertion, with no case data. An asynchronous spawn error, an early helper close, or a marker timeout fails the marker assertion, with the case data. An exit failure also carries the case data. A parent spawn timeout or error fails its own assertion, whose message names the spawn outcome.
- The case starts one stand-in parent and one helper, and reads the process table at most once, in teardown.

## Alternatives

1. **Keep the fixed dwell and raise the exit bound.** Rejected. It does not separate the helper start from the exit wait.
2. **Wait only for the child close.** Rejected. The child is `cmd.exe`, so its close does not show that PowerShell is ready, and the marker names the PowerShell process.

## Links

- [PR #2395: Bound the Windows sleep helper case by absolute deadlines from its start](https://github.com/andromarces/agent-loops/pull/2395)
- [PR #2407: Limit the role sleep helper and leave no Windows helper file](https://github.com/andromarces/agent-loops/pull/2407)
- [PR #2414: State the current Windows sleep helper test](https://github.com/andromarces/agent-loops/pull/2414)
- [Issue #1544: Record the cause of one-off Windows and macOS CI test failures if they recur](https://github.com/andromarces/agent-loops/issues/1544)
- [Issue #2399: ADR 0189 decision 3 describes the former Windows sleep helper test](https://github.com/andromarces/agent-loops/issues/2399)
- [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md)
- [ADR 0273: Limit the role sleep helper and leave no Windows helper file](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md)
- Implementation: `sleepAssertionCommand` and `holdSleepAssertion` in `src/lib/sleep-assertion.mjs`
- Tests: `tests/lib/sleep-assertion.test.mjs`
- [ADR Index](README.md)
