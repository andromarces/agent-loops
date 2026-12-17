# 0284. Keep the pull request body a whole-change description after fix turns

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) decision 2's delta content rule, as far as it lists the delta content and leaves out a short whole-change rule for the pull request body and title on a resumed worker turn whose run can hold an open pull request. Decision 2's other content stays in force: the turn prompt, the worker note, the temporary-directory rule, the first-turn rules line, the report-record restatement, and the closing-block restatement. The body-edit rules that ADR 0270 adds also stay in force.

This ADR partially supersedes [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md) decision 4's rule that the pull request body rule renders on full turns only. Decision 4's other rules stay in force: the gate renders the rules for a known PR or an issue task, callers pass the known PR through one shared gate input, and the push, hook-output, closing-issues, commit-link, and staging rules render on full turns.

This ADR partially supersedes [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md) decision 6's rule that no other prompt byte changes on a resumed worker turn, as far as it bars the short whole-change rule when the gate is open. The rest of decision 6 stays in force: a first turn applies the ADR 0260 gate with no other change to its content. Every other decision of ADR 0270 stays in force, including the mark, its settlement, its session ownership, and its persistence.

## Date

2026-12-17

## Context

After several fix turns, a pull request body can describe only the last turn. The full worker rule said that the body describes the pushed head, and the reviewer checked only that each claim was true. A body with true claims about one fix passed both, although it no longer said what the pull request does. The title drifted the same way.

The resumed worker turn sends the ADR 0256 delta. That delta held no pull request body rule, so a resumed session got the rule only from its first turn, which an earlier fix could overwrite.

## Decision

1. **Whole-change rule on a full worker turn.** The pull request body and title describe the whole change of the pushed head against the base branch, for a reader who saw no earlier head. A fix turn adds to or corrects that description, and never replaces it with the fix. No word refers to an earlier head. The body keeps its scope, and it holds no revision log.
2. **Short rule on a resumed worker turn.** The delta holds one short sentence of the same rule. It renders when the run can hold an open pull request, which is a known PR or an issue task, the same gate as the body-edit rules (ADR 0260). It renders on every such resumed turn, whether or not the body-edit mark is set. With that gate closed, the delta is byte-identical to the one before this ADR.
3. **Reviewer completeness check.** For pull request work, a body or title that leaves out the main change of the pull request is a blocker, as a contradicted claim is. A missing minor detail goes in `Notes`, as a wording or style finding does. The check stays absent when no pull request is named, on full and resumed turns.
4. **Same rule in the parent text.** The headless orchestrator prompt and the orchestrator and role docs state the same rule in place of the older sentence.

## Consequences

- A resumed worker turn keeps the whole-change duty after a fix turn, so the body does not shrink to the fix.
- The resumed delta grows by one sentence when the gate is open, and not at all when it is closed.
- A reviewer rejects a body or title that omits the main change, so the loop cannot finish on it.

## Alternatives

1. **Send the full pull request body rule on every resumed turn.** Not taken. It repeats rules that the session already holds.
2. **Let code rewrite the body.** Not taken. The worker writes the shared body through `gh`, and code cannot know the whole change from one turn.
3. **Check completeness in the worker only.** Not taken. The reviewer is the last check before finish, and a fix turn can still shrink the body.

## Authors

Andro Marces

## Links

- [Issue #2422](https://github.com/andromarces/agent-loops/issues/2422)
- [ADR 0185](0185-give-the-undeclared-pull-request-to-the-reviewer-prompt.md)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md)
- [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- Code: `prBodyRule` and `workerPrompt` in `src/prompts/worker.mjs`, `prBodyCheckRule` in `src/prompts/reviewer.mjs`, `PR_BODY_WHOLE_CHANGE` in `src/prompts/rules.mjs`, and the headless prompt in `src/prompts/orchestrator.mjs`
- Tests: `tests/prompts/worker.test.mjs`, `tests/prompts/reviewer.test.mjs`, `tests/prompts/orchestrator.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
