# 0405. Stop a headless run on a main work tree change

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md). The replaced parts are decision 1's need for an abort action as the last non-gate event, and decision 7. A runtime stop event now counts as that abort, and the headless prompt holds no stop rule. The interactive parent keeps its stop rule, and every other decision stays in force.

This ADR partially supersedes [ADR 0242: Report a fast-forward that keeps unchanged local edits as mainWorkTreeFastForward](0242-report-a-fast-forward-that-keeps-unchanged-local-edits.md). The replaced part is decision 5's clause that the headless prompt states the cases that keep `mainWorkTreeChanged`. The rest stays in force.

This ADR partially supersedes [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md). The replaced part is the `mainWorkTreeChanged` entry in the field list of decision 1. The rest stays in force.

## Date

2026-12-28

## Context

A batch loop stopped for a main work tree change only when the orchestrator model chose to abort (issue #2761). A live run on 2026-12-28, at commit efe027ef, showed the gap. An OpenCode orchestrator ran the reviewer and finished. The loop ended `succeeded` and named the change only under `open`.

## Decision

1. **The runtime stops.** A worker turn whose result carries a non-empty `mainWorkTreeChanged` ends the run on exit 1. No orchestrator turn, child turn, or finish follows. The result status does not matter.
2. **Cover every headless run.** The rule needs no flag, and covers a run in a batch or outside one. The interactive parent keeps its own rule.
3. **Record the stop.** The runtime writes a `main-work-tree-stop` event with `paths`, `reason`, and `stepsUsed`. The batch reads it as the abort, so decisions 2 to 6 of ADR 0246 apply. The pull request lookup of the turn runs first, so the transcript names the pull request.
4. **Mark the stop as due.** The worker `result` event carries `mainWorkTreeStopDue: true`, and so does the `main-work-tree` event of a fatal turn. A continuation stops on a mark with no later stop event. It stops before any orchestrator or child turn.
5. **Resume past an old change.** A recorded stop event answers the mark, so a continuation does not stop on it. Each worker turn takes a new baseline, so an unchanged old edit is not reported again. A new change stops the run again.
6. **Keep the report-only fields.** `mainWorkTreeFastForward` and `mainWorkTreeChangedInTurn` do not stop a run.

## Consequences

- A standalone headless run exits 1 and prints the paths. The user checks the change, then continues the run with `--continue-from`.
- A run with no `--transcript` records no stop and cannot continue.
- A change on the last step exits 1, not 2. With no step left, `batch resume` fails the loop with `step-budget-exhausted` and starts no child.
- A transcript from an earlier version holds no mark, so it keeps its present result.
- The gate of ADR 0246 decision 3 is unchanged. A loop with uncommitted or unpushed work keeps `failed` with reason `aborted`.
- A canceled worker turn with a change now stops at the continuation, before a new worker turn. Uncommitted edits of that turn then fail the batch loop, which keeps its work tree.
- The loop report of such a continuation holds no last turn. The worker record stays in the transcript.

## Alternatives

1. **Refuse only the next child turn and the finish.** Not taken. The orchestrator would take one more turn, which costs tokens and needs prompt text.
2. **Write an abort action.** Not taken. The record would state an action that no model returned.
3. **Limit the stop to batch loops.** Not taken. The child would need a new flag, and a headless orchestrator had to stop in both cases.
4. **Stop on any earlier change record.** Not taken. A transcript from an earlier version would change its result.

## Authors

Andro Marces

## Links

- [Issue #2761: Enforce the main work tree stop in the runtime of a batch loop](https://github.com/andromarces/agent-loops/issues/2761)
- [PR #2768: Enforce the main work tree stop in the headless runtime](https://github.com/andromarces/agent-loops/pull/2768)
- [ADR 0242: Report a fast-forward that keeps unchanged local edits as mainWorkTreeFastForward](0242-report-a-fast-forward-that-keeps-unchanged-local-edits.md)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md)
- [ADR 0282: Order the main work tree owner stop before the worker fallback](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md)
- Code:
  - Stop: `runLoop` in `src/runtime.mjs`
  - Due mark reader: `unstoppedMainWorkTreeChange` in `src/lib/gate.mjs`
  - Abort reader: `abortingEvent` in `src/lib/refusal.mjs`, and `mainWorkTreeChangedFromData` in `src/batch/steps.mjs`
- Docs: `docs/reference/usage.md` and `docs/reference/batch.md`
- Tests: `tests/runtime.test.mjs`, `tests/cli.continue-from.test.mjs`, and `tests/batch/supervisor.recovery.test.mjs`
- [ADR Index](README.md)
