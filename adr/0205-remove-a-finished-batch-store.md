# 0205. Remove a finished batch store

## Status

partially-superseded

Partially superseded by [ADR 0218: Accept a failed batch status in batch remove](0218-accept-a-failed-batch-status-in-batch-remove.md). The superseded parts are:

- Decision 2's item that the `batch.json` status is `completed`. The accepted statuses are now `completed` and `failed`.
- Decision 2's sentence that a `running`, `interrupted`, or any other non-`completed` status keeps the store. Only a status that is neither `completed` nor `failed` keeps the store for its status.
- Acceptance check 1's `completed`-only wording. A `failed` batch store is removed on the same conditions.
- The consequence that a finished batch costs no store, read as `completed` only. A `failed` batch whose loops are terminal and whose other removal conditions hold also costs no store.
- Decision 2's claim item that only a live claim of this batch keeps the store. A dead claim of this batch also keeps the store when that item's loop checkpoint is `failed`, because that checkpoint authorizes the next batch to reclaim the claim.

Every other decision, acceptance check, consequence, and alternative stays in force.

Partially superseded by [ADR 0285: Release a kept claim of a stopped batch loop after the stop](0285-release-a-kept-claim-of-a-stopped-batch-loop.md). The superseded parts are decision 2's claim condition, acceptance check 6, and the consequence about a dead claim whose checkpoint is not `failed`, as amended by ADR 0218. A dead claim of this batch whose loop checkpoint is `stopped` also keeps the store, and the reason names the full command `agent-loop batch stop --batch <id> --item <item> --release-claim`. Every other decision, acceptance check, consequence, and alternative stays in force, including decision 5's rule that removal deletes no claim.

## Superseded by

[adr/0218-accept-a-failed-batch-status-in-batch-remove.md](0218-accept-a-failed-batch-status-in-batch-remove.md)
partially supersedes this ADR. The replaced parts are decision 2's `completed`-only status rule, its
sentence that every non-`completed` status keeps the store, acceptance check 1's `completed`-only
wording, the consequence that a finished batch costs no store read as `completed` only, and
decision 2's claim item that only a live claim of this batch keeps the store. A dead claim of this
batch now also keeps the store when its loop checkpoint is `failed`. Every other decision,
acceptance check, consequence, and alternative stays in force.

[adr/0285-release-a-kept-claim-of-a-stopped-batch-loop.md](0285-release-a-kept-claim-of-a-stopped-batch-loop.md)
partially supersedes this ADR. A dead claim of this batch for a stopped loop keeps the store until
the stop release command runs, and removal still deletes no claim.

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

`agent-loop batch remove --batch <id>` removes one store. It checks containment, reads the
manifest, prints progress on stderr, and prints one JSON summary on stdout. There is no daemon
and no process that outlives the command.

The exit code is 0 when the store is removed, 1 when the store or its tombstone is kept and the
summary names the reason, and 2 for a missing or unknown batch id or a runs root inside a Git
work tree, before any removal. Every keep and removal failure prints the JSON summary. One catch
routes every thrown error of the removal, stranded recovery included, through that summary with the
reason and exit 1, after the locked sections release their owned locks. An invalid batch id is
refused with exit 2 before any filesystem access.

### 2. Only a finished batch is removable

The command removes the store only when all of these hold:

- The `batch.json` status is `completed`. Superseded in part by [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md): the status may be `completed` or `failed`.
- Every loop is `succeeded`, `skipped`, `failed`, or `stopped`. A `needs-owner`, `interrupted`,
  `waiting`, `running`, or `queued` loop keeps the store.
- No loop record names a decision that has no answer. The loop record is the same source that
  `batch status` and `batch answer` read, so a decision file left behind by a stop that cleared
  the loop is history and does not keep the store.
- No loop of this batch holds a live claim. A claim of another batch is neither a keep reason nor
  removed. Superseded in part by [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md):
  a dead claim of this batch also keeps the store when its loop checkpoint is `failed`.
  Superseded in part by [ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): a dead
  claim of this batch also keeps the store when its loop checkpoint is `stopped`, and the reason
  names `agent-loop batch stop --batch <id> --item <item> --release-claim`.
- No live supervisor lease, control lock, or batch lock holds the batch.
- The recorded batch work-tree root no longer exists.

A `running`, `interrupted`, or any other non-`completed` status keeps the store and the summary
names the status as the reason. Superseded in part by [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md): only a status that is neither `completed` nor `failed` keeps the store for its status; a `failed` batch keeps the store only when another keep condition holds. The command names the first failing reason, as `batch audit
remove` does.

### 3. Containment is checked before any store access

Before the manifest read, a lock, or any other read or write inside the store, the command checks:

