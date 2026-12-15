# 0257. Move rare-field, format, and worker-command rules out of the first prompt

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0148: Omit dead rules from the headless orchestrator prompt](0148-omit-dead-rules-from-the-headless-orchestrator-prompt.md).
The replaced part is decision 5's placement of the localSourceChangedInTurn rule in the first prompt.
Decision 1's general placement of every live field rule in the first prompt is also replaced.
Decisions 2, 3, and 4 stay in force, and every other part of decisions 1 and 5 stays in force.

## Date

2026-12-15

## Context

The headless first prompt in src/prompts/orchestrator.mjs carried rules for envelope fields that only some turns return.
Those field rules added about 9 KB to every first prompt.
The first prompt also carried the follow-up rules of both report formats.
It repeated worker body-edit shell commands that the worker prompt already carries.
Some moved text stated runtime internals with no orchestrator action.
Issue #2336 records the change.

## Decision

1. **Render a conditional field rule on its turn.** Each envelope field that only some turns carry has its rule on resultPrompt. resultPrompt renders that rule only when the result carries the field. The field list covers sharedGitChanged, mainWorkTreeChanged, mainWorkTreeFastForward, mainWorkTreeChangedInTurn, lockfileChanged, inheritedTmpdirEntries, packageStoreEntries, localSourceChangedInTurn, hookOutsideSlot, testRun, reportOutsideBlockLabels, reportCopiedTaskLabels, refusal, and undeclaredPr. initialPrompt holds no rule for these fields.
2. **Keep finish-summary rules reachable.** initialPrompt keeps a generic finish mapping rule for fields that a result prompt places under open or notes. That rule names no conditional field. Both open and notes reach the finish turn without the result prompt.
3. **Render one report format.** initialPrompt takes reportFormat from runtime. A markdown run renders only closing-block follow-up rules. A json run renders only tagged JSON record follow-up rules. The prompt omits the other format and modes the run does not use.
4. **Point to the worker prompt for body edits.** initialPrompt states that the worker prompt carries the body-lock commands and edit steps. It renders no gh issue edit, gh pr edit, wc -c, or body-lock shell command. The worker preamble already renders the commands, append form included. Those commands cover the read, byte count, node -e compare, write, re-read, and restore.
5. **Drop runtime internals with no action.** Moved field rules omit runtime details that give the orchestrator no action. The rules keep every sentence that a core-parity test pins.
6. **Keep core parity.** The core instructions and headless prompts stay in step. Parity tests render the moved rules through resultPrompt. The localFilesDiffer and refused --cwd omissions of ADR 0148 stay unchanged.

## Consequences

- Every headless turn pays only for live field rules and one report format.
- The first prompt omits rules for fields that its turn cannot carry.
- A rule that governs the finish summary stays reachable through a generic mapping rule.
- Worker shell commands for shared body edits stay in the worker prompt alone.
- Runtime internals with no orchestrator action leave the moved field rules.

## Alternatives

1. **Keep rare-field rules in the first prompt.** Rejected. Most turns carry none of those fields.
2. **Render both report formats in every first prompt.** Rejected. A run uses one format only.
3. **Repeat worker shell commands in the first prompt.** Rejected. The orchestrator runs none of them.
4. **Leave runtime internals in the moved field rules.** Rejected. They give the parent no action.

## Authors

Andro Marces

## Links

- [Issue #2336: Move rare-field, other-format, and worker shell rules out of the headless orchestrator first prompt](https://github.com/andromarces/agent-loops/issues/2336)
- [Pull request #2342: Move rare-field, format, and body-edit rules out of the first headless prompt](https://github.com/andromarces/agent-loops/pull/2342)
- [ADR 0148: Omit dead rules from the headless orchestrator prompt](0148-omit-dead-rules-from-the-headless-orchestrator-prompt.md)
- [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-validated-json-report-record.md)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- Code: `initialPrompt` and `resultPrompt` in `src/prompts/orchestrator.mjs`, and report format wiring in `src/runtime.mjs`
- Tests: `tests/prompts/orchestrator.test.mjs`, `tests/prompts/rules.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
