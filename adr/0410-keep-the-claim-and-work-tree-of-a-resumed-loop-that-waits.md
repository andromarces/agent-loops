# 0410. Keep the claim and work tree of a resumed batch loop that waits

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md).
The replaced part is one sentence of decision 5 in `adr/0110-release-batch-slots-on-owner-decisions.md`. That sentence says that a waiting issue "holds no claim, no work tree, and no slot, because no launch happens".

Every other part of decision 5, and every other decision, consequence, and acceptance check of ADR 0110, stays in force. [ADR 0200](0200-resume-a-setup-failed-loop-with-no-attempt.md) decision 3 limits decision 5: a blocked retry of a `failed` setup loop stays `failed`.

## Date

2026-12-28

## Context

The replaced sentence is not true for every `waiting` loop. An interrupt during the initial setup leaves the loop `queued` with its claim and work tree. A later `batch resume` checks eligibility again. With a new open blocking issue, the loop can become `waiting`. The `waiting` write releases no claim.

The live runs of 2026-12-28 in issue #710 showed such a loop `waiting` with its claim file present. The behavior is correct, because `batch stop --keep-claim` and `batch stop --release-claim` act on that claim.

## Decision

1. **A loop that never launched holds nothing.** It holds no claim, work tree, or slot while it waits.
2. **A resumed loop keeps what it has.** A resumed loop that waits keeps the claim and the work tree that it already has. No `waiting` loop holds a slot.
3. **A stop can release the claim.** `batch stop --release-claim` releases the claim of a waiting loop. [The stop rules](../docs/reference/batch.md#stopping-one-loop-or-replacing-its-task) state the flags and their refusals.
4. **A close can release the claim.** For a loop that still waits, a running or resumed batch releases its own claim after it reads that the issue is closed. The loop then ends as `skipped` with reason `closed`.

## Consequences

- No code changes.
- `docs/reference/batch.md` states the claim rules of this ADR.

## Alternatives

1. **Release the claim when a loop becomes `waiting`.** Not taken. It changes behavior, and the two stop flags act on the kept claim.

## Authors

Andro Marces

## Links

- [Issue #2755: Correct the claim statement for a resumed loop that waits](https://github.com/andromarces/agent-loops/issues/2755)
- [Pull request #2773: State what a waiting resumed batch loop keeps](https://github.com/andromarces/agent-loops/pull/2773)
- [Issue #710: Live evidence for a waiting loop with a claim](https://github.com/andromarces/agent-loops/issues/710)
- [ADR 0110: Release batch loop slots on owner decisions](0110-release-batch-slots-on-owner-decisions.md)
- [ADR 0200: Resume a setup-failed loop with no attempt](0200-resume-a-setup-failed-loop-with-no-attempt.md)
- [Implementation: batch launch](../src/batch/launch.mjs)
- [Implementation: wait poll](../src/batch/wait-polling.mjs)
- [Implementation: stop control](../src/batch/controls.mjs)
- [ADR Index](README.md)
