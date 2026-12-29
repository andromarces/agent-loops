# 0422. Report the trial merge command that did not pass

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md).
The replaced part is decision 7's clause that a slot refusal reads as failed tests.
The replaced part is also decision 9's sentence that `tests` is `passed`, `failed`, or `skipped`.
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
4. The runner calls `onStart` after the command process starts.
   An `error` status or a thrown error reads `failed` only after that call.
5. Compact `batch status` cuts `tail` to its last 2000 characters and adds `tailTotal`.
   `--full` and the printed batch summaries keep the whole stored tail.
6. No exit code changes, and a notification holds no command output.

## Consequences

- The owner reads the cause of a trial result without a repeat of the merge.
- A stored batch without `notPassed` reads and prints as before.
- A batch summary can grow by up to 8192 characters for each group with a command that did not pass.

## Alternatives

1. **Keep `failed` and store only the status.** Rejected. A command that did not run would still read as a test failure.
2. **Parse the runner summary text to find a start.** Rejected. A signal and a failed spawn give the same text.
3. **Store the whole output.** Rejected. The batch manifest and the parent output need a bound.

## Authors

Andro Marces

## Links

- [Issue #2793: Report the output and the real status of a trial merge test command that does not pass](https://github.com/andromarces/agent-loops/issues/2793)
- [PR #2800: fix(batch): report the trial merge command that did not pass](https://github.com/andromarces/agent-loops/pull/2800)
- [ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md)
- [ADR 0393: Print a compact batch status by default](0393-print-a-compact-batch-status-by-default.md)
- Implementation: `src/batch/trial-merge.mjs`, `src/batch/status.mjs`, `src/lib/test-cmd.mjs`
- Tests: `tests/batch/trial-merge.test.mjs`, `tests/batch/status.test.mjs`
- [ADR Index](README.md)
