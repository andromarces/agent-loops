# 0380. Use the fallback worker model when OpenCode reports a long rate limit

## Status

accepted

## Supersedes

This ADR partially supersedes each ADR in this list.

- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md). Replaced: decision 1's entry shape, which gains `quotaResetAt` on a rate-limit stop. In force: the rest of the entry shape and every other decision and consequence.
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md). Replaced: decision 5's manual continuation and decision 7's final-aborted fallback for a worker turn with `quotaResetAt`. Replaced: decision 8's final store read and selection for `rateLimitedWorkerModels` and a rate-limited fallback. Replaced: decision 9's no-usable-fallback result for that rate-limit turn and its condition for a refused model with a rate-limited fallback. In force: every refused-model rule, the restore order, the no-await spawn, and the skipped fresh item.
- [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md). Replaced: decision 4's manual continuation condition and decision 7's fallback condition, for a worker turn with `quotaResetAt`. Also replaced: decision 7's no-route fallback condition, which requires a fallback model not rate limited before its reset time. In force: the classification rules, the shared retry bound, and every other rule.
- [ADR 0299: Keep the edits of a refused worker turn](0299-keep-the-edits-of-a-refused-worker-turn.md). Replaced: decision 1's refusal-only scope, decision 4's note scope, and decision 6's fallback claim scope, for a rate-limited worker turn. In force: every other rule.
- [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md). Replaced: decision 1's field list, decision 2's OpenCode signals, decisions 8 and 9, and the matching consequence and alternative. The replaced case is a rate-limited worker turn with `quotaResetAt`. In force: every rule for a `provider.quota` stop with no `quotaResetAt`.
- [ADR 0381: Run a replaced task after a former task abort](0381-run-a-replaced-task-after-a-former-task-abort.md). Replaced: decision 3's worker model rule, for a former worker turn with `quotaResetAt`. Also replaced: decision 3's usable fallback condition, which excludes a fallback that is rate limited before its reset time. In force: every other rule.

ADR 0282 is not superseded. Its refused-result rules stay in force, and this ADR adds the rate-limit case.

## Date

2026-12-27

## Context

On 2026-12-27, issue #2705 reported a free OpenCode worker model that hit a rate limit during a batch turn.
The issue reports that OpenCode retried inside the turn until `--timeout` ended it.
The batch then lost two full turns before the TIMEOUT fallback of ADR 0288 acted.
A one-word OpenCode run on that date printed a `retry` event at once:

```json
{
  "type": "retry",
  "attempt": 2,
  "error": { "type": "provider.rate-limit", "status": 429, "retryAfterMs": 55525000 }
}
```

The turns that timed out were not captured, so the event in those turns is inferred from that probe.
ADR 0276 already uses 300000 ms as the retry bound for a go-active reply.
The same five-minute bound separates a wait that a turn can outlast from a wait that ends it.

## Decision

1. **Detect the event on the stream.** The OpenCode adapter reads stdout while the turn runs.
   A complete `retry` event line with type `provider.rate-limit`, status 429, and a finite `retryAfterMs` above 300000 ends the turn at once.
   The bound is one shared constant with the go-active retry bound, and the reset time is the wall-clock read time plus `retryAfterMs`.
   An absent, invalid, or bounded wait, a truncated line, model text, and another event type keep the present result.
   A chunk boundary inside the line changes nothing.
2. **End through the present cancel path.** The stream read asks `exec` to end the turn through its present cancel and process-tree end.
   No second kill path exists.
   A user cancel or a timeout that arrives first keeps its own identity.
   The turn stays an error turn and charges its step.
   The runtime evidence fields stay.
3. **Carry the signal and the reset time.** A long rate-limit stop sets `quotaExhausted: true` and `quotaResetAt` with the ISO time.
   The error text names the rate limit, the model, and the reset time and holds no provider text.
   The child-turn result, role envelope, and `turns` entry keep both fields.
   The orchestrator error `invocation` transcript event keeps both fields.
   A `provider.quota` stop gets no `quotaResetAt`.
4. **Continue a loop on a usable fallback.** A loop whose final attempt aborted after a worker turn with `quotaResetAt` continues at final admission with a usable `--fallback-worker-model`.
   It uses the shared usable-fallback rule, and the main work tree stop comes first.
   The fallback run gets the kept-edits note and claim check of ADR 0299.
   `--continue-from` accepts a changed worker model for this case with the same CLI and effort.
   A `quotaExhausted` stop with no `quotaResetAt` keeps the ADR 0322 result.
   A task that replaced the rate-limited attempt follows the same rule and asks its own owner question.
