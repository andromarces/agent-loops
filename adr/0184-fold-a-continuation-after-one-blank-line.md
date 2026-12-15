# 0184. Fold a continuation line after one blank line into its closing-block item

## Status

superseded

Superseded by [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md): decision 11 removes the Markdown parser and prompt rules. [ADR 0267](0267-remove-the-markdown-report-format.md) implements that removal. Every decision in this ADR is replaced.

## Date

2026-11-29

## Context

Issue #2078 records a Claude worker report whose `Notes:` list held a third item with four sub-items, then one whitespace-only line, then an indented continuation paragraph, then two more items. `parseReportBlock` at `2f0212fb` returned null for that shape, and the one repair turn came back `mismatched`, so the parent read `raw`. The shape is the Markdown loose-list continuation form, which the issue #1082 rule does not cover.

A probe at `2f0212fb` returned null for the issue shape. It returned a report that dropped the continuation for the same shape with fewer items, because the fold consumed every dash item and left no dropped list. The repair response then lost those words, so `repairedReportMatches` refused it.

The reviews of the change found the same class twice: a blank-line continuation could hide a later `Verdict: reject` line, so a report that failed acceptance at `2f0212fb` was accepted. Item-local guards reset per list section, skipped nested dash items, and checked only the last sub-item. A continuation at a sub-item's text column also ran where main keeps a different result.

The third review found four more gaps. The null-only retry changed the OpenCode join selection: a `**Checks**` part that main's plain join left null fell back to the heading split, and the retry made the plain join parse and absorbed the Checks into `Why`. The retry also accepted reports that main refused for other reasons, such as a `Verdict: accept` line before `Checks:` or a checkbox item `- [x] **Verdict:** reject`. The copied-label check folded the task and the report through different folds, so identical values from `- first\n\n  more\n- second` did not compare equal. The docs claimed `- a\n  \n  more` reads `a more`, while main's first parse wins and reads `a`.

The fourth review found three more gaps in the retry. It rewrote line endings, so a CRLF report with no blank lines bypassed the multipart guard on the retried text. It also removed blanks outside a label's own list, merging indented paragraphs under a bare heading, in prose, or before the block. The OpenCode fallback chose the glued candidate when both candidates were null under main's rules, so the retry lost Checks. The rule below preserves bytes, scopes the removal to a label's own list inside the block, and leaves main's candidate choice alone.

The fifth review found two more gaps. The bold-label guard read main's parse of the original text, so a bold report with a named gap had a null main parse and the retry's report passed the guard; a multi-part unidentified turn then accepted it. The retry also stopped at the first gap in a list because the next scope walk crossed the removed blank. The rule below runs the bold guard around the retried inner parse and removes every scoped blank in one pass.

The issue offers a parser fold or a prompt bar. The fold follows [ADR 0140](0140-fold-every-closing-block-list-level.md) and [ADR 0167](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md), which keep the report that the worker already wrote. The rule below is structural: main's rules decide first, and the retry runs only on a null main parse when no hidden Verdict line exists.

## Decision

1. **Parse with main's rules first.** Run the parser on the response exactly as main does. A non-null report returns unchanged, so every input main parses keeps its report and its refusal or acceptance. The bold-label guard calls the retrying parse with both label settings, so it sits around the retried inner parse. A bold report with a named gap therefore still fails closed in a multi-part unidentified turn, and the multipart guard reads the retried bold and plain parses.
2. **Retry once only on a null main parse, with every named blank line removed in one pass.** A named blank line is one blank or whitespace-only line inside the closing block, after its start and before its final `Verdict:` line or end, directly between a list item, sub-item, or continuation of a list that starts directly under a label line (or after one blank line) and an indented continuation line that `isContinuationLine` accepts. The walk treats an earlier removed blank as absent, so a later gap in the same list reaches the list start and is removed too. The retry removes each whole line with its own terminator and changes no other byte, so CRLF and mixed endings stay as main sees them; no line is normalized or re-joined. Main's parser runs unchanged on the retried text, so Verdict order, checkbox and bold hidden-Verdict refusals, sections, `hasDroppedList`, and outside-block masking all apply. A blank under a bare heading, in prose, or before the block stays. `withoutNamedBlankLines` and `chosenReport` in `src/lib/report.mjs` read it.
3. **Refuse the retry when any other Verdict line exists.** When any line reads as a Verdict line (any indentation, dash, ordered, bold, plain, or task-list checkbox form) other than the closing block's own final column-0 `Verdict:` label line, return the main null. A `Verdict:` line before a later line, such as `Checks:`, is not the final line and counts. The check is structural over the whole response, so no item-local guard can reset per section or skip a nested item. `hasHiddenVerdictLine` reads it.
4. **Keep main's join candidate.** The OpenCode join and split selection returns the candidate main selects by its fallback order: the plain join when main parses it, otherwise the split text. The retry runs on that chosen text only, so it never changes which candidate is chosen. `joinTextParts` in `src/agents/opencode-text.mjs` reads it.
5. **Compare a copied label against both task values.** When the report comes from the retry, the copied-label check reads each task label value with main's parse and with the retry parse of the task, and a copy names the label when the report value equals either. A report from main uses main's task value only. The repair match folds the original with the retry mode of the repaired response, because main only compares a non-null repaired report and HEAD then uses main's mode. No other two-text comparison can miss a match main finds.
6. **Keep the outside-block, per-label, and raw-line diagnostics on the chosen parse.** The parser builds one text per label with each dash item's own lead left out, and the continuation joins the masked part it continues. The checks read that text once, with no string replacement and no spelling match. Each diagnostic uses the scoped retry that produced the returned parse, and main's text for a null.
7. **Apply the two-step once.** The shared parse in `src/lib/report.mjs` serves the dispatch envelope, interactive `role finish --require-accept`, and headless `runLoop` with `requireAccept` true.
8. **Keep the prompt text.** The worker preamble and the repair prompt are unchanged, because the retry keeps the report that the worker already wrote.
9. **State the rule in the docs.** `docs/orchestrator/closing-block.md` states the main-first parse, the named blank-line retry, and the hidden-Verdict refusal.

