# 0406. Name the stderr cause of a Copilot turn with no session error

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0372: Mark an unavailable Copilot model and bound the failed turn error](0372-mark-an-unavailable-copilot-model-and-bound-the-error.md).
The replaced part is one sentence of decision 3: an ordinary exit with no terminal `session.error` message says so and holds no stream text.
Every other part stays in force.

## Date

2026-12-28

## Context

Copilot CLI can refuse a turn with no `session.error` event and state the cause on stderr (issue #2762).
A refused reasoning effort is one example.
The error said that no `session.error` existed and gave the byte counts, so the cause stayed hidden.

A live turn on macOS 27.4 with Copilot CLI 1.0.130-12 ran through the changed adapter on 2026-12-28, with model `gpt-6-luna` and effort `minimal`.
The turn exited with code 1, and the error read:

```text
copilot exited with code 1: no Copilot session.error in the output (2192 stdout bytes, 74 stderr bytes), stderr: Error: Reasoning effort "minimal" is not supported for model "gpt-6-luna".
```

## Decision

1. **Add the stderr detail when the output holds no `session.error` event.** For an ordinary exit, the message keeps its text and byte counts, and `, stderr: <detail>` follows them.
2. **Reuse the stderr detail of ADR 0384.** The adapter calls the helper that ADR 0384 decision 4 describes, with the Copilot path roots. The roots are the role cwd, the resolved `COPILOT_HOME` or `~/.copilot`, and the home directory.
3. **Add nothing without stderr text.** Empty or whitespace-only stderr leaves the message unchanged.
4. **Keep every other failure message.** A turn with a `session.error` event keeps its message, also when that event has no usable message text. No error holds event stream text.

## Consequences

- The error of a failed Copilot turn names the stderr cause, within 500 characters.
- No classification changes. Copilot marks read the parsed events, not the error text.
- A cause in the middle of a stderr longer than 500 characters does not reach the message, as ADR 0384 states.
- The known path limit of ADR 0384 also applies: the tail after a space in an unquoted path outside the known roots stays.

## Alternatives

1. **Match the refusal text and set a mark.** Not taken, because the issue asks for the cause in the error only.
2. **Add stderr to every failed Copilot error.** Not taken, because a `session.error` message already names the cause.

## Authors

Andro Marces

## Links

- [Issue #2762: Show the stderr cause of a Copilot turn that ends with no session error](https://github.com/andromarces/agent-loops/issues/2762)
- [ADR 0372: Mark an unavailable Copilot model and bound the failed turn error](0372-mark-an-unavailable-copilot-model-and-bound-the-error.md)
- [ADR 0384: Bound the error text of a failed Claude or Antigravity turn](0384-bound-the-error-text-of-failed-claude-and-antigravity-turns.md)
- Implementation: `failureMessage` in `src/agents/copilot.mjs` and `stderrDetail` in `src/agents/shared.mjs`
- Tests: `tests/agents/copilot.test.mjs`
- [ADR Index](README.md)
