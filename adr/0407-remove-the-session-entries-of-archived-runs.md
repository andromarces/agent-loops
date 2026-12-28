# 0407. Remove the session entries of archived runs and dead claim files

## Status

accepted

## Supersedes

Partially supersedes [ADR 0241](0241-serialize-session-entry-publication-and-removal.md). Replaces the one-entry rule in decision 3. Decisions 1, 2, and 4 and the rest of decision 3 remain in force.

Partially supersedes [ADR 0209](0209-remove-the-state-directory-of-a-terminal-role-run.md). Replaces the rule that keeps a same-key name outside the tombstone format, only for the claim files of decision 8. That rule is in ADR 0209 decision 5 and acceptance check 12. The tombstone name, the ownership rules, and every other part of ADR 0209 remain in force.

## Date

2026-12-28

## Context

A state directory keeps an archived `state.<timestamp>.json` file for each earlier run on the same `--cwd`. Each file can name another parent session. `role remove-state` deleted these files but removed only the entry for the current run. Issue #2759 records two entries that stayed after three runs. A killed call can also leave files beside a claim name that no later acquisition is sure to visit.

## Decision

1. `role remove-state` removes the matching entry of each parent session that the current state or an archived state file names. The lock and the checks of ADR 0241 apply to each entry.
2. The command takes the claim `<tombstone>.claim` before it renames the state directory. It holds the claim until the cleanup and the delete end. A retry takes the same claim, so one call at a time works on a tombstone.
3. The command reads the parent sessions from the tombstone, before it deletes the tombstone. A retry reads the same files.
4. The entry of a newer run on the same `--cwd` stays. Under the entry lock, the command compares the file identity of the two entry paths, not the session names. An identity that cannot be read, for a reason other than absence, keeps the entry and reports the failure.
5. An archived state file that yields no JSON object logs one warning and does not stop the removal. This covers a read error, a dangling link, invalid JSON, and another JSON value.
6. A failed cleanup of one session does not stop the other sessions. It keeps the tombstone with its archives.
7. The pending marker of ADR 0241 decision 4 lists each parent session with a pending removal. A retry also reads the earlier one-session marker.
8. The sweep of ADR 0209 decision 5 also removes the files that a dead process left beside a claim name, with or without a tombstone. A claim name is `<tombstone>.claim`, where `<tombstone>` is `.removing-<state directory name>-<16 lowercase hex digits>`. The files are `<claim>.<pid>.<token>.<n>.tmp`, `<claim>.reap.<digest>`, and `<claim>.reap.<digest>.<pid>.<token>.<n>.tmp`, where `<digest>` has 64 hex digits. The owner of each file must be dead under the existing lock rules, which also decide when an unparseable claim has no owner. The sweep still removes a stale `<claim>` whose tombstone is gone. The tombstone name and ownership rules of ADR 0209 stay in force.

The claim rule of ADR 0209 decision 5 stays in force. Decision 2 applies the same claim to the first removal.

## Consequences

- An entry of a parent session that only an unreadable file names stays. The parent guard does not deny that session for another parent's run.
- A call that runs while another call holds the claim skips that tombstone and can exit 0. If the holder fails, a later call retries the tombstone.
- An earlier version takes no claim before the rename. A retry of this version can still overlap such a removal.
- An earlier version cannot read the list marker. It keeps that tombstone until a later version removes it.

## Links

- [Issue #2759](https://github.com/andromarces/agent-loops/issues/2759)
- [PR #2770](https://github.com/andromarces/agent-loops/pull/2770)
- [ADR 0020](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0209](0209-remove-the-state-directory-of-a-terminal-role-run.md)
- [ADR 0241](0241-serialize-session-entry-publication-and-removal.md)
- Code: [removal](../src/role/remove-state.mjs) and [tests](../tests/role/remove-state.test.mjs).
- [ADR Index](README.md)
