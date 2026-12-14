# 0248. Include the open pull requests of failed loops in the overlap report

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md). The replaced part is decision 1's clause that a loop without a succeeded status is not read. An open pull request that a loop with any status records is compared. Every other decision, consequence, and alternative stays in force.

This ADR partially supersedes [ADR 0177: Read the undeclared pull request in the batch overlap report](0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md). The replaced part is decision 1's clause that the read takes the pull request of each succeeded loop. The replaced scope is every loop; the `pr`, else `prUndeclared` order stays. Decision 2's warning for a succeeded loop with no number, and decision 3, stay in force.

This ADR partially supersedes [ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md). The replaced part is decision 2's clause that each overlap group is trial-merged. Only a group whose pull requests belong to at least two succeeded loops runs a trial. Every other decision, consequence, and alternative stays in force.

This ADR partially supersedes [ADR 0198: Trial-merge every batch pull request as one opt-in group](0198-trial-merge-every-batch-pull-request-as-one-opt-in-group.md). The replaced part is decision 6's reason `no overlap group` for `--trial-merge`. That reason stays for an empty overlap report. A report with overlap groups that none holds two succeeded loop pull requests names a different reason. The all-pull-request mode and every other rule stay in force.

## Date

2026-12-14

## Context

ADR 0176 decision 1, as amended by ADR 0177, reads the changed-file lists of the pull requests of the succeeded loops only. A failed loop keeps the pull request that its worker opened, declared or in `prUndeclared`, and that pull request stays open. The report leaves it out, so a batch whose loops failed can hold `overlapGroups: []` and `trialMergeNotRun: "no overlap group"` while overlapping pull requests stay open.

On 2026-12-14 a batch of five issue loops ended `failed`: every loop aborted after its worker opened a pull request. Three of those pull requests changed `scripts/landing/run_daily.py` and its test file, and three changed one runbook. The summary held `overlapGroups: []` and `trialMergeNotRun: "no overlap group"` although `--trial-merge` was on ([issue #2300](https://github.com/andromarces/agent-loops/issues/2300)).

## Decision

1. The overlap report compares the open pull request of every loop that records one, whatever the loop status. A loop names its pull request as `pr`, else `prUndeclared`. A succeeded loop keeps its current read: no state read, and one warning when it names no number. A loop with another status that names no number is left out without a warning.
2. The pull request that only a loop with another status records is read through the REST pulls endpoint first. A closed or merged pull request stays out of the comparison. A state read that fails or throws names that number in `overlapIncomplete` with one warning, never out of the report. An open pull request then reads its file list in the same proof as a succeeded loop's pull request.
3. A number that both a succeeded and a non-succeeded loop record is read once, as the succeeded loop's pull request.
4. The trial merge keeps its input: it merges only the heads of succeeded loops. `--trial-merge-all` is unchanged. For `--trial-merge`, each overlap group runs on its succeeded heads only, and a group with fewer than two succeeded heads runs no trial.
5. The summary and `batch status` record the reason no trial ran. When `overlapGroups` is empty, `trialMergeNotRun` stays `no overlap group`. When overlap groups exist and none holds two succeeded loop pull requests, it reads `no overlap group holds two succeeded loop pull requests`. `trialMergeSkippedGroups` lists `{ pulls, reason }` for each group left out, with the reason `fewer than two succeeded loop pull requests`. It is derived from the stored fields, so it adds no manifest write, and it is absent when empty.
6. Every other rule of ADR 0176, ADR 0177, ADR 0191, and ADR 0198 stays in force, including the file-list proof, `overlapIncomplete`, the repository host, the warning and exit-code behavior, and the finalization.

## Consequences

- A batch with a failed loop that holds an open pull request reports that pull request and its overlapping paths, so an empty list never reads as no overlap while that pull request stays open.
- A closed or merged pull request of a failed loop does not read as open work.
- A state read that cannot prove the pull request state names the number in `overlapIncomplete`, so the report never drops it silently.
- One pull request number is read once, even when a succeeded and a non-succeeded loop both record it.
- A trial merge runs only on heads that the batch accepted, and a left-out group is named with its reason instead of reading as no overlap.
- The new fields are derived from stored state, so a completion writes no additional manifest field.

## Alternatives

1. **Keep the read to succeeded loops.** Rejected by issue #2300. The failed loops left their pull requests open, so the report read as no overlap.
2. **Read the pull request state of every loop, succeeded included.** Rejected. The succeeded loop's pull request was proved at its own gate, and a second state read can change a report that already passed.
3. **Name a failed loop's pull request in `overlapIncomplete` instead of comparing it.** Rejected. The pull request is open and comparable, and the report exists to name the overlap that needs combined validation.
4. **Run a trial merge on a group with one succeeded head.** Rejected. The merge would test a head that the batch did not accept.
5. **Store the skipped groups at completion.** Rejected. The list follows from the stored overlap groups and loop statuses, so a manifest write adds state without a new fact.

## Links

- [Issue #2300: Include the open pull requests of failed batch loops in the overlap report](https://github.com/andromarces/agent-loops/issues/2300)
- [PR #2305: Include the open pull requests of failed loops in the overlap report](https://github.com/andromarces/agent-loops/pull/2305)
- [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md)
- [ADR 0177: Read the undeclared pull request in the batch overlap report](0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md)
- [ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md)
- [ADR 0198: Trial-merge every batch pull request as one opt-in group](0198-trial-merge-every-batch-pull-request-as-one-opt-in-group.md)
- [Implementation: changed-file groups](../src/batch/overlap.mjs)
- [Implementation: trial merge](../src/batch/trial-merge.mjs)
- [Implementation: batch finalization](../src/batch/supervisor.mjs)
- [Implementation: batch status](../src/batch/status.mjs)
- [Tests: changed-file groups](../tests/batch/overlap.test.mjs)
- [Tests: trial merge](../tests/batch/trial-merge.test.mjs)
- [Tests: batch outcomes](../tests/batch/supervisor.outcomes.test.mjs)
- [ADR Index](README.md)
