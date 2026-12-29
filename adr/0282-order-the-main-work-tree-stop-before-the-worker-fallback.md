# 0282. Order the main work tree owner stop before the worker fallback

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md).
The replaced parts are decision 7's rule that a loop whose final attempt aborted on a worker turn
with `refusedModel` continues with the fallback worker model, and part of decision 9. For a
refused result that also reports a main work tree change, the owner stop of
[ADR 0246](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md) now comes first.
After an owner `resume`, the loop can continue with the fallback model, or fail when no usable
fallback exists. A stop gate that refuses keeps `failed` with reason `aborted`, not a reason
that names the refused model. After an owner `resume` with no usable fallback, decision 9's
reason that names the refused model still applies.

This ADR partially supersedes
[ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md).
The replaced part is decision 5's continuation for a refused result. That continuation now uses
the fallback worker model, never the refused model, and fails when no usable fallback exists.
Every other decision of ADR 0246 stays in force.

[ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md) decision 7 stays in force.
The no-route path keeps its present order and the model it uses after an owner `resume`.

## Date

2026-12-17

## Context

A worker result can carry both `refusedModel` and `mainWorkTreeChanged`. A long go-active reply
can set the first in the middle of a turn, and a main work tree edit during that turn sets the
second. The batch selected the worker fallback before it read the main work tree change. A usable
fallback then continued the loop, or its absence failed it, and the changed main work tree got no
owner decision. The no-route path already checked the main work tree change first.

## Decision

1. **Record first.** On the live child exit and on the resume from a recorded exit, record the
   refused model in the manifest before any stop or fallback. One shared rule serves both paths.
2. **Stop second.** A reported main work tree change takes the ADR 0246 owner stop before the
   fallback, with or without a usable fallback model.
3. **Keep the gate result.** When the ADR 0246 gate refuses the stop for a dirty work tree or an
   unpushed branch, the loop keeps `failed` with reason `aborted`. No fallback starts, and the
   manifest still holds the refused model.
4. **Resume with the fallback.** After the owner answers `resume`, the loop continues the same
   transcript with the fallback model, never with the refused model. When no usable fallback
   exists then, the loop fails with `worker-model-refused: <model>`. An `abandon` answer keeps
   its present result.
5. **Keep the final read.** A fallback that another loop refuses before the final store read does
   not start. The launch keeps its selection and applies the last store read.
6. **Keep the other paths.** A result with only `refusedModel` keeps its present behavior and runs
   no added work tree or remote read. The no-route path and the reviewer provider-safety fallback
   keep their order.
7. **Write nothing twice.** A repeated resume of an unchanged state writes nothing to the store.

## Consequences

- A refused worker result that also reports a main work tree change can reach the owner decision.
- After a resume, the loop can run on the fallback model or end with a reason that names the
  refused model. It never runs the refused model again.
- A dirty or unpushed loop work tree keeps the aborted failure and its refused-model record.
- The manifest records the refused model even when the stop gate refuses the owner decision.

## Alternatives

1. **Let the fallback win, then stop later.** Not taken. The fallback starts a new attempt on a work tree the owner has not checked.
2. **Treat a reported change as no-route only.** Not taken. The two classes have different records, and a refusal can arrive with a change.
3. **Fail without offering the stop.** Not taken. ADR 0246 already owns this stop and the decision protocol.

## Authors

Andro Marces

## Links

- [Issue #2420: Let the main work tree owner stop come before the fallback worker model after a model refusal](https://github.com/andromarces/agent-loops/issues/2420)
- [PR #2430: Order the main work tree owner stop before the worker fallback](https://github.com/andromarces/agent-loops/pull/2430)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0276: Classify a no-route worker failure and a go-active reply](0276-classify-a-no-route-and-a-go-active-worker-reply.md)
- Implementation: `workerRefusalStep`, `finishChild`, and `continueLoop` in `src/batch/supervisor.mjs`
- Tests: `tests/batch/supervisor.recovery.test.mjs`, `tests/batch/supervisor.outcomes.test.mjs`
- Docs: `docs/reference/batch.md`, `docs/orchestrator/batch-runs.md`, and the batch help in `src/batch/cli.mjs`
- [ADR Index](README.md)
