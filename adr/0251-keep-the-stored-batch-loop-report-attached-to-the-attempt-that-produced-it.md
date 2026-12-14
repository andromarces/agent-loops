# 0251. Keep the stored batch loop report attached to the attempt that produced it

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0115: Report each loop's final report in the batch summary](0115-batch-loop-final-report.md).
The replaced part is decision 1's rule that each loop entry carries one report object. A loop
entry carries a report only for the attempt that ended; a state that ends no attempt carries
`report: null` and shows no earlier attempt's report. Decision 1's rule that the batch summary
holds one report per loop stays in force, and so do decisions 3, 4, 6 to 10, 12, and 13, and
decision 11's redaction rule.

## Date

2026-12-14

## Context

A batch loop checkpoint stores the report of its last finished attempt in `report`
([ADR 0115](0115-batch-loop-final-report.md)). Several paths left that value attached to a state
that does not describe it, so `batch status` and the final summary showed an earlier attempt's
abort as the loop's own report ([issue #2311](https://github.com/andromarces/agent-loops/issues/2311)).

1. A relaunch wrote `attempts` and then `status: "running"` and never cleared `report`, so attempt 2
   ran with attempt 1's report until attempt 2 ended.
2. An offline `batch stop` read the report and stored an `unread` report when the transcript could
   not be read, so a temporary read failure erased the report that the checkpoint held.
3. A task replacement wrote `status: "queued"` and kept the report of the attempt that ended before
   the replacement, so the next stop reported it as its own.
4. A needs-owner write during a running attempt kept the previous attempt's report, because a report
   was stored only when a loop ended.

A state that ends an attempt already stores that attempt's report, read or unread. The
`pr-head-unresolved` and `main-work-tree-changed` stops store the report of the attempt that ended
with them, and every terminal loop end does the same.

## Decision

1. **A report belongs to the attempt that ended.** Only a status write that records the end of an
   attempt stores that attempt's report, read or unread, in the same checkpoint write as the status.
2. **Every other status write clears the stored report.** The shared loop checkpoint write clears
   `report` unless the write records a loop end or sets a report itself. A running attempt and a
   requeued loop therefore carry no report of an earlier attempt.
3. **The stops that end an attempt keep their report.** The `pr-head-unresolved` and
   `main-work-tree-changed` stops set the report of the attempt they ended, so a later abandon
   keeps it in the failed checkpoint.
4. **A task replacement clears the report of the attempt that ended first.** A replacement that
   requeues a running loop writes `report: null` on the live and the offline path, so the next
   attempt starts without it.
5. **An offline stop reads the transcript once.** The same read builds the report and the declared
   pull request. When the read yields an unread report and the checkpoint holds a report, the stop
   keeps the stored report and logs the read failure. With no stored report it stores the unread
   report, so the failure stays visible.
6. **The transcript read stays single.** A loop end reads its transcript once and stores the report
   in the status write, so the report adds no store read or write.

## Consequences

- `batch status` and the summary show a report only for a state that ended an attempt, never an
  earlier attempt's abort as a running or requeued loop's own.
- A temporary transcript read failure during an offline stop no longer erases a report that the
  checkpoint held.
- A running loop reads as `missing` in `batch status`, which names that the checkpoint holds no
  report for the current attempt.
- A task replacement starts its next attempt with no earlier report.
- The `pr-head-unresolved`, `main-work-tree-changed`, interrupted, and terminal loop ends keep
  their stored report.

## Alternatives

1. **Clear the report only in each relaunch and replacement path.** Rejected. The paths share one
   checkpoint write, and a separate clear in each path can miss a new non-end status write.
2. **Keep the stored report on a read failure only when the loop is running.** Rejected. Any offline
   stop that cannot read the report holds the same risk of erasing it, whatever the stored status.
3. **Store the read failure beside the kept report.** Rejected. The report has no field for a second
   read outcome, and a log line names the failure without changing the kept report.
4. **Read the transcript twice, once for the report and once for the pull request.** Rejected. One
   read serves both values and keeps a transient failure from affecting only one of them.

## Authors

Andro Marces

## Links

- [Issue #2311: Keep the stored batch loop report attached to the attempt that produced it](https://github.com/andromarces/agent-loops/issues/2311)
- [PR #2316: Keep the stored batch loop report attached to the attempt that produced it](https://github.com/andromarces/agent-loops/pull/2316)
- [ADR 0115: Report each loop's final report in the batch summary](0115-batch-loop-final-report.md)
- Implementation:
  - Shared checkpoint write: `changeLoop` in `src/batch/supervisor.mjs`
  - Offline stop and task replacement: `applyStopControl` and `applyTaskControl` in `src/batch/controls.mjs`
  - Report builder: `loopReportFromRead` in `src/batch/report.mjs`
- Tests: `tests/batch/controls.test.mjs` and `tests/batch/supervisor.reports.test.mjs`
- Docs: `docs/reference/batch.md`
- [ADR Index](README.md)
