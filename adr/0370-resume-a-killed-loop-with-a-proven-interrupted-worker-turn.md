# 0370. Resume a killed batch loop with a proven interrupted worker turn

## Status

partially-superseded

- Replaced by [ADR 0371: Check for a held Claude session before every resumed batch attempt](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md) (decision 9 and the matching consequence for every resumed attempt).
- Replaced by [ADR 0379: Shorten batch decision temp names](0379-shorten-batch-decision-temp-names.md): the consequence about the 128-character batch id and longest item key decision file limit.
- In force: decisions 1 to 8, 10 to 14, all alternatives, and the other consequences.

## Superseded by

[ADR 0371: Check for a held Claude session before every resumed batch attempt](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md) partially supersedes this ADR. It moves the held-session check to every resumed attempt.

[ADR 0379: Shorten batch decision temp names](0379-shorten-batch-decision-temp-names.md) partially supersedes this ADR.
The replaced part is the consequence that a 128-character batch id with the longest item key gives a decision file that the store cannot write.
Every other decision, consequence, and alternative stays in force.

## Supersedes

This ADR partially supersedes the following decisions. Every part that this section does not name stays in force.

- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md), decision 11: the rule that another pull request or remote head is `needs-owner`. The replaced case is a head that is an ancestor of the local head of a proven loop.
- ADR 0106, alternative 10, owner decision 3, and the matching consequence: the rejection of a transcript write between steps, only at worker turn boundaries.
- [ADR 0110](0110-release-batch-slots-on-owner-decisions.md), decision 1 and owner decision 1: the recommendation of `resume`, only for a stop that no manual step passes. Both options stay listed.
- [ADR 0121](0121-mix-issue-pull-request-and-task-items-in-one-batch.md), decision 4: the rule that only a head in the transcript can move. The killed worker turn of a proven loop can have pushed the new head. It also replaces the two-head reason where decision 4 here names a failed proof instead.
- [ADR 0229](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md): decision 2, its matching consequence, and alternative 3. The replaced part is the clean-tree rule for a crash, only for a proven loop.
- [ADR 0299](0299-keep-the-edits-of-a-refused-worker-turn.md): decision 2, its matching consequence, and alternative 2. The replaced part is the refusal of a dirty work tree without the flag, only for a proven loop. A proven loop also gets a tag and the claim check on a path that resumed before.
- [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md): decision 4 and alternative 2. The replaced part is the rule of no write before a turn, only for a worker turn.

## Date

2026-12-27

## Context

Issue #2665 asks that `batch resume` continue a loop after a hard kill during a worker turn. Such a kill can leave uncommitted edits, local commits, and an unfinished merge. Reconciliation stopped the loop as `needs-owner`, and each `resume` answer stopped it again.

ADR 0229 alternative 3 and ADR 0299 alternative 2 refused a relaxation for a crash. Nothing named the turn that kept the edits. The headless transcript can name that turn, because it records each orchestrator action and each worker result.

The transcript was stale during a worker turn. The headless run wrote it at the end of the run, and at a few session events.

## Decision

