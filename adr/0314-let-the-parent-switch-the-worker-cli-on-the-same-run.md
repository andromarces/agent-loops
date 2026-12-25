# 0314. Let the parent switch the worker CLI on the same run

## Status

partially-superseded

Partially superseded by [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md). The replaced part is decision 2's list of three signals and alternative 2's `three signals`, for a latest worker turn with `quotaExhausted`. Every other decision, consequence, and alternative stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0313: Let the parent switch the worker model after an approved no-progress turn](0313-let-the-parent-switch-the-worker-model-after-an-approved-no-progress-turn.md).
The replaced parts are:

- Decision 5's rule that `set-model` cannot change the worker CLI and that a fallback on another CLI needs `abort` and a new run.
- Decision 5's rule that only a same-CLI fallback worker model counts as approval.

Every other decision, consequence, and alternative of ADR 0313 stays in force.

This ADR partially supersedes
[ADR 0070: Replace the model of a role that has completed no turn](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md).
The replaced parts are decision 3's precondition, decision 5's rule that the stored session id stays, and the consequence that a model refused after an `ok` turn is not covered, each as it applies to a worker CLI change on an allowed interactive exception.
The consequence that the parent asks the user for the valid model on a first-turn refusal also yields for a fallback whose CLI and model are named in the invocation.
Every other decision, consequence, and alternative of ADR 0070 stays in force.

This ADR partially supersedes
[ADR 0084: Charge no step for a first Codex turn that a model refusal ends](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md).
The replaced part is alternative 3's parent action for a named fallback worker CLI on the interactive path.
Every other decision, consequence, and alternative of ADR 0084 stays in force.

This ADR partially supersedes
[ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md).
The replaced part is the consequence that names the ADR 0070 rule for other roles on this worker CLI path.
Every other decision, consequence, and alternative of ADR 0180 stays in force.

This ADR partially supersedes
[ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md).
The replaced part is the interactive consequence at line 81 that names `set-model` as a worker model change only.
Its rule that a first-turn `refusedModel` keeps the stored session stays in force for a model change on the same CLI only.
Batch and headless behavior stay unchanged.
Every other decision, consequence, and alternative of ADR 0274 stays in force.

This ADR partially supersedes
[ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md).
The replaced parts are decision 4 and decision 6, only for the interactive path that allows a worker CLI change with `--worker-model`.
Every other decision, consequence, and alternative of ADR 0276 stays in force.

## Date

2026-12-25

## Context

ADR 0313 lets the parent replace a worker model on the same run.
It still requires `abort` and a new run when the fallback worker is on another CLI.
The new run loses the reviewer session and turn history (issue #2524).

ADR 0183 already allows a reviewer CLI switch after a provider-safety refusal.

## Decision

1. **Worker CLI option.** `role set-model` accepts `--worker <cli>` with `--worker-model` and an optional `--worker-effort`.
   An omitted effort clears the stored worker effort.
2. **Same signals.** A changed worker CLI needs a latest worker turn with `refusedModel`, a latest worker turn with `transient: "no-route"`, or `--user-approved`.
   The check applies with or without an earlier `ok` worker turn.
3. **Same-CLI value.** A `--worker` value that names the stored CLI is not a CLI change.
   It follows the existing model rules and records no `cliChanges` entry.
4. **Validation.** The target CLI, model, and effort follow the init rules.
   A target that cannot hold a stored `--worker-no-shell` or `--worker-no-browser` restriction is refused.
5. **New session.** A successful worker CLI change clears the worker session and its conversation marks.
   The next worker turn starts a new session with the init task.
   The reviewer session, `stepsUsed`, turn history, and PR stay unchanged.
   `keptTurnEndPids` stays in role state and in the next turn role object.
   ADR 0240 decisions 6 and 8 need it there, and no adapter reads it.
6. **Record and scope.** A CLI change appends `{role:"worker", from, to, at}` to `cliChanges` and returns `kind` and `previousKind`.
   A refused call writes no state.
   Worker and reviewer change flags in one call stay refused.
   The change applies to interactive `role` runs only.
7. **Parent rule.** A fallback worker CLI named in the invocation counts as approval only when the invocation names both CLI and model.
   With no model named, the parent asks for it.

## Consequences

- A fallback worker on another CLI no longer needs `abort` and a new run.
- The reviewer keeps its session and the run keeps its history.
- A target CLI must still prove the stored worker restrictions.

## Alternatives

1. **Keep abort for a worker CLI change.** Not taken. It loses the reviewer session and turn history.
2. **Allow a worker CLI change without the three signals.** Not taken. It would replace a working worker conversation.

## Authors

Andro Marces

## Links

- [Issue #2524: Let the parent switch the worker CLI on the same run](https://github.com/andromarces/agent-loops/issues/2524)
- [Pull request #2530: feat: allow worker CLI switch in set-model](https://github.com/andromarces/agent-loops/pull/2530)
- [ADR 0070: Replace the model of a role that has completed no turn](0070-replace-the-model-of-a-role-that-has-completed-no-turn.md)
- [ADR 0084: Charge no step for a first Codex turn that a model refusal ends](0084-charge-no-step-for-a-first-codex-turn-that-a-model-refusal-ends.md)
- [ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md)
- [ADR 0183: Let the parent switch the reviewer CLI after a provider-safety refusal](0183-let-the-parent-switch-the-reviewer-cli-after-a-provider-safety-refusal.md)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md)
- [ADR 0313: Let the parent switch the worker model after an approved no-progress turn](0313-let-the-parent-switch-the-worker-model-after-an-approved-no-progress-turn.md)
- [ADR 0240: Warn for a kept pid of an earlier turn end on POSIX](0240-warn-for-a-kept-pid-of-an-earlier-turn-end-on-posix.md)
- [Implementation: set-model](../src/role/index.mjs)
- [Implementation: role args](../src/role/args.mjs)
- [Implementation: help](../src/help.mjs)
- [Implementation: orchestrator blockers](../docs/orchestrator/blockers-and-terminal-states.md)
- [Implementation: starting a run](../docs/orchestrator/starting-a-run.md)
- [Implementation: role reference](../docs/reference/role.md)
- [Test: set-model](../tests/role/index.set-model.test.mjs)
- [Test: kept pid warning after dispatch](../tests/role/dispatch.kept-pids.test.mjs)
- [ADR Index](README.md)
