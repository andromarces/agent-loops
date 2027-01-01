# 0190. Replace the Markdown closing block with a validated JSON report record

## Status

partially-superseded

Superseded by [ADR 0194: Accept the OpenCode split-record test in place of a live run](0194-accept-the-opencode-split-record-test-in-place-of-a-live-run.md): the sentence "The OpenCode pass also covers a record split across parts." in decision 11 is replaced. The test "opencode joins a json record split across identified parts" in `tests/agents/opencode.stream.test.mjs` meets the split-record check. The five-CLI pass gate of decision 11 stays in force, with its worker, accept, and reject turns. Decisions 1 to 9, 11, and 12, the `state.lastResult` part of decision 10, and the interactive null-report `raw` rule stay in force, except the parts of decisions 1 and 7 that [ADR 0304](0304-accept-one-escaped-report-record-opening-line.md) replaces. The headless result prompt part of decision 10 is superseded by [ADR 0262](0262-send-one-copy-of-each-child-report-in-the-headless-result-prompt.md). The interactive `raw`-only-on-null part of decision 10 is superseded by ADR 0262 for the worker outside-block exception only.

Superseded by [ADR 0262: Send one copy of each child report](0262-send-one-copy-of-each-child-report-in-the-headless-result-prompt.md): the headless result prompt part of decision 10 is replaced. ADR 0262 also replaces the interactive `raw`-only-on-null part of decision 10 for the worker outside-block exception only. The `state.lastResult` part of decision 10 and the interactive `raw` rule on a null report stay in force.

Partially superseded by [ADR 0267](0267-remove-the-markdown-report-format.md). The replaced parts are decision 5’s markdown|json choice, its absent-reads-as-markdown continuation reading (retained only to name the refusal), its markdown-run behavior clause, and its default-markdown clause; decision 7’s format-argument clause (adapters receive no report format); the otherwise-Markdown clause of decision 9; and the side-by-side and markdown-repair clauses of the Consequences. Decision 5’s json format storage and continuation rules, decision 7’s other rules, and decision 1's other rules and decisions 2 to 4, 6, 8, and 10 to 12 stay in force.

