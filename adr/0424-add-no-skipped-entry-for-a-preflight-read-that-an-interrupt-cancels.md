# 0424. Add no skipped entry for a preflight read that an interrupt cancels

## Status

accepted

## Supersedes

None. This ADR applies the rule of [ADR 0418](0418-record-no-eligibility-outcome-for-a-read-that-an-interrupt-cancels.md) to the preflight of `batch start`.

## Date

2026-12-30

## Context

ADR 0418 names only the launcher. The preflight of `batch start` runs before any launcher. It listed an item as `eligibility-unverified` when an interrupt canceled the read of that item. [Issue #2810](https://github.com/andromarces/agent-loops/issues/2810) records this.

## Decision

1. **No entry.** The preflight adds no skipped entry for a failed or unreadable read that it handles after an observed interrupt.
2. **One rule.** The preflight and the launcher use one check of the interrupt state and the reason.
3. **Other refusals.** A refusal with another reason keeps its entry.

## Consequences

- The interrupted start exits 130 and stores nothing, as before.
- A limit: a read can fail for its own cause and be handled after the interrupt. The summary does not list that item.

## Links

- Issue: [#2810](https://github.com/andromarces/agent-loops/issues/2810)
- Pull request: [#2814](https://github.com/andromarces/agent-loops/pull/2814)
- Code: [`src/batch/supervisor.mjs`](../src/batch/supervisor.mjs), [`src/batch/eligibility.mjs`](../src/batch/eligibility.mjs)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