## Consequences

- The issue #2078 shape parses, the continuation stays in the item that it continues, and every byte including the line terminators stays.
- Every input main parses keeps its report exactly, because main's rules run first.
- A new parse and acceptance happen only for a null main parse with no hidden Verdict line and at least one named blank line inside the block under a label's own list.
- A CRLF report keeps main's multipart refusal. A CRLF issue shape parses when main's guards pass on it.
- A bold report with a named gap fails closed in a multi-part unidentified turn, because the bold guard reads the retried plain parse.
- A blank under a bare heading, in prose, or before the block stays, so a copied `Notes` value and the worker's outside-block exception keep main's result.
- The OpenCode fallback keeps main's candidate, and the retry applies to that candidate only and keeps Checks.
- The copied-label guard reads both the main and retry task values when the report comes from the retry, so it never misses a copy main flags. The repair test fails on main and passes on the retry.
- A hidden Verdict line before or after the continuation, at any indentation, item, or task-list checkbox form, keeps main's null. So does a Verdict line before a later line such as `Checks:`.
- Two blank lines, a non-named blank line, an indented list line, an indented label or `Verdict` line, and unindented prose keep main's result.
- A block whose only defect is this blank line no longer needs a repair turn.
- The docs state the actual `a` output for the example where the first parse wins.

### Probe

- A parser check compared `parseReportBlock`, `parseVerdict`, and `acceptanceFailure` at `2f0212fb` and at the change over 559,240 sequences of up to four units, each in LF and CRLF. The prefixes cover notes, why, a bare heading with a list, and indented prose before the block. The units are dash items, sub-items, indented continuations, whitespace-only and blank lines, prose, indented list and label lines, and dash, ordered, bold, checkbox, indented, and plain Verdict lines.
- 600 sequences differ, all the issue shape: 600 new parses and 600 new acceptances. No main report changes, no main report is lost, no verdict changes, and no main acceptance changes.
- Explicit multi-gap cases check two gaps in one list, two labels with gaps, a bold gap, and the hidden-Verdict placements. Every difference is the issue shape, and no change is outside it.
- The guard inputs keep main's report outcome, including the CRLF plain report with no blank lines and the bold gap unidentified input. A bold gap report now fails closed.
- An OpenCode selection check compared 40 part pairs with bold and plain labels, identified and unidentified parts, and gap, no-gap, and multi-gap inputs. 12 stream-guard errors matched, 0 selection mismatches, 16 keep main's result exactly, 12 retry the candidate main selects, and 0 changes are outside the issue shape.
- A copied-label check covered each of the six labels with and without the report gap and with and without the task shape. No copy that main flags is missed, and no change is outside the issue shape. The repair test's repaired block parses to null at main and matches on the retry. The hard-coded tests read the expected values from main at `2f0212fb`.

## Alternatives

1. **Bar the blank line in the worker prompt.** Not taken. The issue's other branch, and the retry keeps the report that the worker already wrote.
2. **Guard each Verdict item in the fold.** Not taken. The second review found that item-local guards reset per list section, skip nested dash items, and check only the last sub-item. The hidden-Verdict refusal over the whole response is structural.
3. **Fold first and compare with main.** Not taken. Main's rules run first now, so every input main parses keeps its report by construction.
4. **Keep the retry inside the fold.** Not taken. Main's full rule set must read the retried lines, so whole named blank lines are left out of the line array and main's parser runs again. This covers the Verdict order, checkbox, and section refusals without a hand-written fold.
5. **Normalize line endings in the retry.** Not taken. The retry removes whole lines with their own terminators and changes no other byte, so a guard and the parser read the same CRLF or mixed endings main sees.
6. **Read main's parse in the bold guard.** Not taken. The bold guard calls the retrying parse with both label settings, so the retry sits inside the guard and a bold report with a gap keeps main's refusal.
7. **Remove only the first gap.** Not taken. One pass treats an earlier removed blank as absent, so every scoped gap in a list is removed before main's parser runs.
8. **Remove a blank line anywhere.** Not taken. The removal is scoped to a label's own list inside the closing block, so a bare heading, prose, a section, and text before the block keep their blank lines.
9. **Try the retry before main's join candidates.** Not taken. Main's candidate is kept, and the retry runs on that text only.
10. **Fold two or more blank lines too.** Not taken. The issue names one blank line, and the wider retry changes the two-blank-line refusal.
11. **Fold a blank line before an indented list or label line.** Not taken. An indented list stays a dropped list, and an indented label line stays a refusal, as before.

## Authors

Andro Marces

## Links

- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)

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
