# 0229. Resume a task replacement that stopped a worker turn with uncommitted edits

## Status

partially-superseded

Partially superseded by [ADR 0299: Keep the edits of a refused worker turn](0299-keep-the-edits-of-a-refused-worker-turn.md): decision 2's rule that only a `taskReplacementStopped` loop may resume a dirty or untracked work tree on a confirmed absent branch. ADR 0299 also covers a loop whose accounted worker model refusal kept the edits of the refused turn. The explicit untracked read, decision 5's kept-edits statement, decision 6's no-op rule, and every other decision stay in force.

Partially superseded by [ADR 0370](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md). It replaces the clean-tree rule of decision 2 and its matching consequence. It also replaces alternative 3 for a crash. Only a proven interrupted loop is covered. Every other part stays in force.

## Superseded by

[adr/0299-keep-the-edits-of-a-refused-worker-turn.md](0299-keep-the-edits-of-a-refused-worker-turn.md) partially supersedes this ADR. It extends the kept-edits exception to a loop whose accounted worker model refusal left edits in its owned work tree. Every other decision stays in force.

[adr/0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md) partially supersedes this ADR. The replaced parts are decision 2's clean-tree rule, the matching consequence, and alternative 3 for a proven interrupted loop. Every other decision stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0228: Resume a batch loop whose task was replaced before its first push](0228-resume-a-batch-loop-whose-task-was-replaced-before-its-first-push.md).
It replaces only that ADR's clean-work-tree clause, the consequence that a dirty work tree
always stops the loop, and its fall-through promise that every refusal keeps the earlier reason.
Every other clause of ADR 0228 stays in force, including the fetch and `ls-remote` absence
proof, the pull request read, the untracked reporting, and the head ancestry check against the
base commit recorded at work-tree creation.

## Date

2026-12-10

## Context

Issue #2261 observed `batch set-task` replace a running loop's task during attempt 1 while the
worker turn held about 20 edited files that it had not committed or pushed. The supervisor stopped
only that loop, requeued it with the new task, and reconciled it before the next launch. ADR 0228
accepts a confirmed-absent branch only with a clean work tree, so reconciliation stopped the loop
as `needs-owner` with "the remote branch could not be read". The remote read had succeeded and
the branch was absent, so the reason named the wrong condition. `batch answer --option resume`
and `batch resume` created the same decision again, and only `abandon` ended the loop.

The loop still owns its work tree and branch, and the remote branch was never pushed. The edits
of the stopped turn are the only record of that work, so a resume that discards or refuses them
loses it.

## Decision

1. **Keep the edits of a task-replacement stop.** A loop that `batch set-task` stops during a
   running or launching attempt records `taskReplacementStopped` in its checkpoint and returns to
   the queue with the new task, its remaining step budget, and every uncommitted edit in its kept
   work tree.
2. **Relax one clause for that loop only.** The confirmed-absent-branch case of ADR 0228 resumes a
   `taskReplacementStopped` loop with a dirty or untracked work tree. The explicit
   `git status --porcelain --untracked-files=all` read must still succeed. A loop without that
   record keeps the clean-work-tree clause, so a stop by any other cause still refuses a dirty
   work tree.
3. **Keep every other ADR 0228 clause.** The loop needs at least one attempt, no recorded pull
   request, a pull request read that finds none, a fetch that did not time out, an `ls-remote`
   confirmation of absence by exit code and empty output, and a head that equals or descends from
   the base commit recorded at work-tree creation. A found pull request in any state keeps its
   existing result.
4. **Name the failed condition.** When the remote read confirms absence and the resume still
   cannot proceed, the `needs-owner` reason names that condition. A dirty work tree of a loop
   without `taskReplacementStopped` is "the work tree holds uncommitted changes". A head that
   does not descend from the recorded base commit is "the work tree head does not descend from
   the base commit recorded at work-tree creation". A missing or unreadable base commit, a failed
   ancestry read, and an ancestry read that times out are "the ancestry of the work tree head
   could not be read"; the descent reason stays only for an ancestry read that succeeded and found
   no descent. A pull request that the branch read finds names its number. "The remote branch
   could not be read" stays only for a remote read that failed.
