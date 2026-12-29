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

1. **Record a baseline after a reviewer turn with a report and the positive proof of decision 13.** An empty list keeps the earlier one. The baseline holds the CLI kind, the session id, the work tree root, and the head. Each dirty path holds its work tree mode and blob id, its staged entry, and its byte hash. The baseline holds no file content.
2. **Record only a reviewed state.** A turn that fails, times out, or is canceled removes the record. So does a detected compaction, a compaction check that could not complete, a replaced conversation, a state that is not exact, or a null report. None of these turns records a baseline or an answer. A completed turn with a valid report counts as a review of its state, on the present rule too.
3. **Keep one record for each session.** The record sits in the session record directory of [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md), named by a digest of the CLI kind and session id. It must be a regular file of the user, at most 16 MiB, and no age prunes it. One guard runs before each read, removal, emptying, and write. A record inside the work tree gets none of them, and no symbolic link is read or written through. That tree is the root that the compare returned. Without one, it is the nearest directory with a `.git` entry from the real `--cwd` upward, else `--cwd`.
4. **Bind the record to the last reviewer turn.** The role state and the transcript reviewer role hold `reviewedMark`, the record digest and the prompt byte sum. The digest refuses a record that a later turn replaced. The byte sum, which every reviewer turn raises ([ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)), refuses a state that another version advanced. An older mark can match when the session last reviewed the same content, and the list is then correct.
5. **Keep the record while the list is empty.** Such a turn writes and removes nothing, except for a new session id or a fresh session (decision 13). Another turn removes the record before the CLI starts, and a completed turn writes a baseline or an answer. A failed removal empties the file, and an empty record is malformed. A failed removal or write logs one warning and never fails the turn.
6. **Compare content.** The candidates are the paths dirty at the review, dirty now, or different between the two heads. A path is listed when its staged entry, its bytes, or its mode differs. The blob id decides where a byte hash is absent. A path is named deleted only when the disk holds no file there. A rename names both paths.
7. **Compare the staged entry with no exception.** A stage, an unstage, and a commit of content that was not staged at the review each list the path. A commit of content that was staged at the review changes neither the entry nor the bytes, so it lists nothing. One more read of a file is safe, and a missed change is not.
8. **Accept exact hashes only.** An object id has the length of the repository object format, and a byte hash has 64 characters. Any other value makes the whole baseline malformed. A turn reads the root once, and the compare starts at most three more Git processes, never one per file.
9. **Keep the present rule when no list exists.** This covers an absent, unreadable, mismatched, or malformed record, an answer, and another session, CLI, or work tree. It also covers a failed Git read, more than 100 listed files, and a repository with no commit.
10. **Replace the re-read text.** The resumed turn lists the files, or states that no file changed. The reviewer reads those files again, and each assessed file that its session no longer holds.
11. **Replace a second test run.** A `--test-cmd` run does that only when it passed, changed no file, and saw no later change. Each dirty file mode must be equal before the command, after it, and at the review. No run is replaced while the required-check status has no readable source, because that rule orders a full suite or every check.
12. **Keep the cancel contract of [ADR 0036](0036-bound-every-snapshot-path-read-and-end-the-evidence-snapshot-on-a-second-cancel.md).** The guard starts no Git process. Each added Git process takes the cancel signal of the turn, and none starts after a cancel. The record step runs before the last cancel check, and an already canceled turn records nothing. A cancel during that step removes the record and drops the mark that the step set.
13. **Require positive proof for a baseline.** A missing record is the safe state, so no fact about a null report has to survive. A turn that starts its session and completes with a report on an exact state records a baseline. A resumed turn is proven when the loaded mark matches the record, and that record has the shape of a baseline or an answer. A proven turn that completes with a report records a baseline, or writes nothing after an empty list.

    A session starts on its first turn. The runtime also starts a fresh one inside a turn, for a missing session, a context limit, or the prompt-byte bound ([ADR 0016](0016-resume-a-failed-first-turn-with-a-fallback.md)). The runtime removes the record of the dropped session before the fresh one starts, so an older state of it has no proof. The turn records a baseline for the new session id. A compaction in the dropped attempt does not count against the fresh session. A conversation that the CLI replaced by itself on a resume is different, and its turn records nothing.

    A resumed turn that is not proven uses the present rule. When it completes with a report on an exact state, it records an answer, which holds a new random value. Its mark names that record, so only a turn that loads this mark is proven by it. This covers an absent, unreadable, malformed, empty, or mismatched record, an older transcript, and a state that `main` wrote. It also covers the turn after a null report, which removed the record and recorded nothing.

    After a break, two completed turns use the present rule before the list comes back. The first records the answer, and the second records the baseline. The turn after a null report can be a report-only turn, which reads no file, so it records no baseline. A lost save or record repeats the present rule.

