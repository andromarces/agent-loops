# 0322. Give a quota stop its own envelope field and parent rule

## Status

partially-superseded

Partially superseded by [ADR 0380](0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md). Replaced: decision 1's field list, decision 2's OpenCode signals, decisions 8 and 9, and the matching consequence and alternative. The replaced case is a rate-limited worker turn with `quotaResetAt`. A `provider.quota` stop with no `quotaResetAt` keeps every rule in force.

Partially superseded by [ADR 0381: Run a replaced task after a former task abort](0381-run-a-replaced-task-after-a-former-task-abort.md). The replaced part is the consequence that a quota stop keeps the failed loop, for a replaced task only. Every other part stays in force.

## Superseded by

[adr/0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md](0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md) partially supersedes this ADR. It adds `quotaResetAt`, the long OpenCode rate-limit stop, the batch fallback, and the continuation exception for that stop. Every other rule stays in force.

[adr/0381-run-a-replaced-task-after-a-former-task-abort.md](0381-run-a-replaced-task-after-a-former-task-abort.md) partially supersedes this ADR. The replaced part is the consequence that a quota stop keeps the failed loop, for a replaced task only. Every other rule stays in force.

## Supersedes

This ADR partially supersedes each ADR in this list.

- [ADR 0314: Let the parent switch the worker CLI on the same run](0314-let-the-parent-switch-the-worker-cli-on-the-same-run.md). Replaced: decision 2's list of three signals and alternative 2's `three signals`, for a latest worker turn with `quotaExhausted`. In force: Every other decision, consequence, and alternative stays in force.
- [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md). Replaced: decision 2's rule that a `provider.quota` reply keeps its present class, decision 3's rule that other `turns` entries stay unchanged, decision 4 as it limits the interactive `set-model` exception, and decision 5's rule that a reviewer result and every other result keep their exact bytes, for a result with `quotaExhausted`. In force: A `provider.quota` reply still gets no `transient` and no `refusedModel`. Decision 4's `--continue-from` rules, the batch rules, and every other decision, consequence, and alternative stay in force.
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md). Replaced: decision 3's rule on the worker turns that open and close the `set-model` exception, the consequence that lists those classes, for a latest worker turn with `quotaExhausted`, and decision 5's rule that a reviewer result prompt keeps its former bytes, for a reviewer result with `quotaExhausted`. In force: The batch, headless, and `--continue-from` rules and every other decision, consequence, and alternative stay in force.
- [ADR 0288: Switch the worker model after repeated worker timeouts](0288-switch-the-worker-model-after-repeated-worker-timeouts.md). Replaced: decision 4's rule that every other prompt keeps its exact bytes, for a headless result prompt of a result with `quotaExhausted`. In force: Every other decision, consequence, and alternative stays in force.
- [ADR 0070: Replace the model of a role that has completed no turn](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md). Replaced: decision 3's no-`ok` precondition, decision 5's rule that the stored session id stays, alternative 2, and the consequence about a model refused after an `ok` turn, each for the worker whose latest turn has `quotaExhausted`. In force: Every other decision, consequence, and alternative stays in force.
- [ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md). Replaced: decision 1's rule on the only exception and the consequence about a provider refusal that no adapter marks as `provider-safety`, each for the worker whose latest turn has `quotaExhausted`. In force: The reviewer rules and every other decision, consequence, and alternative stay in force.
- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md). Replaced: decision 1's entry shape, which gains `quotaExhausted: true` on a failed turn. In force: The rest of the entry shape and every other decision and consequence stay in force.
- [ADR 0230: Mark a dropped OpenCode provider connection as a transient failure](0230-mark-a-dropped-opencode-provider-connection-as-transient.md). Replaced: decision 3's reset-text and reset-code rules, and the statements in decisions 2, 3, and 4 and in the non-transport consequence that such a failure stays unmarked, for a terminal `provider.quota` event. In force: A terminal `provider.quota` event still gets no `transient`. Such an event on a shutdown exit of 130 or 143, and a turn with a timeout, cancel, or signal, stay unmarked. Every other error type and every other decision, consequence, and alternative stay in force.
- [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md). Replaced: decision 3's OpenCode context-limit classification, for a terminal `provider.quota` event. In force: Every other error type, the recovery rules, and every other decision, consequence, and alternative stay in force.

## Date

2026-12-25

## Context

