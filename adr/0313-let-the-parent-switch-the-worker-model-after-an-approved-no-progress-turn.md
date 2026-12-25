# 0313. Let the parent switch the worker model after an approved no-progress turn

## Status

partially-superseded

Partially superseded by [ADR 0314: Let the parent switch the worker CLI on the same run](0314-let-the-parent-switch-the-worker-cli-on-the-same-run.md). The replaced parts are decision 5's rule that `set-model` cannot change the worker CLI and that a fallback on another CLI needs `abort` and a new run, decision 5's rule that only a same-CLI fallback worker model counts as approval, and the consequence that names the no-progress stop condition for the worker CLI fallback path. Every other part stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0070: Replace the model of a role that has completed no turn](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md).
The replaced parts for the approved worker `ok`-turn path are:

- Decision 3's rule that the role has no `ok` entry in `turns`.
- Decision 5's rule that the stored session id of the role stays.
- Alternative 2's rejection of replacing the model of a role with an `ok` turn.
- The consequence that a model rejected after an `ok` turn is not covered.

This ADR also replaces, with or without an earlier `ok` turn, the consequence that the parent asks the user for the valid model on a first-turn refusal when a same-CLI fallback worker model is named in the invocation. Where an existing exception already allows the model change, that named fallback answers the model choice and needs no `--user-approved` flag.

Every other decision, consequence, and alternative of ADR 0070 stays in force.

This ADR partially supersedes
[ADR 0084: Charge no step for a first Codex turn that a model refusal ends](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md).
The replaced part is alternative 3's rule that the parent must ask the user for a valid model after a refused model, when a same-CLI fallback worker model is named in the invocation. The refund rule and every other decision, consequence, and alternative of ADR 0084 stay in force.

This ADR partially supersedes
[ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md).
The replaced parts are:

- Decision 1's rule that every other role and turn keeps ADR 0070's no-`ok` precondition, for the approved worker `ok`-turn path.
- The consequence that a provider refusal an adapter does not mark with `refusal: "provider-safety"` keeps the ADR 0070 rule for every role, for that same path.

Every other decision, consequence, and alternative of ADR 0180 stays in force.

This ADR partially supersedes
[ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md).
The replaced part is decision 6's rule that the parent asks the user to name a valid model after the no-route retries, when a same-CLI fallback worker model is named in the invocation. Every other decision, consequence, and alternative of ADR 0276 stays in force.

## Date

2026-12-25

## Context

Issue #2518 observed a worker model that kept answering but made no progress.
Each turn ended with `status: "ok"`, so the worker model exceptions of
[ADR 0070](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md),
[ADR 0274](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md),
and [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md) did not open.
The parent aborted the run and lost the reviewer session and turn history.

## Decision

1. **Explicit approval flag.** `role set-model` accepts `--user-approved` only with `--worker-model`.
   The flag is refused with `--reviewer-model` and on every other operation through the misplaced-flag path.
2. **Approved worker reset.** With `--user-approved`, `set-model --worker-model` accepts a change after any `ok` worker turn.
   It clears the worker session id and session markers, as the existing worker exception does.
   The next worker turn starts a new session with the init task.
3. **Keep the other refusals.** A run that is not `active`, a run with no turn history, a reviewer change, and the same call without the flag stay refused.
   An unchanged model stays an idempotent success with no state write.
4. **Keep run state.** The reviewer session, `stepsUsed`, the turn history, and the declared PR stay unchanged.
5. **Parent rule.** A worker turn that ends `ok` with an unchanged `workTree.head` and a clean work tree is unproven when the prompt asked for a change.
   After two such turns in a row, the parent asks the user about a model change.
   A fallback worker model named in the invocation for the same worker CLI counts as approval.
   With that fallback, the parent passes `--user-approved` and asks nothing.
   With no named fallback model, the parent passes the flag only after the user approves.
   The same fallback rule answers the request for a valid model after a refused model or a no-route failure.
   `set-model` cannot change the worker CLI; a fallback on another CLI needs `abort` and a new run with the remaining steps.

## Consequences

- An approved worker model change no longer needs abort and a new run.
- The reviewer keeps its session and the run keeps its history.
- The flag needs user approval, so an automatic loop cannot split a worker conversation without that approval.
- The unchanged-head rule gives the parent a stop condition before more no-progress turns.

## Alternatives

1. **Allow any worker model change after an `ok` turn without approval.** Not taken. It would split a normal worker conversation.
2. **Detect no-progress turns in the runtime.** Not taken. The runtime cannot prove that no code change means no progress.

## Authors

Andro Marces

## Links

- [Issue #2518: Let the parent switch the worker model when an ok worker stops making progress](https://github.com/andromarces/agent-loops/issues/2518)
- [Pull request #2523: fix: allow approved worker model switch after ok turn](https://github.com/andromarces/agent-loops/pull/2523)
- [ADR 0070: Replace the model of a role that has completed no turn](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md)
- Implementation: `src/role/index.mjs`, `src/role/args.mjs`, `src/help.mjs`, `docs/orchestrator/blockers-and-terminal-states.md`, `docs/reference/role.md`
- [ADR Index](README.md)
