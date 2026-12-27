# 0347. Keep no arrival order for the test slot and name its holder

## Status

partially-superseded

Partially superseded by [ADR 0374](0374-drop-powershell-expressions-and-spaced-user-names-from-the-slot-holder-text.md). It replaces two parts of decision 2. The first is the value end of a PowerShell `$env:` assignment in a PowerShell script. The second is the white space end of a user name at the start of a script. Every other part stays in force.

Partially supersedes [ADR 0039: Gate full-suite test runs with a machine-wide test slot](0039-machine-wide-test-slot.md) in parts of decisions 2 and 8, and [ADR 0104: Accept a test-slot command as an argument vector](0104-accept-a-test-slot-command-as-an-argument-vector.md) in part of decision 3. The table below states each replaced part and the parts in force.

| Replaced part                                                                                         | By         | In force                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR 0039 decision 2: the slot record has only the fields that every lock has, and `lockHeld` reads it | Decision 2 | The lock files, the table lock, the count rule, the fail-closed count, and the stale-owner recovery of `state-lock.mjs`. Every other lock record. |
| ADR 0039 decision 8: no line holds the command text                                                   | Decision 3 | A wrapper logs no command text of its own. The levels and the stderr rule of decision 8. The wait is not fair (ADR 0039 Consequences).            |
| ADR 0104 decision 3: the wrapper logs no command text                                                 | Decision 3 | The wrapper logs no command text of its own. The current directory, the stdio rules, and every other contract of decision 3.                      |

## Date

2026-12-26

## Context

