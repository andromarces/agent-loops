# 0384. Bound the error text of a failed Claude or Antigravity turn

## Status

partially-superseded

Partially superseded by [ADR 0406: Name the stderr cause of a Copilot turn with no session error](0406-name-the-stderr-cause-of-a-copilot-turn-with-no-session-error.md). The replaced parts are the first sentence of decision 4 and the known limit sentence of decision 5. Every other decision, consequence, and alternative stays in force.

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

1. **Reuse the shared bounded message for ordinary exits.** For an ordinary exit, a failed Claude or Antigravity `ExecError` message becomes the exit code, bounded detail, and stdout and stderr byte counts. Classifications read the original `err.stdout`, `err.stderr`, and terminal output before the message is set. Only an `ExecError` changes its message.
2. **Choose the Claude detail sources in order.** Read the result text of the last complete `result` event when `is_error` is `true`, else its string `errors` entries, else the stderr detail. Else use a non-empty error-naming `subtype`, else the fixed no-detail text. A truncated tail keeps an earlier result event. A final result event with `is_error: false` supplies no result text or `errors` entries.
3. **Choose the Antigravity detail sources in order.** Read the terminal `AGY_ERROR` payload `short_error`, else the stdout result `error` field, else the stderr detail, else fixed text. A truncated `AGY_ERROR` line is dropped, and a parsed `null` is the terminal payload. The `response` field never supplies error text.
4. **Build the stderr detail before the cut.** Redact secrets and download tokens in the complete raw stderr (ADR 0275), then replace paths with `cleanTerminalText` before any split, trim, flatten, or cut. Drop lines that open with `AGY_ERROR` for Antigravity, then flatten to one line. Keep all text of at most 500 characters. Otherwise keep its start and its end with a space, three dots, and a space between them, within 500 characters. Each cut slice is well formed, so a split surrogate pair becomes U+FFFD.
5. **Clean secrets and paths before the cut.** Redact secret-named environment values and download tokens (ADR 0275), then replace local paths with `[path]`, then cut. The known limit keeps the tail after a space in an unquoted path outside the known roots. The roots are the role cwd, the home directory, and for Claude the resolved `CLAUDE_CONFIG_DIR` or `~/.claude`. Structured text of `result`, `errors`, `short_error`, or `error` fields is cut at its end by `boundedDetail`. A timeout, cancel, signal, buffer overflow, stdout-handler stop, or start failure with no exit code reports the cause alone.
6. **Redact the original stream before parsing structured fields.** Redact secrets and download tokens in the original stdout or stderr before parsing it for the message. Decide the governing source from the original stream, in the order of decisions 2 and 3. Take that source's text from the redacted stream, redact the decoded field again, then replace paths and cut. Return `[*]` when redaction breaks the stream parse for the deciding source. Compare Claude complete result event counts, Antigravity stderr parsed payload counts, or Antigravity stdout object parse presence.

## Consequences

- A failed Claude or Antigravity turn no longer carries the full stream, tool results, or skill list in `error`. Capacity, quota, and session marks still read the original output.
- The stderr fallback is correct when a cause in the first or last part of a long stderr reaches the message. It is also correct anywhere in stderr of at most 500 characters. A cause in the middle of a longer stderr does not count, because the output has no field that marks it.
- On Windows, a start failure can report exit code 1 and then reads as an ordinary exit.
- The ADR 0026 accepted-gap statement that no adapter bound covers the Claude error text is replaced. Its buffered stdout growth and `maxBuffer` facts remain.

## Alternatives

1. **Keep the full error text.** Not taken, because a failed Claude turn can carry 300 KB of stdout and tool results into the prompt and envelope.
2. **Read error text in downstream consumers.** Not taken, because classifications and consumers use structured marks and fields instead.

## Authors

Andro Marces

## Links

- [Pull request #2749](https://github.com/andromarces/agent-loops/pull/2749)
- [Issue #2714: Bound the error text of a failed Claude or Antigravity turn](https://github.com/andromarces/agent-loops/issues/2714)
- [ADR 0372: Mark an unavailable Copilot model and bound the failed turn error](0372-mark-an-unavailable-copilot-model-and-bound-the-error.md)
- [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md)
- [ADR 0377: Mask token values when a secret hides a URL host](0377-mask-token-values-when-a-secret-hides-a-url-host.md)
- [ADR 0026: Detect a changed resolved model on --continue-from](0026-detect-a-changed-resolved-model-on-continue-from.md)
- Implementation: `src/agents/claude.mjs`, `src/agents/agy.mjs`, `src/agents/shared.mjs`, and `src/agents/copilot.mjs`
- Tests: `tests/agents/claude.test.mjs`, `tests/agents/agy.test.mjs`, `tests/runtime.test.mjs`, and `tests/role/dispatch.test.mjs`
- [ADR 0406: Name the stderr cause of a Copilot turn with no session error](0406-name-the-stderr-cause-of-a-copilot-turn-with-no-session-error.md)
- [ADR Index](README.md)