1. **Write the transcript at the worker boundaries.** The headless run writes the transcript after a `run_worker` action and before the worker CLI starts. It writes again directly after the worker `result` event, before the pull request lookup. When that lookup adds a `pr-declared` or `pr-undeclared` event, the run writes once more. Every write is awaited, and a failed write only warns. A transcript inside the work tree gets none of these writes, so the mutation checks keep their input.
2. **Prove the interrupted turn at reconciliation.** The proof reads the checkpoint and the supplied transcript, and it adds no checkpoint field. The attempt records no exit code. The recorded process is gone, and a reused pid with another start time counts as gone. The transcript names the recorded work tree, and it holds one segment for each attempt. The last segment ends with a `run_worker` action that no worker result and no later action follow.
3. **Refuse a malformed transcript.** The proof fails on an `error` value that is not a string or null. It fails on a recorded worker or reviewer head that is present and is not a full SHA. It fails on a `run_worker` action that the action validator refuses. An absent head is allowed.
4. **Keep the recorded history.** The head equals or descends from the recorded base commit and from the last head that the loop recorded. A pull request item uses its recorded pull request head as the base. The work tree identity and branch checks do not change. A missing, unreadable, or failed value proves nothing. A moved head stop names this failed proof, if the current head sits between the frozen and local heads.
5. **Resume the proven work.** A proven loop resumes with staged, unstaged, and untracked edits, an unfinished merge, local commits, and trailing open pull request and remote heads. When the loop records a pull request, declared or undeclared, another open number makes the turn unproven for the whole reconciliation. A clean tree keeps its earlier result, and on a dirty tree a stop replaces a resume, not an existing `succeeded` result. A pull request item in a work mode accepts a moved head between the recorded head and the local head. A diverged head, a closed or merged pull request, a fork, and another base branch keep their results.
6. **Read the status before a proven resume.** Each proven resume needs a successful `git status --untracked-files=all` read. A failed or timed-out read is `needs-owner`.
7. **Keep the other rules.** A `review-only` item and a foreign item are unproven, and a loop with another kept-edits record is outside this rule. A supplied transcript with no proof turns a resume over a dirty work tree into `needs-owner`, and keeps a `succeeded` result. A call with no transcript keeps its earlier result.
8. **Tell the worker, and check the claim.** Each proven resume passes one `--worker-note` about the interrupted turn, even with a clean work tree. The claim check of ADR 0299 decision 6 applies before the launch and before the spawn. The continuation keeps the recorded pid, so a stop before the next child keeps the proof.
9. **Check the held session before the attempt.** A hard kill can leave the agent CLI alive. The child of a resumed attempt refuses that session, ends the loop as `failed`, and releases the claim. The supervisor therefore runs the same check on the transcript roles first. A live holder, or a check that cannot run, is `needs-owner`, and no attempt is spent. The child keeps its own guard.

   Note, 2026-12-29 (issue #2796): the claim releases in this decision and in alternative 8 are requests. `releaseOwnClaim` in `src/batch/store.mjs` can keep the claim, as the [note in ADR 0106](0106-foreground-batch-scheduling.md) states.

10. **Change no local Git state.** Reconciliation still fetches into the remote-tracking ref. It changes no local branch, index, or work tree file, and it pushes nothing. A resume with nothing to change writes no store record.
11. **Render the decision step.** One function of the reason, the loop checkpoint, and the decision evidence gives the step. Each view calls it when it renders, so a decision stores no step and an earlier decision shows one too. It covers each reason of reconciliation, work tree verification, the claim checks, and the held-session stop. The `reason` text of an earlier rule does not change, and the new last-head reason names the commit. An earlier stored decision keeps `recommended: resume` in its file, each view renders the derived recommendation, and `batch answer` accepts each listed option.
12. **State the target, not a script.** A step names the state that `resume` needs, with the path, branch, commit, or pull request number. It holds a command only when that command cannot lose work: a status read, a GitHub read, or a pull request head fetch. No step rewrites a shared branch. A claim read error keeps `resume`, and the decision evidence tells it from a missing claim.
13. **Recommend `abandon` only where no state can pass.** An entry recommends it only when no state that gives its reason can pass after a manual step. Each other step names the state that passes and says when to answer `abandon`. No step merges a fork pull request, so a fork stop recommends `abandon`. So does a moved head of an item with no full frozen head. So do a claim stop of a proven killed turn, and a checkpoint with no work tree path.
14. **Bound and redact the notification.** Each step and the notification reason pass the redaction of stored and shown text. The answer command stays whole inside the 500-character bound. The head, the option list, the reason, and the step are shortened around it. The head and the option list stay whole while the reason and the step have room for 80 characters.

## Consequences

- A hard kill during a worker turn no longer needs the owner, when the transcript is outside the work tree.
- The proof covers the state of the work tree at resume. It cannot separate an edit that another process made after the kill.
- The task issue read runs between the worker turn and its `result` event. No other role ran by then, so an edit in that window is an edit of that worker turn.
- A disk that fails a boundary write is a limit. The disk then keeps the earlier state, and a kill in a later turn can read as a killed worker turn.
- The held-session check reads only Claude session ids from command lines, as ADR 0032 does. Another live agent process can still write the work tree. This change adds no other process scan.
- Only a loop whose transcript holds a Claude session id reads the process table. An unreadable table then stops its proven resume.
- A second kill before the resumed attempt starts a worker turn keeps the `needs-owner` result. The edits stay in the work tree.
- A kill before the checkpoint holds the pid, or before the first write of the attempt, proves nothing.
- A notification can show shortened text. `batch status` holds the reason and the step in full.
- A step is not a full Git tutorial, and a reason of another source has no step.
- The checkpoint does not hold every GitHub state. A step states the target, and some steps name `abandon` as the fallback.
- A 128-character batch id with the longest item key gives a decision file that the store cannot write. That limit is earlier than this change.

## Alternatives

1. **Write the transcript at every step.** Not taken. The proof needs only the worker boundaries.
2. **Record a turn flag in the checkpoint.** Not taken. The transcript already records the turn, and a second record can disagree with it.
3. **Relax the clean-tree rule for every loop with an attempt.** Not taken. A stop can leave a work tree that is not the loop's own state.
4. **Commit or stash the leftover work before the resume.** Not taken. The batch does not change the work tree to make a state fit.
5. **Put the step in the reason text.** Not taken. A decision is reused and compared by its reason.
6. **Store the step in the decision.** Not taken. A decision of an earlier version then has no step.
7. **Recommend `abandon` for a missing or changed work tree.** Not taken. The owner can restore the work tree, and then `resume` works.
8. **Let the child guard alone refuse a held session.** Not taken. That refusal releases the claim, so no later `resume` can retry the loop.
9. **Continue after an unreadable process table.** Not taken. The child can then read the table, refuse the session, and end the loop.
10. **Give a Git script in each step.** Not taken. A script can lose work, or fail from a state that gives the same reason.

## Authors

Andro Marces

## Links

- [Issue #2665](https://github.com/andromarces/agent-loops/issues/2665)
- [Pull request #2680](https://github.com/andromarces/agent-loops/pull/2680)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0031: Refuse --continue-from and --resume-interrupted while a live process holds a Claude session](0031-refuse-continue-from-and-resume-interrupted-while-a-live-process-holds-a-claude-session.md)
- [ADR 0032: Detect a live session holder on interactive init, keep the headless gap](0032-detect-a-live-session-holder-on-interactive-init.md)
- [ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md)
- [ADR 0379: Shorten batch decision temp names](0379-shorten-batch-decision-temp-names.md)
- Code:
  - Proof and reconciliation: `interruptedTurn` and `reconcileLoop` in `src/batch/reconcile.mjs`
  - Continuation and claim check: `continueLoop` in `src/batch/supervisor.mjs`
  - Held-session stop: `heldSessionStop` in `src/batch/supervisor.mjs` and `startChild` in `src/batch/launch.mjs`
  - Boundary writes: `writeAtWorkerBoundary` in `src/lib/transcript.mjs` and `onWorkerBoundary` in `src/runtime.mjs`
  - Worker note: `INTERRUPTED_TURN_RULE` in `src/batch/worker.mjs`
  - Decision step, recommendation, and notification text: `resumeAdviceOf` and `decisionNoticeText` in `src/batch/decisions.mjs`
- Docs: `docs/reference/batch.md`, `docs/orchestrator/batch-runs.md`, and `docs/reference/usage.md`
- Tests: `tests/batch/reconcile.test.mjs`, `tests/batch/supervisor.recovery.test.mjs`, `tests/batch/supervisor.outcomes.test.mjs`, `tests/batch/decisions.test.mjs`, `tests/batch/status.test.mjs`, `tests/runtime.declare-pr.test.mjs`, and `tests/cli.session-persist.test.mjs`
- [ADR Index](README.md)