The default is one test slot for the machine (ADR 0046), and a turn bounds its wait below the shell tool limit of its harness (ADR 0096). The wait is a poll with a random delay and keeps no order. With two batches on one host, turns spend the whole bounded wait and run no test (issue #2611). No record showed which command held the slot during such a wait.

## Decision

1. **No arrival order.** A waiter takes the first slot that it finds free. An order moves the misses between waiters but adds no capacity, and a ticket list needs its own stale-owner recovery. Look again when the holder records of decision 2, as the reports of decision 3 show them, show short commands that miss behind later long ones.
2. **Holder command.** The holder writes its command into its slot lock record, as the optional `command` field that `tryStateLock` writes. Stale-removal claims and other locks carry no such field. The text is one line with no control character, at most 200 characters plus `...`, with the present redaction of ADR 0017 and its amendments, which masks the value of a secret-named environment variable when it has 8 characters or more. The write also applies the two rules below. A waiter does not parse the stored text again: it applies only its own redaction, the one-line and control-character rules, and the limit.
   - **Inline assignments** keep the name only.
     - **Forms.** An inline assignment is `NAME=value` or `NAME+=value`, where NAME is `[A-Za-z_][A-Za-z0-9_]*`. The character before NAME is not a letter, a digit, `_`, `-`, or `.`. PowerShell `$env:NAME = value` with spaces around the `=` is also one.
     - **Value end.** The value ends by the shell quoting rules, or at the next operator for cmd.exe `set`. When the end is in doubt, more text drops. In a vector argument that is not a shell script, no shell reads the text. An unquoted value there ends at the end of the argument.
     - **Built names.** A literal NAME directly before the `=` counts, whatever builds the text before it. So `env ${P}KEY=v9 npm test` loses `v9`. A name that ends in built text, as in `${P}=v9`, can keep its value. An assignment that a file or program code builds does not count, because the text alone cannot identify it.
     - **Outside the rule.** An option such as `--reporter=dot` or `-Dx.y=z` stays. A URL query or an MSBuild `/p:Name=value` can lose its value.
     - **Shell scripts.** The script of a known shell (`sh`, `bash`, `dash`, `zsh`, `ksh`, `cmd`, `powershell`, `pwsh`) is read as shell text. A script argument is the word after the command flag of a known shell, when only options of that shell stand between the two. An option is a flag, or a flag from a closed table with its one separate argument.
     - **Unknown option.** Each other form is not read as a script. An assignment there drops more text and never less, because the text alone cannot tell the argument of an unknown option from a script file.
     - **Command flags.** For a POSIX shell, the command flag is a flag cluster with `c` and no `o` or `O`. For PowerShell, it is `-c`, `-Command`, `-cwa`, or `-CommandWithArgs`. For `cmd`, it is `/c` or `/k`.
     - **POSIX option table.** The table holds `-o`, `+o`, `-O`, `+O`, a cluster that ends in `o` or `O`, `--rcfile`, and `--init-file`.
     - **PowerShell option table.** The table holds `-WorkingDirectory` (`-wd`), `-ExecutionPolicy` (`-ex`, `-ep`), `-OutputFormat` (`-o`, `-of`), `-InputFormat` (`-inp`, `-if`), and `-WindowStyle` (`-w`). It holds `-ConfigurationName` (`-config`), `-ConfigurationFile`, `-CustomPipeName`, and `-SettingsFile` (`-settings`). It also holds `-EncodedCommand` (`-e`, `-ec`), `-Version` (`-v`), and `-PSConsoleFile`. A `cmd` switch takes no separate argument. PowerShell `-File` ends the options.
     - **Several vector arguments.** Where PowerShell gets its script in several vector arguments, all that follows the first assignment drops. The values leave each vector argument before the join quotes it. See `docs/reference/test-slot.md` for limits.
   - **Home paths** become `~`.
     - **Shapes.** A home path is the home directory of the current user in either slash form and in the Git Bash drive form. The shapes `<drive>:\Users\<name>`, `/<drive>/Users/<name>`, `/Users/<name>`, and `/home/<name>` count too, 8.3 short names included. A shape with no drive letter counts only at the start of a path. A path outside these shapes does not count, because the text alone cannot identify it.
     - **Name end.** In a vector argument that is not a shell script, `<name>` ends at the next slash or at the end of the argument. Either kind of slash counts. Inside quotes of a shell string or script, it ends at the next slash or at the matching closing quote. Unquoted there, it ends at the next slash, white space, quote, or one of `;`, `&`, `|`, `<`, `>`, `(`, `)`. An unquoted name that holds one of these is not valid shell text without an escape, so it does not count.
     - **Limits.** The replacement for a vector argument runs before the join quotes it. See `docs/reference/test-slot.md` for limits.
3. **Exit 75 report.** Each caller that reports a missed slot names the measured wait and the holder that the wait last saw, with its pid and, when the record holds one, its command: the wrapper error line, and the warn line and `slot-timeout` summary of `--test-cmd`. A record with no command gives the pid only. An unreadable record says so. A wait that saw no holder says so. With several held slots, the report names the lowest index and counts the others. The holder comes from the reads that the polls already make, so the report adds no lock, process, read, or wait.
4. **Unchanged.** The default of one slot, the wait bound, the exit code, and the role prompts.

## Consequences

- A second batch on the host can still use up the slot wait of a turn. The turn reports the holder that it saw, so the cause is visible.
- The slot directory can be shared between OS users, as `/tmp` on Linux (ADR 0039). Another user can then read the redacted command in a record.
- Redaction matches the values of the writing and the reading process. A secret in the command text outside those values and the two rules of decision 2 stays in the record.
- The rules of decision 2 drop more text than a value where its end is in doubt, so a report can lose the rest of a command.
- The `--if-held` read of the held slots stays one read with no lock (ADR 0044). It also gives the first seen holder.
- A `slot-timeout` summary and its warn line grow by the bounded holder text.

## Alternatives

1. **Serve waiters in arrival order.** Not taken, for the reason in decision 1.
2. **State the limit only.** Not taken. The report then does not name the command that held the slot.
3. **Keep the holder command in a separate file.** Rejected. It needs its own write, read, and stale cleanup.

## Authors

Andro Marces

## Links

- [Issue #2611](https://github.com/andromarces/agent-loops/issues/2611)
- [Pull request #2628](https://github.com/andromarces/agent-loops/pull/2628)
- Partially supersedes [ADR 0039](0039-machine-wide-test-slot.md) and [ADR 0104](0104-accept-a-test-slot-command-as-an-argument-vector.md)
- Partially superseded by [ADR 0374](0374-drop-powershell-expressions-and-spaced-user-names-from-the-slot-holder-text.md)
- [ADR 0017: Run a test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md)
- [ADR 0044: Route a targeted run through the test slot while any slot is held](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md)
- [ADR 0046: Default the test slot count to one](0046-default-the-test-slot-count-to-one.md)
- [ADR 0096: Wait for a held slot in a bounded red run and report a miss](0096-wait-for-a-held-slot-in-a-bounded-red-run-and-report-a-miss.md)
- Implementation:
  - Source: `src/lib/slot-holder.mjs`, `src/lib/test-slot.mjs`, `src/lib/state-lock.mjs`, `src/lib/test-slot-cli.mjs`, `src/lib/test-cmd.mjs`
  - Tests: `tests/lib/test-slot.test.mjs`, `tests/lib/test-cmd.slot.test.mjs`
  - Docs: `docs/reference/test-slot.md`, `docs/reference/batch.md`
- [ADR Index](README.md)
