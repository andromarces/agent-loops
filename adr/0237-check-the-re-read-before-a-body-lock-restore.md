# 0237. Check the re-read before a body-lock restore

## Status

partially-superseded

Decision 5's rule that a built-in append mode stays out of scope, and Alternative 2, are
superseded by [ADR 0238](0238-add-an-append-mode-to-body-lock.md) for append-only edits. Decision
5's rule that the referenced issue asks to consider it, and that this change fixes the restore rule
instead, stays in force, and so does the restore rule of decisions 1 to 4 for every other edit.
The known-limit and unchanged-read consequences below are scoped to the command form, and their
append-mode part is superseded by ADR 0238. Every other decision, consequence, and alternative
stays in force.

Partially superseded by [ADR 0256](0256-send-a-delta-on-resumed-worker-and-reviewer-turns.md) in part: decision 4's rule that the resumed worker prompt states the body restore rule. Full turns and the rule copies keep it, and every other part stays in force.

Partially superseded by [ADR 0388](0388-add-read-and-replace-forms-to-body-lock.md) in the restore rule for an edit that is not append-only and the render path rule. The fallback read-write-read restore rule and every other part stay in force.

## Supersedes

This ADR partially supersedes
[ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md).
The replaced part is decision 8's rule that the body edit restores any item that the first read
held and the re-read lacks, with no check on the re-read. The restore now runs only after a re-read
that passes the same exit-status and non-empty check as the first read, and it re-adds only the
items that the first read held and that valid re-read lacks. Every other decision, consequence,
and alternative of ADR 0208 stays in force.

## Superseded by

[ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md) partially
supersedes this ADR for append-only edits. The replaced parts are decision 5's rule that a built-in
append mode stays out of scope, and Alternative 2. Decision 5's rule that the referenced issue asks
to consider it, and that this change fixes the restore rule instead, stays in force, and so do
decisions 1 to 4 for every other edit. The known-limit and unchanged-read consequences are scoped
to the command form, and their append-mode part is superseded by ADR 0238. Every other consequence
and alternative stays in force.

[ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md)
partially supersedes this ADR. The replaced parts are the restore rule for an edit that is not
append-only and the render path rule. The fallback read-write-read restore rule and every other
part stay in force.

## Date

2026-12-11

## Context

Issue #2276 reports a worker that appended one item to a shared checklist issue body inside one
body-lock call, then wrote every existing item again four seconds later. No other edit appears in
the body history around the two writes, and the worker reported that it edited the body under the
lock. The prescribed shape asks for an exit-status and non-empty check on the first
read, and none on the re-read. A failed or empty re-read therefore makes every item look missing,
and a restore written to the letter re-adds all of them.

A failed or empty re-read is also a possible explanation for the duplicate that issue #2268 read as
a lock fault. That cause is unconfirmed, and it would need no concurrent writer.

## Decision

1. **Same check on both reads.** The body edit checks the re-read the same way as the first read: a
   nonzero exit status or a 0-byte re-read file is a failed re-read. The read forms, their exit
   status, and the byte count stay as ADR 0208 and the worker prompt state them.
2. **A failed re-read stops the edit.** On a failed re-read, the worker restores nothing, writes
   nothing more, and reports the failure.
3. **A restore needs a valid re-read.** A restore runs only after a re-read that passed the check,
   and it re-adds only the items that the first read held and that valid re-read lacks. The restore
   stays because a human edit or a writer that takes no lock still races.
4. **Every render path states the rule.** The first-turn and resumed worker prompts, both branches
   of `bodyLockRule`, the headless orchestrator prompt, the interactive orchestrator section, and
   the body-lock reference carry the rule. Each copy states the behavior itself.
5. **No append mode.** A built-in append mode for `body-lock` stays out of scope.
   _Superseded for append-only edits by [ADR 0238](0238-add-an-append-mode-to-body-lock.md)._ The
   referenced issue asks to consider it, and this change fixes the restore rule instead. _In force._

## Consequences

- A failed or empty re-read stops the edit with an error and writes nothing, so it cannot re-add
  every item of a checklist body.
- A restore reaches only the items that a valid re-read lacks.
- **Known limit (command form):** a non-empty partial re-read that exits 0 passes the check. A cut
  read that leaves bytes in the file is not detected, so the restore can still re-add an item that
  the first read held. The append mode reads the body as JSON, so a truncated reply is unparseable
  and fails; that part is superseded by
  [ADR 0238](0238-add-an-append-mode-to-body-lock.md).
- For the command form, the lock and the read forms are unchanged. The append mode adds a JSON
  read; that part is superseded by
  [ADR 0238](0238-add-an-append-mode-to-body-lock.md).

## Live probe (2026-12-27)

In a live batch of three appends to one issue body, every re-read was valid, no restore ran, and no write re-added a line that the body held. The run did not reach the failed re-read path. See the [record in ADR 0234](0234-trace-each-body-lock-event-in-a-log-under-the-lock-root.md#live-probe-2026-12-27) (issue #710).

## Alternatives

1. **Retry the re-read when it is empty.** Not taken. A retry loop is more worker logic than one
   check, and it still needs the stop rule when the retry fails.
2. **Build an append mode into `body-lock`.** Out of scope.
   _Superseded for append-only edits by [ADR 0238](0238-add-an-append-mode-to-body-lock.md)._ It
   would move the edit into the CLI, which is a larger change than the restore defect needs.
3. **Drop the restore.** Not taken. A human edit or a writer that takes no lock still races, so the
   valid re-read remains the only way to notice a lost item.

## Authors

Andro Marces

## Links

- [Issue #2276: A body-lock restore step re-added every existing item of a checklist body with no other writer](https://github.com/andromarces/agent-loops/issues/2276)
- [Pull request #2278: Require a valid re-read before a shared-body restore](https://github.com/andromarces/agent-loops/pull/2278)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- Implementation:
  - Source: `bodyLockRule` in `src/prompts/rules.mjs`
  - Source: `bodyRestoreRule` in `src/prompts/worker.mjs`
  - Source: the shared issue-body rule in `src/prompts/orchestrator.mjs`
  - Docs: `docs/orchestrator/shared-tracking-artifacts.md` and `docs/reference/body-lock.md`
  - Tests: `tests/prompts/worker.test.mjs`, `tests/prompts/orchestrator.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
