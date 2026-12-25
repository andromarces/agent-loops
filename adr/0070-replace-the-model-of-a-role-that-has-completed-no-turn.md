# 0070. Replace the model of a role that has completed no turn

## Status

partially-superseded

Partially superseded by [ADR 0084: Charge no step for a first Codex turn that a model refusal ends](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md). The superseded part is the consequence that the runtime does not tell a refused-model failure from another first-turn failure.

Partially superseded by [ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md). The superseded parts are:

- Decision 3's rule that the role has no `ok` entry in `turns`, as it applies to the reviewer whose latest turn is a `provider-safety` refusal, with or without an earlier `ok` turn.
- Decision 5's rule that the stored session id of the role stays, as it applies to that reviewer path.
- The alternative 2 rejection of replacing the model of a role that has an `ok` turn, as it applies to that reviewer path.
- The consequence that a model that a CLI accepts and later rejects after an `ok` turn is not covered, as it applies to that reviewer path.

Partially superseded by [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md). The superseded parts, each as it applies to the worker whose latest turn failed with `refusedModel` after an earlier `ok` turn, are decision 3's no-`ok`-entry precondition, decision 5's rule that the stored session id stays, alternative 2's rejection of a model change for a role with an `ok` turn, and the consequence that a model a CLI rejects after an `ok` turn is not covered.

Partially superseded by [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md). The same parts apply to the worker whose latest turn failed with `transient: "no-route"`, with or without an earlier `ok` turn.

Partially superseded by [ADR 0313: Let the parent switch the worker model after an approved no-progress turn](0313-let-the-parent-switch-the-worker-model-after-an-approved-no-progress-turn.md). The same parts apply to the worker after an `ok` turn when the user approved the change with `--user-approved`. The consequence that the parent asks the user for the valid model on a first-turn refusal also yields when a same-CLI fallback worker model is named in the invocation. Every other decision, consequence, and alternative stays in force: decisions 1, 2, 4, and 6, alternatives 1 and 3, and every consequence except the ones stated here.

Partially superseded by [ADR 0314: Let the parent switch the worker CLI on the same run](0314-let-the-parent-switch-the-worker-cli-on-the-same-run.md). The replaced parts are decision 3's precondition, decision 5's rule that the stored session id stays, and the consequence that a model refused after an `ok` turn is not covered, each as it applies to a worker CLI change on an allowed interactive exception. The consequence that the parent asks the user for the valid model on a first-turn refusal also yields for a fallback whose CLI and model are named in the invocation. Every other decision, consequence, and alternative of ADR 0070 stays in force.

Partially superseded by [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md). The replaced part is decision 3's no-`ok` precondition, decision 5's rule that the stored session id stays, alternative 2, and the consequence about a model refused after an `ok` turn, each for the worker whose latest turn has `quotaExhausted`. Every other decision, consequence, and alternative stays in force.

## Date

2026-10-30

## Context

