# 0335. Count an empty line after its appended row as a first-read line

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0321: Accept an empty row as a separator in a body-lock append file](0321-accept-an-empty-row-as-a-separator-in-a-body-lock-append-file.md). The replaced parts are the last two sentences of decision 4, on the alignment and the fewest separators, and the second known limit in Consequences. Every other part of decision 4, and every other decision, consequence, and alternative of ADR 0321, stays in force.

## Date

2026-12-26

## Context

A restore of the `body-lock` append form adds the missing lines at the end of the body. When another writer changes the line order, a restored blank line can stand after the appended row. ADR 0321 aligns such a line with the appended separator, which stands before its row in the written lines. So a recheck of the restored body reports the blank line as lost, although the body holds it. Issue #2592 records the case.

## Decision

1. **Written lines.** The re-read check aligns the re-read with the written lines, which are the first-read lines followed by the appended lines. A separator is an appended empty line, and its row is the next written line.
2. **Row order.** A separator cannot match an empty line of the re-read when its row occurs in the re-read, and the empty line stands after every copy of that row and after the last line that the written lines do not hold. In every other case the two empty lines can match. A restore writes only at the end of the body, so no line of another writer follows a restored line in a recheck.
3. **Count.** The alignment is the longest common subsequence under decision 2. Among the longest alignments the check takes the one with the fewest separators, and it leaves the separators of that alignment out of the count of empty lines.
4. **Writes.** The append and the restore write the appended lines and the restored lines at the end of the body. The check adds no read and no write.

## Consequences

- A recheck of a restored body counts a restored blank line after the appended row as the first-read line.
- A lost blank line is still reported when the appended lines keep their place after the first-read lines, also with a line of another writer between the separator and its row.
- **Known limit:** some re-reads fit both the loss of a separator and the loss of a first-read blank line with the same bytes. Between alignments of equal length, the empty line counts as the first-read line.
- **Known limit:** when a blank line and an appended row are both lost, the restore can write the blank line directly before that row. Those bytes can equal a body where only the separator stayed. So the line counts as the separator, and a recheck reports the first-read line.
- **Known limit:** when another writer moves the appended row before its separator, the first-read blank line is lost, and no line that the written lines do not hold follows the separator, that separator counts as the first-read line, because the bytes can equal a restored body. This count can apply when another line is lost too.

## Alternatives

1. **Require the row directly after the empty line.** Not taken. Another writer can insert a line between them, and the separator would then stand in for a lost blank line.
2. **Refuse the match whenever the row stands only before the empty line.** Not taken. A line that the written lines do not hold, after the empty line, shows that no restore wrote the empty line. The alternative would drop a report that those bytes allow.
3. **Change the restore position.** Not taken. A restore would have to place each line inside a body that another writer changed, and it would change the bytes that the command writes.

## Authors

Andro Marces

## Links

- [Issue #2592: Do not count a restored blank line as an appended separator in body-lock](https://github.com/andromarces/agent-loops/issues/2592)
- [Pull request #2603: Count a restored blank line as the line it restores in body-lock](https://github.com/andromarces/agent-loops/pull/2603)
- [ADR 0321: Accept an empty row as a separator in a body-lock append file](0321-accept-an-empty-row-as-a-separator-in-a-body-lock-append-file.md)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- Implementation:
  - Source: `survivingSeparators` in `src/lib/body-lock-cli.mjs`
  - Docs: `docs/reference/body-lock.md`
  - Tests: `tests/lib/body-lock-cli.test.mjs`
- [ADR Index](README.md)
