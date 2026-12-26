# 0188. Hold a system sleep assertion during a batch

## Status

partially-superseded

Partially superseded by [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md). The superseded parts are:

- The Windows helper spawn form. The code spawned it with `detached: true`, and the helper exited at once. Superseded by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): the Windows helper spawns with `detached: false`, ignored stdio, and the unref, and macOS and Linux keep `detached: true`. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the Windows helper starts through `cmd.exe`, and those spawn options stay.
- Decision 5's statements that unit tests inject the spawn function and that no test starts a real Windows helper. Superseded by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): one Windows-only test starts the real helper and checks that it outlives and then follows a stand-in parent.
- The consequence that Windows runs as before, with one warning and an unknown asleep figure. Superseded by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): the Windows helper holds the assertion while the parent process runs.
- Decision 1's list of commands that take the assertion, which names only `batch start`, `batch resume`, and a headless `agent-loop` run. Superseded by [ADR 0266](0266-hold-a-system-sleep-assertion-during-role-commands.md): every `agent-loop role` subcommand takes the assertion too. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): only `role dispatch` (also the default operation) and `role wait-checks` take the assertion, and the other role operations and `--help` start none. The once-per-process rule stays in force. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): on Windows the helper exits shortly after the parent ends, after it removes its startup files.

Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): decision 1's Windows helper command, spawn form, and lifecycle. The Windows helper starts through `cmd.exe /d /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <script>` as one single-line script with no double quote and no `cmd.exe` metacharacter. PowerShell leaves the parent job, defines the P/Invoke in memory with reflection emit so it writes no compiler file, exits 1 on a setup failure, exits 0 when a reused parent pid started after the helper or when a start time cannot be read, and otherwise exits shortly after the parent ends once it removes its startup policy files. The flag value, zero-return exit, and parent wait stay in force.

Decision 2's one-warning rule, decisions 3 and 4, the parts of decision 1 outside the Windows helper command, spawn form, and lifecycle, and every other consequence stay in force.

## Date

2026-12-02

## Context

A live `batch start` on 1 Dec 2026 ran on macOS on battery with the default 3600 s timeout. The host entered idle sleep 42 s after the batch started. Four of the first five worker turns timed out, and one 3600 s window held 3377 s of sleep. One reviewer turn timed out in another window that held sleep. The timeout is measured on the wall clock, so sleep spends the turn while no work runs ([issue #2106](https://github.com/andromarces/agent-loops/issues/2106)).

## Decision

### 1. One assertion covers each batch process and each headless loop

`batch start`, `batch resume`, and a headless `agent-loop` run take one sleep assertion at the start. The assertion is taken once per process, and the helper ends when that process ends. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): on Windows the helper exits shortly after the parent ends while it removes its startup files, and exits 0 when the parent pid was reused by a process that started later or when a start time cannot be read.

- macOS: `caffeinate -i -w <pid>`.
- Linux: `systemd-inhibit --what=idle:sleep --mode=block` around a shell loop that exits when `<pid>` ends.
- Windows: `powershell.exe` with a `SetThreadExecutionState` P/Invoke call and a blocking `WaitForExit` on `<pid>`. It passes `[uint32]2147483649` for `ES_CONTINUOUS | ES_SYSTEM_REQUIRED` and exits 1 on a zero return. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the helper starts through `cmd.exe /d /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <script>` as one single-line script with no double quote and no `cmd.exe` metacharacter, defines the P/Invoke in memory with reflection emit so it writes no compiler file, exits 0 when a reused parent pid started later than the helper or when a start time cannot be read, and exits shortly after the parent ends once it removes its startup policy files.

The Linux helper checks the parent each second, the accepted bound without a portable parent-death primitive. A host without `systemd-inhibit` logs the warning in decision 2. The batch child is a headless run, so it holds its own assertion in its own process.

### 2. A failed assertion warns once and never fails the run

The helper starts with ignored stdio and is unref'd, so it never holds the parent event loop or blocks exit. The Windows setup runs under `$ErrorActionPreference = 'Stop'`, and any setup error exits 1. A missing tool, a spawn error, an unsupported platform, or a helper exit while the run is active logs one `warn` at start. A helper exit is a lost assertion on every platform, including a zero exit. A spawn error and a helper exit share that one warning. The run continues, and no batch or loop fails on the assertion.

### 3. A timed-out turn logs the asleep part of its window

The `timed out after` path in `src/child-turn.mjs` reads the turn window at the timeout. The window starts at child launch, within milliseconds of the timer start, after any earlier adapter step. It ends at that timer deadline. The `ExecError` carries both stamps, so every agent kind reports the same window. macOS reads `pmset -g log` with a 5000 ms bound and a 16 MiB buffer. The parser sums each Sleep-to-Wake or Sleep-to-DarkWake interval inside the window, and clips an interval at either edge.

A figure needs a Sleep, Wake, or DarkWake entry at or before the window start, so the sleep state there is known. An empty log, or one that starts inside the window, gives no figure. A failed or timed-out read also gives no figure. Linux and Windows log that the asleep time is not known.

The timeout result, its error text, and the child wait stay unchanged. A test replaces the bounded read through `runChild`'s `readAsleep` option.

### 4. The macOS source is proven against this host's log

On 2 Dec 2026, `pmset -g log` on this macOS host printed event lines with this shape:

```text
2026-12-01 09:38:04 +0800 Sleep               	Entering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active Using Batt (Charge:100%) 595 secs
2026-12-01 09:47:59 +0800 DarkWake            	DarkWake from Deep Idle [CDNP] : due to NUB.SPMI0.SW3 nub-spmi0.0x02 rtc/Maintenance Using BATT (Charge:100%) 9 secs
```

The interval between those two real lines is 595 s, and the Sleep line names `595 secs`. Later real pairs match the same way. A probe over 09:38 to 10:20 on 1 Dec 2026 returned 2487 s, the sum of four clipped intervals. A `Wake Requests` line is a request list, not a wake event, and the parser ignores it. The parser reads the offset in each timestamp, so a window that crosses a clock change keeps the right duration.

### 5. Tests stub the spawn and the OS read

Unit tests inject the spawn function and the bounded read. No test starts a real `caffeinate`, `systemd-inhibit`, or Windows helper. Superseded in part by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): one Windows-only test starts the real helper, and it stays alive until its stand-in parent ends. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): a second Windows-only test starts a stand-in parent that calls the real helper with an isolated temporary directory, ends the parent during helper startup, and checks that no policy test file or helper process remains. The batch and headless tests import `main` and `runBatchMain`, so the entry-point guard takes no assertion there. The one test that launches the CLI entry point puts stub helpers first on `PATH`.

