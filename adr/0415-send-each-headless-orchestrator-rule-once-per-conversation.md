# 0415. Send each headless orchestrator rule once per conversation

## Status

accepted

## Supersedes

This ADR partially supersedes six ADRs. Every part that this list does not name stays in force.

- [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md): decision 9's placement of the child-exit rule in the prompt.
- [ADR 0192: Allow repeated check waits in one headless turn](0192-allow-repeated-check-waits-in-one-headless-turn.md): the placement in the prompt of the rules of decisions 2 to 6.
- [ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md): decision 5, only for the headless orchestrator prompt.
- [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md): decision 1's full rule on each result that carries a field, and decision 3's report follow-up rules in the first prompt.
- [ADR 0325: Give a replaced headless conversation the latest worker report](0325-give-a-replaced-headless-conversation-the-latest-worker-report.md): the no-checkpoint limit on a rerun in decisions 2, 4, and 7, only for a short continuation prompt.
- [ADR 0326: Bound the all-checks wait of a one-wait turn](0326-bound-the-all-checks-wait-of-a-one-wait-turn.md): decision 3's sentence that a rule of a dropped line stays in the gate rule.

## Date

2026-12-28

## Context

The headless orchestrator keeps one conversation, so each rule that it received stays in that conversation.
The runtime still sent the full rule of a field with every result that carried the field.
In 25 saved batch loops, 227 of 266 child results carried `inheritedTmpdirEntries`, with a rule of about 3 KB.
A continued run also sent the full first prompt again.
The first prompt held rules for cases that had not occurred.
Issue #2720 records the change.

## Decision

1. **Record what one conversation holds.** The record in [orchestrator-delivery.mjs](../src/lib/orchestrator-delivery.mjs) holds the session id. It also holds digests of the instructions, the task, and the exact text of each full field rule. It lives in `roles.orchestrator.delivered` between runs. The runtime removes it at the start of a run and writes it when the loop ends.
2. **Send a field rule once.** A later result with a held field names the field in one line that points to the earlier rule. A rule with changed text goes out in full.
3. **Count only a proven delivery.** A call proves its text when it completes in the same conversation, with a completed compaction check that found none. A failed, timed-out, or canceled call clears the record. A replacement, a context-limit restart, and a compaction clear it too.
4. **Require a compaction signal.** Only a CLI that declares `reportsCompaction` can hold a rule. Claude Code, Codex, and OpenCode declare it. A Copilot, Antigravity, or Muse orchestrator receives each rule and first prompt in full. A failed Codex rollout read, or an OpenCode turn with no signal, leaves the turn unproven. The compaction handling of the child roles does not change.
5. **Send a short continuation prompt.** A continued run sends it when the record names the same session and the same instructions. The instructions digest leaves out the task, the step budget, and the continued-run facts. The short prompt states those itself. Any other case sends the full first prompt. A short prompt that the resume replaces is rerun with the full first prompt, with or without a checkpoint.
6. **Move the report follow-up rule.** The rule goes out with a result that has `report: null` and with the result of the follow-up turn. A continued run reads a pending follow-up from the latest result of each role in the transcript.
7. **Move the check-wait outcome rules into the wait envelope.** The prompt passes `--outcome-rules <gate|compare>:<waits>:<all|none>` to `role wait-checks`. The envelope then holds `outcomeRules` for its own outcome. The command marks an error that a required-check source caused, so only that error gets the refusal rules. The first prompt keeps the wait points and the commands.
8. **Shorten the inherited temporary directory rule.** The `inheritedTmpdirEntries` rule keeps the `notes` item, the own leftover, the expected OpenCode folder, and the ban on a delete. The runtime does not filter the entries.
9. **Remove two texts.** The prompt no longer states the ruleset paging or the workflow parser behavior. The reference docs keep both.
10. **Keep the interactive envelopes complete.** A `role` parent gives no proof of what it holds, so its rules do not change.

A rule that an earlier ADR places in the first prompt, and that this ADR does not name, stays there.
A short continuation prompt relies on the copy that the conversation holds.

## Consequences

- A repeated field costs one short line instead of its rule.
- A continued run of a held conversation sends about 1 KB in place of the first prompt.
- The first prompt is smaller, most for a run with a pull request and required checks.
- Each wait result with `outcomeRules` adds about 0.4 KB to 2 KB. The command writes no run state, so repeated waits repeat their rules.
- A Copilot, Antigravity, or Muse orchestrator saves only the shorter texts.
- A transcript with no delivery record continues with the full first prompt.

## Alternatives

1. **Key a held rule by its field name.** Rejected. A rule with changed text would never reach the conversation.
2. **Trust a CLI with no compaction signal.** Rejected. A silent compaction would leave a pointer to a lost rule.
3. **Put every outcome rule on the orchestrator result prompt.** Rejected. The orchestrator runs the wait inside its own turn.
4. **Store delivered outcome rules in a wait state file.** Rejected. The wait command reads status only and writes no run state.
5. **Filter the repeated entries of `inheritedTmpdirEntries`.** Rejected by the issue.

## Authors

Andro Marces

## Links

- [Issue #2720: Send each headless orchestrator rule once per conversation](https://github.com/andromarces/agent-loops/issues/2720)
- [Pull request #2778: Send each headless orchestrator rule once per conversation](https://github.com/andromarces/agent-loops/pull/2778)
- [ADR 0383: Refresh the rules and init task after a CLI compacts a role conversation](0383-refresh-the-rules-and-init-task-after-a-cli-compaction.md)
- [Implementation: delivery record](../src/lib/orchestrator-delivery.mjs)
- [Implementation: runtime](../src/runtime.mjs)
- [Implementation: prompts](../src/prompts/orchestrator.mjs)
- [Implementation: wait outcome rules](../src/prompts/wait-outcomes.mjs)
- [Tests: delivery](../tests/runtime.session-replace.test.mjs)
- [Tests: compaction](../tests/compaction.test.mjs)
- [Tests: wait outcomes](../tests/role/index.wait-checks.test.mjs)
- [ADR Index](README.md)
