# 0273. Limit the role sleep helper and leave no Windows helper file

## Status

accepted

## Supersedes

This ADR partially supersedes three ADRs.

- [ADR 0266: Hold a system sleep assertion during role commands](0266-hold-a-system-sleep-assertion-during-role-commands.md), decisions 1 and 3, the consequence that `role wait-checks` and `role finish` both hold the assertion, and the statements that the helper ends with the process. Only `role dispatch` (also the default operation with no name) and `role wait-checks` start the sleep helper. The other role operations and `--help` start none. On Windows the helper can outlive the parent for a few seconds while it removes its startup files, then exits. The entry-point guard and the rule that an in-process `main` call starts no helper stay in force.
- [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md), decision 1's Windows helper command and the statements that the helper ends with the parent process. The Windows helper runs `powershell.exe` through `cmd.exe` with `SetThreadExecutionState` called with `[uint32]2147483649`, exits 1 on a zero return or a setup error, and waits on `<pid>`. It defines the P/Invoke in memory with reflection emit, so it writes no compiler file, and it exits shortly after the parent ends once it removes its startup policy files.
- [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md), decision 1's Windows spawn form and its sentence that the helper command and argument list are unchanged, and the consequence that a non-detached helper sits in libuv's global job and a normal parent exit kills it there. The helper command is now `cmd.exe /d /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <script>`, so only `cmd.exe` sits in the parent job and `powershell.exe` leaves it. The other decisions, alternatives, and consequences stay in force, except that [ADR 0280: State the current Windows sleep helper test](0280-state-the-current-windows-sleep-helper-test.md) partially supersedes decision 3 and states its text.

Every other decision and consequence of the three ADRs stays in force.

## Date

2026-12-16

## Context

On Windows, each `role` command started the sleep helper (`holdSleepAssertion` in `src/lib/sleep-assertion.mjs`), even a short command such as `role remove-state` or `role finish` that gains little from it. The Windows helper compiled a C# type with `Add-Type`. When a short command ended the helper during that compile, Windows left up to six compiler files in the temporary directory: `<random>.0.cs`, `.cmdline`, `.dll`, `.err`, `.out`, and `.tmp` ([issue #2401](https://github.com/andromarces/agent-loops/issues/2401)). The same issue records that a script which ended after 300 ms left the six files, and one that ended after 450 ms or later left none; the window depends on host load.

A direct `powershell.exe` child sits in the parent job object, so a parent exit kills it with the job. Windows PowerShell writes `__PSScriptPolicyTest_*.ps1` and `.psm1` at its own startup; a parent exit during that interval kills PowerShell and leaves both files in the temporary directory. A probe on Windows 11 with Node 27 that started the helper through `cmd.exe /d /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <script>` showed two files at a 90 ms parent exit and no file 2.5 s later, with no helper process left. The direct form left both files.

Because the helper can now outlive its parent while it finishes startup and removes its own files, a parent pid reused by another process must not keep the helper waiting. A later process has a later start time than the helper.

## Decision

