# 0297. Reclaim a dead batch claim whose owner store is gone

## Status

accepted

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
and removed a temporary file without changing the stored claim.

The store-removal decisions of
[ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md) and
[ADR 0218: Accept a failed batch status in batch remove](0218-accept-a-failed-batch-status-in-batch-remove.md)
stay in force. This ADR changes the launch stale rule and the claim write path, not the keep
reasons or the no-claim-delete rule of `batch remove`.

## Decision

1. **A valid owner id and a proven absence.** The launch stale rule reads no owner store until the recorded batch id passes the existing `isBatchId` validator of `src/batch/remove.mjs`. An invalid id keeps the claim. For a valid id, the rule reclaims a dead, parsed claim of another batch only when an lstat of the owner batch directory `<runs root>/batches/<batch id>` fails with ENOENT. An existing directory, a regular file at that path, a link, and any other lstat error keep the claim.
2. **Existing checkpoint rule.** The rule still reclaims when the owner loop checkpoint is `failed`. Any other checkpoint, including `stopped` with a kept claim or a running loop, keeps the claim. ADR 0285's release command remains the path for a stopped loop.
3. **Refusals first.** Liveness keeps its precedence: `acquireClaim` calls the rule only for a dead, parsed claim. An unparseable claim stays. A parsed claim whose recorded `issue` differs from the acquired item, or whose recorded `repo` differs from the acquired repository when both are recorded, stays. The wrong-item check runs before the own-batch, id, and absence checks.
4. **Ordering.** `batch start` writes the manifest and the queued checkpoints with `createBatchStore` before it takes any claim, so a claim of a starting batch never precedes its owner directory. A resume that finds the store removed recreates nothing and exits with the unknown-batch error (ADR 0218 decision 5).
5. **Content compare.** The removal keeps `removeClaimText`. A claim rewritten between the stale read and the removal is not deleted.
6. **No new command and no extra write.** Recovery uses the existing `acquireClaim` path. When the claim file exists, `acquireClaim` evaluates it through the existing claim reader without calling `createExclusive`, so a retry writes no claim file and no temporary file. `createExclusive` runs only when no claim file exists, and its exclusive link still decides a race with a concurrent creator. A claim created between the read and the create is read and evaluated on the existing-claim path. Every other result stays the same for all callers: live, unparseable, foreign, `onStale`, the content-compare removal, and the second attempt.

## Acceptance

1. A dead claim whose owner batch directory was removed is reclaimed, and a new batch acquires the item.
2. A retry of the acquisition on the recovered state writes no claim file and no temporary file, and no checkpoint.
3. A live claim stays.
4. An unparseable claim stays.
5. A wrong-item claim stays.
6. An owner store with a checkpoint that is not `failed` keeps the claim, including a stopped checkpoint with no `batch.json`, an empty owner directory, and a regular file at the owner directory path.
7. A read error, a malformed manifest or checkpoint, or an invalid recorded batch id keeps the claim.
8. A claim rewritten between the read and the removal stays.

## Consequences

- A dead claim left by an earlier store removal no longer blocks an item forever.
- Only a missing owner directory frees a claim. A surviving directory, even without a manifest, keeps it, so a checkpoint is never lost to a partial store.
- A stopped loop's kept claim still needs the release command, because its store exists.
- A claim retry costs one read and no write, so it adds no store churn.
- The wrong-item and invalid-id checks keep a claim whose file and record disagree or whose record could name another path.

## Alternatives

1. **Add a recovery command.** Rejected. The stale rule already decides reclamation at the one place that acquires a claim.
2. **Treat any unreadable owner store as absent.** Rejected. A read error would release a claim whose owner may be live.
3. **Reclaim every dead claim.** Rejected. A stopped loop's kept claim and a wrong-item claim must stay.
4. **Delete the claim without a content compare.** Rejected. The claim can change after the read.
5. **Keep the create-first claim path.** Rejected. It writes a temporary file that changes no stored state.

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
