# 0347. Keep no arrival order for the test slot and name its holder

## Status

accepted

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
2. **Holder command.** The holder writes its command into its slot lock record, as the optional `command` field that `tryStateLock` writes. Stale-removal claims and other locks carry no such field. The text is one line with no control character, with the redaction of ADR 0017 and its amendments, and at most 200 characters plus `...`. A waiter applies the same function again when it reads a record. Two classes are removed as well:
   - **Inline assignments** keep the name only. An inline assignment is `NAME=value` at a token start in a shell string, in the script argument of a shell, or as one whole vector argument, with a value that is unquoted, quoted, or quoted with spaces, and also the value of cmd.exe `set`. An assignment in another language, in a file, or built by an expansion does not count, because the text alone cannot identify it. The values leave each vector argument before the join quotes it. When the end of a value is in doubt, the text is dropped up to its end.
   - **Home paths** become `~`. A home path is the home directory of the current user in either slash form and in the Git Bash drive form, and the shapes `<drive>:\Users\<name>`, `/<drive>/Users/<name>`, `/Users/<name>`, and `/home/<name>`, 8.3 short names included. A path outside these shapes does not count, because the text alone cannot identify it. An unquoted name of another user that holds a space and ends the path has no known end, so it stays outside the class.
3. **Exit 75 report.** Each caller that reports a missed slot names the measured wait and the holder that the wait last saw, with its pid and command: the wrapper error line, and the warn line and `slot-timeout` summary of `--test-cmd`. A record with no command gives the pid only. An unreadable record says so. A wait that saw no holder says so. With several held slots, the report names the lowest index and counts the others. The holder comes from the reads that the polls already make, so the report adds no lock, process, read, or wait.
4. **Unchanged.** The default of one slot, the wait bound, the exit code, and the role prompts.

## Consequences

- A second batch on the host can still use up the slot wait of a turn. The turn reports the holder, so the cause is visible.
- The slot directory can be shared between OS users, as `/tmp` on Linux (ADR 0039). Another user can then read the redacted command in a record.
- Redaction matches values of secret-named environment variables of the writing and the reading process. A secret that stands in the command text outside those values and the classes of decision 2 stays in the record.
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
