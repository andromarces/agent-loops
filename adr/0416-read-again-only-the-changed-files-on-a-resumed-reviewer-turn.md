# 0416. Read again only the changed files on a resumed reviewer turn

## Status

accepted

Partially supersedes [ADR 0193](0193-re-read-each-assessed-file-on-a-resumed-reviewer-turn.md): decision 2 and the two Consequences bullets on reading and testing again.
They are replaced only on a resumed turn that has a list of changed files.

Partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md): decisions 3 and 4, as far as each resumed reviewer turn carries the re-read rule.
A turn with a list carries the list rule in place of it.

Every other part of each ADR stays in force.

## Date

2026-12-29

## Context

A resumed reviewer read every assessed file again on each turn. Most files do not change between two reviews. Each repeated read stays in the session.

The runtime can name the files that changed, because it reads the Git state around each reviewer turn. [ADR 0383](0383-refresh-the-rules-and-init-task-after-a-cli-compaction.md) gives the compaction signal.

## Decision

1. **Record a baseline after a completed reviewer turn with a report.** An empty list keeps the earlier one. The baseline holds the CLI kind, the session id, the work tree root, and the head. Each dirty path holds its Git modes, blob ids, and byte hash. It also marks a staged version that differs from the work tree. The baseline holds no file content.
2. **Record only a reviewed state.** A turn that fails, times out, or is canceled removes the record. So does a detected compaction, a replaced conversation, a state that is not exact, or a null report. The turn after a null report records no baseline, because it can be a report-only turn. A completed turn with a valid report counts as a review of its state, on the present rule too.
3. **Keep one record for each session.** The record sits in the session record directory of [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md), named by a digest of the CLI kind and session id. It must be a regular file of the user, at most 16 MiB. No age prunes it. One guard runs before each read, removal, emptying, and write. A record inside the work tree gets none of them, and no symbolic link is read or written through.
4. **Bind the record to the last reviewer turn.** The role state and the transcript reviewer role hold `reviewedMark`, the record digest and the prompt byte sum. The digest refuses a record that a later turn replaced. The byte sum, which every reviewer turn raises ([ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)), refuses a state that another version advanced. An older mark can match when the session last reviewed the same content. The list is then correct, except in the open case under Limits.
5. **Keep the record while the list is empty.** Such a turn writes and removes nothing, and its mark names the entries whose staged entry moved. Another turn removes the record before the CLI starts, and a completed turn writes a new one. A failed removal empties the file, and an empty record is malformed. A failed removal or write logs one warning and never fails the turn.
6. **Compare content.** The candidates are the paths dirty at the review, dirty now, or different between the two heads. A path is listed when its bytes or mode differ, or its blob id where a byte hash is absent. A changed staged entry is also listed. A path is named deleted only when the disk holds no file there. A rename names both paths.
7. **Limit the staged exception.** A plain stage or commit of the reviewed work tree content is not listed, when no separate staged version existed. A new staged deletion is always listed. A later unstage of a moved entry is listed, because the mark names it.
8. **Accept exact hashes only.** An object id has the length of the repository object format, and a byte hash has 64 characters. Any other value makes the whole baseline malformed. A turn reads the root once, and the compare starts at most three more Git processes, never one per file.
9. **Keep the present rule when no list exists.** This covers an absent, unreadable, mismatched, or malformed record, and another session, CLI, or work tree. It also covers a failed Git read, more than 100 listed files, and a repository with no commit.
10. **Replace the re-read text.** The resumed turn lists the files, or states that no file changed. The reviewer reads those files again, and each assessed file that its session no longer holds.
11. **Replace a second test run.** A `--test-cmd` run does that only when it passed, changed no file, and saw no later change. Each dirty file mode must be equal before the command, after it, and at the review. No run is replaced while the required-check status has no readable source, because that rule orders a full suite or every check.

## Limits

The list follows the changes that Git reports. A stale-list defect is a path that a list leaves out, although its content differs from what the session last held. That content is what Git shows: staged, unstaged, untracked, and mode. The rule covers completed, failed, canceled, and killed turns. These four cases are excluded:

- A change that `git status` does not report. A clean filter or a sparse checkout can hide a change of a clean tracked file. Git shows no change.
- A hard kill during a turn that also had an external edit that was later reverted. Only a write on each unchanged turn could detect it.
- A run of an older version followed by a continuation from a transcript older than that run. Only a write on each unchanged turn could detect it.
- A record that the file system lets the runtime neither remove nor empty. No store action is possible.

One more case stays open. A stage or commit that keeps the record is named only by the mark of a completed turn. An older transcript or a killed turn lacks that name. A later unstage of that entry is then not listed. Closing it needs a record write on that stage or commit, which decision 5 rules out.

## Consequences

- A resumed reviewer reads fewer files again, so its session grows more slowly.
- A failed removal empties the record, so the next turn uses the present rule.
- A lost record gives the present rule. A temporary directory cleanup, or another temporary directory for a later process, loses it.
- The records of ended sessions stay until the temporary directory cleanup of the system.
- Live model behavior is unverified until the run in issue #710.

## Alternatives

1. **Compare `git status` only.** Not taken. It misses a second edit of a dirty file and lists a commit of reviewed content.
2. **Store the file contents.** Not taken. Hashes answer the question and hold no content.
3. **Keep the baseline in the role state and the transcript.** Not taken. An old copy can outlive the session state, and a headless run then needs a write before the turn.
4. **Bind the record to a turn entry.** Not taken. An unchanged turn would then need a record write.
5. **Track the files that each turn read.** Not taken. The runtime does not see the reads of every CLI.
6. **Let the reviewer compare the files itself.** Not taken. The reviewer cannot read the earlier state.
7. **Write a new record on each stage or commit.** Not taken. An empty list must cause no write.

## Authors

Andro Marces

## Links

- [Issue #2722](https://github.com/andromarces/agent-loops/issues/2722)
- [Issue #2716](https://github.com/andromarces/agent-loops/issues/2716)
- [PR #2779](https://github.com/andromarces/agent-loops/pull/2779)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [ADR Index](README.md)
- Code: `src/lib/reviewed-files.mjs`, `src/lib/reviewed-turn.mjs`, `src/lib/session-record.mjs`, `src/lib/test-cmd.mjs`, `src/child-turn.mjs`, and `src/prompts/reviewer.mjs`
- Tests: `tests/lib/reviewed-files.test.mjs`, `tests/child-turn.reviewed-files.test.mjs`, `tests/role/dispatch.reviewed-files.test.mjs`, and `tests/cli.reviewed-files.test.mjs`
