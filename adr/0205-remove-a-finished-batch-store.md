# 0205. Remove a finished batch store

## Status

accepted

## Date

2026-12-08

## Context

`agent-loop batch start` keeps one store at `<runs root>/batches/<batch id>/` after every loop
is terminal and the batch work-tree root is removed. The store holds `batch.json`, the loop
checkpoints, the transcripts, the child logs, the decisions, the answers, the control files,
and the supervisor leases. No command removes it, so one store accumulates for each batch under
the runs root.

`agent-loop batch audit remove` removes a finished audit work tree and store (ADR 0118). A batch
has no equivalent command and no documented rule on when a hand delete is safe.

## Decision

### 1. One foreground command removes one batch store

`agent-loop batch remove --batch <id>` removes one store. It reads the manifest, prints progress
on stderr, and prints one JSON summary on stdout. There is no daemon and no process that outlives
the command.

The exit code is 0 when the store is removed, 1 when the store is kept and the summary names the
reason, and 2 for a missing or unknown batch id before any removal. A command that cannot take
the batch lock keeps the store, reports `another command owns the batch`, and exits 1. An invalid
batch id is refused with exit 2 before any filesystem access.

### 2. Only a finished batch is removable

The command removes the store only when all of these hold:

- The `batch.json` status is `completed`.
- Every loop is `succeeded`, `skipped`, `failed`, or `stopped`. A `needs-owner`, `interrupted`,
  `waiting`, `running`, or `queued` loop keeps the store.
- No decision under `decisions/` is pending. An answered decision does not keep it.
- No loop of this batch holds a live claim. A claim of another batch is neither a keep reason nor
  removed.
- No live supervisor lease under `supervisors/` and no live `batch.lock` holds the batch.
- The recorded batch work-tree root no longer exists.

A `running`, `interrupted`, or any other non-`completed` status keeps the store and the summary
names the status as the reason. The command names the first failing reason, as `batch audit
remove` does.

### 3. The command deletes only the store directory

The command deletes `<runs root>/batches/<batch id>/` and nothing else. It never deletes,
releases, or edits a claim file or any other path, of this batch or another batch. A live claim
of this batch is a keep reason, not something to clean up.

### 4. A kept store gets no write

A kept store is left untouched: no `batch.json` update and no marker file. The batch lock is
taken only after every keep check passes, so a kept run creates and removes no lock file in the
store.

### 5. The delete follows no link or junction

The store delete uses the shared remainder traversal of the batch cleanup. It inspects every
entry first, then deletes it. A symbolic link or a Windows junction is unlinked, never followed,
so a link that names a path outside the store leaves the target intact. A real file is deleted
only on this store path, which is the one difference from the work-tree remainder removal. A
root that is a link or not a real directory is kept and reported.

### 6. No option beyond the batch id

The command takes `--batch <id>` only. It has no `--all`, no `--force`, and no dry run.

### 7. The boundary is logged

The command logs the removal start, the kept reason at warn level, a removal failure at error
level, and the removal success at the batch progress boundary, as the other batch commands do.

## Acceptance

1. A `completed` batch store is removed when every loop is terminal, no decision is pending, no
   live claim or supervisor or lock holds it, and the work-tree root is gone.
2. A `running` batch keeps its store and the summary names the reason.
3. An `interrupted` batch keeps its store and the summary names the reason.
4. A `needs-owner` loop keeps the store and the summary names the reason.
5. A pending decision keeps the store and the summary names the reason.
6. A live claim of this batch keeps the store, and the claim file stays.
7. A claim of another batch survives a successful removal.
8. A link inside the store that names a path outside it leaves the target intact.
9. A kept store is unchanged, byte for byte, after the command.
10. A missing `--batch`, an invalid batch id, and an unknown batch id exit 2 and remove nothing.

## Consequences

- A finished batch costs no store after the owner runs one command.
- A kept store stays resumable, inspectable, and answerable, so `batch resume`, `batch answer`,
  and a pending decision path still find their evidence.
- A store whose custom work-tree root stays is kept, because the rule requires the root to be
  gone. The owner removes that root by hand before the store can be removed.
- The store delete shares one link-safe traversal with the batch cleanup, so the Windows junction
  case keeps one implementation and one set of tests.

## Alternatives

1. **Remove the store automatically at batch completion.** Rejected. The owner loses the
   transcripts and logs before reading the summary.
2. **Remove a `running` or `interrupted` batch store.** Rejected. The batch is resumable and its
   checkpoint is the resume state.
3. **Remove a store that holds a pending decision or a `needs-owner` loop.** Rejected. The
   decision and its evidence are owner work.
4. **Release a live claim of the batch as part of the removal.** Rejected. A live claim proves a
   loop still runs, and the command changes no claim.
5. **Delete the store with a recursive delete that follows links.** Rejected for the reason of
   ADR 0106 alternative 8 and ADR 0118 alternative 5: a junction into the shared package store
   could delete another checkout.
6. **Add `--all` or `--force`.** Rejected. The owner removes one named batch, and a keep reason is
   never overridden.

## Links

- [Issue #2180: Remove the store of a finished batch](https://github.com/andromarces/agent-loops/issues/2180)
- [PR #2190: Add batch remove for a finished batch store](https://github.com/andromarces/agent-loops/pull/2190)
- [Implementation: batch removal](../src/batch/remove.mjs)
- [Implementation: batch command](../src/batch/cli.mjs)
- [Implementation: link-safe delete](../src/batch/git.mjs)
- [Tests: batch command](../tests/batch/cli.test.mjs)
- [Tests: link-safe delete](../tests/batch/git.test.mjs)
- [ADR 0118: Remove a finished audit work tree and store](0118-remove-a-finished-audit-work-tree-and-store.md) (depended on)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md) (claim and status model)
- [ADR 0110: Release batch loop slots on owner decisions](0110-release-batch-slots-on-owner-decisions.md) (pending decisions)
- [ADR 0172: Remove the empty batch work-tree root when a batch ends](0172-remove-the-empty-batch-work-tree-root.md) (work-tree root state)
- [ADR Index](README.md)
