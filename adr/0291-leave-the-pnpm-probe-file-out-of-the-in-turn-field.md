# 0291. Leave the pnpm probe file out of the in-turn field

## Status

partially-superseded

Partially supersedes [ADR 0080: Report a main work tree change that a turn restores inside its window](0080-report-a-main-work-tree-change-inside-a-turn-window.md) decision 2's scope. It adds one exception for a root-level pnpm probe file that is absent at the turn end. It changes only decision 2; every other part of ADR 0080 keeps the status that ADR 0080 records.

Decision 1's hex-length rule is superseded by [ADR 0305: Accept 8 or 32 hex characters in the pnpm probe file](0305-accept-8-or-32-hex-characters-in-the-pnpm-probe-file.md). The end-of-turn ENOENT condition and the end-state rule hold, with both accepted lengths.

## Date

2026-12-18

## Context

pnpm writes a probe file named ~~`_tmp_<pid>_<8 hex characters>`~~ `_tmp_<pid>_<8 or 32 hex characters>` ([ADR 0305](0305-accept-8-or-32-hex-characters-in-the-pnpm-probe-file.md)) in its current directory and removes it at once. A command that runs in the main work tree during a worker turn, such as `pnpm store path` or `pnpm install --frozen-lockfile`, can create and remove that file inside the turn window. The watch sees the file, and the turn reports its path in `mainWorkTreeChangedInTurn` with no work tree edit.

## Decision

1. **End-of-turn ENOENT exception.** In `fileCandidates` of `src/lib/evidence/main-work-tree-watch.mjs`, when the end `lstat` of a candidate path returns `ENOENT` and the path relative to the main work tree root matches ~~`^_tmp_\d+_[0-9a-f]{8}$`~~ the probe pattern of [ADR 0305](0305-accept-8-or-32-hex-characters-in-the-pnpm-probe-file.md), the watch leaves the path out. ~~The anchored pattern admits no nested path, uppercase hex, or other hex length.~~ [ADR 0305](0305-accept-8-or-32-hex-characters-in-the-pnpm-probe-file.md) keeps the anchored pattern, which admits no nested path or uppercase hex, and accepts exactly 8 or 32 lowercase hex characters.
2. **End state.** The exception applies only to a file absent at the turn end. A probe-named file that exists at the turn end does not reach the `ENOENT` branch: a created or changed one appears in `mainWorkTreeChanged`, and an edited and restored one in `mainWorkTreeChangedInTurn`. A probe-named file that existed before the turn and is removed by it differs between the two Git reads, so `mainWorkTreeChanged` names it.
3. **Limit.** An edit by any other actor that creates and removes a file with this exact name inside the turn is not reported in `mainWorkTreeChangedInTurn`. The field reports no actor for any path.

## Consequences

- A `pnpm store path` or `pnpm install --frozen-lockfile` command in the main work tree during a turn leaves no `mainWorkTreeChangedInTurn` entry for its probe file.
- An ordinary file, a nested path with the probe file name, and a root-level near miss stay reported.
- A restored edit of a pre-existing probe-named file that stays present at the turn end is still reported.

## Alternatives

1. **Filter the event in `onEvent`.** Rejected. The event arrives before the end state is known, so a filter by name alone hides a restored edit of a pre-existing probe-named file that stays present at the turn end.
2. **Filter in `diffMainWorkTreeInTurn`.** Rejected. A missing `entries` key there also means a clean tracked file, so that filter could hide a restored edit of a tracked file with this name.
3. **Use an unanchored pattern or a wider pnpm file set.** Rejected. It would hide nested paths and near misses that the contract keeps.

## Authors

Andro Marces

## Links

- [Issue #2431](https://github.com/andromarces/agent-loops/issues/2431)
- [Pull request #2445](https://github.com/andromarces/agent-loops/pull/2445)
- [ADR 0080](0080-report-a-main-work-tree-change-inside-a-turn-window.md) (decision 2 partially superseded)
- [ADR 0086](0086-leave-out-a-read-only-access-whose-modification-time-predates-the-turn-window.md)
- [ADR 0100](0100-arm-the-main-work-tree-watch-before-the-child-turn.md)
- [ADR 0107](0107-report-a-restored-main-work-tree-edit-that-preserves-the-modification-time.md)
- Implementation: `startMainWorkTreeWatch` in `src/lib/evidence/main-work-tree-watch.mjs`
- Documented in [runtime advisory fields](../docs/orchestrator/runtime-advisory-fields.md)
- [ADR Index](README.md)
