# 0415. Send each headless orchestrator rule once per conversation

## Status

accepted

## Supersedes

This ADR partially supersedes six ADRs. Every part that this list does not name stays in force.

- [ADR 0013: Bound the headless required-check wait with the runtime wait](0013-bound-the-headless-required-check-wait.md): decision 9's placement of the child-exit rule in the prompt.
- [ADR 0192: Allow repeated check waits in one headless turn](0192-allow-repeated-check-waits-in-one-headless-turn.md): the prompt placement of the rules of decisions 2 to 6. It also replaces the no-envelope-field sentence of decision 7. The moved-head stop of decision 4 and the later-turn choices of decision 5 stay in the first prompt.
- [ADR 0225: Report a worker-turn entry of the inherited temporary directory](0225-report-a-worker-turn-entry-of-the-inherited-temporary-directory.md): decision 5, only for the headless orchestrator prompt.
- [ADR 0257: Move rare-field, format, and worker-command rules out of the first prompt](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md). It replaces decision 1's full rule on each result that carries a field. It also replaces decision 3's report follow-up rules in the first prompt, except in the unknown state of decision 9.
- [ADR 0325: Give a replaced headless conversation the latest worker report](0325-give-a-replaced-headless-conversation-the-latest-worker-report.md). It replaces the no-checkpoint limit on a rerun in decisions 2, 4, and 7, only for a short continuation prompt.
- [ADR 0326: Bound the all-checks wait of a one-wait turn](0326-bound-the-all-checks-wait-of-a-one-wait-turn.md): decision 3's sentence that a rule of a dropped line stays in the gate rule.

## Date

2026-12-28

## Context

The headless orchestrator keeps one conversation, so each rule that it received stays in that conversation.
The runtime still sent the full rule of a field with every result that carried the field.
In 25 saved batch loops, 227 of 266 child results carried `inheritedTmpdirEntries`. For one name, its rule added 3,086 bytes to a headless result prompt.
A continued run also sent the full first prompt again.
The first prompt held rules for cases that had not occurred.

## Decision

1. **Record what one conversation holds.** The record in [orchestrator-delivery.mjs](../src/lib/orchestrator-delivery.mjs) holds the session id and a claim. It also holds digests of the instructions, the task, and the exact text of each full field rule. It lives in `roles.orchestrator.delivered` between runs.
2. **Use a record once.** The claim is also a file under the session records root, in `delivery/`, keyed by the conversation. Each run reads that file, and removes or empties it, before its first send, when it can. A record counts only when its claim matches. The run writes a new claim and record when the loop ends. A claim that cannot be read sends the full text.
   - A claim that cannot be removed is emptied, and the run publishes no record for that conversation. When it cannot be emptied either, the run logs one warning.
   - A claim follows the placement rule of session records. A records root inside the work tree, or a work tree root that cannot be read, gets no claim, and the run touches none there. A run with no transcript writes no claim.
   - Nothing prunes session records, so one small claim file for each conversation stays.
3. **Send a field rule once.** A later result with a held field names the field in one line that points to the earlier rule. A rule with changed text goes out in full.
4. **Count only a proven delivery.** A call proves its text when it completes in the same conversation, with a completed compaction check that found none. A failed, timed-out, or canceled call clears the record. A replacement, a context-limit restart, and a compaction clear it too.
5. **Give a compaction check three states.** The states are compacted, checked with no compaction, and unknown. Only the second one proves a delivery. A Codex rollout read that fails, holds no completion record of the turn, or holds a cut line is unknown. So is an OpenCode export that lacks a turn message, and Claude Code output without its init and result events.
6. **Require a compaction signal.** Only a CLI that declares `reportsCompaction` can hold a rule. Claude Code, Codex, and OpenCode declare it. A Copilot, Antigravity, or Muse orchestrator receives each rule and first prompt in full. The compaction handling of the child roles does not change.
7. **Bound the delivery check.** Sequential runs of one orchestrator conversation count when each run uses this version or a later one. Each run also uses one session records root, and a claim folder that stays writable. Every other sequence is a documented limit, because the runtime cannot spend a claim that it cannot write or that an older version ignores. The limits include these:
   - Overlapping runs of one conversation.
   - A records root that changes between runs.
   - A claim that can be neither removed nor emptied.
   - A run of a version without claims in between.
   - Session use outside `agent-loop`.
