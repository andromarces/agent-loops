# 0370. Resume a killed batch loop with a proven interrupted worker turn

## Status

accepted

## Supersedes

This ADR partially supersedes the following decisions. Every part that this section does not name stays in force.

- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md), decision 11: the rule that another pull request or remote head is `needs-owner`. The replaced case is a head that is an ancestor of the local head of a proven loop.
- ADR 0106, alternative 10, owner decision 3, and the matching consequence: the rejection of a transcript write between steps, only at worker turn boundaries.
- [ADR 0121](0121-mix-issue-pull-request-and-task-items-in-one-batch.md), decision 4: the rule that only a head in the transcript can move. The killed worker turn of a proven loop can have pushed the new head.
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

1. **Write the transcript at the worker boundaries.** The headless run writes the transcript after a `run_worker` action and before the worker CLI starts. It writes again after the worker `result` event and before the next orchestrator turn. Both writes are awaited, and a failed write only warns. A transcript inside the work tree gets neither write, so the mutation checks keep their input.
2. **Prove the interrupted turn at reconciliation.** The proof reads the checkpoint and the supplied transcript, and it adds no checkpoint field. The attempt records no exit code. The recorded process is gone, and a reused pid with another start time counts as gone. The transcript names the recorded work tree, and it holds one segment for each attempt. The last segment ends with a `run_worker` action that no worker result and no later action follow.
3. **Keep the recorded history.** The head equals or descends from the recorded base commit and from the last head that the loop recorded. A pull request item uses its recorded pull request head as the base. The work tree identity and branch checks do not change. A missing, unreadable, or failed value proves nothing.
4. **Resume the proven work.** A proven loop resumes with staged, unstaged, and untracked edits, an unfinished merge, and local commits. Its open pull request head and its remote head can trail the local head. A pull request item in a work mode accepts a moved head between the recorded head and the local head. A diverged head, a closed or merged pull request, a fork, and another base branch keep their results.
5. **Keep the other rules.** A `review-only` item, a foreign item, and a loop with another kept-edits record get no proof. A killed attempt with no proof and a dirty work tree is `needs-owner` when the transcript is supplied. A call with no transcript keeps its earlier result.
6. **Tell the worker, and check the claim.** Each proven resume passes one `--worker-note` about the interrupted turn, even with a clean work tree. The claim check of ADR 0299 decision 6 applies before the launch and before the spawn. The continuation keeps the recorded pid, so a stop before the next child keeps the proof.
7. **Change no Git state.** Reconciliation does not commit, stash, clean, reset, or push. A resume with nothing to change writes no store record.
8. **Name the manual step.** When a `resume` answer needs a manual step first, the decision stores it in `step`. The `reason` text does not change. The notification ends with the step, and `batch status` and the `status` view show it. The recommended option does not change.

## Consequences

- A hard kill during a worker turn no longer needs the owner, when the transcript is outside the work tree.
- The proof covers the state of the work tree at resume. It cannot separate an edit that another process made after the kill.
- An agent process can outlive a killed headless parent and still write the work tree. The `--continue-from` guard reads only Claude session ids from command lines. This change adds no process scan.
- A failed second write leaves the worker turn open on disk. A kill in a later turn of that attempt then reads as a killed worker turn.
- A second kill before the resumed attempt starts a worker turn keeps the `needs-owner` result. The edits stay in the work tree.
- A kill before the checkpoint holds the pid, or before the first write of the attempt, proves nothing.
- The notification text has a 500-character bound, so a long step can be cut there. `batch status` holds the full step.

## Alternatives

1. **Write the transcript at every step.** Not taken. The proof needs only the worker boundaries.
2. **Record a turn flag in the checkpoint.** Not taken. The transcript already records the turn, and a second record can disagree with it.
3. **Relax the clean-tree rule for every loop with an attempt.** Not taken. A stop can leave a work tree that is not the loop's own state.
4. **Commit or stash the leftover work before the resume.** Not taken. The batch does not change the work tree to make a state fit.
5. **Put the step in the reason text.** Not taken. A decision is reused and compared by its reason.
6. **Recommend `abandon` for a missing or changed work tree.** Not taken. The owner can restore the work tree, and then `resume` works.

## Authors

Andro Marces

## Links

- [Issue #2665](https://github.com/andromarces/agent-loops/issues/2665)
- [Pull request #2680](https://github.com/andromarces/agent-loops/pull/2680)
- [ADR 0027: Save the session id of an in-tree transcript outside the work tree](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md)
- [ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md)
- Code:
  - Proof and reconciliation: `interruptedTurn` and `reconcileLoop` in `src/batch/reconcile.mjs`
  - Continuation and claim check: `continueLoop` in `src/batch/supervisor.mjs`
  - Boundary writes: `writeAtWorkerBoundary` in `src/lib/transcript.mjs` and `onWorkerBoundary` in `src/runtime.mjs`
  - Worker note: `INTERRUPTED_TURN_RULE` in `src/batch/worker.mjs`
  - Manual step: `resumeStepOf` in `src/batch/decisions.mjs`
- Docs: `docs/reference/batch.md`, `docs/orchestrator/batch-runs.md`, and `docs/reference/usage.md`
- Tests: `tests/batch/reconcile.test.mjs`, `tests/batch/supervisor.recovery.test.mjs`, `tests/batch/decisions.test.mjs`, and `tests/cli.session-persist.test.mjs`
- [ADR Index](README.md)
