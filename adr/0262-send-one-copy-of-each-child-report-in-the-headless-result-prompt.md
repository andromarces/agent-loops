# 0262. Send one copy of each child report in the headless result prompt

## Status

partially-superseded

Partially superseded by [ADR 0391: Limit the size of each input that enters a prompt or an envelope](0391-limit-inputs-that-enter-a-prompt-or-envelope.md). The replaced part is decision 3, which keeps `raw` whole with no bound. Over 16,384 bytes, `raw` is redacted. A redacted text over 16,384 bytes is cut and written to a file with `rawExcerpt` beside it. Every other decision stays in force.

Partially superseded by [ADR 0267](0267-remove-the-markdown-report-format.md). The replaced parts are decision 8’s markdown sentence ("A `markdown` run reads `parseVerdict(result.response)`.") and its both-envelopes-share-one-helper sentence, and the Consequences bullet "A reviewer result carries its verdict in both report formats." A reviewer result now reads its stored verdict only. Every other decision stays in force.

## Supersedes

This ADR partially supersedes [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md). The superseded parts of decision 10 are the headless result prompt part and the interactive `raw` rule for the worker outside-block exception. The interactive envelope now sends `raw` beside `report` for that worker exception only. The `state.lastResult` part stays in force. The interactive envelope still sends `raw` when `report` is null.

## Date

2026-12-15

## Context

The headless result prompt sent each successful child report twice. `resultPrompt` in `src/prompts/orchestrator.mjs` sent `response`, the full child text, beside `report`, which the runtime parsed from the same text.

`response` had no size bound. Each result prompt stays in the resumed orchestrator session, so the copies add up over the run. The payload had a 2-space indent.

The interactive envelope in `src/role/dispatch.mjs` sends `report`. Before this change, it sent `raw` only when `report` was null, so it had the same worker exception gap. ADR 0190 decision 10 kept `response` in the headless result prompt and in `state.lastResult`. ADR 0190 alternative 2 values the narrative that the headless parent reads.

Omitting `response` also dropped the reviewer verdict in a Markdown run and the worker exception evidence. The verdict lived outside `report`, and the worker exception returned no label.

## Decision

1. **Send the parsed report once.** When `report` parses, the headless result prompt carries `report` and no `response` key. The parsed report stays the main content of the prompt.
2. **Send a null report response as `raw`.** When `report` is null on an ok result, the prompt carries `raw` with the full response. It carries no `response` key.
3. **Keep `raw` whole, with no bound.** ADR 0190 decision 8 makes `raw` the only content of a null report. A bounded tail can drop the head of the response. The prompt keeps `raw` whole.
4. **Keep the full response in the run records.** The transcript and `state.lastResult` still hold the full response. This change does not modify them.
5. **Serialize the payload without indentation.** `resultPrompt` serializes the payload with `JSON.stringify(payload)` and no indent. The error branch keeps `error`.
6. **Supersede decision 10 in part.** This ADR replaces the headless result prompt part and the interactive envelope part for the worker outside-block exception in ADR 0190 decision 10. The `state.lastResult` part and the interactive null-report `raw` rule stay in force.
7. **Send `raw` for the worker outside-block exception.** A parsed worker report matches the documented exception when one label points outside and the text before holds quoted text or two paragraphs. The detectors expose this match as the `reportOutsideBlockException` result signal. Both `resultPrompt` and `dispatchPayload` send the full response once as `raw` on that signal. The interactive envelope had the same gap before this change.
8. **Carry the reviewer verdict in the headless result.** A reviewer result adds `verdict` to the headless payload. A `json` run reads `result.verdict ?? null`. A `markdown` run reads `parseVerdict(result.response)`. Both envelopes share one helper for that rule.

## Consequences

- A parsed headless result prompt carries no `response` key.
- A null report prompt holds the full response once as `raw`.
- A worker exception sends the full response once as `raw` in both envelopes.
- A reviewer result carries its verdict in both report formats.
- The resumed orchestrator session accumulates less repeated response text.
- The transcript and state keep the full response for audit and replay.
- Prompt payloads are compact JSON strings.

## Alternatives

1. **Bound `raw` for a null report.** Not taken. ADR 0190 decision 8 makes `raw` the only content of a null report. A bounded tail can drop the head of the response.
2. **Omit the response for a null report.** Not taken. The parent then loses the child narrative that ADR 0190 alternative 2 values.
3. **Keep `response` beside the report.** Not taken. The duplicate text adds up in the resumed orchestrator session.
4. **Keep the 2-space indent.** Not taken. The indent adds prompt cost without new content.

## Authors

Andro Marces

## Links

- [Issue #2332: Send one copy of each child report in the headless result prompt](https://github.com/andromarces/agent-loops/issues/2332)
- [PR #2348: Send one copy of each child report in the headless result prompt](https://github.com/andromarces/agent-loops/pull/2348)
- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)
- [ADR 0190](0190-replace-the-markdown-closing-block-with-a-json-report-record.md) decision 10, headless result prompt part and interactive exception part
- Code: `src/prompts/orchestrator.mjs`, `src/runtime.mjs`
- Code: `src/child-turn.mjs`, `src/role/dispatch.mjs`
- Code: `src/lib/report.mjs`, `src/lib/report-record.mjs`
- Tests: `tests/prompts/orchestrator.test.mjs`, `tests/role/dispatch.test.mjs`
- Tests: `tests/child-turn.report-repair.test.mjs`, `tests/role/dispatch.reports.test.mjs`
- Tests: `tests/runtime.test.mjs`, `tests/runtime.declare-pr.test.mjs`, `tests/runtime.session-replace.test.mjs`
