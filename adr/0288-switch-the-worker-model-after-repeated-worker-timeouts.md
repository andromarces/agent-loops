# 0288. Switch the worker model after repeated worker timeouts

## Status

partially-superseded

Partially superseded by [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md). The replaced part is decision 4's rule that every other prompt keeps its exact bytes, for a headless result prompt of a result with `quotaExhausted`.

Partially superseded by [ADR 0431: Name the item kind in batch texts](0431-name-the-item-kind-in-batch-texts.md). The replaced part is the two progress line texts of decision 6, which start with `issue <n>`.

In force: every part that the two paragraphs above do not name. This includes the rest of decision 4 and of decision 6. It also includes every other decision, consequence, and alternative.

## Supersedes

This ADR partially supersedes
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced parts are decision 4's optional child flag list, which gains
`--fallback-worker-model`, and decision 7's write cadence, which gains the child worker timeout
switch report. Every other decision, consequence, and acceptance check of ADR 0106 stays in
force.

This ADR also partially supersedes
[ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md).
The replaced part is decision 6's notification event list, which gains the second worker timeout
in a row in a loop's streak. The notifier mechanics and every other decision, consequence, and
acceptance check stay in force.

This ADR also partially supersedes
[ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md).
The replaced rule is decision 7's rule that only a loop's own final-aborted worker refusal, or its
own final-aborted no-route turn, grants fallback to a loop with an earlier attempt. Its own two
consecutive worker timeouts in the running child also switch that loop to the fallback model,
with no abort. Every other rule of decision 7 and every other decision, consequence, and
alternative of ADR 0274 stays in force.

No rule of [ADR 0026](0026-detect-a-changed-resolved-model-on-continue-from.md),
[ADR 0127](0127-notify-when-only-owner-merges-remain.md),
[ADR 0219](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md),
or [ADR 0276](0276-classify-a-no-route-and-a-go-active-worker-reply.md) changes. ADR 0276
decision 7 extends the final-aborted no-route fallback and stays in force; the running-child
timeout switch adds a separate condition and reuses its existing fallback fields.

## Date

2026-12-18

## Context

Issue #2435 observed a batch loop lose five of six worker turns to `--timeout 7200` in one
session, about ten hours, while other loops using the same model finished normally. The owner
stopped the loop by hand. `--fallback-worker-model` acted only after a model refusal or a
no-route failure, so a timed-out turn kept the same model and session, and the batch printed no
progress line or notification for it.

A timeout proves no refusal. The cause can be a slow session, so the action uses a new session,
and the owner chose a fallback model by setting the flag.

## Decision

1. **Count worker timeouts in the headless run.** `src/runtime.mjs` counts worker turns that end
   by the turn timeout, in a row, in one headless process. The limit is one exported constant, 2. Any
   worker result that is not a timeout resets the count, whatever its status. A worker model
   switch resets it. A new attempt starts at 0. A reviewer turn neither counts nor resets. The
   child-turn result carries the structured `timedOut: true` mark, never the error text. The
   mark may appear in the transcript result event and does not change the orchestrator result
   payload, the role envelope, or the role state file.
2. **Switch to a usable fallback at count 2.** The headless `--fallback-worker-model` flag names
   one fallback worker model. At count 2, the runtime sets the worker model to the fallback when
   it is set, differs from the current worker model under the shared comparison, and no step
   limit condition stops the turn. It starts a new worker session, keeps the worker CLI and
   effort, and keeps the reviewer and orchestrator sessions, steps, branch, and pull request. It
   clears every session-bound worker field that `restoreSessions` clears for a changed role, sets
   the worker prompt-byte sum to 0 through `settleSessionPromptBytes` (ADR 0255), and records the
   model change in `modelChanges`. After the result event, the switch awaits the model-change
   callback; `src/cli.mjs` records the change and writes the transcript there, so a hard kill
   after a successful write leaves the fallback model, a null worker session, the change record,
   and the note mark on disk before the timeout report. Only a switch adds that write, and a
   failed write warns as other transcript writes do. The transcript `roles.worker.model` names the fallback, so a later
   `batch resume` or `--continue-from` continues on it with no new exception. A run without the
   flag changes no model or session.
3. **Order with the other stops.** A timed-out result that carries a non-empty
   `mainWorkTreeChanged` does not switch: the owner stop of
   [ADR 0246](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md) and
   [ADR 0282](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md) comes first. No
   switch happens when no step remains.
4. **Tell the worker and orchestrator.** The first turn of the new worker session gets the init
   task as any new session does and one short code-injected note: the work tree can hold
   uncommitted edits of the timed-out turns, and the worker reads `git status` and `git diff`
   first and keeps and finishes them. The note uses the existing `workerNote` route. Its mark
   lives on the worker role record, `restoreSessions` carries it to a continued run, and it clears
   when a worker turn that received the note returns. When a run ends before its transcript
   records that return (an interrupt during the turn, a fatal error, or a hard kill), the
   continued run sends the note again, and the note is still correct for the unfinished or
   unrecorded turn. A pending operator worker note joins the timeout note; an operator note that
   a worker turn already received is not replayed on the new session. The orchestrator gets one
   on-demand result-prompt line
   only on the result that caused the switch: the next worker turn is a new session on another
   model, so its prompt must be self-contained. Every other prompt keeps its exact bytes.
