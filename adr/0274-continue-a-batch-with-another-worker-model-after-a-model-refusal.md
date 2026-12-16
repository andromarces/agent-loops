# 0274. Continue a batch with another worker model after a provider retires the model

## Status

partially-superseded

Partially superseded by [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md). The replaced rules are:

- Decision 1's rule that a terminal `provider.no-route` error sets `refusedModel` from its message. ADR 0276 keeps `refusedModel` for the `ModelDeprecated` form only, and marks a no-route error `transient: "no-route"`.
- Decision 3's rule that only `refusedModel` opens the worker model change and that a later worker turn without the field closes it. ADR 0276 opens it for a latest worker turn with `transient: "no-route"` too, and a later turn with neither class closes it.
- Decision 5's rule that only a latest worker result with `refusedModel` allows a manual continuation change, and its prompt line for `refusedModel`. ADR 0276 extends the condition to `transient: "no-route"` and adds its own prompt line.
- Decision 7's rule that only a final aborted worker turn with `refusedModel` continues a batch loop with the fallback and records a refused model. ADR 0276 also continues a loop after a no-route turn when a usable fallback exists, and records no refused model for it.

Every other rule stays in force, including the retirement classification, the first-turn refund, the fallback worker model setting, the launch guard, and the refused-model set.

## Superseded by

[adr/0276-classify-a-no-route-and-a-go-active-worker-reply.md](0276-classify-a-no-route-and-a-go-active-worker-reply.md) partially supersedes this ADR. The replaced rules are decision 1's no-route form of `refusedModel`, decision 3's `refusedModel`-only worker exception, decision 5's `refusedModel`-only manual continuation and prompt line, and decision 7's `refusedModel`-only batch fallback. A no-route worker turn now sets `transient: "no-route"`, opens the same worker model change, and grants the batch fallback without a refused-model record. Every other decision, consequence, and alternative stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md).
The replaced part is decision 2's rule that a worker model that differs from the earlier run is always refused. For manual `--continue-from`, when the transcript's latest worker invocation has a result with `refusedModel`, the worker model may change, with the same worker CLI and effort, and starts a new worker session. A later worker invocation without a result, or a result without `refusedModel`, closes the exception. This manual continuation rule has no final-abort condition; only the batch selection requires the final attempt to have aborted. Every other decision, consequence, and alternative of ADR 0026 stays in force.

This ADR partially supersedes
[ADR 0070: Replace the model of a role that has completed no turn](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md).
The replaced parts are decision 3's no-`ok`-entry precondition, decision 5's rule that the stored session id stays, alternative 2's rejection of a model change for a role with an `ok` turn, and the consequence that a model a CLI rejects after an `ok` turn is not covered. Each replaced part applies only to the worker whose latest worker invocation has a result with `refusedModel` after an earlier `ok` turn. Every other decision, consequence, and alternative of ADR 0070 stays in force.

This ADR partially supersedes
[ADR 0084: Charge no step for a first Codex turn that a model refusal ends](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md).
The replaced parts are decision 1's Codex-only scope, decision 2's field scope as extended to OpenCode, the consequence that only Codex marks `refusedModel`, and alternative 2's rejection because only Codex has a sourced refusal message. The step charge for a first recognized refusal and every other decision, consequence, and alternative stay in force.

This ADR partially supersedes
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced parts are decision 12's no-retry rule and alternative 6's rejection of automatic retry for one loop whose final attempt aborted on a worker turn with `refusedModel` and has a fallback worker model. It also extends the skip reasons of decision 10 with `worker-model-unavailable`. Every other decision, consequence, and alternative of ADR 0106 stays in force.

This ADR partially supersedes
[ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md).
The replaced parts are decision 1's rule that the reviewer is the only exception and that every other role and turn keeps ADR 0070's no-`ok` precondition, and the consequence that a provider refusal an adapter does not mark with `refusal: "provider-safety"` keeps the ADR 0070 rule for every role. Each replaced part applies only to the worker whose latest worker invocation has a result with `refusedModel` after an earlier `ok` turn. Every other decision, consequence, and alternative of ADR 0180 stays in force.

