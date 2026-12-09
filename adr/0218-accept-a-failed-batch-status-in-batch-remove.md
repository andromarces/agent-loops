# 0218. Accept a failed batch status in batch remove

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md).
The replaced parts are decision 2's item that the `batch.json` status is `completed`, its sentence
that every non-`completed` status keeps the store, acceptance check 1's `completed`-only wording,
and the consequence that a finished batch costs no store read as `completed` only.
Every other decision, acceptance check, consequence, and alternative of ADR 0205 stays in force,
including every other keep reason and the requirement that every loop is terminal, no decision is
pending, no claim of this batch is live, no lock or supervisor lease is live, and the work-tree
root is gone.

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
`the batch is failed`, so the owner had to delete the store by hand ([issue
#2222](https://github.com/andromarces/agent-loops/issues/2222)).

## Decision

1. The removal status check accepts a `batch.json` status of `completed` or `failed`. The check
   is the status rule in `removalBlocker` in `src/batch/remove.mjs`; no other removal condition
   changes.
2. The remaining removal conditions stay as ADR 0205 states them. Every loop must be `succeeded`,
   `skipped`, `failed`, or `stopped`; no loop record may name an unanswered decision; no claim
   record of this batch may remain; no live supervisor lease, control lock, or batch lock may hold
   the batch; and the recorded batch work-tree root must be gone.
3. Every other status keeps the store. `running`, `interrupted`, `paused`, and any status that
   is neither `completed` nor `failed` still keep the store with the reason `the batch is
   <status>`. A `failed` batch that fails any condition of item 2 keeps the store with that
   condition's reason, as on main.
4. The reference page, the `batch` help text, and the comments and JSDoc of
   `src/batch/remove.mjs` state that the accepted batch statuses are `completed` and `failed`.
5. A resume re-checks the store after it registers its supervisor lease. The lease is created under
   the batch control gate with no parent creation, and that gate holds a fresh manifest read. A
   removal that deleted the store before the gate cannot be undone by the lease: the gate fails
   with a missing parent, and the resume stops with the usage error that names the missing batch.
   After the lease, the resume reads `batch.json` again before any checkout, claim, or checkpoint
   write; a missing manifest stops it the same way. Removal sees the live lease and keeps the
   store, so one command wins the race and the other writes nothing.
6. A claim record of this batch still keeps the store. A live claim keeps it for the existing
   reason `item <key> holds a live claim`. A stale claim of this batch, whose owner is dead, keeps
   it with the reason `the stale claim of item <key> names this batch`, because claim acquisition
   reclaims a dead claim only from the failed checkpoint of the batch that owns it. Deleting that
   checkpoint first would leave a claim that the next batch cannot prove stale, so the next batch
   would skip the item. The removal never releases, edits, or deletes a claim, and it writes
   nothing when no stale claim of this batch exists, so ADR 0205 decision 5 and its no-write rule
   stay in force.

## Acceptance checks

1. A store with status `failed`, one `failed` loop, and one `succeeded` loop is removed when
   every loop is terminal and no other condition keeps it.
2. A store with status `failed` and one non-terminal loop is kept with the loop reason and gets no
   write.
3. A `running`, `interrupted`, `paused`, or any other status still keeps the store with the
   status as the reason.
4. Every existing removal test passes unchanged.
5. `docs/reference/batch.md` and the `batch` help text state the accepted batch statuses.
6. A resume that finds its store removed before the lease stops with a usage error, creates no
   store directory, writes no checkpoint, and takes no claim.
7. A failed batch store with a stale claim owned by that batch is kept with the stale-claim reason,
   and a removal with no stale claim writes no claim.

## Consequences

- An owner removes a failed batch store with the same one command that removes a completed store.
- A failed batch with a non-terminal loop, a pending decision, a live claim, a live lock or
  supervisor lease, or a remaining work-tree root still keeps its store. The owner resumes or
  inspects that batch first.
- No new flag, deletion path, or lock changes. The status rule stays one check in one function.
- A batch that fails after some loops succeeded no longer needs a hand delete, so its transcripts
  and logs do not accumulate beside the stores of completed batches.
- A removal cannot leave a stale claim that blocks the item. The store stays until the next batch
  reclaims that claim through the failed checkpoint, or an owner releases it.
- A resume that races a removal has one winner. The resume stops before a checkout, claim, or
  checkpoint write when the removal already deleted the store.

## Alternatives

1. **Keep the store of every failed batch.** Rejected by the issue scope. A failed batch whose loops
   are all terminal holds no resumable work, and the other conditions already prove that no live
   writer or claim remains.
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
