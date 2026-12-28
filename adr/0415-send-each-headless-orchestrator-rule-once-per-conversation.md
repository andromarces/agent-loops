# 0415. Send each headless orchestrator rule once per conversation

## Status

accepted

## Supersedes

This ADR partially supersedes six ADRs. Every part that this list does not name stays in force.

- [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md): decision 9's placement of the child-exit rule in the prompt.
- [ADR 0192: Allow repeated check waits in one headless turn](0192-allow-repeated-check-waits-in-one-headless-turn.md): the prompt placement of the rules of decisions 2 to 6. It also replaces the no-envelope-field sentence of decision 7. The moved-head stop of decision 4 and the later-turn choices of decision 5 stay in the first prompt.
- [ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md): decision 5, only for the headless orchestrator prompt.
- [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md). It replaces decision 1's full rule on each result that carries a field. It also replaces decision 3's report follow-up rules in the first prompt.
- [ADR 0325: Give a replaced headless conversation the latest worker report](0325-give-a-replaced-headless-conversation-the-latest-worker-report.md). It replaces the no-checkpoint limit on a rerun in decisions 2, 4, and 7, only for a short continuation prompt.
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

1. **Record what one conversation holds.** The record in [orchestrator-delivery.mjs](../src/lib/orchestrator-delivery.mjs) holds the session id and a claim. It also holds digests of the instructions, the task, and the exact text of each full field rule. It lives in `roles.orchestrator.delivered` between runs.
2. **Use a record once.** The claim is also a file under the session records root, in `delivery/`, keyed by the conversation. Each run reads and removes that file before its first send. A record counts only when its claim matches. The run writes a new claim and record when the loop ends. When the claim cannot be read or removed, the run sends the full text.
3. **Send a field rule once.** A later result with a held field names the field in one line that points to the earlier rule. A rule with changed text goes out in full.
4. **Count only a proven delivery.** A call proves its text when it completes in the same conversation, with a completed compaction check that found none. A failed, timed-out, or canceled call clears the record. A replacement, a context-limit restart, and a compaction clear it too.
5. **Give a compaction check three states.** The states are compacted, checked with no compaction, and unknown. Only the second one proves a delivery. A Codex rollout read that fails, adds no record of the turn, or holds a cut line is unknown. So is an OpenCode export that lacks a turn message, and Claude Code output without its init and result events.
6. **Require a compaction signal.** Only a CLI that declares `reportsCompaction` can hold a rule. Claude Code, Codex, and OpenCode declare it. A Copilot, Antigravity, or Muse orchestrator receives each rule and first prompt in full. The compaction handling of the child roles does not change.
7. **Count agent-loop turns only.** The check covers every `agent-loop` turn of the conversation since the rule was sent. A use of the session outside `agent-loop` is not counted, because the runtime cannot see it.
8. **Send a short continuation prompt.** A continued run sends it when the record names the same session and the same instructions. The instructions digest leaves out the task, the step budget, and the continued-run facts. The short prompt states those itself, and names each child role that starts a new session. Any other case sends the full first prompt. A short prompt that the resume replaces is rerun with the full first prompt, with or without a checkpoint.
9. **Keep a report follow-up pending.** A null report, an outside-block label, and a copied task label each start a follow-up. The role record holds it until the runtime handles the follow-up result, also through continuations. A result prompt, refreshed prompt, or first prompt that lacks its rule gets it. A refreshed repair, refusal, or plan-mode retry prompt also restates the pending result. That copy leaves out a report that the checkpoint of the send holds.
10. **Move the check-wait outcome rules into the wait envelope.** The prompt passes `--outcome-rules <gate|compare>:<waits>:<all|none>` to `role wait-checks`. The envelope then holds `outcomeRules` for its own outcome. The command marks an error that a required-check source caused, so only that error gets the refusal rules.
11. **Keep shared wait rules in the first prompt.** It holds the wait points, the commands, the head that a result describes, the moved-head stop, and the pending-check choices. Nearly every outcome needs them.
12. **Shorten the inherited temporary directory rule.** It keeps the `notes` item, the own leftover, the expected OpenCode folder, and the ban on a delete. The runtime does not filter the entries.
13. **Remove two texts.** The prompt no longer states the ruleset paging or the workflow parser behavior. The reference docs keep both.
14. **Keep the interactive envelopes complete.** A `role` parent gives no proof of what it holds, so its rules do not change.

A rule that an earlier ADR places in the first prompt, and that this ADR does not name, stays there.
A short continuation prompt relies on the copy that the conversation holds.

## Consequences

- A repeated field costs one short line instead of its rule.
- A continued run of a held conversation sends about 1 KB in place of the first prompt.
- A second continuation from one record sends the full first prompt, and so does a cleared temporary directory.
- A use of the session outside `agent-loop` can remove a rule that a short line or prompt points to.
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
6. **Rewrite the source transcript to spend its record.** Rejected. A copy of the transcript keeps the record, and the source file stays unchanged.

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
- [Tests: continuation](../tests/cli.continue-from.test.mjs)
- [Tests: compaction](../tests/compaction.test.mjs)
- [Tests: wait outcomes](../tests/role/index.wait-checks.test.mjs)
- [ADR Index](README.md)