- `batches` is a real directory, not a symbolic link or a Windows junction.
- The store root is a real directory, not a link or junction.
- The real path of the store sits directly inside the real path of `batches`.

Real paths are compared, so a Windows 8.3 name (`RUNNER~1`) and a macOS `/var` path that resolves
to `/private/var` compare as the same directory. A failing check keeps the store, names the
reason, writes nothing, and exits 1. A linked store or `batches` directory leaves the link target
untouched.

The command also applies the same runs-root Git work-tree guard that `batch start`, `batch
resume`, and `batch audit remove` use, through the existing helper. A runs root inside any Git
work tree is refused with exit 2. The remove entry point accepts an injected guard for an
in-process test; production defaults to the real helper.

Under the batch lock, immediately before the rename, the command repeats the containment check,
confirms that no tombstone appeared, and compares the store `dev` and `ino` identity with the
first check. After the rename it confirms that the tombstone is a real directory with that same
identity. A mismatch keeps everything, releases the locks, prints the JSON summary with the
reason, and exits 1. A `known-limit` covers a replacement between the last check and the rename
or delete syscall.

### 4. The store is renamed to a tombstone before it is deleted

The command renames the store atomically to `<runs root>/batches/.remove-<batch id>` inside the
same `batches` directory, then deletes the tombstone with the link-safe traversal. A tombstone
name cannot equal a valid batch id, and `listBatches` skips every dot-prefixed entry, so no
enumerator of `batches/` reports a tombstone as a batch.

A rename that fails keeps the original store intact, prints the summary with the reason, and exits
1; the owner runs the same command again later. A delete that fails after the rename leaves the
tombstone, prints the summary with the failure, and exits 1; a later `batch remove --batch <id>`
finishes that deletion and exits 0, even when the store is already gone. The tombstone is the
only retry state, and a partial delete cannot name a store that still exists.

The remove command's own locks never create the store path, because both pass
`createParent: false`. A stranded store path beside a tombstone, or stale lock files there, can
still come from another batch command or an older build. A `batch resume` of a completed batch that
read the store before the rename then takes the batch lock through `updateManifest`, whose default
`createParent` recreates the store path. A removal from a build that predates the opt-in
recreated it the same way. When the store path holds nothing, or only `batch.lock` or `controls.lock` with no
live owner, the next remove removes that directory non-recursively, releases the stale locks
through the guarded lock path, and finishes the tombstone. Any other entry beside a tombstone keeps both and
names the reason.

### 5. Only the store is deleted

The command deletes `<runs root>/batches/<batch id>/` and its tombstone, and nothing else. It
never deletes, releases, or edits a claim file or any other path, of this batch or another batch.
A live claim of this batch is a keep reason, not something to clean up.

### 6. A kept store gets no write on a live-lock refusal

Before taking a lock, the command probes the control lock and the batch lock read-only. When
either is held by a live owner, it keeps the store with the reason and writes nothing; the other
owner's lock stays. A `known-limit` applies: a lock that appears between the read-only probe and
the acquisition makes the acquisition fail into a keep, and the command deletes no other owner's
lock. The command releases only the locks it took, through the owner-checked release in
`src/lib/state-lock.mjs`. The lock helper takes an opt-in `createParent: false`: a missing parent
fails the acquisition with ENOENT and creates nothing, while the default still creates the parent.
The `role remove-state` command also passes it, for its state lock and its stale-claim lock, so a
lock never recreates a removed state directory. The remove command passes it for both locks and
maps the missing parent to the missing-store case, or to the tombstone retry when a tombstone of
the id exists, after releasing any lock it already holds.

### 7. The lock spans the final checks and the rename

The command takes `controls.lock` first, because a supervisor registers its lease under that
gate, then `batch.lock`, which guards each manifest and checkpoint update after the store exists,
through `updateManifest` and `updateLoop`. New-store creation writes the initial manifest and the
queued checkpoints in `createBatchStore` without `batch.lock`, before the batch takes its lease.
It re-runs every keep check under both locks, then renames the store to the tombstone. Every
acquired lock is released on every path through `try/finally`, in reverse order, and only when
its owner token still matches. A throw during the second acquisition releases the first lock. The
lock files move with the store into the tombstone, so the release retargets to the tombstone path
and never looks for them at the original path. A failed tombstone delete leaves no live lock of
this command. A tombstone retry takes the same two locks inside the tombstone.

### 8. The delete follows no link or junction

The tombstone delete uses the shared remainder traversal of the batch cleanup. It inspects every
entry first, then deletes it. A symbolic link or a Windows junction is unlinked, never followed,
so a link that names a path outside the store leaves the target intact. A real file is deleted
only on this store path, which is the one difference from the work-tree remainder removal. A root
that is a link or not a real directory is kept and reported.

