# 0135. Detect an outside-block report label for every child role

## Status

partially-superseded

This ADR is partially superseded by [ADR 0139: Name no outside-block label without outside text](0139-name-no-outside-block-label-without-outside-text.md). The superseded parts are:

- Decision 2's rule that a worker pointer returns no label in one case. ADR 0139 adds a second case for every role: a response with no text outside the block names no label.
- Decision 6's dispatch rule. ADR 0139 adds that the parent dispatches no restatement turn when the pointer names another label of the same report.

Decisions 1, 3, 4, and 5 stay in force. Decision 2's worker exception and its reviewer rule stay in force.

Partially superseded by [ADR 0267](0267-remove-the-markdown-report-format.md). The replaced parts are decision 1's function name and decision 5's repair-turn sentence. The record check reads the report values for every role. Decisions 2, 3, 4, and 6 stay in force, and decision 5's other rules stay in force.

## Supersedes

This ADR partially supersedes [ADR 0134: Detect a worker report label that points outside the closing block](0134-detect-a-worker-report-label-outside-the-closing-block.md). The replaced parts are:

- Decision 1's worker-only detection. `runChild` now runs the same detection for every parsed report.
- Decision 4's worker-only envelope field and its rule that no other surface carries the field. A reviewer envelope and the headless result carry it too.
- Decision 7's rule that reviewer turns stay unchanged. A reviewer turn now names the label.

Decisions 2, 3, 5, and 6 stay in force. Decision 3 stays in force for a worker turn only. A reviewer turn has no exception, as decision 2 below states.

## Date

2026-11-13

## Context

The worker path names a report label whose value points at response text outside the closing block (ADR 0134, issue #1907). The reviewer path kept its old shape. A reviewer can write `Why: the defects above`, and the parent then reads a report with no defect.

The reviewer prompt in `src/prompts/reviewer.mjs` bars every reference to text outside the block at line 27. The shared closing-block text in `src/prompts/rules.mjs` places quoted or multi-paragraph text before the block. The reviewer rule has no exception, so a reviewer pointer is named even after that text.

## Decision

1. **Detect a parsed report of every role.** `outsideBlockReportLabels` in `src/lib/report.mjs` keeps its pattern list and gains an exception option. `runChild` in `src/child-turn.mjs` calls it for every parsed report and passes the exception only for a worker.
2. **Keep the worker exception only.** The worker prompt documents the exception, and a worker turn keeps it. A reviewer turn has no exception, because its prompt bars every reference to text outside the block. A worker pointer returns no label in one case. Exactly one label points outside the block, and the text before it holds quoted text or at least two paragraphs.
3. **Name the labels on both envelopes.** A parsed report with a match adds `reportOutsideBlockLabels` to a worker or reviewer envelope. The field holds label names only, never response text. A turn with no match carries no field.
4. **Read one stored value.** `runChild` stores the result field once. The dispatch envelope and the headless result prompt read that stored value.
5. **Leave the turn flow unchanged.** The report, the verdict, the repair turn, the step charge, and both accept gates keep their shape. A reviewer accept with the field stays an accept.
6. **State the parent rule.** The docs tell the parent to dispatch one turn of the same role for the named result. The envelope detail is in `docs/orchestrator/closing-block.md`, and `docs/reference/role.md` names the field.

## Consequences

- The parent learns a reviewer label that points outside the block without reading the child response.
- A reviewer accept with the field still ends the finish gate as an accept.
- A reviewer pointer after quoted or multi-paragraph text carries the field, and a worker pointer keeps the exception.
- A pointer that the pattern list misses reaches the parent as an ordinary report. The field is a heuristic, not a proof that every result is inside the block.
- The runtime starts no new turn and charges no extra step for the detection.

## Alternatives

1. **Keep the detection worker-only.** Not taken. A reviewer pointer then reaches the parent with no sign that a result is missing.
2. **Keep the exception for a reviewer turn.** Not taken. The reviewer prompt bars every reference to text outside the block, so the prompt and the detector agree on naming the pointer.
3. **Add a second detector or a second pattern list.** Not taken. One function, one pattern list, and one exception option cover both roles.

## Authors

Andro Marces

## Links

- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)

- [Issue #1910](https://github.com/andromarces/agent-loops/issues/1910)
- [PR #1911](https://github.com/andromarces/agent-loops/pull/1911)
- [ADR 0134: Detect a worker report label that points outside the closing block](0134-detect-a-worker-report-label-outside-the-closing-block.md)
- Implementation:
  - Detection: `outsideBlockReportLabels` in `src/lib/report.mjs`
  - Result field: `runChild` in `src/child-turn.mjs`
  - Envelope field: `dispatchPayload` in `src/role/dispatch.mjs`
  - Headless result: `resultPrompt` in `src/prompts/orchestrator.mjs`
  - Docs: `docs/orchestrator-instructions.md`, `docs/orchestrator/closing-block.md`, and `docs/reference/role.md`
  - Tests: `tests/lib/report.test.mjs`, `tests/child-turn.report-repair.test.mjs`, `tests/role/dispatch.reports.test.mjs`, `tests/runtime.require-accept.test.mjs`, `tests/prompts/orchestrator.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
