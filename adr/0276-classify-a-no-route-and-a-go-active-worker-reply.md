# 0276. Classify a no-route worker failure and a go-active reply

## Status

partially-superseded

Partially superseded by [ADR 0313: Let the parent switch the worker model after an approved no-progress turn](0313-let-the-parent-switch-the-worker-model-after-an-approved-no-progress-turn.md). The replaced part is decision 6's rule that the parent asks the user to name a valid model after the no-route retries, when a same-CLI fallback worker model is named in the invocation. Every other decision, consequence, and alternative of ADR 0276 stays in force.

Partially superseded by [ADR 0314: Let the parent switch the worker CLI on the same run](0314-let-the-parent-switch-the-worker-cli-on-the-same-run.md). The replaced parts are decision 4 and decision 6, only for the interactive path that allows a worker CLI change with `--worker-model`. Every other decision, consequence, and alternative stays in force.

Partially superseded by [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md). The replaced part is decision 2's rule that a `provider.quota` reply keeps its present class, decision 3's rule that other `turns` entries stay unchanged, decision 4 as it limits the interactive `set-model` exception, and decision 5's rule that a reviewer result and every other result keep their exact bytes, for a result with `quotaExhausted`. A `provider.quota` reply still gets no `transient` and no `refusedModel`. Decision 4's `--continue-from` rules, the batch rules, and every other decision, consequence, and alternative stay in force.

Partially superseded by [ADR 0380: Use the fallback worker model when OpenCode reports a long rate limit](0380-use-the-fallback-worker-model-on-an-opencode-rate-limit.md). The replaced parts are decision 4's manual continuation condition and decision 7's fallback condition, for a worker turn with `quotaResetAt`. Decision 7's no-route fallback also requires a fallback model that is not rate limited before its reset time. The retry bound stays shared with ADR 0380. Every other decision stays in force.

Partially superseded by [ADR 0381: Run a replaced task after a former task abort](0381-run-a-replaced-task-after-a-former-task-abort.md). The replaced parts are decision 7's no-route fallback rule and failed result, for a replaced task only. Every other decision stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md).
The replaced rules are decision 1's no-route form of `refusedModel`, its rule that only the listed message forms count, and its rule that a quota never sets the field; decision 3's `refusedModel`-only worker exception; decision 5's `refusedModel`-only manual continuation condition; and decision 7's `refusedModel`-only batch fallback. A no-route worker turn now sets `transient: "no-route"`, opens the same worker model change, and grants the batch fallback without a refused-model record. A 429 `provider.go-active` reply with an unbounded, absent, or invalid `retryAfterMs` now sets `refusedModel` to the configured model. Decision 5's `refusedModel` prompt line stays in force, and this ADR adds a second line for no-route. Every other decision, consequence, and alternative of ADR 0274 stays in force, including the retirement classification and the refused-model set. A `provider.quota` reply, a plain rate limit, a context limit, a capacity failure, and a dropped connection still never set `refusedModel`.

This ADR also partially supersedes the worker model rules that ADR 0274 replaced in
[ADR 0026](0026-detect-a-changed-resolved-model-on-continue-from.md),
[ADR 0070](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md),
[ADR 0106](0106-foreground-batch-scheduling.md),
[ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md), and
[ADR 0219](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md),
each as it applies to a latest worker turn with `transient: "no-route"` instead of `refusedModel`. Every other decision, consequence, and alternative of each stays in force.

ADR 0084 and ADR 0230 are checked: a no-route turn charges its step, and the new value is a third transient class beside `capacity` and `connection`, so neither is superseded.

## Date

2026-12-17

## Context

Issue #2402 observed two OpenCode replies that the adapter classified as one. A retirement message `ModelDeprecated: Model <model> has been deprecated. Use <other model> instead.` proves that the provider retired the model. A later `provider.no-route: Model unavailable: <provider>/<model>` error does not: the same message appeared while `opencode models` still listed the model, and the model answered again about two hours later. The absence of a model in `opencode models` also proves no retirement. ADR 0274 treated an exit 1 no-route error whose message names a valid provider and model as a model refusal, so one temporary failure moved the loop and each not-yet-started item to the fallback, or skipped each such item when no fallback was set.

The same issue observed a 429 `provider.go-active` reply with `FreeLimitGoActiveError` and a `retryAfterMs` value. A short wait can outlast it, while a long or absent wait leaves the free model unusable now.

## Decision