5. **Pass the fallback to the child.** The headless command accepts
   `--fallback-worker-model <model>`, validated like `--worker-model` with the same same-model
   and OpenCode variant and effort checks as the batch flag. The batch passes it only when its
   `--fallback-worker-model` is set, is not refused, differs from the model that child launches
   with, and the item is not review-only.
6. **Tell the owner in every batch.** The child emits the timed-out turn's result event first,
   then applies a switch and awaits the transcript write, then sends the timeout report at that
   moment over its Node IPC channel. At each count of 2 or more, it reports the loop's count and
   whether it switched to the supervisor. The supervisor validates the message shape and ignores
   anything else. It prints
   `issue <n>: <count> worker timeouts in a row; continuing with the fallback worker model <model>`
   or `issue <n>: <count> worker timeouts in a row; the worker model is unchanged`, and sends one
   desktop notification per streak at count 2. Without a fallback this report is the whole action
   and no session or model changes.
7. **Record the switch on that loop only.** When the child reports a switch, the supervisor
   records `fallbackWorkerUsed` and `fallbackWorkerModel` on that loop checkpoint, with no write
   when nothing changes. A late message after the child settled does not overwrite a terminal
   checkpoint.
8. **A timeout records no refusal.** A timeout never adds an entry to `refusedWorkerModels`,
   and other loops and queued items keep the primary worker model.

## Consequences

- A repeated worker timeout either switches to the set fallback with a new worker session, or
  tells the owner with one progress line and one notification at count 2. The owner can be away.
- A timed-out worker turn charges its step as before; the switch spends no extra step.
- The transcript records the worker model in use after the switch, the null worker session, the
  pending timeout note mark, and the zero prompt-byte sum before the report; `modelChanges`
  records the change in the existing shape.
- A continuation from that transcript carries the pending timeout note to the next worker turn;
  a consumed operator worker note is not replayed on the new session.
- A new worker session gets the init task and the uncommitted-edits note, and the orchestrator
  gets one prompt rule only on the switch result.
- A variable timeout does not move other loops, queued items, or the refused-model set.
- A supervisor that dies misses the live report of an orphan child. A fallback that another loop
  refuses after this child started can still be selected, and the existing refusal path handles
  it.
- A child that cannot reach its supervisor over IPC still switches its own worker model; only
  the live report, notification, and checkpoint field are missed.
- **Accepted limit:** a failed transcript write at the switch only warns. The child still runs on
  the fallback, so the timeout report is true; a stale model on disk needs a failed write and a
  hard kill together.
- **Accepted limit:** The pending mark clears when a worker turn that received the note returns.
  When a run ends before its transcript records that return (an interrupt during the turn, a
  fatal error, or a hard kill), the continued run sends the note again, and the note is still
  correct for the unfinished or unrecorded turn.

## Alternatives

1. **Stop and relaunch the loop from the batch.** Rejected. A timed-out turn often leaves a
   dirty work tree or an unpushed head, which `reconcileLoop` stops as `needs-owner`; a stop and
   relaunch is the wrong mechanism.
2. **Start a new session on the same model.** Rejected. The cause is unknown, there is no
   evidence that a same-model new session helps, and the context is lost.
3. **Notify only with no model switch.** Rejected. The owner can be away, and an explicit
   fallback model is the operator's consent to another model.

## Authors

Andro Marces

## Links

- [Issue #2435: Act on repeated worker timeouts in a batch loop, or tell the owner](https://github.com/andromarces/agent-loops/issues/2435)
- [PR #2444: Switch the worker model after repeated worker timeouts](https://github.com/andromarces/agent-loops/pull/2444)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md)
- [ADR 0229: Resume a task replacement that stopped a worker turn with uncommitted edits](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md)
- [ADR 0246: Resume a batch loop that a main work tree change stopped](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- [ADR 0255: Track role context use and recover from a context-limit failure](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0282: Order the main work tree owner stop before the worker fallback](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md)
- Implementation: `src/runtime.mjs`, `src/child-turn.mjs`, `src/prompts/orchestrator.mjs`, `src/lib/continuation.mjs`, `src/lib/args.mjs`, `src/lib/worker-timeout-report.mjs`, `src/cli.mjs`, `src/batch/worker.mjs`, `src/batch/launch.mjs`, `src/batch/supervisor.mjs`
- Tests: `tests/runtime.test.mjs`, `tests/prompts/orchestrator.test.mjs`, `tests/lib/continuation.test.mjs`, `tests/cli.args.test.mjs`, `tests/role/dispatch.test.mjs`, `tests/batch/worker.test.mjs`, `tests/batch/worker.cancel.test.mjs`, `tests/batch/supervisor.notifications.test.mjs`
- [ADR Index](README.md)
