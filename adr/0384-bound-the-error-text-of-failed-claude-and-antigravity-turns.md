# 0384. Bound the error text of a failed Claude or Antigravity turn

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md).
The replaced part is the statement in the accepted gap that no adapter bound covers the error text of a failed Claude turn.
Every other part stays in force, including the buffered stdout growth and `maxBuffer` facts.

## Date

2026-12-28

## Context

A failed Claude or Antigravity turn rethrew the `exec` error unchanged, so its message held the full stdout and stderr (issue #2714).
Claude runs with `--output-format json --verbose`, so its stdout holds every tool result of the turn.
The headless result prompt and the `role dispatch` error envelope carried that message.

## Decision

1. **Reuse the shared bounded message for ordinary exits.** A failed Claude or Antigravity `ExecError` message becomes the exit code, bounded detail, and stdout and stderr byte counts. Classifications read the original `err.stdout`, `err.stderr`, and terminal output before the message is set. Only an `ExecError` changes its message.
2. **Choose the Claude detail sources in order.** Read the last complete `result` event, and use it only when that event has `is_error: true`. Take a non-empty string `result`, else the string entries of an `errors` array, else an error-naming `subtype`. Otherwise read the terminal stderr error line, else the fixed no-detail text. A truncated tail keeps an earlier result event. A final result event with `is_error: false` supplies no error text.
3. **Choose the Antigravity detail sources in order.** Read the terminal `AGY_ERROR` payload `short_error`, else the stdout result `error` field, else the terminal stderr line. Skip raw `AGY_ERROR` lines in stderr, and fall back to fixed no-detail text. A truncated `AGY_ERROR` line is dropped, and a parsed `null` is the terminal payload. The `response` field never supplies error text.
4. **Clean the detail before the cut.** Redact secret-named environment values, then replace local paths with `[path]`, then cut to 500 characters including the ellipsis. The roots are the role cwd, the home directory, and for Claude the resolved `CLAUDE_CONFIG_DIR` or `~/.claude`. A timeout, cancel, signal, buffer overflow, or start failure with no exit code reports the cause alone.

## Consequences

- A failed Claude or Antigravity turn no longer carries the stream, tool results, skill list, or local path in `error`. Capacity, quota, and session marks still read the original output.
- The ADR 0026 accepted-gap statement that no adapter bound covers the Claude error text is replaced. Its buffered stdout growth and `maxBuffer` facts remain.

## Alternatives

1. **Keep the full error text.** Not taken, because a failed Claude turn can carry 300 KB of stdout and tool results into the prompt and envelope.
2. **Read error text in downstream consumers.** Not taken, because classifications and consumers use structured marks and fields instead.

## Authors

Andro Marces

## Links

- [Issue #2714: Bound the error text of a failed Claude or Antigravity turn](https://github.com/andromarces/agent-loops/issues/2714)
- [ADR 0372: Mark an unavailable Copilot model and bound the failed turn error](0372-mark-an-unavailable-copilot-model-and-bound-the-error.md)
- [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md)
- Implementation: `src/agents/claude.mjs`, `src/agents/agy.mjs`, `src/agents/shared.mjs`, and `src/agents/copilot.mjs`
- Tests: `tests/agents/claude.test.mjs`, `tests/agents/agy.test.mjs`, `tests/runtime.test.mjs`, and `tests/role/dispatch.test.mjs`
- [ADR Index](README.md)