### 9. No option beyond the batch id

The command takes `--batch <id>` only. It has no `--all`, no `--force`, and no dry run.

### 10. The boundary is logged

The command logs the removal start, the tombstone move, the kept reason at warn level, a removal
failure at error level, and the removal success at the batch progress boundary, as the other
batch commands do.

## Acceptance

1. A `completed` batch store is removed when every loop is terminal, no decision is pending, no
   live claim or supervisor or lock holds it, and the work-tree root is gone. Superseded in part by
   [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md): the status may be `failed`,
   and a dead claim of this batch keeps the store when that item's loop checkpoint is `failed`
   (the reclaimable stale-claim keep reason), so a `failed` batch with that claim is not removed
   on these conditions.
2. A `running` batch keeps its store and the summary names the reason.
3. An `interrupted` batch keeps its store and the summary names the reason.
4. A `needs-owner` loop keeps the store and the summary names the reason.
5. A pending decision keeps the store and the summary names the reason. A historical decision
   file whose loop no longer names it does not keep the store.
6. A live claim of this batch keeps the store, and the claim file stays. Extended by
   [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md): a dead claim of this batch also
   keeps the store when its loop checkpoint is `failed`. Extended by [ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md): a dead claim of this batch for a `stopped` loop also keeps the store, and the reason names the release command.
7. A claim of another batch survives a successful removal.
8. A link inside the store that names a path outside it leaves the target intact.
9. A linked store root and a linked `batches` directory are refused with no write and no delete at
   the link target.
10. A kept store is unchanged, entries and contents, after the command, including a refusal
    because another owner holds a live lock.
11. A forced rename failure keeps the store and names the reason in the summary.
12. A forced tombstone delete failure leaves no live lock, and a later `remove` finishes it and
    exits 0 with the store gone.
13. A missing `--batch`, an invalid batch id, and an unknown batch id exit 2 and remove nothing.
14. A throw during the batch-lock acquisition leaves no `controls.lock` of this command.
15. A store whose identity changes between the first containment check and the final check is
    refused, and both directories stay.
16. A stranded empty store beside a tombstone is completed by a retry. A store with real content
    beside a tombstone keeps both.
17. All remove fixtures share one real runs-root guard result, and one end-to-end case runs the
    real guard.
18. An opt-in `tryStateLock` with a missing parent creates nothing and fails with ENOENT; the
    default still creates the parent.
19. A store removed between the pre-check and the lock call is not recreated, and the command
    reports the missing store in the JSON summary.
20. A forced throw in stranded recovery returns the JSON summary and exits 1.

## Consequences

- A finished batch costs no store after the owner runs one command. Superseded in part by
  [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md): the status may also be
  `failed`, and a reclaimable stale claim of this batch keeps the store; every other removal
  condition still applies. A dead claim of this batch for a stopped loop also keeps the store until
  `agent-loop batch stop --batch <id> --item <item> --release-claim` runs ([ADR 0285](0285-release-a-kept-claim-of-a-stopped-batch-loop.md)).
- A kept store stays resumable, inspectable, and answerable, so `batch resume`, `batch answer`,
  and a pending decision path still find their evidence.
- A removal that fails after the rename leaves one tombstone that the same command finishes. The
  store path is free, and no enumerator reports the tombstone as a batch.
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
5. **Delete the store in place.** Rejected. A failed recursive delete leaves a half store that the
   next command cannot tell from a live one; the tombstone rename makes the retry explicit.
6. **Scan `decisions/` for files without answers.** Rejected. A stop clears the loop decision and
   leaves its historical decision file, so a file scan keeps a finished store forever.
7. **Take only `batch.lock`.** Rejected. A supervisor registers its lease under `controls.lock`,
   so both locks are needed in the fixed order.
8. **Release a lock with an unconditional remove.** Rejected. A lock that another owner took in
   the meantime must survive; the release compares the owner token.
9. **Delete the store with a recursive delete that follows links.** Rejected for the reason of
   ADR 0106 alternative 8 and ADR 0118 alternative 5: a junction into the shared package store
   could delete another checkout.
10. **Add `--all` or `--force`.** Rejected. The owner removes one named batch, and a keep reason is
    never overridden.

## Links

- [Issue #2180: Remove the store of a finished batch](https://github.com/andromarces/agent-loops/issues/2180)
- [PR #2190: Add batch remove for a finished batch store](https://github.com/andromarces/agent-loops/pull/2190)
- [PR #2213: Narrow batch.lock scope wording in Decision 7](https://github.com/andromarces/agent-loops/pull/2213)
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
