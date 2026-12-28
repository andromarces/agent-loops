# 0407. Remove the session entries of archived runs

## Status

accepted

## Supersedes

Partially supersedes [ADR 0241](0241-serialize-session-entry-publication-and-removal.md). Replaces the one-entry rule in decision 3. Decisions 1, 2, and 4 and the rest of decision 3 remain in force.

## Date

2026-12-28

## Context

A state directory keeps an archived `state.<timestamp>.json` file for each earlier run on the same `--cwd`. Each file can name another parent session. `role remove-state` deleted these files but removed only the entry for the current run. Issue #2759 records two entries that stayed after three runs.

## Decision

1. `role remove-state` removes the matching entry of each parent session that the current state or an archived state file names. The lock and the checks of ADR 0241 apply to each entry.
2. The command reads the parent sessions from the tombstone, before it deletes the tombstone. A retry reads the same files.
3. An unreadable archived state file logs one warning and does not stop the removal. This covers a read error, invalid JSON, and a value that is not a JSON object.
4. A failed cleanup of one session does not stop the other sessions. It keeps the tombstone with its archives.
5. The pending marker of ADR 0241 decision 4 lists each parent session with a pending removal. A retry also reads the earlier one-session marker.

## Consequences

- An entry of a parent session that only an unreadable file names stays. The parent guard does not deny that session for another parent's run.
- An earlier version cannot read the list marker. It keeps that tombstone until a later version removes it.

## Links

- [Issue #2759](https://github.com/andromarces/agent-loops/issues/2759)
- [PR #2770](https://github.com/andromarces/agent-loops/pull/2770)
- [ADR 0209](0209-remove-the-state-directory-of-a-terminal-role-run.md)
- [ADR 0241](0241-serialize-session-entry-publication-and-removal.md)
- Code: [removal](../src/role/remove-state.mjs) and [tests](../tests/role/remove-state.test.mjs).
- [ADR Index](README.md)
