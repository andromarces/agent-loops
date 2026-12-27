# 0381. Run a replaced task after a former task abort

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0371: Check for a held Claude session before every resumed batch attempt](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md).

- Replaced: decision 6's sentence "A stored reviewer refusal without the field keeps its `failed` result", for a replaced task only.
- In force: every other decision, consequence, and alternative.

This ADR partially supersedes [ADR 0219: Continue a batch loop with a fallback reviewer after a provider-safety refusal](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md).

- Replaced: decision 4's rule that any other abort keeps the failed loop, for a replaced task only.
- In force: every other decision, consequence, and alternative.

This ADR partially supersedes [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md).

- Replaced: decision 7's fallback rule and decision 9's failed result, for a replaced task only.
- In force: every other decision, consequence, and alternative.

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

## Decision

1. **Prove the replacement.** One shared helper in `src/batch/supervisor.mjs` decides that the task changed.
   - The proof is true when `taskReplacementStopped` is true.
   - The proof is true when `workerRefusalTaskDigest` and the current task digest both exist and differ.
   - A missing digest and a missing mark fail closed.
   - A legacy checkpoint with no proof keeps the present result.
   - Error text and time never select the rule.
2. **Continue the new task.** On the live child exit and on the recorded-exit resume, a proved replacement skips the former task abort failure.
   - The loop continues through the existing reconcile, claim, and launch path.
   - The new task keeps its remaining steps, transcript, work tree, branch, and pull request.
   - An exhausted step budget keeps `step-budget-exhausted`.
   - An unreadable step count keeps `needs-owner`.
3. **Use no stored fallback.** A replaced task never uses the reviewer fallback stored for the former task.
   - `stoppedContinuation` acts only when no replacement proof exists.
   - A former worker refusal or no-route turn selects no fallback for the new task.
   - The new task starts from the worker and reviewer selection of its transcript.
   - A refusal of the new task itself selects the fallback at most once, as before.
4. **Keep the stops and gates first.** The stops and gates run in their present order before the new task starts.
   - The worker refused-model record and the ADR 0246 and ADR 0282 main work tree stop keep their order.
   - A former main work tree change records a fresh `main-work-tree-changed` decision.
   - A refused stop gate keeps `failed` with reason `aborted`.
   - The `needs-owner` reconciliation stops, the claim checks, and the held-session check keep their order.
5. **Cover each abort cause.** The shared rule covers a reviewer refusal, worker model refusal, no-route, quota, and plain abort.
   - The live path in `finishChild` and the recorded-exit path in `continueLoop` use the one helper.
   - A second interrupt before the new task starts keeps the same proof.
   - A no-op resume writes no store file.

## Consequences

- A task replaced after a reviewer refusal runs after an interrupt and a resume.
- A loop with the same refusal and no replacement continues once with the fallback reviewer.
- A loop with a proved replacement continues after a former worker refusal, no-route failure, quota stop, or plain abort.
- A legacy checkpoint without replacement proof keeps its failed result.
- The former main work tree stop still precedes the new task.
- A refusal of the new task selects the fallback reviewer at most once.

## Alternatives

1. **Read the abort reason or a timestamp.** Rejected because the text is free and the marker is not stable.
2. **Launch the new task before the stops and gates.** Rejected because a stop must keep its order.
3. **Reuse the stored reviewer fallback for the new task.** Rejected because the new task did not receive that refusal.
4. **Add a new checkpoint field.** Rejected because the recorded digest and replacement mark already prove the change.

## Authors

Andro Marces

## Links

- [Issue #2706: Run a task that replaced a refused review after an interrupt and a resume](https://github.com/andromarces/agent-loops/issues/2706)
- [Pull request #2710: fix: run a replaced task after a former task abort](https://github.com/andromarces/agent-loops/pull/2710)
- [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0299: Keep the edits of a refused worker turn](0299-keep-the-edits-of-a-refused-worker-turn.md)
- [ADR 0371: Check for a held Claude session before every resumed batch attempt](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md)
- Code: `taskWasReplaced`, `finishChild`, and `continueLoop` in `src/batch/supervisor.mjs`
- Tests: `tests/batch/supervisor.outcomes.test.mjs`, `tests/batch/supervisor.recovery.test.mjs`
- Docs: `docs/reference/batch.md`
- [ADR Index](README.md)
