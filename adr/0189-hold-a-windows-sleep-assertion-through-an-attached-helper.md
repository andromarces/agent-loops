# 0189. Hold a Windows sleep assertion through an attached helper

## Status

partially-superseded

Partially superseded by [ADR 0273: Limit the role sleep helper and leave no Windows helper file](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): decision 1's Windows spawn form and its sentence that the helper command and argument list are unchanged, and the consequence that a non-detached helper sits in libuv's global job and a normal parent exit kills it there. The Windows helper now starts as `cmd.exe /d /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <script>` with `detached: false`, ignored stdio, `windowsHide: true`, and the unref; only `cmd.exe` sits in the parent job, and PowerShell leaves it, defines its `SetThreadExecutionState` P/Invoke in memory with reflection emit as one single-line script with no double quote and no `cmd.exe` metacharacter, exits 0 when a reused parent pid started later than the helper or a start time cannot be read, and exits shortly after the parent ends once it removes its startup policy files. The spawn options, decisions 2, 4, and 5, and the other consequences stay in force. Partially superseded by [ADR 0280: State the current Windows sleep helper test](0280-state-the-current-windows-sleep-helper-test.md): decision 3's Windows helper test. The contract stays in force: the helper is alive while the parent runs, and it closes with code 0 within 5000 ms after the parent ends, in this end-to-end case with one stand-in parent and one helper.

## Supersedes

This ADR partially supersedes [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md). The replaced parts are:

- The Windows helper spawn form. The code spawned it with `detached: true`, and the helper exited at once. This ADR sets `detached: false` for the Windows helper only, keeps `stdio: "ignore"`, `windowsHide: true`, and the unref, and keeps `detached: true` on macOS and Linux.
- Decision 5's statement that unit tests inject the spawn function and that no test starts a real Windows helper. A Windows-only test now starts the real helper.
- The consequence that Windows runs as before, with one warning and an unknown asleep figure. The Windows helper holds the assertion while the parent process runs.

Every other decision and consequence of ADR 0188 stays in force.

## Date

2026-12-02

## Context

