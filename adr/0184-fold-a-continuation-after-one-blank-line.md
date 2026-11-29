# 0184. Fold a continuation line after one blank line into its closing-block item

## Status

accepted

## Date

2026-11-29

## Context

Issue #2078 records a Claude worker report whose `Notes:` list held a third item with four sub-items, then one whitespace-only line, then an indented continuation paragraph, then two more items. `parseReportBlock` at `2f0212fb` returned null for that shape, and the one repair turn came back `mismatched`, so the parent read `raw`. The shape is the Markdown loose-list continuation form, which the issue #1082 rule does not cover.

A probe at `2f0212fb` returned null for the issue shape. It returned a report that dropped the continuation for the same shape with fewer items, because the fold consumed every dash item and left no dropped list. The repair response then lost those words, so `repairedReportMatches` refused it.

The reviews of the change found the same class twice: a blank-line continuation could hide a later `Verdict: reject` line, so a report that failed acceptance at `2f0212fb` was accepted. Item-local guards reset per list section, skipped nested dash items, and checked only the last sub-item. A continuation at a sub-item's text column also ran where main keeps a different result.

The third review found four more gaps. The null-only retry changed the OpenCode join selection: a `**Checks**` part that main's plain join left null fell back to the heading split, and the retry made the plain join parse and absorbed the Checks into `Why`. The retry also accepted reports that main refused for other reasons, such as a `Verdict: accept` line before `Checks:` or a checkbox item `- [x] **Verdict:** reject`. The copied-label check folded the task and the report through different folds, so identical values from `- first\n\n  more\n- second` did not compare equal. The docs claimed `- a\n  \n  more` reads `a more`, while main's first parse wins and reads `a`.

The issue offers a parser fold or a prompt bar. The fold follows [ADR 0140](0140-fold-every-closing-block-list-level.md) and [ADR 0167](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md), which keep the report that the worker already wrote. The rule below is structural: main's rules decide first, and the fold runs only on a null main parse when no hidden Verdict line exists.

## Decision

1. **Parse with main's rules first.** Run the parser on the response exactly as main does. A non-null report returns unchanged, so every input main parses keeps its report and its refusal or acceptance.
2. **Retry once only on a null main parse, on the same line array with each named blank line left out.** A named blank line is one blank or whitespace-only line directly between a list item or sub-item line, or its existing continuation line, and an indented continuation line that `isContinuationLine` accepts. Every other line stays, and main's parser runs unchanged, so Verdict order, checkbox and bold hidden-Verdict refusals, sections, `hasDroppedList`, and outside-block masking all apply to the retried lines. The result equals main's existing issue #1082 continuation. Leaving whole lines out of the line array is the only change; no string replacement or spelling match runs. `withoutNamedBlankLines` and `chosenReport` in `src/lib/report.mjs` read it.
3. **Refuse the retry when any other Verdict line exists.** When any line reads as a Verdict line (any indentation, dash, ordered, bold, plain, or task-list checkbox form) other than the closing block's own final column-0 `Verdict:` label line, return the main null. A `Verdict:` line before a later line, such as `Checks:`, is not the final line and counts. The check is structural over the whole response, so no item-local guard can reset per section or skip a nested item. `hasHiddenVerdictLine` reads it.
4. **Try main's rules for every join candidate first.** The OpenCode join and split selection tests every candidate with `parseReportBlockWithMain` in main's order, and calls the retry only when every candidate is null under main's rules. Main's selected text is kept whenever main made one. `joinTextParts` in `src/agents/opencode-text.mjs` reads it.
5. **Fold both sides of a comparison through the same retry.** The copied-label check parses the task text with the retry mode of the response that produced the report, and the repair match folds the original with the retry mode of the repaired response. Identical values then compare equal.
6. **Keep the outside-block, per-label, and raw-line diagnostics on the chosen parse.** The parser builds one text per label with each dash item's own lead left out, and the continuation joins the masked part it continues. The checks read that text once, with no string replacement and no spelling match. Each diagnostic uses the retry mode that produced the returned parse, and main's mode for a null.
7. **Apply the two-step once.** The shared parse in `src/lib/report.mjs` serves the dispatch envelope, interactive `role finish --require-accept`, and headless `runLoop` with `requireAccept` true.
8. **Keep the prompt text.** The worker preamble and the repair prompt are unchanged, because the retry keeps the report that the worker already wrote.
9. **State the rule in the docs.** `docs/orchestrator/closing-block.md` states the main-first parse, the named blank-line retry, and the hidden-Verdict refusal.

