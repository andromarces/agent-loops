# 0393. Print a compact batch status by default

## Status

partially-superseded

Partially superseded by [ADR 0422](0422-report-the-trial-merge-command-that-did-not-pass.md).
The replaced part is decision 2's sentence that compact output keeps every other field.
It is replaced only for the `notPassed.tail` of a trial merge. Every other part stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md).
The replaced part is decision 3's sentence that `batch status` shows `task`, `taskText`, and `taskSource`.
Default `batch status` omits task text and keeps `taskSource`.
`--full` prints the full indented JSON with task text and whole path lists that both status forms printed before this ADR.

This ADR partially supersedes
[ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md).
The replaced part is decision 6's sentence that `batch status` prints the stored overlap fields.
Default `batch status` bounds `overlapGroups[].paths` to 20 entries and adds `pathsTotal`.
`--full` prints the full indented JSON, with whole stored path lists, as both status forms printed before this ADR.

This ADR partially supersedes
[ADR 0195: Report a base-branch advance that overlaps a loop's pull request](0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md).
The replaced part is decision 4's sentence on `overlappingPaths` output.
Default `batch status` bounds `baseAdvanced.overlappingPaths` to 20 entries and adds `overlappingPathsTotal`.
`--full` prints the full indented JSON, with whole stored path lists, as both status forms printed before this ADR.

## Superseded by

[adr/0422-report-the-trial-merge-command-that-did-not-pass.md](0422-report-the-trial-merge-command-that-did-not-pass.md)
partially supersedes this ADR. The replaced part is decision 2's sentence "It keeps `taskSource` and every other field."
It is replaced only for `trialMergeGroups[].trialMerge.notPassed.tail`, which compact output cuts.
Every other decision, consequence, and alternative stays in force.

## Date

2026-12-28

## Context

`agent-loop batch status` can add about 50,000 tokens to an interactive parent in one call.
The command copies the whole manifest and each loop entry holds the rendered task text.
With no id, the command prints every stored manifest in full.
The final summaries of `batch start` and `batch resume` also print task text and long path lists.
The interactive `agent-loop status` view and JSON must not change.

## Decision

1. **Keep the existing reads unchanged.** `loopEntry`, `readLoopView`, `readBatchStatus`, and `listBatches` keep their return values.
   The `runBatch` and `resumeBatch` return values stay full.
   The CLI applies a pure projection before printing, and that projection never mutates its input.
2. **Compact `batch status --batch <id>` output.** The command prints one-line JSON with no indent.
   It omits `items`, `task`, `taskText`, `taskOverride`, `text`, and `settings.taskTemplate`.
   It keeps `taskSource` and every other field.
   The projection strips keys only at those named places, so a report or a decision keeps its content.
3. **Bounded lists.** Each compact path list keeps its first 20 entries, stays an array, and drops no group, pull request number, merge entry, or loop.
   A sibling field holds the total: `pathsTotal`, `conflictsTotal`, or `overlappingPathsTotal`.
   The bounded lists are `overlapGroups[].paths`, `trialMergeGroups[].paths`, `trialMergeGroups[].trialMerge.merges[].conflicts`, and `loops[].baseAdvanced.overlappingPaths`.
   `needsCombinedValidation`, `trialMergeNotRun`, and `trialMergeSkippedGroups` come from the full lists.
   A missing list in a stored record is tolerated.
4. **Compact no-id `batch status` output.** The command prints one-line JSON with one entry per batch, newest first.
   Each entry holds `id`, `status`, `createdAt`, and `loops`, which counts loops per status.
   The counts use the same loop rule as `--batch`, so a dead owner counts as `stale` and skipped and queued items count too.
   The command reuses `readBatchStatus` with no `gh`, so it makes no GitHub read.
   An unreadable checkpoint keeps its entry and names the read error in `error`.
5. **`--full` option.** `--full` prints the full indented JSON, with `items`, task text, and whole path lists, for both status forms.
   Only `status` accepts it; `resume`, `remove`, and `batch audit` refuse it as an unknown argument.
   `--full=<value>` is refused, and `--help` keeps its behavior.
6. **Compact final summary.** The printed final summary of `batch start` and `batch resume` uses the compact loop entry on every exit path.
   Its indent, other fields, and path lists stay unchanged.

## Consequences

- A parent reads compact status output and uses `--full` when it needs task text or full path lists.
- The output holds no task text by default and bounds each path list to 20 entries with its total.
- The interactive status view and its JSON do not change.
- Existing internal callers and tests keep the full return values of the batch reads.

## Alternatives

1. **Remove fields from `loopEntry` and `readBatchStatus`.** Rejected. Existing callers and tests read the full values.
2. **Strip task-like keys recursively.** Rejected. Reports and decisions keep their own content.
3. **Truncate a path list without a total.** Rejected. The parent needs the total count to see the full overlap.

## Authors

Andro Marces

## Links

- [Issue #2725: Print a compact batch status by default](https://github.com/andromarces/agent-loops/issues/2725)
- [Pull request #2745: Print a compact batch status by default](https://github.com/andromarces/agent-loops/pull/2745)
- [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md)
- [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md)
- [ADR 0195: Report a base-branch advance that overlaps a loop's pull request](0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md)
- Implementation: `src/batch/status.mjs`, `src/batch/cli.mjs`
- Tests: `tests/batch/status.test.mjs`, `tests/batch/cli.test.mjs`
- [ADR 0422: Report the trial merge command that did not pass](0422-report-the-trial-merge-command-that-did-not-pass.md)
- [ADR Index](README.md)
