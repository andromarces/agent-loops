# 0270. Send the worker body-edit rules once when the gate opens in a resumed session

## Status

partially-superseded

Partially superseded by [ADR 0284](0284-keep-the-pr-body-a-whole-change-description-after-fix-turns.md) in two parts of decision 6. The first replaced part is the rule that no other prompt byte changes on a resumed worker turn. It is replaced as far as it bars the short whole-change rule when the gate is open. The second is the rule that a first turn has no other change to its content. It is replaced as far as it bars the whole-change rewrite of the pull request body and title rule. A first turn still applies the ADR 0260 gate to the body-edit rules. A resumed turn with the gate closed sends no added text. _The turn time limit clause is the only exception ([ADR 0307](0307-state-the-worker-turn-time-limit.md))._ Every other decision stays in force.

Partially superseded by [ADR 0307](0307-state-the-worker-turn-time-limit.md) in two parts of decision 6. The first replaced part is the rule that no other prompt byte changes on a resumed worker turn. It is replaced as far as it bars the turn time limit. The second is the rule that a first turn has no other change to its content. It is replaced as far as it bars the turn time limit. The rule that the ADR 0260 gate governs the body-edit rules on a first turn stays in force. The body-edit rules still render on a resumed turn only while the mark is set and the gate is open. Every other decision stays in force.

Partially superseded by [ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) in part: decision 1's rule that each full worker turn sets or removes the mark from the gate, and decision 4's removal of the mark at a session prompt-byte-bound checkpoint, each only for a byte-bound fresh call that reaches no adapter. The rest of decisions 1 and 4 and every other decision stay in force.

Partially superseded by [ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md) in part: decision 5's statement that the crash session record holds only pre-assigned ids. The orchestrator and reviewer record can hold `pendingFullRules` ([ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)) and `sessionPromptBytes` ([ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md)). It holds no worker id and no body-edit mark. The rest of decision 5 and every other decision stay in force.

Partially superseded by [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in two parts. Decision 2's carrying resumed delta also carries the closing-issues rule. Decision 6's no-other-prompt-byte rule yields to the shared output rule and its gate changes. A `--worker-no-shell` carrying delta keeps `BODY_DIFF_CHECK`, `NO_SHELL_BODY_EDIT_RULE`, and `taskIssueProtectionRule`. Every other decision stays in force.
Partially superseded by [ADR 0388](0388-add-read-and-replace-forms-to-body-lock.md) in Alternative 3, "Let code perform the body edit". Every other decision and alternative stays in force.

## Superseded by

[ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md) partially supersedes this ADR in Alternative 3, "Let code perform the body edit". Every other decision and alternative stays in force.

## Supersedes

This ADR partially supersedes [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md) decision 4's rule that a resumed turn sends the ADR 0256 delta, which holds no body-edit rule. Decision 4's other rules stay in force: the gate inputs (a known PR and an issue task), the shared gate input to callers, and the push, hook-output, PR-body, closing-issues, commit-link, and staging rules on full turns only.

It partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) decision 2's delta content rule, as far as that rule leaves out the body-edit rules on a resumed worker turn that carries them while the mark is set and the gate is open. Decision 2's other content stays in force: the turn prompt, the worker note, the temporary-directory rule, the first-turn rules line, and the report-record restatement.

## Date

2026-12-16

## Context

The worker body-edit rules render only when the gate is open: a known PR or an issue task (ADR 0260). Each full turn applies the gate. A resumed turn sends the ADR 0256 delta.

A gate can open later in the same session. A run with no PR and no issue task starts the worker without the rules. The worker then opens a PR in that session, and the runtime records it after the turn, so the gate is open from the next turn. A resumed turn sends the ADR 0256 delta, which does not hold the rules, so the worker can edit a shared body without them.

## Decision

