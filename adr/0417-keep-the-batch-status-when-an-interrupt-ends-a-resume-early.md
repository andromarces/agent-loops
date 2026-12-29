# 0417. Keep the batch status when an interrupt ends a resume early

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md), [ADR 0176](0176-report-batch-pull-requests-that-change-the-same-files.md), and [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md). Every other part of each stays in force.

In ADR 0106 decision 9, the replaced part is the batch `interrupted` mark, only for a resume that does not own the batch.

In ADR 0176, decision 8's record of `interrupted` when no terminal status is stored is replaced. The matching consequence, that a stop during the overlap read ends the batch as interrupted, is replaced too. Both are replaced only for a resume that does not own the batch. That consequence still holds that a later resume reports a missing overlap, so no completed batch lacks its report.

In ADR 0218, the replaced part is the exit code 2 in decision 5, acceptance check 6, and the matching consequence. It is replaced only for an interrupted resume, which exits 130.

## Date

2026-12-29

## Context

A `batch resume` can run beside a supervisor that owns the same batch. An interrupt could end that resume before it took the batch. The finalization then stored `interrupted` over the `running` or `completed` status of the other supervisor. A held batch control lock also ended that command with exit 1. [Issue #2782](https://github.com/andromarces/agent-loops/issues/2782) records both.

## Decision

1. **Ownership.** A resume owns the batch when it holds its supervisor lease and no interrupt came before its `running` write. A resume that only finishes a batch never owns it.
2. **Ownership in a pass with only setup retries.** The pass writes no `running` status before a retry starts. The resume owns the batch from the `running` write of a retry, or from a stored `running` mark of that retry. Another launch in the same pass also gives it the batch.
3. **No status write.** An interrupt of a resume that does not own the batch stores no batch status.
4. **The rename bound.** An interrupt counts as before a status write when it is recorded before the rename call of that write starts. Otherwise it counts as after it, because a started rename cannot be recalled.
5. **Decide at the rename.** The `running`, `waiting`, and final status writes of a resume read the interrupt synchronously, directly before each rename call. Each rename retry reads it again. A refused write removes its temporary file and leaves the stored file unchanged.
6. **A started `running` rename.** The resume then owns the batch, so a later interrupt stores `interrupted`.
7. **Cancel result.** A resume that does not own the batch returns the interrupted summary with exit 130.
8. **After a landed write.** A status that this command wrote while it did not own the batch stays. Each later error returns exit 130, and the summary reports the stored status.
9. **The interrupt wins over an error.** An error after the interrupt, a held control lock included, is logged as a warning. A removed store is one such error, so that resume exits 130, not 2.
10. **Release.** The interrupted resume tries to release every lock and lease that it took. A failed release neither skips another release nor replaces exit 130.
11. **A file that stays.** The owner process exits, so a later command reclaims a stale lock. The next supervisor of the batch removes each lease of a dead owner when it creates its own.
12. **An owner is unchanged.** A supervisor that owns the batch stores `interrupted` as before.

## Consequences

- An interrupted resume that does not own the batch leaves the status for the next command.
- A `waiting` status that was written before the interrupt stays.
- A refused setup-retry write starts no child, and a later resume can run that retry.
- The idle probe can still take and release a loop lock, and it can remove a stale one.
- A failed lease removal of an interrupted resume is logged as a warning. The lease stays and reads as not live. An uninterrupted resume keeps its error.
- A lease that is not readable is never removed.
- An interrupt during a finalization can come after claim releases, residual cleanup, or a trial merge. Those results stay.

## Alternatives

- **Treat the lease as ownership.** Rejected, because an interrupt before the `running` write would still replace a stored `completed` status.
- **Check only at the entry of each finalization.** Rejected, because an interrupt can arrive between the check and the write.
- **Check in the store updater.** Rejected, because the temporary-file write leaves a window before the rename.
- **Keep the lock error on an interrupted resume.** Rejected, because an interrupted command exits 130.
- **Store `interrupted` only over a non-terminal status.** Rejected, because a stored `running` status can belong to another supervisor.
- **Retry a failed removal.** Rejected, because the next command can reclaim the file.

## Links

- Issue: [#2782](https://github.com/andromarces/agent-loops/issues/2782)
- Pull request: [#2788](https://github.com/andromarces/agent-loops/pull/2788)
- Code: [`src/batch/supervisor.mjs`](../src/batch/supervisor.mjs)
- Code: [`src/batch/store.mjs`](../src/batch/store.mjs)
- Code: [`src/batch/controls.mjs`](../src/batch/controls.mjs)
- [ADR 0401: Refuse a batch whose GitHub account cannot push](0401-refuse-a-batch-whose-github-account-cannot-push.md)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
