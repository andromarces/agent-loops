# 0190. Replace the Markdown closing block with a validated JSON report record

## Status

proposed

## Supersedes

This ADR changes no earlier status while it is proposed. On acceptance, it partially supersedes these ADRs for runs that use the `json` report format. Each old ADR then gains a `Superseded by` link to this ADR and the status `partially-superseded`.

- [ADR 0094: Repair a null child closing block once in the same session](0094-repair-a-null-child-closing-block.md): decision 3 (the repair asks for the canonical Markdown block) and decision 5 (the per-label content match). Decisions 1, 2, 4, 6, 7, and 8 stay in force for both formats.
- [ADR 0169: Name the outcome of a repair that does not recover a block](0169-name-the-outcome-of-a-repair-that-does-not-recover-a-block.md): decisions 1 and 2 (the per-label match). Decision 3 gains the outcome `unverifiable`.
- [ADR 0136: Keep the init task label lines out of the child report](0136-keep-the-init-task-label-lines-out-of-the-child-report.md): decisions 1 and 2 (the fenced-line rules of the Markdown block).

The Markdown removal change of decision 10 fully supersedes the folding rules of [ADR 0140](0140-fold-every-closing-block-list-level.md), [ADR 0167](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md), [ADR 0168](0168-fold-a-plain-label-list-item.md), [ADR 0182](0182-fold-a-prose-section-with-no-list-under-one-closing-block-label.md), and [ADR 0184](0184-fold-a-continuation-after-one-blank-line.md). That change updates their status.

## Date

2026-12-02

## Context

Every child turn ends with a Markdown closing block. `parseReportBlock` and `parseVerdict` in `src/lib/report.mjs` read it, and the reviewer accept gate, the finish gates, the dispatch envelope, the turn history, and the batch report depend on the result. A block that does not parse yields a null report. The step is already charged, and a null report is never accepted.

The parser is 1,707 lines at `d9a2b06a`. `reportBlock` in `src/prompts/rules.mjs` states its shape rules to the child in prose. About 28 closed bug issues name a closing-block or report-parse failure, and ADRs 0140, 0167, 0168, 0182, and 0184 each add a fold for one more Markdown shape. ADR 0184 needed five review rounds and a 559,240-sequence parser comparison to fold one blank line without hiding a `Verdict: reject` line.

The failures come from the format, not from the gate. Markdown has no single list, emphasis, or continuation form, and each fold must not change a verdict. The headless orchestrator reply is a JSON object, read by `extractJsonObject` in `src/lib/json.mjs` and `validateAction` in `src/contracts/orchestrator-action.mjs`. Those 282 lines have no shape bugs of this class.

The parent stays an agent, and the gate stays in code. The headless result prompt passes the whole child response to the parent. The interactive dispatch envelope passes only `report` when it parses, and `raw` only when it does not.

`JSON.parse` keeps the last value of a duplicated key, so a record with `"verdict": "reject"` and a later `"verdict": "accept"` parses as `accept`. A schema check after parsing cannot see that conflict.

## Decision

