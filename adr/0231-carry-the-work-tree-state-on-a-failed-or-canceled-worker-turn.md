# 0231. Carry the work tree state on a failed or canceled worker turn

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0122: Report the open PR of the work tree branch in the worker envelope](0122-report-the-open-pr-of-the-work-tree-branch-in-the-worker-envelope.md). ADR 0122 decision 1 read the open PR only after a worker turn that ends `ok`. The dispatch now reads it after a failed worker turn too, and a canceled turn still reads no PR. The `head` and `clean` read, and every other decision of ADR 0122, stays in force.

## Date

2026-12-10

## Context

A failed or canceled worker envelope carried no `workTree`, even when the turn moved the head or pushed. The success path of `runChild` added the field, but the error path returned only the failed-turn evidence, and `workTree` was not one of those fields. The other failed-turn fields, such as `sharedGitChanged` and `lockfileChanged`, already rode on a failed or canceled turn.

On 2026-12-10, an interactive run had a worker turn that ended `status: "error"` after the OpenCode CLI crashed with `0xC0000409`. The same envelope carried `hookOutsideSlot: ["pre-commit x2", "pre-push"]`, so the turn had committed and pushed before the crash. The envelope gave no head, no clean state, and no PR. The parent may route the next turn from the envelope alone, so it had to spend a further worker turn only to learn the state of the work tree.

`workTree` is the field the parent uses to route the next turn: a `clean: false` PR tree goes back to the worker, and `workTree.pr` feeds `declare-pr`, `wait-checks`, and `finish --compare-head` (ADR 0122, ADR 0227).

## Decision

1. **Worker field on every outcome.** A failed or canceled worker turn carries `workTree`, with the `head` and `clean` state read after the turn. The field appears in the dispatch envelope and in `lastResult` of the state file. The success-path field and every reviewer envelope stay unchanged.
2. **Same read, no new bound.** The failed path reads the work tree with the snapshot read of the success path, after the turn, and without the turn signal, as the other failed-turn reads do. A cancel that already aborted the turn signal therefore still reports the state. A failed read or a read that passes its existing bound reports no field and logs one warning, so an unread work tree is never reported as clean or unchanged.
3. **PR read.** The dispatch reads the open PR of the run branch with the read of the success path when the worker result carries a work tree, whatever the turn status. A failed read or no match adds no field, as on the success path.
4. **Canceled turn reads no PR.** The PR read takes the turn signal, so a canceled turn reports no `pr`. A cancel adds no GitHub or Git read to the turn. The `head` and `clean` state is still reported.
5. **No fatal-path event.** The headless fatal path emits one transcript event per evidence field. `workTree` adds no event, so the existing transcript events and their tests stay unchanged.
6. **Headless copy.** The headless result prompt carries `workTree` for a failed worker result, so `src/prompts/orchestrator.mjs` states that a failed worker turn carries it. The headless runtime reads no envelope PR, so that copy names no `pr` field.
7. **Docs and tests.** `docs/orchestrator-instructions.md` states that a failed or canceled worker turn carries `workTree`, that a failed turn carries `pr` too, and that a canceled turn carries no `pr`. `tests/role/dispatch.work-tree.test.mjs` covers a failing turn that commits before it fails, the PR of a failed turn, a canceled turn, and a failed post-turn read. Each updated parent copy has its own test that fails when the sentence is lost.

## Consequences

- A worker turn that commits, pushes, or leaves a change before it fails now gives the parent its head, its clean state, and its open PR without a further turn.
- A canceled worker turn gives the parent the head and the clean state, and no PR.
- A failed work tree read or a cancel during the read carries no field, so an absent field on a failed turn proves nothing about the work tree, as on the success path.
- A failed or canceled worker turn costs one work tree snapshot read that it did not read before. The read takes no new bound and starts no process beyond the Git reads of the snapshot.
- An envelope of a failed turn without `workTree` still restores the parent dependency install (ADR 0227).

## Alternatives

1. **Read the work tree only on the success path and let the parent dispatch a further turn.** Not taken. This is the defect. The parent may read the envelope alone, and a further turn spends a step to learn state the runtime already had.
2. **Add a new field for the failed turn.** Not taken. The parent routes on `workTree` already, and a second field would duplicate it.
3. **Read the PR after a canceled turn without the turn signal.** Not taken. A cancel would then wait for a bounded network read before the run records the interrupted lifecycle.
4. **Emit a fatal-path event for the field.** Not taken. The interactive envelope and `lastResult` carry it, and the headless result prompt carries it for a failed turn. A new transcript event would change the event set that the existing fatal-path tests pin.

## Authors

Andro Marces

## Links

- [Issue #2259: Report the work tree state on a failed or canceled worker envelope](https://github.com/andromarces/agent-loops/issues/2259)
- [PR #2265: Report the work tree state on a failed or canceled worker turn](https://github.com/andromarces/agent-loops/pull/2265)
- [PR #2265: Report the work tree state on a failed or canceled worker turn](https://github.com/andromarces/agent-loops/pull/2265)
- [PR #2265: Report the work tree state on a failed or canceled worker turn](https://github.com/andromarces/agent-loops/pull/2265)
- [Implementation: child turn](../src/child-turn.mjs)
- [Implementation: turn evidence](../src/lib/evidence/turn-evidence.mjs)
- [Implementation: turn evidence window](../src/lib/evidence/turn-evidence-window.mjs)
- [Implementation: dispatch](../src/role/dispatch.mjs)
- [Implementation: orchestrator instructions](../docs/orchestrator-instructions.md)
- [Implementation: headless prompt](../src/prompts/orchestrator.mjs)
- [Tests: dispatch work tree](../tests/role/dispatch.work-tree.test.mjs)
- [Tests: instructions](../tests/docs/orchestrator-instructions.test.mjs)
- [Tests: headless prompt](../tests/prompts/orchestrator.test.mjs)
- [ADR 0122: Report the open PR of the work tree branch in the worker envelope](0122-report-the-open-pr-of-the-work-tree-branch-in-the-worker-envelope.md)
- [ADR 0227: Skip the parent dependency install for an out-of-tree task](0227-skip-the-parent-dependency-install-for-an-out-of-tree-task.md)
- [ADR Index](README.md)
