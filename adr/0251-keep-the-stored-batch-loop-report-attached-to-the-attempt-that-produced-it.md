# 0251. Keep the stored batch loop report attached to the attempt that produced it

## Status

partially-superseded

Superseded by: decision 8's read rule for a launching supervisor stop of a live child, replaced by [ADR 0253](0253-close-three-batch-loop-checkpoint-gaps.md).
Superseded by [ADR 0253](0253-close-three-batch-loop-checkpoint-gaps.md) for decision 10's rule that the launching supervisor stop keeps a separate accounting read.
In force: decisions 1 to 7 and 9, decision 8's other stop rules, and decision 10's offline-stop read rule and no-extra-write rule.

## Supersedes

This ADR partially supersedes
[ADR 0115: Report each loop's final report in the batch summary](0115-batch-loop-final-report.md).
The replaced part is decision 1's rule that each loop entry carries one report object. A loop
entry carries a report only for the attempt that ended; a state that ends no attempt carries
`report: null` and shows no earlier attempt's report.

This ADR also partially supersedes decision 10 of ADR 0115. The replaced part is its rule that an
unreadable transcript replaces the report with the unread state, for one case only: an offline
`batch stop` of a running attempt that holds a readable report keeps that report and logs the read
failure. Every other read failure, and every loop end, keeps decision 10.

Decision 1's rule that the batch summary holds one report per loop stays in force, and so do
decisions 3, 4, 6 to 9, 12, and 13, decision 10's other rules, and decision 11's redaction rule.

## Superseded by

[ADR 0253: Close three batch loop checkpoint gaps](0253-close-three-batch-loop-checkpoint-gaps.md) partially supersedes this ADR. The replaced part in decision 8 is its read rule for a launching supervisor stop of a live child. The replaced part in decision 10 is its rule that this stop keeps a separate accounting read. Decision 10's offline-stop one-read rule stays in force, and so do decisions 1 to 7 and 9. Every other rule of decision 8 stays in force.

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

1. **A report belongs to the attempt that ended.** Only a checkpoint update that records the end
   of a running attempt stores that attempt's report, read or unread, in the same write as the
   status.
2. **One shared transition applies the rule.** Every loop checkpoint update passes through
   `transitionLoopReport` in `updateLoop`. `createBatchStore` writes the initial queued checkpoints
   directly with `report: null`. A caller that stores a report keeps it. A write that starts an
   attempt, requeues the loop, or advances the attempt count stores `report: null`. A write that
   only ends an attempt the checkpoint was running keeps the report the caller computed for it.
   Every other write keeps the report the checkpoint holds.
3. **A write that ends no running attempt builds no report.** The supervisor builds a report only
   when the checkpoint it ends was running. A queued or needs-owner loop that stops or skips stores
   no report of an earlier attempt, whatever the target status. A needs-owner write from a
   checkpoint that is not running keeps the stored report, because that state still describes the
   attempt that ended.
4. **The attempt count advances with the clear.** The write that advances `attempts` clears the
   stored report in the same checkpoint write, so no reader and no crash sees the new count beside
   the earlier attempt's report.
5. **A rollback restores the step it undoes.** A canceled relaunch that already wrote the attempt
   count writes the count and the report back to their values before that write, when that rollback
   is the last write of the step. When a control already settled the checkpoint, the rollback
   writes only the attempt count, and the shared transition clears any report the control left. A
   stop applied in that poll ends no running attempt and stores no report.
6. **A state that keeps its own attempt's report carries it forward.** The `pr-head-unresolved` and
   `main-work-tree-changed` stops set the report of the attempt they ended. An `abandon` or `skip`
   answer keeps that readable report in the failed or skipped checkpoint and never replaces it with
   an `unread` report of the same attempt. Only a `resume` answer clears it, through the shared
   transition.
7. **A task replacement clears the report of the attempt that ended first.** A replacement that
   requeues a running loop writes `report: null` on the live and the offline path, so the next
   attempt starts without it.
8. **A stop that settles an attempt with a recorded child stores its report.** An offline stop of
   a running attempt with a recorded child reads the transcript once; the same read builds the
   report and the declared pull request. When the read yields an unread report and the checkpoint
   holds a readable report, the stop keeps the stored report and logs the read failure. With no
   stored report it stores the unread report, so the failure stays visible. A supervisor stop that
   settles a recorded child stores the attempt's report, read or unread. The launching supervisor's
   stop of a live child reads the transcript once for step and pull-request accounting and again for
   the report; a replacement supervisor that settles a dead recorded child reads it once and stores
   the report. A stop of a loop with no recorded child for the current attempt — the final pre-spawn
   poll, a queued or requeued loop, or an offline running checkpoint whose pid is null — reads no
   transcript and stores no report. The choice follows the recorded child, not the code path.
9. **A checkpoint `report: null` is not the summary's `missing` report object.** A checkpoint with
   `report: null` records that the state ends no attempt and holds no report. The batch summary and
   `batch status` render that checkpoint as the `missing` report object: `state: "missing"`,
   `transcriptRead: { ok: false }`, and null summary, error, failed-turn test, warnings, and
   `warningsOverflow`. They never render it as `no-attempt` and never show a stored report for it.
10. **The one-read guarantee belongs to the offline stop.** An offline stop of a running attempt with
    a recorded child reads the transcript once for the report and the declared pull request, and
    stores the report in the status write. A loop end adds no store write for the report. A launching
    supervisor's stop of a live child keeps its separate step and pull-request accounting read.

## Consequences

- `batch status` and the summary show a report only for a state that ended an attempt, never an
  earlier attempt's abort as a running or requeued loop's own.
- A checkpoint `report: null` reads as the `missing` report object in the summary and status, so a
  reader never confuses it with the `no-attempt` report of a loop that ran no attempt.
- A temporary transcript read failure during an offline stop no longer erases a report that the
  checkpoint held.
- An offline stop of a loop that is not running reads no transcript and adds no report.
- A running loop reads as `missing` in `batch status`, which names that the checkpoint holds no
  report for the current attempt.
- A task replacement starts its next attempt with no earlier report.
- A canceled relaunch leaves the interrupted attempt's count and report as they were.
- A control that settles the same pre-spawn poll leaves no report of the earlier attempt.
- An `abandon` or `skip` of a needs-owner state keeps that attempt's readable report even when the
  transcript can no longer be read.
- The `pr-head-unresolved`, `main-work-tree-changed`, interrupted, and terminal loop ends keep
  their stored report.

## Alternatives

1. **Clear the report only in each relaunch and replacement path.** Rejected. The paths share one
   checkpoint write, and a separate clear in each path can miss a new non-end status write.
2. **Store an unread report for a non-running stop.** Rejected. A stop that ends no attempt builds
   no report, and a report it could not read is not the stopped attempt's.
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
