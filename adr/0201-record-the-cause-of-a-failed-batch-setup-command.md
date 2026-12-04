# 0201. Record the cause of a failed batch setup command

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0115: Report each loop's final report in the batch summary](0115-batch-loop-final-report.md).
The replaced part is decision 5's rule that `error` comes from the transcript `error` field. A
loop that fails its `--setup-cmd` before any attempt reads `error` from the reported setup
cause. Every other decision, consequence, and acceptance check of ADR 0115 stays in force, and a
loop with a transcript keeps the transcript as the source of `error`.

## Date

2026-12-04

## Context

A batch loop whose `--setup-cmd` fails records only `status: "failed"` and
`reason: "setup-failed"`. `runSetup` in `src/batch/worker.mjs` returned a boolean and discarded
the exit code, the stderr, and whether a timeout or a cancel ended the command. The loop report
then read `state: "no-attempt"`, `error: null`, because the loop wrote no transcript.

A missing tool, a failed install, a timeout, and a cancel all read the same. The owner had to run
the setup command by hand in the work tree to tell them apart (issue #2164).

## Decision

1. **The setup result carries its cause.** `runSetup` returns `{ ok: true }`, or
   `{ ok: false, exitCode, timedOut, isCanceled, stderrTail }`. `exitCode` is null when the
   command did not reach an integer exit code.
2. **A failed setup writes one checkpoint with the report.** The loop records `status: "failed"`,
   `reason: "setup-failed"`, and a `no-attempt` report whose `error` is the cause: the exit
   code, or the timeout or the cancel, then the stderr tail. The status write and the report are
   the same write.
3. **The stderr tail is redacted and bounded.** It is redacted with the shared captured-output
   rule of ADR 0017 and keeps the last `TAIL_CHARS` UTF-8 bytes, the existing captured-output
   tail size of a test command (8 KiB). The cut starts on a character boundary, so a multibyte
   character at the boundary is dropped whole.
4. **The cause reaches every reader.** It is `report.error` in the JSON summary and in
   `batch status`. The batch progress line names the short form, for example
   `failed (setup-failed: exit 127)`, `failed (setup-failed: timed out)`, or
   `failed (setup-failed: canceled)`.
5. **A successful setup records no cause.** It stores no cause field and adds no checkpoint write
   beyond the existing `setupDone` write.
6. **The audit caller keeps its pause behavior.** A failed audit setup still throws the
   `setup-failed` pause. Its message names the short cause.

## Consequences

- An owner reads why a setup failed from the batch summary, from `batch status`, and from the
  progress line, without rerunning the command in the work tree.
- A loop that failed at setup reads `report.state: "no-attempt"` with a non-null
  `report.error`. A reader that treats a no-attempt state as a clean loop now finds the cause.
- The cause adds no store write: a failed setup already wrote its failed status.
- The stderr tail cannot flood the checkpoint. It is bounded to 8 KiB of UTF-8 bytes and redacted.
- A cancel that the batch already handles as an interruption records no setup failure, as before.

## Alternatives

1. **Record a separate `setupError` loop field.** Rejected. The stored report already reaches
   every reader, and a second field could disagree with it.
2. **Store the unbounded stderr.** Rejected. A failed install can print megabytes, and the
   checkpoint would grow without a bound.
3. **Write a new redaction helper for the tail.** Rejected. ADR 0017 already defines the
   captured-output redaction that the report and the test command use.

## Authors

Andro Marces

## Links

- [Issue #2164: Record the cause of a failed batch setup command](https://github.com/andromarces/agent-loops/issues/2164)
- [Pull request #2167: Record the cause of a failed batch setup command](https://github.com/andromarces/agent-loops/pull/2167)
- [ADR 0115: Report each loop's final report in the batch summary](0115-batch-loop-final-report.md)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- Implementation: `src/batch/worker.mjs`, `src/batch/launch.mjs`, `src/batch/report.mjs`, `src/batch/audit.mjs`
- Tests: `tests/batch/worker.test.mjs`, `tests/batch/report.test.mjs`, `tests/batch/status.test.mjs`, `tests/batch/supervisor.reports.test.mjs`
- [ADR Index](README.md)