A batch `start` on Windows logged `the system sleep assertion could not be held: the helper exited while the run was active (code 0); the run continues` ([issue #2128](https://github.com/andromarces/agent-loops/issues/2128)). The helper command was unchanged from ADR 0188, but `holdSleepAssertion` spawned it with `detached: true`.

On Windows 11 build 26320.10022 with Node v27.0.0-alpha.0.2.0, a probe spawned the same helper for a stand-in parent:

- `detached: true`, `stdio: "ignore"`: exit 0 after about 100 ms.
- `detached: false`, `stdio: "ignore"`: alive after 3 s, and exit 0 after the stand-in parent ended.

Another probe imported `holdSleepAssertion` from this repository with the real spawn and the default pid. After 10.5 s it reported a live helper and no warning. After the probe process exited, the helper had ended.

The issue infers that a detached Windows child starts with `DETACHED_PROCESS`, so `powershell.exe` has no console and exits 0 before its script runs. The observed link between the detached form and the early exit is proven on this host. The console cause is not supported by the spawn source for this version: with `stdio: "ignore"` and `windowsHide: true`, both forms take `CREATE_NO_WINDOW`. Which detached-only flag causes the early exit stays an inference.

The spawn source for Node v27.0.0-alpha.0.2.0 and its bundled libuv 1.52.1 shows the selected form:

- `src/process_wrap.cc` maps `windowsHide: true` to `UV_PROCESS_WINDOWS_HIDE`, `detached: true` to `UV_PROCESS_DETACHED`, and each `"ignore"` stdio entry to `UV_IGNORE`.
- `deps/uv/src/win/process.c` adds `CREATE_NO_WINDOW` for `UV_PROCESS_WINDOWS_HIDE` when no stdio entry is `UV_INHERIT_FD`. `stdio: "ignore"` inherits no descriptor, so the helper has no console window. Microsoft documents `CREATE_NO_WINDOW` as a console application run without a console window, with no console handle.
- The detached form also adds `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED`.
- A non-detached child is assigned to libuv's global job object, which sets `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so Windows kills it when the parent exits. An assignment that fails with `ERROR_ACCESS_DENIED` is swallowed, and the job then may not cover the child.

## Decision

1. **Windows spawn form.** The Windows helper spawns with `detached: false`, `stdio: "ignore"`, and `windowsHide: true`, and stays unref'd. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the child is `cmd.exe /d /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <script>`, and those spawn options stay. With those options libuv adds `CREATE_NO_WINDOW` (see Context). The helper command and argument list are unchanged. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the Windows helper script is one line with no double quote and no `cmd.exe` metacharacter, defines the P/Invoke in memory with reflection emit, exits 0 when a reused parent pid started later than the helper or a start time cannot be read, and exits shortly after the parent ends once it removes its startup policy files. Only `cmd.exe` sits in the parent job, so PowerShell leaves it and removes its own files.
2. **Other platforms.** The macOS and Linux helper spawn with `detached: true` and the same stdio, window, and unref settings as before.
3. **Windows test.** One Windows-only test starts a stand-in parent, calls `holdSleepAssertion` with the real spawn and a fresh `state`, and checks that the helper is alive after a 1500 ms bound. It ends the stand-in parent and requires the helper to close with code 0 within a 5000 ms bound; any other code, a signal, or an error fails. Teardown kills each child that is still running, awaits both closes or errors inside one 3000 ms bound, and fails when either does not settle. Every await after a trigger sits inside one bound. It is the one end-to-end run of this entry point and runs one test case, one stand-in parent, and one helper. Partially superseded by [ADR 0280: State the current Windows sleep helper test](0280-state-the-current-windows-sleep-helper-test.md): the test calls `holdSleepAssertion` with an injected spawn that starts the same command with a script that writes a ready marker and with stdout as a pipe; on the normal path it ends the parent only after the marker, and teardown also ends the PowerShell process when it knows its pid. Deadlines are absolute from the case start (6500 ms for the parent spawn and marker, 11500 ms for the helper exit, 14500 ms for teardown). The liveness and exit-code contract stays in force: the helper is alive while the parent runs, and it closes with code 0 within 5000 ms after the parent ends. This remains the one end-to-end case for the liveness and exit-code contract. The policy-file case in [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md) also calls the real helper.
4. **One warning.** A spawn error or a helper exit while the run is active still logs exactly one warning, and nothing throws. The Windows helper exit after the parent ends is not observed by the parent.
5. **Console interrupts.** The helper starts with `CREATE_NO_WINDOW` and no console handle, so it does not share the parent console. A console Ctrl+C did not end it in the [Ctrl+C probe](#ctrlc-probe-on-windows-2026-12-25). The source does not settle delivery to a process with no console. No Ctrl+C handling is added.

## Consequences

- A Windows batch or headless run holds the assertion until its process ends, and the helper ends after it.
- Windows no longer starts a detached helper.
- A console Ctrl+C did not end the helper in the [Ctrl+C probe](#ctrlc-probe-on-windows-2026-12-25); the helper starts with no console handle. A run that needs the assertion across Ctrl+C stays out of scope.
- A non-detached helper sits in libuv's global job, so a normal parent exit also kills it when the job closes. Under external job control, an assignment that fails leaves that path unproven. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): only `cmd.exe` sits in the parent job, and PowerShell leaves it, removes its startup policy test files, and exits shortly after the parent ends. Under external job control, an assignment that fails leaves `cmd.exe` outside the job, and PowerShell still stops holding the parent pid after its start-time check or the parent ends.
- The macOS and Linux spawn contract is unchanged.
- The real-Windows-helper coverage costs one spawned stand-in parent and one `powershell.exe` per suite run on Windows. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the existing end-to-end helper child is `cmd.exe` with a `powershell.exe` grandchild, and the startup-file test adds one stand-in parent, one `cmd.exe`, one `powershell.exe`, and bounded process-table reads.

## Ctrl+C probe on Windows (2026-12-25)

UTC date. Windows 11 Pro Insider Preview 10.0.26320.10270 (build 26320), Node v27.0.0-alpha.0.5.0, Windows PowerShell 5.1.26100.10270, product commit 140133d6 ([issue #709](https://github.com/andromarces/agent-loops/issues/709)). Ctrl+C was sent once to the own console window of each run, and process exit times were read from process handles.

- 3 headless loop runs: neither `cmd.exe` nor `powershell.exe` of the helper was in the console process list. Both stayed alive after the event until the CLI exited with code 130, 378 to 1673 ms after the event. `cmd.exe` ended 0.6 to 0.9 ms after the CLI, and `powershell.exe` 9.9 to 11.5 ms after it. No sleep assertion warning appeared.
- 1 `role dispatch` run gave the same order: 0.7 ms and 9.6 ms after the CLI.
- Control pair in one console: a Node child with no signal handler, started with the spawn options of the helper (`windowsHide: true`, `stdio: "ignore"`, not detached), was not in the console process list and was alive 8 s after the event. The same child started to share the console ended with `0xC000013A`.
- Observation: with a stand-in that holds the assertion through `holdSleepAssertion` and stays alive through Ctrl+C, the helper was alive 8 s after the event, and so was a copy of its PowerShell command that shared the console. The probe therefore does not establish why the helper survives.
- `test-slot` runs showed no helper process.

## Alternatives

1. **Keep `detached: true` and capture the helper's stdio.** Rejected. The issue reports an exit 0 at about 80 ms with no output, so the evidence does not support a pipe as the fix.
2. **Retry a Windows helper that exits at once.** Rejected. It repeats a failure and breaks the one-attempt rule.
3. **Handle Ctrl+C in the helper.** Rejected. Survival of a console Ctrl+C is out of scope, and the [Ctrl+C probe](#ctrlc-probe-on-windows-2026-12-25) shows that one did not end this helper.
4. **Run the assertion from a Windows service or scheduled task.** Rejected. It adds a host-level component for one helper.

## Links

- [Issue #2128: The Windows sleep assertion helper exits at once when spawned detached](https://github.com/andromarces/agent-loops/issues/2128)
- [PR #2129: Hold the Windows sleep assertion through an attached helper](https://github.com/andromarces/agent-loops/pull/2129)
- [Pull request #2576: docs(adr): record the Windows console event probes](https://github.com/andromarces/agent-loops/pull/2576)
- Supersedes (partially): [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md)
- [ADR 0280: State the current Windows sleep helper test](0280-state-the-current-windows-sleep-helper-test.md)
- Implementation: `holdSleepAssertion` in `src/lib/sleep-assertion.mjs`
- Tests: `tests/lib/sleep-assertion.test.mjs`
- [ADR Index](README.md)