5. **Use a usable fallback for a fresh queued item.** The manifest stores the rate-limited worker model and reset time apart from `refusedWorkerModels`.
   A fresh queued item uses a usable fallback while its primary model is refused or rate limited.
   With a rate-limited primary and no usable fallback, it starts on the primary, and its own stop follows the owner rule.
   A refused primary with no usable fallback skips the item, also when it is rate limited.

   A live settlement stores the entry before a stop, a task replacement, or an exhausted step budget.
   A resume in a new process reads the stored entry.
   An unchanged entry writes nothing, and the later reset time wins for one model.
   A malformed entry is ignored with a warning.

6. **Print one progress line.** The batch prints a rate-limit owner line when final admission records the `worker-rate-limited` decision.
   It names the loop, model, reset time, and next action.
   A continuation line prints after the child that continues after the stop spawns.
   It names that child's model.
   An abandon answer prints no line.
7. **Stop without a usable fallback.** The fallback is unusable when missing, refused, equal to the primary model, or rate limited before its reset time.
   At final admission, an unanswered rate-limit stop without a usable fallback stops as `needs-owner`.
   The reason is `worker-rate-limited`, with evidence naming the model and reset time and options `resume` and `abandon`.
   The main work tree check comes first, also with no remaining step.
   After it, no remaining step ends `failed` with `step-budget-exhausted` and asks no rate-limit question.

   A `resume` answer keeps the uncommitted edits and continues the same transcript, work tree, branch, and remaining steps.
   At final admission, it uses a usable fallback first and a transcript model not recorded as refused next.
   Otherwise it spawns no child, opens no question, and keeps the work tree and edits.
   It records the present `failed` result for the refused worker model with a reason naming that model.
   A `resume` answer acts only on its own decision, attempt, and task digest.
   An `abandon` answer ends the loop, also after `batch set-task` replaced the task of the open question.
   A normal return before the spawn keeps it, and an unreadable record can repeat the question.

8. **Keep reviewer and orchestrator local.** A reviewer turn that ends this way gets the same envelope fields.
   The orchestrator error `invocation` transcript event keeps them.
   Neither starts a batch fallback.

## Consequences

- A long rate-limit wait ends the worker turn at once, with one envelope that names the model and reset time.
- A batch loop with a usable fallback can continue on the same transcript, work tree, branch, and pull request.
- A fresh queued item uses a usable fallback while its primary is refused or rate limited.
- With a rate-limited primary and no usable fallback, a fresh item starts on the primary.
- A refused primary with no usable fallback skips the item, also when it is rate limited.
- At final admission, an unanswered rate-limit stop without a usable fallback gets a `worker-rate-limited` decision. A `resume` answer keeps the work.
- At final admission, a refused transcript model with no usable fallback after `resume` ends `failed` without a spawn.
- A review-only loop runs no worker, so the refused transcript check does not apply.
- A `provider.quota` stop with no reset time keeps its failed result.
- The notice text and config prompts gain no new wording for the signal.

## Alternatives

1. **Match rate-limit text in the terminal error.** Not taken. The structured retry event already carries the wait, and model text can quote error words.
2. **Add a new envelope field beside `quotaExhausted`.** Not taken. Reusing the field keeps the present `set-model` signal and parent rule.
3. **Use a new batch fallback path.** Not taken. The shared no-route helper and the ADR 0299 edit path already keep the loop state.
4. **Stop the loop immediately without a usable fallback.** Not taken. The work tree and edits survive the wait, and the owner can decide when to resume.

## Authors

Andro Marces

## Links

- [Issue #2705: Use the fallback worker model at once when OpenCode reports a long rate-limit wait](https://github.com/andromarces/agent-loops/issues/2705)
- [Pull request #2711](https://github.com/andromarces/agent-loops/pull/2711)
- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md)
- [ADR 0282: Order the main work tree stop before the worker fallback](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md)
- [ADR 0299: Keep the edits of a refused worker turn](0299-keep-the-edits-of-a-refused-worker-turn.md)
- [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md)
- [Implementation: OpenCode adapter](../src/agents/opencode.mjs)
- [Implementation: exec stream end](../src/lib/exec.mjs)
- [Implementation: batch supervisor](../src/batch/supervisor.mjs)
- [Implementation: batch launch](../src/batch/launch.mjs)
- [Implementation: batch manifest helpers](../src/batch/loop-records.mjs)
- [Implementation: refusal readers](../src/lib/refusal.mjs)
- [Implementation: continuation](../src/lib/continuation.mjs)
- [Test: OpenCode rate limit](../tests/agents/opencode.rate-limit.test.mjs)
- [Test: batch rate limit](../tests/batch/supervisor.rate-limit.test.mjs)
- [ADR 0381: Run a replaced task after a former task abort](0381-run-a-replaced-task-after-a-former-task-abort.md)
- [ADR Index](README.md)
