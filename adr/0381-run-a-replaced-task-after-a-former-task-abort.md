# 0381. Run a replaced task after a former task abort

## Status

partially-superseded

Partially superseded by [ADR 0380: Use the fallback worker model when OpenCode reports a long rate limit](0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md). Replaced: decision 3's worker model rule for a former worker turn with `quotaResetAt`. Replaced: decision 3's usable fallback condition, which now excludes a fallback that is rate limited before its reset time. Every other decision, consequence, and alternative stays in force.

## Supersedes

This ADR partially supersedes [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).

- Replaced: decision 10's exit failure sentence and decision 12's no-retry rule, for a proven plain abort on resume or normal child finish.
- In force: every other decision, consequence, and alternative.

This ADR partially supersedes [ADR 0371: Check for a held Claude session before every resumed batch attempt](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md).

- Replaced: decision 6's sentence "A stored reviewer refusal without the field keeps its `failed` result", for a replaced task only.
- In force: every other decision, consequence, and alternative.

This ADR partially supersedes [ADR 0219: Continue a batch loop with a fallback reviewer after a provider-safety refusal](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md).

- Replaced: decision 4's rule that any other abort keeps the failed loop, for a replaced task only.
- In force: every other decision, consequence, and alternative.

This ADR partially supersedes [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md).

- Replaced: decision 7's worker model rule for a replaced task after an accounted worker refusal or a no-route failure.
- In force: decision 9's failed result and every other decision, consequence, and alternative.

This ADR partially supersedes [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md).

- Replaced: decision 7's no-route fallback rule and failed result, for a replaced task only.
- In force: every other decision, consequence, and alternative.

This ADR partially supersedes [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md).

- Replaced: the consequence that a quota stop keeps the failed loop, for a replaced task only.
- In force: every other decision, consequence, and alternative.

## Date

2026-12-27

## Context

Issue #2706 reproduced a lost loop after `batch set-task` replaced a refused review.
The order was a reviewer provider-safety refusal, then a task replacement, an interrupt, and a resume.
The resume read the former task abort and recorded `failed` with reason `aborted`.
The new task never ran.

ADR 0204 states that a replaced task runs with its remaining steps.
ADR 0371 binds the stored reviewer fallback to the digest of its task.
The same lost-loop path applied to a former worker model refusal, no-route failure, quota stop, and plain abort.
A review found that the class covers more than that first abort path.

## Decision

1. **Prove the replacement.** One shared helper `taskWasReplaced` in `src/batch/worker.mjs` decides that the task changed.
   - The proof is true when `taskReplacementStopped` is true.
   - The proof is true when `workerRefusalTaskDigest` and the current task digest both exist and differ.
   - A missing digest and a missing mark fail closed.
   - A legacy checkpoint with no proof keeps the present result.
   - Error text and time never select the rule.
2. **Limit the exception to a proven abort.** The exception covers only a recorded exit 1 whose last action before the gate is `abort`.
   - Exit 2 and exit 1 without an abort action keep their failure on resume and normal child finish.
   - A pending live `set-task` keeps its ordinary relaunch path for exits without a proven abort.
   - A replacement started by that live relaunch applies the same abort rule when it finds a proven abort.
   - A proved abort skips only the former abort failure through the existing reconcile, claim, and launch path.
   - It keeps its remaining steps, transcript, work tree, branch, and pull request.
3. **Choose the replacement worker model in one rule.** `replacementWorkerModel` in `src/batch/worker.mjs` chooses after the stops and again at admission.
   - An accounted worker refusal starts on the usable fallback worker model.
   - After an accounted worker refusal, no usable fallback or a late fallback refusal keeps the `worker-model-refused` result of `main`.
   - A no-route failure starts on the usable fallback, or on the transcript model when no fallback is usable.
   - A no-route fallback refused before admission falls back to the transcript model.
   - A refused transcript model keeps the failed result when no usable fallback remains.
   - The main work tree stop stays first, and the replacement rule runs after the owner answer.
   - Another cause starts on the transcript model, and a refused transcript model keeps the failed result.
   - A review-only replacement needs no worker model and ignores worker model refusals.
