# 0242. Report a fast-forward that keeps unchanged local edits as mainWorkTreeFastForward

## Status

partially-superseded

Partially superseded by [ADR 0405: Stop a headless run on a main work tree change](0405-stop-a-headless-run-on-a-main-work-tree-change.md). The replaced part is decision 5's clause that the headless prompt states the cases that keep `mainWorkTreeChanged`. Every other part stays in force.

## Superseded by

[adr/0405-stop-a-headless-run-on-a-main-work-tree-change.md](0405-stop-a-headless-run-on-a-main-work-tree-change.md) partially supersedes this ADR. The headless runtime ends a run that reports the field, so the headless prompt no longer states those cases.

## Date

2026-12-12

## Context

Issue #1485 and its pull request #1490 added `mainWorkTreeFastForward` for a fast-forward from a clean main work tree. The classifier in `src/lib/evidence/main-work-tree-change.mjs` accepted only an empty dirty and untracked state on both reads. A main work tree that keeps unrelated local edits then reports every external fast-forward as `mainWorkTreeChanged`, and the orchestrator must judge each report by hand (issue #2292).

## Decision

1. **Accept unchanged entries.** A fast-forward is reported when every dirty, untracked, and unignored entry before the turn is present after the turn with the same working-tree status, content hash, and owner execute mode, the same staged blob and applicable mode in the Git index, and a comparable end state. The working-tree mode follows Git's owner execute bit. An unavailable content hash is comparable only for an accounted-for deletion, so a dirty submodule and any other entry without a content hash keep `mainWorkTreeChanged` and name that path.
2. **Changed entries keep the report.** An entry that appears, disappears, or changes during the turn keeps `mainWorkTreeChanged`. So does an entry that is a path touched by the full fast-forward commit range. The range walks every commit, includes each merge's change against its first-parent tree, and keeps a change that a later commit reverts and both sides of a local or commit rename.
3. **Clean tree.** An empty dirty and untracked state on both reads stays a fast-forward, as before.
4. **Guards.** The same checked-out branch, an ancestor old head, a new head equal to the remote-tracking default ref read after the turn, and a stable ref across two reads stay required. A timeout or read error keeps the commit-path report. The endpoint diff stays separate from the wider overlap read: the endpoint diff keeps the watch filter and the reset or branch-move report, and the range read only disqualifies a fast-forward. A failed or timed-out range read reports no fast-forward and keeps the known endpoint report.
5. **Instructions.** The orchestrator instructions and the headless prompt state the unchanged-entry case and the cases that keep `mainWorkTreeChanged`.
6. **Observation limit.** The guard compares the two end states only. An edit that a turn makes and restores inside the window is not visible to this comparison. The existing watch reports it as `mainWorkTreeChangedInTurn`, and an absent or failed watch field proves nothing.

## Consequences

- A fast-forward that keeps unrelated local edits is reported under open as `mainWorkTreeFastForward`, with no stop.
- The unchanged entries themselves stay out of both the fast-forward field and `mainWorkTreeChanged`.
- A deliberate edit that a turn restores inside the window stays under the existing watch semantics. This end-state guard neither adds nor removes its stop report.
- A staged blob or mode change is material even when the porcelain status and working bytes stay equal.
- A pre-existing entry on a commit-range path keeps the stop rule even when its state is identical for both endpoints, because the commit and the local edit then touch the same path.
- A dirty submodule or another entry without a content hash keeps the stop rule, because the available signals do not compare its nested state.

## Links

- [Issue #2292](https://github.com/andromarces/agent-loops/issues/2292)
- [PR #2297](https://github.com/andromarces/agent-loops/pull/2297)
- [Issue #1485](https://github.com/andromarces/agent-loops/issues/1485)
- [Pull request #1490](https://github.com/andromarces/agent-loops/pull/1490)
- [ADR 0080](0080-report-a-main-work-tree-change-inside-a-turn-window.md)
- Implementation: `dirtyEntryCheck`, `readEndpointPaths`, and `readRangePaths` in `src/lib/evidence/main-work-tree-change.mjs`
- Documented in the [orchestrator instructions](../docs/orchestrator-instructions.md) and the headless prompt in `src/prompts/orchestrator.mjs`
- [ADR Index](README.md)
