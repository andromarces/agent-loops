# 0371. Check for a held Claude session before every resumed batch attempt

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0299: Keep the uncommitted edits of a refused worker turn for the fallback](0299-keep-the-edits-of-a-refused-worker-turn.md).

- Replaced: decision 6 for a clean worker-refusal fallback resume.
- In force: the rest of decision 6 and every other decision.

This ADR also partially supersedes [ADR 0370: Resume a killed loop with a proven interrupted worker turn](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md).

- Replaced: decision 9 and the matching consequence, limited to interrupted worker turns.
- In force: decisions 1 to 8, the other consequences, and the evidence.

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
   - The loop keeps its claim, steps, remaining steps, and recorded pid.
   - The stop spends no attempt and starts no child.
4. **Stop and cancel.** A stop or cancel during the check keeps its own outcome.
5. **Worker-refusal fallback.** A worker-refusal fallback resume runs the claim check in `continueLoop` and at `startChild` admission.
   - The transcript records the refusal, so the check needs no new checkpoint state.
   - The no-route fallback and the reviewer fallback keep their current claim behavior.

## Consequences

- A killed orchestrator, reviewer, or worker turn resumes only after the held session ends.
- A clean worker-refusal fallback cannot resume without the batch claim.
- The check adds one transcript read on fresh-recovery paths that did not read roles.

## Alternatives

1. **Keep the interrupted-turn check only.** Rejected. It misses non-worker kills.
2. **Check at each caller.** Rejected. A caller can skip the check.
3. **Add new checkpoint state for worker-refusal claims.** Rejected. The transcript already records the refusal.

## Authors

Andro Marces

## Links

- [Issue #2683: Check for a held session before every resumed batch attempt](https://github.com/andromarces/agent-loops/issues/2683)
- [ADR 0031: Record the agent session ID in the loop transcript](0031-record-the-agent-session-id-in-the-loop-transcript.md)
- [ADR 0032: Detect a live session holder on interactive init, keep the headless gap](0032-detect-a-live-session-holder-on-interactive-init.md)
- [ADR 0299: Keep the uncommitted edits of a refused worker turn for the fallback](0299-keep-the-edits-of-a-refused-worker-turn.md)
- [ADR 0370: Resume a killed loop with a proven interrupted worker turn](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md)
- Implementation: `heldSessionStop` and `continueLoop` in `src/batch/supervisor.mjs`, `startChild` and `launchWorkTree` in `src/batch/launch.mjs`
- [ADR Index](README.md)
