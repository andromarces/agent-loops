# 0222. Keep terminal concurrent runs until the overlap check

## Status

accepted

## Date

2026-12-09

## Context

`agent-loop role overlap` reads the committed head of each `--cwd` work tree
([ADR 0202](0202-report-file-overlap-between-concurrent-interactive-role-runs.md)). The orchestrator
instructions ask the parent to run it with every run's `--cwd` before the last `finish` of
concurrent runs in one repository, and allow the parent to remove a run's work tree and run state
once that run is terminal ([ADR 0209](0209-remove-the-state-directory-of-a-terminal-role-run.md)).

A parent that removes each work tree right after its `finish` leaves the later overlap call with
work trees it cannot read. The call warns `not a Git work tree`, lists them under `unknown`, and
reports no group even when the pull requests share files
([issue #2227](https://github.com/andromarces/agent-loops/issues/2227)).

## Decision

1. The rule covers only concurrent runs in one repository. A single run, and runs in different repositories, remove their work tree and run state at run end.
2. While those runs are not all terminal, the parent keeps the work tree and the run state of each terminal run.
3. Before the last `finish`, the parent runs `agent-loop role overlap` with every run's `--cwd`, the kept runs and the last run together.
4. The parent removes each kept work tree and its run state only after the last run is observed terminal (`finished`, `aborted`, or `halted`) and the overlap check has run, as the removal rule states. A refused `finish` leaves the last run non-terminal, so nothing is removed, and the check runs again before the next `finish` attempt.
5. When the last run ends `aborted` or `halted` instead of `finished`, the parent runs the check with every run's `--cwd`, the kept runs and the last run, before it removes any of them, and names each group and each unknown work tree in its report to the user.
6. The condition reads the run lifecycles and the repository of each `--cwd`, never the worker CLI.
7. The rule is instruction text in the orchestrator instructions, the shared tracking artifacts reference, and the work tree removal reference. `role overlap`, `remove-state`, and the headless orchestrator prompt are unchanged: a headless parent drives one run.

ADR 0202 decision 8 keeps its check-before-last-finish rule, and ADR 0209 keeps its removal
command, envelope, and keep conditions. Neither ADR states a removal order that this rule replaces,
so both stay `accepted`.

## Consequences

- The overlap check reads every run's work tree, so a group is never lost to a removal that the
  instructions allowed.
- A terminal run keeps its work tree and state directory until the check has run, which delays the
  removal for the length of the concurrent set.
- A parent that ignores the rule still gets the `unknown` entries, which the finish summary names.

## Alternatives

1. **Read the branch or pull request file list from the run state when the work tree is gone.**
   Rejected. The command would need a state read and a pull request read, and `remove-state` would
   still need to wait for the check.
2. **Name the removed work trees under `unknown` only.** Rejected. A group between the removed pull
   requests stays hidden.

## Authors

- Andro Marces

## Links

- [Issue #2227](https://github.com/andromarces/agent-loops/issues/2227)
- [PR #2231](https://github.com/andromarces/agent-loops/pull/2231)
- [ADR 0202: Report file overlap between concurrent interactive role runs](0202-report-file-overlap-between-concurrent-interactive-role-runs.md)
- [ADR 0209: Remove the state directory of a terminal role run](0209-remove-the-state-directory-of-a-terminal-role-run.md)
- [Shared tracking artifacts](../docs/orchestrator/shared-tracking-artifacts.md)
- [Removing a work tree](../docs/orchestrator/work-tree-removal.md)
- [Tests](../tests/docs/orchestrator-instructions.test.mjs)
- [ADR Index](README.md)
