# 0188. Hold a system sleep assertion during a batch

## Status

partially-superseded

Partially superseded by [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md). The superseded parts are:

- The Windows helper spawn form. The code spawned it with `detached: true`, and the helper exited at once. Superseded by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): the Windows helper spawns with `detached: false`, ignored stdio, and the unref, and macOS and Linux keep `detached: true`.
- Decision 5's statements that unit tests inject the spawn function and that no test starts a real Windows helper. Superseded by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): one Windows-only test starts the real helper and checks that it outlives and then follows a stand-in parent.
- The consequence that Windows runs as before, with one warning and an unknown asleep figure. Superseded by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): the Windows helper holds the assertion while the parent process runs.
- Decision 1's list of commands that take the assertion, which names only `batch start`, `batch resume`, and a headless `agent-loop` run. Superseded by [ADR 0266](0266-hold-a-system-sleep-assertion-during-role-commands.md): every `agent-loop role` subcommand takes the assertion too. The once-per-process rule and the rule that the helper ends with the process stay in force.

Partially superseded by [ADR 0273: Limit the role sleep helper and leave no Windows helper file](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): decision 1's Windows helper P/Invoke definition. ADR 0273 defines the P/Invoke in memory with reflection emit, so the helper writes no compiler file, and keeps the call, flag value, exit code, and parent wait.

Decision 2's one-warning rule, decisions 3 and 4, the parts of decision 1 outside that Windows helper definition, and every other consequence stay in force.

## Date

2026-12-02

## Context

A live `batch start` on 1 Dec 2026 ran on macOS on battery with the default 3600 s timeout. The host entered idle sleep 42 s after the batch started. Four of the first five worker turns timed out, and one 3600 s window held 3377 s of sleep. One reviewer turn timed out in another window that held sleep. The timeout is measured on the wall clock, so sleep spends the turn while no work runs ([issue #2106](https://github.com/andromarces/agent-loops/issues/2106)).

## Decision

### 1. One assertion covers each batch process and each headless loop

`batch start`, `batch resume`, and a headless `agent-loop` run take one sleep assertion at the start. The assertion is taken once per process, and the helper ends when that process ends.

- macOS: `caffeinate -i -w <pid>`.
- Linux: `systemd-inhibit --what=idle:sleep --mode=block` around a shell loop that exits when `<pid>` ends.
- Windows: `powershell.exe` with a `SetThreadExecutionState` P/Invoke call and a blocking `WaitForExit` on `<pid>`. It passes `[uint32]2147483649` for `ES_CONTINUOUS | ES_SYSTEM_REQUIRED` and exits 1 on a zero return. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the helper defines the P/Invoke in memory with reflection emit, so it writes no compiler file.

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

Unit tests inject the spawn function and the bounded read. No test starts a real `caffeinate`, `systemd-inhibit`, or Windows helper. Superseded in part by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): one Windows-only test starts the real helper, and it stays alive until its stand-in parent ends. The batch and headless tests import `main` and `runBatchMain`, so the entry-point guard takes no assertion there. The one test that launches the CLI entry point puts stub helpers first on `PATH`.

## Consequences

- A batch or headless loop holds the host awake, including on battery, until the process ends.
- The assertion helper ends with its parent process. A killed parent leaves no helper beyond the platform wait.
- A macOS timeout line gives the asleep figure, so sleep reads apart from slow work.
- Linux, Windows, and a host without a helper run as before, with one warning and an unknown asleep figure. Superseded for Windows by [ADR 0189](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md): the Windows helper holds the assertion while the parent process runs.

## Alternatives

1. **Wrap the whole shell command in `caffeinate`.** Rejected. It has no portable form and no assertion per loop process.
2. **Subtract a monotonic clock from the wall clock.** Rejected. This host has no proof that the Node clock excludes sleep, and the owner requires a proven source.
3. **Run a daemon or a small server that holds the assertion.** Rejected. A batch has no daemon that outlives the command ([ADR 0106](0106-foreground-batch-scheduling.md) decision 1).
4. **Fail the batch when the helper is missing.** Rejected. The owner rule continues the run after one warning.
5. **Take the trailing `N secs` on each Sleep line.** Rejected. The timestamp pair is the event record, and the trailing value is not on every platform line.

## Links

- [Issue #2106: A batch on macOS lets the host sleep](https://github.com/andromarces/agent-loops/issues/2106)
- [PR #2112: Hold a system sleep assertion during batch and headless runs](https://github.com/andromarces/agent-loops/pull/2112)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md) (decision 1)
- Implementation: `src/lib/sleep-assertion.mjs`, `src/child-turn.mjs`, `src/cli.mjs`, `src/batch/cli.mjs`
- Tests: `tests/lib/sleep-assertion.test.mjs`, `tests/child-turn.asleep.test.mjs`
- [ADR Index](README.md)
