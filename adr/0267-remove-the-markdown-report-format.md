# 0267. Remove the markdown report format

## Status

accepted

## Supersedes

This ADR partially supersedes these ADRs. Each old ADR gains a Superseded by link to this ADR for the replaced parts only, and every other rule stays in force:

- [ADR 0094](0094-repair-a-null-child-closing-block.md): decisions 1 to 7 in full. Decision 8 stays in force.
- [ADR 0134](0134-detect-a-worker-report-label-outside-the-closing-block.md): decision 1's function and Markdown-block reading. Decisions 2, 3, 5, and 6 stay in force.
- [ADR 0135](0135-detect-an-outside-block-report-label-for-every-child-role.md): decision 1's function and decision 5's repair-turn sentence. Decisions 2, 3, 4, and 6 stay in force, and decision 5's other rules stay in force.
- [ADR 0136](0136-keep-the-init-task-label-lines-out-of-the-child-report.md): decisions 1, 2, 5, and 6, and the list-fold, repair, verdict-shape, and OpenCode-guard parts of decision 4. Decision 3 stays in force, and decision 4's accept-gate part stays in force.
- [ADR 0137](0137-name-a-report-value-copied-from-the-init-task.md): decision 1's Markdown task reading, decision 4, and the repair and split-guard parts of the fifth consequence. Decisions 2, 3, and 5 to 10 stay in force.
- [ADR 0169](0169-name-the-outcome-of-a-repair-that-does-not-recover-a-block.md): decisions 1, 2, 4, and 5, and the failed, null, and mismatched outcomes of decision 3. Decision 3's not-run outcome stays in force.
- [ADR 0190](0190-replace-the-markdown-closing-block-with-a-json-report-record.md): decision 5’s markdown|json choice, absent-reads-as-markdown continuation reading, markdown-run behavior clause, and default-markdown clause; decision 7’s format-argument clause; the otherwise-Markdown clause of decision 9; and the side-by-side and markdown-repair clauses of its Consequences. Decision 5’s json storage and continuation rules, decision 7’s other rules, and decisions 1 to 4, 6, 8, and 10 to 12 stay in force.
- [ADR 0262](0262-send-one-copy-of-each-child-report-in-the-headless-result-prompt.md): decision 8’s markdown sentence and both-envelopes-share-one-helper sentence, and the both-formats Consequences bullet. The stored-verdict read stays in force.
- [ADR 0199](0199-restate-the-closing-block-on-a-resumed-worker-turn-and-re-ask-on-a-null-report.md): decision 1's label restatement, decision 2's reportLabelOrder source, decision 5's closing-block wording, and decision 8. Decisions 3, 4, 6, and 7 stay in force.
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md): decision 7’s closing-block-template clause. Its lead-sentence and json tagged-record clauses stay in force.
- [ADR 0257](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md): decision 3’s takes-reportFormat clause and markdown closing-block clause. Its json-only rendering and mode-omission rules stay in force.

The folding ADRs 0140, 0167, 0168, 0182, and 0184 are superseded in full by ADR 0190 decision 11, which this ADR implements. Their status sections name ADR 0190.

## Date

2026-12-15

## Context

ADR 0190 replaced the Markdown closing block with a tagged JSON report record and made json the default in a first step. Its decision 11 kept a second step: a later change removes the Markdown parser, the Markdown prompt rules, and the markdown value. The soak condition in issue #2149 passed: no issue created on or after 2026-12-07 reports a json report-parse regression.

Ten defaults to markdown remained in the prompt builders, runChild, runLoop, dispatchPayload, applyResult, and the adapter report helpers. The audit reviewer call passed no report format, so audit reviewers got the Markdown block. A state or transcript with no stored format read as markdown under ADR 0190 decision 5.

## Decision

