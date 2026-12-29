# 0299. Keep the edits of a refused worker turn

## Status

partially-superseded

Partially superseded by [ADR 0370](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md). It replaces decision 2's refusal of a dirty work tree without the flag. It also replaces the matching consequence and alternative 2. Only a proven interrupted loop is covered. Such a loop also gets a tag and the claim check on a path that resumed before.

Partially superseded by [ADR 0371](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md). It replaces the sentence "A clean fallback runs no claim gate" of decision 6, for a worker-refusal fallback only. It also replaces the statement of decision 2 that a path without the flag gets no claim gate, for the same fallback only. Every other part stays in force.

Partially superseded by [ADR 0380: Use the fallback worker model when OpenCode reports a long rate limit](0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md). Replaced: decision 1's refusal-only scope, decision 4's note scope, and decision 6's fallback claim scope, for a rate-limited worker turn. Every other part stays in force.

## Superseded by

[adr/0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md) partially supersedes this ADR. It resumes a loop without the flag when the transcript proves an interrupted worker turn. Every other decision stays in force.

[adr/0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md) partially supersedes this ADR. It replaces the sentence "A clean fallback runs no claim gate" of decision 6, for a worker-refusal fallback only. It also replaces the statement of decision 2 that a path without the flag gets no claim gate, for the same fallback only. Every other part stays in force.

[adr/0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md](0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md) partially supersedes this ADR. It reuses the kept-edits flag, the note, and the claim check for a rate-limited worker turn. Every other part stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0229: Resume a task replacement that stopped a worker turn with uncommitted edits](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md).
The replaced part is decision 2's rule that only a `taskReplacementStopped` loop may resume a
dirty or untracked work tree on a confirmed absent branch. The kept-edits exception also covers a
loop whose accounted worker model refusal kept the edits of the refused turn. ADR 0229's other
decisions stay in force, including the explicit untracked read, the kept-edits statement to the
worker, and the no-op rule. Every ADR 0228 clause that ADR 0229 kept also stays in force.

