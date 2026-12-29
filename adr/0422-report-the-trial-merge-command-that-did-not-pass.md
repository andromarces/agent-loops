# 0422. Report the trial merge command that did not pass

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md).
The replaced part is decision 7's clause that a slot refusal reads as failed tests.
The replaced part is also decision 9's sentence that `tests` is `passed`, `failed`, or `skipped`.
Every other decision, consequence, and alternative stays in force.

This ADR also partially supersedes
[ADR 0393: Print a compact batch status by default](0393-print-a-compact-batch-status-by-default.md).
The replaced part is decision 2's sentence "It keeps `taskSource` and every other field."
It is replaced only for `trialMergeGroups[].trialMerge.notPassed.tail`.
Every other decision, consequence, and alternative stays in force.

## Date

2026-12-29

## Context

A trial merge kept only `tests: "failed"` for a command that did not pass.
The runner status, exit code, and output tail reached only the log, or nothing.
A slot timeout and a failed setup command read the same as a test failure.
The trial work tree is removed, so the owner repeated the merge by hand to see the output.

## Decision

1. `tests` reports the test command only.
   `passed` and `failed` apply only to a test command that started.
   A test command that did not start gives `not-run`.
2. A setup command that does not pass gives `not-run`.
3. A command that does not pass adds `notPassed` to `trialMerge`, with `command`, `status`, `exitCode`, and `tail`.
   `command` is `setup` or `test`. `status` is the status of the test command runner.
   `tail` is the redacted tail of that runner, with no second redaction or bound.
   A runner that throws gives status `error`, a null `exitCode`, and an empty `tail`.
   A cut of UTF-8 output does not start a tail with part of a character.
4. The runner calls `onStart` after the command process starts and the bound and the cancel are armed.
   An exception from `onStart` is logged and changes nothing in the run.
   An `error` status or a thrown error reads `failed` only after that call.
5. Compact `batch status` keeps the last 2000 characters of `tail`, or an equal share of 8000 if that is smaller.
   The share divides 8000 by the number of groups that hold a `notPassed` tail.
   It adds `tailTotal`, and keeps `command`, `status`, and `exitCode` for each group.
   `--full` and the printed batch summaries keep the whole stored tail.
6. No exit code changes, and a notification holds no command output.

## Consequences

- The owner reads the cause of a trial result without a repeat of the merge.
- A stored batch without `notPassed` reads and prints as before.
- A batch summary grows for each group with a command that did not pass.
  The growth is the `notPassed` metadata and a tail of at most 8192 characters, plus the JSON escaping.
- Compact `batch status` prints at most 8000 characters of tail text, before the JSON escaping.

## Alternatives

1. **Keep `failed` and store only the status.** Rejected. A command that did not run would still read as a test failure.
2. **Parse the runner summary text to find a start.** Rejected. A signal and a failed spawn give the same text.
3. **Store the whole output.** Rejected. The batch manifest and the parent output need a bound.
4. **Report the start in the runner result.** Rejected. A runner that throws returns no result, so the start would be lost.

## Authors

Andro Marces

## Links

- [Issue #2793: Report the output and the real status of a trial merge test command that does not pass](https://github.com/andromarces/agent-loops/issues/2793)
- [PR #2800: fix(batch): report the trial merge command that did not pass](https://github.com/andromarces/agent-loops/pull/2800)
- [ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md)
- [ADR 0393: Print a compact batch status by default](0393-print-a-compact-batch-status-by-default.md)
- Implementation: `src/batch/trial-merge.mjs`, `src/batch/status.mjs`, `src/lib/test-cmd.mjs`, `src/lib/tail-text.mjs`
- Tests: `tests/batch/trial-merge.test.mjs`, `tests/batch/status.test.mjs`, `tests/lib/test-cmd.test.mjs`, `tests/lib/test-cmd.slot.test.mjs`
- [ADR Index](README.md)
