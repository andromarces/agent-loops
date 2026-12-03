# 0191. Trial-merge and test each batch overlap group

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md).
The replaced part is decision 10's clause that the batch never merges, combines, or tests the pull requests.
The replaced part is also alternative 8, which rejects that step.
Every other decision, consequence, and alternative stays in force.

## Date

2026-12-03

## Context

ADR 0176 reports the overlap groups of a completed batch and merges nothing.
The owner then trial-merges each group by hand.
A 15-loop batch on a consumer repository put all 15 pull requests in one group ([issue #2134](https://github.com/andromarces/agent-loops/issues/2134)).
A sequential merge found 10 conflicts and 4 semantic breaks.
Every pull request had passed its own review and CI.
The overlap report named the group but gave no merge or test signal.

## Decision

1. `batch start` takes `--trial-merge`, off by default.
   The manifest stores it as `settings.trialMerge`.
   A resume reuses the stored value and takes no such flag.
2. With the setting on, each overlap group is trial-merged before the batch records `completed` or `failed`.
3. One detached work tree on `origin/<base>` is added under the batch work-tree root.
   The step creates no branch.
4. The heads merge in the order of the loops in the manifest.
   Each head comes from `git fetch --no-tags origin refs/pull/<n>/head` and `FETCH_HEAD`.
5. A merge uses `git merge --no-ff --no-edit` with a fixed identity.
   The identity is passed with `-c user.name` and `-c user.email` on that command only.
   Hooks stay enabled and no config is written.
6. A conflicted merge records its unmerged paths and aborts.
   The next head then merges.
   A fetch or merge failure with no conflicted path records an error and skips the tests.
7. When every merge is clean, the step runs `--setup-cmd` first and then `--test-cmd`.
   A setup failure reads as failed tests.
   With no `--test-cmd`, tests are `skipped`.
8. The manifest stores `trialMergeGroups`, one entry per group.
   Each entry holds `pulls`, `paths`, and `trialMerge`.
   `trialMerge` holds `merges` and `tests`.
9. Each merge entry holds `pr`, `head`, and `conflicts`.
   An `error` string appears only on a failure.
   `tests` is `passed`, `failed`, or `skipped`.
10. The work tree is removed with `git worktree remove --force` and `git worktree prune` on every exit path.
    A removal failure logs one warning.
    The step pushes nothing and writes no remote ref.
11. A cancel during the trial drops the overlap and trial reports and exits 130.
    The next resume computes both again.
    A finalizer never replaces a stored `trialMergeGroups` field.

## Consequences

- A clean group reports `conflicts: []` for each head and the test outcome.
- A conflicted head is listed with its paths, and the step skips the test run.
- The owner sees the merge and test signal in the summary and in `batch status`.
- The step starts no branch, writes no remote ref, and removes its work tree on every path.
- A default batch makes no extra Git read, merge, or test process.
- A failed trial never fails the batch.

## Alternatives

1. **Trial-merge only on demand.** Rejected. The owner runs the step after the batch ends, so the signal arrives too late for the batch summary.
2. **Push the trial merge as a branch.** Rejected. The issue requires no remote write.
3. **Resolve conflicts automatically.** Rejected. A resolution hides the merge difficulty that the owner needs to see.
4. **Create a named branch for the trial.** Rejected. A detached work tree leaves no branch behind.
5. **Run the tests after a conflicted head.** Rejected. A partial merge cannot represent the group result.

## Links

- [Issue #2134: Trial-merge and test each batch overlap group before the owner merges](https://github.com/andromarces/agent-loops/issues/2134)
- [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md)
- [Implementation: trial merge](../src/batch/trial-merge.mjs)
- [Implementation: batch finalization](../src/batch/supervisor.mjs)
- [Tests: trial merge](../tests/batch/trial-merge.test.mjs)
- [ADR Index](README.md)