Partially superseded by [ADR 0304: Accept one escaped report record opening line](0304-accept-one-escaped-report-record-opening-line.md). The replaced part of decision 1 is its exact opening line: the sentence that the opening line is exactly ` ```agent-loop-report ` at column 0. ADR 0304 projects one backslash directly before the fence at column 0, then runs the present parser unchanged. The other rules of decision 1 stay in force: one JSON object in the block, whitespace only after the closing fence, prose and quoted text before the record, the outside-every-fence rule, and no other unfenced tagged opening line. The replaced part of decision 7 is its selection sentence that the last message with an attempt governs, for one case only: an earlier exact attempt and a later escaped attempt. The earlier exact attempt governs. Decision 7's other rules, including the OpenCode join and its interleaved-message and unidentified-parts guards, stay in force.

Partially superseded by [ADR 0391: Limit the size of each input that enters a prompt or an envelope](0391-limit-inputs-that-enter-a-prompt-or-envelope.md). The replaced part of decision 10 puts the whole report or `raw` text in the result prompt and each envelope. Over 16,384 bytes, the payload is redacted. A redacted payload over 16,384 bytes carries an excerpt and a file path. The state and transcript keep the full text, and every other rule stays in force.

Partially superseded by [ADR 0434: Read a complete report at the end of a child response](0434-read-a-complete-report-at-the-end-of-a-child-response.md). The replaced part of decision 1 is the requirement that a child response closes its record with a closing fence. Every other rule of decision 1 stays in force, with whitespace only after a closing fence that is present. An init task still needs the closing fence.

## Supersedes

This ADR partially supersedes these ADRs for runs that use the `json` report format. Each old ADR gains a `Superseded by` link to this ADR and the status `partially-superseded`.

- [ADR 0094: Repair a null child closing block once in the same session](0094-repair-a-null-child-closing-block.md): decisions 1 to 7, because a `json` run takes no repair turn. Decision 8 stays in force.
- [ADR 0169: Name the outcome of a repair that does not recover a block](0169-name-the-outcome-of-a-repair-that-does-not-recover-a-block.md): decisions 1, 2, and 4, and the `failed`, `null`, and `mismatched` outcomes of decision 3. A `json` null report carries `not-run`.
- [ADR 0136: Keep the init task label lines out of the child report](0136-keep-the-init-task-label-lines-out-of-the-child-report.md): decisions 1 and 2 (the fenced-line rules of the Markdown block).

The Markdown removal change of decision 11 fully supersedes the folding rules of [ADR 0140](0140-fold-every-closing-block-list-level.md), [ADR 0167](0167-fold-a-second-dash-list-and-prose-line-under-one-label.md), [ADR 0168](0168-fold-a-plain-label-list-item.md), [ADR 0182](0182-fold-a-prose-section-with-no-list-under-one-closing-block-label.md), and [ADR 0184](0184-fold-a-continuation-after-one-blank-line.md). That change updates their status.

## Date

2026-12-02

## Context

Every child turn ends with a Markdown closing block. `parseReportBlock` and `parseVerdict` in `src/lib/report.mjs` read it, and the reviewer accept gate, the finish gates, the dispatch envelope, the turn history, and the batch report depend on the result. A block that does not parse yields a null report. The step is already charged, and a null report is never accepted.

The parser is 1,707 lines at `d9a2b06a`. `reportBlock` in `src/prompts/rules.mjs` states its shape rules to the child in prose. About 28 closed bug issues name a closing-block or report-parse failure, and ADRs 0140, 0167, 0168, 0182, and 0184 each add a fold for one more Markdown shape. ADR 0184 needed five review rounds and a 559,240-sequence parser comparison to fold one blank line without hiding a `Verdict: reject` line.

The failures come from the format, not from the gate. Markdown has no single list, emphasis, or continuation form, and each fold must not change a verdict. The headless orchestrator reply is a JSON object, read by `extractJsonObject` in `src/lib/json.mjs` and `validateAction` in `src/contracts/orchestrator-action.mjs`. Those 282 lines have no shape bugs of this class.

The parent stays an agent, and the gate stays in code. The headless result prompt passes the whole child response to the parent. The interactive dispatch envelope passes only `report` when it parses, and `raw` only when it does not.

`JSON.parse` keeps the last value of a duplicated key, so a record with `"verdict": "reject"` and a later `"verdict": "accept"` parses as `accept`. A schema check after parsing cannot see that conflict.

## Decision

1. **End the response with one tagged record.** The child ends its response with a fenced block whose opening line is exactly ` ```agent-loop-report ` at column 0. Superseded by [ADR 0304](0304-accept-one-escaped-report-record-opening-line.md): a projection reads one backslash directly before the fence at column 0 under its rules. The block holds one JSON object. Only whitespace follows the closing fence. Superseded by [ADR 0434](0434-read-a-complete-report-at-the-end-of-a-child-response.md): a child response needs no closing fence. Prose, quoted text, and ordinary `json` fences may come before the record. A tagged opening line counts only outside another fence, as `fencedLines` in `src/lib/report.mjs` reads fences, so a quoted example inside a longer fence is no record. The response holds no other unfenced tagged opening line.
2. **Validate a closed schema.**
   - Keys: `conclusion`, `why`, `blockers`, `checks`, `notes`, and `deferred`. A reviewer record also holds `verdict`.
   - A value is a string or an array of strings. Each string is trimmed, and an empty or whitespace-only string is refused. An array joins with `; ` into the report value, so the report keeps its current string shape.
   - `conclusion` and `why` are required and non-empty. `blockers` is required, and `[]` reads as `none`. `checks`, `notes`, and `deferred` may be absent, `null`, or `[]`, and each of those reads as `null`.
   - A reviewer `verdict` is the string `"accept"` or `"reject"` and is required. A worker record with `verdict` is refused.
   - An unknown key, a duplicated key at any level, or a value of another type is refused.