1. **Only `dispatch` and `wait-checks` hold the role assertion.** `role dispatch` (also the default operation with no name) and `role wait-checks` start the sleep helper. `finish`, `abort`, `extend`, `declare-pr`, `refresh-local`, `set-model`, `overlap`, `remove-state`, and `--help` start none. The `ROLE_OPERATIONS` table in `src/role/index.mjs` carries a boolean for each operation, so an operation states whether it starts the helper. The entry-point guard in `src/cli.mjs` stays: it starts the helper only when the command parses to an operation with the boolean set and is not `--help`, and an imported `main` call starts nothing.
2. **The Windows helper starts through `cmd.exe`.** `sleepAssertionCommand` returns `cmd.exe` with arguments `/d /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <script>`, spawned with `detached: false`, ignored stdio, `windowsHide: true`, and the unref. Only `cmd.exe` sits in the parent job. A process that `cmd.exe` starts leaves that job, so PowerShell finishes startup, removes its own policy test files, finds that the parent ended, and exits. The script stays one line for `cmd.exe`, with no double quote and no character that `cmd.exe` expands.
3. **The Windows helper defines its P/Invoke in memory and checks a reused parent pid.** The PowerShell script defines `SetThreadExecutionState` in `kernel32.dll` with a reflection-emit dynamic assembly and module, a dynamic type, `DefinePInvokeMethod`, `SetImplementationFlags('PreserveSig')`, and `CreateType()`. It calls the method with `[uint32]2147483649`, exits 1 on a zero return or any setup error, and keeps the parent check and `WaitForExit` wait. No `Add-Type` runs. After `Get-Process` returns the parent, the helper exits 0 when `$parent.StartTime` is later than the helper's own start time `(Get-Process -Id $PID).StartTime`, because a later process reused the parent pid. When either start time cannot be read, the helper exits 0: dropping the assertion is the safe result and never holds an unrelated process without a bound. The helper exits 0 when the parent is absent and otherwise ends soon after the parent ends.
4. **Other assertions stay unchanged.** `batch start`, `batch resume`, and a headless run keep the assertion on every platform. The macOS and Linux helper forms and every spawn option stay unchanged. The once-per-process rule and the one-warning rule stay in force.
5. **Tests cover the operation table, the helper files, and the pid check.** In-process `main` calls with a mocked helper cover which role operations start the helper. One Windows-only test starts a stand-in parent that calls the real `holdSleepAssertion` with an isolated `TEMP` and `TMP`, ends the parent as soon as the first file appears in that directory or at a bound when none appears, and waits with a bound until `cmd.exe` and the PowerShell grandchild have ended and the directory is empty. The test fails with a direct `powershell.exe` child. The Windows script test covers the reused-parent-pid and unreadable-start-time exits through the script text. Teardown ends every process the test started, the PowerShell grandchild included. The existing Windows end-to-end test keeps its marker, exit code check, and deadlines, and now proves the PowerShell grandchild through the `cmd.exe` child. The Windows tests keep the process count low with one stand-in parent and bounded process-table reads.

## Consequences

- A short role command on Windows starts no PowerShell process and leaves no compiler file.
- `role dispatch` and `role wait-checks` still hold the host awake for the whole command on every platform.
- A `role dispatch` that fails validation at once starts a helper that exits within a few seconds and leaves no file in the temporary directory.
- On Windows the helper can outlive the parent for a few seconds while it removes its startup policy files, then exits. A normal parent exit no longer kills PowerShell through the parent job; `cmd.exe` stays in the job and PowerShell leaves it.
- A reused parent pid whose process started after the helper, and an unreadable start time, make the helper exit 0 rather than wait on an unrelated process.
- `batch start`, `batch resume`, and a headless run keep the assertion on every platform.
- A new role operation states in `ROLE_OPERATIONS` whether it starts the helper.

## Alternatives

1. **Keep `Add-Type` and delete its files after the helper ends.** Rejected. A killed process runs no cleanup, and the leftover set is written during startup before any later code can remove it.
2. **Spawn `powershell.exe` directly and delete its policy test files after the helper ends.** Rejected. A parent exit during PowerShell startup kills it with the job before any cleanup runs, so the policy test files stay. Starting it through `cmd.exe` lets PowerShell leave the job and remove its own files.
3. **Keep the helper for every role operation and only change the Windows helper.** Rejected. A short command still pays a PowerShell start for a helper that adds no held assertion during its short life.
4. **Remove the sleep assertion from role commands.** Rejected. `role dispatch` runs child turns up to the timeout, and `role wait-checks` waits on checks for a bounded time, so both need the hold.

## Links

- [Issue #2401: A short role command on Windows leaves Add-Type compiler files in the temporary directory](https://github.com/andromarces/agent-loops/issues/2401)
- [PR #2407: Limit the role sleep helper and leave no Windows compiler file](https://github.com/andromarces/agent-loops/pull/2407)
- [Issue #2399](https://github.com/andromarces/agent-loops/issues/2399)
- [ADR 0266: Hold a system sleep assertion during role commands](0266-hold-a-system-sleep-assertion-during-role-commands.md)
- [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md)
- [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md)
- Implementation: `ROLE_OPERATIONS` and `roleOperationHoldsSleep` in `src/role/index.mjs`, the role branch in `src/cli.mjs`, and `sleepAssertionCommand` in `src/lib/sleep-assertion.mjs`
- Tests: `tests/cli.test.mjs`, `tests/lib/sleep-assertion.test.mjs`
- Docs: `docs/reference/usage.md`, `docs/reference/batch.md`, `docs/reference/role.md`
- [ADR Index](README.md)
