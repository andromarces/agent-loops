# 0208. Hold a machine-wide lock for one issue or pull request body

## Status

partially-superseded

Decision 7's prompt rule for the line compare and shared-body prompt is superseded by [ADR 0260](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md).
The body edit names the `body-diff` CLI subcommand and renders only for a PR run or an issue task.
Decision 8's restore rule is superseded by [ADR 0237](0237-check-the-re-read-before-a-body-lock-restore.md).
The restore runs only after a re-read that passes the same exit-status and non-empty check as the first read.
Decision 7's scratch-script and rendered read-write-read rule is superseded by [ADR 0388](0388-add-read-and-replace-forms-to-body-lock.md).
The fallback read-write-read rule stays in force, and every other decision, consequence, and alternative stays in force.

Superseded by [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 1 and decision 7. A `--worker-no-shell` worker takes no body lock. Its prompt and parent prompt carry the short no-lock form in place of the lock steps. Every other part stays in force.

## Superseded by

[ADR 0237: Check the re-read before a body-lock restore](0237-check-the-re-read-before-a-body-lock-restore.md) partially supersedes this ADR. The replaced part is decision 8's restore rule. Every other decision, consequence, and alternative stays in force.

[ADR 0260: Deduplicate, move, and gate the worker body-edit rules](0260-deduplicate-move-and-gate-the-worker-body-edit-rules.md) partially supersedes this ADR. The replaced part is decision 7's prompt rule for the line compare and the shared-body prompt. Every other decision, consequence, and alternative stays in force.

[ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md) partially supersedes this ADR. The replaced part is decision 7's scratch-script and rendered read-write-read rule. The lock, the fallback read-write-read rule, and every other decision stay in force.

## Date

2026-12-08

## Context

Concurrent loops of one batch edit one shared issue body, such as the
`Verification checklist: live runs` issue (#2185). The earlier rule read the body to a file right
before the write, compared it with the edited file, wrote it, and read it back. The re-read caught a
lost update after it happened and a later worker turn restored the lost items. It prevents no loss,
and a write that falls between another loop's two reads stays unseen.

The repository already has an exclusive lock file with an owner record and stale-owner recovery
(`src/lib/state-lock.mjs`, ADR 0020), a machine-wide wait loop with a bound
(`src/lib/test-slot.mjs`, ADR 0039), and a wrapper that runs one command with the command's exit
code (`agent-loop test-slot`, ADRs 0040 and 0044). A body lock needs the same pieces, keyed by
repository and number instead of a slot table.

## Decision

1. **Machine-wide lock per body.** One lock file per repository and number, under
   `<os tmpdir>/agent-loops/body-locks`. The parent pins `AGENT_LOOP_BODY_LOCKS_ROOT` to the
   absolute body-lock root before any turn directory exists, whether the override is unset,
   relative, or absolute. A relative override resolves against the parent's `<os tmpdir>`, so a
   child turn inherits one absolute value and never resolves it against its own temporary
   directory. The file name is a SHA-256 of the lowercased repository and the number, so any
   repository or number length stays a safe file name and `Owner/Repo` takes the lock of
   `owner/repo`, as GitHub treats them as one repository. Every loop of a batch on one machine
   resolves the same root and takes the same lock, so the scope is a superset of one batch.
2. **Subcommand.** `agent-loop body-lock --repo <owner>/<repo> --number <n> [--wait <seconds>] -- <command>`
   waits for the lock, runs one command while it holds the lock, releases it, and exits with the
   command's code. It keeps the two command forms of `test-slot` (ADR 0104): one argument after
   `--` is a shell string in the platform shell, and two or more form an argument vector spawned
   without a shell. `--repo` and `--number` are required.
3. **Wait bound.** 300 seconds, from `--wait` or `AGENT_LOOP_BODY_LOCK_WAIT`. A flag wins over its
   environment value, which is read only when the flag is absent; an empty value counts as unset,
   and an invalid one is a usage error. The value is a bound, not an exact maximum: no attempt
   starts at or after the bound, one attempt in progress can finish past it, and the command never
   runs after a timeout. A lock won at or after the bound is freed unused. The bound stays below
   the shell-tool bound of a worker turn. `--wait 0` is one attempt with no bound check.
4. **Exit codes.** The command's code, 128 plus the signal number for a command ended by a signal,
   64 for a usage error, 75 at the wait bound with no command run, 130 or 143 for SIGINT or SIGTERM
   at the wrapper, and 1 for any other wrapper failure. These follow `test-slot` (ADR 0039).
5. **Reuse.** The lock file, owner record, stale-owner recovery, and orphan-claim cleanup are
   `tryStateLock` of `state-lock.mjs`, and the release is `releaseOwnedLock` with the acquisition
   nonce, so a holder that lost the lock never removes one that another owner retook. The wait
   loop polls with a bounded deadline as `acquireSlot` does, and the command runs through
   `execBounded` with the signal handling of `test-slot-cli.mjs`. `test-slot` behavior and its
   tests are unchanged.
6. **Logs.** Acquire, wait, release, command start, and command end are `info` lines. A stale-lock
   reclaim is the `warn` line of `state-lock.mjs`, with the noun `body`. A failed acquisition, a
   command that did not start, and the wait timeout are `error` lines. Every line goes to stderr,
   and no line holds the command text.
7. **Prompt and reference rule.** The worker prompt tells the worker to run its read to a file,
   edit, line compare, write, and re-read inside one body-lock call, for example a scratch script
   outside the repository. It names the Node binary and CLI script of the run, never a bare
   `agent-loop body-lock` that needs `agent-loop` on PATH; a CLI path that cannot be quoted leaves
   the read-write-read rule with the restore, and states that no lock is taken. The orchestrator
   instructions and `docs/orchestrator/shared-tracking-artifacts.md` say the same.
8. **Documented limit and restore.** The lock removes the race only between writers on the same
   machine that take it. A human edit, or an edit from another machine, takes no lock and still
   races, so after the write the worker restores any item that the first read held and the re-read
   lacks. A command that calls `body-lock` again for the same body waits for the lock that its own
   outer call holds.

## Consequences

- Concurrent loops of one batch cannot drop each other's lines from one issue or pull request body
  when every writer takes the lock. That race needs no restore turn; the restore rule stays for a
  human edit or a writer that takes no lock.
- A lock left by a dead process is reclaimed, so a crashed loop does not block the batch.
- A worker that waits on a stuck holder delays its edit until the wait bound, and then reports
  exit 75 as unresolved. One attempt in progress can finish after that bound.
- The lock directory is machine-wide and not per user. Where the OS temp directory is shared
  between users, as `/tmp` on Linux, `AGENT_LOOP_BODY_LOCKS_ROOT` must name a directory per user,
  as the test-slot root does.
- The prompt rule is advisory: a worker that skips the wrapper writes under no lock.

## Live probe (2026-12-27)

On Windows, three concurrent batch workers each added a line to one shared issue body through `body-lock`, and every line stayed with no restore turn. See the [record in ADR 0234](0234-trace-each-body-lock-event-in-a-log-under-the-lock-root.md#live-probe-2026-12-27) (issue #710).

## Alternatives

1. **Assign each shared body to one owner and fold in the other loops' items from comments.** This
   was rejected by the orchestrator for issue #2185. It adds orchestration steps and needs no
   runtime code that a test can cover, and a comment can still be missed by its owner.
2. **A batch-scoped lock.** Not taken. A machine-wide lock keyed by repository and number already
   covers every loop of a batch, and needs no batch id in the key. Two batches on one machine that
   edit one body are then safe too.
3. **A new lock primitive.** Not taken. `state-lock.mjs` already covers atomic create, owner
   record, and stale recovery on every platform.
4. **Depend on the re-read to restore a lost item.** Not taken. It detects a loss after the write
   and cannot see a write that falls between another loop's reads.

## Authors

Andro Marces

## Links

- [Issue #2185](https://github.com/andromarces/agent-loops/issues/2185)
- [Pull request #2189](https://github.com/andromarces/agent-loops/pull/2189)
- [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0039: Gate full-suite test runs with a machine-wide test slot](0039-machine-wide-test-slot.md)
- [ADR 0040: Run the test command in a test slot and route child full suites through the wrapper](0040-run-the-test-command-in-a-test-slot.md)
- [ADR 0044: Route a targeted run through the test slot while any slot is held](0044-route-a-targeted-run-through-the-test-slot-while-a-slot-is-held.md)
- [ADR 0104: Accept a test-slot command as an argument vector](0104-accept-a-test-slot-command-as-an-argument-vector.md)
- Implementation:
  - Source: `holdBodyLock` and `bodyLockFile` in `src/lib/body-lock.mjs`
  - Source: `runBodyLock` in `src/lib/body-lock-cli.mjs`
  - Source: `bodyLockRule` in `src/prompts/rules.mjs`
  - Reference: `docs/reference/body-lock.md`
- [ADR Index](README.md)
