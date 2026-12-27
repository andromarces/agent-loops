# 0197. Gate a not-verified live check on the task's tracking issue

## Status

partially-superseded

Partially superseded by [ADR 0389: Add the tool-output rule and gate worker and reviewer prompt rules](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 1's rule that every reviewer turn carries the tracking gate, and alternative 4. The gate renders only when the init task names an issue. The rest of decision 1 and decisions 2 to 6 stay in force.

## Date

2026-12-04

## Context

Issue #2103 added an orchestrator rule, through PR #2107, that dispatches one worker turn for a
task-required tracking edit before the final reviewer turn. Issue #2159 reports that the rule did
not stop two live headless loops: both ended `succeeded` with an unrun live check under
`deferred`, `notDone: none`, and no worker turn for the tracking edit. The operator added one
tracking item by hand after the batch, and a worker in another loop judged that no item was needed.

The orchestrator rule stays in `src/prompts/orchestrator.mjs`. A reviewer turn also reads the
task and the worker report, so the reviewer can reject when the tracking edit is missing. Every
reviewer CLI takes the same prompt text, in the interactive and the headless run, so the gate
belongs in `reviewerPrompt` in `src/prompts/reviewer.mjs`.

No ADR records the #2092 or #2103 change. A search of `adr/` by those issue numbers, PR #2107,
and the topic finds no ADR to cite or supersede.

## Decision

1. **Add a tracking gate to the fixed review scope.** Every reviewer turn carries one bullet after
   the rule that sends a check the turn cannot run to Checks and Deferred. The bullet states the
   gate, so a task prompt cannot hide it.
2. **The gate condition.** When the init task names where a check that needs a live run or another
   OS must be tracked, and the reviewer reports such a check of this change as not verified, the
   reviewer reads that tracking issue with a read-only `gh issue view`.
3. **A missing item rejects.** When no item in the tracking issue names that check for this change,
   the reviewer lists the missing tracking edit under Blockers, so the verdict is reject.
4. **A worker judgment does not override the gate.** A worker's judgment that no item is needed
   never overrides the missing tracking item.
5. **A failed read does not block.** When the read fails, the reviewer names the unverified tracking
   edit under Checks and Deferred, and lists no blocker for it.
6. **Existing rules stay in force.** The gate adds no remote write. `gh issue view` is a read-only
   query, so the read-only Git and GitHub rules still allow it. The rule that keeps the live check
   itself in Checks as unverified and in Deferred stays unchanged. The gate blocks only the missing
   tracking edit.

## Consequences

- A reviewer rejects a change whose task names a tracking location and whose live or other-OS check
  has no item there, even when the worker judged that no item was needed.
- The reviewer turn reads the tracking issue, so a missing edit is found before the final reviewer
  turn that the orchestrator asks for.
- A failed tracking read leaves the check unverified under Checks and Deferred, with no blocker for
  it, so a network failure does not reject a change.
- The gate text is inert for a task that names no tracking location.
- Live model behavior is unverified until the #710 item "Task-required tracking edit on a live
  headless batch" passes on a batch run.

## Alternatives

1. **Change only the orchestrator rule.** Not taken. The rule of PR #2107 failed twice in live runs,
   and the reviewer reads the same task and worker report.
2. **Reject for the unrun live check itself.** Not taken. The existing rule sends a check the turn
   cannot run to Checks and Deferred. The gate rejects only the missing tracking edit.
3. **Accept a worker judgment that no item is needed.** Not taken. The loop for issue 516 recorded
   that judgment and ended without the tracking edit.
4. **Render the gate only when the task names a tracking location.** Not taken. The prompt takes no
   tracking-location option, and the conditional wording is inert without one.

## Authors

Andro Marces

## Links

- [Issue #2159: Headless orchestrator still skips the task-required live-check tracking edit after #2103](https://github.com/andromarces/agent-loops/issues/2159)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [Issue #2103](https://github.com/andromarces/agent-loops/issues/2103)
- [Pull request #2107](https://github.com/andromarces/agent-loops/pull/2107)
- [Pull request #2160: Add a reviewer gate for a missing task-required tracking edit](https://github.com/andromarces/agent-loops/pull/2160)
- Code: `src/prompts/reviewer.mjs`
- Test: `tests/prompts/reviewer.test.mjs`
- [ADR Index](README.md)
