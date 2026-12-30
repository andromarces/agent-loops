# 0428. Remove the scratch directory of a failed setup only by a known identity

## Status

accepted

## Date

2026-12-30

## Supersedes

This ADR partially supersedes two ADRs. Every part that this list does not name stays in force.

- [ADR 0042: Remove the reviewer scratch folder in the runtime](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md): decision 3, the removal time. It places the removal after the after-snapshot. A failed setup does its removal before the before-snapshot.
- [ADR 0047: Give each Codex turn a private temporary directory](0047-give-each-codex-turn-a-private-temporary-directory.md): decision 5, the removal time, and decision 6, the helper bound. A failed setup does its removal before the turn. The helper gets the part of the 30 s that the parent lookup left.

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
2. When the identity was not read, or the turn entry is not a directory, the runtime does not delete the created directory. It logs a warn line with the path of a directory that stays.
3. The turn directory is removed by the helper of [ADR 0047](0047-give-each-codex-turn-a-private-temporary-directory.md). A failed setup drops the name from the name set and tries to remove any [ADR 0069](0069-mark-the-turn-directories-that-any-agent-loop-process-registered.md) registration, as a normal removal does. A registry failure warns and does not replace the setup failure.
4. The link checks of [ADR 0042](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md) apply first. Then the runtime deletes the reviewer folder only when the entry is a directory with the device and inode read after `mkdir`. Inode 0 matches nothing. An absent folder or a link is not deleted.
5. A reviewer folder that exists before the call fails the setup. The runtime does not write into it or remove it.
6. A failed removal warns. It does not replace the setup failure and does not fail the turn.
7. In a failed setup, the parent lookup and the helper of a turn directory share the removal bound.

## Consequences

- A directory with no known identity stays on the host until a person or the system removes it.
- A replacement between the creation and the identity read is recorded as the created directory.
- The reviewer folder check and its recursive delete are separate calls, so a swap between them is not prevented.
- A file system that reports inode 0 keeps the directory of a failed setup.
- A file system can reuse an inode number. A replacement with the recorded numbers then passes the check.
- A successful removal of a reviewer folder also tries to remove an empty `rev` and `.agent-loop` folder. A failed setup that passes the link checks also tries this when it attempts no delete. A failure there is silent.
- The removal of a registry mark has no time bound, in a failed setup and in a normal removal.
- The reviewer cleanup of a failed setup has no time bound.
- A failed mark removal warns and leaves the mark. Only a later turn directory with the same name overwrites it and tries to remove it.
- A report reads the mark. It adds `registered/` only to a directory with that name and the recorded device and inode.
- A `mkdir` that fails can leave parent folders. This decision covers only the steps after a creation that succeeds.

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
- [ADR 0069: Mark the turn directories that any agent-loop process registered](0069-mark-the-turn-directories-that-any-agent-loop-process-registered.md)
- Implementation:
  - Source: `src/lib/turn-tmpdir.mjs`, `src/lib/turn-tmpdir-registry.mjs`, `src/lib/reviewer-scratch.mjs`
  - Tests: `tests/lib/turn-tmpdir.setup-failure.test.mjs`, `tests/lib/reviewer-scratch.warnings.test.mjs`, `tests/child-turn.reviewer-scratch.test.mjs`
- [ADR Index](README.md)
