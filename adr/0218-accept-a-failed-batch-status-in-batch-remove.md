# 0218. Accept a failed batch status in batch remove

## Status

partially-superseded

Partially superseded by [ADR 0285: Release a kept claim of a stopped batch loop after the stop](0285-release-a-kept-claim-of-a-stopped-batch-loop.md). The superseded parts are decision 6's rule that a dead claim of this batch keeps the store only when its loop checkpoint is `failed` and that a dead claim whose checkpoint is not `failed` is not a keep reason, acceptance check 7's dead-claim wording, and the consequence that a completed batch with a dead claim whose checkpoint is not `failed` is removed again when the other removal conditions hold. A dead claim of this batch for a `stopped` loop keeps the store with the reason that names `agent-loop batch stop --batch <id> --item <item> --release-claim`, so that consequence does not apply to it. Every other part stays in force.

Partially superseded by [ADR 0401](0401-refuse-a-batch-whose-github-account-cannot-push.md). The replaced parts are its `batch resume` steps,
only for a resume that the push permission check ends. Every other part stays in force.

Partially superseded by [ADR 0417](0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md). The replaced part is the exit code 2 in decision 5, acceptance check 6, and the matching consequence.
It is replaced only for an interrupted resume that does not own the batch, which exits 130. Every other part stays in force.

## Superseded by

[adr/0285-release-a-kept-claim-of-a-stopped-batch-loop.md](0285-release-a-kept-claim-of-a-stopped-batch-loop.md)
partially supersedes this ADR. A dead claim of this batch for a stopped loop keeps the store until
the release command runs, so the consequence that a completed batch with a dead claim whose
checkpoint is not `failed` is removed again does not apply to that loop; the failed rule and the
rule for other statuses stay in force.

