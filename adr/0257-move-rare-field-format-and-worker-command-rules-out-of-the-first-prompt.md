# 0257. Move rare-field, format, and worker-command rules out of the first prompt

## Status

partially-superseded

Partially superseded by [ADR 0267](0267-remove-the-markdown-report-format.md). The replaced parts are decision 3’s takes-reportFormat clause and its markdown closing-block clause. Decision 3’s json-only rendering and mode-omission rules stay in force, and every other decision stays in force.

Partially superseded by [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 4's point to the worker prompt for body edits. The same applies to the consequence about worker shell commands and the refspec push. A no-shell parent prompt carries the short no-lock body form and the general no-shell rule. A no-shell worker prompt omits the push rule and the body-lock steps. Every other part stays in force.
Partially superseded by [ADR 0388](0388-add-read-and-replace-forms-to-body-lock.md) in decision 4's list of worker command steps and its headless reference wording. The rule that the headless prompt points to the worker prompt, and every other decision, stays in force.

Partially superseded by [ADR 0415](0415-send-each-headless-orchestrator-rule-once-per-conversation.md) in part. The replaced parts are decision 1's full rule on each result and decision 3's report follow-up rules in the first prompt. Those rules return there only for the unknown state of ADR 0415 decision 9. Every other part stays in force.

## Superseded by

[ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md) partially supersedes this ADR. The replaced part is decision 4's list of worker command steps and its headless reference wording. The rule that the headless prompt points to the worker prompt, and every other decision, stays in force.

[ADR 0415: Send each headless orchestrator rule once per conversation](0415-send-each-headless-orchestrator-rule-once-per-conversation.md) partially supersedes this ADR. The replaced parts are decision 1's full rule on each result and decision 3's report follow-up rules in the first prompt. Those rules return there only for the unknown state of ADR 0415 decision 9. Every other part stays in force.

## Supersedes

This ADR partially supersedes [ADR 0148: Omit dead rules from the headless orchestrator prompt](0148-omit-dead-rules-from-the-headless-orchestrator-prompt.md).
The replaced part is decision 5's placement of the localSourceChangedInTurn rule in the first prompt.
Decision 1 limits prompt rules to actionable inputs but does not mandate first-prompt placement.
This ADR keeps decision 1 in force and applies its limit per turn.
Decisions 2, 3, and 4 stay in force, and the rest of decision 5 stays in force.

## Date

2026-12-15

## Context

The headless first prompt in [src/prompts/orchestrator.mjs](../src/prompts/orchestrator.mjs) carried rules for rare envelope fields.
Those field rules added about 9 KB to every first prompt.
The first prompt also carried both report-format follow-up rules and both mode rule sets.
It repeated worker body-edit shell commands that the worker prompt already carries.
Some moved text stated runtime internals with no orchestrator action.
Issue #2336 records the change.

## Decision

1. **Render a conditional field rule on its turn.** Each conditional envelope field has its rule on resultPrompt. resultPrompt renders that rule only when the result carries the field. The field list covers sharedGitChanged, mainWorkTreeChanged, mainWorkTreeFastForward, mainWorkTreeChangedInTurn, lockfileChanged, inheritedTmpdirEntries, and packageStoreEntries. Other listed fields are localSourceChangedInTurn, hookOutsideSlot, testRun, reportOutsideBlockLabels, reportCopiedTaskLabels, refusal, and undeclaredPr. initialPrompt holds no rule for these fields.
2. **Keep a finish mapping rule.** initialPrompt keeps a generic finish mapping rule for fields that a result prompt places under open or notes. That rule names no conditional field. A result rule reaches the finish turn only while the conversation holds it. A conversation replacement resends only the current prompt, so an earlier result's field can be lost. The generic rule states only the open and notes destinations.
3. **Render one format and mode.** initialPrompt takes reportFormat from runtime. A markdown run renders only closing-block follow-up rules. A json run renders only tagged JSON record follow-up rules. Review-only action lists omit worker dispatch, and other modes omit review-only summary rules. The prompt omits other formats and modes the run does not use.
4. **Point to the worker prompt for body edits.** initialPrompt states that the worker prompt carries the body-lock commands and edit steps. When paths cannot be quoted, it states the worker prompt carries the read-write-read rule with the restore and no lock. It renders no gh issue edit, gh pr edit, wc -c, or body-lock shell command. The worker preamble already renders the commands, append form included. Those commands cover the read, byte count, node -e compare, write, re-read, and restore.
5. **Drop runtime internals with no action.** Moved field rules omit runtime details that give the orchestrator no action. Dropped actionless pins cover the watcher close, the 1,000 ms deadline, and inherited filesystem-call details. Other core-parity pins stay.
6. **Keep core parity.** The core instructions and headless prompts stay in step. Parity tests render the moved rules through resultPrompt. The localFilesDiffer and refused --cwd omissions of ADR 0148 stay unchanged.

## Consequences

- Every headless turn pays only for live field rules, one report format, and one mode.
- The first prompt omits rules for fields that its turn cannot carry.
- The first prompt matches the worker prompt's locked and no-lock body-edit rules.
- Worker shell commands and the refspec push command stay in the worker prompt alone.
- A generic finish mapping rule covers fields that a result prompt places under open or notes. A conversation replacement can lose an earlier result's field rule.
- Runtime internals with no orchestrator action leave the moved field rules.

## Alternatives

1. **Keep rare-field rules in the first prompt.** Rejected. Most turns carry none of those fields.
2. **Render both report formats in every first prompt.** Rejected. A run uses one format only.
3. **Repeat worker shell commands, including push, in the first prompt.** Rejected. The orchestrator runs none of them.
4. **Leave runtime internals in the moved field rules.** Rejected. They give the parent no action.
5. **Tell the parent to use the lock always.** Rejected. A path that cannot be quoted renders only the read-write-read fallback.

## Authors

Andro Marces

## Links

- [Issue #2336: Move rare-field, other-format, and worker shell rules out of the headless orchestrator first prompt](https://github.com/andromarces/agent-loops/issues/2336)
- [Pull request #2342: Move rare-field, format, and body-edit rules out of the first headless prompt](https://github.com/andromarces/agent-loops/pull/2342)
- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)
- [ADR 0148: Omit dead rules from the headless orchestrator prompt](0148-omit-dead-rules-from-the-headless-orchestrator-prompt.md)
- [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- Code: [`initialPrompt` and `resultPrompt`](../src/prompts/orchestrator.mjs), [report format wiring](../src/runtime.mjs), and [worker body and push rules](../src/prompts/worker.mjs)
- Tests: [orchestrator prompt tests](../tests/prompts/orchestrator.test.mjs), [rules tests](../tests/prompts/rules.test.mjs), and [orchestrator instruction tests](../tests/docs/orchestrator-instructions.test.mjs)
- [ADR Index](README.md)
