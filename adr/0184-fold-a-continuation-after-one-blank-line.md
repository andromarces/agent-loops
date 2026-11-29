# 0184. Fold a continuation line after one blank line into its closing-block item

## Status

accepted

## Date

2026-11-29

## Context

Issue #2078 records a Claude worker report whose `Notes:` list held a third item with four sub-items, then one whitespace-only line, then an indented continuation paragraph, then two more items. `parseReportBlock` at `2f0212fb` returned null for that shape, and the one repair turn came back `mismatched`, so the parent read `raw`. The shape is the Markdown loose-list continuation form, which the issue #1082 rule does not cover.

A probe at `2f0212fb` returned null for the issue shape. It returned a report that dropped the continuation for the same shape with fewer items, because the fold consumed every dash item and left no dropped list. The repair response then lost those words, so `repairedReportMatches` refused it.

The reviews of the change found the same class twice: a blank-line continuation could hide a later `Verdict: reject` line, so a report that failed acceptance at `2f0212fb` was accepted. Item-local guards reset per list section, skipped nested dash items, and checked only the last sub-item. A continuation at a sub-item's text column also ran where main keeps a different result.

The issue offers a parser fold or a prompt bar. The fold follows [ADR 0140](0140-fold-every-closing-block-list-level.md) and [ADR 0167](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md), which keep the report that the worker already wrote. The rule below is structural: main's rules decide first, and the fold runs only on a null main parse when no hidden Verdict line exists.

## Decision

1. **Parse with main's rules first.** Run the parser with the blank-line continuation fold off, exactly as main does. A non-null report returns unchanged, so every input main parses keeps its report and its refusal or acceptance.
2. **Retry once with the fold only on a null main parse.** One blank or whitespace-only line directly before an indented continuation line at the text column of a column-0 `- ` or `N. ` item folds that line into the item with a space, as a direct continuation does (issue #1082). A continuation at a sub-item's text column keeps main's result. Only a null main parse reaches the retry. `takeContinuations` and `chosenReport` in `src/lib/report.mjs` read it.
3. **Refuse the retry when any other Verdict line exists.** When any line reads as a Verdict line (any indentation, dash, ordered, bold, or plain form) other than the closing block's own final column-0 `Verdict:` label line, return the main null. The check is structural over the whole response, so no item-local guard can reset per section or skip a nested item. `hasHiddenVerdictLine` reads it.
4. **Keep the outside-block, copied-label, per-label, and raw-line fallback on the chosen parse.** The fold builds one text per label with each dash item's own lead left out, and the continuation joins the masked part it continues. The checks read that text once, with no string replacement and no spelling match. Each diagnostic uses the fold setting that produced the returned parse, and main's setting for a null.
5. **Apply the two-step once.** The shared parse in `src/lib/report.mjs` serves the dispatch envelope, interactive `role finish --require-accept`, and headless `runLoop` with `requireAccept` true.
6. **Keep the prompt text.** The worker preamble and the repair prompt are unchanged, because the fold keeps the report that the worker already wrote.
7. **State the rule in the docs.** `docs/orchestrator/closing-block.md` states the main-first parse, the item's text column, and the hidden-Verdict refusal.

## Consequences

- The issue #2078 shape parses, and the continuation stays in the item that it continues.
- Every input main parses keeps its report exactly, because main's rules run first.
- A new parse and acceptance happen only for a null main parse with no hidden Verdict line and the named continuation.
- A repair that restates the continuation content in a canonical block matches the original response, so the repair is accepted instead of `mismatched`.
- A hidden Verdict line before or after the continuation, at any indentation or item form, keeps main's null, so a rejection cannot disappear behind the block's final accept verdict.
- A continuation at a sub-item's text column keeps main's result.
- Two blank lines, a continuation at another column, an indented list line, an indented label or `Verdict` line, a dash item, and unindented prose keep main's result.
- A block whose only defect is this blank line no longer needs a repair turn.

### Probe

- A differential check compared `parseReportBlock`, `parseVerdict`, and `acceptanceFailure` at `2f0212fb` and at the change over 692,402 sequences of up to four units. The units are dash items, sub-items, a deep sub-item, an indented continuation at the item's text column and at a deeper column, a whitespace-only line, a blank line, an unindented prose line, an indented list line, an indented label line, dash, ordered, bold, nested dash, nested ordered, indented, and plain `Verdict: reject` lines, a plain `Verdict: accept` line, and a bold line.
- 36 sequences differ, all the issue shape: 36 new parses and 36 new acceptances, and none holds a hidden Verdict line.
- No main report changes, no main report is lost, no verdict changes, no hidden Verdict line yields a new parse, and no new parse is outside the named continuation. The hard-coded tests read the expected values from main at `2f0212fb`.

## Alternatives

1. **Bar the blank line in the worker prompt.** Not taken. The issue's other branch, and the fold keeps the report that the worker already wrote.
2. **Guard each Verdict item in the fold.** Not taken. The second review found that item-local guards reset per list section, skip nested dash items, and check only the last sub-item. The hidden-Verdict refusal over the whole response is structural.
3. **Fold first and compare with main.** Not taken. Main's rules run first now, so every input main parses keeps its report by construction.
4. **Fold two or more blank lines too.** Not taken. The issue names one blank line, and the wider fold changes the two-blank-line refusal.
5. **Fold a blank line before an indented list or label line.** Not taken. An indented list stays a dropped list, and an indented label line stays a refusal, as before.
6. **Fold a continuation at a sub-item's text column too.** Not taken. The issue shape needs only the item's text column, and main's result at a deeper column stays.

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
- [ADR 0134: Detect a worker report label outside the closing block](0134-detect-a-worker-report-label-outside-the-closing-block.md)
- [ADR 0135: Detect an outside-block report label for every child role](0135-detect-an-outside-block-report-label-for-every-child-role.md)
- [ADR 0137: Name a report value copied from the init task](0137-name-a-report-value-copied-from-the-init-task.md)
- [ADR 0139: Name no outside-block label without outside text](0139-name-no-outside-block-label-without-outside-text.md)
- Implementation:
  - Fold: `takeContinuations`, `takeItems`, `hasHiddenVerdictLine`, and `chosenReport` in `src/lib/report.mjs`
  - Docs: `docs/orchestrator/closing-block.md`
  - Tests: `tests/lib/report.test.mjs` and `tests/child-turn.report-repair.test.mjs`
- [ADR Index](README.md)
