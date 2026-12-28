# 0372. Mark an unavailable Copilot model and bound the failed turn error

## Status

partially-superseded

Partially superseded by [ADR 0406: Name the stderr cause of a Copilot turn with no session error](0406-name-the-stderr-cause-of-a-copilot-turn-with-no-session-error.md). The replaced parts are the sentence of decision 3 on an ordinary exit with no terminal `session.error` message, and its known limit sentence. Every other decision, consequence, and alternative stays in force.

## Supersedes

This ADR partially supersedes [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md).
The replaced part is decision 1 and its consequence that name only Codex and OpenCode as adapters that set `refusedModel`.
Every other decision, consequence, and alternative of ADR 0274 stays in force.

## Date

2026-12-27

## Context

A Copilot worker turn failed when its configured default model was not available to the account (issue #2688).
The adapter set no `refusedModel`, so a parent had to read the error text before it selected a fallback model.
The adapter also rethrew the `exec` error unchanged, so `error` held the full event stream.

The stream included local paths and the installed skill list.
A parent agent paid for that text, and a report can publish it.

Copilot CLI 1.0.130-12 on macOS recorded three refusals, on 2026-12-27. The models were `no-such-model-xyz-999`, `o3-pro`, and `gpt-5.6-sol`. Each turn exited with code 1 and wrote one `session.error` event of the same form. A turn with `gpt-5.3-codex` completed. The event names the model but not the reason, so an unknown name and a model without access look the same.

## Decision

1. **Read the Copilot terminal failure from the last `session.error` event.** The Copilot adapter parses failed-turn output lines and reads the last `session.error` event.
   The recorded event type is `session.error` with `data.errorType` `query` and a `data.message` string.
2. **Mark the unavailable-model refusal.** When the terminal `session.error` message matches `Execution failed: Model "<model>" is not available.`, the adapter sets `refusedModel` to that model id.
   The match is anchored to the whole message and runs through `markModelRefusal`.
   Only an exit code 1 turn sets `refusedModel`.
   A timeout, cancel, signal, or non-matching terminal error sets no `refusedModel`.
3. **Bound the failed Copilot error.** For an ordinary exit, the `ExecError` message becomes the exit code, the bounded terminal error message, and the stdout and stderr byte counts.
   The adapter redacts secrets, then replaces local paths with `[path]`, then cuts the detail to 500 characters.
   An ordinary exit with no terminal `session.error` message says so and holds no stream text.
   A timeout, cancel, signal, buffer overflow, or start failure with no exit code reports that cause alone.
   Known limit: the tail after a space in an unquoted path outside the known roots stays, because the message has no delimiter there.
4. **Report the capability.** `AGENT_KINDS.copilot.reportsRefusedModel` is `true`.

## Consequences

- A Copilot model refusal carries `refusedModel`. On a `role dispatch` run with a complete turn history, a refusal on the first turn of the role charges no step (ADR 0084). A headless or batch run charges the step.
- A failed Copilot turn no longer carries the event stream, skill list, or local path from that stream in `error`.
- On Windows, a start failure reports exit code 1. The error then reads as an ordinary exit with no terminal message.
- Capacity marking and saved-session rules for failed Copilot turns keep their current behavior.

## Alternatives

1. **Keep `reportsRefusedModel` false and document the gap.** Not taken. The live probe showed a structured terminal event that names the model.
2. **Match refusal text anywhere in stdout.** Not taken. A model answer or tool result can carry the same words.

## Authors

Andro Marces

## Links

- [Issue #2688: Mark an unavailable Copilot model and keep the event stream out of the error](https://github.com/andromarces/agent-loops/issues/2688)
- [Pull request #2694](https://github.com/andromarces/agent-loops/pull/2694)
- [ADR 0274: Continue a batch with another worker model after a provider retires the model](0274-continue-a-batch-with-another-worker-model-after-a-model-refusal.md)
- [ADR 0322: Give a quota stop its own envelope field and parent rule](0322-give-a-quota-stop-its-own-envelope-field.md)
- [ADR 0030: Keep the pre-assigned id of a failed first Copilot turn that saved a turn](0030-keep-the-pre-assigned-id-of-a-failed-first-copilot-turn-that-saved-a-turn.md)
- Implementation: `runCopilot` in `src/agents/copilot.mjs` and `AGENT_KINDS` in `src/lib/agent-kinds.mjs`. Tests: `tests/agents/copilot.test.mjs`, `tests/lib/agent-kinds.test.mjs`, and `tests/batch/args.test.mjs`
- [ADR 0406: Name the stderr cause of a Copilot turn with no session error](0406-name-the-stderr-cause-of-a-copilot-turn-with-no-session-error.md)
- [ADR Index](README.md)
