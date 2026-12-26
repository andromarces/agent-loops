# 0321. Accept an empty row as a separator in a body-lock append file

## Status

partially-superseded

Superseded by [ADR 0335](0335-leave-out-a-separator-only-when-its-row-does-not-occur-only-before-it.md) in part. The replaced parts are the last two sentences of decision 4, on the alignment and the fewest separators, and the second known limit in Consequences. In force: every other part of decision 4, and every other decision, consequence, and alternative.

## Superseded by

[ADR 0335: Count an empty line as a separator only when its row does not occur only before it](0335-leave-out-a-separator-only-when-its-row-does-not-occur-only-before-it.md) partially supersedes this ADR. The replaced parts are the last two sentences of decision 4, on the alignment and the fewest separators, and the second known limit in Consequences. Every other part of decision 4, and every other decision, consequence, and alternative, stays in force.

## Supersedes

This ADR partially supersedes [ADR 0271: Add a file input to the body-lock append form](0271-add-a-file-input-to-the-body-lock-append-form.md). The replaced part is decision 3's refusal of every empty row. Every other refusal of decision 3, and every other decision, consequence, and alternative of ADR 0271, stays in force.

## Date

2026-12-25

## Context

ADR 0271 refuses every empty row of an `--append-file`. The append form also appends only lines that the body does not hold, and most bodies already hold a blank line. So an append cannot put a blank line before a new section. Issue #2540 records a heading that landed directly under a list item.

## Decision

1. **Empty row as separator.** An empty row is accepted when a non-empty row follows it directly. That covers one empty row between two non-empty rows and one empty row before the first non-empty row of the file.
2. **Remaining refusals.** Two empty rows in a row, an empty row at the end, and a file with only empty rows are usage errors, exit 64, before the lock and before any `gh` call. `--append ""` stays refused under decision 1 of [ADR 0238](0238-add-an-append-mode-to-body-lock.md).
3. **Write rule.** A separator belongs to the next non-empty row and is written only when that row is written. It is left out when the text directly before it already ends with a blank or whitespace-only line. When every non-empty row is present, the command writes nothing.
4. **Not an appended line.** A separator is not an appended line. Decisions 4 and 5 of ADR 0238, which append only missing lines and verify every appended line, stay in force for every non-empty row. The checks for the lines of the first read are unchanged. To count those lines, the re-read check aligns the re-read with the written lines by their longest common subsequence. Among the longest alignments it takes the one with the fewest separators, and it leaves the separators of that alignment out of the count of empty lines. _The last two sentences, on the alignment and the fewest separators, are superseded by [ADR 0335](0335-leave-out-a-separator-only-when-its-row-does-not-occur-only-before-it.md)._
5. **Worker rule and reference.** The worker rule, the shared-tracking reference, `body-lock --help`, and the body-lock reference state that an empty row gives a blank line.

## Consequences

- One append adds a new section with a blank line before and after its heading.
- A partial retry writes only the missing rows and their own separators.
- **Known limit:** the re-read check compares non-empty appended rows. A restore re-adds a missing appended row and may leave out its separator.
- **Known limit:** some re-reads fit both the loss of a separator and the loss of a first-read blank line with the same bytes. No check can tell them apart, so the empty line counts as the first-read line. _This known limit is superseded by [ADR 0335](0335-leave-out-a-separator-only-when-its-row-does-not-occur-only-before-it.md)._

## Alternatives

1. **Keep the refusal and edit by script.** Not taken. An append-only edit would need a hand-written restore again, which ADR 0238 removes.
2. **Verify separators on the re-read.** Not taken. A separator has no text of its own, so a check needs a position compare.

## Authors

Andro Marces

## Links

- [Issue #2540: Let the body-lock append form add a blank line before a new section](https://github.com/andromarces/agent-loops/issues/2540)
- [Pull request #2547](https://github.com/andromarces/agent-loops/pull/2547)
- [ADR 0271: Add a file input to the body-lock append form](0271-add-a-file-input-to-the-body-lock-append-form.md)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0237: Check the re-read before a body-lock restore](0237-check-the-re-read-before-a-body-lock-restore.md)
- [ADR 0256: Send a delta on resumed worker and reviewer turns](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md)
- [ADR 0260: Deduplicate, move, and gate the worker body-edit rules](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md)
- [ADR 0270: Send the worker body-edit rules once when the gate opens in a resumed session](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- Implementation:
  - Source: `readAppendFileLines` and `appendSharedBody` in `src/lib/body-lock-cli.mjs`
  - Source: `bodyLockRule` in `src/prompts/rules.mjs`
  - Docs: `docs/reference/body-lock.md` and `docs/orchestrator/shared-tracking-artifacts.md`
  - Tests: `tests/lib/body-lock-cli.test.mjs`, `tests/prompts/worker.test.mjs`, `tests/prompts/rules.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
