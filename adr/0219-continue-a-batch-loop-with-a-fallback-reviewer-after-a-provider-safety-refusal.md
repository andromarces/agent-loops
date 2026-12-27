# 0219. Continue a batch loop with a fallback reviewer after a provider-safety refusal

## Status

partially-superseded

Partially superseded by [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md). The replaced parts are decision 4's rule that a worker-turn refusal keeps the failed loop, and decision 6's rule that the worker role stays exact on a continuation. For manual `--continue-from`, the decision 6 worker exception follows the latest-worker-invocation rule with no final-abort condition; a later worker invocation without a result, or a result without `refusedModel`, closes it. Only the batch selection in decision 4 requires the final attempt to have aborted on a worker turn with `refusedModel`. Partially superseded by [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md): the same decision 4 and decision 6 rules also apply to a worker turn with `transient: "no-route"`, the latest-worker-invocation rule opens for it, and only the batch selection requires the final aborted attempt. Every other decision, consequence, and alternative stays in force.

Partially superseded by [ADR 0381: Run a replaced task after a former task abort](0381-run-a-replaced-task-after-a-former-task-abort.md). The replaced part is decision 4's rule that another abort keeps the failed loop, for a replaced task only. Every other decision stays in force.

## Supersedes

This ADR partially supersedes
[ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md).
The replaced part is decision 2's rule that a role kind, model, or effort that differs from the
earlier run is always refused. For the reviewer only, when the earlier transcript's final attempt
ended aborted with a provider-safety refusal as its last child turn, a changed reviewer CLI or model,
with its effort, is allowed and starts a new session. An effort-only change remains refused, and the
orchestrator, worker, and cwd checks stay exact. Every other decision, consequence, and alternative
of ADR 0026 stays in force.

This ADR partially supersedes
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced parts are decision 12's rule that a loop which ends on a nonzero headless exit gets no
automatic retry, and alternative 6's rejection of automatic retry, for one case only: a loop whose
last reviewer turn ends with the stored provider-safety refusal, a fallback reviewer is configured,
and this loop has not used it yet. Every other failed loop keeps decision 12, and every other
decision, consequence, and alternative of ADR 0106 stays in force.

## Date

2026-12-09

## Context

