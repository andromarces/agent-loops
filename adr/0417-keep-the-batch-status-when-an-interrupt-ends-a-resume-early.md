# 0417. Keep the batch status when an interrupt ends a resume early

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md) and [ADR 0176](0176-report-batch-pull-requests-that-change-the-same-files.md). Both are replaced only for a resume that does not own the batch. In ADR 0106 decision 9, the replaced part is the batch `interrupted` mark. In ADR 0176 decision 8, it is the record of `interrupted` when no terminal status is stored. Every other part stays in force.

## Date

2026-12-29

## Context

A `batch resume` can run beside a supervisor that owns the same batch. An interrupt could end that resume before it took the batch. The finalization then stored `interrupted` over the `running` or `completed` status of the other supervisor. A held batch control lock also ended that command with exit 1. [Issue #2782](https://github.com/andromarces/agent-loops/issues/2782) records both.

## Decision

1. **Ownership.** A resume owns the batch when it holds its supervisor lease and no interrupt came before its `running` write. A pass that writes no `running` status takes the same decision at that point. A resume that only finishes a batch never owns it.
2. **No status write.** An interrupt of a resume that does not own the batch stores no batch status.
3. **Decide under the store lock.** The `running`, `waiting`, and final status writes read the interrupt under the store lock.
4. **Cancel result.** That resume returns the interrupted summary with exit 130.
5. **The interrupt wins over an error.** An error after the interrupt, a held control lock included, is logged as a warning.
6. **A late interrupt.** A resume that only finishes a batch cannot take back a stored status. An interrupt after that write still exits 130, and the summary reports the stored status.
7. **An owner is unchanged.** A supervisor that owns the batch stores `interrupted` as before.

## Consequences

- An interrupted resume that does not own the batch leaves the status for the next command.
- A `waiting` status that was written before the interrupt stays.
- The idle probe can still take and release a loop lock, and it can remove a stale one.
- A resume can hold its lease when the interrupt comes. It removes that lease.
- An interrupt during a finalization can come after claim releases, residual cleanup, or a trial merge. Those results stay.

## Alternatives

- **Treat the lease as ownership.** Rejected, because an interrupt before the `running` write would still replace a stored `completed` status.
- **Check only at the entry of each finalization.** Rejected, because an interrupt can arrive between the check and the write.
- **Keep the lock error on an interrupted resume.** Rejected, because an interrupted command exits 130.
- **Store `interrupted` only over a non-terminal status.** Rejected, because a stored `running` status can belong to another supervisor.

## Links

- Issue: [#2782](https://github.com/andromarces/agent-loops/issues/2782)
- Pull request: [#2788](https://github.com/andromarces/agent-loops/pull/2788)
- Code: [`src/batch/supervisor.mjs`](../src/batch/supervisor.mjs)
- [ADR 0401: Refuse a batch whose GitHub account cannot push](0401-refuse-a-batch-whose-github-account-cannot-push.md)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