This ADR partially supersedes
[ADR 0219: Continue a batch loop with a fallback reviewer after a provider-safety refusal](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md).
The replaced parts are decision 4's rule that a worker-turn refusal keeps the failed loop, and decision 6's rule that the worker role stays exact on a continuation. For manual `--continue-from`, the decision 6 worker exception follows the latest-worker-invocation rule with no final-abort condition: a later worker invocation without a result, or a result without `refusedModel`, closes it. Only the batch selection in decision 4 requires the final attempt to have aborted on a worker turn with `refusedModel` and a worker fallback or continuation to apply. Every other decision, consequence, and alternative of ADR 0219 stays in force.

## Date

2026-12-16

## Context

A provider can retire a worker model during a batch run (issue #2402). OpenCode reports the retirement as `ModelDeprecated: Model <model> has been deprecated. Use <other model> instead.` and later worker turns fail with `provider.no-route: Model unavailable: <provider>/<model>`. The batch previously kept launching every queued item with the unavailable worker model, and each affected loop failed. A no-route failure does not prove a retirement, because a provider can report it for a model that is still available ([ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md)).

The Codex reviewer fallback of [ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md), [ADR 0183](0183-let-the-parent-switch-the-reviewer-cli-after-a-provider-safety-refusal.md), and [ADR 0219](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md) provides the pattern: the adapter records a runtime-owned class, a `role set-model` exception starts a new session, a continuation accepts the change, and a batch continues once with a fallback setting.

## Decision

1. **Recognize the OpenCode model refusals in the adapter.** In `src/agents/opencode.mjs`, a failed turn whose terminal `error` event is a model refusal sets `refusedModel` to the model that the message names. One form counts: the retirement message `ModelDeprecated: Model <model> has been deprecated. Use <other model> instead.` Its event type is not captured, so the anchored message form counts with the `ModelDeprecated` name in the message or in a structured code or type field. Superseded in part by [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md): a terminal `provider.no-route` error sets `transient: "no-route"` and never `refusedModel`, whatever its message says. Only the last `error` event counts, and only an exit code 1 process sets the field. A timeout, cancel, signal, capacity failure, dropped connection, quota, and context limit never set the field. The value is validated as a model id, as the Codex adapter does.
2. **Keep the class in the turn records.** The `turns` entry of a `role` run and the headless transcript keep the class of a refused turn, so a later call can read it without the error text. Model comparison uses one shared helper that drops the `#variant` suffix for OpenCode only, so `p/old#high` and `p/old` name the same model.
3. **Allow the worker model change after refusedModel.** `role set-model --worker-model` accepts a changed model when the latest worker turn failed with `refusedModel`, also after an earlier `ok` worker turn. The worker then starts a new session with the init task, as the reviewer does after a provider-safety refusal. The reviewer session, the step count, the turn history, and the pull request stay. The rule covers every worker CLI whose adapter sets `refusedModel`. A later worker turn without the field closes the exception. Extended by [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md): the exception also opens for a latest worker turn with `transient: "no-route"`, and a later worker turn with neither class closes it. A run with no `ok` worker turn keeps its present rule. Reviewer rules stay unchanged.
4. **Keep the step charge.** Only a recognized refusal on the first turn of a role is free. A refusal on a later turn charges a step.
5. **Accept the worker model on a headless continuation.** For manual `--continue-from`, the latest worker invocation of the transcript decides. The worker model may change only when that latest worker invocation has a result with `refusedModel`, with a new worker session on the same transcript and pull request. An invocation with no result event is a later worker turn and closes the exception, and so does a later result without `refusedModel`. Extended by [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md): a latest worker result with `transient: "no-route"` also allows the change. There is no final-abort condition for manual `--continue-from`: a canceled, aborted, or otherwise ended run follows the same latest-worker-invocation rule. Any other worker change stays refused. Only the batch selection below requires the final-aborted rule. When a worker turn ends with `refusedModel`, the headless orchestrator gets one on-demand line in that result prompt: do not send the turn again, abort with the model refusal in the reason. Extended by [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md): a worker no-route result gets its own line that limits the repeats to two. The `refusedModel` JSON field appears only on a worker result; a reviewer result prompt keeps its former bytes.
6. **Add the batch fallback worker model.** `batch start` accepts `--fallback-worker-model <model>`. It keeps the worker CLI and the worker effort of the batch. It is validated like `--worker-model`, requires a worker CLI whose adapter reports `refusedModel`, and is refused with exit 2 before any state write when it names the same model as the primary worker model under the shared comparison. It is stored in the manifest, shown by `batch status`, and reused by `batch resume`. No other new flag is added.
7. **Continue with the fallback worker model.** A loop whose final attempt aborted on a worker turn with `refusedModel` continues with the fallback worker model when one is configured, not refused, and differs from the refused model. Extended by [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md): a loop whose final attempt aborted on a no-route worker turn continues with the fallback when a usable one exists, and records no refused model for it. The batch records one refused model for each refusal: the worker model configured in that final attempt's transcript, `roles.worker.model`, with null for the CLI default. It never records a loop checkpoint field or the model in the refusal message as the refused model source, so a retirement message that omits the provider still matches the configured model. Null is a valid entry of `refusedWorkerModels` and is stored and compared as its own entry. After the primary model is refused, each fresh queued item starts with the fallback model. The refused models live in the manifest and survive `batch resume`. A launch guard applies only to an item with no earlier attempt (`attempts === 0`): the item starts with the fallback when its selected model is refused, otherwise it ends `skipped` and releases its slot and claim. A loop with an earlier attempt is never skipped or changed by another loop's refusal; it continues with the worker model and reviewer selection of its own transcript, including after a kept-work-tree task replacement. Only its own final-aborted worker refusal grants fallback. A late skip never sees a resumed work tree and never removes earlier work. A new-item skip removes its work tree only through the normal cleanup checks for work-tree identity, ownership, cleanliness, claim, and lock, and the skipped checkpoint keeps the work-tree reference when cleanup keeps the tree. The pre-spawn selection checkpoint records the reviewer selection it launched with; it does not record the worker selection, and the transcript is the only source of the worker model. A fallback reviewer or worker child records `fallbackUsed`, `fallbackReviewer`, `fallbackWorkerUsed`, and `fallbackWorkerModel` only after it starts; the launch waits for that post-spawn write before the fast-child finish handler runs.
8. **Use one last store read before the spawn.** The last launch order writes the selection checkpoint, then rereads the stored refused worker models and stop or control request from the batch store, then decides the selected model and calls the spawn with no await between the decision and the spawn. A stop, refusal, or spawn error before the child starts restores the whole former checkpoint from one saved object, including the report (an absent report stays absent), status fields, attempt count, fallback fields, and the reviewer attempt selection. A refusal or stop request that another supervisor writes after that final read is not seen before the child starts; that accepted limit is commented at the call site. Hard-kill recovery adds no state: a hard kill between the launch checkpoint and the saved pid can end a loop that still had its fallback. A restart before the attempt count write can launch the fallback safely when the loop's attempt count equals the attempts its transcript accounts for, because the count is written before each spawn; when the loop count is higher than the transcript, the loop records the outcome of its recorded exit and gets no fallback. An orderly stop, a cancel, and a normal batch resume keep their existing tested behavior and a resumed loop after an orderly interrupt still reaches the fallback.
9. **Fail and skip safely without an available fallback.** When no fallback is set, or the fallback model is refused too, the affected loop keeps its failed result with a reason that names the refused configured model. No fresh queued item launches with a refused model: each ends `skipped` with skip reason `worker-model-unavailable` and a reason that names the unavailable worker model. Running loops and loops with earlier attempts are not stopped or skipped by another loop's refusal. A `review-only` item runs no worker, so it still launches.

## Consequences

- A worker whose latest turn failed with `refusedModel` can change model on the same interactive run or headless continuation, and starts a new session with the init task while the transcript and pull request stay.
- OpenCode model refusals and Codex model refusals both carry `refusedModel` in the role envelope and the turn history. A capacity failure, a dropped connection, or a no-route failure remains transient and never sets it ([ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md)).
- A batch with `--fallback-worker-model` continues one loop and moves queued items to the fallback model after the first refusal. A batch without a fallback, or whose fallback is also refused, skips queued items that would need the unavailable model and lets review-only items launch.
- The state file gains the optional `refusedModel` field on a turn entry, the headless transcript keeps it in the result event, and the batch manifest gains `fallbackWorkerModel` and `refusedWorkerModels`. A refused entry is the configured transcript worker model, and null is a valid entry for the CLI default. Older state and manifest files without them stay valid.
- The headless result prompt gains one line only when a worker result carries `refusedModel`.
- A state or manifest update that records an already recorded refusal makes no write.

## Alternatives

1. **Stop the loop as needs-owner with an owner decision.** Not taken for a configured fallback. The batch can continue the same transcript on the known fallback model without an owner step; an explicit fallback keeps the operation opt-in.
2. **Restart the loop in a new work tree.** Not taken. It loses the transcript, the branch work, the pull request, and the remaining step budget.
3. **Change the worker CLI with the model.** Not taken in the batch fallback. The batch keeps the worker CLI and effort; a CLI change is outside this repair.
4. **Retry more than once with the same fallback model.** Not taken. A second refusal proves the fallback is unavailable too, so the loop fails and queued items skip.
5. **Let a failing model refusal mark capacity or connection.** Not taken. A model refusal is permanent for that model, while a capacity failure, dropped connection, quota, or context limit is a different condition. A no-route failure is not a model refusal, and [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md) classifies it as transient.

## Authors

Andro Marces

## Links

- [Issue #2402: Continue a batch with another worker model when the provider retires the model during the run](https://github.com/andromarces/agent-loops/issues/2402)
- [PR #2408: Continue a batch with a fallback worker model after a model refusal](https://github.com/andromarces/agent-loops/pull/2408)
- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md)
- [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md)
- [ADR 0070: Replace the model of a role that has completed no turn](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md)
- [ADR 0084: Charge no step for a first Codex turn that a model refusal ends](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md)
- [ADR 0183: Let the parent switch the reviewer CLI after a provider-safety refusal](0183-let-the-parent-switch-the-reviewer-cli-after-a-provider-safety-refusal.md)
- [ADR 0219: Continue a batch loop with a fallback reviewer after a provider-safety refusal](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md)
- Implementation: `src/agents/opencode.mjs`, `src/role/dispatch.mjs`, `src/role/index.mjs`, `src/lib/continuation.mjs`, `src/lib/refusal.mjs`, `src/prompts/orchestrator.mjs`, `src/batch/args.mjs`, `src/batch/launch.mjs`, `src/batch/supervisor.mjs`
- Tests: `tests/agents/opencode.errors.test.mjs`, `tests/role/index.set-model.test.mjs`, `tests/lib/continuation.test.mjs`, `tests/prompts/orchestrator.test.mjs`, `tests/batch/args.test.mjs`, `tests/batch/supervisor.outcomes.test.mjs`
- Docs: `docs/reference/role.md`, `docs/reference/usage.md`, `docs/reference/batch.md`, `docs/reference/architecture.md`, `docs/orchestrator/blockers-and-terminal-states.md`
- [ADR Index](README.md)