## Consequences

- A batch or headless loop holds the host awake, including on battery, until the process ends.
- The assertion helper ends with its parent process. A killed parent leaves no helper beyond the platform wait. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): on Windows the helper can outlive the parent for a few seconds while it removes its startup files, then exits.
- A macOS timeout line gives the asleep figure, so sleep reads apart from slow work.
- Linux, Windows, and a host without a helper run as before, with one warning and an unknown asleep figure. Superseded for Windows by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): the Windows helper holds the assertion while the parent process runs.

### Linux live probe, 2026-12-25

Item "System sleep assertion on Linux (live)" of [issue #707](https://github.com/andromarces/agent-loops/issues/707), sources #2106 and PR #2112.

- Host: Ubuntu 26.04.1 LTS on GitHub Actions `ubuntu-latest`, runner image `ubuntu26` version `20261214.36.1`, kernel `7.0.0-1024-azure`, Node `v24.24.0`, pnpm `12.21.0`, git `2.56.1`, systemd `259 (259.9-0ubuntu0.1)`, product commit `140133d6464de99512496a5ca3302cba3f6855f1`.
- Method: `batch start` and a headless run through `src/cli.mjs`, with scripted stand-ins for `claude` and `gh`. The holder was read from `systemd-inhibit --list` and the login manager, and matched to a run by the pid that ends the helper argv.
- Assertion command: `systemd-inhibit --what=idle:sleep --mode=block '--why=agent-loop keeps the host awake' /bin/sh -c 'while kill -0 "$1" 2>/dev/null; do sleep 1; done' sh <pid>`.
- Plain runner user, direct command: `systemd-inhibit --what=idle:sleep --mode=block` with `/bin/sh -c 'echo granted'` exited 1 with `Failed to inhibit: Access denied as the requested operation requires interactive authentication. However, interactive authentication has not been enabled by the calling program.` The product ignores the helper stderr, so this text does not come from the product processes.
- Plain runner user, product processes: the headless run, the batch process, and its child each logged one warning, `the system sleep assertion could not be held: the helper exited while the run was active (code 1); the run continues`, and ran to exit code 0. No holder was listed.
- Setup change for the rest: a polkit rule that grants the `runner` user the `org.freedesktop.login1.inhibit-block-*` actions. The probe added the rule, then restarted polkit.
- Normal end: the headless run held one assertion (`sleep:idle`, `block`), gone 440 ms after its exit. The batch process and its headless child each held one. The batch holder was gone 223 ms after the batch exit, and no holder was listed 345 ms after that exit.
- `SIGKILL` of the parent: the holder of the headless run was gone 768 ms later, and the holder of the batch process 551 ms later. The batch child kept running with its own holder until the probe sent it `SIGKILL`, and that holder was gone 222 ms later.
- `systemd-inhibit` hidden (`command -v` exit 0 before and 1 after): the headless run, the batch process, and its child each logged one warning, `the system sleep assertion could not be held: spawn systemd-inhibit ENOENT; the run continues`, and ran to exit code 0. No holder was listed.
- Timed-out turn: with `--timeout 1`, a run with one worker turn that returned and one that hung logged `the host sleep time during the timed-out turn is not known` once, after `worker timed out after 1 seconds`. A control run with `--timeout 60`, in which no turn timed out, logged no such line.
- Runs: one, [run 51845879680](https://github.com/andromarces/agent-loops/actions/runs/51845879680), one attempt.
- Limits: no real agent CLI, a probe-only polkit rule, and no host sleep was caused.

### Windows live probe, 2026-12-26

Item "System sleep assertion on Windows (live)" of [issue #709](https://github.com/andromarces/agent-loops/issues/709), sources #2106 and PR #2112. UTC date.

- Host: Windows 11 Pro Insider Preview 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, Windows PowerShell 5.1.26100.10270, Git 2.56.1.windows.2, Python 3.14.3 (probe driver), product commit 2ed5176d.
- Method: the headless command through `src/cli.mjs`, with a scripted stand-in for `claude`. The driver read the process table (pid, parent pid, creation time, and command line), took the `cmd.exe` child of the CLI pid and the `powershell.exe` child of that process, and followed both by process handle while the parent ran and after it exited.
- Helper command: `cmd.exe /d /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "<script>"`, the form of [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md), with `Get-Process -Id <pid>` naming the CLI.
- Parent lifetime, 5 runs: both helpers were live in every sample after both were identified and while the parent ran. Earlier samples of those runs had not found a helper yet. Neither was live in any sample after the parent exited. `cmd.exe` exited 0.9 to 29.0 ms after the parent, and `powershell.exe` 14.6 to 114.4 ms after it. No run logged a sleep assertion warning. Each run exited 1: in 4 runs from the `abort` action of the stand-in, and in 1 run because the driver ended the parent with `TerminateProcess`.
- Timed-out turn, 3 runs with `--timeout 10` and one hanging worker turn: each logged `worker timed out after 10 seconds` once and then `the host sleep time during the timed-out turn is not known` once. A control run with `--timeout 60`, in which no turn timed out, logged neither line.
- Helper control, 1 run: with a `PATH` that held only the stand-in, Node, and Git directories, the run logged one warning, `the system sleep assertion could not be held: spawn cmd.exe ENOENT; the run continues`, and ran to its `abort` action. No sample found a helper process.
- The Windows System log holds no `Kernel-Power` or `Power-Troubleshooter` sleep or resume event from 2026-12-26 18:00 to 19:03 UTC, which spans these runs. The not-known line needs no sleep: the read of the asleep time is for macOS only (decision 3).
- Batch: not repeated. The earlier evidence is the result of 2026-12-02 in issue #709, measured with the helper form of that date. ADR 0273 changed the helper command later.
- Limits: no real agent CLI, and the OS list of power requests was not read.

## Alternatives

1. **Wrap the whole shell command in `caffeinate`.** Rejected. It has no portable form and no assertion per loop process.
2. **Subtract a monotonic clock from the wall clock.** Rejected. This host has no proof that the Node clock excludes sleep, and the owner requires a proven source.
3. **Run a daemon or a small server that holds the assertion.** Rejected. A batch has no daemon that outlives the command ([ADR 0106](0106-foreground-batch-scheduling.md) decision 1).
4. **Fail the batch when the helper is missing.** Rejected. The owner rule continues the run after one warning.
5. **Take the trailing `N secs` on each Sleep line.** Rejected. The timestamp pair is the event record, and the trailing value is not on every platform line.

## Links

- [Issue #2106: A batch on macOS lets the host sleep](https://github.com/andromarces/agent-loops/issues/2106)
- [PR #2112: Hold a system sleep assertion during batch and headless runs](https://github.com/andromarces/agent-loops/pull/2112)
- [PR #2656: Record Windows live checks](https://github.com/andromarces/agent-loops/pull/2656)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md) (decision 1)
- Implementation: `src/lib/sleep-assertion.mjs`, `src/child-turn.mjs`, `src/cli.mjs`, `src/batch/cli.mjs`
- Tests: `tests/lib/sleep-assertion.test.mjs`, `tests/child-turn.asleep.test.mjs`
- [ADR Index](README.md)