`role dispatch` accepts any `--worker-model` or `--reviewer-model` at init, and the model is an init field that no later call changes. A CLI that refuses the model fails only on the first turn of that role. The only repair was `abort` and a new run, which starts every role on a new session, so the worker lost its conversation history (issue #1254). Codex 0.166.0-alpha.6 refused `gpt-6.1` on the first reviewer turn after the worker turn had completed.

The issue lists two approaches: check each model before the first child turn, or let a parent operation replace the model of a role that has no completed turn.

## Decision

1. **Replace, not probe.** A new operation, `role set-model`, replaces the model of one role. The init does not probe any model.
2. **Role and value.** The call carries exactly one of `--worker-model` and `--reviewer-model`. The flag names the role and holds the new model.
3. **Preconditions.** The run is `active`, so no turn is in flight or unresolved. The role is configured. The role has no `ok` entry in `turns`, and a run with no turn history is refused. For OpenCode, the new model must stay valid with the stored effort, with the init rule. Superseded for the reviewer whose latest turn is a `provider-safety` refusal by [ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md): that reviewer takes the change with or without an earlier `ok` turn. Superseded in part for the worker whose latest turn failed with `refusedModel` after an earlier `ok` turn by [ADR 0274](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md): that worker takes a changed model. The rest of this decision stays in force.
4. **Parent only.** The call needs the stored `--parent-session` id, as `extend` does, and a child role of the run is refused through the `AGENT_LOOP_SPAWNED_RUN` marker.
5. **Record.** The change is appended to `modelChanges` as `{role, from, to, at}`. The step count, the turn history, and the stored session id of the role stay. Superseded for the reviewer provider-safety path by [ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md): a successful model change on that path clears the reviewer session id, with or without an earlier `ok` turn. Superseded in part for the worker model-refusal path by [ADR 0274](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md): a successful worker model change clears the worker session id when the latest worker turn failed with `refusedModel` after an earlier `ok` turn. The rest of this decision stays in force.
6. **Other calls.** Every other call keeps rejecting a changed model flag.

## Consequences

- A refused model costs one failed turn and one parent call.
- The operation works the same for every adapter, because it reads no CLI output and calls no CLI.
- The live check in issue #710 recorded a result for the five CLIs. Claude Code 2.1.316 and codex-cli 0.167.0-alpha.3 resumed the kept session on the new model. Copilot CLI 1.0.106-2, opencode v0.0.0-dev-481, and agy 1.4.12 kept no session id after the refused turn. Their next turn started a new conversation. OpenCode printed `"sessionID":""` on the refused turn. The executed model is not verified for agy, because its JSON output has no model field. This kept-session result covers the no-`ok`-turn model refusal, not a `provider-safety` refusal: a successful model change under [ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md) clears the reviewer session id on that path, so this result does not apply to it.
- The runtime side is tested with fake adapters: the next dispatch hands the adapter the kept session id and the new model. The adapter side is read from source, and a mocked-argv test holds a stored session id and a model together only for agy (`--conversation` and `--model`) and Copilot (`--session-id` and `--model`). The Claude Code (`--resume` and `--model`), Codex (`exec resume` and `-m`), and OpenCode (`--session` and `--model`) tests hold the session id and the model apart. This kept-session test covers the no-`ok`-turn model refusal, not a `provider-safety` refusal: a successful model change under [ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md) starts a new session on that path.
- A model that a CLI accepts and later rejects after an `ok` turn is not covered: that role needs `abort` and a new run. Superseded for the reviewer after a `provider-safety` refusal by [ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md): that reviewer takes a successful model change and starts a new session. Superseded for the worker whose latest turn failed with `refusedModel` after an earlier `ok` turn by [ADR 0274](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md): that worker takes a successful model change and starts a new session.
- The runtime does not tell a refused-model failure from another first-turn failure. The parent reads the error text and asks the user for the valid model.
- The state file gains the optional field `modelChanges`. A state file without it stays valid.

## Alternatives

1. **Probe each model at init.** Not taken. A probe is one child turn for each role, with its cost, and each CLI words its refusal in its own way, so the runtime needs a refusal reader for each of the five adapters. It also refuses an init for a model that a later turn would have accepted, for example after a quota or account change.
2. **Replace the model of a role that has an `ok` turn.** Not taken. The conversation already ran on the old model, and one session would then span two models. Taken for one case by [ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md): a successful model change for the reviewer whose latest turn is a `provider-safety` refusal, with or without an earlier `ok` turn, starts a new session, so its conversation does not span two models. Superseded in part for the worker whose latest turn failed with `refusedModel` after an earlier `ok` turn by [ADR 0274](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md): that worker takes a successful model change and starts a new session. It stays not taken for every other role and turn.
3. **Let `dispatch` accept a changed model on a role with no `ok` turn.** Not taken. It leaves the parent-session check out of a change that `extend` and `declare-pr` guard, and it weakens the rule that a later call never changes an init field.

## Authors

Andro Marces

## Links

- [Issue #1254](https://github.com/andromarces/agent-loops/issues/1254)
- [PR #1256](https://github.com/andromarces/agent-loops/pull/1256)
- Related: [ADR 0014](0014-extend-the-step-budget-of-a-live-run.md), [ADR 0041](0041-declare-the-run-pr-after-init-with-declare-pr.md)
- Implementation:
  - Source: `setModel` in `src/role/index.mjs`, `rejectInitFlagChanges` in `src/role/args.mjs`
  - Tests: `tests/role/index.set-model.test.mjs`
  - Docs: `docs/reference/role.md`, `docs/orchestrator-instructions.md`, `docs/orchestrator/child-run-guard.md`
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR Index](README.md)
