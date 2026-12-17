# 0293. Name the unknown key of a refused report record

## Status

accepted

## Date

2026-12-18

## Context

A report record with an unknown key is refused as a whole, but the envelope does not say why (issue #2428). `report` is null, `reportRepairOutcome` is `"not-run"`, and no field or log line names the key. `reportMissingLabels` covers only a missing required key. The parent sees a record that looks complete in `raw`, so it can name the wrong cause in the follow-up turn.

An interactive worker turn ended with `status: "ok"`, `report: null`, and no `reportMissingLabels`. Its record held the six allowed keys plus a seventh key, `questions`, an array with one string. `parseReportRecord` refused it in the unknown-key check. The parent had asked for "each open question with your recommended answer", and the worker rules named open questions as a result but did not say which key holds them. The parent took the array values for the cause and asked for strings only. The follow-up cost one step.

## Decision

1. **Add one key-name diagnostic field.** `parseReportRecord` returns `unknownKeys` on every return path, as `[]` when there is none, computed from the same `allowed` set that refuses the record, so the two cannot disagree. `runChild` carries `reportUnknownKeys` on the result when it is non-empty and logs one `logWarn` line for each unknown key beside the missing-label line. `dispatchPayload` passes the field into the interactive envelope beside `reportMissingLabels`, and the headless `resultPrompt` passes it through `turnResultFields`. `parseTaskReportRecord` keeps its behavior. The field is a diagnostic only and changes no accept, refusal, charge, or repair behavior.

2. **Name every unknown key under any other refusal.** The list names each unknown key even when another refusal also applies to the same parsed object, such as a missing required key or a duplicated key, as `missingLabels` does. `verdict` is an unknown key in a worker record and an allowed key in a reviewer record.

3. **Bound and redact each key name.** Each listed name is at most 64 UTF-16 code units in total, with a visible cut mark when cut, and the cut splits no surrogate pair. `redactTokenUrls(redactEnvSecrets(name))` runs on the name before the cut, so secret-named environment values and `raw.githubusercontent.com` token values leave no part that later exact-value redaction cannot match. The cut mark is `[...]`: its `[` is outside the `TOKEN_PARAM` value class, so a cut directly after `token=` stays unchanged when `redactJsonReplacer` runs on the envelope JSON. The field never includes the value of the key. The number of keys has no cap, because `raw` already carries the response in the same envelope. Each warning line quotes its key with `JSON.stringify`, then replaces every remaining character that matches `/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu` with a visible code-point escape (`\uXXXX` for the BMP and `\u{...}` above it), so a newline, control, format, line-separator, or paragraph-separator character cannot break or forge a line. Each warning line still passes through `logWarn` and keeps its general 300-character bound.

4. **Name `notes` for open questions.** The worker prompt states that an open question goes in `notes`. `jsonReportBlock` stays unchanged because the reviewer prompt also reads it.

5. **Keep a general reason field out.** A duplicated key, a value of another type, text after the closing fence, and invalid JSON keep `report: null` with `raw` and no reason field. Only the unknown key has evidence of a wrong follow-up. The existing follow-up turn already asks for the record and its keys in order. A key name is variable data that the parent cannot guess, and a reason word for the other causes would add prompt and doc text with no evidence of need.

6. **State the parent rules.** The orchestrator instructions, the closing-block page, and the role reference describe the field. The closing-block page states that the parent names each unknown key in the follow-up prompt and asks for its content under an allowed key.

## Consequences

- The envelope and log name each unknown key without response text, so the parent can state the correct cause in the follow-up turn.
- An unknown key name is redacted for secret-named environment values and token URLs before its cut.
- A worker prompt names `notes` for an open question, so a child does not invent a `questions` key.
- The accept gate, the step charge, the null-report behavior, and the absent repair turn keep their behavior.
- A general reason field stays absent for the other refusal causes.

## Alternatives

1. **Add one general reason field for every refusal cause.** Not taken. Only the unknown key has evidence of a wrong follow-up, the existing follow-up already asks for the keys in order, and a reason word for the other causes would add prompt and doc text with no evidence of need.
2. **Include the value of the unknown key.** Not taken. The value is untrusted response text, and `raw` already carries it.
3. **Cap the number of unknown keys.** Not taken. `raw` already carries the full response in the same envelope, and each key name is bounded.

## Authors

Andro Marces

## Links

- [Issue #2428](https://github.com/andromarces/agent-loops/issues/2428)
- [Pull request #2447](https://github.com/andromarces/agent-loops/pull/2447)
- [ADR 0190](0190-replace-the-markdown-closing-block-with-a-json-report-record.md), decision 3
- [ADR 0134](0134-detect-a-worker-report-label-outside-the-closing-block.md)
- [ADR 0137](0137-name-a-report-value-copied-from-the-init-task.md)
- [ADR 0275](0275-redact-download-token-urls-from-child-output.md)
- [ADR 0017](0017-run-the-operator-test-command-before-each-reviewer-turn.md)
- Code: `parseReportRecord` in `src/lib/report-record.mjs`, `runChild` in `src/child-turn.mjs`, `dispatchPayload` in `src/role/dispatch.mjs`, `resultPrompt` in `src/prompts/orchestrator.mjs`, and `workerPrompt` in `src/prompts/worker.mjs`
- Tests: `tests/lib/report-record.test.mjs`, `tests/role/dispatch.reports.test.mjs`, `tests/prompts/orchestrator.test.mjs`, and `tests/prompts/worker.test.mjs`
- [ADR Index](README.md)
