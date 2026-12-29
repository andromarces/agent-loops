# 0418. Record no eligibility outcome for a read that an interrupt cancels

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md). The replaced part is decision 6's `eligibility-unverified` rule, only for a failed or unreadable read handled after an observed interrupt. Every other part stays in force.

## Date

2026-12-29

## Context

ADR 0106 decision 6 records a skip or pauses the queue when an eligibility read fails. An interrupt cancels each running read, so the read fails for no fact about the item. The launcher stored that failure, except for a setup retry. A failed item read stored the terminal status `skipped`, and a later `batch resume` did not launch that loop. [Issue #2795](https://github.com/andromarces/agent-loops/issues/2795) records this.

## Decision

1. **No outcome.** The launcher records no outcome for a failed or unreadable read that it handles after an observed interrupt. This covers the open pull request list and each read of one item. The loop keeps its stored status, and the queue does not pause. A 250-commit page is not such a read, so an interrupt does not change its handling.
2. **Abort state.** The launcher reads the abort state of the run when it handles the outcome, not the error text. An interrupt that it observes later removes no stored outcome.
3. **Stored fields.** The interrupt changes no stored field of the loop. An earlier field stays, and it can come from an earlier eligibility result or from a failed setup.
4. **No interrupt.** A failed or unreadable read handled with no observed interrupt keeps the outcome of ADR 0106 and [ADR 0200](0200-resume-a-setup-failed-loop-with-no-attempt.md). So a retry whose checkpoint is still `failed` gets no write from an unverified read.

## Consequences

- A later `batch resume` reads the item again when the loop takes the fresh launch path. A loop with a stored `resume` answer takes the recovery path, which reads no eligibility.
- A limit: a read can fail for its own cause and be handled after the interrupt. The launcher does not record that failure.

## Alternatives

- **Decide from the error text.** Rejected, because the text does not show whether the run is interrupted.
- **Clear the earlier fields on an interrupt.** Rejected, because the interrupt proves nothing about the item.

## Links

- Issue: [#2795](https://github.com/andromarces/agent-loops/issues/2795)
- Pull request: [#2801](https://github.com/andromarces/agent-loops/pull/2801)
- Code: [`src/batch/launch.mjs`](../src/batch/launch.mjs)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
