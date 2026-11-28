# 0184. Fold a continuation line after one blank line into its closing-block item

## Status

accepted

## Date

2026-11-29

## Context

Issue #2078 records a Claude worker report whose `Notes:` list held a third item with four sub-items, then one whitespace-only line, then an indented continuation paragraph, then two more items. `parseReportBlock` at `2f0212fb` returned null for that shape, and the one repair turn came back `mismatched`, so the parent read `raw`. The shape is the Markdown loose-list continuation form, which the issue #1082 rule does not cover.

A probe at `2f0212fb` returned null for the issue shape. It returned a report that dropped the continuation for the same shape with fewer items, because the fold consumed every dash item and left no dropped list. The repair response then lost those words, so `repairedReportMatches` refused it.

The issue offers a parser fold or a prompt bar. The fold follows [ADR 0140](0140-fold-every-closing-block-list-level.md) and [ADR 0167](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md), which keep the report that the worker already wrote.

## Decision

1. **Fold one blank line before an indented continuation.** One blank or whitespace-only line directly before an indented continuation line folds that line into the item above with a space, as a direct continuation does (issue #1082). The fold applies at every item level. `takeContinuations` in `src/lib/report.mjs` reads it.
2. **Keep every other main result.** Two blank lines, a blank line before an indented list line, a blank line before an indented report label or `Verdict` line, a blank line before a dash item, and a blank line before unindented prose keep main's result. Only one blank line per item folds.
3. **Keep the outside-block check unchanged.** The fold builds one text per label with each dash item's own lead left out, and the continuation joins the masked part it continues. The check runs once on that text, with no string replacement and no spelling match.
4. **Apply the fold once.** The shared parse in `src/lib/report.mjs` serves the dispatch envelope, interactive `role finish --require-accept`, and headless `runLoop` with `requireAccept` true.
5. **Keep the prompt text.** The worker preamble and the repair prompt are unchanged, because the fold keeps the report that the worker already wrote.
6. **State the rule in the docs.** `docs/orchestrator/closing-block.md` states that one blank or whitespace-only line before an indented continuation line keeps the run.

## Consequences

- The issue #2078 shape parses, and the continuation stays in the item that it continues.
- A repair whose block keeps the shape and restates the same words matches the original response, so the repair is accepted instead of `mismatched`.
- Every shape that main accepts keeps its report or refusal except the named shape. On that shape main returns null, or returns a report that drops the continuation; the continuation now joins the item.
- A block whose only defect is this blank line no longer needs a repair turn.
- Two blank lines, an indented list line, an indented label or `Verdict` line, a dash item, and unindented prose keep their earlier results.

### Probe

- A differential check compared `parseReportBlock`, `parseVerdict`, and `acceptanceFailure` at `2f0212fb` and at the change over 41,371 sequences of up to four units. The units are dash items, sub-items, a deep sub-item, an indented continuation, a whitespace-only line, a blank line, an unindented prose line, an indented list line, an indented label line, an indented `Verdict` line, and a bold line.
- 114 sequences differ, and every one holds a blank or whitespace-only line directly before an indented continuation line. 18 are newly parseable, and 96 keep main's parse and add the continuation that main dropped.
- No sequence that main parses is refused. The hard-coded tests read the expected values from main at `2f0212fb`.

## Alternatives

1. **Bar the blank line in the worker prompt.** Not taken. The issue's other branch, and the fold keeps the report that the worker already wrote.
2. **Fold two or more blank lines too.** Not taken. The issue names one blank line, and the wider fold changes the two-blank-line refusal.
3. **Fold a blank line before an indented list or label line.** Not taken. An indented list stays a dropped list, and an indented label line stays a refusal, as before.

## Authors

Andro Marces

## Links

- [Issue #2078](https://github.com/andromarces/agent-loops/issues/2078)
- [PR #2079: Fold a continuation line after one blank line into its closing-block item](https://github.com/andromarces/agent-loops/pull/2079)
- [ADR 0140: Fold every closing-block list level](0140-fold-every-closing-block-list-level.md)
- [ADR 0167: Fold a second dash list and a prose line under one closing-block label](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md)
- [ADR 0168: Fold a closing-block list item that opens with a plain label name](0168-fold-a-plain-label-list-item.md)
- [ADR 0182: Fold a prose section with no list under one closing-block label](0182-fold-a-prose-section-with-no-list-under-one-closing-block-label.md)
- [ADR 0094: Repair a null child closing block once in the same session](0094-repair-a-null-child-closing-block.md)
- Implementation:
  - Fold: `takeContinuations` and `takeItems` in `src/lib/report.mjs`
  - Docs: `docs/orchestrator/closing-block.md`
  - Tests: `tests/lib/report.test.mjs` and `tests/child-turn.report-repair.test.mjs`
- [ADR Index](README.md)
