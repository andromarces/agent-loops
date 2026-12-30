# 0256. Send a delta on resumed worker and reviewer turns

## Status

partially-superseded

Partially superseded by [ADR 0267](0267-remove-the-markdown-report-format.md). The replaced part is decision 7’s closing-block-template clause ("the closing block template"). Decision 7’s lead-sentence rule and its json tagged-record clause stay in force, and every other decision stays in force.

Partially superseded by [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md) in part: decision 2's delta content rule, as far as it leaves out the body-edit rules on a resumed worker turn that carries them while the mark is set and the gate is open, the Consequences bullet that the delta drops the body-lock rules, and the resumed-turn clauses of the Supersedes entries for ADR 0237 and ADR 0238 below. Decision 2's other content stays in force: the turn prompt, the worker note, the temporary-directory rule, the first-turn rules line, and the report-record restatement. Every other decision stays in force.

Partially superseded by [ADR 0284](0284-keep-the-pr-body-a-whole-change-description-after-fix-turns.md) in part: decision 2's delta content rule. It is replaced as far as it lists the delta content and leaves out a short whole-change rule. The rule applies to the pull request body and title on a resumed worker turn whose run can hold an open pull request. Decision 2's other content stays in force: the turn prompt, the worker note, the temporary-directory rule, the first-turn rules line, and the report-record restatement. The body-edit rules that ADR 0270 adds stay in force. Every other decision stays in force.

Partially superseded by [ADR 0307](0307-state-the-worker-turn-time-limit.md) in part: decision 2's delta content rule. It is replaced as far as it lists the delta content and leaves out the turn time limit. The rule applies to a resumed worker turn whose run has a limit. Decision 2's other content stays in force: the turn prompt, the worker note, the temporary-directory rule, the first-turn rules line, and the report-record restatement. The body-edit rules that ADR 0270 adds stay in force. Every other decision stays in force.

Partially superseded by [ADR 0302](0302-report-every-instance-of-a-finding-class-in-one-reviewer-turn.md) in part: decision 3's delta content rule. It is replaced as far as it lists the delta content and leaves out the finding-class rule. The rule applies to every resumed reviewer turn. Decision 3's other content stays in force: the turn prompt, the re-read rule, the closing block restatement, the first-turn rules line, the tracking gate, the required-check rule with both supplied-status lines, the body and title check when a pull request is in scope, the per-turn evidence fields, and the init task. Every other decision stays in force.

Partially superseded by [ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) in part: decision 5's rule that a failed or canceled turn keeps the pending full-rules state, only for a byte-bound fresh call that reaches no adapter. The rest of decision 5 and every other decision stay in force.

Partially superseded by [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md) in part: decisions 5 and 9, as far as any cancel counts a carried task delivered. Only a cancel of a turn whose prompt reached the adapter call does. The saved-prompt order of decision 9, the rest of decisions 5 and 9, and every other decision stay in force.

