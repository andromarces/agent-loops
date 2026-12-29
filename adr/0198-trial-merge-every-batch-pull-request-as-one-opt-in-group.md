# 0198. Trial-merge every batch pull request as one opt-in group

## Status

partially-superseded

The superseded parts are two rules of decision 6. One is the reason `no overlap group` for
`--trial-merge` ([ADR 0248](0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md)).
The other is `trialMergeNotRun` in the summary of some interrupted resumes
([ADR 0417](0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md)).
Every other decision stays in force.

## Relation to ADR 0191

This ADR extends [ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md).
It adds an all-pull-request mode and a statement for a trial merge that does not run.
Every rule of ADR 0191 stays in force for the all-pull-request group, and nothing in ADR 0191 is
replaced.

## Superseded by

[adr/0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md](0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md)
partially supersedes this ADR. The replaced part is decision 6's rule that the reason is
`no overlap group` for `--trial-merge`. That reason stays only when no overlap group exists.
When overlap groups exist and none holds two succeeded heads, the reason is `no overlap group
holds two succeeded loop pull requests`, and `trialMergeSkippedGroups` names each left-out group.
The all-pull-request mode and every other decision stay in force.

[adr/0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md](0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md)
partially supersedes this ADR. The replaced part is the `trialMergeNotRun` of decision 6 in the
batch summary. It is replaced only for an interrupted resume that does not own the batch and lands
no status write.

## Date

2026-12-04

## Context

`batch start --trial-merge` trial-merges only overlap groups, and a group needs a changed file path
shared by two pull requests. Pull requests that change different files can still affect each other.
In one batch, a pull request changed a shared test helper module and another changed a test file
that imports it. No path was shared, so `overlapGroups` was empty, no trial merge ran, and the
summary gave no hint that the pull requests were never tested together.

## Decision

1. **A separate all-pull-request flag.** `batch start` takes `--trial-merge-all`, off by default.
   `--trial-merge` keeps no value. Passing both flags is accepted and means `--trial-merge-all`.
2. **One group of every succeeded pull request.** With the flag on, the trial-merge step takes one
   group that holds every succeeded loop pull request head, in manifest loop order and without
   repeats. A path overlap is not required. That group replaces the overlap groups for the trial
   step only.
3. **The overlap report stays.** `overlapGroups` is still computed, stored, and reported.
4. **ADR 0191 rules are unchanged.** The all group uses one detached work tree on `origin/<base>`,
   merges in loop order, runs `--setup-cmd` and `--test-cmd` only on a clean merge, pushes
   nothing, and tries to remove its work tree on every exit path, with `cleanupError` on an
   unconfirmed removal. The existing trial-merge path runs the group; no second implementation
   exists.
5. **One marked entry.** The result is one entry in `trialMergeGroups`, with `allPulls: true`,
   `paths: []`, and its `trialMerge` result. `batch status` and the batch summary show the entry
   and the mark.
6. **A no-recorded-result statement.** When the trial merge is on and no result is recorded, the
   batch summary and `batch status` derive `trialMergeNotRun` with the reason. The shared rule
   reads the stored trial-merge setting, `trialMergeGroups`, `overlapGroups`, and the succeeded
   loops that hold a pull request, so a stored batch written before the field existed shows the
   same reason. The reason is `no overlap group` for `--trial-merge`, or `fewer than two
   succeeded loops hold a pull request` for `--trial-merge-all`. A canceled batch says
   `the batch was canceled before a trial merge result was recorded`, which holds for a cancel
   before launch, during the merge, during setup, or during the test run; ADR 0191 drops its trial
   reports. The field means that no result is recorded, not that no trial merge started. The
   preflight path that skips every selected item stores no batch state, so its summary names the
   reason and `batch status` has no record.
7. **The stored setting survives a resume.** `settings.trialMergeAll` is stored only when the flag
   is passed, and a resume reads it from the manifest. A plain `--trial-merge` batch stores no
   `trialMergeAll` field, so its stored state and its overlap-group trial stay as on main.

## Consequences

- A batch can test every pull request head together even when no two pull requests share a path.
- The owner still sees the overlap groups, because the all-pull-request group does not replace
  them in the report.
- A batch that requested a trial merge and has no recorded result says so, with its reason, instead
  of leaving an empty result that reads as a pass.
- Plain `--trial-merge` keeps its overlap-group behavior and its stored state.

## Alternatives

1. **A `--trial-merge all` value.** Rejected. A separate flag keeps the existing flag's shape and
   makes both flags combine without a value rule.
2. **Always merge every pull request.** Rejected. The owner opts in, because a large batch pays for
   one more merge and test run.
3. **Replace the overlap report with the all group.** Rejected. The overlap report names the paths
   that need combined validation, and the all group does not replace that signal.

## Links

- [Issue #2158: Trial-merge pull requests that share no file path when the batch asks for it](https://github.com/andromarces/agent-loops/issues/2158)
- [PR #2161: Trial-merge every batch pull request as one opt-in group](https://github.com/andromarces/agent-loops/pull/2161)
- [ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md)
- [Implementation: trial merge](../src/batch/trial-merge.mjs)
- [Implementation: batch finalization](../src/batch/supervisor.mjs)
- [Implementation: batch arguments](../src/batch/args.mjs)
- [Tests: trial merge](../tests/batch/trial-merge.test.mjs)
- [Tests: batch outcomes](../tests/batch/supervisor.outcomes.test.mjs)
- [ADR Index](README.md)
