# 0304. Accept one escaped report record opening line

## Status

accepted

## Supersedes

This ADR partially supersedes
[ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md).
The replaced part is decision 1's exact opening line: the sentence that the opening line is
exactly ` ```agent-loop-report ` at column 0. The opening line may hold one backslash directly
before the tag at column 0, only when the response holds no exact tagged line. ADR 0190's other
rules stay in force, including the rest of decision 1: the block holds one JSON object, only
whitespace follows the closing fence, prose and quoted text may come before the record, a tagged
opening line counts only outside another fence, and the response holds no other unfenced tagged
opening line.

## Date

2026-12-22

## Context

An OpenCode worker can write a backslash before the opening fence of its report record, as
`\`\`\`agent-loop-report`. The parser then finds no record, the envelope carries `report: null`,
and the parent spends one more turn to get the same report. Issue #2476 recorded one such turn of
22 worker turns in five runs with the same model.

The backslash is the only difference from the accepted opening line. The JSON object, the closing
fence, and the rest of the record were correct in the recorded response. A record that is otherwise
complete should not cost a turn for one escaped character.

## Decision

1. **Accept one escaped opening line when no exact one stands.** `taggedOpeners` in
   `src/lib/report-record.mjs` accepts the line that is exactly one backslash followed by
   `\`\`\`agent-loop-report`, at column 0, for worker and reviewer records. It accepts that line
   only when the response holds no exact tagged line. The check is literal over the response lines:
   an exact tagged line anywhere, a line inside another fence included, turns the escaped form off.
   The escaped line itself counts only outside every open fence, as the exact line does.
2. **Keep every other record rule.** One tagged opening line, the closing fence, whitespace only
   after it, the closed schema, and the competing-verdict check stay. Two escaped opening lines give
   no report. An init task record (`parseTaskReportRecord`) keeps the exact opening line only.
   No envelope field is added, and no prompt text changes.
3. **Select the governing message the same way.** `lastClosingMessage` in
   `src/agents/shared.mjs` and `joinJsonReportParts` in `src/agents/opencode-text.mjs` select a
   message with an exact attempt as before. Only when no message holds an exact attempt does the
   last message with an escaped attempt govern, so an earlier exact record is never replaced by a
   later escaped one. The interleaved-message and unidentified-parts refusals apply to escaped
   attempts in the same way, so an escaped accept is never easier to get than an exact one.

## Consequences

- A response whose only record opens with one escaped line gives a report, so the parent does not
  spend another turn on the same record.
- A response that parses today gives the same result, because the escaped form is read only when no
  exact tagged line stands.
- An escaped line inside another fence stays quoted text, and an exact line anywhere disables the
  escaped form.

## Alternatives

1. **Keep the parser and name the escaped line in the envelope.** Not taken. The owner chose the
   smaller change that recovers the report, and the envelope gains no field.
2. **Accept any number of backslashes, or leading whitespace.** Not taken. The recorded response held one
   backslash at column 0, and a wider rule would accept shapes with no evidence.

## Authors

Andro Marces

## Links

- [Issue #2476: Read or name a worker report record whose opening fence has a leading backslash](https://github.com/andromarces/agent-loops/issues/2476)
- [Pull request #2488](https://github.com/andromarces/agent-loops/pull/2488)
- [ADR 0190](0190-replace-the-markdown-closing-block-with-a-json-report-record.md), decision 1
- Code: `taggedOpeners`, `hasEscapedReportRecordAttempt`, `extractReportRecord`, and `parseReportRecord` in `src/lib/report-record.mjs`, `lastClosingMessage` in `src/agents/shared.mjs`, and `joinJsonReportParts` in `src/agents/opencode-text.mjs`
- Tests: `tests/lib/report-record.test.mjs`, `tests/agents/shared.test.mjs`, and `tests/agents/opencode.stream.test.mjs`
- [ADR Index](README.md)
