# 0262. Send one copy of each child report in the headless result prompt

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md). The superseded part is the headless result prompt part of decision 10 only. Every other part of decision 10 stays in force.

## Date

2026-12-15

## Context

The headless result prompt sent each successful child report twice. `resultPrompt` in `src/prompts/orchestrator.mjs` sent `response`, the full child text, beside `report`, which the runtime parsed from the same text.

`response` had no size bound. Each result prompt stays in the resumed orchestrator session, so the copies add up over the run. The payload had a 2-space indent.

The interactive envelope in `src/role/dispatch.mjs` sends `report`. It sends `raw` only when `report` is null. ADR 0190 decision 10 kept `response` in the headless result prompt and in `state.lastResult`. ADR 0190 alternative 2 values the narrative that the headless parent reads.

## Decision

1. **Send the parsed report once.** When `report` parses, the headless result prompt carries `report` and no `response` or `raw` key. The `response` text is not in the prompt.
2. **Send a null report response as `raw`.** When `report` is null on an ok result, the prompt carries `raw` with the full response. It carries no `response` key.
3. **Keep `raw` whole, with no bound.** ADR 0190 decision 8 makes `raw` the only content of a null report. A bounded tail can drop the head of the response. The prompt keeps `raw` whole.
4. **Keep the full response in the run records.** The transcript and `state.lastResult` still hold the full response. This change does not modify them.
5. **Serialize the payload without indentation.** `resultPrompt` serializes the payload with `JSON.stringify(payload)` and no indent. The error branch keeps `error`.
6. **Supersede decision 10 in part.** This ADR replaces only the headless result prompt part of ADR 0190 decision 10. The `state.lastResult` part of decision 10 stays in force.

## Consequences

- A parsed headless result prompt holds one copy of each report, not two.
- A null report prompt holds the full response once as `raw`.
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
- [ADR 0190](0190-replace-the-markdown-closing-block-with-a-json-report-record.md) decision 10, headless result prompt part
- Code: `src/prompts/orchestrator.mjs`
- Tests: `tests/prompts/orchestrator.test.mjs`, `tests/role/dispatch.test.mjs`, `tests/runtime.test.mjs`, `tests/runtime.declare-pr.test.mjs`, `tests/runtime.session-replace.test.mjs`
