# 0335. Count an empty line after its appended row as a first-read line

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0321: Accept an empty row as a separator in a body-lock append file](0321-accept-an-empty-row-as-a-separator-in-a-body-lock-append-file.md). The replaced parts are the last two sentences of decision 4, on the alignment and the fewest separators, and the second known limit in Consequences. Every other part of decision 4, and every other decision, consequence, and alternative of ADR 0321, stays in force.

## Date

2026-12-26

## Context

A restore of the `body-lock` append form adds the missing lines at the end of the body. When another writer changes the line order, a restored blank line can stand after the appended row. ADR 0321 can align such a line with the appended separator, which stands before its row in the written lines. A recheck of the restored body then reports the blank line as lost, although the body holds it. Issue #2592 records the case.

## Decision

1. **Written lines.** The re-read check aligns the re-read with the written lines, which are the first-read lines followed by the appended lines. A separator is an appended empty line, and its row is the next written line.
2. **Row order.** A separator cannot match an empty line of the re-read when its row occurs in the re-read and neither a copy of that row nor a line that the written lines lack follows the empty line. In every other case the two empty lines can match. A restore writes at the end of the body, so directly after a restore only other restored lines follow a restored line.
3. **Count.** The alignment is the longest common subsequence under decision 2. Among the longest alignments the check takes the one with the fewest separators, and it leaves the separators of that alignment out of the count of empty lines.
4. **Writes.** The append and the restore write the appended lines and the restored lines at the end of the body. The check adds no read and no write.

## Consequences

- A recheck directly after a restore reports no missing line when the re-read before that restore held every appended row.
- The check compares counts. It does not know which write made an empty line, so its result is no proof of the origin of that line.
- The examples below use the first read `Intro`, empty line, `Old`, and the appended lines empty line, `## New`.
- A re-read `Intro`, `Old`, empty line, `## New` reports the first-read empty line as lost. So does the same re-read with a line of another writer before `## New`.
- **Known limit:** when a blank line and an appended row are both lost, the restore can write the blank line directly before that row. The result can be the re-read of the previous item, so a recheck reports the empty line again.
- **Known limit:** `## New`, `Intro`, `Old`, empty line gives no report. A restore can write these bytes, and so can a writer that moves `## New` and removes the first-read empty line.
- **Known limit:** `Intro`, `## New`, `Old`, empty line, `Other` reports the empty line as lost, also when a restore wrote that empty line and a writer added `Other` later.
- **Known limit:** between alignments of equal length, the empty line counts as the first-read line. So `Old`, `Intro`, empty line, `## New` gives no report, also when the empty line is the separator.
- **Known limit:** with several separators, an empty line that one separator cannot match can still match another one, so a moved row can also give a report for a remaining separator. With the appended lines empty line, `## New`, empty line, `- new`, the re-read `## New`, `Intro`, `Old`, empty line, `- new` reports the first-read empty line as lost.

## Alternatives

1. **Require the row directly after the empty line.** Not taken. Another writer can insert a line between them, and the separator could then stand in for a lost blank line.
2. **Refuse the match whenever the row stands only before the empty line.** Not taken. It would drop the report for `Intro`, `## New`, `Old`, empty line, `Other`.
3. **Change the restore position.** Not taken. A restore would have to place each line inside a body that another writer changed, and it would change the bytes that the command writes.

## Authors

Andro Marces

## Links

- [Issue #2592: Do not count a restored blank line as an appended separator in body-lock](https://github.com/andromarces/agent-loops/issues/2592)
- [Pull request #2603: Narrow which empty line a body-lock separator can match](https://github.com/andromarces/agent-loops/pull/2603)
- [ADR 0321: Accept an empty row as a separator in a body-lock append file](0321-accept-an-empty-row-as-a-separator-in-a-body-lock-append-file.md)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- Implementation:
  - Source: `survivingSeparators` in `src/lib/body-lock-cli.mjs`
  - Docs: `docs/reference/body-lock.md`
  - Tests: `tests/lib/body-lock-cli.test.mjs`
- [ADR Index](README.md)