8. **Send a short continuation prompt.** A continued run sends it when the record names the same session and instructions, and decision 9 has a known state. The instructions digest leaves out the task, the step budget, and the continued-run facts. The short prompt states those itself, and names each child role that starts a new session. Any other case sends the full first prompt. A short prompt that the resume replaces is rerun with the full first prompt, with or without a checkpoint.
9. **Keep the null report record until an action drops it.** Main kept only that follow-up rule in the first prompt. The label rules already traveled with their results.
   - The role record holds it from a result with `report: null`. An accepted action drops it when it dispatches the other role or ends the run.
   - An accepted dispatch of the same role keeps it until that role returns a result. The next accepted action then drops it. A refused action drops nothing.
   - A new `report: null` replaces it. A continuation drops it for another task, or for a new child session before the next result.
   - The runtime cannot know what a dispatched turn asked for, and it reads no dispatch prompt. So the note states facts and conditions only.
   - A prompt takes the note with the role, the rule that its text lacks, and for a reviewer the reviewed state.
   - A result prompt takes no note for the null report that it states, or for a proven rule. A next result from another child session is the exception.
   - A transcript states a record, an explicit empty value, or no key. A fresh run starts with the empty value.
   - No key for a child role means unknown, as in every transcript of main. No record comes from events, because they do not prove which action the runtime accepted.
   - A continuation in the unknown state trusts no delivery record and sends the full first prompt. Its instructions hold the general null-report rules, as main placed them.
   - Each refresh of those instructions carries the rules again. The rules name no earlier null report and give no reviewed state. A review-only run gets the reviewer rule alone.
   - The unknown state ends at the first accepted action. Until then, the run writes no key.
10. **Move the check-wait outcome rules into the wait envelope.** The prompt passes `--outcome-rules <gate|compare>:<waits>:<all|none>` to `role wait-checks`. The envelope then holds `outcomeRules` for its own outcome. The command marks an error that a required-check source caused, so only that error gets the refusal rules.
11. **Keep shared wait rules in the first prompt.** It holds the wait points, the commands, the head that a result describes, the moved-head stop, and the pending-check choices. Nearly every outcome needs them.
12. **Shorten the inherited temporary directory rule.** It keeps the `notes` item, the own leftover, the expected OpenCode folder, and the ban on a delete. The runtime does not filter the entries.
13. **Remove two texts.** The prompt no longer states the ruleset paging or the workflow parser behavior. The reference docs keep both.
14. **Keep the interactive envelopes complete.** A `role` parent gives no proof of what it holds, so its rules do not change.

15. **Refresh after a loss.** A field rule, and a rule that left the first prompt, goes out in full after any unproven check. The first-prompt instructions go out again inside a run only after a replacement, a context-limit restart, or a detected compaction. A failed read counts as no compaction for them, as [ADR 0383](0383-refresh-the-rules-and-init-task-after-a-cli-compaction.md) decides.
16. **State the missing wait rules.** A first prompt that names a wait says that a result with no `outcomeRules` field is unresolved and never a pass.
17. **State the shared limit before an `--all` wait.** Above one wait, a rule that asks for an `--all` wait first states the limit. It allows the wait only when a wait and its time remain.

A rule that an earlier ADR places in the first prompt, and that this ADR does not name, stays there.
A short continuation prompt relies on the copy that the conversation holds.

## Consequences