5. **State the kept edits in the first worker turn.** The next launch of a `taskReplacementStopped`
   loop whose work tree is not clean passes one statement to the first worker turn of the attempt:
   the work tree holds uncommitted edits from a turn under the replaced task, and the worker checks
   them against the new task before it builds on them. The statement reaches the worker whatever
   the remote branch state, including a branch that the worker already pushed, and whether that
   turn starts a new session or resumes a retained session; it does not change the init-task
   delivery rule. The batch passes the statement through the `--worker-note` input, which any
   `--continue-from` continuation accepts, whether the batch or a person runs it. The flag is
   refused without `--continue-from`, in `review-only`, and for an empty or whitespace-only
   value. A `review-only` launch never carries the flag, because it runs no worker turn. The launch
   clears `taskReplacementStopped`, so a later stop without another task replacement needs a clean
   work tree again.
6. **A no-op resume writes nothing.** A resume that only re-reads this state writes no checkpoint
   and no manifest, as ADR 0200 decision 3 and ADR 0204 require.

## Consequences

- A `batch set-task` replacement during a worker turn can leave uncommitted edits. The next relaunch
  or `batch resume` can then resume with the new task and no repeating owner decision.
- The resumed attempt receives the uncommitted edits and is told to check them against the new
  task before it builds on them, including on a branch that the worker already pushed.
- A loop that no task replacement stopped keeps the clean-work-tree clause. A dirty work tree of
  such a loop stops as `needs-owner` with a reason that names the uncommitted changes.
- A failed remote read still stops the loop with "the remote branch could not be read".
- A replaced loop whose head does not descend from the recorded base commit still stops the loop,
  and its reason names the base commit.
- A pull request found for an absent branch still stops the loop, and its reason names that pull
  request number instead of a failed remote read.
- A replaced loop whose work tree is clean adds no worker statement.

## Alternatives

1. **Make `batch set-task` wait for the worker turn to end.** Not taken. The command already
   stops the child alone and requeues the loop, and a wait would hold the control command open for
   an unbounded turn.
2. **Discard or stash the uncommitted edits on replacement.** Not taken. The batch never resets or
   deletes a work tree to make a state fit, and the edits are the only record of that work.
3. **Relax the clean clause for every loop with an attempt and no pull request.** Not taken. A
   stop by an owner, an interruption, or a crash can leave a work tree that is not this loop's own
   state, and only a task replacement names the turn that kept it.

## Authors

Andro Marces

## Links

- [Issue #2261: Resume a batch loop whose task was replaced during a worker turn that left uncommitted edits](https://github.com/andromarces/agent-loops/issues/2261)
- [Pull request #2264: Resume a task replacement that stopped a dirty worker turn](https://github.com/andromarces/agent-loops/pull/2264)
- [ADR 0228: Resume a batch loop whose task was replaced before its first push](0228-resume-a-batch-loop-whose-task-was-replaced-before-its-first-push.md)
- [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md)
- Code:
  - Reconciliation: `reconcileLoop` in `src/batch/reconcile.mjs`
  - Task replacement: `applyTaskControl` in `src/batch/controls.mjs`
  - Resumed worker statement: `TASK_REPLACEMENT_UNCOMMITTED_RULE` in `src/batch/worker.mjs`, delivered by `src/child-turn.mjs` and `src/runtime.mjs`
- Docs: `docs/reference/batch.md` and `docs/orchestrator/batch-runs.md`
- Tests: `tests/batch/reconcile.test.mjs`, `tests/batch/controls.test.mjs`, and `tests/runtime.test.mjs`
- [ADR Index](README.md)