3. **Fail closed.** A missing record, a second tagged opening line, text after the record, invalid JSON, or a schema refusal yields a null report. `raw` carries the response, and `reportMissingLabels` names each required label that a valid object lacks. No Markdown parse runs as a fallback.
4. **Refuse a competing verdict line.** In a reviewer turn, take each unfenced line outside the record that the current hidden-Verdict check reads as a `Verdict` line. A line that states another verdict than the record, or no readable verdict, yields a null report. A line that states the same verdict is allowed. A line inside a fence, such as a quoted diff or test fixture, is never read.
5. **Choose the format per run.** `role dispatch` init and the headless command take `--report-format markdown|json`, and `agent-loop batch start` passes it to each loop. The run state and the transcript store the value, and `--continue-from` and `--resume-interrupted` keep it. A state or transcript with no value reads as `markdown`. A `markdown` run keeps the behavior of `main` at `d9a2b06a`. The default is `markdown` until decision 11 flips it.
6. **Read one validator.** In a `json` run, `runChild` in `src/child-turn.mjs` validates the record once and stores the report and the reviewer verdict on the result. These readers take the stored values and never parse the response with the Markdown parser:
   - `recordTurn` and `dispatchPayload` in `src/role/dispatch.mjs`.
   - The batch report in `src/batch/report.mjs`.
   - `acceptanceFailure` through `role finish` in `src/role/finish.mjs` and `applyResult` in `src/lib/gate.mjs`.
   - `gateFromTranscript` in `src/lib/gate.mjs` on `--continue-from`. Replay validates the record again from the stored `response` with the same validator and trusts no stored `report` or `verdict` field.
7. **Select the governing message.** The adapters receive the run's report format. In a `json` run, a message holds a report attempt when it holds an unfenced tagged opening line. Superseded in part by [ADR 0304](0304-accept-one-escaped-report-record-opening-line.md): a message also holds an escaped attempt when its projected text holds an unfenced opening line.
   - `lastClosingMessage` in `src/agents/shared.mjs` keeps its rule. The last message with an attempt governs, so a later malformed attempt defeats an earlier valid record. A later message with no attempt, such as an answer to a late event, leaves the record in force. Superseded in part by [ADR 0304](0304-accept-one-escaped-report-record-opening-line.md) for one case: an earlier exact attempt is never replaced by a later escaped attempt. A quoted exact tag inside a fence is no attempt.
   - The OpenCode join in `src/agents/opencode-text.mjs` joins the parts of the governing message and validates the result. The Markdown `guardVerdict`, bold-heading projection, and main-join fallback do not run in a `json` run.
   - The OpenCode message-boundary guards stay. Attempts from interleaved messages throw the interleaved-message error. A governing message whose parts carry no message id, that spans more than one part, and whose joined record validates with `"verdict": "accept"` throws the unidentified-message error, because the parts cannot prove they belong to one message. A split record whose parts share one message id joins normally.
8. **Take no repair turn.** A `json` null report keeps its charged step and takes no repair turn. An unreadable original record gives no content that a restatement could be checked against, so a restatement could change no gate input, turn history entry, or batch report. `reportRepairOutcome` is `not-run`, and `raw` keeps the response. The parent reads `raw` and dispatches another turn of the same role when it needs a report. That turn charges its own step.
9. **Keep the value checks.** `outsideBlockReportLabels` (ADRs 0134, 0135, 0139) reads the record values, and the text before the opening line is the outside text. `copiedTaskReportLabels` (ADR 0137) compares against the record of an init task that holds a tagged opening line, and otherwise against the Markdown fold of the task until removal.
10. **Keep the envelopes.** The interactive envelope carries `report`. It carries `raw` only when `report` is null, as today. The record must hold every result the parent needs, and the report prompt says so. `result.response` keeps the original response, so the headless result prompt and `state.lastResult` still carry it.
11. **Cut over in two steps.**
    - The default becomes `json` after issue #710 records a pass on Claude Code, Codex CLI, GitHub Copilot CLI, OpenCode, and Antigravity CLI. Each pass covers a worker turn, a reviewer `accept` turn, and a reviewer `reject` turn with `--report-format json`. The OpenCode pass also covers a record split across parts. Superseded by [ADR 0194](0194-accept-the-opencode-split-record-test-in-place-of-a-live-run.md): the split-record check is met by the test "opencode joins a json record split across identified parts" in `tests/agents/opencode.stream.test.mjs`.
    - A later change removes the Markdown parser, the Markdown prompt rules, and the `markdown` value. After that change:
      - `--continue-from` and `--resume-interrupted` refuse a `markdown` state or transcript with a message that names the format.
      - The batch report of a `markdown` transcript reads the stored `report` and `verdict` fields only. A missing verdict reads as `unknown`, and no response is parsed again.
      - `copiedTaskReportLabels` compares against a tagged record in the init task only. A Markdown task value is no longer compared.

