# 0169. Name the outcome of a repair that does not recover a closing block

## Status

partially-superseded

Partially superseded by [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md). The superseded parts are decisions 1, 2, and 4, and the `failed`, `null`, and `mismatched` outcomes of decision 3, for a `json` run. A `json` null report carries `not-run`. Decision 3's not-run outcome stays in force.

Partially superseded by [ADR 0267](0267-remove-the-markdown-report-format.md). Decisions 1, 2, 4, and 5 and the failed, null, and mismatched outcomes of decision 3 are now superseded in full. Decision 3's not-run outcome stays in force, and its consequences that restate the superseded parts are superseded with them.

## Superseded by

[ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md) partially supersedes this ADR for a `json` run. The replaced parts are decisions 1, 2, and 4, and the `failed`, `null`, and `mismatched` outcomes of decision 3. A `json` null report carries `not-run`. Decision 3's not-run outcome stays in force.

## Date

2026-11-26

## Context

Issue #2015 records an OpenCode worker turn whose closing block held every report label but `Blockers`, with a prose lead and a dash list under `Why`. [ADR 0167](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md) folds that section into the `Why` value. The issue records the repair outcome as unknown and offers two changes: recover the block when the repair restates the original content label by label, or name the repair outcome in the envelope.

A per-label exact match cannot accept a canonical restatement that moves the folded section from `Why` to `Checks`. Allowing a cross-label move would weaken the guard that [ADR 0094](0094-repair-a-null-child-closing-block.md) decision 5 sets: a repair could move a word from `Deferred` to `Checks` and turn `npm test failed` into `npm test failed to run`, or swap which suite passed. The matcher must also tell a held dash value from a label that the original left empty, whether the dash stands inline or as a dash list item.

## Decision

1. **Keep the per-label exact match.** A repaired report is used only when every label holds the same normalized content as the same label in the original response. A repair never alters, adds, drops, or moves a word between labels. The reviewer verdict rule and the accept evidence rule of ADR 0094 decision 5 stay.
2. **Keep an empty label apart from an absent one.** A label that holds a value keeps it under decision 1. A dash value, inline or folded from a list, counts as a held value because the parsed label value says so. A label line that the parser returns as empty is empty, not absent, so the repair must leave it empty. Only a label that no line names may gain a finding, and only a value whose sole word is `none`, in any case, is that finding. The inherited content scan still supplies words that the parser drops, such as a star-list finding, so that shape keeps its comparison. The empty-label rule applies only when the parser returns per-label values for the original block. When the fold fails and the parser reads the raw block, the inherited comparison alone applies, with no added-value check.
3. **Name the repair outcome on a null report.** When the repair does not recover the block, the turn result and the dispatch envelope carry `reportRepairOutcome` with one value: `not-run`, `failed`, `null`, or `mismatched`. The field holds no response text. `not-run` is the fallback when a null report has no repair attempt. `repairedReportMatches` in `src/lib/report.mjs` applies the content rule, and `runChild` in `src/child-turn.mjs` sets the outcome.
4. **Take the outcome route for issue #2015.** The issue records the repair outcome as unknown, and the exact match does not accept a restatement that moves the folded section. A faithful restatement that keeps the section under its original label still recovers the report.
5. **Change no parser shape.** The block that parses keeps its current behavior, and the envelope gains one field.

## Consequences

- The guard is unchanged from ADR 0094 decision 5 except for the empty-label rule, so a repair can never turn a failed check, a passed suite, or a blocker into different words.
- A failed, null, or mismatched repair is now distinguishable in the envelope without response text, so the parent can tell whether the repair turn ran and why it did not recover the block.
- A canonical restatement that moves a folded section leaves `report` null and `raw` carries the original response. The parent reads `reportRepairOutcome` for the reason.
- An explicitly empty required label still makes the report null, and a repair cannot clear that state with a value.
- Every shape from the issue that a faithful restatement can keep label by label still recovers.

## Alternatives

1. **Accept a cross-label move when an absent required label is the only defect.** Not taken. A reviewer report could turn a failed check into a check not yet run and clear the accept gate, and a worker could swap which suite passed.
2. **Default an absent required label to `none` in the parser.** Not taken. It removes the required-label check for every response and hides a real omission.
3. **Fill an explicitly empty label on repair.** Not taken. An empty label is a defect, not an omission, so the repair must not supply a value the child did not state.
4. **Leave the null unexplained.** Not taken. The parent then cannot tell a failed repair from a null or mismatched one.

## Authors

Andro Marces

## Links

- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)

- [Issue #2015](https://github.com/andromarces/agent-loops/issues/2015)
- [PR #2018: Recover a worker report that lacks only Blockers after repair](https://github.com/andromarces/agent-loops/pull/2018)
- [ADR 0094: Repair a null child closing block once in the same session](0094-repair-a-null-child-closing-block.md), which keeps the exact content rule with the empty-label rule
- [ADR 0167: Fold a second dash list and a prose line under one closing-block label](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md), which folds the issue shape's section under `Why`
- Implementation:
  - Content match: `repairedReportMatches` in `src/lib/report.mjs`
  - Repair outcome: `runChild` in `src/child-turn.mjs`, `dispatchPayload` in `src/role/dispatch.mjs`, and `resultPrompt` in `src/prompts/orchestrator.mjs`
  - Docs: `docs/orchestrator/closing-block.md`, `docs/reference/role.md`, and `docs/orchestrator-instructions.md`
  - Tests: `tests/child-turn.report-repair.test.mjs`, `tests/lib/report.test.mjs`, `tests/role/dispatch.reports.test.mjs`, and `tests/prompts/orchestrator.test.mjs`
- [ADR Index](README.md)
