# 0297. Reclaim a dead batch claim whose owner store is gone

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0285: Release a kept claim of a stopped batch loop after the stop](0285-release-a-kept-claim-of-a-stopped-batch-loop.md).
The replaced part is decision 6: a claim whose store an earlier version removed stays out of
scope, and the launch `onStale` rule does not change. A later batch now reclaims a dead claim of
another batch when the owner manifest read proves the store absent. Every other decision,
consequence, and acceptance check of ADR 0285 stays in force, including the release-only command
for a stopped loop.

The store-removal decisions of
[ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md) and
[ADR 0218: Accept a failed batch status in batch remove](0218-accept-a-failed-batch-status-in-batch-remove.md)
stay in force. This ADR changes the launch stale rule, not the keep reasons or the no-claim-delete
rule of `batch remove`.

## Date

2026-12-18

## Context

An earlier version could remove a batch store while a stopped item still held its claim. The claim
file stays, because removal deletes no claim (ADR 0205 decision 5). A later batch finds the item
claimed, but the launch stale rule reclaims a dead claim of another batch only when that batch's
loop checkpoint is `failed`. A removed store has no checkpoint, so `readLoop` returns null, which
is not `failed`, and the claim blocks the item forever. The release command cannot read the
removed store either. Issue #2451 follows #2438 and PR #2440.

## Decision

1. **Proven absence.** The launch stale rule reclaims a dead, parsed claim of another batch when
   `readManifest` of the owner batch returns null. `readStoreText` returns null only for ENOENT.
   A read error, a malformed manifest, or any other error is not proof, and the claim stays.
2. **Existing checkpoint rule.** When the owner manifest exists, the rule is unchanged. A
   `failed` owner checkpoint is reclaimed. Any other checkpoint, including `stopped` with a kept
   claim or a running loop, keeps the claim. ADR 0285's release command remains the path for a
   stopped loop.
3. **Refusals first.** Liveness keeps its precedence: `acquireClaim` calls the rule only for a
   dead, parsed claim. An unparseable claim stays. A parsed claim whose recorded `issue` differs
   from the acquired item, or whose recorded `repo` differs from the acquired repository when both
   are recorded, stays. The wrong-item check runs before the own-batch and absence checks.
4. **Ordering.** `batch start` writes the manifest and the queued checkpoints with
   `createBatchStore` before it takes any claim, so a claim of a starting batch never precedes its
   manifest. A resume that finds the store removed recreates nothing and exits with the
   unknown-batch error (ADR 0218 decision 5).
5. **Content compare.** The removal keeps `removeClaimText`. A claim rewritten between the stale
   read and the removal is not deleted.
6. **No new command and no write.** Recovery uses the existing `acquireClaim` path. The stale
   rule reads only, and a retry on the recovered state writes nothing.

## Acceptance

1. A dead claim whose owner store was removed is reclaimed, and a new batch acquires the item.
2. A retry of the acquisition on the recovered state writes no claim and no checkpoint.
3. A live claim stays.
4. An unparseable claim stays.
5. A wrong-item claim stays.
6. An owner store with a checkpoint that is not `failed` keeps the claim.
7. A read error or a malformed manifest or checkpoint keeps the claim.
8. A claim rewritten between the read and the removal stays.

## Consequences

- A dead claim left by an earlier store removal no longer blocks an item forever.
- A missing owner manifest now frees a claim, so a claim written before its owner manifest could be reclaimed. `batch start` writes the manifest first, so no such window exists.
- A stopped loop's kept claim still needs the release command, because its store exists.
- The wrong-item check keeps a claim whose file and record disagree.

## Alternatives

1. **Add a recovery command.** Rejected. The stale rule already decides reclamation at the one place that acquires a claim.
2. **Treat any unreadable owner store as absent.** Rejected. A read error would release a claim whose owner may be live.
3. **Reclaim every dead claim.** Rejected. A stopped loop's kept claim and a wrong-item claim must stay.
4. **Delete the claim without a content compare.** Rejected. The claim can change after the read.

## Links

- [Issue #2451: Recover a dead batch claim after its owner store was removed](https://github.com/andromarces/agent-loops/issues/2451)
- [Issue #2438: Release the kept claim of a stopped batch item after the stop](https://github.com/andromarces/agent-loops/issues/2438)
- [Pull request #2440: Release a stopped batch loop's kept claim after the stop](https://github.com/andromarces/agent-loops/pull/2440)
- [ADR 0285: Release a kept claim of a stopped batch loop after the stop](0285-release-a-kept-claim-of-a-stopped-batch-loop.md)
- [ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md)
- [ADR 0218: Accept a failed batch status in batch remove](0218-accept-a-failed-batch-status-in-batch-remove.md)
- Implementation: `src/batch/launch.mjs`, `src/batch/store.mjs`
- Reference: `docs/reference/batch.md`
- Tests: `tests/batch/controls.test.mjs`, `tests/batch/store.test.mjs`
- [ADR Index](README.md)