1. **End the response with one tagged record.** The child ends its response with a fenced block whose opening line is exactly `` ```agent-loop-report `` at column 0. The block holds one JSON object. Only whitespace follows the closing fence. The response holds no other fence with that info string. Prose, quoted text, and ordinary `json` fences may come before the record.
2. **Validate a closed schema.**
   - Keys: `conclusion`, `why`, `blockers`, `checks`, `notes`, and `deferred`. A reviewer record also holds `verdict`.
   - A value is a non-empty string or a non-empty array of non-empty strings. An array joins with `; ` into the report value, so the report keeps its current string shape.
   - `conclusion`, `why`, and `blockers` are required. `checks`, `notes`, and `deferred` may be absent or `null`, and an absent key reads as `null`.
   - A reviewer `verdict` is `"accept"` or `"reject"` and is required. A worker record with `verdict` is refused.
   - An unknown key, a duplicated key at any level, or a value of another type is refused.
3. **Fail closed.** A missing record, a second tagged fence, text after the record, invalid JSON, or a schema refusal yields a null report. `raw` carries the response, and `reportMissingLabels` names each required label that a valid object lacks. No Markdown parse runs as a fallback.
4. **Refuse a conflicting verdict line.** In a reviewer turn, a line outside the record that the current hidden-Verdict check reads as a `Verdict` line yields a null report. Prose cannot state one verdict while the record states another.
5. **Choose the format per run.** `role dispatch` init and the headless command take `--report-format markdown|json`, and `agent-loop batch start` passes it to each loop. The run state stores the value, and `--continue-from` and `--resume-interrupted` keep it. A `markdown` run keeps the behavior of `main` at `d9a2b06a`. The default is `markdown` until decision 10 flips it.
6. **Read one validated record.** In a `json` run, `runChild` in `src/child-turn.mjs` validates the record once and stores the report and the reviewer verdict on the result. `recordTurn` and `dispatchPayload` in `src/role/dispatch.mjs`, the batch report in `src/batch/report.mjs`, and `acceptanceFailure` read the stored values. None reparses the response.
7. **Repair once, and never repair into an accept.** The repair turn of ADR 0094 runs on a null report in the same session. It asks the child to restate the record only. An unreadable original record gives no content to match, so:
   - A worker repair that validates is stored. The envelope carries `reportRestated: true`, and `raw` keeps the original response.
   - A reviewer repair that validates with `reject` is stored the same way.
   - A reviewer repair that validates with `accept` is not used. The report stays null, and `reportRepairOutcome` is `unverifiable`. The parent dispatches a new reviewer turn.
8. **Keep the value checks.** `outsideBlockReportLabels` (ADRs 0134, 0135, 0139) reads the record values, and the text before the opening fence is the outside text. `copiedTaskReportLabels` (ADR 0137) compares against the record of an init task that holds a tagged fence, and otherwise against the Markdown fold of the task as today.
9. **Keep the envelopes.** The interactive envelope still carries `report`, not the prose, so the record must hold every result the parent needs. The report prompt says so. The headless result prompt still carries the whole response.
10. **Cut over in two steps.**
    - The default becomes `json` after issue #710 records a pass on Claude Code, Codex CLI, GitHub Copilot CLI, OpenCode, and Antigravity CLI. Each pass covers a worker turn and a reviewer `accept` and `reject` turn with `--report-format json`.
    - A later change removes the Markdown parser, the Markdown prompt rules, and the `markdown` value. After that change, a resumed `markdown` run is refused with a message that names the format.

## Consequences

- The report prompt shrinks to the record shape and the schema. The Markdown shape rules leave it at removal.
- A Markdown list, emphasis, blank-line, or table shape no longer decides the report. A JSON escape error still yields a null report, and the repair turn covers it.
- A reviewer accept that needed a repair costs one more reviewer step. The repair can never raise acceptance above what a valid original record stated.
- The envelope gains `reportRestated` and the repair outcome `unverifiable`. `docs/orchestrator/closing-block.md` and `docs/reference/role.md` name both.
- `hasClosingBlockAttempt` counts a tagged opening fence line in a `json` run, so `lastClosingMessage` in `src/agents/shared.mjs` and the OpenCode join in `src/agents/opencode-text.mjs` select the record message. The OpenCode multi-part join stays unverified until the issue #710 check runs.
- Both formats run side by side until removal, so the report code grows before it shrinks.
- Live emission of the record by each adapter is unverified.

## Alternatives

1. **Use native structured output.** Not taken. A schema-constrained reply replaces the prose that the headless parent reads, and support differs across the five CLIs. An adapter may add it later behind the same validator.
2. **Make the whole reply one JSON object.** Not taken. The headless parent loses the narrative, and a worker cannot quote a long finding.
3. **Put only `verdict` and `checks` in JSON.** Not taken. Batch reports and the value checks read the other fields, so Markdown parsing would stay.
4. **Use an untagged `json` fence.** Not taken. Children quote JSON examples, and a "last JSON fence" rule could select a quoted object.
5. **Fall back to the Markdown parser on invalid JSON.** Not taken. Two readers of one response can disagree on the verdict.
6. **Keep the Markdown block and freeze the parser.** Not taken. ADR 0094 froze it, and ADRs 0140 to 0184 reopened it for each new shape.
7. **Match a repaired accept against the original text.** Not taken. An unreadable record gives no reliable original verdict, and a pattern reader would rebuild the Markdown parser.

## Authors

Andro Marces

## Links

- [Issue #2130](https://github.com/andromarces/agent-loops/issues/2130)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- Supersedes (partially, on acceptance): [ADR 0094](0094-repair-a-null-child-closing-block.md), [ADR 0136](0136-keep-the-init-task-label-lines-out-of-the-child-report.md), [ADR 0169](0169-name-the-outcome-of-a-repair-that-does-not-recover-a-block.md)
- Code: `src/lib/report.mjs`, `src/prompts/rules.mjs`, `src/child-turn.mjs`, `src/role/dispatch.mjs`, `src/batch/report.mjs`, `src/agents/shared.mjs`, `src/agents/opencode-text.mjs`, `src/lib/json.mjs`
