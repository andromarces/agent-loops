# 0405. Stop a headless run on a main work tree change

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md). Three parts are replaced, and every other part stays in force:

- Decision 1's definition of an aborted attempt. A runtime stop counts too, whatever exit followed its record.
- Decision 3's `failed` result for a pending runtime stop, except after an exit 1 that the supervisor settles.
- Decision 7. The headless prompt holds no stop rule, and the interactive parent keeps its own. Its rule to leave the change to the user stays.

This ADR also partially supersedes [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md). The replaced part is decision 10's `unverified-steps` result for a failed read that decision 6 below holds. Every other part stays in force.

## Date

2026-12-28

## Context

A batch loop stopped for a main work tree change only when the orchestrator model chose to abort (issue #2761). A live run on 2026-12-28, at commit efe027ef, showed the gap. An OpenCode orchestrator ran the reviewer and finished. The loop ended `succeeded` and named the change only under `open`.

## Decision

1. **The runtime stops.** A worker turn whose result carries a non-empty `mainWorkTreeChanged` ends the run on exit 1. No orchestrator turn, child turn, or finish follows. The result status does not matter. A canceled or fatal worker turn is outside this stop, because no worker envelope reaches the orchestrator.
2. **Cover every headless run.** The rule needs no flag, and covers a run in a batch or outside one. The interactive parent keeps its own rule.
3. **One record holds the stop.** The worker `result` event carries `mainWorkTreeStop: true`. That event is the only evidence, so no exit between two writes can lose the stop.
4. **A stop is pending until a later attempt.** One gate checks it before a route settles, reconciles, or starts an attempt. This covers exit 1, an interrupt, a lost process, and a queued task replacement. At settlement, only exit 1, exit 130, or no proven exit reach the gate.
5. **The attempt count binds the answer.** A later attempt that wrote no run segment leaves the loop `needs-owner` with reason `unverified-steps`. No new field records the answer.
6. **A failed read holds the loop.** At settlement and at launch, a loop with an earlier attempt stays `interrupted` and starts no child. The output names the read error code. `batch resume` reads again, then classifies the stop and the recorded exit. It also selects the reviewer fallback that the settlement could not select.
7. **The hold has a fixed reach.** At settlement, exits 0, 2, and 4 keep their path, and so does an interrupted run. On a resume, the hold covers a held loop, an unread attempt, and an answered stop. Every other loop keeps `unverified-steps` after a failed read there. A missing or invalid transcript holds no mark, so its route keeps its result. A task replacement that signals the child also keeps `unverified-steps`.
8. **The CLI tries the continuation read twice.** A failure there precedes the first write of the run, so no hold covers it. ADRs 0115, 0251, and 0253 count batch reads, so this changes none of them.
9. **The owner decides.** A pending stop takes the `main-work-tree-changed` decision of ADR 0246. After the answer, the rules of a `needs-owner` loop apply.
10. **The work tree gate keeps its strength.** An exit 1 that the supervisor settles keeps `failed` with reason `aborted` after a refusal. Every other route keeps `interrupted`, and the batch reads `paused`. No attempt starts, and the output names the changed paths. A resume of an answered stop reads the work tree one time, before the attempt starts.
11. **Final-attempt readers count the stop.** The refusal, no-route, and rate-limit readers treat a runtime stop as the abort. This covers their rules in ADRs 0282, 0380, and 0381.
12. **A continuation is the answer of the user.** It prints one warning that names the paths. The first orchestrator turn receives the result of the stopped worker turn, and a refusal in it directs no abort.
13. **The result stays due until an orchestrator action follows it.** Another `--transcript` file takes a copy. A repair turn in another conversation takes it again. A batch holds a loop whose resumed turn failed.
14. **Keep the report-only fields.** `mainWorkTreeFastForward` and `mainWorkTreeChangedInTurn` do not stop a run.

## Consequences

- A standalone headless run exits 1 and prints the paths. The user checks the change, then continues the run with `--continue-from`.
- A run with no `--transcript` keeps no record of the stop.
- A change on the last step exits 1, not 2. The batch still offers the owner decision first. A `resume` answer then fails the loop with `step-budget-exhausted`.
- A readable transcript from an earlier version holds no mark, so it keeps its earlier result.
- With a readable transcript, a canceled or fatal worker turn keeps its earlier result. That includes the recovery of uncommitted work after an interrupt.
- With an unreadable transcript, an exit 1 and an unknown exit are held. Without the hold, both end `failed`.
- A held pending stop needs a clean and pushed work tree before `batch resume` offers the decision.

## Limits

The guarantee covers one fault on a route: a process exit, a failed transcript read, or a failed orchestrator turn. The cases below can still leave a loop `needs-owner` with reason `unverified-steps`, which offers `abandon` or `skip`:

- Two faults in a row.
- A process exit after the attempt count and before the first transcript write.
- A `--continue-from` read that fails both times.
- A failed read at the settlement of a task replacement that signaled the child.

Two other limits apply:

- A merged pull request or a spent step budget can end an answered loop with no delivery.
- A change of the work tree after the one read of an answered stop does not stop that attempt.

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
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0282: Order the main work tree owner stop before the worker fallback](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md)
- Code:
  - Stop and record: `runLoop` in `src/runtime.mjs`
  - Stop reader: `mainWorkTreeStopEvent` in `src/lib/refusal.mjs`
  - Gate, held loop, and decision: `mainWorkTreeStopGate` in `src/batch/supervisor.mjs`
  - Gate at launch: `runLaunch` in `src/batch/launch.mjs`
  - Continuation read: `readContinuation` in `src/lib/continuation.mjs`
  - Continuation delivery: `stoppedTurnFromTranscript` and `stoppedTurnEvents` in `src/lib/continuation.mjs`
  - Repair delivery: `decide` in `src/orchestrator.mjs`
  - Resumed refusal text: `resultPrompt` in `src/prompts/orchestrator.mjs`
- Docs: `docs/reference/usage.md` and `docs/reference/batch.md`
- Tests: `tests/runtime.test.mjs`, `tests/cli.continue-from.test.mjs`, and `tests/batch/supervisor.recovery.test.mjs`
- [ADR Index](README.md)