## Consequences

- The issue #2078 shape parses, and the continuation stays in the item that it continues.
- Every input main parses keeps its report exactly, because main's rules run first.
- A new parse and acceptance happen only for a null main parse with no hidden Verdict line and at least one named blank line.
- The OpenCode join keeps main's heading split whenever main's plain join or split parses.
- The copied-label guard compares identical task and report values through the same retry, and the repair test fails on main and passes on the retry.
- A hidden Verdict line before or after the continuation, at any indentation, item, or task-list checkbox form, keeps main's null. So does a Verdict line before a later line such as `Checks:`.
- Two blank lines, a non-named blank line, an indented list line, an indented label or `Verdict` line, and unindented prose keep main's result.
- A block whose only defect is this blank line no longer needs a repair turn.
- The docs state the actual `a` output for the example where the first parse wins.

### Probe

- A parser check compared `parseReportBlock`, `parseVerdict`, and `acceptanceFailure` at `2f0212fb` and at the change over 950,510 sequences of up to four units. The units are dash items, sub-items, a deep sub-item, indented continuations at several columns, a whitespace-only line, a blank line, an unindented prose line, an indented list line, an indented label line, dash, ordered, bold, nested dash, nested ordered, indented, plain, and checkbox `Verdict` lines, a plain `Verdict: accept` line, and a bold line.
- 72 sequences differ, all the issue shape: 72 new parses and 72 new acceptances, and none holds a hidden Verdict line. No main report changes, no main report is lost, no verdict changes, no hidden Verdict line yields a new parse, no new parse is outside the named continuation, and no main acceptance changes.
- An OpenCode join check compared 25 part pairs. 19 keep main's result exactly. 6 retry a plain join where main had no parse, with no new acceptance, no main report change, and no verdict change.
- The copied-label check fires for identical values from `- first\n\n  more\n- second`, and the repair test's repaired block parses to null at main and matches on the retry. The hard-coded tests read the expected values from main at `2f0212fb`.

## Alternatives

1. **Bar the blank line in the worker prompt.** Not taken. The issue's other branch, and the retry keeps the report that the worker already wrote.
2. **Guard each Verdict item in the fold.** Not taken. The second review found that item-local guards reset per list section, skip nested dash items, and check only the last sub-item. The hidden-Verdict refusal over the whole response is structural.
3. **Fold first and compare with main.** Not taken. Main's rules run first now, so every input main parses keeps its report by construction.
4. **Keep the retry inside the fold.** Not taken. Main's full rule set must read the retried lines, so whole named blank lines are left out of the line array and main's parser runs again. This covers the Verdict order, checkbox, and section refusals without a hand-written fold.
5. **Fold two or more blank lines too.** Not taken. The issue names one blank line, and the wider retry changes the two-blank-line refusal.
6. **Fold a blank line before an indented list or label line.** Not taken. An indented list stays a dropped list, and an indented label line stays a refusal, as before.
7. **Try the retry before main's join candidates.** Not taken. Main's choice is kept whenever main made one, so the OpenCode heading split still wins.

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
  - Parse: `withoutNamedBlankLines`, `hasHiddenVerdictLine`, `chosenReport`, and `parseReportBlockWithMain` in `src/lib/report.mjs`
  - Join: `joinTextParts` in `src/agents/opencode-text.mjs`
  - Comparisons: `copiedTaskReportLabels` and `repairedReportMatches` in `src/lib/report.mjs`
  - Docs: `docs/orchestrator/closing-block.md`
  - Tests: `tests/lib/report.test.mjs`, `tests/agents/opencode.stream.test.mjs`, and `tests/child-turn.report-repair.test.mjs`
- [ADR Index](README.md)
