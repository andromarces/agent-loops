# 0238. Add an append mode to body-lock

## Status

partially-superseded

Superseded by [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) in part: decision 7's rule that the resumed worker prompt states the append form. Full turns and the rule copies keep it, and every other decision stays in force except the parts superseded by ADR 0271.

Decision 7's rule that every render path carries the body-edit rules is superseded by
[ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md). The body-edit rules now
render only for a PR run or an issue task. The duplicate restore copy is removed. Every other
decision, consequence, and alternative stays in force except the parts superseded by
[ADR 0271](0271-add-a-file-input-to-the-body-lock-append-form.md).

Superseded by [ADR 0271](0271-add-a-file-input-to-the-body-lock-append-form.md) in part. The
replaced parts are Alternative 2 and decision 1's only-line-input rule. Decision 7's rule is
replaced as far as it renders that form alone. No consequence bullet states the only-line-input
rule, so every consequence stays in force as scoped here. Every other decision, consequence,
and alternative stays in force. The exception is the parts of decision 7 already superseded by
ADR 0256 and ADR 0260.

Partially superseded by [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 7's worker-prompt and parent-prompt placement of the append form and body-edit rules. A no-shell worker prompt omits the append form and the lock, read, write, edit, and diff rules. It carries the short no-lock rule, the diff check, and task-issue protection. A no-shell parent prompt uses the short no-lock form. Every other part stays in force.
Partially superseded by [ADR 0388](0388-add-read-and-replace-forms-to-body-lock.md) in decision 7's
rule that an edit that is not append-only keeps the read-write-read rule. The append form and every
other decision stay in force.

## Superseded by

[ADR 0256: Send a delta on resumed worker and reviewer turns](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) partially supersedes this ADR. The replaced part is decision 7's rule that the resumed worker prompt states the append form.

[ADR 0260: Deduplicate, move, and gate the worker body-edit rules](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md) partially supersedes this ADR. The replaced part is decision 7's rule that every render path carries the body-edit rules. Every other decision, consequence, and alternative stays in force except the parts superseded by ADR 0271.

[ADR 0271: Add a file input to the body-lock append form](0271-add-a-file-input-to-the-body-lock-append-form.md) partially supersedes this ADR. The replaced parts are Alternative 2 and decision 1's only-line-input rule. Decision 7's rule is replaced as far as it renders that form alone. Every other decision, consequence, and alternative stays in force except the parts of decision 7 already superseded by ADR 0256 and ADR 0260.

[ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md) partially supersedes this ADR. The replaced part is decision 7's rule that an edit that is not append-only keeps the read-write-read rule. The append form and every other decision stay in force.

## Supersedes

This ADR partially supersedes
[ADR 0237: Check the re-read before a body-lock restore](0237-check-the-re-read-before-a-body-lock-restore.md)
for append-only edits. The replaced parts are decision 5's rule that a built-in append mode stays
out of scope, Alternative 2, and the append-mode part of ADR 0237's known-limit consequence and of
its unchanged-read consequence. Decision 5's rule that the referenced issue asks to consider it,
and that this change fixes the restore rule instead, stays in force, and so does the restore rule
of decisions 1 to 4 for every other edit. Every other decision, consequence, and alternative of
ADR 0237 stays in force.

## Date

2026-12-11

## Context

A worker that edits one shared issue or pull request body runs the whole edit inside one body-lock
call (ADR 0208). ADR 0237 added the rule that a restore runs only after a re-read that passes the
same exit-status and non-empty check as the first read, so a failed or empty re-read cannot re-add
every item. A worker still hand-writes that logic in a scratch script: read to a file, edit, line
compare, write, re-read, check the re-read, and restore a missing item. Each step can be written
wrong, and ADR 0237 keeps a known limit for a non-empty partial re-read that exits 0 on the command
form. The append mode reads the body as JSON for both reads. A truncated or failed first read makes
no edit. A truncated or failed re-read follows the one append write that already ran and stops every
further write.

An append-only edit does not need the line compare or a rewritten body. The CLI can read the body,
append the given lines, write, re-read, verify, and restore a missing line in one command, so no
worker script holds the restore logic.

## Decision

1. **Append form.** `agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] --append <line> [--append <line> ...] [--kind issue|pr]` selects the append form. Each `--append` takes one line, and a value with a line break, an empty value, or another body-lock option is refused. `--kind` defaults to `issue`; `pr` reads and writes a pull request body. The append form takes no command after `--`, and a bad or missing argument is refused before any read or write. _The only-line-input part is superseded by [ADR 0271](0271-add-a-file-input-to-the-body-lock-append-form.md)._
2. **Same lock.** The append form runs inside the same machine-wide lock of that repository and number as the command form, and covers an issue body and a pull request body.
3. **JSON read.** The body is read as JSON with `gh issue view <n> --repo <owner>/<repo> --json body`, or `gh pr view` for a pull request, and `.body` is taken from the parsed reply. A truncated or failed first read makes no edit. A truncated or failed re-read follows the one append write that already ran and stops every further write.
4. **Append only missing lines.** Only a line that the body does not already hold is appended, so a retry adds no duplicate. When every given line is present, the command writes nothing and makes no `gh ... edit` call. Lines are compared with the line ending removed. A body that uses CRLF keeps CRLF, and each appended line uses the body's own line ending.
5. **Write, re-read, verify, restore.** The command writes with `--body-file` and re-reads the same way as the first read. A re-read that exits nonzero, is empty, or does not parse is a failed re-read: the one append write that already ran can stay, it restores nothing, writes nothing more, and reports the failure. After a valid re-read, the command verifies that every line of the first read and every appended line is present. It restores only the missing lines from that valid re-read, and it reports each missing line and the final outcome. A missing line of the first read is reported by its line number, so no body text beyond the caller's own line text reaches a log line.
6. **Exit codes and logs.** The exit codes and messages follow the body-lock conventions. Start, success, failure, and each unexpected state are logged at the operational boundary with the existing logger levels. A cancel at any phase, including the body-file preparation, exits 130, starts no further call, and logs no success; a write that already ran can stay. No log line holds a token or a body byte beyond the line text that the caller passed.
7. **Prompt and reference rule.** The worker rule points an append-only edit at the append form. An edit that is not append-only keeps the read-write-read rule with its restore. Every render path carries the rule: the first-turn and resumed worker prompts, both branches of `bodyLockRule`, the orchestrator prompt, and the body-lock reference. _As far as it renders the `--append <line>` form alone, superseded by [ADR 0271](0271-add-a-file-input-to-the-body-lock-append-form.md)._
8. **The command form is unchanged.** The existing `body-lock -- <command>` form keeps its behavior. The append logic lives in the new form only.

## Consequences

- A worker no longer writes the read, write, re-read, and restore steps of an append-only edit in a scratch script.
- A retry of an append adds no duplicate line.
- The existing command form and its tests are unchanged.
- **Known limit (command form):** a non-empty partial re-read that exits 0 passes the check, as ADR 0237 states. A cut read that leaves bytes in the file is not detected, so the restore can still re-add a line that the body holds. The append mode reads the body as JSON for both reads: a truncated or failed first read makes no edit, and a truncated or failed re-read follows the one append write that already ran and stops every further write.
- A cancel at any phase, including the body-file preparation, exits 130, starts no further call, and logs no success. A write that already ran can stay.
- The lock covers only writers on this machine that take it. A human edit or an edit from another machine still races.

## Live probe (2026-12-27)

In a live headless batch, each of three workers ran the rendered append form for a shared issue-body edit, and every line stayed. See the [record in ADR 0234](0234-trace-each-body-lock-event-in-a-log-under-the-lock-root.md#live-probe-2026-12-27) (issue #710).

## Alternatives

1. **Keep the append steps in a worker script.** Not taken. It is the defect this ADR fixes: each worker writes the same restore logic, and one step can be wrong.
2. **Read the appended lines from a file.** Not taken. One line per `--append` keeps the appended text explicit, and a file adds a second read and a path rule. _Superseded by [ADR 0271](0271-add-a-file-input-to-the-body-lock-append-form.md)._
3. **Skip the verification and restore in the CLI.** Not taken. Another writer can still drop a line, and the CLI is the one place that already holds the lock and the re-read.

## Authors

Andro Marces

## Links

- [Issue #2280: Add an append mode to body-lock that reads, appends, writes, and verifies in the CLI](https://github.com/andromarces/agent-loops/issues/2280)
- [Pull request #2283: Add an append mode to body-lock](https://github.com/andromarces/agent-loops/pull/2283)
- [ADR 0237: Check the re-read before a body-lock restore](0237-check-the-re-read-before-a-body-lock-restore.md)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- Implementation:
  - Source: `appendSharedBody` and `parseBodyLockArgs` in `src/lib/body-lock-cli.mjs`
  - Source: `bodyLockRule` in `src/prompts/rules.mjs`
  - Source: `bodyRestoreRule` in `src/prompts/worker.mjs` and the shared issue-body rule in `src/prompts/orchestrator.mjs`
  - Docs: `docs/reference/body-lock.md`, `docs/orchestrator/shared-tracking-artifacts.md`, and `docs/orchestrator-instructions.md`
  - Tests: `tests/lib/body-lock-cli.test.mjs`, `tests/prompts/worker.test.mjs`, `tests/prompts/orchestrator.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
