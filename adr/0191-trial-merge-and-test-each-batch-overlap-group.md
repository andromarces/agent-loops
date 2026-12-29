# 0191. Trial-merge and test each batch overlap group

## Status

partially-superseded

The superseded part is decision 2's rule that each overlap group is trial-merged
([ADR 0248](0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md)).
Every other decision stays in force.

Partially superseded by [ADR 0401](0401-refuse-a-batch-whose-github-account-cannot-push.md).
The replaced part is decision 11's sentence "The next resume computes both again."
It is replaced only for a resume that the push permission check ends. Every other part stays in force.

Partially superseded by [ADR 0422](0422-report-the-trial-merge-command-that-did-not-pass.md).
The replaced parts are decision 7's clause that a slot refusal reads as failed tests, and decision 9's list of `tests` values.
Every other part stays in force.

## Supersedes

This ADR partially supersedes [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md).
The replaced part is decision 10's clause that the batch never merges, combines, or tests the pull requests.
The replaced part is also alternative 8, which rejects that step.
Every other decision, consequence, and alternative stays in force.

## Superseded by

[adr/0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md](0248-include-the-open-pull-requests-of-failed-loops-in-the-overlap-report.md)
partially supersedes this ADR. The replaced part is decision 2's rule that each overlap group is
trial-merged. A group with fewer than two succeeded loop pull requests runs no trial. Every other
decision, consequence, and alternative stays in force.

[adr/0401-refuse-a-batch-whose-github-account-cannot-push.md](0401-refuse-a-batch-whose-github-account-cannot-push.md)
partially supersedes this ADR. The replaced part is decision 11's sentence "The next resume computes both again."
It is replaced only for a resume that the push permission check ends. Every other part stays in force.

[adr/0422-report-the-trial-merge-command-that-did-not-pass.md](0422-report-the-trial-merge-command-that-did-not-pass.md)
partially supersedes this ADR. The replaced parts are decision 7's clause that a slot refusal reads as failed tests, and decision 9's list of `tests` values.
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
   Each head comes from `git fetch --no-tags --refmap= origin refs/pull/<n>/head` and `FETCH_HEAD`.
5. A merge uses `git merge --no-ff --no-edit` with a fixed identity.
   The identity is passed with `-c user.name` and `-c user.email` on that command only.
   Hooks stay enabled and no config is written.
6. A conflicted merge records its unmerged paths and aborts.
   The next head then merges.
   A fetch or merge failure with no conflicted path records an error and skips the tests.
7. When every merge is clean, the step runs `--setup-cmd` first and then `--test-cmd`.
   Both run through the test-slot runner, so a slot refusal reads as failed tests.
   With no `--test-cmd`, the step runs no setup and tests are `skipped`.
8. The manifest stores `trialMergeGroups`, one entry per group.
   Each entry holds `pulls`, `paths`, and `trialMerge`.
   `trialMerge` holds `merges` and `tests`.
9. Each merge entry holds `pr`, `head`, and `conflicts`.
   An `error` string appears only on a failure.
   `tests` is `passed`, `failed`, or `skipped`.
   A cleanup failure adds `cleanupError` to the group.