An account with no quota left ends a turn with an error that a retry cannot clear (issue #2543).
The envelope held only the error text, so the parent had to read it.
On agy 1.6.4, a live turn ended with `status` `RESOURCE_EXHAUSTED`, code 429, and `retryable` false, and a retry of that turn failed the same way.
OpenCode reports the same stop as a `provider.quota` event.

## Decision

1. **Own field.** A failed worker or reviewer turn can carry `quotaExhausted: true`. It is not a `transient` value, because a retry does not fix it. It never appears with `transient`, `refusal`, `refusedModel`, or `errorKind`. An absent field means only that no covered signal was seen. A turn that timed out, was canceled, or ended on a signal is never marked.
2. **Structured signals only.** agy sets the field when the last complete `AGY_ERROR` payload has `status` `RESOURCE_EXHAUSTED` and `retryable` equal to the boolean `false`. OpenCode sets it when the terminal `error` event has the type `provider.quota`, checked before every other class. OpenCode exits 130 or 143 after it handles a shutdown signal, so such an event on those exits sets no field and no other class. No message text is matched.
3. **Known gaps.** Codex, Claude Code, and Copilot set no field.
4. **Keep the record and the charge.** The error envelope, the `turns` entry, and the headless transcript keep the field. The turn charges its step, also on the first turn of a role.
5. **Model change signal.** `role set-model` accepts a latest worker turn with the field as a signal for a worker CLI change and for a model change on the same CLI, with or without an earlier `ok` turn. The worker starts a new session. A later worker turn without the field closes the signal. The reviewer rules stay unchanged.
6. **Interactive parent rule.** The parent does not send the turn again. A `mainWorkTreeChanged` stop comes first. The parent keeps the run active and the edits in place. For a worker, it switches to a fallback worker that the invocation names, or stops and asks the user. For a reviewer, it stops and asks the user.
7. **Headless parent rule.** The headless parent cannot switch the worker CLI. A worker or reviewer result with the field and no `mainWorkTreeChanged` gets one on-demand line: do not send the turn again, and abort with the quota stop in the reason. The line uses envelope data only.
8. **No batch fallback.** A quota stop starts no `--fallback-worker-model` and no `--fallback-reviewer`.
9. **No continuation exception.** `--continue-from` keeps its worker model exception for `refusedModel` and no-route only.

## Consequences

- A parent stops after one quota turn without reading the error text.
- A named fallback worker answers a quota stop without `--user-approved`.
- A batch loop that aborts on a quota stop stays failed, because another model of the same account can share the quota.
- No live quota envelope of the runtime is verified, and issue #710 tracks it.
- A quota stop on Codex, Claude Code, or Copilot stays unmarked.

## Alternatives

1. **Add a `transient` value.** Not taken. The parent rule for `transient` sends the turn again.
2. **Match the quota text.** Not taken. Provider text changes, and model output can quote it.
3. **Start a batch fallback.** Not taken. The fallback model can use the same exhausted account.
4. **Accept the worker model on `--continue-from`.** Not taken. The issue asks for the `set-model` signal only.

## Authors

Andro Marces

## Links

- [Issue #2543: Give a worker quota stop its own envelope field and parent rule](https://github.com/andromarces/agent-loops/issues/2543)
- [Pull request #2549: feat: give a quota stop its own envelope field and parent rule](https://github.com/andromarces/agent-loops/pull/2549)
- [ADR 0008: Keep the turn history in the state file](0008-state-file-turn-history.md)
- [ADR 0070: Replace the model of a role that has completed no turn](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md)
- [ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md)
- [ADR 0230: Mark a dropped OpenCode provider connection as a transient failure](0230-mark-a-dropped-opencode-provider-connection-as-transient.md)
- [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md)
- [ADR 0288: Switch the worker model after repeated worker timeouts](0288-switch-the-worker-model-after-repeated-worker-timeouts.md)
- [ADR 0314: Let the parent switch the worker CLI on the same run](0314-let-the-parent-switch-the-worker-cli-on-the-same-run.md)
- [Implementation: agy adapter](../src/agents/agy.mjs)
- [Implementation: OpenCode adapter](../src/agents/opencode.mjs)
- [Implementation: mark](../src/agents/shared.mjs)
- [Implementation: child turn](../src/child-turn.mjs)
- [Implementation: dispatch](../src/role/dispatch.mjs)
- [Implementation: set-model](../src/role/index.mjs)
- [Implementation: orchestrator prompt](../src/prompts/orchestrator.mjs)
- [Implementation: orchestrator blockers](../docs/orchestrator/blockers-and-terminal-states.md)
- [Test: agy](../tests/agents/agy.test.mjs)
- [Test: OpenCode](../tests/agents/opencode.errors.test.mjs)
- [Test: dispatch](../tests/role/dispatch.test.mjs)
- [Test: set-model](../tests/role/index.set-model.test.mjs)
- [Test: headless prompt](../tests/prompts/orchestrator.test.mjs)
- [Test: headless result event](../tests/runtime.test.mjs)
- [Test: documentation](../tests/docs/orchestrator-instructions.test.mjs)
- [Test: batch](../tests/batch/supervisor.outcomes.test.mjs)
- [ADR Index](README.md)
