# 0417. Keep the batch status when an interrupt ends a resume early

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md), [ADR 0176](0176-report-batch-pull-requests-that-change-the-same-files.md), and [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md). Every other part of each stays in force.

In ADR 0106 decision 9, the replaced part is the batch `interrupted` mark, only for a resume that does not own the batch.

In ADR 0176, decision 8's record of `interrupted` when no terminal status is stored is replaced. The matching consequence, that a stop during the overlap read ends the batch as interrupted, is replaced too. Both are replaced only for a resume that does not own the batch.

In ADR 0218, the replaced part is the exit code 2 in decision 5, acceptance check 6, and the matching consequence. It is replaced only for an interrupted resume that does not own the batch, which exits 130.

## Date

2026-12-29

## Context

A `batch resume` can run beside a supervisor that owns the same batch. An interrupt could end that resume before it took the batch. The finalization then stored `interrupted` over the `running` or `completed` status of the other supervisor. A held batch control lock also ended that command with exit 1. [Issue #2782](https://github.com/andromarces/agent-loops/issues/2782) records both.

## Decision

1. **Ownership.** A resume owns the batch after its `running` status rename succeeds. With `running` already stored, it owns the batch when it reaches that write with no recorded interrupt. A resume that only finishes a batch never owns it. A supervisor that owns the batch stores `interrupted` as before.
2. **A pass with only setup retries.** That pass writes no `running` status before a retry starts. It owns the batch from the `running` write of a retry, as decision 1 states. It also owns the batch when it launches a loop that is not a setup retry, with no recorded interrupt.
3. **The rename bound.** An interrupt counts as before a status write when it is recorded before the rename call that lands the write starts. Otherwise it counts as after it, because a started rename cannot be recalled.
4. **Decide at the rename.** The `running`, `waiting`, and final status writes of a resume read the interrupt synchronously, directly before each rename call. Each rename retry reads it again. A refused write leaves the stored file unchanged. It tries to remove its temporary file, and a failed removal can leave that file.
5. **No new work.** After an interrupt is recorded, a resume that does not own the batch stores no batch status. It starts no new lock, lease, probe, or status write. It completes the step in flight and its releases. It writes no completion mark, so a later resume can notify again.
6. **Return.** Such a resume exits 130. With no landed status write, it returns the interrupted summary. A landed status write stays, and the summary reports that status. Only a rename that changes the batch status counts as landed.
7. **The interrupt wins over an error.** An error that would end such a resume is logged as a warning, a held control lock included. The resume then returns the result of decision 6. A removed store is one such error, so that resume exits 130, not 2.
8. **Release.** Each interrupted, unowned path tries to release every lock and lease that it took. A failed release neither skips another release nor replaces exit 130. A file that stays after its own removal failed keeps its usual liveness rules.

## Consequences

- An interrupted resume that does not own the batch leaves the batch status for the next command.
- Claim releases, residual cleanup, and a trial merge that ran before the interrupt stay.
- A failed lease removal of such a resume is logged as a warning. An uninterrupted resume keeps its error.
- A limit: a failed batch lock release can follow a landed `running` rename. The resume then surfaces that error and leaves `running`, as before this decision.

## Alternatives

- **Treat the lease as ownership.** Rejected, because an interrupt before the `running` write would still replace a stored `completed` status.
- **Check only at the entry of each finalization.** Rejected, because an interrupt can arrive between the check and the write.
- **Check in the store updater.** Rejected, because the temporary-file write leaves a window before the rename.
- **Keep the lock error on an interrupted resume.** Rejected, because an interrupted command exits 130.
- **Store `interrupted` only over a non-terminal status.** Rejected, because a stored `running` status can belong to another supervisor.

## Links

- Issue: [#2782](https://github.com/andromarces/agent-loops/issues/2782)
- Pull request: [#2788](https://github.com/andromarces/agent-loops/pull/2788)
- Code: [`src/batch/supervisor.mjs`](../src/batch/supervisor.mjs)
- Code: [`src/batch/store.mjs`](../src/batch/store.mjs)
- Code: [`src/batch/launch.mjs`](../src/batch/launch.mjs)
- [ADR 0401: Refuse a batch whose GitHub account cannot push](0401-refuse-a-batch-whose-github-account-cannot-push.md)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
