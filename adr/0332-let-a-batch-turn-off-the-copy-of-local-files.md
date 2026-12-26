# 0332. Let a batch turn off the copy of local files

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced parts are decision 2's list of accepted `batch start` flags and decision 4's
optional child flag list. Each list gains `--no-copy-local-files`. They also include decision 4's
sentence that the headless run copies the ignored local files of the main work tree, which holds
only without that flag. Every other decision, consequence, and acceptance check of ADR 0106 stays
in force.

## Date

2026-12-26

## Context

The headless command and `agent-loop role` accept `--no-copy-local-files`
([ADR 0018](0018-copy-local-files-into-a-linked-run-work-tree.md), decision 11). Without the flag
on `batch start`, each loop of a batch gets a copy of the untracked local files of the main work
tree, `.env` included ([issue #2585](https://github.com/andromarces/agent-loops/issues/2585)).

## Decision

1. `agent-loop batch start` accepts `--no-copy-local-files`. The default keeps the copy on.
2. The batch settings store `noCopyLocalFiles`. `batch resume` keeps the stored value and takes
   no settings flag. A state without the field reads as copy on.
3. When the batch setting is on, every child of the batch receives the flag, in every item kind
   and mode. Without the setting, no child receives it. A review-only child is included, unlike
   with `--worker-no-shell` and `--worker-no-browser`, because it copies local files by default.

## Alternatives

1. **A per-item field in the items file.** Rejected. No requirement needs a mixed batch.

## Consequences

- With the flag, a loop work tree lacks the local files of the main work tree. A setup command,
  a test command, or a child that needs one of them must get it another way.
- The sentence of ADR 0106 decision 4 about the copy of local files holds only without the flag.
  The copy stays the default, and `--setup-cmd` stays the install step.

## Authors

Andro Marces

## Links

- [Issue #2585: Let a batch turn off the copy of local files](https://github.com/andromarces/agent-loops/issues/2585)
- [PR #2600: Let a batch turn off the copy of local files](https://github.com/andromarces/agent-loops/pull/2600)
- [ADR 0018: Copy untracked local files into a linked run work tree](0018-copy-local-files-into-a-linked-run-work-tree.md)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [Implementation: batch child arguments](../src/batch/worker.mjs)
- [Implementation: batch arguments](../src/batch/args.mjs)
- [ADR Index](README.md)
