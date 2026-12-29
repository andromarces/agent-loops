# 0192. Allow repeated check waits in one headless turn

## Status

partially-superseded

Superseded by [ADR 0326: Bound the all-checks wait of a one-wait turn](0326-bound-the-all-checks-wait-of-a-one-wait-turn.md): decisions 1 and 3 are replaced in part, only at a wait count of 1. The replaced parts are two statements of decision 1, that `headlessWaitCount` returns the most waits one turn can run and that all waits together fit in half the turn timeout, and the statement of decision 3 that the total bound covers every wait. The count formula, the rest of decisions 1 and 3, decisions 2 and 4 to 7, and the alternatives remain in force.

Partially superseded by [ADR 0415](0415-send-each-headless-orchestrator-rule-once-per-conversation.md). The replaced parts are the prompt placement of the rules of decisions 2 to 6, and the no-envelope-field sentence of decision 7. Most of those rules go out in the wait envelope. The moved-head stop and the later-turn choices stay in the first prompt. Every other part stays in force.

## Supersedes

This ADR partially supersedes [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md). It replaces decision 8, which forbids a second wait in the same turn. It also replaces alternative 8, which rejected a same-turn wait. Decisions 1 to 7, 9, and 10, and the remaining alternatives stay in force. [ADR 0326](0326-bound-the-all-checks-wait-of-a-one-wait-turn.md) later replaces part of decision 5.

## Date

2026-12-03

## Context

A batch loop waits once for the required checks, and once more with `--all` when no source can state them. The wait bound defaults to 300 seconds. A CI suite that runs about eight minutes cannot pass inside that bound right after a push. Issue #2137 records a delivered loop that finished `partial: true`. Its one `--all` wait returned `timedOut: true` while the run was still in progress. The headless prompt had no rule to wait again after that outcome.

## Decision

1. **Count the waits from the turn timeout.** `headlessWaitCount` returns the most waits one turn can run; [ADR 0326](0326-bound-the-all-checks-wait-of-a-one-wait-turn.md) replaces this statement at a wait count of 1. Each wait costs its bound plus the five-second child-exit ceiling. All waits together fit in half the turn timeout; [ADR 0326](0326-bound-the-all-checks-wait-of-a-one-wait-turn.md) replaces this statement at a wait count of 1. The count is `floor(floor(timeout / 2) / (bound + ceiling))`, at least one when a bound exists. A turn that fits no bound returns `null`.
2. **State the count and total bound.** At the default 3600-second turn the prompt names five waits of 300 seconds, which totals 1500 seconds. The prompt renders the count and the total bound in seconds.
3. **Repeat the same wait after a timeout.** When a wait returns `timedOut: true`, the orchestrator runs the same command again. The result is never a pass, whatever its check list holds. The rule covers the required wait and the `--all` wait. The gated `--all` fallback repeats that command on a timeout. The count and the total bound cover every wait together; [ADR 0326](0326-bound-the-all-checks-wait-of-a-one-wait-turn.md) replaces this statement at a wait count of 1.
4. **Stop on a settled outcome.** The orchestrator stops at a pass, a failing check, a conflict, an error, another head, or the last allowed wait. It also stops at `childExitUnconfirmed: true` when the earlier `gh` process stays unsettled. It stops when a result names a non-null head that differs from the target head. The target head is the latest worker result head, or the reviewed head before any worker turn. A compare-head run uses the reviewed head as the target.
5. **Keep the pending rule after the last wait.** The orchestrator dispatches the reviewer again, waits again on a later turn, or aborts with the pending check named. A finish names each still pending check, optional checks included, and each name in `awaiting`, in `notDone`. When the timeout holds with no pending check entry, the finish names the timed-out wait in `notDone`.
6. **Keep the single-wait wording.** A turn that allows one wait keeps the current no-repeat sentence byte for byte.
7. **State the same rule in the reference docs.** `docs/orchestrator/waiting-for-checks.md` states the repeated wait, the stop conditions, and the total bound. The docs bar a pass from the `noRequiredChecks` envelope. Add no batch setting and no envelope field.

## Consequences

- A loop whose CI passes within 1500 seconds at the default turn is not partial for CI.
- A check still pending at the total bound still yields `not-done` and names the check.
- The bound arithmetic ties the wait count to the turn timeout. A shorter turn gets fewer waits.
- The installed lesson holds per turn. A later turn can wait again under its own budget.
- The live behavior stays unverified at merge. Issue #710 holds the live-run checklist item.

## Alternatives

1. **Add a batch CI wait setting.** Rejected. The turn timeout already carries the budget, and a new setting adds a second bound to reconcile.
2. **Run each wait to the full turn timeout.** Rejected. One wait that outlasts the turn ends the run on exit 1 before it returns an action.
3. **Wait without a total bound.** Rejected. The turn timeout then ends the run with no action, and the finish state is lost.
4. **Keep one wait per turn.** Rejected. A CI suite longer than one bound never passes, which is the issue.
5. **Add a new envelope field for the wait count.** Rejected. The prompt derives the count from the turn timeout, and no runtime reader needs the field.

## Authors

Andro Marces

## Links

- [Issue #2137: A batch loop is partial when its one --all CI wait reaches the 300 s bound while CI still runs](https://github.com/andromarces/agent-loops/issues/2137)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [PR #2144](https://github.com/andromarces/agent-loops/pull/2144)
- Implementation: `headlessWaitCount` and the wait rule in `src/prompts/orchestrator.mjs`
- Documented in [Waiting for required checks](../docs/orchestrator/waiting-for-checks.md#waiting-for-required-checks)
- Test: `tests/prompts/orchestrator.test.mjs`
- [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md)
- [ADR 0326: Bound the all-checks wait of a one-wait turn](0326-bound-the-all-checks-wait-of-a-one-wait-turn.md)
- [ADR Index](README.md)