[adr/0401-refuse-a-batch-whose-github-account-cannot-push.md](0401-refuse-a-batch-whose-github-account-cannot-push.md)
partially supersedes this ADR. [Status](#status) names the replaced parts.

[adr/0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md](0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md)
partially supersedes this ADR. [Status](#status) names the replaced parts.

## Supersedes

This ADR partially supersedes [ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md).
It supersedes two parts of ADR 0205:

- The completed-only status rule: decision 2's item that the `batch.json` status is `completed`, its
  sentence that every non-`completed` status keeps the store, acceptance check 1's
  `completed`-only wording, and the consequence that a finished batch costs no store read as
  `completed` only.
- The live-claim-only claim condition: decision 2's claim item that only a live claim of this
  batch keeps the store. A dead claim of this batch also keeps the store when its loop checkpoint
  is `failed`, the checkpoint that authorizes a reclaim.

Every other decision, acceptance check, consequence, and alternative of ADR 0205 stays in force,
including every other keep reason and the requirement that every loop is terminal, no decision is
pending, no live claim of this batch exists, no lock or supervisor lease is live, and the
work-tree root is gone.

## Date

2026-12-09

## Context

`agent-loop batch remove` accepted only a `completed` manifest status. It kept every store whose
status was anything else. ADR 0205 stated that rule, `docs/reference/batch.md` and the `batch`
help text stated it, and `src/batch/remove.mjs` enforced it.

`src/batch/supervisor.mjs` records the batch status `failed` when at least one loop is `failed`
and no loop is `running`, `waiting`, or `needs-owner`. A `failed` loop is already one of the
terminal statuses that the removal rule accepts. The status check therefore made the `failed` loop
state unreachable in practice: a batch with one failed loop kept its store with the reason
`the batch is failed`.

On 2026-12-09 batch `20261208-230004-2e85d882` had four succeeded loops and one loop that failed on
a provider safety refusal of its reviewer. The batch work-tree root was gone, no claim of the batch
was left, and no lock or supervisor lease held it. `batch remove` exited 1 with
`the batch is failed`, so the owner had to delete the store by hand
([issue #2222](https://github.com/andromarces/agent-loops/issues/2222)).

## Decision

1. The removal status check accepts a `batch.json` status of `completed` or `failed`. The check
   is the status rule in `removalBlocker` in `src/batch/remove.mjs`; no other removal condition
   changes.
2. The remaining removal conditions stay as ADR 0205 states them. Every loop must be `succeeded`,
   `skipped`, `failed`, or `stopped`; no loop record may name an unanswered decision; no
   reclaimable stale claim of this batch may remain; no live supervisor lease, control lock, or
   batch lock may hold the batch; and the recorded batch work-tree root must be gone.
3. Every other status keeps the store. `running`, `interrupted`, `paused`, and any status that
   is neither `completed` nor `failed` still keep the store with the reason `the batch is
   <status>`. A `failed` batch that fails any condition of item 2 keeps the store with that
   condition's reason, as on main.
4. The reference page, the `batch` help text, and the comments and JSDoc of
   `src/batch/remove.mjs` state that the accepted batch statuses are `completed` and `failed`.
5. A resume that finds the batch store removed recreates no batch store, checkpoint, claim, or
   lease, and exits with the unknown-batch usage error (`No batch <id>.`, exit 2). Every store
   write on that path takes a lock with no parent creation: the batch control gate for the lease,
   the batch lock for the ended finalization and the idle/waiting update, and the loop lock for the
   residual reap. Each maps a missing-store ENOENT to that error, and every other error keeps its
   handling. A resume with actionable work, and an idle resume whose loop lock another process
   holds, take the supervisor lease. The already-ended finalization takes no lease. A removal that
   runs after the lease sees it and keeps the store.
6. A claim record of this batch keeps the store only where the next batch can reclaim it. A live
   claim keeps it for the existing reason `item <key> holds a live claim`. A dead claim of this
   batch keeps it with the reason `the stale claim of item <key> names this batch` only when that
   item's loop checkpoint is `failed`, the checkpoint that authorizes a reclaim. A dead claim
   whose checkpoint is not `failed`, such as one left after a successful cleanup, is not a keep
   reason, so a completed batch that main removed is removed again when the other removal
   conditions hold, and that claim stays in place. Live claims are checked before dead ones, so a
   live claim reports main's reason even after an earlier dead claim. The removal never releases,
   edits, or deletes a claim, and it writes nothing when no reclaimable stale claim exists, so
   ADR 0205 decision 5 and its no-write rule stay in force. Superseded in part by
   [ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): a dead claim of this batch
   whose loop checkpoint is `stopped` also keeps the store, with a reason that names
   `agent-loop batch stop --batch <id> --item <item> --release-claim`.

## Acceptance checks

1. A store with status `failed`, one `failed` loop, and one `succeeded` loop is removed when
   every loop is terminal and no other condition keeps it.
2. A store with status `failed` and one non-terminal loop is kept with the loop reason and gets no
   write.
3. A `running`, `interrupted`, `paused`, or any other status still keeps the store with the
   status as the reason.
4. Every existing removal test passes unchanged.
5. `docs/reference/batch.md` and the `batch` help text state the accepted batch statuses.
6. A resume that finds the batch store removed recreates no batch store, checkpoint, claim, or
   lease, and exits with the unknown-batch usage error (exit 2). The same error covers an ENOENT
   from the gate's lock write in that window. The known limit below still applies to the default
   work-tree root.
7. A dead claim of this batch for a failed loop keeps the store; a dead claim for a succeeded loop
   is not a keep reason, so a completed batch that main removed is removed again when the other
   removal conditions hold and the claim stays in place; a live claim reports main's reason after
   an earlier dead claim; and a removal with no such claim writes no claim. Extended by
   [ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): a dead claim of this batch for
   a `stopped` loop keeps the store with a reason that names the release command.

## Consequences

- An owner removes an eligible failed batch store with the same one command that removes a
  completed store.
- A failed batch with a non-terminal loop, a pending decision, a live claim, a live lock or
  supervisor lease, or a remaining work-tree root still keeps its store. The owner resumes or
  inspects that batch first.
- No new flag, deletion path, or lock changes. The status rule stays one check in one function.
- An eligible batch that fails after some loops succeeded no longer needs a hand delete, so its
  transcripts and logs do not accumulate beside the stores of completed batches.
- A dead claim whose loop checkpoint is `failed` cannot block the item. The store stays until the
  next batch reclaims that claim through the checkpoint, or an owner releases it. A dead claim of a
  `stopped` loop keeps the store until the release command runs ([ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md)).
- A completed batch with a dead claim whose checkpoint is not `failed` is removed again when the
  other removal conditions hold, as on main, and the claim stays in place. Superseded in part by
  [ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): a dead claim of this batch for
  a `stopped` loop keeps the store until the release command runs, so the store is not removed
  again for that loop.
- A resume that races a removal recreates no batch store, checkpoint, claim, or lease and exits
  with the unknown-batch usage error when the removal wins before a guarded store write or the
  lease. A removal that runs after the lease sees it and keeps the store.
- Known limit: two concurrent lease-less finalizations of one batch can both run the trial merge.
  The later one recreates the default work-tree root at `src/batch/trial-merge.mjs` after the
  earlier finalization or a removal deleted it. Main behaves the same for `completed` batches, and
  this change does not alter it.

## Alternatives

1. **Keep the store of every failed batch.** Rejected by the issue scope. A failed batch can still
   hold resumable setup-failed work: a failed `--setup-cmd` before the first attempt leaves a
   terminal `failed` checkpoint, and `batch resume` retries setup in the kept work tree.
   `batch remove` keeps that store while the retained work tree, and so the work-tree root, still
   exists; removing it is the owner's choice once the other conditions hold.
2. **Accept `failed` only when every loop failed.** Rejected. The supervisor records `failed`
   when any loop failed, so the store would still be unremovable for the reported batch with four
   succeeded loops.
3. **Accept every terminal batch status, such as `paused`.** Rejected. `paused` names resumable
   or shared state, and ADR 0205 keeps every other status unchanged.
4. **Remove the store automatically when the batch ends.** Rejected. The owner loses the
   transcripts and logs before reading the summary.
5. **Add a `--force` flag.** Rejected. The status never overrides a real keep condition.
6. **Release each stale claim of this batch from the removal.** Rejected. It makes the removal
   write outside the store, and ADR 0205 decision 5 promises that removal never deletes, releases,
   or edits a claim. Keeping the store until the next batch reclaims the claim adds no write and no
   new lock.

## Links

- [Issue #2222: batch remove keeps the store of every batch that has a failed loop](https://github.com/andromarces/agent-loops/issues/2222)
- [PR #2224: Accept a failed batch status in batch remove](https://github.com/andromarces/agent-loops/pull/2224)
- [ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md) (partially superseded)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md) (status model)
- [ADR 0172: Remove the empty batch work-tree root when a batch ends](0172-remove-the-empty-batch-work-tree-root.md) (work-tree root state)
- Implementation: `src/batch/remove.mjs`, `src/batch/supervisor.mjs`, `src/batch/controls.mjs`, `src/batch/cli.mjs`, `src/help.mjs`
- Reference: `docs/reference/batch.md`
- [Tests: batch command](../tests/batch/cli.test.mjs)
- [ADR Index](README.md)