1. **No-route is transient, never a refusal.** In `src/agents/opencode.mjs`, a terminal error of type `provider.no-route` sets `transient: "no-route"`. The type alone decides, whatever the message says. It sets no `refusedModel`. The mark needs exit code 1 and no timeout, cancel, or signal, as the other transient marks do. The `ModelDeprecated` form sets `refusedModel`, and so does a go-active reply with an unbounded, absent, or invalid `retryAfterMs` (decision 2). The turn charges its step, also on the first turn of a role, because no `refusedModel` is present.
2. **Classify go-active by its retryAfterMs.** A terminal error of type `provider.go-active` with status 429 (`FreeLimitGoActiveError`) is classified by the first present `retryAfterMs` in the error object, `data`, `data.error`, the JSON response body, or `body.error`. A finite number from 0 through 300000 ms, one constant, sets `transient: "capacity"`. A larger, absent, or invalid value (a string or a negative number is invalid) sets `refusedModel` to the model configured for the turn, on an exit code 1 turn, because the reply names no model. With no configured model, it sets no field. A context-limit, plain rate-limit, `provider.quota`, or other quota reply keeps its present class.
3. **Keep the no-route class in the turn record.** The `turns` entry of a `role` run keeps `transient: "no-route"` beside `refusedModel`, and other entries stay unchanged, because `set-model` reads the class there. The headless transcript result event already keeps `transient`.
4. **Open the worker model change for no-route.** `role set-model --worker-model` and a manual `--continue-from` accept a changed worker model when the latest worker turn failed with `transient: "no-route"`, with or without an earlier `ok` turn, and start a new worker session. The latest-turn rules are the ones of `refusedModel`: a later worker turn with neither class, or an invocation with no result, closes the exception. A CLI or effort change stays refused, other transient values do not open it, and the `refusedModel` rule for a run with no `ok` worker turn stays as it is.
5. **Limit the repeats in the headless prompt.** The headless orchestrator result prompt gets one on-demand line, only for a worker result with `transient: "no-route"` and no `mainWorkTreeChanged`: send the same turn again at most two times, then abort and name the no-route failure in the reason. A result that also carries `mainWorkTreeChanged` gets no such line, because that field orders a stop. A reviewer result and every other result keep their exact bytes.
6. **State the same limit for the interactive parent.** `docs/orchestrator/blockers-and-terminal-states.md` names `no-route` among the transient values and states the rule: dispatch the same turn again at most two times, and never when the result also carries `mainWorkTreeChanged`. Then change the worker model with `set-model` (worker turn only, after the user names a valid model), or abort and name the no-route failure in the reason.
7. **Extend the batch fallback without a refused record.** When the final attempt of a loop aborted and its last child turn is a worker turn with `transient: "no-route"`, the main work tree owner stop of ADR 0246 comes first: a reported `mainWorkTreeChanged` keeps the existing needs-owner path. Otherwise, when `--fallback-worker-model` is set, is not refused, and differs from the worker model configured in that transcript, only that loop continues with the fallback. The batch does not record the model in `refusedWorkerModels`, so each fresh queued item still starts with the primary model. The live finish handler and `continueLoop`, which also serves `batch resume`, use one shared helper, and `continueLoop` keeps the attempt-accounting guard. With no usable fallback, the loop keeps its failed result with the abort reason through the existing aborted path, which keeps the main-work-tree-change stop. A fallback that another loop refuses before the final store read does not start: the launch restores its checkpoint and ends the loop with the same failed outcome as no usable fallback. No checkpoint field or recovery state is added, and the transcript stays the only source of the model that ran.
8. **Accept the unconfirmed live shape.** The go-active event shape was seen once, and only its type, status, error name, and `retryAfterMs` are recorded. The live shape is not verified, and issue #710 tracks it.

## Consequences

- A temporary no-route failure moves no fresh item, and moves its own loop only after the run aborted and a usable fallback exists. A `ModelDeprecated` reply still moves both.
- A short go-active wait is retried as capacity, while a long or absent one lets the loop continue with the paid model.
- A no-route failure charges its step, and a first-turn no-route failure is not refunded, because it is not a model refusal.
- The `turns` entry gains the optional `transient: "no-route"` field. Older state files without it stay valid.
- The headless result prompt gains one line only for a worker no-route result with no `mainWorkTreeChanged`.
- A batch with a fallback continues the no-route loop and still starts each fresh item with the primary model.
- A hard kill gives the same result as before: a loop count higher than the transcript accounts for gets no fallback.

## Alternatives

1. **Keep no-route as a model refusal.** Not taken. The observation shows that the same message appears for an available model, so a refusal would move or skip items for a temporary failure.
2. **Treat every go-active reply as capacity.** Not taken. A long or absent wait would make the parent retry a limit that a retry cannot outlast.
3. **Record no-route in refusedWorkerModels.** Not taken. A fresh item would then start with the fallback or be skipped, although the model is not proven unavailable.

## Authors

Andro Marces

## Links

- [Issue #2402: Continue a batch with another worker model when the provider retires the model during the run](https://github.com/andromarces/agent-loops/issues/2402)
- [Pull request #2417: Classify no-route as transient and go-active by retryAfterMs](https://github.com/andromarces/agent-loops/pull/2417)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0230: Mark a dropped OpenCode provider connection as a transient failure](0230-mark-a-dropped-opencode-provider-connection-as-transient.md)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0084: Charge no step for a first Codex turn that a model refusal ends](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md)
- Implementation: `src/agents/opencode.mjs`, `src/agents/shared.mjs`, `src/role/dispatch.mjs`, `src/role/index.mjs`, `src/lib/refusal.mjs`, `src/lib/continuation.mjs`, `src/prompts/orchestrator.mjs`, `src/batch/supervisor.mjs`
- Tests: `tests/agents/opencode.errors.test.mjs`, `tests/role/dispatch.test.mjs`, `tests/role/index.set-model.test.mjs`, `tests/lib/continuation.test.mjs`, `tests/prompts/orchestrator.test.mjs`, `tests/batch/supervisor.outcomes.test.mjs`
- Docs: `docs/reference/role.md`, `docs/reference/architecture.md`, `docs/reference/usage.md`, `docs/reference/batch.md`, `docs/orchestrator/blockers-and-terminal-states.md`
- [ADR Index](README.md)