1. **One positive mark on the worker role record.** The worker role record holds `bodyEditRulesPending: true`. Each full worker turn sets or removes the mark from the gate, whatever the outcome of that turn: set when the gate is closed, removed when it is open. The reviewer and orchestrator roles never carry it. The shared point is `invokeWithTask` in `src/child-turn.mjs`, which every full worker turn passes, so `role dispatch` and the headless `runLoop` share the logic. _[ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) restores the earlier mark when the fresh call of the byte bound reaches no adapter._
2. **Each carrying resumed turn carries the rules.** A resumed worker turn with the mark set and the gate open carries the body-edit rules in its delta, as a bullet list between the temporary-directory rule and the first-turn rules line. The text comes from the one shared `bodyEditRules` builder in `src/prompts/worker.mjs`. The prompt-byte bound measurement builds the same delta, so its measured text includes the rules when they are due, and that measurement changes no mark.
3. **Settle at the ok outcome only.** The first carrying child turn that ends `ok` clears the mark. A failed or canceled child turn that keeps its session id keeps the mark, a saved-prompt failure included, so the next resumed turn repeats the rules. A cancel that arrives after the child turn ended `ok`, such as during the dispatcher open-PR read, does not restore the mark, because the conversation already holds the rules. A mark that a full or preamble turn with the gate closed just set survives the ok settlement.
4. **The mark belongs to the session.** It goes when the session id is cleared or replaced: a missing-session rerun, a context-limit or session prompt-byte-bound fresh-session checkpoint, a replaced conversation (whose preamble turn is a full turn and decides again), and a model or CLI change that starts a new session. A role with no session id has no mark, and the next full turn decides again. _[ADR 0343](0343-keep-the-session-when-the-bound-started-call-sends-no-prompt.md) keeps the mark when the fresh call of the byte bound reaches no adapter._
5. **Persist it with the session.** The mark persists wherever `pendingFullRules` persists for the worker: the role state file, the headless transcript, and the `--continue-from` restore, validated as the neighbor boolean fields are validated. A state or transcript with no such field reads as not pending. The crash session record holds only orchestrator and reviewer pre-assigned ids, and a worker id goes to the transcript. _As far as this sentence says that the record holds only ids, it is superseded: the orchestrator and reviewer record can hold `pendingFullRules` ([ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)) and `sessionPromptBytes` ([ADR 0355](0355-keep-the-init-task-and-prompt-bytes-correct-after-an-interrupted-turn.md)). It holds no worker id and no body-edit mark._
6. **No other prompt byte changes.** A resumed worker turn whose mark is not set, or whose gate is closed, sends the ADR 0256 delta with no body-edit rule. _As far as this rule bars the turn time limit, it is superseded by [ADR 0307](0307-state-the-worker-turn-time-limit.md)._ A first turn applies the ADR 0260 gate with no other change to its content. _As far as this rule bars the turn time limit, it is superseded by [ADR 0307](0307-state-the-worker-turn-time-limit.md)._

## Consequences

- A worker that opens a PR in a session that started with the gate closed receives the body-edit rules on the next resumed turn.
- The rules repeat only after a failed or canceled carrying turn that keeps its session id, which costs less than a lost rule.
- Each resumed turn that carries the rules sends the measured extra bytes, and a failed or canceled carrying turn repeats them, so more than one delta in a session can grow. A turn with no mark set, or with the gate closed, sends no extra bytes of these rules. _The turn time limit clause is the only exception ([ADR 0307](0307-state-the-worker-turn-time-limit.md))._
- Result (2026-12-23, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.4.0, opencode v0.0.0-dev-1591, model opencode-go/subq-savant-1.4-free, agent-loop commit e0aa8c20): passed. One worker session of three turns ran on the private repository andromarces/agent-loops-live-tests, with the same session id in all three turns. Turn 1 ran a task with no pull request and no issue reference and opened pull request 7; its prompt held no body-edit rule. Turn 2 rewrote the pull request body; its prompt held the body-lock, read, write, compare, and fresh-read rules, and its tool calls hold two body-lock calls and two body-diff compares: the first attempt stopped before its write on a trailing-newline diff mismatch, and the second wrote the body and re-read it, with the re-read equal to the intended body. Turn 3 held none. The prompts were read from the OpenCode session export, at 15772, 6500, and 1524 bytes.

## Alternatives

1. **Send the rules on every resumed turn with the gate open, mark or not.** Not taken. It repeats rules the session already holds on every later turn.
2. **Start a fresh worker session when the gate opens.** Not taken. It loses the conversation and its work context for a rule list.
3. **Let code perform the body edit.** Not taken. The worker itself edits the shared body through `gh`, so it must know the lock, read, write, compare, and restore steps. Code already limits the text to the carrying turns and stops after the first carrying turn that ends `ok`.

## Authors

Andro Marces

## Links

- [Issue #2358](https://github.com/andromarces/agent-loops/issues/2358)
- [Pull request #2363](https://github.com/andromarces/agent-loops/pull/2363)
- [ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md)
- Code: `runChild` in `src/child-turn.mjs`, `workerPrompt` and `bodyEditRules` in `src/prompts/worker.mjs`
- Tests: `tests/child-turn.body-edit-gate.test.mjs`, `tests/role/dispatch.pr.test.mjs`, `tests/role/dispatch.session-id.test.mjs`, `tests/lib/continuation.test.mjs`, `tests/agents/shared.test.mjs`, `tests/cli.continue-from.test.mjs`, and `tests/cli.session-persist.test.mjs`
- [ADR Index](README.md)
