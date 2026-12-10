# 0228. Resume a batch loop whose task was replaced before its first push

## Status

partially-superseded

Partially superseded by [ADR 0229: Resume a task replacement that stopped a worker turn with uncommitted edits](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md): decision 1's clean-work-tree clause, the consequence that a dirty or untracked work tree always stops the loop, and decision 1's fall-through promise that every refusal keeps the earlier reason and owner-decision ID. ADR 0229 lets a loop that a task replacement stopped during a running attempt keep the uncommitted edits of that turn, and names the failed condition in the reason. The other clauses stay in force.

## Supersedes

This ADR supersedes no part of another ADR. It adds a second accepted absent remote branch beside
the setup retry of
[ADR 0200: Resume a setup-failed batch loop that has no attempt](0200-resume-a-setup-failed-loop-with-no-attempt.md)
and keeps every decision of that ADR in force.

## Date

2026-12-10

## Context

Issue #2252 observed a batch loop stopped by `batch set-task` during attempt 1, before its worker
pushed the loop branch. The loop record held one attempt, no pull request, a clean work tree on the
base commit, and a branch absent from `origin`. `reconcileLoop` accepted an absent remote branch
only for a setup retry (`isSetupRetry`), so every resume read the absent branch as a failed remote
read and stopped as `needs-owner` with "the remote branch could not be read". Only `abandon`
ended the loop.

A loop stopped before its first push is not an uncertain remote write. The branch never left the
machine, and the loop still owns its recorded work tree and branch. The record needs the base
commit that the work tree was created from, so a later reconciliation can tell a head that holds
only this loop's local commits from a head that was reset to other work.

## Decision

1. **One new absent-branch case.** A loop resumes with no pull request only when every clause
   below holds.
   - The loop has at least one attempt and no recorded declared or undeclared pull request.
   - The pull request lookup that reconciliation already runs succeeded and found no pull request
     for the loop branch. A found pull request, in any state, or a failed or unreadable lookup
     fails the clause.
   - The fetch did not time out. The check reads no Git stderr and no localized Git text; it
     decides from exit codes, timeouts, and stdout only. A nonzero fetch exit, including one for a
     missing ref, is accepted when the next clause holds.
   - The `ls-remote` completed without a timeout and confirms absence by its exit code and output
     alone: exit 2 with empty stdout. Any other exit code, a timeout, or a non-empty stdout fails
     the clause.
   - The work tree is clean, read with explicit untracked reporting (`git status --porcelain
     --untracked-files=all`), so a Git configuration such as `status.showUntrackedFiles=no`
     cannot hide an untracked file. Superseded in part by
     [ADR 0229](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md):
     a loop that a task replacement stopped during a running attempt may resume with the
     uncommitted edits of the stopped turn. The explicit untracked read still must succeed, and
     every other loop stays clean.
   - The work tree head equals the base commit recorded at work-tree creation or descends from it.
     A checkpoint without the recorded base commit fails the clause.

   **Fall-through.** When any clause fails, reconciliation returns exactly the result it returned
   before this case existed for the same input: the same status, reason, and owner-decision ID. The
   new case only adds a resume where every clause holds; it never adds or changes a `needs-owner`
   reason or decision. Superseded in part by
   [ADR 0229](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md):
   when the remote read confirms absence, the reason names the condition that failed, so the
   owner-decision ID follows the new reason. The refusal still keeps the `needs-owner` status.

2. **Record the base commit.** Creating a loop's linked work tree records the commit checked out
   from `origin/<base>` as `base` in the work-tree record.
3. **One confirmation command.** The new case issues the same `ls-remote` command as the
   setup-retry path and applies the stricter clauses of decision 1 to the new case only.
4. **The setup retry is unchanged.** `isSetupRetry` keeps its condition and its result for every
   input, including a timed-out fetch, an accepted absent branch, and its no-op resume writes
   (ADR 0200 decision 3). Every other reconciliation result keeps its current behavior.
5. **A replacement uses the existing launch path.** A `batch set-task` replacement that requeues
   the loop reaches this case through the existing reconciliation before its next child. No second
   launch or reconciliation path is added.
6. **A no-op resume writes nothing.** A resume that only re-reads this state writes no checkpoint
   and no manifest, as ADR 0200 decision 3 and ADR 0204 require.

## Consequences

- A task replaced before the first push resumes on the next `batch resume` or replacement
  relaunch with no owner decision.
- A loop with an attempt and no pull request no longer stops only because its branch was never
  pushed, when the remote read confirms the absence and the local history is its own base history.
- A timed-out or unconfirmed remote read still stops the loop. A dirty or untracked work tree,
  another head, or an unreadable base commit does too. Superseded in part by
  [ADR 0229](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md):
  a loop that a task replacement stopped during a running attempt may resume with the uncommitted
  edits of the stopped turn. A nonzero fetch exit, including one for a missing ref, is accepted
  only when the `ls-remote` confirms the branch absent.
- A loop record from before the work-tree record held the base commit keeps the `needs-owner`
  result, because its ancestry cannot be read.

## Alternatives

1. **Accept every absent branch after an attempt.** Not taken. A branch absent from the remote can
   accompany a work tree reset to commits that this loop never made, and the loop would then
   continue and push them.
2. **Derive the base commit from the current `origin/<base>` tip.** Not taken. The base branch can
   advance after the work tree was created, so the current tip is not the commit the loop started
   from.
3. **Retry the loop as a setup failure.** Not taken. It reached an attempt, so `isSetupRetry` is
   false by design, and the loop still needs its normal reconciliation.

## Authors

Andro Marces

## Links

- [Issue #2252: Resume a batch loop whose task was replaced before its first push](https://github.com/andromarces/agent-loops/issues/2252)
- [Pull request #2254: Resume a batch loop whose task was replaced before its first push](https://github.com/andromarces/agent-loops/pull/2254)
- [ADR 0200: Resume a setup-failed batch loop that has no attempt](0200-resume-a-setup-failed-loop-with-no-attempt.md)
- [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md)
- Code:
  - Reconciliation: `reconcileLoop` in `src/batch/reconcile.mjs`
  - Recorded base commit: `createLoopWorkTree` in `src/batch/git.mjs`
- Docs: `docs/reference/batch.md` and `docs/orchestrator/batch-runs.md`
- Tests: `tests/batch/reconcile.test.mjs` and `tests/batch/controls.test.mjs`
- [ADR Index](README.md)
