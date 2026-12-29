# 0418. Record no eligibility outcome for a read that an interrupt cancels

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md). The replaced part is the `eligibility-unverified` rule of decision 6, only for a failed or unverified read of an interrupted run. Every other part stays in force.

## Date

2026-12-29

## Context

ADR 0106 decision 6 records a skip or pauses the queue when an eligibility read fails. An interrupt cancels each running read, so the read fails for no fact about the item. The launcher then stored that failure, and a failed item read stored the terminal status `skipped`. A later `batch resume` did not launch that loop. [Issue #2795](https://github.com/andromarces/agent-loops/issues/2795) records this.

## Decision

1. **No outcome.** A read that an interrupt cancels records no eligibility outcome. This covers the open pull request list and each read of one item. The loop keeps its stored status, and the read pauses no queue.
2. **Abort state.** The launcher decides from the abort state of the run, not from the error text. So another failed or unverified read of an interrupted run also records nothing.
3. **Earlier record.** An earlier `reason` and `skipReason` stay. They report the last completed read, and the interrupt proves nothing new.
4. **No interrupt.** A read that fails with no interrupt keeps the ADR 0106 outcome.

## Consequences

- A later `batch resume` reads the item again. A launch clears the earlier `reason` and `skipReason`.
- A kept loop can show the record of an earlier failed read in the checkpoint, the summary, and `batch status`.
- A limit: a read can fail for its own cause in an interrupted run. That failure is not recorded.

## Alternatives

- **Decide from the error text.** Rejected, because the text does not show whether the run is interrupted.
- **Clear the earlier record on an interrupt.** Rejected, because the interrupt proves nothing that replaces the last completed read.

## Links

- Issue: [#2795](https://github.com/andromarces/agent-loops/issues/2795)
- Pull request: [#2801](https://github.com/andromarces/agent-loops/pull/2801)
- Code: [`src/batch/launch.mjs`](../src/batch/launch.mjs)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
