# 0431. Name the item kind in batch texts

## Status

accepted

## Date

2026-12-30

## Supersedes

This ADR partially supersedes [ADR 0288: Switch the worker model after repeated worker timeouts](0288-switch-the-worker-model-after-repeated-worker-timeouts.md). The replaced part is the two progress line texts of decision 6, which start with `issue <n>`. Every other part of ADR 0288 stays in force.

## Context

A batch item is a GitHub issue, a GitHub pull request, or a free-text task, as [ADR 0121](0121-mix-issue-pull-request-and-task-items-in-one-batch.md) states. Batch lines, notifications, decision refusals, and claim diagnostics called each kind an issue. A pull request line started with `issue pr-5`.

## Decision

1. **A text that named an item `issue <key>` uses the item label.** The label is `issue <n>`, `pull request <n>`, or `task <id>`.
2. **A text that needs only the kind uses `issue`, `pull request`, or `task`.** An example is `pull request claim`. A text with no known item keeps `issue`.
3. **`src/batch/items.mjs` is the one source of the label and the kind.**
4. **The text of an issue item does not change.**
5. **Record keys, record fields, and path segments do not change.**
6. **The two progress lines of ADR 0288 decision 6 start with the item label.**

## Consequences

- A reader can tell the kind of an item from the line.
- A search for `issue pr-` or `issue task-` no longer finds these lines.

## Alternatives

1. **Name every item `item <key>`.** Not taken. It changes the text of each issue item line.

## Links

- [Issue #2832: Correct the item label of batch log lines and the finished claim of the reviewer prompt](https://github.com/andromarces/agent-loops/issues/2832)
- [PR #2834](https://github.com/andromarces/agent-loops/pull/2834)
- Implementation: `src/batch/items.mjs`, `src/batch/cleanup.mjs`, `src/batch/cli.mjs`, `src/batch/decisions.mjs`, `src/batch/launch.mjs`, `src/batch/loop-records.mjs`, `src/batch/status.mjs`, `src/batch/store.mjs`, `src/batch/supervisor.mjs`, `src/batch/wait-polling.mjs`, and `docs/reference/batch.md`
- Tests: `tests/batch/items.test.mjs`, `tests/batch/cleanup.test.mjs`, `tests/batch/decisions.test.mjs`, `tests/batch/store.test.mjs`, and `tests/batch/supervisor.recovery.test.mjs`
- [ADR 0121: Run issue, pull request, and free-text task items in one batch](0121-mix-issue-pull-request-and-task-items-in-one-batch.md)
- [ADR 0288: Switch the worker model after repeated worker timeouts](0288-switch-the-worker-model-after-repeated-worker-timeouts.md)

## Authors

Andro Marces
