# 0323. State the bound of an open-ended finding class at its first valid reject

## Status

accepted

## Date

2026-12-26

## Context

ADR 0315 tells the parent to ask the worker for every instance of a finding class at the first valid reject. Some classes have no fixed bound, so neither the reviewer nor the worker can list all instances.

In the run for issue #2534 (pull request #2538), the class was "a documented location that an agent CLI loads at startup". The parent asked for every instance at the first valid reject, and later reviews still blocked on the same class. The run took 15 reviews. The rounds came closer to an end only after the parent stated a bound for the class.

## Decision

1. **State the bound at the first valid reject.** When the class has no fixed bound, the parent states the bound in one sentence (what counts, what does not, and why) in the worker correction, and gives the same sentence in the next reviewer prompt.
2. **Repeat the bound in the worker reports.** Each worker report before that review repeats the sentence in `conclusion`, because a restart can lose the prompts that the parent wrote. The report can reach a restarted parent in three ways: a pending headless result prompt holds the whole report, a headless context-limit restart adds a checkpoint of the latest report, and an interactive parent reads the latest result from the state file. The checkpoint keeps `conclusion`, `blockers`, and `deferred`, and drops `notes`.
3. **Limit what a bound can leave out.** The bound never leaves out an acceptance item, a weakened guard, a regression on an input in normal use, or a false statement in the change.
4. **Change the rule in the interactive instructions and the headless prompt.** The text changes in `docs/orchestrator-instructions.md` and `src/prompts/orchestrator.mjs`, beside the first-reject rule.
5. **Add to ADR 0315 decision 1.** That decision stays in force: the worker lists every instance from a repository search and closes all of them in one turn. This ADR supersedes nothing in ADR 0315.
6. **Keep ADR 0302 in force.** The reviewer sentence of ADR 0302 decisions 1 to 3 stays in force and byte-identical, and the static reviewer prompt delta is 0 bytes. The mode gate of decision 4 stays in force and also covers the new text: `work-first`, `review-first`, and a run with no mode render it, and `review-only` does not.

The bound sentence that a parent writes in a reviewer prompt is per-run text, not static prompt text.

## Consequences

- The worker and the reviewer get the same limit for an open-ended class.
- The rule does not cover a loss after the next reviewer prompt, or a parent restart that coincides with a worker turn that returned no report, because decision 1 covers only the next reviewer prompt and two independent failures at once are not normal use.
- A headless replacement conversation with no context limit receives only the instructions and the pending prompt. When that prompt holds no worker result (a repair turn, the turn after a refused `finish`, or the first prompt of a continued run), the sentence is lost.
- The interactive instructions and the headless prompt that can dispatch a worker each grow by the rule text.
- Whether a class has a fixed bound, and where the bound lies, is a judgment of the parent. No runtime check can make it.
- This ADR claims no measured saving. Issue #710 holds one checklist item for the live check.

## Alternatives

1. **Move the rest of the class to a follow-up issue when all acceptance items are met.** Not taken. The parent never writes to GitHub, and such a move needs an authorization that a run does not always have.
2. **Keep the present rule and accept the rounds.** Not taken. The run for issue #2534 shows that a request for every instance does not close a class that nobody can list.
3. **Store the sentence in the runtime.** Not taken. It needs a new state field and a new way for the parent to set it, and the worker report already carries the sentence, apart from the cases in Consequences.

## Authors

Andro Marces

## Links

- [Issue #2544: State the bound of an open-ended finding class at its first valid reject](https://github.com/andromarces/agent-loops/issues/2544)
- [Pull request #2551: State the bound of an open-ended finding class at its first valid reject](https://github.com/andromarces/agent-loops/pull/2551)
- [Pull request #2538](https://github.com/andromarces/agent-loops/pull/2538)
- [Issue #710: Live evidence for the finding-class rule](https://github.com/andromarces/agent-loops/issues/710)
- [ADR 0302](0302-report-every-instance-of-a-finding-class-in-one-reviewer-turn.md)
- [ADR 0315](0315-close-a-finding-class-at-the-first-valid-reject.md)
- [Implementation: interactive instructions](../docs/orchestrator-instructions.md)
- [Implementation: headless prompt](../src/prompts/orchestrator.mjs)
- [Tests: interactive instructions](../tests/docs/orchestrator-instructions.test.mjs)
- [Tests: headless prompt](../tests/prompts/orchestrator.test.mjs)
- [ADR Index](README.md)