Partially superseded by [ADR 0383](0383-refresh-the-rules-and-init-task-after-a-cli-compaction.md) in part.
The replaced parts are decision 1's turn list, decision 5's pending clear rule, and decision 6's init task rule.
The fourth replaced part is the Consequence that the runtime sees no compaction.
A compacted conversation gets the full rules and init task again on its next turn.
The rest of each decision, the delta content rules, and every other decision stay in force.
Partially superseded by [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 2 and decision 3's delta content rules. A resumed worker turn carries the output rule, and a carrying resumed turn also carries the closing-issues rule. A resumed reviewer turn carries the output rule, the gated tracking rule, and one line that names the sandbox mode. Every other part stays in force.

Partially superseded by [ADR 0416](0416-read-again-only-the-changed-files-on-a-resumed-reviewer-turn.md) in part: decisions 3 and 4, as far as each resumed reviewer turn carries the re-read rule.
A resumed turn with a list of changed files carries the list rule in place of it.
A resumed turn with no list keeps the re-read rule, and every other part stays in force.

Partially superseded by [ADR 0430](0430-rerun-a-missing-opencode-session-as-a-first-turn.md) in part: the missing-session case of decision 1.
It is replaced only for an OpenCode turn that denies no action, or a session deleted after the rule read.
Every other part stays in force.

## Supersedes

This ADR partially supersedes the ADRs listed below for resumed worker and reviewer turns. Each old ADR gains a `Superseded by` link to this ADR and the status `partially-superseded`.

- [ADR 0027](0027-save-the-session-id-of-an-in-tree-transcript-outside-the-work-tree.md): decision 7's rule that the session record holds only the eight listed fields. The record adds `pendingFullRules` when pending.
- [ADR 0037](0037-state-the-process-rule-in-child-prompts-and-add-no-dead-child-report.md): decision 1's rule that every reviewer turn states the process rule. Full turns keep it.
- [ADR 0038](0038-run-the-codex-reviewer-with-no-sandbox-by-default.md): decision 10's rule that the file-change and remote-write rules stay in every reviewer prompt. Full turns keep them, and the sandbox note stays as turn evidence.
- [ADR 0040](0040-run-the-test-command-in-a-test-slot.md): decision 6's rule that every worker preamble and every reviewer turn states the test slot rule. Full turns keep it.
- [ADR 0044](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md): decision 4's rule that each worker and reviewer turn states the test slot rule. Full turns keep it.
- [ADR 0099](0099-let-a-targeted-run-include-tests-that-read-a-changed-non-module-file-by-path.md): decision 3's rule that every worker and reviewer prompt carries the targeted-run bound. Full turns keep it.
- [ADR 0166](0166-restate-the-full-suite-rule-beside-the-worker-task-text.md): decision 1's later-turn placement of the full-suite rule. The resumed delta omits that rule.
- [ADR 0193](0193-re-read-each-assessed-file-on-a-resumed-reviewer-turn.md): decisions 1 and 2's rendering of a resumed reviewer prompt as the full prompt plus one paragraph. The re-read paragraph stays on every resumed turn.
- [ADR 0223](0223-restate-the-targeted-run-rule-beside-the-worker-task-text.md): decision 1's later-turn placement of the targeted-run rule. The resumed delta omits that rule.
- [ADR 0237](0237-check-the-re-read-before-a-body-lock-restore.md): decision 4's rule that the resumed worker prompt states the body restore rule. Full turns and the rule copies keep it. _The resumed-turn omission is superseded for a carrying resumed turn (mark set, gate open) by [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)._
- [ADR 0238](0238-add-an-append-mode-to-body-lock.md): decision 7's rule that the resumed worker prompt states the append form. Full turns and the rule copies keep it. _The resumed-turn omission is superseded for a carrying resumed turn (mark set, gate open) by [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)._

## Date

2026-12-15

## Context

Resumed worker and reviewer turns resend most of the first-turn rule set. The issue sizes show about 190 KB of repeated rules in a 20-turn default run.

The session already holds the first-turn rules in its conversation. A CLI can compact a child conversation and lose old text. The runtime detects a replaced conversation and a missing session only.

ADR 0199 keeps the closing block restatement on a resumed worker turn. ADR 0193 keeps the re-read rule on a resumed reviewer turn.

## Decision

1. **Send the full rule set on a full turn.** A first turn, a replaced conversation, and a missing session get the full rule set. A role model or CLI change that starts a new session counts as a first turn.
2. **Send a delta on a resumed worker turn.** The delta holds the turn prompt, the worker note, the temporary-directory rule, and one line that the first-turn rules still hold. The delta also holds the ADR 0199 closing-block restatement. _As far as this rule leaves out the body-edit rules on a resumed turn that carries them while the mark is set and the gate is open, it is superseded by [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md); those rules then ride in the delta on each carrying turn until one ends `ok`. Every other part of this decision stays in force._ _As far as this rule lists the delta content and leaves out the turn time limit, it is superseded by [ADR 0307](0307-state-the-worker-turn-time-limit.md). The rule applies to a resumed worker turn whose run has a limit._
3. **Send a delta on a resumed reviewer turn.** The delta holds the turn prompt, the re-read rule, the closing block restatement, and one line that the first-turn rules still hold. The delta keeps the ADR 0197 tracking gate on every review, and keeps the required-check rule with both supplied-status lines inside its group. When a PR is in scope, the delta also keeps the ADR 0185 body and title check. The delta carries every per-turn evidence field: `prChecks`, `testRun`, the scratch folder, the sandbox mode, the named PR, and the required-check-unreadable state. The init task stays when pending. _As far as this rule lists the delta content and leaves out the finding-class rule, it is superseded by [ADR 0302](0302-report-every-instance-of-a-finding-class-in-one-reviewer-turn.md). The rule applies to every resumed reviewer turn. Every other part of this decision stays in force._
4. **Keep the re-read rule on every resumed turn.** `RESUMED_SESSION_RULE` stays on every resumed reviewer turn. A full turn that resumes a stored session keeps it too. A missing-session rerun clears the session id and carries no re-read rule.
5. **Keep one runtime-owned pending full-rules state on the role.** An adapter write to `conversationReplaced` only sets it, and every full-rule dispatch sets it before the adapter call. A saved-prompt signal clears it, as does a successful full turn or worker preamble without a new replacement. Repair, helper, and failed or canceled turns keep it, except after the saved-prompt branch, and a replaced reviewer keeps it until a full review turn. Failed full turns keep the init task pending, unless a saved-prompt signal or cancel counts it delivered. _As far as any cancel counts a carried task delivered, this is superseded by [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md): only a cancel of a turn whose prompt reached the adapter call does._ _[ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) restores the earlier pending full-rules state when the fresh call of the byte bound reaches no adapter._
6. **Keep the init task once per conversation.** `taskSentTo` still decides when a conversation gets the init task. A replaced conversation still gets the task-only reviewer turn or the worker preamble turn. A Codex turn that saved the prompt and then failed sends no saved-prompt signal, so recovery resends the task. That bounded duplicate is accepted.
7. **Keep ADR 0199 in force.** The resumed worker turn still carries the lead sentence and the closing block template. The json run still carries the tagged record block.
8. **Verify the session-reset path.** `role set-model` clears the reviewer session id on the provider-safety path. The next turn therefore computes a first turn and sends the full rule set.
9. **Apply one failure order for every cancel timing.** A saved-prompt signal, alone or with any cancel, counts a carried task sent for the failed turn's session, and ADR 0030 stays in force. In the same current session it clears `pendingFullRules` and sends no second preamble, while a different current session keeps `pendingFullRules` and the task pending. Otherwise a cancel counts a carried task sent for that session, and a plain failure keeps `pendingFullRules` and the init task pending. _As far as any cancel counts a carried task delivered, this is superseded by [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md): only a cancel of a turn whose prompt reached the adapter call does._ A CLI can allocate a resumable session before it saves the prompt. A cancel there can count the task delivered, so the next full turn can omit the task while full rules resend.
10. **Persist pending rules in every session checkpoint.** The interactive assignment checkpoint, the transcript, and the session record keep `pendingFullRules` with the session id. Continuation restores it before a resume. A record without the flag reads as no pending full rules.

## Consequences

- A resumed turn sends a smaller prompt. The delta drops the repeated test-slot, temporary-path, process, and body-lock rules. _The body-lock part is superseded for a carrying resumed turn (mark set, gate open) by [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)._
- A CLI compaction that keeps the stored session id can lose the first-turn rules. The runtime sees no replacement or missing session in that case. _This bullet is superseded in part by [ADR 0383](0383-refresh-the-rules-and-init-task-after-a-cli-compaction.md). A compaction sets pending full rules and clears the init task mark while the session id stays._
- A replaced reviewer conversation gets the full rule set on its next review turn. The task-only turn still delivers the init task first.
- The ADR 0040 and ADR 0044 safety rules stay in force through the first-turn rules line and the conversation history.

## Alternatives

1. **Start a fresh reviewer session for each review round.** Not taken. ADR 0193 already bars reliance on earlier reads, and the session carries review history.
2. **Send the full rule set on every turn.** Not taken. It repeats rules that the conversation holds.
3. **Send only the turn prompt on a resumed turn.** Not taken. ADR 0199 keeps the closing-block restatement, and ADR 0193 keeps the re-read rule.

## Authors

Andro Marces

## Links

- [Issue #2334: Send a delta, not the full rule set, on resumed worker and reviewer turns](https://github.com/andromarces/agent-loops/issues/2334)
- [Pull request #2344: Send a delta on resumed worker and reviewer turns](https://github.com/andromarces/agent-loops/pull/2344)
- [Pull request #2355](https://github.com/andromarces/agent-loops/pull/2355)
- [Pull request #2363](https://github.com/andromarces/agent-loops/pull/2363)
- [ADR 0193: Re-read each assessed file on a resumed reviewer turn](0193-re-read-each-assessed-file-on-a-resumed-reviewer-turn.md)
- [ADR 0185: Give the undeclared pull request to the reviewer prompt](0185-give-the-undeclared-pull-request-to-the-reviewer-prompt.md)
- [ADR 0197: Gate a not-verified live check on the task tracking issue](0197-gate-a-not-verified-live-check-on-the-task-tracking-issue.md)
- [ADR 0199: Restate the closing block on a resumed worker turn and re-ask on a null report](0199-restate-the-closing-block-on-a-resumed-worker-turn-and-re-ask-on-a-null-report.md)
- Code: `workerPrompt` in `src/prompts/worker.mjs`, `reviewerPrompt` in `src/prompts/reviewer.mjs`, and `runChild` in `src/child-turn.mjs`
- Tests: `tests/prompts/worker.test.mjs`, `tests/prompts/reviewer.test.mjs`, `tests/runtime.session-replace.test.mjs`, and `tests/role/index.set-model.test.mjs`
- [ADR Index](README.md)
