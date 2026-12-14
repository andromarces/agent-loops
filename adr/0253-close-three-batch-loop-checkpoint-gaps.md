# 0253. Close three batch loop checkpoint gaps

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0251: Keep the stored batch loop report attached to the attempt that produced it](0251-keep-the-stored-batch-loop-report-attached-to-the-attempt-that-produced-it.md).
The replaced part is decision 8's read rule for a launching supervisor stop of a live child.
It also replaces decision 10's rule that this stop keeps a separate accounting read.
The one-read rule now covers that stop too.
Every other decision of ADR 0251 stays in force.

## Date

2026-12-15

## Context

Three batch loop checkpoint paths missed the per-attempt report rule of ADR 0251.
Each path also occurs on base commit `07478b7`.

1. A cancel in the final pre-spawn poll restores the attempt count and report. The checkpoint keeps the provisional `running` status, so a loop that spawned no child reads as running.
2. A launching supervisor stop of a live child reads the transcript twice. One read serves step and pull-request accounting, then another read builds the report. An offline stop and a replacement supervisor read the transcript once.
3. A live task replacement can fail to read the step accounting from the transcript. The loop enters `needs-owner` with no report of the attempt that ended.

## Decision

1. **A final-poll cancel restores the prior status too.** A cancel in the final pre-spawn poll with no settled control writes the prior status, count, and report in one checkpoint write. A control that settled the checkpoint keeps its own status and report field, and the rollback writes only the attempt count.
2. **A launching supervisor stop reads a live child's transcript once.** The same read serves step and pull-request accounting and the attempt report, read or unread. An offline stop and a replacement supervisor keep their one-read rule too.
3. **A live task replacement that enters needs-owner stores the ended attempt report.** The report comes from the transcript read of the attempt that ended. The report state is `unread` when that read failed.

## Consequences

- A loop canceled in the final pre-spawn poll keeps its status from before the relaunch, with its count and report.
- A launching supervisor stop reads a live child's transcript once for accounting and the report.
- A live task replacement with unreadable step accounting stores the ended attempt's report, read or unread.
- ADR 0251 decision 8 and decision 10 now defer to this ADR for the launching supervisor live-child stop.

## Alternatives

1. **Keep the second read for the report.** Rejected. One read gives accounting and report the same transcript snapshot.
2. **Restore only the attempt count on a final-poll cancel.** Rejected. A provisional `running` status describes a child that never started.
3. **Store no report on a task replacement needs-owner stop.** Rejected. The state ends an attempt and names its failure evidence.

## Authors

Andro Marces

## Links

- [Issue #2320: Close three batch loop checkpoint gaps that predate the per-attempt report](https://github.com/andromarces/agent-loops/issues/2320)
- [PR #2322: Close three batch loop checkpoint gaps](https://github.com/andromarces/agent-loops/pull/2322)
- [ADR 0251: Keep the stored batch loop report attached to the attempt that produced it](0251-keep-the-stored-batch-loop-report-attached-to-the-attempt-that-produced-it.md)
- Implementation: `startChild` in `src/batch/launch.mjs`
- Implementation: `applyStopControl` in `src/batch/controls.mjs`
- Implementation: `applyStopRequest` and `settleChild` in `src/batch/supervisor.mjs`
- Tests: `tests/batch/supervisor.report-write.test.mjs` and `tests/batch/supervisor.reports.test.mjs`
- Docs: `docs/reference/batch.md`
- [ADR Index](README.md)