This ADR extends
[ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
decision 7 without replacing it: the fallback continuation now keeps the edits of the refused
turn instead of meeting a clean-tree owner decision.

## Date

2026-12-18

## Context

Issue #2450 observed a worker model refused after writing files. The batch had a configured
worker fallback, and each item had used one step. The fallback selection continued the loop, but
reconciliation of the kept work tree returned `needs-owner` with "the work tree holds
uncommitted changes". Answering `resume` reran the same reconciliation, so the decision
repeated. The operator checkpointed each work tree by hand, or stopped the item and continued it
with `headless --continue-from` and the fallback worker.

The loop still owns its work tree, branch, and transcript. The edits of the refused turn are the
only record of that work, and the batch can continue on a known fallback model without an owner
step. ADR 0229 already accepts a dirty work tree for a task replacement, but its exception names
only that stop.

## Decision

1. **Record the attempt identity, then one flag.** The selection checkpoint that starts an
   attempt records `workerRefusalTaskDigest`, a digest of the task text and task source that
   attempt runs, and clears `workerRefusalEditsKept`. When the batch selects the worker fallback
   after an accounted refusal, the loop checkpoint records `workerRefusalEditsKept: true` only
   when that recorded attempt digest exists and equals the digest of the loop's current task.
   Accounted keeps the existing guard of ADR 0274 decision 8: the steps are readable and the
   transcript segment count equals the attempt count. The flag write happens only when the
   stored value changes. Every other refusal path records nothing. A missing recorded digest
   (a legacy checkpoint or an interrupted write) and a task identity with no task text or source
   fail closed: no flag, and main's `needs-owner`. The refused attempt's digest is never computed
   from the current task. A recorded digest for another task means a replacement happened, so
   the flag is not set and a stale one is cleared. A task replacement after that refusal keeps
   ADR 0229's behavior and records no flag for the former task, even when the kept transcript
   still shows the refusal.
2. **Relax one clause, never the ownership proof.** Reconciliation accepts a dirty or untracked
   work tree for a loop with that flag on the confirmed absent branch, on the open pull request
   path, and for a pull request item. The explicit
   `git status --porcelain --untracked-files=all` read decides dirtiness, so a hidden untracked
   file still runs the proof. One read per reconciliation drives both that decision and the
   worker-refusal tag. A timed-out or failed read returns `needs-owner` with "the work
   tree status could not be read", never a resume without the note. A path that resumes on main
   without the flag keeps its exact result and gets no tag or claim gate. The head must still prove the
   recorded history. An issue loop requires a head that equals or descends from `workTree.base`,
   with an unreadable base or ancestry read as `needs-owner`. A pull request item requires a head
   that equals the pull request head, or, when that head did not move, one that descends from the
   recorded loop head; an unreadable ancestry read is `needs-owner`. A moved pull request head
   never uses the exception, even for the worker's own recorded push, and a dirty tree then keeps
   main's `needs-owner`. Every other clause stays: at least one attempt, no recorded
   pull request unless the branch read finds it, a fetch that did not time out, an
   `ls-remote` absence proof, the pull request head and remote head compares, and the
   closed-issue checks. Without the flag a dirty work tree keeps today's refusal and reason.
3. **Keep the loop's state.** The launch continues the same transcript on the same work tree and
   branch with the remaining step budget. The runtime creates no checkpoint commit and no push,
   and it opens no new session for this reason.
4. **State the kept edits.** The first worker turn of the fallback launch gets one short note that
   the work tree holds uncommitted edits from the refused worker turn and that the worker checks
   them before building on them. It uses the existing `--worker-note` mechanism and applies only
   to this case. The task-replacement note stays for its own case.
5. **One decision path, and no inheritance.** A later `resume` answer on an existing
   `needs-owner` decision for that loop reaches the same accepted path, because the flag lives in
   the checkpoint. The launch carries it through a restored former checkpoint. A new attempt's
   selection checkpoint clears it and records that attempt's task digest. A `batch set-task`
   replacement also clears it in the replacement checkpoint, so a new task never inherits the
   exception. The note has already been delivered when a checkpoint clears it.
6. **Ownership stays required.** The supervisor runs under the item ownership lock, not a
   batch-wide lock. Before the fallback launch uses the flag, one read-only claim read must show
   that the claim exists, parses, and names this batch. The batch id proves ownership even when a
   restart left the recorded writer pid dead, because this process holds the batch's supervisor
   lease; the launch path uses the same rule for a kept claim. A claim of another batch, an
   unparseable claim, or a missing claim records `needs-owner` and starts no child; it releases
   no claim and adds no retry or lock. The final admission point before spawn re-reads the claim,
   under the same item lock, after any pending stop is applied. A stop that released the claim, or
   another batch that acquired it, starts no child there. A thrown or failed read at that point is
   handled like a claim of another batch: the former checkpoint is restored, so attempts, steps,
   and the flag stay as before, the loop records `needs-owner`, and no child starts. A clean
   fallback runs no claim gate. An unaccounted
   refusal, an unreadable step count, a
   missing transcript, or a head that does not prove the recorded history keeps today's owner
   outcome. The main work tree stop of
   [ADR 0246](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md) and
   [ADR 0282](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md) keeps priority
   before any fallback.
7. **A no-op writes nothing.** Recording a flag that the checkpoint already holds writes no
   store file.

## Consequences

- A worker model refusal that left edits can continue its loop on the fallback model. That
  continuation keeps the work tree, branch, transcript, and remaining steps.
- A later resume answer on the same decision can continue instead of presenting it again.
- The fallback worker is told that the edits came from the refused turn, so it checks them first.
- A dirty work tree without the flag still stops as `needs-owner` with the uncommitted-changes
  reason, and an unproven ownership still never resumes.
- A pull request item with the flag resumes only when its pull request head did not move and its
  head equals that head or descends from the recorded loop head, and its note names the refused
  turn. A moved head keeps the `needs-owner` of the clean-tree check.
- A failed untracked status read with the flag is `needs-owner`, and a task replacement or a new
  attempt clears the flag before the next turn.
- No checkpoint commit is published, so unreviewed edits are never presented as committed work.
- The checkpoint gains the optional `workerRefusalEditsKept` and `workerRefusalTaskDigest`
  fields. Older checkpoints without them stay valid.

## Alternatives

1. **Create a checkpoint commit before the fallback.** Not taken. It publishes unreviewed work on the loop branch and changes the state the owner must review.
2. **Relax the clean-tree clause for every loop with an attempt.** Not taken. A stop by an owner, an interruption, or a crash can leave a work tree that is not this loop's own state, and only an accounted refusal names the turn that kept it.
3. **Discard or stash the edits.** Not taken. The batch never resets or deletes a work tree to make a state fit, and the edits are the only record of that work.
4. **Require the operator to run `headless --continue-from`.** Not taken. The batch already owns the continuation, the claim, and the decision, and a hand continuation loses the in-batch resume.

## Authors

Andro Marces

## Links

- [Issue #2450: Provide a recovery path for a model refusal that leaves worker edits](https://github.com/andromarces/agent-loops/issues/2450)
- [Pull request #2460: Keep the edits of a refused worker turn for the fallback](https://github.com/andromarces/agent-loops/pull/2460)
- [ADR 0228: Resume a batch loop whose task was replaced before its first push](0228-resume-a-batch-loop-whose-task-was-replaced-before-its-first-push.md)
- [ADR 0229: Resume a task replacement that stopped a worker turn with uncommitted edits](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0282: Order the main work tree owner stop before the worker fallback](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md)
- Code:
  - Reconciliation: `reconcileLoop` in `src/batch/reconcile.mjs`
  - Fallback continuation and flag: `continueLoop` in `src/batch/supervisor.mjs`
  - Launch carry-over and reset: `startChild` in `src/batch/launch.mjs`
  - Worker note: `WORKER_REFUSAL_UNCOMMITTED_RULE` in `src/batch/worker.mjs`
- Docs: `docs/reference/batch.md`, `docs/orchestrator/batch-runs.md`, and `docs/reference/usage.md`
- Tests: `tests/batch/reconcile.test.mjs`, `tests/batch/controls.test.mjs`, `tests/batch/supervisor.outcomes.test.mjs`, and `tests/batch/store.test.mjs`
- [ADR Index](README.md)
