# 0326. Bound the all-checks wait of a one-wait turn

## Status

partially-superseded

Partially superseded by [ADR 0415](0415-send-each-headless-orchestrator-rule-once-per-conversation.md) in part. The replaced part is decision 3's sentence that a rule of a dropped line stays in the gate rule. Those rules go out in the wait envelope. Every other part stays in force.

## Supersedes

This ADR partially supersedes two ADRs, only at a wait count of 1.

- [ADR 0192: Allow repeated check waits in one headless turn](0192-allow-repeated-check-waits-in-one-headless-turn.md): it replaces two statements of decision 1, that `headlessWaitCount` returns the most waits one turn can run and that all waits together fit in half the turn timeout, and the statement of decision 3 that the total bound covers every wait. The count formula, the rest of decisions 1 and 3, decisions 2 and 4 to 7, and the alternatives stay in force.
- [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md): it replaces part of decision 5 for the `--all` wait, namely the bound of that wait and the statement that half the turn stays free. The rest of decision 5 stays in force, as do the decisions and alternatives that no other ADR replaces.

## Date

2026-12-26

## Context

At a wait count of 1, which a turn timeout from 12 to 1219 seconds gives, the headless orchestrator prompt allows the required wait and then one `--all` wait. Both had the same bound, `floor(timeout / 2) - 5` capped at 300. At a timeout of 360 seconds, two full waits and their exit windows take 360 of 360 seconds. The turn then ends on its timeout before it returns an action, and the run exits 1 (issue #2563).

## Decision

1. **Keep the required bound.** The required wait and the wait count keep their values at every turn timeout.
2. **Bound the `--all` wait from what is left.** At a wait count of 1, the `--all` bound is `min(required, floor(3 * timeout / 4) - (required + ceiling) - ceiling)`, where `ceiling` is the child-exit ceiling in whole seconds. Both waits and both exit windows then take at most three quarters of the turn. At a wait count above 1, and for an unbounded turn, the `--all` bound equals the required bound.
3. **Render no command without a positive bound.** When the `--all` bound is under 1, the prompt names no `--all` command and no rule about that wait. The orchestrator dispatches the reviewer, which reads the CI status. A compare-head or undeclared-PR run requires a read of every check on the reviewed head instead. A rule of a dropped line that also governs the required wait stays in the gate rule. At the five-second ceiling this covers turn timeouts from 12 to 22 seconds.
4. **Add no prompt rule.** The runtime computes both bounds. The stated return time is the required bound plus the ceiling, which is a true upper bound for both commands.

## Consequences

- A full required wait and a full `--all` wait of one turn leave at least a quarter of the turn for the action.
- A check that needs longer than the smaller `--all` bound ends that wait with `timedOut: true`, which is never a pass.
- The time that the orchestrator itself uses between the two waits comes from the remaining quarter.

## Alternatives

1. **Lower both bounds.** Rejected. A run that only runs the required wait would lose time for no gain.
2. **Forbid the `--all` wait at a wait count of 1.** Rejected. A branch with no readable required-check source would then get no wait that can pass or fail.
3. **State the remaining time as a prompt rule.** Rejected. A rule asks the model to do the arithmetic that the runtime can do.

## Authors

Andro Marces

## Links

- [Issue #2563: Keep two check waits inside the orchestrator turn when the wait count is 1](https://github.com/andromarces/agent-loops/issues/2563)
- [PR #2571](https://github.com/andromarces/agent-loops/pull/2571)
- Implementation: `headlessWaitBounds` in `src/prompts/orchestrator.mjs`
- Documented in [Waiting for required checks](../docs/orchestrator/waiting-for-checks.md#waiting-for-required-checks)
- Test: `tests/prompts/orchestrator.wait-command.test.mjs`
- [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md)
- [ADR 0192: Allow repeated check waits in one headless turn](0192-allow-repeated-check-waits-in-one-headless-turn.md)
- [ADR Index](README.md)
