# 0307. State the worker turn time limit

## Status

partially-superseded

Partially superseded by [ADR 0389: Add the tool-output rule and gate worker and reviewer prompt rules](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 3's description of the resumed delta content. The delta also carries the shared output rule and the other gated rules. The limit clause still carries the limit value only. Every other decision stays in force.

## Supersedes

This ADR partially supersedes [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) decision 2's delta content rule. The replaced part is the list of delta content. It is replaced as far as it lists the delta content and leaves out the turn time limit. The rule applies to a resumed worker turn whose run has a limit. Decision 2's other content stays in force: the turn prompt, the worker note, the temporary-directory rule, the first-turn rules line, and the report-record restatement. The body-edit rules that ADR 0270 adds stay in force. Every other decision stays in force.

This ADR partially supersedes [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md) decision 6 in two parts. The first replaced part is the rule that no other prompt byte changes on a resumed worker turn. It is replaced as far as it bars the turn time limit. The second is the rule that a first turn has no other change to its content. It is replaced as far as it bars the turn time limit. The rule that the ADR 0260 gate governs the body-edit rules on a first turn stays in force. Every other decision stays in force.

This ADR partially supersedes [ADR 0284](0284-keep-the-pr-body-a-whole-change-description-after-fix-turns.md) decision 2's rule that a resumed delta with the body-edit gate closed is byte-identical to the one before that ADR. It is replaced as far as it bars the turn time limit. Decision 2's short whole-change rule for an open gate stays in force. Every other decision stays in force.

The marked places are the ADR 0270 status text on its ADR 0284 supersession, its Consequences bullet that a turn with no mark set or a closed gate sends no extra bytes, the ADR 0284 Supersedes text on its ADR 0270 supersession, and its Consequences bullet that the resumed delta does not grow when the gate is closed. Each marks the turn time limit clause as the only exception.

## Date

2026-12-22

## Context

A worker was not told how long its turn could run. A worker that started a long probe could reach `--timeout` and end with no report. The turn result was lost, and the next turn repeated the work.

On 2026-12-22 on Windows, a worker read a large API listing page by page until the default 3600-second timeout ended it. The envelope had no report. A second turn with a narrow scope finished.

The worker prompt stated no turn limit. Its rules bounded CI waits and long test suites only. The resumed worker delta sends the ADR 0256 content, which did not state the limit either.

## Decision

1. **Take the value from the run.** The limit is the `--timeout` of the run in seconds, passed from the run configuration into `workerPrompt`. No hard-coded default appears in the prompt text. A run with `--timeout 0` has no limit: its prompt states none and carries no part of this rule.
2. **State one short rule on a full worker turn.** The rule states the limit, tells the worker to bound a probe of unknown size, and tells it to end with its report record and partial results before the limit. It renders on the first turn, a replaced conversation, a missing-session rerun, a fresh-session checkpoint, and the preamble turn.
3. **State the value on a resumed worker turn.** The delta holds one short clause with the limit value only. A headless continuation can resume a worker session with another `--timeout`, so the value must be correct on each turn. This partially supersedes the delta content list of ADR 0256 decision 2, the no-other-prompt-byte rule of ADR 0270 decision 6, and the byte-identical rule of ADR 0284 decision 2.
4. **Leave the other roles unchanged.** The orchestrator and reviewer prompts do not carry the rule. It is a worker rule only.
5. **Pass the value on both paths.** The interactive role dispatch and the headless run both pass the configured value. A batch loop uses the headless path.
6. **Keep the text minimal.** The Prompt Cost rules of `AGENTS.md` apply. The rule is short because it repeats on every turn. Code cannot cover the case: only the worker can bound its own probe and report before the kill.

## Consequences

- A worker knows its turn limit and can bound a probe and report before the turn ends.
- A run with a limit grows the first worker prompt by one rule, and the resumed delta by one clause.
- A run with `--timeout 0` renders no change.
- The orchestrator and reviewer prompts keep their bytes.

## Alternatives

1. **Rely on the runtime timeout alone.** Not taken. The runtime ends the turn, but the worker cannot report the result that it already has.
2. **Put the rule only in the full prompt.** Not taken. A later resumed turn would lose the current value, and a continuation can change it.
3. **Hard-code the default in the prompt.** Not taken. A run with another `--timeout`, or with no limit, would read a wrong value.

## Authors

Andro Marces

## Links

- [Issue #2484: Tell the worker its turn time limit](https://github.com/andromarces/agent-loops/issues/2484)
- [Pull request #2494: State the worker turn time limit](https://github.com/andromarces/agent-loops/pull/2494)
- [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md)
- [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md)
- [ADR 0284](0284-keep-the-pr-body-a-whole-change-description-after-fix-turns.md)
- Code: `workerPrompt` in `src/prompts/worker.mjs`, `workerTurnLimitRule` in `src/prompts/rules.mjs`, and `runChild` in `src/child-turn.mjs`
- Tests: `tests/prompts/worker.test.mjs`, `tests/role/index.init.test.mjs`, and `tests/runtime.test.mjs`
- [ADR Index](README.md)
