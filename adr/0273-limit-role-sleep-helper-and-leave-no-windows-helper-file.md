# 0273. Limit the role sleep helper and leave no Windows helper file

## Status

accepted

## Supersedes

This ADR partially supersedes three ADRs.

- [ADR 0266: Hold a system sleep assertion during role commands](0266-hold-a-system-sleep-assertion-during-role-commands.md), decisions 1 and 3 and the consequence that `role wait-checks` and `role finish` both hold the assertion. Only `role dispatch` (also the default operation with no name) and `role wait-checks` start the sleep helper. The other role operations and `--help` start none. The entry-point guard and the rule that an in-process `main` call starts no helper stay in force.
- [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md), decision 1's Windows helper command. The Windows helper still runs `powershell.exe`, calls `SetThreadExecutionState` with `[uint32]2147483649`, exits 1 on a zero return or an error, and waits on `<pid>`. It defines the P/Invoke in memory with reflection emit, so it writes no compiler file. The argument list changes with the script text.
- [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md), decision 1's sentence that the helper command and argument list are unchanged. The argument list changes for the in-memory P/Invoke definition. The spawn form, the other decisions, and both consequences stay in force.

Every other decision and consequence of the three ADRs stays in force.

## Date

2026-12-16

## Context

On Windows, each `role` command started the sleep helper (`holdSleepAssertion` in `src/lib/sleep-assertion.mjs`), even a short command such as `role remove-state` or `role finish` that gains little from it. The Windows helper compiled a C# type with `Add-Type`. When a short command ended the helper during that compile, Windows left up to six compiler files in the temporary directory: `<random>.0.cs`, `.cmdline`, `.dll`, `.err`, `.out`, and `.tmp` ([issue #2401](https://github.com/andromarces/agent-loops/issues/2401)).

The same issue records that a script which ended after 300 ms left the six files, and one that ended after 450 ms or later left none; the window depends on host load. One host held 104 sets.

## Decision

1. **Only `dispatch` and `wait-checks` hold the role assertion.** `role dispatch` (also the default operation with no name) and `role wait-checks` start the sleep helper. `finish`, `abort`, `extend`, `declare-pr`, `refresh-local`, `set-model`, `overlap`, `remove-state`, and `--help` start none. The `ROLE_OPERATIONS` table in `src/role/index.mjs` carries a boolean for each operation, so an operation states whether it starts the helper. The entry-point guard in `src/cli.mjs` stays: it starts the helper only when the command parses to an operation with the boolean set and is not `--help`, and an imported `main` call starts nothing.
2. **The Windows helper defines its P/Invoke in memory.** The Windows helper keeps `powershell.exe` and defines `SetThreadExecutionState` in `kernel32.dll` with a reflection-emit dynamic assembly and module, a dynamic type, `DefinePInvokeMethod`, `SetImplementationFlags('PreserveSig')`, and `CreateType()`. It calls the method with `[uint32]2147483649`, exits 1 on a zero return or any setup error, and keeps the parent check and `WaitForExit` wait. No `Add-Type` runs and the helper writes no compiler file.
3. **Other assertions stay unchanged.** `batch start`, `batch resume`, and a headless run keep the assertion on every platform. The macOS and Linux helper forms and every spawn option stay unchanged. The once-per-process rule and the one-warning rule stay in force.
4. **Tests cover the operation table and the helper file rule.** In-process `main` calls with a mocked helper cover which role operations start the helper. One Windows-only test starts the helper with an isolated `TEMP` and `TMP`, ends it while it starts and at a few early times, and checks that the isolated directory holds no file. The existing Windows end-to-end helper test with its marker and deadlines stays. The Windows test keeps the process count low by using the test process as the parent and a small number of sequential helper starts.

## Consequences

- A short role command on Windows starts no PowerShell process and leaves no compiler file.
- `role dispatch` and `role wait-checks` still hold the host awake for the whole command on every platform.
- A `role dispatch` that fails validation at once starts a helper that exits at once. With reflection emit it leaves no file in the temporary directory.
- `batch start`, `batch resume`, and a headless run keep the assertion on every platform.
- A new role operation states in `ROLE_OPERATIONS` whether it starts the helper.

## Alternatives

1. **Keep `Add-Type` and delete its files after the helper ends.** Rejected. A killed process runs no cleanup, and the leftover set is written during startup before any later code can remove it.
2. **Keep the helper for every role operation and only replace `Add-Type`.** Rejected. A short command still pays a PowerShell start for a helper that adds no held assertion during its short life.
3. **Remove the sleep assertion from role commands.** Rejected. `role dispatch` runs child turns up to the timeout, and `role wait-checks` waits on checks for a bounded time, so both need the hold.

## Links

- [Issue #2401: A short role command on Windows leaves Add-Type compiler files in the temporary directory](https://github.com/andromarces/agent-loops/issues/2401)
- [PR #2407: Limit the role sleep helper and leave no Windows compiler file](https://github.com/andromarces/agent-loops/pull/2407)
- [ADR 0266: Hold a system sleep assertion during role commands](0266-hold-a-system-sleep-assertion-during-role-commands.md)
- [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md)
- [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md)
- Implementation: `ROLE_OPERATIONS` and `roleOperationHoldsSleep` in `src/role/index.mjs`, the role branch in `src/cli.mjs`, and `sleepAssertionCommand` in `src/lib/sleep-assertion.mjs`
- Tests: `tests/cli.test.mjs`, `tests/lib/sleep-assertion.test.mjs`
- Docs: `docs/reference/usage.md`, `docs/reference/batch.md`, `docs/reference/role.md`
- [ADR Index](README.md)