1. **Only json remains.** The --report-format flag accepts only json. A markdown value is refused, and the refusal names the value. The help and the docs name only json.
2. **Refuse a stored markdown format.** A state or transcript that stores markdown, and a state or transcript with no stored format, are refused by --continue-from and --resume-interrupted with a message that names markdown. No stored format reads as markdown only for that refusal. An invalid stored value is refused as before.
3. **Read stored fields for a markdown batch transcript.** The batch report of a markdown transcript reads the stored report and verdict fields only. A missing verdict reads as unknown, and no response is parsed again.
4. **Compare a copied task value against a tagged record only.** copiedTaskReportLabels compares against a tagged record in the init task only. A Markdown task value is no longer compared.
5. **Render only the tagged record on every prompt path.** The first-turn and resumed worker prompts and the first-turn and resumed reviewer prompts render the tagged json record rule and no Markdown report block. The audit reviewer prompt renders no report block at all, as ADR 0261 decision 9 requires: it asks for the findings document only, and its parser is unchanged. There is no repair prompt: a null record takes no repair turn, carries reportRepairOutcome not-run and raw, and the parent re-asks the same role. The audit findings parser is unchanged.
6. **Keep only the json parent rules in the closing-block page.** docs/orchestrator/closing-block.md holds only the rules the parent acts on for a json report. Its core-list read condition names a null report, reportMissingLabels, or a repair outcome, not a report that holds a list.
7. **Default to json everywhere.** No function defaults to markdown. Gate replay on --continue-from validates the tagged record again from the stored response and trusts no stored report or verdict field.

8. **Finish and abort a legacy run from its stored fields.** On an active run whose state records `markdown` or no format, `role finish` and `role abort` keep working. Every `role dispatch` (an ordinary dispatch and `--resume-interrupted`) and headless `--continue-from` refuse the legacy format with a message that names it. For a legacy state, a finish gate reads the stored `verdict` and `report` fields only, parses no response again, and reads a missing verdict as `unknown`, which is not accepted. Every other invalid stored format value is refused on finish, abort, and dispatch alike.

9. **Select the audit message at message boundaries, per audit phase.** For an audit turn on every adapter that can return several assistant messages (Codex, Copilot, OpenCode), the audit reads each assistant message separately and uses, for that phase, the last message whose text the phase parser accepts; when no message parses for that phase, it uses the final message, as before. The reviewer phase parser is the findings parser, each consolidation match phase parser reads a match document, and the merge phase parser accepts only a valid merge document whose findings hold `sources`. No Markdown report parsing takes part. Claude Code and Antigravity keep their single-result path. Loop worker and reviewer turns keep tagged-record selection unchanged on every adapter. The selection runs once in the audit path over the separate messages the adapters hand it, with no per-adapter audit option. Leading and trailing whitespace of the selected text does not matter.

## Consequences

- A markdown state, transcript, or flag value fails closed with the format named, instead of resuming under a removed parser.
- Old batch transcripts still report their stored fields in a batch report, with a missing verdict as unknown.
- The copied-task check no longer covers a Markdown init task.
- Audit reviewers return only the findings document, with neither a tagged record nor a Markdown block. A late acknowledgment after the findings document no longer hides it on any multi-message adapter, and a findings body that holds a report-label line stays a finding.
- A null record costs one more turn of the same role, with reportRepairOutcome not-run and no repair outcomes failed, null, or mismatched.

## Alternatives

1. **Keep markdown as an explicit opt-in.** Not taken. ADR 0190 decision 11 removes the markdown value after the json default soaks.
2. **Parse a markdown transcript again for the batch report.** Not taken. The stored fields are the record of that run, and a second parse could disagree with the stored verdict.
3. **Keep the repair turn for a null record.** Not taken. ADR 0190 decision 8 removed it for json runs, because an unreadable record gives a restatement nothing to check against.

## Authors

Andro Marces

## Links

- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)

- [Issue #2149](https://github.com/andromarces/agent-loops/issues/2149)
- [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md) decision 11
- Code: src/lib/report-record.mjs, src/lib/args.mjs, src/lib/continuation.mjs, src/lib/gate.mjs, src/prompts/worker.mjs, src/prompts/reviewer.mjs, src/child-turn.mjs, src/role/dispatch.mjs, src/batch/report.mjs, src/batch/audit.mjs, src/batch/audit-prompts.mjs, src/agents/opencode-text.mjs
