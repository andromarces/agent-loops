# 0284. Keep the pull request body a whole-change description after fix turns

## Status

partially-superseded

Partially superseded by [ADR 0307](0307-state-the-worker-turn-time-limit.md) in part: decision 2's rule that a resumed delta with the body-edit gate closed is byte-identical to the one before that ADR. It is replaced as far as it bars the turn time limit. Decision 2's short whole-change rule stays in force, and it still renders only when the body-edit gate is open: a known PR or an issue task. Every other decision stays in force.

Partially superseded by [ADR 0389: Add the tool-output rule and gate worker and reviewer prompt rules](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 2's byte-identical rule. A resumed worker turn carries the shared output rule. Decision 2's short whole-change rule stays in force. Every other decision stays in force.

## Supersedes

This ADR partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) decision 2's delta content rule. The replaced part is the list of delta content. It is replaced as far as it lists the delta content and leaves out a short whole-change rule. The rule applies to the pull request body and title on a resumed worker turn whose run can hold an open pull request. Decision 2's other content stays in force: the turn prompt, the worker note, the temporary-directory rule, the first-turn rules line, and the report-record restatement. The body-edit rules that ADR 0270 adds stay in force. Every other decision stays in force.

This ADR partially supersedes [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md) decision 4 in two parts. The first replaced part is the rule that a resumed turn sends the ADR 0256 delta, which holds no body-edit rule. It is replaced as far as it keeps the PR-body rule on full turns. The second is the statement that the PR-body rule renders as before. It is replaced as far as the rule's content changes. Decision 4's other rules stay in force. The gate renders the rules for a known PR or an issue task. Callers pass the known PR through one shared gate input. The push, hook-output, closing-issues, commit-link, and staging rules still render as before.

This ADR partially supersedes [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md) decision 6 in two parts. The first replaced part is the rule that no other prompt byte changes on a resumed worker turn. It is replaced as far as it bars the short whole-change rule when the gate is open. The second is the rule that a first turn has no other change to its content. It is replaced as far as it bars the whole-change rewrite of the pull request body and title rule. A first turn still applies the ADR 0260 gate to the body-edit rules. A resumed turn with the gate closed sends no added text. _The turn time limit clause is the only exception ([ADR 0307](0307-state-the-worker-turn-time-limit.md))._ Every other decision stays in force.

## Date

2026-12-17

## Context

After several fix turns, a pull request body can describe only the last turn. The full worker rule said that the body describes the pushed head. The reviewer checked only that each claim was true. A body with true claims about one fix passed both. It no longer said what the pull request does. The title drifted the same way.

The resumed worker turn sends the ADR 0256 delta. That delta did not restate the pull request body rule. A later fix turn therefore relied on the first-turn text in the conversation.

## Decision

1. **Whole-change rule on a full worker turn.** The pull request body and title describe the whole change of the pushed head against the base branch. They serve a reader who saw no earlier head. A fix turn adds to or corrects that description. It never replaces it with the fix. No word refers to an earlier head. The body keeps its scope, and it holds no revision log.
2. **Short rule on a resumed worker turn.** The delta holds one short sentence of the same rule. It renders when the run can hold an open pull request: a known PR or an issue task. That is the body-edit gate of ADR 0260. It renders on every such resumed turn, whether or not the body-edit mark is set. With that gate closed, the delta is byte-identical to the one before this ADR. _As far as this rule bars the turn time limit, it is superseded by [ADR 0307](0307-state-the-worker-turn-time-limit.md)._
3. **Reviewer completeness check.** For pull request work, a body or title that leaves out the main change is a blocker. A contradicted claim is a blocker too. A missing minor detail goes in `Notes`, as a wording or style finding does. The check stays absent when no pull request is named, on full and resumed turns.
4. **Same rule in the parent text.** The headless orchestrator prompt states the rule. The orchestrator and role docs state it too. Each replaces the older sentence in place.

## Consequences

- A resumed worker turn keeps the whole-change duty after a fix turn. The body does not shrink to the fix.
- The resumed delta grows by one sentence when the gate is open. It does not grow when the gate is closed. _The turn time limit clause is the only exception ([ADR 0307](0307-state-the-worker-turn-time-limit.md))._
- A reviewer rejects a body or title that omits the main change. A run whose finish requires an accept cannot finish on it.

## Alternatives

1. **Send the full pull request body rule on every resumed turn.** Not taken. It repeats rules that the session already holds.
2. **Let code rewrite the body.** Not taken. The worker writes the shared body through `gh`. Code cannot know the whole change from one turn.
3. **Check completeness in the worker only.** Not taken. The reviewer is the last check before finish. A fix turn can still shrink the body.

## Authors

Andro Marces

## Links

- [Issue #2422](https://github.com/andromarces/agent-loops/issues/2422)
- [Pull request #2424](https://github.com/andromarces/agent-loops/pull/2424)
- [ADR 0185](0185-give-the-undeclared-pull-request-to-the-reviewer-prompt.md)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md)
- [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- Code: `prBodyRule` and `workerPrompt` in `src/prompts/worker.mjs`, `prBodyCheckRule` in `src/prompts/reviewer.mjs`, `PR_BODY_WHOLE_CHANGE` in `src/prompts/rules.mjs`, and the headless prompt in `src/prompts/orchestrator.mjs`
- Tests: `tests/prompts/worker.test.mjs`, `tests/prompts/reviewer.test.mjs`, `tests/prompts/orchestrator.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
