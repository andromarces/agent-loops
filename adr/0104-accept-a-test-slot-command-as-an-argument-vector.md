# 0104. Accept a test-slot command as an argument vector

## Status

partially-superseded

Partially supersedes [ADR 0039: Gate full-suite test runs with a machine-wide test slot](0039-machine-wide-test-slot.md) decision 1. That decision made the command one argument, run through the platform shell. This ADR keeps that form and adds an argument vector for two or more arguments after `--`, spawned with no shell option. A real executable runs without a shell; a `.cmd` or `.bat` first element is outside that contract (decision 4). Every other decision of ADR 0039 holds.

Partially superseded by [ADR 0347](0347-keep-no-arrival-order-and-name-the-slot-holder.md): it replaces the part of decision 3 that the wrapper logs no command text, for the exit 75 line, which holds the redacted command of the slot holder. In force: the wrapper logs no command text of its own, and every other part of decision 3 and every other decision.

## Date

2026-11-08

## Context

`agent-loop test-slot` took the suite command as one shell string and ran it in `cmd.exe` on Windows. The #1590 rule in `testSlotRule` named `cmd.exe` and told a Git Bash child to pass `bash -c '<command>'` or use absolute paths. Issue #1673 records a child that still got the quoting wrong on its first call after that rule shipped. The wrapper exited with a usage or command error, the suite never ran, and the turn spent a run to recover.

A shell string crosses two shells on Windows from Git Bash: the child's bash and the wrapper's `cmd.exe`. Each shell reads the quotes again. An argument vector crosses no shell, so no quoting step applies. The maintainer chose the vector option on 2026-11-08.

## Decision

1. **Argument vector.** Two or more arguments after `--` form an argument vector. The wrapper spawns the first argument as the executable with the rest as its arguments, with no shell option. A real executable runs without a shell; a `.cmd` or `.bat` first element is outside that contract (decision 4).
2. **One-string form.** One argument after `--` keeps the shell-string form of ADR 0039 decision 1: the wrapper runs it in the platform shell (`/bin/sh -c`, or `cmd.exe` on Windows). A call without `--` and more than one argument, a call with no command, and a vector with an empty executable are usage errors.
3. **Unchanged contracts.** The vector keeps the slot count, the wait bound, the `--if-held` rule, the nested marker, the process-group or process-tree kill, and the exit-code mapping of ADR 0039, ADR 0044, and ADR 0046. The wrapper runs the vector in the same current directory, with stdout and stderr passed through and stdin closed, and logs no command text.
4. **Windows executable limit.** On Windows the vector must start with a real executable such as `node`, not a `.cmd` or `.bat` shim such as `pnpm`. The wrapper passes the vector to the spawn with no shell option, and execa resolves the first element. A real executable runs directly. A `.cmd` or `.bat` first element is outside the no-shell contract, because execa runs it through `cmd.exe`; the wrapper does not detect or refuse it. The rule states this limit without naming a tool, so the reviewer prompt still fits any repository.
5. **Rule text.** `testSlotRule` in `src/prompts/rules.mjs` renders the argument-vector form and names it as the default from Git Bash on Windows. It keeps the one-string form, the platform-shell sentence, and the exit 75 report.
6. **Test.** A test covers the vector form: the parser, a run that passes spaced arguments and a shell metacharacter unchanged with no shell quoting and keeps the command exit code and slot release, and the rendered rule text.

## Consequences

- A Git Bash child on Windows runs a targeted test through the wrapper with no quoting step, which removes the observed failure.
- A caller that holds a command with shell operators in one string keeps the shell-string form. A caller that needs a shell pipeline must use that form, because the vector runs no shell.
- A Windows caller that names a `.cmd` or `.bat` shim in the vector runs it through `cmd.exe`, outside the no-shell contract. The rule names the limit.
- The rendered rule text is longer. It names both forms, and the vector form is the default for Git Bash on Windows.
- The slot, wait, kill, nested, and exit-code behavior is one path for both forms, so a vector caller keeps every contract of the one-string caller.

