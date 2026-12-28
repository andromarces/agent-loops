# 0241. Serialize session entry publication and removal

## Status

partially-superseded

Superseded by: the one-entry rule in decision 3, replaced by [ADR 0407](0407-remove-the-session-entries-of-archived-runs.md). In force: decisions 1, 2, and 4 and the rest of decision 3.

## Supersedes

Partially supersedes [ADR 0007](0007-concurrent-session-runs.md). Replaces the no-session-lock rule in decision 1 and the entry-retention rule in decision 3. The entry layout, per-work-tree state lock, and decisions 2 and 4–6 remain in force.

## Date

2026-12-12

## Context

A terminal run's state directory can be removed with `role remove-state`. Its entry under `session-runs` then points at a missing file. Issue #2290 asks to remove the entry and prune its session directory when empty. Cleanup and init can target the same parent session, so both must preserve continuous guard coverage for active runs.

## Decision

1. Init and removal serialize their entry changes under `<root>/.session-entry-<parent-session>.lock`. Init holds the lock across any previous state archive, entry publication, and the first state save. The lock covers neither turns nor later state updates.
2. Init publishes the entry before the active state. If the first state save fails and leaves no active state, init restores the previous entry or removes the entry it published. It prunes only a session directory that this rollback empties. A committed active state keeps its entry.
3. After moving the state directory to its tombstone, `role remove-state` removes only the matching entry. It then removes the session directory when empty. State paths under equivalent spellings of the runs root match by canonical root.
4. A failed cleanup keeps the tombstone for retry. Before unlinking a matched entry, removal writes a pending marker there so that a retry can finish pruning the session directory. A missing entry without a marker requires no session entry write.

## Consequences

- The guard reads without taking the session lock. An active state has an entry by the time the state becomes visible to the guard.
- Other entries in the same session stay usable during cleanup. Old stale entries remain eligible for separate operator cleanup.

## Links

- [Issue #2290](https://github.com/andromarces/agent-loops/issues/2290)
- [PR #2294](https://github.com/andromarces/agent-loops/pull/2294)
- [ADR 0007](0007-concurrent-session-runs.md)
- Code: [session entries](../src/lib/runstate.mjs), [init](../src/role/dispatch.mjs), and [removal](../src/role/remove-state.mjs).
- [ADR Index](README.md)
