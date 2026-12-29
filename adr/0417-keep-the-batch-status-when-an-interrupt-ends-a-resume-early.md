# 0417. Keep the batch status when an interrupt ends a resume early

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md), [ADR 0176](0176-report-batch-pull-requests-that-change-the-same-files.md), [ADR 0198](0198-trial-merge-every-batch-pull-request-as-one-opt-in-group.md), [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md), and [ADR 0297](0297-reclaim-a-dead-batch-claim-whose-owner-store-is-gone.md). Every other part of each stays in force.

In ADR 0106 decision 9, the replaced part is the batch `interrupted` mark, only for a resume that does not own the batch.

In ADR 0176, decision 8's record of `interrupted` when no terminal status is stored is replaced. The matching consequence, that a stop during the overlap read ends the batch as interrupted, is replaced too. Both are replaced only for a resume that does not own the batch.

In ADR 0198, the replaced part is the `trialMergeNotRun` of decision 6 in the batch summary. It is replaced only for an interrupted resume that does not own the batch and lands no status write.

In ADR 0218, the replaced part is the exit code 2 in decision 5, acceptance check 6, and the matching consequence. It is replaced only for an interrupted resume that does not own the batch, which exits 130.

In ADR 0297, the replaced part is the unknown-batch error in decision 5. It is replaced only for an interrupted resume that does not own the batch, which exits 130.

## Date

2026-12-29

## Context

A `batch resume` can run beside a supervisor that owns the same batch. An interrupt could end that resume before it took the batch. The finalization then stored `interrupted` over the `running` or `completed` status of the other supervisor. A held batch control lock also ended that command with exit 1. [Issue #2782](https://github.com/andromarces/agent-loops/issues/2782) records both.

## Decision

1. **Ownership.** A resume owns the batch from the first of two events. One event is a landed write of this command that marks the batch or a setup retry as running. The other event is this command starting a child or taking over a live child. A stored `running` value, a held lease, and a held loop lock give no ownership. A supervisor that owns the batch stores `interrupted` as before.
2. **The rename bound.** An interrupt counts as before a status write when it is recorded before the rename call that lands the write starts. Otherwise it counts as after it, because a started rename cannot be recalled.
3. **One guarded writer.** Every manifest write of a resume goes through one function. That function reads the interrupt synchronously, directly before each rename call, retries included. For a resume that does not own the batch, a recorded interrupt refuses the write and stops the resume. A refused write leaves the stored file unchanged. It tries to remove its temporary file, and a failed removal can leave that file.
4. **No new work.** After an interrupt is recorded, an unowned resume lands no batch status write, and it starts no new loop lock, supervisor lease, or child launch. Reads, the step in flight, the temporary file of a refused write, releases, and cleanup steps that main also runs do not count.
5. **Return.** Such a resume exits 130. With no landed status write, it returns the interrupted summary. That summary omits `trialMergeNotRun`, because another supervisor can record a trial merge result after the manifest read. A landed status write stays, and the summary reports that status. Only a rename that changes the batch status counts as a landed status write.
6. **The interrupt wins over an error.** An error that would end such a resume is logged as a warning, a held control lock included. The resume then returns the result of decision 5. A removed store is one such error, so that resume exits 130, not 2.
7. **Release.** Each interrupted, unowned path tries to release every lock and lease that it took. A failed release neither skips another release nor replaces exit 130. A file that stays after its own removal failed keeps its usual liveness rules.

## Consequences

- An interrupted resume that does not own the batch leaves the batch status for the next command.
- Claim releases, residual cleanup, and a trial merge that ran before the interrupt stay.
- A refused completion mark lets a later resume notify again.
- A failed lease removal of such a resume is logged as a warning. An uninterrupted resume keeps its error.
- A limit: a failed batch lock release can follow a landed `running` rename. The resume then surfaces that error and leaves `running`, as before this decision.

## Alternatives

- **Treat the lease as ownership.** Rejected, because an interrupt before the `running` write would still replace a stored `completed` status.
- **Check only at the entry of each finalization.** Rejected, because an interrupt can arrive between the check and the write.
- **Check at each call of a manifest write.** Rejected, because a call can omit the check.
- **Check in the store updater.** Rejected, because the temporary-file write leaves a window before the rename.
- **Keep the lock error on an interrupted resume.** Rejected, because an interrupted command exits 130.
- **Read the manifest again for `trialMergeNotRun`.** Rejected, because a second read can also be stale, and it can fail.
- **Store `interrupted` only over a non-terminal status.** Rejected, because a stored `running` status can belong to another supervisor.

## Links

- Issue: [#2782](https://github.com/andromarces/agent-loops/issues/2782)
- Pull request: [#2788](https://github.com/andromarces/agent-loops/pull/2788)
- Code: [`src/batch/supervisor.mjs`](../src/batch/supervisor.mjs)
- Code: [`src/batch/store.mjs`](../src/batch/store.mjs)
- Code: [`src/batch/controls.mjs`](../src/batch/controls.mjs)
- [ADR 0401: Refuse a batch whose GitHub account cannot push](0401-refuse-a-batch-whose-github-account-cannot-push.md)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
