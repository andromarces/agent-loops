# 0416. Read again only the changed files on a resumed reviewer turn

## Status

accepted

Partially supersedes [ADR 0193](0193-re-read-each-assessed-file-on-a-resumed-reviewer-turn.md): decision 2 and the two Consequences bullets on reading and testing again.
They are replaced only on a resumed turn that has a list of changed files.

Partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md): decisions 3 and 4, as far as each resumed reviewer turn carries the re-read rule.
A turn with a list carries the list rule in place of it.

Partially supersedes [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md): decision 4 and alternative 2.
The replaced part is the rule of no write before a resumed headless turn, only for the reviewer turn of decision 7 below.

Partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md): alternative 10, owner decision 3, and the matching consequence.
The replaced part is the rejection of a transcript write between steps, only before the reviewer turn of decision 7 below.

Every other part of each ADR stays in force.

## Date

2026-12-29

## Context

A resumed reviewer read every assessed file again on each turn. Most files do not change between two reviews. Each repeated read stays in the session.

The runtime can name the files that changed, because it reads the Git state around each reviewer turn. [ADR 0383](0383-refresh-the-rules-and-init-task-after-a-cli-compaction.md) gives the compaction signal.

## Decision

1. **Record a baseline after a completed reviewer turn.** The baseline holds the CLI kind, the session id, the work tree root, and the head. It also holds each dirty path with its Git modes and blob ids, and the hash of its bytes. It holds no file content.
2. **Record only an exact state of one conversation.** A turn that fails, times out, or is canceled leaves no baseline. So does a turn with a detected compaction, a replaced conversation, or a state that is not exact.
3. **Compare content.** The candidates are the paths dirty at the review, dirty now, or different between the two heads. A path is listed when its bytes or filtered blob id, its mode, or a new staged version differ. A deletion is named as deleted, and a rename names both paths.
4. **Apply the Git filters.** Blob ids come from `git hash-object`, so line-ending and clean filters apply. A path with unchanged bytes and mode is not listed. Each turn starts at most three extra Git processes, never one per file.
5. **Keep the present rule when no list exists.** This covers an absent or malformed baseline, another session, CLI, or work tree, and a failed Git read. It also covers more than 100 listed files and a repository with no commit.
6. **Replace the re-read text.** The resumed turn lists the files, or states that no file changed. The reviewer reads those files again, and each assessed file that its session no longer holds.
   A `--test-cmd` run that passed, changed nothing, and saw no later change replaces a second run of the same tests.
7. **Persist the baseline with the session.** The role state and the transcript reviewer role hold it. `role dispatch` removes it in the write that precedes the turn. A headless run writes the transcript before a reviewer turn whose state differs from the baseline. An unchanged baseline adds no write.
8. **Keep no baseline in an in-tree transcript.** Such a transcript takes no write during a run, so a killed run can leave an earlier one.

## Consequences

- A resumed reviewer reads fewer files again, so its session grows more slowly.
- A continuation from an in-tree transcript uses the present rule on its first reviewer turn.
- A failed pre-turn transcript write only warns. The file then keeps the earlier baseline.
- A continuation from an older transcript of one session can list too little. Continue from the latest transcript.
- Live model behavior is unverified until the run in issue #710.

## Alternatives

1. **Compare `git status` only.** Not taken. It misses a second edit of a dirty file and lists a commit of reviewed content.
2. **Store the file contents.** Not taken. Hashes answer the question and hold no content.
3. **Keep the baseline in its own file for each session.** Not taken. It adds a store, its cleanup, and its validation.
4. **Let the reviewer compare the files itself.** Not taken. The reviewer cannot read the earlier state.

## Authors

Andro Marces

## Links

- [Issue #2722](https://github.com/andromarces/agent-loops/issues/2722)
- [Issue #2716](https://github.com/andromarces/agent-loops/issues/2716)
- [PR #2779](https://github.com/andromarces/agent-loops/pull/2779)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [ADR Index](README.md)
- Code: `src/lib/reviewed-files.mjs`, `src/child-turn.mjs`, and `src/prompts/reviewer.mjs`
- Tests: `tests/lib/reviewed-files.test.mjs`, `tests/child-turn.reviewed-files.test.mjs`, `tests/role/dispatch.reviewed-files.test.mjs`, and `tests/cli.reviewed-files.test.mjs`