## Limits

The list follows the changes that Git reports. A stale-list defect is a path that a list leaves out, although its content differs from what the session last held. That content is what Git shows: staged, unstaged, untracked, and mode. The rule covers completed, failed, canceled, and killed turns. These four cases are excluded:

- A change that `git status` does not report. A clean filter or a sparse checkout can hide a change of a clean tracked file. Git shows no change.
- A hard kill during a turn that also had an external edit that was later reverted. Only a write on each unchanged turn could detect it.
- A run of an older version followed by a continuation from a transcript older than that run. Only a write on each unchanged turn could detect it.
- A record that the file system lets the runtime neither remove nor empty. No store action is possible.

## Consequences

- A resumed reviewer reads fewer files again, so its session grows more slowly.
- A plain stage, an unstage, or a commit of unstaged content makes the reviewer read that file again.
- A failed removal empties the record, so the next turn uses the present rule.
- A lost record gives the present rule. A temporary directory cleanup, or another temporary directory for a later process, loses it.
- After a failed, canceled, compacted, or null-report turn, or a replaced conversation, two completed turns use the present rule.
- The records of ended sessions stay until the temporary directory cleanup of the system.
- Live model behavior is unverified until the run in issue #710.

## Alternatives

1. **Compare `git status` only.** Not taken. It misses a second edit of a dirty file and lists a commit of staged content.
2. **Store the file contents.** Not taken. Hashes answer the question and hold no content.
3. **Keep the baseline in the role state and the transcript.** Not taken. An old copy can outlive the session state, and a headless run then needs a write before the turn.
4. **Bind the record to a turn entry.** Not taken. An unchanged turn would then need a record write.
5. **Track the files that each turn read.** Not taken. The runtime does not see the reads of every CLI.
6. **Let the reviewer compare the files itself.** Not taken. The reviewer cannot read the earlier state.
7. **Keep an exception for a plain stage or commit.** Not taken. The runtime would need a note of each moved entry, and an older transcript or a killed turn would lack it.
8. **Keep a marker for a null report.** Not taken. A failed write, read, removal, or save can lose it, and a report-only turn then records a baseline.
9. **Record a baseline on each completed turn.** Not taken. A turn after a lost fact cannot be told from a turn that reviewed the changes.
10. **Treat each new session id as a fresh session.** Not taken. A conversation that the CLI replaced also has a new id, and it must record nothing.

## Authors

Andro Marces

## Links

- [Issue #2722](https://github.com/andromarces/agent-loops/issues/2722)
- [Issue #2716](https://github.com/andromarces/agent-loops/issues/2716)
- [PR #2779](https://github.com/andromarces/agent-loops/pull/2779)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [ADR Index](README.md)
- Code: `src/lib/reviewed-files.mjs`, `src/lib/reviewed-turn.mjs`, `src/lib/session-record.mjs`, `src/lib/test-cmd.mjs`, `src/child-turn.mjs`, and `src/prompts/reviewer.mjs`
- Tests: `tests/lib/reviewed-files.test.mjs`, `tests/lib/reviewed-turn.test.mjs`, `tests/child-turn.reviewed-files.test.mjs`, `tests/role/dispatch.reviewed-files.test.mjs`, and `tests/cli.reviewed-files.test.mjs`
