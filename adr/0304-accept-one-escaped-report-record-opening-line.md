# 0304. Accept one escaped report record opening line

## Status

partially-superseded

Partially superseded by [ADR 0434: Read a complete report at the end of a child response](0434-read-a-complete-report-at-the-end-of-a-child-response.md). The replaced part of decision 2 is the closing fence requirement for a child response. Every other rule of decision 2, and every other decision, stays in force, with whitespace only after a closing fence that is present. An init task still needs the closing fence.

## Supersedes

This ADR partially supersedes
[ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md).

The replaced part of decision 1 is its exact opening line: the sentence that the opening line is
exactly ` ```agent-loop-report ` at column 0. A projection in `src/lib/report-record.mjs` now reads
one backslash directly before the fence at column 0, under the rules of decision 1 below. The other
rules of decision 1 stay in force: the block holds one JSON object, only whitespace follows the
closing fence, prose and quoted text may come before the record, a tagged opening line counts only
outside another fence, and the response holds no other unfenced tagged opening line.

The replaced part of decision 7 is its selection sentence that the last message with an attempt
governs, for one case only: an earlier exact attempt and a later escaped attempt. The earlier exact
attempt governs. Decision 7's other rules stay in force, including the OpenCode join, the
interleaved-message guard, and the unidentified-parts guard. A quoted exact tag inside a fence is no
attempt, so it neither governs nor turns an escaped attempt off in another message.

## Date

2026-12-22

## Context

An OpenCode worker can write a backslash before the opening fence of its report record, as
`\```agent-loop-report`. The parser then finds no record, the envelope carries `report: null`,
and the parent spends one more turn to get the same report. Issue #2476 recorded one such turn of
22 worker turns in five runs with the same model.

The backslash is the only difference from the accepted opening line. The JSON object, the closing
fence, and the rest of the record were correct in the recorded response. A record that is otherwise
complete should not cost a turn for one escaped character.

A per-check handling of the escaped line was tried first. It read a multiline escaped reviewer
record as unfenced text, so a `verdict` key competed with the record's own verdict. It also let the
closing fence of an escaped record open a fence that hid a later exact record. One projection of the
text before the present parser runs keeps the record body fenced and pairs the escaped fence.

## Decision

1. **Project the response once, then parse it unchanged.** `projectReportRecord` in
   `src/lib/report-record.mjs` reads the response at the entry of the child-response functions:
   `parseReportRecord`, the outside-text functions, and the attempt check.
   `parseTaskReportRecord` never applies it. An escaped line is exactly one backslash plus the tag
   at column 0.
   - When the response has no exact tagged line anywhere, each escaped line becomes the exact tag.
     Two escaped openers then give no report through the one-opener rule, and an escaped line
     inside a longer fence stays a quote.
   - When the response has an exact tagged line and the present parser finds an unfenced one, the
     projection changes nothing.
   - When the response has an exact tagged line but the present parser finds no unfenced one, each
     escaped line becomes a plain fence line (three backticks), so that its closing fence closes it.
     An exact record after a complete escaped record is then read. An exact tag that is only quoted
     inside a longer fence still gives no report.
2. **Keep every other record rule.** One tagged opening line, the closing fence, whitespace only
   after it, the closed schema, and the competing-verdict check stay. Superseded by [ADR 0434](0434-read-a-complete-report-at-the-end-of-a-child-response.md): a child response needs no closing fence. Text after the record stays
   refused, so an exact record followed by an escaped one gives no report, as before.
   No envelope field is added, and no prompt text changes.
3. **Select the governing message.** The response is the text of the one message that governs. The
   last message with an exact attempt governs. With none, the last message with an escaped attempt
   governs. A quoted exact tag inside a fence of another message is no attempt and does not turn the
   escaped form off. `lastClosingMessage` in `src/agents/shared.mjs` and
   `joinJsonReportParts` in `src/agents/opencode-text.mjs` apply this rule. An earlier exact record
   is never replaced by a later escaped one, and the interleaved-message and unidentified-parts
   refusals apply to escaped attempts in the same way, so an escaped accept is never easier to get
   than an exact one.

## Consequences

- A response whose only record opens with one escaped line gives a report, so the parent does not
  spend another turn on the same record.
- A response that parses today gives the same result, because the projection changes nothing when the present parser already finds an unfenced exact opening line.
- A multiline escaped reviewer record keeps its `verdict` key inside the record fence.
- A complete escaped record before a complete exact record reads the exact one.
- An escaped line inside another fence stays quoted text, and an exact tag quoted inside a longer fence gives no escaped report.
- An exact record followed by an escaped one still gives no report, because text follows the record.

## Alternatives

1. **Keep the parser and name the escaped line in the envelope.** Not taken. The owner chose the
   smaller change that recovers the report, and the envelope gains no field.
2. **Teach each check about the escaped line.** Not taken. The competing-verdict check and the fence tracking each needed their own rule, and two readers of one response can disagree. One projection keeps one parser.
3. **Accept any number of backslashes, or leading whitespace.** Not taken. The recorded response held one
   backslash at column 0, and a wider rule would accept shapes with no evidence.

## Authors

Andro Marces

## Links

- [Issue #2476: Read or name a worker report record whose opening fence has a leading backslash](https://github.com/andromarces/agent-loops/issues/2476)
- [Pull request #2488](https://github.com/andromarces/agent-loops/pull/2488)
- [ADR 0190](0190-replace-the-markdown-closing-block-with-a-json-report-record.md), decisions 1 and 7
- Code: `projectReportRecord`, `hasReportRecordAttempt`, `hasExactReportRecordAttempt`, and `parseReportRecord` in `src/lib/report-record.mjs`, `lastClosingMessage` in `src/agents/shared.mjs`, and `joinJsonReportParts` in `src/agents/opencode-text.mjs`
- Tests: `tests/lib/report-record.test.mjs`, `tests/agents/shared.test.mjs`, and `tests/agents/opencode.stream.test.mjs`
- [ADR Index](README.md)
