# 0302. Report every instance of a finding class in one reviewer turn

## Status

partially-superseded

Partially superseded by [ADR 0315](0315-close-a-finding-class-at-the-first-valid-reject.md). The replaced part is decision 4's second-reject timing. Decision 4's other content stays in force: the worker closes every instance in one turn, the mode conditions, and the interactive instructions naming `work-first` and `review-first`. Decisions 1 to 3 stay in force.

## Supersedes

This ADR partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) decision 3's delta content rule. The replaced part is the list of delta content. It is replaced as far as it lists the delta content and leaves out the finding-class rule. The rule applies to every resumed reviewer turn. Decision 3's other content stays in force: the turn prompt, the re-read rule, the closing block restatement, the first-turn rules line, the tracking gate, the required-check rule with both supplied-status lines, the body and title check when a pull request is in scope, the per-turn evidence fields, and the init task. Every other decision stays in force.

## Date

2026-12-22

## Context

The reviewer prompt did not tell the reviewer to look for the other instances of a finding before it returned a reject. One finding class could then come back over several rounds, one or two instances at a time. Each round cost a worker turn, a CI wait, and a reviewer turn.

In one run, a review rejected two uncovered paths of a seven-path gate. A later review rejected two more paths of the same gate, whose code had not changed. The parent then told the worker to cover all seven paths, and the next review accepted.

The resumed reviewer turn sends the ADR 0256 delta. A rule that only the full prompt carried would drop out of a later round.

## Decision

1. **State the finding-class rule in the reviewer prompt.** When a blocker is one instance of a class, such as one uncovered branch of a block or one caller of a function, the reviewer checks the other instances in the reviewed scope in the same turn and reports all of them in one blocker. The rule adds no scope and does not lower the blocker bar.
2. **Render it from one shared constant in the full prompt and the resumed delta.** The full reviewer prompt and the resumed reviewer delta render the same text, so the rule cannot drop out of a later round.
3. **Leave the audit reviewer prompt unchanged.** The audit reviewer prompt carries no report block and no PR review rule (ADR 0261 decision 9), so the rule does not apply to it.
4. **Tell the parent to close a class in one turn.** The sentence renders in every headless run that can dispatch a worker: `work-first`, `review-first`, and a run with no mode. Only `review-only` leaves it out, because that parent has no worker to dispatch. The sentence says that after a second valid reject of one class, the parent tells the worker to list every instance of the class and to close all of them in one turn. The interactive instructions name `work-first` and `review-first`, because an interactive run always has a mode.

## Consequences

- A reviewer reports every instance of a class that it finds in one blocker, so the worker closes them in one turn.
- The full reviewer prompt and the resumed reviewer delta each grow by the rule text.
- The bar for a blocker is unchanged, so a finding that it excludes still goes in Notes.

## Alternatives

1. **Put the rule only in the full prompt.** Not taken. A later resumed round would lose it, which is the case the rule addresses.
2. **Let the parent collect the instances after the reject.** Not taken. The parent sees only the reported blocker, so a turn is spent for each missed instance.
3. **Lower the blocker bar to fewer rejects.** Not taken. The instances were valid blockers, and the issue is their completeness, not their validity.

## Authors

Andro Marces

## Links

- [Issue #2465: Tell the reviewer to report every instance of a finding class in one turn](https://github.com/andromarces/agent-loops/issues/2465)
- [Pull request #2466: Report every instance of a finding class in one reviewer turn](https://github.com/andromarces/agent-loops/pull/2466)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0261](0261-bound-audit-consolidation-prompts-and-trim-audit-reviewer-rules.md)
- Code: `reviewerPrompt` in `src/prompts/reviewer.mjs`, and `initialPrompt` in `src/prompts/orchestrator.mjs`
- Tests: `tests/prompts/reviewer.test.mjs` and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
