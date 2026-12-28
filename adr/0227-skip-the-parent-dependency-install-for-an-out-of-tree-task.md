# 0227. Skip the parent dependency install for an out-of-tree task

## Status

partially-superseded

Partially superseded by [ADR 0389: Add the tool-output rule and gate worker and reviewer prompt rules](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 4's rule that the `node_modules` link ban and install ban stay in force. A `--worker-no-shell` worker prompt omits `ownNodeModulesRule`. Every other decision stays in force.

## Date

2026-12-10

## Context

The core orchestrator instructions under "Work tree ownership" tell the parent to run the work tree's documented dependency setup after it creates the work tree and before the first dispatch. The rule has no exception.

A task whose whole change is outside the work tree, such as a task that opens or updates GitHub issues only, runs no test in any turn. `docs/orchestrator/out-of-tree-change.md` covers such a task but did not lift the install rule. The parent then ran a full lockfile install, including native postinstall packages, that no turn used (issue #2248).

The parent reads the worker envelope. Its `workTree.head` and `workTree.clean` fields show whether a turn changed a tracked file, so the parent can restore the install rule without a new runtime field. An envelope with no `workTree` field proves nothing about the work tree, so the restore also triggers on that absent field.

## Decision

1. **State the exception in both parent docs.** The core install rule in `docs/orchestrator-instructions.md` and `docs/orchestrator/out-of-tree-change.md` state that the parent skips the dependency setup before the first dispatch only when the task changes no tracked file and no turn runs a test.
2. **Restore the rule from envelope data, and fail closed.** A later worker envelope restores the rule before the next reviewer dispatch in three cases: its `workTree.head` differs from the base commit, its `workTree.clean` is false, or it carries no `workTree` field. The missing field keeps a parent that cannot read the work tree state on the install rule, so the restore fails closed. No condition is keyed on the worker CLI.
3. **Keep the rule interactive only.** `src/prompts/orchestrator.mjs` keeps its install statement, because the headless parent receives a work tree with its dependencies installed by the operator. The batch `--setup-cmd` behavior stays unchanged.
4. **Keep every other install rule.** The `lockfileChanged` rule, the ban on linking or junctioning another checkout's `node_modules`, and the ban on an install in another checkout stay in force.
5. **Pin the exception in the docs test.** `tests/docs/orchestrator-instructions.test.mjs` reads `docs/orchestrator-instructions.md` and `docs/orchestrator/out-of-tree-change.md` each on its own and fails when either file drops the skip sentence, the restore sentences, or the missing-`workTree` clause.

## Consequences

- A task that changes no tracked file and runs no test starts without a dependency install that no turn uses.
- A worker turn that changes a tracked file restores the install before the next reviewer dispatch, so a later test run has the work tree's dependencies.
- A worker envelope with no `workTree` field restores the install too, so an unread work tree state never leaves a later test run without its dependencies.
- A task whose first turn changes a tracked file pays for the install after that turn, not before the first dispatch.
- The parent reads only fields that the worker envelope already carries, so the runtime and the state file do not change.
- The headless parent and the batch setup keep their install behavior.

## Alternatives

1. **Key the skip on the worker CLI.** Not taken. The condition would depend on a CLI detail that the parent does not own, and a CLI change would silently restore or skip the install.
2. **Skip the install whenever the first turn changes no tracked file.** Not taken. The task text can run no test and still leave the decision to a later turn, and the restore point is the worker envelope that shows the change.
3. **Add a runtime field that states the skip.** Not taken. The envelope already carries `workTree.head` and `workTree.clean`, and a new field would duplicate them.

## Authors

Andro Marces

## Links

- [Issue #2248: Skip the parent dependency install for a task that changes only out-of-tree state](https://github.com/andromarces/agent-loops/issues/2248)
- [PR #2250: Skip the parent dependency install for an out-of-tree task](https://github.com/andromarces/agent-loops/pull/2250)
- [Implementation: orchestrator instructions](../docs/orchestrator-instructions.md)
- [Implementation: out-of-tree change](../docs/orchestrator/out-of-tree-change.md)
- [Implementation: docs test](../tests/docs/orchestrator-instructions.test.mjs)
- [ADR Index](README.md)