[ADR 0180](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md) and
[ADR 0183](0183-let-the-parent-switch-the-reviewer-cli-after-a-provider-safety-refusal.md) let an
interactive parent move the reviewer to another model or CLI after a provider-safety refusal. A
headless run holds no role state, so those ADRs keep its abort. A batch runs each loop as a headless
run, so a reviewer refusal ends the loop as `failed` with reason `aborted`, and the owner has to
start a separate review-only run by hand ([issue #2220](https://github.com/andromarces/agent-loops/issues/2220)).

The batch already owns the work tree, the branch, the transcript, and the remaining step budget. It
can therefore continue the same head on another reviewer without a fresh role run.

## Decision

1. **Three start options.** `batch start` accepts `--fallback-reviewer <cli>`, and optionally
   `--fallback-reviewer-model <model>` and `--fallback-reviewer-effort <level>`. They are
   validated like `--reviewer`, `--reviewer-model`, and `--reviewer-effort`, including the
   OpenCode pair rule that an effort needs an explicit model. A model or effort without
   `--fallback-reviewer` is refused, and so is a fallback whose CLI and model equal the primary
   reviewer's. Both refusals exit 2 before any state write, because the same prompt is never resent
   to the reviewer that refused.
2. **Stored settings.** The fallback CLI, model, and effort are stored in the batch settings and
   shown in the resolved settings and by `batch status`. `batch resume` reuses them.
3. **One relaunch for one refusal.** When a loop's headless run ends aborted, its last reviewer turn
   ended with `"refusal": "provider-safety"`, a fallback is set, and this loop has not used it, the
   batch relaunches the loop once. The relaunch keeps the loop's work tree, branch, transcript, and
   remaining steps, and uses the fallback reviewer in place of the reviewer. It runs through the
   existing reconcile and resume path, so it continues the same head. When reconcile does not
   return `resume`, the loop keeps main's result for that reconcile outcome. The loop records
   `fallbackUsed` and the fallback reviewer, and `batch status` shows them.
4. **Only the stored class selects the relaunch.** The batch reads the runtime-owned `refusal`
   field of the last reviewer result in the transcript or state. It never reads error text or child
   response text. A worker-turn refusal, a capacity error, any other abort, a second refusal after
   the fallback, and a run with no fallback set all keep the existing behavior: the loop fails with
   the existing reason. Superseded in part for a worker-turn refusal with a fallback worker model by [ADR 0274](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md): that loop continues with the fallback worker model, and fresh queued items start with the fallback or skip when the selected worker model is unavailable.
5. **The headless run keeps its abort.** ADR 0180 and ADR 0183 still own a headless run's abort on a
   provider-safety refusal. Only the batch relaunches, and only once.
6. **A continuation may change the reviewer after the refusal.** On `--continue-from`, the exact role
   equality check keeps every case except one: when the earlier transcript's final attempt ended
   aborted and its last child turn is a provider-safety refusal, the reviewer CLI or model may
   change, with its effort. An effort-only change stays refused, because the same CLI and model
   would receive the same prompt. A changed reviewer clears its `sessionId`, `sessionUnconfirmed`,
   and `conversationReplaced` marks, starts a new session with the init task, and records the change
   in the same `cliChanges` and `modelChanges` records that `role set-model` writes. The
   orchestrator and worker roles and the cwd check keep the exact equality rule, except that for manual `--continue-from` the worker model may change with the same CLI and effort when the transcript's latest worker invocation has a result with `refusedModel`, with no final-abort condition; a later worker invocation without a result, or a result without `refusedModel`, closes the exception. The batch selection keeps its final-abort rule (superseded for that worker case by [ADR 0274](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)).
   [ADR 0183](0183-let-the-parent-switch-the-reviewer-cli-after-a-provider-safety-refusal.md) owns
   this continuation rule.
7. **Apply the sandbox rule on every allowed reviewer switch.** A stored `read-only` or
   `workspace-write` reviewer sandbox with a non-Codex fallback is refused with exit 2 before any
   state write, and the refusal names `--reviewer-sandbox`. The same refusal applies to a
   continuation only when decision 6's exception applies, because the reviewer CLI changes after
   the provider-safety refusal. Every other continuation reaches main's role check and keeps its
   exit 1. A stored `none` sandbox is cleared when the reviewer switches to a non-Codex CLI. A
   Codex-to-Codex switch keeps the recorded mode (ADR 0038 decision 6).

## Consequences

- A batch loop can continue the same head with another reviewer after one provider-safety refusal.
  The owner no longer starts a separate review-only run for that case.
- The fallback reviewer runs in a new session. The refused review conversation is not resumed,
  because the same prompt is never resent to the reviewer that refused.
- The step budget spans the relaunch. A loop with no remaining steps fails with
  `step-budget-exhausted` instead of relaunching.
- A second refusal after the fallback fails the loop with reason `aborted`, and the owner still
  resolves it.
- The loop checkpoint gains the optional `fallbackUsed` and `fallbackReviewer` fields. A
  checkpoint without them stays valid. The fields are written only after the fallback child starts.
- A continued run may change the reviewer CLI or model after the refusal, with its effort, so the
  batch relaunch reaches the real continuation validation instead of failing on a changed reviewer.
  An effort-only change remains refused.
- A stored Codex containment cannot move silently to a non-Codex fallback. The start refuses the
  pair, and a `none` mode is not passed. On a continuation, that exit-2 refusal applies only to the
  provider-safety switch; every other reviewer change keeps main's exit 1.
- The batch manifest settings gain the optional `fallbackReviewer` field. A batch written without
  it stays valid and relaunches nothing.

## Alternatives

1. **Stop the loop as `needs-owner` with a resume decision.** Not taken. The batch already knows a
   safe reviewer, and an owner decision adds one more manual step.
2. **Change the reviewer model or CLI in the headless run.** Not taken. ADR 0180 and ADR 0183 keep
   the headless abort, because a headless run holds no role state.
3. **Retry any aborted loop.** Not taken. Only the stored provider-safety refusal proves that another
   reviewer can answer the same prompt; a capacity error or another abort can repeat.
4. **Retry more than once.** Not taken. A second refusal after the fallback fails the loop, so a
   batch cannot loop over reviewers.

## Authors

Andro Marces

## Links

- [Issue #2220: Let a batch loop continue with another reviewer after a provider safety refusal](https://github.com/andromarces/agent-loops/issues/2220)
- [PR #2226: Continue a batch loop with a fallback reviewer after a provider-safety refusal](https://github.com/andromarces/agent-loops/pull/2226)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0180: Let the parent switch the reviewer model after a provider-safety refusal](0180-let-the-parent-switch-the-reviewer-model-after-a-provider-safety-refusal.md)
- [ADR 0183: Let the parent switch the reviewer CLI after a provider-safety refusal](0183-let-the-parent-switch-the-reviewer-cli-after-a-provider-safety-refusal.md)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- Implementation: `createLoopLauncher` in `src/batch/launch.mjs`, `finishChild` and `continueLoop` in `src/batch/supervisor.mjs`, `childArguments` in `src/batch/worker.mjs`, `parseBatchArgs` in `src/batch/args.mjs`
- Tests: `tests/batch/supervisor.outcomes.test.mjs`, `tests/batch/args.test.mjs`, `tests/batch/cli.test.mjs`, `tests/batch/steps.test.mjs`
- Docs: `docs/reference/batch.md`, `docs/orchestrator/batch-runs.md`, `src/help.mjs`
- [ADR Index](README.md)
