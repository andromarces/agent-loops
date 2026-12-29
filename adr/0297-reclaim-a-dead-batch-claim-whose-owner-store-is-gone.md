# 0297. Reclaim a dead batch claim whose owner store is gone

## Status

partially-superseded

Partially superseded by [ADR 0417](0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md). The replaced part is the unknown-batch error in decision 5.
It is replaced only for an interrupted resume that does not own the batch, which exits 130. Every other part stays in force.

## Superseded by

[adr/0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md](0417-keep-the-batch-status-when-an-interrupt-ends-a-resume-early.md)
partially supersedes this ADR. [Status](#status) names the replaced part.

## Supersedes

This ADR partially supersedes
[ADR 0285: Release a kept claim of a stopped batch loop after the stop](0285-release-a-kept-claim-of-a-stopped-batch-loop.md).
The replaced part is decision 6: a claim whose store an earlier version removed stays out of
scope, and the launch `onStale` rule does not change. Every other decision, consequence, and
acceptance check of ADR 0285 stays in force, including the release-only command for a stopped
loop.

This ADR partially supersedes
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced part is decision 7's foreign-claim rule that a different batch start may remove the
claim only when that loop is `failed`. Every other decision, consequence, and acceptance check
of ADR 0106 stays in force, including the liveness and lock rules of ADR 0020.

## Date

2026-12-18

## Context

An earlier version could remove a batch store while a stopped item still held its claim. The claim
file stays, because removal deletes no claim (ADR 0205 decision 5). A later batch finds the item
claimed, but the launch stale rule reclaimed a dead claim of another batch only when that batch's
loop checkpoint was `failed`. A removed store has no checkpoint, so `readLoop` returned null,
which is not `failed`, and the claim blocked the item forever. The release command cannot read the
removed store either. Issue #2451 follows #2438 and PR #2440.

A null manifest read is not proof that the owner store is gone. `batch.json` can be missing while
a checkpoint survives, and on Windows the owner directory path can be a regular file. A claim
record also holds a batch id, so an invalid id must never direct a store read outside the batches
directory. Finally, a retry against an existing claim used the exclusive-create path, which wrote
and removed a temporary file without changing the stored claim. A pre-read of an existing claim
could also report the old owner after that owner released the claim.

The store-removal decisions of
[ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md) and
[ADR 0218: Accept a failed batch status in batch remove](0218-accept-a-failed-batch-status-in-batch-remove.md)
stay in force. This ADR changes the launch stale rule and the claim write path, not the keep
reasons or the no-claim-delete rule of `batch remove`.

## Decision

1. **A valid owner id gates every owner store read.** The launch stale rule reads no owner store until the recorded batch id passes the existing `isBatchId` validator of `src/batch/remove.mjs`. An invalid id keeps the claim.
2. **Own-batch and failed-checkpoint paths as on main.** A claim of this batch stays reclaimable as before. A claim of another batch stays reclaimable when its owner loop checkpoint is `failed`. These paths read no manifest, so a valid `failed` checkpoint with a malformed `batch.json` stays reclaimable. Any other checkpoint, including `stopped` with a kept claim or a running loop, keeps the claim. ADR 0285's release command remains the path for a stopped loop.
3. **Missing-store branch.** When the checkpoint is not `failed`, the rule reclaims only when an lstat of the owner batch directory `<runs root>/batches/<batch id>` fails with ENOENT. An existing directory, with or without `batch.json` or a checkpoint, a regular file at that path, a link, and any other lstat error keep the claim. A malformed manifest or checkpoint is not proof of absence: it keeps the claim only because the directory exists.
4. **Refusals first.** Liveness keeps its precedence: `acquireClaim` calls the rule only for a dead, parsed claim. An unparseable claim stays. A parsed claim whose recorded `issue` differs from the acquired item, or whose recorded `repo` differs from the acquired repository when both are recorded, stays. The wrong-item check runs before the own-batch, id, and absence checks.
5. **Ordering.** `batch start` writes the manifest and the queued checkpoints with `createBatchStore` before it takes any claim, so a claim of a starting batch never precedes its owner directory. A resume that finds the store removed recreates nothing and exits with the unknown-batch error (ADR 0218 decision 5).
6. **Content compare.** The removal keeps `removeClaimText`. A claim rewritten between the stale read and the removal is not deleted.
7. **Claim write path.** `acquireClaim` runs one uncounted fast path before main's two-attempt loop. It only reads and decides: it reads the claim through the existing reader, and a read error or an absent file falls through with no other action. For an existing claim it applies the same rules as main's post-EEXIST evaluation: live, unparseable, foreign, and `onStale`. It returns a held, not-acquired result early only when the claim is not reaped and a confirm read returns the exact same text. A reap, a differing or absent confirm read, an `onStale` throw, and every other error fall through to main's unchanged loop with both attempts. The loop performs the reap with `removeClaimText` exactly as on main, so a removal error propagates. Every path after the fast path is main's loop. Two differences from main: a stable held retry reads the claim twice and writes nothing, and a write-denied claims directory reports held for a readable existing held claim because no write is attempted. Every other result equals main's.

## Acceptance

1. A dead claim whose owner batch directory was removed is reclaimed, and a new batch acquires the item.
2. A retry of the acquisition on the recovered state writes no claim file and no temporary file, and no checkpoint.
3. A live claim stays.
4. An unparseable claim stays.
5. A wrong-item claim stays.
6. An owner store with a checkpoint that is not `failed` keeps the claim, including a stopped checkpoint with no `batch.json`, an empty owner directory, and a regular file at the owner directory path.
7. An invalid recorded batch id keeps the claim. On the missing-store branch, an existing directory with a malformed manifest or checkpoint keeps the claim. A valid `failed` checkpoint with a malformed `batch.json` stays reclaimable as on main.
8. A claim rewritten between the read and the removal stays.
9. A release between the pre-read snapshot and the held result lets the acquisition win, and a stable held claim writes no temporary file.

## Consequences

- A dead claim left by an earlier store removal does not block an item forever.
- Only a missing owner directory frees a claim on the missing-store branch. A surviving directory, even without a manifest, keeps it, so a checkpoint is not lost to a partial store.
- A stopped loop's kept claim still needs the release command, because its store exists.
- A stable held retry reads the claim twice and writes nothing, so it adds no store churn.
- With an existing claim that stays held, no write is attempted. A claims directory that denies writes reports held, and its write error surfaces only on a create or removal.
- The wrong-item and invalid-id checks keep a claim whose file and record disagree or whose record could name another path.

## Alternatives

1. **Add a recovery command.** Rejected. The stale rule already decides reclamation at the one place that acquires a claim.
2. **Treat any unreadable owner store as absent.** Rejected. A read error would release a claim whose owner may be live.
3. **Reclaim every dead claim.** Rejected. A stopped loop's kept claim and a wrong-item claim must stay.
4. **Delete the claim without a content compare.** Rejected. The claim can change after the read.
5. **Keep the create-first claim path.** Rejected. It writes a temporary file that changes no stored state.
6. **Return the pre-read snapshot as held without a fresh read.** Rejected. An owner that released the claim would still be named as its holder.

## Links

- [Issue #2451: Recover a dead batch claim after its owner store was removed](https://github.com/andromarces/agent-loops/issues/2451)
- [Pull request #2457: Reclaim a dead batch claim whose owner store is gone](https://github.com/andromarces/agent-loops/pull/2457)
- [Issue #2438: Release the kept claim of a stopped batch item after the stop](https://github.com/andromarces/agent-loops/issues/2438)
- [Pull request #2440: Release a stopped batch loop's kept claim after the stop](https://github.com/andromarces/agent-loops/pull/2440)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0285: Release a kept claim of a stopped batch loop after the stop](0285-release-a-kept-claim-of-a-stopped-batch-loop.md)
- [ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md)
- [ADR 0218: Accept a failed batch status in batch remove](0218-accept-a-failed-batch-status-in-batch-remove.md)
- Implementation: `src/batch/launch.mjs`, `src/batch/store.mjs`
- Reference: `docs/reference/batch.md`
- Tests: `tests/batch/controls.test.mjs`, `tests/batch/store.test.mjs`
- [ADR Index](README.md)
