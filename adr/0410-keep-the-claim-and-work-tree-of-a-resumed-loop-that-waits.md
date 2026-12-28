# 0410. Keep the claim and work tree of a resumed batch loop that waits

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md).
The replaced part is one sentence of decision 5 in `adr/0110-release-batch-slots-on-owner-decisions.md`: a waiting issue "holds no claim, no work tree, and no slot, because no launch happens". Every other part of decision 5, and every other decision, consequence, and acceptance check of ADR 0110, stays in force.

## Date

2026-12-28

## Context

The replaced sentence is true only for a loop that never launched. An interrupt during `--setup-cmd` leaves a loop `queued` with its claim and work tree. A later `batch resume` checks eligibility again. With a new open blocking issue, the loop becomes `waiting`. The `waiting` write releases no claim.

The live runs of 2026-12-28 in issue #710 showed such a loop `waiting` with its claim file present. The behavior is correct, because `batch stop --keep-claim` and `batch stop --release-claim` act on that claim. Only the text was wrong.

## Decision

1. **The `waiting` write changes no ownership.** It releases no claim and removes no work tree.
2. **A loop that never launched holds nothing.** It holds no claim, work tree, or slot while it waits.
3. **A resumed loop keeps what it has.** It keeps the claim and the work tree that it already has. No `waiting` loop holds a slot.
4. **A stop releases the claim on request.** `batch stop --release-claim` releases a kept claim. `batch stop` without that flag keeps it, and a later `batch stop --release-claim` releases it.
5. **A close releases the claim through the poll.** A live `batch start` or `batch resume` polls each waiting loop. A closed issue ends the loop as `skipped` with reason `closed`, and the poll releases the claim of this batch. With no live batch, the close alone releases nothing.
6. **Neither release removes the work tree.**

## Consequences

- No code changes. `docs/reference/batch.md` states these rules.
- A closed issue of a batch that is not live keeps its claim until a `batch resume` polls it.

## Alternatives

1. **Release the claim when a loop becomes `waiting`.** Not taken. It changes behavior, and the two stop flags act on the kept claim.

## Authors

Andro Marces

## Links

- [Issue #2755: Correct the claim statement for a resumed loop that waits](https://github.com/andromarces/agent-loops/issues/2755)
- [Pull request #2773: State what a waiting resumed batch loop keeps](https://github.com/andromarces/agent-loops/pull/2773)
- [Issue #710: Live evidence for a waiting loop with a claim](https://github.com/andromarces/agent-loops/issues/710)
- [ADR 0110: Release batch loop slots on owner decisions](0110-release-batch-slots-on-owner-decisions.md)
- [Implementation: batch launch](../src/batch/launch.mjs)
- [Implementation: wait poll](../src/batch/wait-polling.mjs)
- [Implementation: stop control](../src/batch/controls.mjs)
- [ADR Index](README.md)
