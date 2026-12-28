# 0405. Stop a headless run on a main work tree change

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md). Three parts are replaced, and every other part stays in force:

- Decision 1's definition of an aborted attempt. A runtime stop counts too, whatever exit followed its record.
- Decision 3's `failed` result for an interrupted loop with a pending stop.
- Decision 7. The headless prompt holds no stop rule, and the interactive parent keeps its own.

This ADR partially supersedes [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md). The replaced part is the `mainWorkTreeChanged` entry in the field list of decision 1. The rest stays in force.

## Date

2026-12-28

## Context

A batch loop stopped for a main work tree change only when the orchestrator model chose to abort (issue #2761). A live run on 2026-12-28, at commit efe027ef, showed the gap. An OpenCode orchestrator ran the reviewer and finished. The loop ended `succeeded` and named the change only under `open`.

## Decision

1. **The runtime stops.** A worker turn whose result carries a non-empty `mainWorkTreeChanged` ends the run on exit 1. No orchestrator turn, child turn, or finish follows. The result status does not matter. A canceled or fatal worker turn is outside this stop, because no worker envelope reaches the orchestrator.
2. **Cover every headless run.** The rule needs no flag, and covers a run in a batch or outside one. The interactive parent keeps its own rule.
3. **One record holds the stop.** The worker `result` event carries `mainWorkTreeStop: true`. That event is the only evidence, so no exit between two writes can lose the stop.
4. **A stop is pending until a later run segment.** The batch also treats a stop as answered when the loop started a later attempt. It resolves a pending stop before the budget check, the reconciliation, and any new attempt. This covers exit 1, an interrupt, and a lost process.
5. **The owner decides.** A pending stop takes the `main-work-tree-changed` decision of ADR 0246. After the answer, the rules of a `needs-owner` loop apply.
6. **The gate keeps its strength.** An uninterrupted attempt with a refused gate keeps `failed` with reason `aborted`. An interrupted loop with a refused gate stays `interrupted`, and the batch reads `paused`. It starts no attempt and prints the reason and the changed paths.
7. **Final-attempt readers count the stop.** The refusal, no-route, and rate-limit readers treat a runtime stop as the abort. This covers their rules in ADRs 0282, 0380, and 0381.
8. **A continuation is the answer of the user.** It prints one warning that names the paths. The first orchestrator turn receives the result prompt of the stopped worker turn. That result stays due until an orchestrator action follows it.
9. **Keep the report-only fields.** `mainWorkTreeFastForward` and `mainWorkTreeChangedInTurn` do not stop a run.

## Consequences

- A standalone headless run exits 1 and prints the paths. The user checks the change, then continues the run with `--continue-from`.
- A run with no `--transcript` keeps no record of the stop.
- A change on the last step exits 1, not 2. The batch still offers the owner decision first. A `resume` answer then fails the loop with `step-budget-exhausted`.
- A transcript from an earlier version holds no mark, so it keeps its present result.
- A canceled or fatal worker turn keeps its earlier result, including the recovery of uncommitted work after an interrupt.
- A held loop needs a clean and pushed work tree before `batch resume` offers the decision.

## Alternatives

1. **Write a second stop event.** Not taken. An exit between the two writes would lose the stop.
2. **Stop the continuation before its first turn.** Not taken. A model probe could run first, and a probe failure could lose the stop.
3. **Refuse only the next child turn and the finish.** Not taken. The orchestrator would take one more turn, which costs tokens and needs prompt text.
4. **Write an abort action.** Not taken. The record would state an action that no model returned.
5. **Limit the stop to batch loops.** Not taken. The child would need a new flag, and a headless orchestrator had to stop in both cases.

## Authors

Andro Marces

## Links

- [Issue #2761: Enforce the main work tree stop in the runtime of a batch loop](https://github.com/andromarces/agent-loops/issues/2761)
- [PR #2768: Enforce the main work tree stop in the headless runtime](https://github.com/andromarces/agent-loops/pull/2768)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md)
- [ADR 0282: Order the main work tree owner stop before the worker fallback](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md)
- Code:
  - Stop and record: `runLoop` in `src/runtime.mjs`
  - Stop reader: `mainWorkTreeStopEvent` in `src/lib/refusal.mjs`
  - Pending stop: `pendingStopFromData` in `src/batch/steps.mjs`
  - Held loop and decision: `finishChild` and `continueLoop` in `src/batch/supervisor.mjs`
  - Pending stop at launch: `runLaunch` in `src/batch/launch.mjs`
  - Continuation delivery: `stoppedTurnFromTranscript` in `src/lib/continuation.mjs`
- Docs: `docs/reference/usage.md` and `docs/reference/batch.md`
- Tests: `tests/runtime.test.mjs`, `tests/cli.continue-from.test.mjs`, and `tests/batch/supervisor.recovery.test.mjs`
- [ADR Index](README.md)
