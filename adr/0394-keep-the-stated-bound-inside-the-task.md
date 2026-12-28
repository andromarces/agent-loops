# 0394. Keep the stated bound of a finding class inside the task

## Status

accepted

## Date

2026-12-28

## Context

ADR 0323 told the parent to state the bound of an open-ended finding class at its first valid reject.
Decision 3 gave the bound a floor and no ceiling. In the interactive `work-first` run of 2026-12-27 described in issue #2712, the parent widened the bound beyond the task two times. Reviews rejected faults that only the wider bound created. Both times the task file already held the narrower rule.

## Decision

1. **Add a ceiling beside the floor.** Except for the four floor items of [ADR 0323](0323-state-the-bound-of-an-open-ended-finding-class.md) decision 3, the bound is never wider than the task, its acceptance, and its constraints. This ADR keeps every decision of ADR 0323 in force and adds to decision 3.
2. **Send a finding outside the ceiling to `deferred` or the maintainer.** When a finding needs a wider bound, the parent records it in `deferred`, or asks the maintainer.
3. **Compare the text with the task before a bound or task-rule change.** Before the parent states a bound or changes a rule of the task, it compares the text with the task.
4. **State the ceiling in both parent surfaces.** The same new paragraph follows the bound rule in `docs/orchestrator-instructions.md` and in `src/prompts/orchestrator.mjs`. The mode gate of [ADR 0323](0323-state-the-bound-of-an-open-ended-finding-class.md) decision 6 stays in force: `work-first`, `review-first`, and a run with no mode render the paragraph, and `review-only` does not. The floor paragraph stays byte-identical.

## Consequences

- The parent states a bound inside the task, its acceptance, and its constraints.
- A finding that needs a wider bound goes to `deferred` or the maintainer.
- The interactive instructions and each headless prompt that can dispatch a worker grow by 278 bytes. The `review-only` prompt delta is 0 bytes.
- The width of a bound against the task is a judgment of the parent. No runtime check covers it.
- This ADR claims no measured saving. Issue #710 holds one checklist item for the live check.

## Alternatives

1. **Reword the floor paragraph.** Not taken. A new paragraph keeps the existing rule and the origin/main assertions byte-identical.
2. **Add a runtime check on the bound width.** Not taken. The bound is per-run prompt text, and its width against the task is a judgment of the parent.

## Authors

Andro Marces

## Links

- [Issue #2712: Keep the stated bound of a finding class no wider than the task](https://github.com/andromarces/agent-loops/issues/2712)
- [Pull request #2746: Add a ceiling to the finding-class bound](https://github.com/andromarces/agent-loops/pull/2746)
- [Issue #710: Live evidence for the finding-class rule](https://github.com/andromarces/agent-loops/issues/710)
- [ADR 0315](0315-close-a-finding-class-at-the-first-valid-reject.md)
- [ADR 0323](0323-state-the-bound-of-an-open-ended-finding-class.md)
- [Implementation: interactive instructions](../docs/orchestrator-instructions.md)
- [Implementation: headless prompt](../src/prompts/orchestrator.mjs)
- [Tests: interactive instructions](../tests/docs/orchestrator-instructions.test.mjs)
- [Tests: headless prompt](../tests/prompts/orchestrator.test.mjs)
- [ADR Index](README.md)
