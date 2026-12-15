# 0199. Restate the closing block on a resumed worker turn and re-ask on a null report

## Status

partially-superseded

Partially superseded by [ADR 0267](0267-remove-the-markdown-report-format.md). The replaced parts are decision 1's label restatement, decision 2's reportLabelOrder source, decision 5's closing-block wording, and decision 8, and the consequences that restate them. Decisions 3, 4, 6, and 7 stay in force.

## Date

2026-12-04

## Context

Issue #2156 records a resumed Claude worker turn that wrote prose before the closing block and left out `Conclusion:` and `Why:`. The envelope carried `report: null`, `reportMissingLabels: ["Conclusion", "Why"]`, and `reportRepairOutcome: "mismatched"`. The parent lost the report of a turn that did the work, and only `raw` remained.

The repair matcher of [ADR 0094](0094-repair-a-null-child-closing-block.md) and [ADR 0169](0169-name-the-outcome-of-a-repair-that-does-not-recover-a-block.md) lets an absent label gain only `none`. A repair that fills the two labels from the prose is therefore `mismatched`, and a repair that gives them `none` drops the turn's conclusion. [ADR 0190](0190-replace-the-markdown-closing-block-with-a-json-report-record.md) keeps that matcher for a markdown run and takes no repair turn in a json run. The issue leaves two routes: restate the format so a resumed child keeps the labels, and name what the parent does with a null report.

The later worker prompt already carried the closing-block rules, but the turn still dropped the first labels. The parent instructions named the null report as not accepted and gave no follow-up. [ADR 0193](0193-re-read-each-assessed-file-on-a-resumed-reviewer-turn.md) is the same shape for a resumed reviewer turn: a resumed session gets the rule that its earlier conversation no longer supplies.

## Decision

1. **Restate the label order on a resumed worker turn.** A consumer of `workerPrompt` that is not a first turn gets one lead sentence before the block: the turn continues an earlier worker session, and the response must end with the closing block in the stated label order. The sentence names `Conclusion:`, `Why:`, `Blockers:`, `Checks:`, `Notes:`, and `Deferred:` in order.
2. **Read the order from the first-turn template.** `reportLabelOrder` in `src/prompts/rules.mjs` reads the labels from `reportBlock`, and `jsonReportKeys` reads the keys from `jsonReportBlock`. The resumed sentence and the first-turn preamble therefore share one source, and the rule has no second copy.
3. **Restate the record keys in a json run.** A resumed turn in a `json` run names `conclusion`, `why`, `blockers`, `checks`, `notes`, and `deferred` in order, and carries the tagged record block.
4. **Keep a first turn unchanged.** A first turn, and a turn rerun as a first turn after a missing session, carries its preamble and no resumed restatement.
5. **Re-ask on a null report.** On a worker or reviewer envelope with `report: null`, the parent dispatches one turn of the same role that asks only for the closing block of the previous turn, with the labels in order, and no new work. The interactive parent uses `role dispatch`; the headless parent uses `run_worker` and `run_reviewer`.
6. **Never read the end of the turn from `raw`.** The parent never uses `raw` as the report and never reads a verdict from it. The rule keys on the envelope field `report: null`, never on the child CLI.
7. **Credit a reviewer restatement only on the reviewed state it covered.** A reviewer follow-up can run after the work tree or branch head changes, and the runtime attaches the follow-up turn's new `reviewed` snapshot to the restated old verdict. The parent credits the restated verdict only when both the null-report reviewer turn and the follow-up have `reviewed.exact: true` and the same `reviewed.head` and `reviewed.digest`. Otherwise, when an `exact` value is not true, a `head` or `digest` differs, or either `reviewed` state is absent, the parent treats the restated verdict as void and dispatches a full reviewer turn on the current state. The worker branch keeps its earlier text. This rule is a parent instruction, and `src/child-turn.mjs` is unchanged.
8. **Keep the repair matcher unchanged.** `repairedReportMatches` still lets an absent label gain only `none`. A repair is not widened to fill a label from the prose, and the report parser keeps its accepted shapes.

## Consequences

- A resumed worker turn sees the label order in one sentence beside the long block, so a child that ignores the block still gets a short statement of the required labels.
- A null report now costs one more turn of the same role that asks for the block alone, in place of a parent that treats only `raw` as the result. The turn charges its own step, as ADR 0190 decision 8 already states for a json run.
- A first turn keeps its earlier text, and a rerun as a first turn gets no second copy of the rule.
- A reviewer restatement cannot turn a review of an earlier head into an accept for a changed head or content. A changed, inexact, or absent `reviewed` state costs a full reviewer turn on the current state, and the finish gate still reads the state a review covered. An inexact snapshot can keep the same `head` and `digest` while the content changes, for example an edit inside an already-dirty submodule, so both turns must report `reviewed.exact: true`.
- The repair matcher can still reject a restatement that moves or invents content, and an absent label still cannot gain a real value from a repair.
- The label order is a heuristic aid for the model. A resumed child can still omit a label, and the parent then takes the block-only turn.

## Alternatives

1. **Let the repair fill `Conclusion` and `Why` from the leading prose.** Not taken. The repair matcher has no reliable boundary between the prose and a label, and the accepted change keeps the matcher unchanged.
2. **Write the restated labels into the worker prompt as a second literal.** Not taken. The order comes from the first-turn template so a later wording change reaches both prompts.
3. **Use `raw` as the report when it holds a complete response.** Not taken. The parent cannot tell a complete block from a near miss, and the value would bypass the parser and the accept gate.
4. **Key the follow-up on the child CLI.** Not taken. The envelope field states the parse result for every CLI, and a CLI-specific rule would miss another adapter.
5. **Credit the restated verdict on the follow-up `reviewed` state alone.** Not taken. That snapshot covers the follow-up turn, not the review the verdict describes, so a maintainer push between the turns would accept a head no reviewer read. An inexact snapshot can keep the same `head` and `digest` while the content changes, so the follow-up state alone cannot establish that the review saw it.

## Authors

Andro Marces

## Links

- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)

- [Issue #2156](https://github.com/andromarces/agent-loops/issues/2156)
- [Pull request #2162](https://github.com/andromarces/agent-loops/pull/2162)
- [ADR 0094: Repair a null child closing block once in the same session](0094-repair-a-null-child-closing-block.md)
- [ADR 0169: Name the outcome of a repair that does not recover a block](0169-name-the-outcome-of-a-repair-that-does-not-recover-a-block.md)
- [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md)
- [ADR 0193: Re-read each assessed file on a resumed reviewer turn](0193-re-read-each-assessed-file-on-a-resumed-reviewer-turn.md)
- Code:
  - Report label order: `reportLabelOrder` and `jsonReportKeys` in `src/prompts/rules.mjs`
  - Resumed worker prompt: `workerPrompt` in `src/prompts/worker.mjs`
  - Headless parent rule and result payload: `initialPrompt` and `resultPrompt` in `src/prompts/orchestrator.mjs`
  - Interactive parent rule: `docs/orchestrator-instructions.md` and `docs/orchestrator/closing-block.md`
- Tests: `tests/prompts/worker.test.mjs`, `tests/prompts/orchestrator.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
