# 0428. Remove the scratch directory of a failed setup only by a known identity

## Status

accepted

## Date

2026-12-30

## Supersedes

This ADR partially supersedes six ADRs, for a failed setup only. Every part that this list does not name stays in force.

- [ADR 0042: Remove the reviewer scratch folder in the runtime](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md): decisions 3 and 4, the removal time, and decision 5, the delete call, the leaf link rule, and the parent prune. A failed setup runs its cleanup before the before-snapshot. It deletes with `fs.rmSync`. A link or junction at the folder path stays in place. It does not remove the `rev` and `.agent-loop` parents. The rest of decision 5 stays in force.
- [ADR 0047: Give each Codex turn a private temporary directory](0047-give-each-codex-turn-a-private-temporary-directory.md): decision 5, the removal time and a new precondition, and decision 6, the helper bound. A failed setup runs any removal before the turn, after a parent lookup. No helper starts when that lookup fails or when the timer of the removal bound ends it first. The runtime then warns. The helper gets the time that the lookup left of the 30 s, at least 1 ms.
- [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md): the exact-name leave-out of the turn directories of this process, which its Status keeps. A failed setup drops the name, also when the directory stays. A report can then list that directory.
- [ADR 0069: Mark the turn directories that any agent-loop process registered](0069-mark-the-turn-directories-that-any-agent-loop-process-registered.md): the exact-name sentence of decision 2 and the last sentence of decision 4. A failed setup drops the name, also when the directory stays.
- [ADR 0095: Report inherited temporary directory names as diagnostics, not open items](0095-report-inherited-tmpdir-names-as-diagnostics-not-open-items.md): decision 1, the leave-out of an own turn directory. The report can list the directory that a failed setup leaves.
- [ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md): the exact-name exclusion of decision 1, and decision 3. The read can list the directory that a failed setup leaves.

## Context

`createTurnTmpdir` creates a turn directory and then reads it, registers it, and resolves its parent.
`createReviewerScratch` creates a reviewer folder and then writes its `.gitignore`.
A failed later step left the directory behind, and no removal of that run covered it.

A removal needs proof that the entry is the one that the call created.
That proof is the device and inode that are read right after the creation.
When that read fails, no proof exists.
A later read can describe an entry that replaced the directory.

## Decision

1. Each function runs a removal for the directory that it created when a later step fails and the identity was read.
2. When the identity was not read, or the turn entry is not a directory, the runtime deletes nothing. The warning of a turn directory names the path.
3. The removal of a turn directory uses the helper of [ADR 0047](0047-give-each-codex-turn-a-private-temporary-directory.md). A failed setup drops the name from the name set. Its removal also tries to remove the [ADR 0069](0069-mark-the-turn-directories-that-any-agent-loop-process-registered.md) registration, as a normal removal does. A registry failure warns and does not replace the setup failure.
4. The reviewer cleanup of a failed setup runs the parent link checks of [ADR 0042](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md) and the identity check synchronously, directly before the delete. It deletes only a directory with the device and inode read after `mkdir`. Inode 0 matches nothing. A failed check or a failed read deletes nothing. It removes no parent folder.
5. A reviewer folder that exists before the call fails the setup. The runtime does not write into it or remove it.
6. A failed removal warns. It does not replace the setup failure and does not fail the turn.
7. In a failed setup, the parent lookup of a turn directory has the removal bound. The helper gets the time that the lookup left, at least 1 ms.

## Consequences

- A directory with no known identity stays on the host until a person or the system removes it.
- A replacement between the creation and the identity read is recorded as the created directory.
- The reviewer checks and the delete are separate calls, so another process can swap an entry between them.
- A file system that reports inode 0 keeps the directory of a failed setup.
- A file system can reuse an inode number. A replacement with the recorded numbers then passes the check.
- An empty `rev` or `.agent-loop` folder can stay after a failed reviewer setup. Git does not list an empty folder.
- The removal of a registry mark has no time bound, in a failed setup and in a normal removal.
- The reviewer cleanup of a failed setup has no time bound.
- A failed removal of a mark warns and can leave the mark.
- A `mkdir` that fails can leave parent folders. This decision covers only the steps after a creation that succeeds.
- The inherited temporary directory report can list a directory that a failed setup leaves.
- [ADR 0049](0049-pin-the-machine-wide-roots-for-every-child-turn.md) decision 4 and [ADR 0068](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md) decision 1 refer to decisions of ADR 0047. The ADR 0047 limits of this ADR apply to those references.

## Alternatives

1. **Read the identity again at cleanup time.** Rejected: the second read can describe a replacement, and the removal would delete it.
2. **Remove by path with no identity.** Rejected: it can delete a directory that the call did not create.
3. **Keep the directory and record the limit only.** Rejected: a step after the identity read can fail, and a checked removal is then possible.
4. **Call the reviewer removal with no identity check.** Rejected: it deletes a directory that replaced the folder.

## Authors

Andro Marces

## Links

- [Issue #2831: Remove a turn or reviewer scratch directory when a later setup step fails](https://github.com/andromarces/agent-loops/issues/2831)
- [PR #2835](https://github.com/andromarces/agent-loops/pull/2835)
- [ADR 0042: Remove the reviewer scratch folder in the runtime](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md)
- [ADR 0047: Give each Codex turn a private temporary directory](0047-give-each-codex-turn-a-private-temporary-directory.md)
- [ADR 0068: Give the turn of every adapter a private temporary directory](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md)
- [ADR 0069: Mark the turn directories that any agent-loop process registered](0069-mark-the-turn-directories-that-any-agent-loop-process-registered.md)
- [ADR 0095: Report inherited temporary directory names as diagnostics, not open items](0095-report-inherited-tmpdir-names-as-diagnostics-not-open-items.md)
- [ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md)
- Implementation:
  - Source: `src/lib/turn-tmpdir.mjs`, `src/lib/turn-tmpdir-registry.mjs`, `src/lib/reviewer-scratch.mjs`
  - Tests: `tests/lib/turn-tmpdir.setup-failure.test.mjs`, `tests/lib/reviewer-scratch.warnings.test.mjs`, `tests/child-turn.reviewer-scratch.test.mjs`
- [ADR Index](README.md)