4. **Keep the reviewer fallback bound to the task.** A fallback reservation binds to the attempt task digest and attempt count.
   - A fallback that only the former task reserved starts the replacement on the primary reviewer.
   - The refusal of that new task can then select the fallback once.
   - A fallback reviewer that an attempt of the former task ran stays selected for the replacement.
   - This limit exists because `--continue-from` refuses a reviewer change without a refusal.
   - A refusal of that new task then selects no other fallback.
5. **Keep the stops and answers bound to their task.** The main work tree stop of ADR 0246 and ADR 0282 keeps its order.
   - A former main work tree change records a fresh `main-work-tree-changed` stop.
   - The owner answer counts only for the stop that it answers.
   - A task replacement clears the former decision fields.
   - An accepted answer is kept through a pre-launch interruption for that task.
   - The `needs-owner` stops, claim checks, and held-session check keep their order.
6. **Clear the proof at the new attempt.** The selection checkpoint clears the replacement mark and stores the new attempt digest.
   - Every launch of the new task runs that selection checkpoint.
   - A stop before the spawn restores the former checkpoint, replacement proof included.
   - A pending live settlement at zero budget records an accounted refusal and reports `step-budget-exhausted`.
   - On the continuation path, an unavailable model or an abort failure comes before `step-budget-exhausted`.
   - An unreadable step count keeps `needs-owner`.
   - A no-op resume writes no store file.

## Consequences

- A task replaced after a reviewer refusal runs after an interrupt and a resume.
- A loop with the same refusal and no replacement can continue once with the fallback reviewer.
- A replacement after an accounted worker refusal can use the usable fallback or keep the failure.
- A replacement after a no-route failure can use the usable fallback or the transcript model, or keep the failure.
- The replacement of a reserved reviewer fallback uses the primary reviewer.
- A fallback reviewer that already ran stays selected for the replacement.
- A former main work tree stop precedes the new task, and its accepted answer survives a pre-launch stop.
- Resume and normal child finish keep exit 2 and abort-free exit 1 failures, and a legacy checkpoint keeps its result.
- A pending live `set-task` can relaunch the replacement for exits without a proven abort.
- A worker model refusal does not skip a review-only replacement.

## Alternatives

1. **Read the abort reason or a timestamp.** Rejected because the text is free and the marker is not stable.
2. **Launch the new task before the stops and gates.** Rejected because a stop must keep its order.
3. **Reuse a reviewer fallback that only the former task reserved.** Rejected because the new task did not receive that refusal.
4. **Reject every fallback state of the former task.** Rejected because a fallback reviewer that ran cannot change under `--continue-from`.
5. **Add a new checkpoint field.** Rejected because the recorded digest and replacement mark already prove the change.

## Authors

Andro Marces

## Links

- [Issue #2706: Run a task that replaced a refused review after an interrupt and a resume](https://github.com/andromarces/agent-loops/issues/2706)
- [Pull request #2710: fix: run a replaced task after a former task abort](https://github.com/andromarces/agent-loops/pull/2710)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0299: Keep the edits of a refused worker turn](0299-keep-the-edits-of-a-refused-worker-turn.md)
- [ADR 0371: Check for a held Claude session before every resumed batch attempt](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md)
- Code: `taskWasReplaced` in `src/batch/worker.mjs`, `continueLoop` and `finishChild` in `src/batch/supervisor.mjs`, `launchWorkTree` in `src/batch/launch.mjs`, and `applyTaskControl` in `src/batch/controls.mjs`
- Tests: `tests/batch/supervisor.outcomes.test.mjs`, `tests/batch/supervisor.recovery.test.mjs`, `tests/batch/controls.test.mjs`
- Docs: `docs/reference/batch.md`
- [ADR Index](README.md)
