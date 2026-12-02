# 0189. Hold a Windows sleep assertion through an attached helper

## Status

accepted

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

The issue infers that a detached Windows child starts with `DETACHED_PROCESS`, so `powershell.exe` has no console and exits 0 before its script runs. The observed link between the detached form and the early exit is proven on this host. The console cause is an inference: no probe read the child's process flags or console state, so the cause stays unproven.

## Decision

1. **Windows spawn form.** The Windows helper spawns with `detached: false`, `stdio: "ignore"`, and `windowsHide: true`, and stays unref'd. The helper command and argument list are unchanged.
2. **Other platforms.** The macOS and Linux helper spawn with `detached: true` and the same stdio, window, and unref settings as before.
3. **Windows test.** One Windows-only test starts a stand-in parent, calls `holdSleepAssertion` with the real spawn and a fresh `state`, and checks that the helper is alive after a 1500 ms bound. It ends the stand-in parent and checks that the helper exits within a 5000 ms bound. Every await after a trigger sits inside one bound, both child processes settle on `close` or `error`, and a failure path kills both. It is the one end-to-end run of this entry point and runs one test case, one stand-in parent, and one helper.
4. **One warning.** A spawn error or a helper exit while the run is active still logs exactly one warning, and nothing throws. The Windows helper exit after the parent ends is not observed by the parent.
5. **Known limit.** The attached Windows helper shares the parent console, so a console Ctrl+C can end it. No Ctrl+C handling is added. The assertion survives a normal parent exit, not a console interrupt of both processes.

## Consequences

- A Windows batch or headless run holds the assertion until its process ends, and the helper ends after it.
- Windows no longer starts a detached helper.
- A console Ctrl+C on Windows can end the helper before the run ends. A run that needs the assertion across Ctrl+C is out of scope.
- The macOS and Linux spawn contract is unchanged.
- The real-Windows-helper coverage costs one spawned stand-in parent and one `powershell.exe` per suite run on Windows.

## Alternatives

1. **Keep `detached: true` and capture the helper's stdio.** Rejected. The issue reports an exit 0 at about 80 ms with no output, so the evidence does not support a pipe as the fix.
2. **Retry a Windows helper that exits at once.** Rejected. It repeats a failure and breaks the one-attempt rule.
3. **Handle Ctrl+C in the helper.** Rejected. Survival of a console Ctrl+C is out of scope, and the attached form already ends with the parent.
4. **Run the assertion from a Windows service or scheduled task.** Rejected. It adds a host-level component for one helper.

## Links

- [Issue #2128: The Windows sleep assertion helper exits at once when spawned detached](https://github.com/andromarces/agent-loops/issues/2128)
- [PR #2129: Hold the Windows sleep assertion through an attached helper](https://github.com/andromarces/agent-loops/pull/2129)
- Supersedes (partially): [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md)
- Implementation: `holdSleepAssertion` in `src/lib/sleep-assertion.mjs`
- Tests: `tests/lib/sleep-assertion.test.mjs`
- [ADR Index](README.md)
