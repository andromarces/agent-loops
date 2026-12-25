# 0315. Close a finding class at the first valid reject

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0302](0302-report-every-instance-of-a-finding-class-in-one-reviewer-turn.md) decision 4. The replaced part is the second-reject timing. Decision 4's other content stays in force: the worker closes every instance in one turn, the mode conditions, and the interactive instructions naming `work-first` and `review-first`. Decisions 1 to 3 stay in force.

## Date

2026-12-25

## Context

ADR 0302 told the parent to close a finding class after a second valid reject. The reviewer rule from ADR 0302 decisions 1 to 3 was unmet in four of four recorded live runs in issue #710. Each extra round cost a worker turn, a CI wait, and a reviewer turn.

## Decision

1. **Move the parent rule to the first valid reject.** After a valid reject of one class, the parent tells the worker to list every instance of the class from a repository search and to close all of them in one turn.
2. **Change the rule in the interactive instructions and the headless prompt.** The text changes in `docs/orchestrator-instructions.md` and `src/prompts/orchestrator.mjs`. The mode conditions stay the same.
3. **Keep the blocker-bar restatement unchanged.** The rule to restate the blocker bar after two rejects in a row stays unchanged.
4. **Keep the reviewer sentence unchanged.** The reviewer sentence of ADR 0302 decisions 1 to 3 stays in force and byte-identical. The reviewer delta is 0 bytes.

## Consequences

- The parent asks for every instance at the first valid reject, so one worker turn can close the class.
- This ADR claims no measured saving. The live check left is one review cycle on a real finding class after merge.
- Issue #710 gets one checklist item for that live check after the pull request exists.

## Alternatives

1. **Reword the reviewer sentence.** Not taken. The evidence table shows the reviewer rule unmet in four of four runs, and a reworded reviewer sentence has no evidence yet.
2. **Keep the rule and accept the extra rounds.** Not taken. The evidence shows repeated extra rounds with the same cost pattern.

## Authors

Andro Marces

## Links

- [Issue #2525: Cut the extra review rounds when a finding class returns in parts](https://github.com/andromarces/agent-loops/issues/2525)
- [Pull request #2529: Close a finding class at the first valid reject](https://github.com/andromarces/agent-loops/pull/2529)
- [Issue #710: Live evidence for the finding-class rule](https://github.com/andromarces/agent-loops/issues/710)
- [ADR 0302](0302-report-every-instance-of-a-finding-class-in-one-reviewer-turn.md)
- [Implementation: interactive instructions](../docs/orchestrator-instructions.md)
- [Implementation: headless prompt](../src/prompts/orchestrator.mjs)
- [Tests: interactive instructions](../tests/docs/orchestrator-instructions.test.mjs)
- [Tests: headless prompt](../tests/prompts/orchestrator.test.mjs)
- [ADR Index](README.md)