- A repeated field costs one short line instead of its rule.
- A held conversation gets a continuation prompt in place of the first prompt. It measured 1,117 bytes with an unchanged task, a restored gate, 10 steps, and kept child sessions.
- A second continuation from one record sends the full first prompt, and so does a cleared temporary directory.
- A limit of decision 7 can leave a short line or prompt that points to a rule that the conversation lost.
- The first prompt is smaller, most for a run with a pull request and required checks.
- A passing wait result adds 18 bytes for the empty rule list.
- The next figures are for a gate run with 5 waits, a 300-second bound, and an `--all` command in the prompt.
- A required-wait timeout adds 1,080 bytes, an `--all` timeout 2,494, and a pull request failure at the deadline 1,552.
- With an 11-wait limit, both timeout figures are 1 byte more. An unconfirmed child adds 316 bytes to a timeout result.
- The command writes no run state, so repeated waits repeat their rules.
- A Copilot, Antigravity, or Muse orchestrator saves only the shorter texts.
- A transcript with no delivery record continues with the full first prompt.
- In the unknown state, the two null-report rules add 1,132 bytes to that prompt. A review-only run adds the reviewer rule alone, 796 bytes.
- The rules change the instructions digest. So the next continuation of a known state sends the full first prompt once, without them.
- A null report in an unknown-state run brings its rule again with the result.

### Live observation

The tested commit is ca74dd188d2747ae463b7e83ede0d3fa39f8fb99, on Windows 11 build 10.0.26320.10270 with Node `v27.0.0-alpha.0.6.0`, gh `2.108.0`, and Git `2.56.1.windows.2`, observed on 2026-12-31 for [PR #2848](https://github.com/andromarces/agent-loops/pull/2848).

Each repeated-field run was a headless review-only run with `--test-cmd`, two reviewer turns, and then one `--continue-from` run. The orchestrators were Claude Code `2.1.358` with `claude-sonnet-5-6`, Codex `0.181.0-alpha.34` with `gpt-6.2-sol` at low effort, and OpenCode `v0.0.0-dev-1640` with `opencode-go/deepseek-v4.1-flash`. The prompts come from the session data of each orchestrator CLI. Each orchestrator ran once as written and once as a control that held no delivery record. All six attempts were valid.

- As written, on all three: the first result prompt held the full `testRun` rule, the second named `testRun` in one line, and the continued run got the short prompt of 973 characters.
- Control, on all three: the second result prompt held the full rule again, and the continued run got the full first prompt.

The compaction check reads of the Codex and OpenCode orchestrators were observed in one more headless review-only run each, with two reviewer turns. An in-memory log shim added log lines to `src/agents/compaction.mjs` and `src/agents/opencode.mjs`; no source file changed. Each control made the session source unreadable through the same shim. All four attempts were valid.

- Codex as written: after each of three orchestrator turns, the check read the rollout file of that session, found the turn completion and no compaction record, and returned false. The same run sent the full `testRun` rule, then named `testRun` in one line.
- Codex control, with the rollout read refused: the run warned that compaction is not detected, and both result prompts held the full rule.
- OpenCode as written: after each of three orchestrator turns, `opencode session export --standalone` of that session ran. Each export held the streamed message, and the check reported no compaction and nothing unknown. The same run sent the full `testRun` rule, then named `testRun` in one line.
- OpenCode control, with the export given an unknown session id: each export of four orchestrator turns exited 1, and both result prompts held the full rule. One turn was a repair of an invalid JSON response.

The live wait used a Claude Code orchestrator, `--require-ci`, and a pull request of a private repository on the GitHub Free plan with no check on its head. One earlier direct `wait-checks` call from the wrong repository was an invalid attempt. One attempt as written and one control followed.

- The first wait result was a source refusal with `outcomeRules`. The orchestrator ran the `--all` command once. That result held `noCheckSource` and its own `outcomeRules`. The orchestrator then dispatched the reviewer and recorded the CI status as not verified. The gate refused the finish, and the run ended with `abort`.
- Control without `outcomeRules` in the envelope: the orchestrator ran one wait and no `--all` wait. It also recorded no check as passed.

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
- [Tests: claims](../tests/lib/orchestrator-delivery.test.mjs)
- [Tests: continuation](../tests/cli.continue-from.test.mjs)
- [Tests: compaction](../tests/compaction.test.mjs)
- [Tests: wait outcomes](../tests/role/index.wait-checks.test.mjs)
- [ADR Index](README.md)
