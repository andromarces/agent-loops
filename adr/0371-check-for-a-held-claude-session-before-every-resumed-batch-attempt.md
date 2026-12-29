# 0371. Check for a held Claude session before every resumed batch attempt

## Status

partially-superseded

Partially superseded by [ADR 0381: Run a replaced task after a former task abort](0381-run-a-replaced-task-after-a-former-task-abort.md). The replaced sentence is "A stored reviewer refusal without the field keeps its `failed` result", for a replaced task only. Every other decision stays in force.

## Supersedes

This ADR partially supersedes [ADR 0299: Keep the edits of a refused worker turn](0299-keep-the-edits-of-a-refused-worker-turn.md).

- Replaced: the sentence "A clean fallback runs no claim gate" of decision 6, for a worker-refusal fallback only.
- Replaced: the statement of decision 2 that a path without the flag gets no claim gate, for the same fallback only.
- In force: every other part of decisions 2 and 6, and every other decision.

This ADR also partially supersedes [ADR 0370: Resume a killed batch loop with a proven interrupted worker turn](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md).

- Replaced: the limit of decision 9 and its consequence to a proven interrupted worker turn. The check covers every resumed attempt.
- In force: decisions 1 to 8, 10 to 14, the other consequences, and the evidence.

This ADR also partially supersedes [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md).

- Replaced: decision 2's rule that an answer to another decision never skips the stop. The replacement covers only a held-session stop or a claim stop after an answer to this decision.
- In force: every other decision. The clean and pushed gate still runs.

## Date

2026-12-27

## Context

[ADR 0370](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md) checked for a live Claude session holder only for a proven interrupted worker turn.
A hard kill during an orchestrator or reviewer turn can leave the agent alive and fail a later resume ([issue #2683](https://github.com/andromarces/agent-loops/issues/2683)).
A clean worker-refusal fallback resume also skipped the claim check, so two batches can run one item.

## Decision

1. **Check point.** `startChild` checks for a live holder before the attempt count and the spawn.
   - The check runs for every resumed attempt with a transcript path.
   - `continueLoop` no longer runs the narrower interrupted-turn check.
2. **Roles.** The check reads roles from the transcript of that attempt.
   - A transcript with no Claude session id reads no process table.
   - An unreadable transcript does not count as no session.
3. **Stop.** A held session or a failed check stops the loop as `needs-owner`.
   - The loop keeps its claim, steps, and remaining steps.
   - An interrupted worker turn keeps its recorded pid, as ADR 0370 requires.
   - The stop spends no attempt and starts no child.
   - The step of a failed check names the transcript or the process list by its evidence.

   Note, 2026-12-29 (issue #2796): this stop leaves any existing claim in place. The `needs-owner` status does not prove that a claim exists or who owns it, as the [note in ADR 0106](0106-foreground-batch-scheduling.md) states.

4. **Stop and cancel.** A stop or cancel during the check keeps its own outcome. A cancel during the admission claim read also starts no child.
5. **Worker-refusal fallback.** A worker-refusal fallback resume runs the claim check in `continueLoop` and at `startChild` admission.
   - The transcript records the refusal, so the check needs no new checkpoint state.
   - The no-route fallback and the reviewer fallback keep their current claim behavior.
6. **Kept continuation.** `continueLoop` stores the approved reviewer fallback or main-work-tree answer in the checkpoint before the launch.
   - The checkpoint field `stoppedContinuation` holds two booleans and the digest of its task. It holds no reviewer or answer text.
   - A held stop, a claim stop, or a cancel before the spawn keeps the field. A later resume uses it.
   - The refusal checks and the clean and pushed gate run again.
   - A stored reviewer refusal without the field keeps its `failed` result.
   - The selection checkpoint clears the field. A stop before the spawn restores it.
   - The field acts only for the task with that digest. A replaced task never uses it.

## Consequences

- A killed orchestrator, reviewer, or worker turn resumes only after the held session ends.
- A clean worker-refusal fallback cannot resume without the batch claim.
- A claim stop of a worker-refusal resume recommends `abandon`, because no manual step gives the claim back.
- A held stop, a claim stop, or a cancel keeps the approved reviewer-fallback or main-work-tree continuation for the next resume.

## Alternatives

1. **Keep the interrupted-turn check only.** Rejected. It misses non-worker kills.
2. **Check at each caller.** Rejected. A caller can skip the check.
3. **Add new checkpoint state for worker-refusal claims.** Rejected. The transcript already records the refusal.
4. **Clear the field at each task replacement.** Rejected. A later write from an earlier checkpoint read can restore it.

## Authors

Andro Marces

## Links

- [Issue #2683: Check for a held session before every resumed batch attempt](https://github.com/andromarces/agent-loops/issues/2683)
- [Pull request #2695](https://github.com/andromarces/agent-loops/pull/2695)
- [ADR 0031: Refuse --continue-from and --resume-interrupted while a live process holds a Claude session](0031-refuse-continue-from-and-resume-interrupted-while-a-live-process-holds-a-claude-session.md)
- [ADR 0032: Detect a live session holder on interactive init, keep the headless gap](0032-detect-a-live-session-holder-on-interactive-init.md)
- [ADR 0299: Keep the edits of a refused worker turn](0299-keep-the-edits-of-a-refused-worker-turn.md)
- [ADR 0370: Resume a killed batch loop with a proven interrupted worker turn](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md)
- Implementation: `heldSessionStop` and `continueLoop` in `src/batch/supervisor.mjs`, `startChild` and `launchWorkTree` in `src/batch/launch.mjs`
- Tests: `tests/batch/supervisor.recovery.test.mjs`, `tests/batch/supervisor.outcomes.test.mjs`, `tests/batch/decisions.test.mjs`, `tests/batch/controls.test.mjs`, `tests/batch/supervisor.report-write.test.mjs`
- [ADR Index](README.md)
