# 0271. Add a file input to the body-lock append form

## Status

partially-superseded

Superseded by [ADR 0321](0321-accept-an-empty-row-as-a-separator-in-a-body-lock-append-file.md) in part. The replaced part is decision 3's refusal of every empty row. In force: every other refusal of decision 3, and every other decision, consequence, and alternative.

## Superseded by

[ADR 0321: Accept an empty row as a separator in a body-lock append file](0321-accept-an-empty-row-as-a-separator-in-a-body-lock-append-file.md) partially supersedes this ADR. The replaced part is decision 3's refusal of every empty row. Every other refusal of decision 3, and every other decision, consequence, and alternative, stays in force.

## Supersedes

This ADR partially supersedes [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md). The replaced parts are Alternative 2 and decision 1's only-line-input rule. Decision 7's rule is replaced as far as it renders that form alone. No consequence bullet of ADR 0238 states the only-line-input rule. Every other decision, consequence, and alternative of ADR 0238 stays in force. The exception is the parts of decision 7 already superseded by ADR 0256 and ADR 0260.

## Date

2026-12-16

## Context

The append form of `body-lock` takes each line only as a command argument. A shell expands backticks and `$` inside a double-quoted argument before `body-lock` starts. A single-quoted line cannot hold a single quote, so a quoting rule alone cannot carry every line. Issue #2367 records a checklist line that lost its code spans in a POSIX shell.

ADR 0238 considered a file input as Alternative 2 and rejected it. At that time no shell-expansion failure was known, and one line per `--append` kept the text explicit.

## Decision

1. **File input, same append form.** `--append-file <path>` selects the append form and feeds the unchanged append path. It is accepted once, and it combines with `--append`. The `--append` lines come first, whatever the argument order. `--append <line>` stays supported, and `--append-file=<path>` works as the other inline forms do.
2. **File contract.** The file is UTF-8 text with one line per row. Rows end with LF or CRLF, and the line ending is not part of the line. One final line ending adds no row, and a leading UTF-8 byte order mark is dropped. Every row is literal text, even a row such as `--kind`.
3. **Refusals before the lock.** A repeated `--append-file`, and a missing or empty path value, is a usage error during parsing. No file is read for that call. A file failure is a usage error after parsing: a missing, unreadable, or empty file, invalid UTF-8, an empty row, or a bare carriage return. Both cases exit 64 before the lock is taken and before any `gh` call. An error message may name the path and the row number. It never prints the text of a row. _The refusal of every empty row is superseded by [ADR 0321](0321-accept-an-empty-row-as-a-separator-in-a-body-lock-append-file.md)._
4. **Worker rule.** The worker rule renders `--append-file <path>` in place of `--append <line>`. It says the worker writes UTF-8 lines, one per row, to a file outside the repository. The file-edit tool or a quoted heredoc writes that file, because a shell can expand an argument. No second append form renders. Every other clause of the rule stays in force.
5. **Help and reference.** `body-lock --help`, the top-level help, and the body-lock reference state the same contract. They name `--append-file` as the safe way to pass a line with shell characters.

## Consequences

- A line with backticks, `$`, and both quote characters reaches the body unchanged on POSIX and on Windows.
- A worker writes one scratch file for an append-only edit. A shell argument no longer carries the line.
- A bad file fails with exit 64 before the lock, so it holds no lock and calls no `gh`.
- The `--append` form stays supported.

## Alternatives

1. **State a quoting rule only.** Not taken. A single-quoted line cannot hold a single quote, so quoting alone cannot carry every line.
2. **Keep `--append` as the only input.** Not taken. ADR 0238 rejected a file input when no shell-expansion failure was known. Issue #2367 shows the failure, so this ADR reverses that alternative.

## Authors

Andro Marces

## Links

- [Issue #2367: body-lock --append lets the shell expand backticks in the appended line](https://github.com/andromarces/agent-loops/issues/2367)
- [Pull request #2372](https://github.com/andromarces/agent-loops/pull/2372)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- Implementation:
  - Source: `parseBodyLockArgs`, `readAppendFileLines`, and `appendSharedBody` in `src/lib/body-lock-cli.mjs`
  - Source: `bodyLockRule` and `BODY_LOCK_APPEND_COMMAND` in `src/prompts/rules.mjs`
  - Docs: `src/help.mjs`, `docs/reference/body-lock.md`, and `docs/orchestrator/shared-tracking-artifacts.md`
  - Tests: `tests/lib/body-lock-cli.test.mjs`, `tests/prompts/worker.test.mjs`, and `tests/prompts/rules.test.mjs`
- [ADR Index](README.md)
