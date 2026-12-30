# 0431. Name the item kind in batch texts

## Status

accepted

## Date

2026-12-30

## Supersedes

This ADR partially supersedes [ADR 0288: Switch the worker model after repeated worker timeouts](0288-switch-the-worker-model-after-repeated-worker-timeouts.md). The replaced part is the two progress line texts of decision 6, which start with `issue <n>`. [ADR 0322](0322-give-a-quota-stop-its-own-envelope-field.md) replaced another part, a rule of decision 4. Every part of ADR 0288 that neither ADR replaces stays in force.

## Context

A batch item is a GitHub issue, a GitHub pull request, or a free-text task, as [ADR 0121](0121-mix-issue-pull-request-and-task-items-in-one-batch.md) states. Batch lines, notifications, an answer refusal, and claim diagnostics called each kind an issue. A pull request line started with `issue pr-5`.

## Decision

1. **A text that named an item `issue <key>` uses the item label.** The label is `issue <n>`, `pull request <n>`, or `task <id>`.
2. **A text that needs only the kind uses `issue`, `pull request`, or `task`.** An example is `pull request claim`. The kind of a key with no `pr-` or `task-` prefix is `issue`.
3. **The refusal of an answer that names another item compares the two kinds.** Two keys of one kind give `the answer names another <kind>`. Otherwise the text is `the answer names another item`.
4. **`src/batch/items.mjs` is the one source of the label and the kind of a key.**
5. **A line about an issue item keeps its text, with two exceptions.** A waiting poll line that also lists a pull request or a task names each item with its label. An answer for an issue item that holds a key of another kind gives `another item`.
6. **Record keys, record fields, and path segments do not change.**
7. **The two progress lines of ADR 0288 decision 6 start with the item label.**

## Consequences

- A reader can tell the kind of an item from the line.
- A search for `issue pr-` or `issue task-` no longer finds these lines.

## Alternatives

1. **Name every item `item <key>`.** Not taken. It changes the text of each issue item line.

## Links

- [Issue #2832: Correct the item label of batch log lines and the finished claim of the reviewer prompt](https://github.com/andromarces/agent-loops/issues/2832)
- [PR #2834](https://github.com/andromarces/agent-loops/pull/2834)
- Implementation: `src/batch/items.mjs`, `src/batch/cleanup.mjs`, `src/batch/cli.mjs`, `src/batch/decisions.mjs`, `src/batch/launch.mjs`, `src/batch/loop-records.mjs`, `src/batch/store.mjs`, `src/batch/supervisor.mjs`, `src/batch/wait-polling.mjs`, and `docs/reference/batch.md`
- Tests: `tests/batch/items.test.mjs`, `tests/batch/cleanup.remote-read.test.mjs`, `tests/batch/decisions.test.mjs`, and `tests/batch/store.test.mjs`
- [ADR 0121: Run issue, pull request, and free-text task items in one batch](0121-mix-issue-pull-request-and-task-items-in-one-batch.md)
- [ADR 0288: Switch the worker model after repeated worker timeouts](0288-switch-the-worker-model-after-repeated-worker-timeouts.md)

## Authors

Andro Marces
