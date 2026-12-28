# 0406. Name the stderr cause of a Copilot turn with no session error

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0372: Mark an unavailable Copilot model and bound the failed turn error](0372-mark-an-unavailable-copilot-model-and-bound-the-error.md).
The replaced parts are two sentences of decision 3: the one on an ordinary exit with no terminal `session.error` message, and the known limit.
Every other part stays in force.

This ADR partially supersedes [ADR 0384: Bound the error text of a failed Claude or Antigravity turn](0384-bound-the-error-text-of-failed-claude-and-antigravity-turns.md).
The replaced parts are the first sentence of decision 4 and the known limit sentence of decision 5.
Every other part stays in force.

## Date

2026-12-28

## Context

Copilot CLI can refuse a turn with no `session.error` event and state the cause on stderr (issue #2762).
A refused reasoning effort is one example.
The error said that no `session.error` existed and gave the byte counts, so the cause stayed hidden.

The stderr detail uses the terminal cleanup that Claude and Antigravity use.
That cleanup kept a color-formatted path, because the color code hid the start of the path.
A known root with a space left a tail when it ended in a separator or used the Git Bash drive form.
A color code inside such a root also left a tail.

A live turn on macOS 27.4 with Copilot CLI 1.0.130-12 ran through the changed adapter on 2026-12-28, with model `gpt-6-luna` and effort `minimal`.
That run came before the cleanup of decisions 5 to 10, and its stderr holds no path or escape sequence.
The turn exited with code 1, and the error read:

```text
copilot exited with code 1: no Copilot session.error in the output (2192 stdout bytes, 74 stderr bytes), stderr: Error: Reasoning effort "minimal" is not supported for model "gpt-6-luna".
```

## Decision

1. **Add the stderr detail to an ordinary exit with no `session.error` event.** An ordinary exit has an exit code and no other cause. The message keeps its text and byte counts, and `, stderr: <detail>` follows them. Empty or whitespace-only stderr adds nothing.
2. **Report only the cause for every other end.** A timeout, cancel, signal, buffer overflow, stdout-handler stop, or spawn failure without an exit code gets no stderr detail.
3. **Reuse the stderr detail of ADR 0384.** The adapter calls the helper that ADR 0384 decision 4 describes, with the Copilot path roots. The roots are the role cwd, the resolved `COPILOT_HOME` or `~/.copilot`, and the home directory.
4. **Keep the source of every other message.** A turn with a `session.error` event keeps its event message and its marks. The shared cleanup of decisions 5 to 9 applies to that message too. No error holds event stream text.
5. **Match first and write each mark once.** The cleanup collects path, root, and download token matches on the raw text. It collects them again on the text without terminal sequences, and on the final text with its boundary spaces. An index map moves each match onto the final text. The cleanup joins the matches and writes each `[path]` or `[redacted:token]` mark once. Structured and stderr detail then cut the result.
6. **Keep the order of the secret redaction.** The secret redactor returns text, not match ranges. It still runs on the raw text, then on the text without the sequences. It reports the replacements of the second run through `onReplace`, so the index map follows them. In text with a sequence, it also runs after the marks. The range join covers paths, roots, and download tokens only.
7. **Name the removed text.** A terminal sequence is an OSC, CSI, charset, or one-character escape sequence, or a control character that is not white space. A removed sequence can become a space when it is the only boundary in front of a path or a token host. Text with no terminal sequence keeps the former steps: download tokens, then paths.
8. **Read a token value as a boundary.** A path behind a download token matches, because its value ends like its marker. In text with a sequence, the cleanup also removes a rest that follows a token marker. Stderr and structured detail match download tokens (ADR 0275). The `session.error` message does not.
9. **Mask only a known root with a space or a quote as literal text.** The root matches anywhere, with the text up to the next space or quote. Either separator and any letter case match, a trailing separator of the root is not needed, and `C:` also matches `/c`. A match ends at a name boundary, so `/my work/app` does not match inside `/my work/app2`. A quote inside a root does not cut a quoted path. The roots and the path patterns add their matches to one set of ranges.
10. **Judge a dropped line before the terminal cleanup.** `stderrDetail` redacts secret-named values in the complete raw stderr, then drops lines, then runs the cleanup. An `AGY_ERROR` line that opens with a terminal sequence therefore stays, because the Antigravity parser does not accept it.

## Consequences

- A failed Copilot turn that decision 1 covers names the stderr cause, within 500 characters.
- Claude, Antigravity, and Copilot share the cleanup, so their failed-turn errors hold no terminal sequences.
- No classification changes. Marks read the original output and the parsed events, not the error text.
- A cause in the middle of a stderr longer than 500 characters does not reach the message, as ADR 0384 states.
- A known root counts in full, with its spaces and quotes, when terminal sequences stand anywhere inside it.
- On text with no terminal sequence and no known root that holds a space or a quote, the cleanup output does not change.
- A sequence that takes a character of a path, such as an unfinished CSI prefix, leaves another path.
- Relative words after the first space of an unquoted path stay, even under a known root, because nothing marks the path end.
- A path that only a terminal sequence separates from a word can stay.
- The cleanup masks each path and secret that it masked before this decision.
- A link label that touches a file link target loses its first word.

## Alternatives

1. **Match the refusal text and set a mark.** Not taken, because the issue asks for the cause in the error only.
2. **Add stderr to every failed Copilot error.** Not taken, because a `session.error` message already names the cause.
3. **Use `util.stripVTControlCharacters`.** Not taken, because its Node.js 24.11.0 and 26.0.0 pattern keeps a hyperlink target that holds a space.
4. **Mask the words after a root when a later word holds a separator.** Not taken, because it removes cause text such as a model name with a slash.
5. **Replace every known root as literal text.** Not taken, because a short root matches inside ordinary text, such as `/app` in the model ID `vendor/app`.
6. **Require a path start in front of a literal root.** Not taken, because a root after an option prefix, such as `-I`, then stays unmasked.
7. **Mask only after the removal.** Not taken, because a removed sequence can take the start of a path with it.
8. **Mask the raw text, remove the sequences, and mask again.** Not taken, because a raw mark can cover the prefix of a split root. The second pass then finds no whole root.
9. **Return match ranges from the secret redactor.** Not taken, because each of its rounds reads the result of the round before. The replacement report is enough for the index map.

## Authors

Andro Marces

## Links

- [Issue #2762: Show the stderr cause of a Copilot turn that ends with no session error](https://github.com/andromarces/agent-loops/issues/2762)
- [Pull request #2769](https://github.com/andromarces/agent-loops/pull/2769)
- [ADR 0372: Mark an unavailable Copilot model and bound the failed turn error](0372-mark-an-unavailable-copilot-model-and-bound-the-error.md)
- [ADR 0384: Bound the error text of a failed Claude or Antigravity turn](0384-bound-the-error-text-of-failed-claude-and-antigravity-turns.md)
- [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md)
- [Implementation: Copilot adapter](../src/agents/copilot.mjs)
- [Implementation: shared terminal cleanup](../src/agents/shared.mjs)
- [Tests: Copilot adapter](../tests/agents/copilot.test.mjs)
- [Tests: shared helpers](../tests/agents/shared.test.mjs)
- [ADR Index](README.md)