## Consequences

- The report prompt shrinks to the record shape and the schema. The Markdown shape rules leave it at removal.
- A Markdown list, emphasis, blank-line, or table shape no longer decides the report. A JSON escape error still yields a null report.
- A null report in a `json` run costs one more step of the same role, where a `markdown` run first takes a repair turn inside the charged step. The envelope gains no field.
- An OpenCode `accept` record split across parts with no message id fails the turn, as a Markdown block does today.
- The OpenCode multi-part join in a `json` run stays unverified until the issue #710 check runs. Superseded by [ADR 0194](0194-accept-the-opencode-split-record-test-in-place-of-a-live-run.md): the check is met by the test "opencode joins a json record split across identified parts" in `tests/agents/opencode.stream.test.mjs`.
- After removal, the copied-task check no longer covers a Markdown init task, and old transcripts report only their stored fields.
- Both formats run side by side until removal, so the report code grows before it shrinks.
- Live emission of the record by each adapter is unverified.

## Alternatives

1. **Use native structured output.** Not taken. A schema-constrained reply replaces the prose that the headless parent reads, and support differs across the five CLIs. An adapter may add it later behind the same validator.
2. **Make the whole reply one JSON object.** Not taken. The headless parent loses the narrative, and a worker cannot quote a long finding.
3. **Put only `verdict` and `checks` in JSON.** Not taken. Batch reports and the value checks read the other fields, so Markdown parsing would stay.
4. **Use an untagged `json` fence.** Not taken. Children quote JSON examples, and a "last JSON fence" rule could select a quoted object.
5. **Fall back to the Markdown parser on invalid JSON.** Not taken. Two readers of one response can disagree on the verdict.
6. **Keep the Markdown block and freeze the parser.** Not taken. ADR 0094 froze it, and ADRs 0140 to 0184 reopened it for each new shape.
7. **Match a repaired record against the original text.** Not taken. An unreadable record gives no reliable original content, and a pattern reader would rebuild the Markdown parser.
8. **Store a validated restatement as the report.** Not taken. It could drop an original blocker or add a finding to the batch report with no evidence that the original stated it.
9. **Keep the repair turn and pass the restatement as a diagnostic.** Not taken. The restatement changes no runtime state, and the parent already reads `raw`. The turn would add a child invocation and a reviewer mutation check for no gate effect.

## Authors

Andro Marces

## Links

- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)

- [Issue #2130](https://github.com/andromarces/agent-loops/issues/2130)
- [Pull request #2131](https://github.com/andromarces/agent-loops/pull/2131)
- [Pull request #2132](https://github.com/andromarces/agent-loops/pull/2132)
- [Pull request #2177](https://github.com/andromarces/agent-loops/pull/2177)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- Supersedes (partially, on acceptance): [ADR 0094](0094-repair-a-null-child-closing-block.md), [ADR 0136](0136-keep-the-init-task-label-lines-out-of-the-child-report.md), [ADR 0169](0169-name-the-outcome-of-a-repair-that-does-not-recover-a-block.md)
- Code: `src/lib/report.mjs`, `src/prompts/rules.mjs`, `src/child-turn.mjs`, `src/role/dispatch.mjs`, `src/role/finish.mjs`, `src/lib/gate.mjs`, `src/batch/report.mjs`, `src/agents/shared.mjs`, `src/agents/opencode-text.mjs`, `src/lib/json.mjs`