## Ctrl+C probe on Windows (2026-12-25)

UTC date. Windows 11 Pro Insider Preview 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, PowerShell 7.6.11, Vite+ 1.12.0 with Vitest 5.1.2, product commit 140133d6 ([issue #709](https://github.com/andromarces/agent-loops/issues/709)). PowerShell ran `agent-loop test-slot -- node <vp> test run --root <temp> --globals` in its own console window, and Ctrl+C was sent to that console. Every descendant was listed before the event and checked 8 s after it. `AGENT_LOOP_KILL_LOG` named a new file for each run.

- Suite with no detached work (three test files, one worker and one Node child for each), 3 runs: every process of the suite ended, the wrapper exited 130, and the slot was released. The direct child exited `0xC000013A`, and the kill record holds one `taskkill` attempt on it, with result 128.
- Arrangement, not normal suite behavior, 1 run: a preload in `NODE_OPTIONS` keeps every `node` process of the same suite alive through Ctrl+C. Every process ended with exit code 1, and the slot was released. The kill record holds one `taskkill` attempt on the direct child, with result 0. Under a Node parent with no tree kill and the same preload, every process stayed alive.
- An earlier run that held only the Vite+ entry process and the Vitest process ended those two with exit code 1 and the other processes with `0xC000013A` or 0.
- A detached child outlived a command that Ctrl+C itself ended, in a suite that starts one, 1 run. The kill record holds one `taskkill` attempt on the direct child, with result 128. A parent with no tree kill left the same survivor. This is the approved detached work limit of [ADR 0039](0039-machine-wide-test-slot.md).
- `node hold.cjs`, which stays alive through Ctrl+C and starts a detached child, 1 run: every process ended, the detached child included. The kill record holds one `taskkill` attempt on the direct child, with result 0. Under a parent with no tree kill, only the detached child stayed alive.
- Ctrl+Break on the wrapper running the suite with the detached child, 1 run: the wrapper exited `0xC000013A`, the slot file stayed, the kill record is empty, and only the detached child stayed alive.

## Alternatives

1. **Render a ready-to-run example for the detected shell with the runner path filled in (issue option 2).** Not taken by the maintainer. It depends on the target repository's runner layout and still needs shell quoting.
2. **Join the remaining arguments into the command text.** Rejected in ADR 0039 alternative 3. The calling shell removes the quotes of each argument, so a join changes the meaning of any argument with spaces or shell operators.
3. **Drop the one-string form.** Not taken. Existing callers and shell pipelines keep it, and the change adds no migration.

## Authors

Andro Marces

## Links

- [Issue #1673](https://github.com/andromarces/agent-loops/issues/1673)
- [PR #1682](https://github.com/andromarces/agent-loops/pull/1682)
- [Pull request #2576: docs(adr): record the Windows console event probes](https://github.com/andromarces/agent-loops/pull/2576)
- Partially supersedes [ADR 0039: Gate full-suite test runs with a machine-wide test slot](0039-machine-wide-test-slot.md) decision 1
- [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md)
- [ADR 0044: Route a targeted run through the test slot while any slot is held](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md)
- [ADR 0046: Default the test slot count to one](0046-default-the-test-slot-count-to-one.md)
- [ADR 0099: Let a targeted run include tests that read a changed non-module file by path](0099-let-a-targeted-run-include-tests-that-read-a-changed-non-module-file-by-path.md)
- Superseded in part by [ADR 0347: Keep no arrival order for the test slot and name its holder](0347-keep-no-arrival-order-and-name-the-slot-holder.md)
- Related issue: #1590
- Implementation:
  - Source: `parseTestSlotArgs` and `runCommand` in `src/lib/test-slot-cli.mjs`, `testSlotRule` in `src/prompts/rules.mjs`
  - Tests: `tests/lib/test-slot.test.mjs`, `tests/prompts/rules.test.mjs`, `tests/prompts/worker.test.mjs`, `tests/prompts/reviewer.test.mjs`
  - Docs: `docs/reference/usage.md`
- [ADR Index](README.md)
