# 0266. Hold a system sleep assertion during role commands

## Status

partially-superseded

Partially superseded by [ADR 0273: Limit the role sleep helper and leave no Windows helper file](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): decisions 1 and 3, the consequence that `role wait-checks` and `role finish` both hold the assertion, and the statements that the helper ends with the process. The superseded parts are decision 1's rule that every `agent-loop role` subcommand takes the assertion and decision 3's rule that the hold covers every role subcommand. ADR 0273 starts the helper only for `role dispatch` (also the default operation with no name) and `role wait-checks`; the other role operations and `--help` start none. On Windows the helper can outlive the CLI process briefly while it removes its startup files, then exits. The entry-point guard, the in-process rule of decision 2, the once-per-process rule, and the other consequences stay in force.

## Supersedes

This ADR partially supersedes [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md). The replaced part is decision 1's list of commands that take the assertion, which names only `batch start`, `batch resume`, and a headless `agent-loop` run. Every `agent-loop role` subcommand takes the assertion too. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): only `role dispatch` (also the default operation) and `role wait-checks` take the assertion, and the other role operations and `--help` start none. The once-per-process rule stays in force. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): on Windows the helper can outlive the CLI process briefly while it removes its startup files, then exits.

## Date

2026-12-15

## Context

`role` commands held no idle-sleep assertion. In `src/cli.mjs`, the `role` branch returned before `startHoldSleep()`, so `role dispatch`, `role finish`, and `role wait-checks` took no assertion. Since ADR 0188 (for issue #2106), only a headless run, `batch start`, and `batch resume` took the assertion.

A role run drives each turn from a parent harness. A worker or reviewer turn runs up to `--timeout`, which defaults to 3600 s. On an idle macOS host, the system can sleep during the turn, and the wall-clock timeout expires while no work runs. A role run on 15 Dec 2026 lost its parent sleep helper when that process ended on SIGTERM. Nothing in the run stopped the host from sleeping until a manual restart.

## Decision

1. **Every `role` subcommand takes the assertion at the entry point.** Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): only `dispatch` (also the default operation) and `wait-checks` start the helper, and the other role operations and `--help` start none. `src/cli.mjs` starts the existing `startHoldSleep` guard before `runRoleMain` when `argv[0]` is `role`. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the guard starts only when the parsed operation takes the assertion and the command is not `--help`. The guard uses `holdSleepAssertion()` and the shared once-per-process state.
2. **The default in-process call starts no helper.** `holdSleep` defaults to `runsAsEntryPoint`, so an imported `main` call with `holdSleep` false takes no hold. The entry-point `role dispatch` test spawns one CLI child process and uses fake `caffeinate` and `systemd-inhibit` helpers on `PATH`. The fake records each start and its arguments, and it polls the PID from `-w` or the final argument until that process ends. The test holds the fake worker at a bounded barrier, then checks that one helper is alive and names the CLI child PID. It releases the worker and checks that the helper ends after the CLI exits.
3. **The hold covers every role subcommand.** Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the hold covers `dispatch` and `wait-checks` only. `role dispatch`, `role finish`, and `role wait-checks` share the same path. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): `role finish` starts no helper, and only `role dispatch` and `role wait-checks` take the hold. `docs/reference/usage.md`, `docs/reference/batch.md`, and `docs/reference/role.md` name every role subcommand in the host sleep rule. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the docs name `dispatch` and `wait-checks` and state that the other role operations start no helper.

## Consequences

- A role dispatch holds the host awake for the whole turn, including on battery, until the CLI process ends.
- `role wait-checks` and `role finish` hold the same assertion through the same entry-point path. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): `role wait-checks` holds it, and `role finish` starts no helper.
- An in-process `main` call with `holdSleep` false takes no hold and starts no helper.
- The helper ends with the CLI process on every platform, through the helper forms of ADR 0188 and ADR 0189. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): on Windows the helper starts through `cmd.exe` and can outlive the CLI process for a few seconds while it removes its startup files, then exits; it exits 0 when a reused parent pid started later than the helper or when a start time cannot be read.

## Alternatives

1. **Hold the assertion only during `role dispatch`.** Rejected. The acceptance requires `role wait-checks` and `role finish` too, and one entry-point path covers every subcommand. Partially superseded by [ADR 0273](0273-limit-role-sleep-helper-and-leave-no-windows-helper-file.md): the acceptance keeps `role wait-checks`, `role finish` starts no helper, and the entry-point guard starts the helper only for `dispatch` and `wait-checks`.
2. **Call `holdSleepAssertion()` directly in `src/role/index.mjs`.** Rejected. The entry-point guard belongs in `src/cli.mjs`, so in-process tests start no helper.
3. **Start a real `caffeinate` helper in the test.** Rejected. The test stubs the helper command on `PATH` and observes its PID and arguments.

## Authors

Andro Marces

## Links

- [Issue #2331: Hold the idle-sleep assertion during role dispatch turns](https://github.com/andromarces/agent-loops/issues/2331)
- [PR #2352: Hold the sleep assertion during role commands](https://github.com/andromarces/agent-loops/pull/2352)
- Supersedes (partially): [ADR 0188: Hold a system sleep assertion during a batch](0188-hold-a-system-sleep-assertion-during-a-batch.md)
- Related: [ADR 0189: Hold a Windows sleep assertion through an attached helper](0189-hold-a-windows-sleep-assertion-through-an-attached-helper.md)
- Implementation: `src/cli.mjs`
- Tests: `tests/cli.test.mjs`
- Docs: `docs/reference/usage.md`, `docs/reference/batch.md`, `docs/reference/role.md`
- [ADR Index](README.md)