10. The finally path tries to remove the allocated directory and any registration on every exit path, and records `cleanupError` on the group when it cannot confirm the removal.
    A killed or force-stopped process can skip or interrupt the cleanup, so it can leave the trial work tree folder, its Git registration, or both. When `git worktree list --porcelain` shows the trial work tree as locked, run `git worktree unlock <path>` first. Then remove any leftover folder and run `git worktree prune`. After unlock and prune, delete a metadata folder under `<common git dir>/worktrees/` (`git rev-parse --git-common-dir`) only when `git worktree list` omits it, it has no `gitdir` file, its name is the trial work tree folder name with an optional numeric suffix, and no other batch run or `git worktree add` is running in that repository. Otherwise leave it in place.
    It covers a failed or partial add and a cancel before or between groups.
    A read-only leftover gets owner write permission on its directories only.
    A link is never followed, and the fallback changes no file mode.
    On Windows, `git worktree remove` can clear the read-only attribute of a hard-linked outside file.
    Verified live on Windows 11 Pro Insider Preview 26H2 (build 10.0.26320.10270), Node v27.0.0-alpha.0.5.0, Git 2.56.1.windows.1, Claude Code 2.1.358 (real provider; saved histories record `claude-haiku-5-5` for both workers and `claude-sonnet-5-6` for the orchestrator and reviewer turns), `commit 70e3fb74` (2026-12-25): three `agent-loop batch start --trial-merge` invocations ran on a fresh clone of the private live-tests repository, and only the third reached the trial merge. Attempt 1 exited `2` after the ADR reservation fetch of `origin` failed with exit `128`. Attempt 2 (`batchId: 20261225-092627-378da1e1`) exited `1` after both setup commands (`task-a709` and `task-b709`) failed with exit `1`. Attempt 3 (`batchId: 20261225-092658-aeccc350`, exit `0`, status `completed`) ran two overlapping tasks editing `shared.txt`, opening PRs 25 and 24 (closed after the run). Its `--setup-cmd` hard-linked a run-created read-only outside file (`ReadOnly, Archive`, `0o444`, `nlink: 2`, `sameIno: true`) into `<trial>/node_modules/pkg/linked.txt` only in the `trial-merge-*` work tree. The overlap group `[25, 24]` merged both heads cleanly, reported `tests: "passed"` with no `cleanupError`, left the work-tree root empty and unlisted in `git worktree list --porcelain`, kept the outside file content intact, and cleared the outside file's read-only attribute to `Archive` (`IsReadOnly: false`). An unlinked read-only control file stayed `ReadOnly, Archive` (`IsReadOnly: true`). Earlier `trialMergeGroupsOf` and direct `git worktree remove --force` probes on a disposable repository produced the same attribute clearing (`0o444` to `0o666`), while Node `fs.rm` alone kept its hard-linked read-only file `ReadOnly, Archive` (`0o444`).
    Each group gets its own directory, and the step writes no remote ref.
11. A cancel during the trial drops the overlap and trial reports and exits 130.
    A canceled group result carries `canceled: true`.
    The next resume computes both again.
    A finalizer never replaces a stored `trialMergeGroups` field.

## Consequences

- A clean group reports `conflicts: []` for each head and the test outcome.
- A conflicted head is listed with its paths, and the step skips the test run.
- The owner sees the merge and test signal in the summary and in `batch status`.
- The step starts no branch, writes no remote ref, and tries to remove its work tree on every exit path.
  A removal it cannot confirm is recorded as `cleanupError` on the group.
- A default batch makes no extra Git read, merge, or test process.
- A failed trial never fails the batch.
- Known limit: a trial work tree left by a killed process is not reaped, because a concurrent finalizer can hold it. Manual cleanup: unlock a listed locked entry, remove any leftover folder, run `git worktree prune`, then delete a metadata folder under `<common git dir>/worktrees/` (`git rev-parse --git-common-dir`) only when `git worktree list` omits it, it has no `gitdir` file, its name is the trial work tree folder name with an optional numeric suffix, and no other batch run or `git worktree add` is running in that repository. Otherwise leave it in place.

## Alternatives

1. **Trial-merge only on demand.** Rejected. The owner runs the step after the batch ends, so the signal arrives too late for the batch summary.
2. **Push the trial merge as a branch.** Rejected. The issue requires no remote write.
3. **Resolve conflicts automatically.** Rejected. A resolution hides the merge difficulty that the owner needs to see.
4. **Create a named branch for the trial.** Rejected. A detached work tree leaves no branch behind.
5. **Run the tests after a conflicted head.** Rejected. A partial merge cannot represent the group result.

## Links

- [Issue #2134: Trial-merge and test each batch overlap group before the owner merges](https://github.com/andromarces/agent-loops/issues/2134)
- [PR #2145: Trial-merge each overlap group when opted in](https://github.com/andromarces/agent-loops/pull/2145)
- [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md)
- [Implementation: trial merge](../src/batch/trial-merge.mjs)
- [Implementation: batch finalization](../src/batch/supervisor.mjs)
- [Tests: trial merge](../tests/batch/trial-merge.test.mjs)
- [ADR Index](README.md)
