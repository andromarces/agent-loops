# 0270. Send the worker body-edit rules once when the gate opens in a resumed session

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md) decision 4's rule that a resumed turn sends the ADR 0256 delta, which holds no body-edit rule. Decision 4's other rules stay in force: the gate inputs (a known PR and an issue task), the shared gate input to callers, and the push, hook-output, PR-body, closing-issues, commit-link, and staging rules on every turn.

It partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) decision 2's delta content rule, as far as that rule leaves out the body-edit rules on the one resumed worker turn after the gate opens. Decision 2's other content stays in force: the turn prompt, the worker note, the temporary-directory rule, the first-turn rules line, and the report-record restatement.

## Date

2026-12-16

## Context

The worker body-edit rules render only when the gate is open: a known PR or an issue task (ADR 0260). A full turn applies the gate once per session. A resumed turn sends the ADR 0256 delta.

A gate can open later in the same session. A run with no PR and no issue task starts the worker without the rules. The worker then opens a PR in that session, and the runtime records it, so the gate is open. Every later turn resumes the session and sends the delta, so the worker never receives the body-lock, read, write, compare, and restore rules before it edits a shared body.

## Decision

1. **One positive mark on the worker role record.** `bodyEditRulesPending: true` is set by a full worker turn that renders with the gate closed and removed by a full worker turn that renders with the gate open. The reviewer and orchestrator roles never carry it. The shared point is `invokeWithTask` in `src/child-turn.mjs`, which every full worker turn passes, so `role dispatch` and the headless `runLoop` share the logic.
2. **The delta carries the rules once.** A resumed worker turn with the mark set and the gate open carries the body-edit rules in its delta, as a bullet list between the temporary-directory rule and the first-turn rules line. The text comes from the one shared `bodyEditRules` builder in `src/prompts/worker.mjs`. The prompt-byte bound measurement builds the same delta, so its measured text includes the rules when they are due, and that measurement changes no mark.
3. **Settle at the ok outcome only.** When a turn that carried the rules in its delta ends `ok`, the mark is cleared. A failed or canceled turn keeps the mark, a saved-prompt failure included, so the next resumed turn repeats the rules. A mark that a full or preamble turn with the gate closed just set survives the ok settlement.
4. **The mark belongs to the session.** It goes when the session id is cleared or replaced: a missing-session rerun, a context-limit or session prompt-byte-bound fresh-session checkpoint, a replaced conversation (whose preamble turn is a full turn and decides again), and a model or CLI change that starts a new session. The next full turn decides again.
5. **Persist it with the session.** The mark persists wherever `pendingFullRules` persists for the worker: the role state file, the headless transcript, and the `--continue-from` restore, validated as the neighbor boolean fields are validated. A state or transcript with no such field reads as not pending. The crash session record is unchanged: it holds only orchestrator and reviewer pre-assigned ids, and a worker id goes to the transcript.
6. **No other prompt byte changes.** A resumed worker turn whose mark is not set, or whose gate is closed, sends the ADR 0256 delta with no body-edit rule. A first turn applies the ADR 0260 gate with no other change to its content.

## Consequences

- A worker that opens a PR in a session that started with the gate closed receives the body-edit rules on the next resumed turn, before it can edit a shared body.
- The rules repeat only after a failed or canceled carrying turn, which costs less than a lost rule.
- One resumed turn per such session sends the measured extra bytes. Every other turn sends no extra bytes.

## Alternatives

1. **Send the rules on every resumed turn while the gate is open.** Not taken. It repeats rules the session already holds on every later turn.
2. **Start a fresh worker session when the gate opens.** Not taken. It loses the conversation and its work context for a rule list.
3. **Let code perform the body edit.** Not taken. The worker itself edits the shared body through `gh`, so it must know the lock, read, write, compare, and restore steps. Code already limits the text to the one turn that needs it.

## Authors

Andro Marces

## Links

- [Issue #2358](https://github.com/andromarces/agent-loops/issues/2358)
- [Pull request #2363](https://github.com/andromarces/agent-loops/pull/2363)
- [ADR 0255](0255-track-role-context-use-and-recover-from-a-context-limit-failure.md)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md)
- Code: `runChild` in `src/child-turn.mjs`, `workerPrompt` and `bodyEditRules` in `src/prompts/worker.mjs`
- Tests: `tests/child-turn.body-edit-gate.test.mjs`, `tests/role/dispatch.pr.test.mjs`, and `tests/lib/continuation.test.mjs`
- [ADR Index](README.md)
