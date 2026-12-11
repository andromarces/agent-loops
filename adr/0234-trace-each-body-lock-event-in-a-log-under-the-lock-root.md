# 0234. Trace each body-lock event in a log under the lock root

## Status

accepted

## Date

2026-12-11

## Context

A batch run on macOS had three loops edit one issue body within 90 seconds. Each loop reported that its whole read, edit, compare, write, and re-read ran inside one `agent-loop body-lock` call. Even so, one write was based on a body read made before another writer's write, and a later re-read found a duplicate of an old line and needed a repair. Under a lock that covers the read and the write, that outcome needs either a writer outside the lock or a lock that did not exclude a second holder. The run left no record that could tell which. Issue #2268 asks for a trace of each acquisition and release.

The lock is one file per repository and number under the body-lock root, and its owner record holds a pid, a start time, and a nonce (ADR 0208). The lock root is pinned for every work tree and child turn of one machine, and a live owner is not taken over, so a stale removal or a release that another owner refuses is the code path that a later trace must show. `state-lock.mjs` already writes a `warn` line for a stale removal, and `body-lock.mjs` writes an `info` line for an acquisition, a release, and a wait. A log line from one writer cannot be correlated with the body edits of another writer after the run, because the transcripts of concurrent loops are separate and the warn line names no repository, number, or nonce.

## Decision

1. **Event log under the body-lock root.** `body-lock` appends one JSON line per event to `body-lock-events.log` in the directory that `bodyLocksRoot()` returns. The events are `acquired`, `released`, `release-refused`, `stale-owner-removed`, and `wait-bound-reached`.
2. **Fields.** Each line holds the ISO time, the event, the repository, the number, the pid, the process start time, and the lock nonce. An event with no held lock, such as a wait bound, holds a null nonce. A stale-owner removal holds the removed owner's pid, start time, and nonce, and an unparseable owner holds nulls. A line holds no body text, no command text, and no environment value.
3. **Holder identity.** The log holds only an identity that the runtime already sets for a child turn. The runtime sets no batch, loop, turn, or role variable for a worker child turn, so the log does not invent one and records the pid, start time, and nonce alone. The batch record maps those values to a loop and turn.
4. **Log order matches lock order.** The `acquired` line is written after the lock is taken. The `released` line is written after the guarded removal confirms this acquisition's owner record and before the lock file is removed, so a new holder's `acquired` line never precedes the previous holder's `released` line for one body. A `release-refused` line replaces the `released` line when another owner holds the lock.
5. **Best effort.** A failed log write warns and never fails, refuses, or delays a lock or its command. The writer is synchronous inside the acquisition and release path, and it returns after a warning on any failure.
6. **Size bound.** The file rotates once to `body-lock-events.log.1` when it reaches 1 MiB, so the log cannot grow without limit. A failed rotation is a failed write, which warns and skips that line.
7. **No lock behavior change.** The lock file, owner record, stale recovery, wait bound, exit codes, and command execution are unchanged. `tryStateLock` gains an optional stale-owner callback, and `releaseOwnedLock` gains an optional pre-removal callback and returns whether the removal happened, which is what its existing contract already states.
8. **Docs.** The `body-lock` help and `docs/reference/body-lock.md` state the log location, format, events, field set, order rule, rotation, and best-effort rule.

## Consequences

- A later clash is traceable. If the log shows two writers with no overlap, with one acquisition after the other's release, then the writer that read before the other's write ran its read outside the lock, and the advisory rule is at fault. If the log shows a `stale-owner-removed` or a `release-refused` line at the clash time, or an acquired line that overlaps another holder's interval, the lock is at fault, and the pid and start time name the holder.
- A loop that never takes the lock leaves no line, so a missing line is itself evidence.
- The synchronous append is a few hundred microseconds on a local file. A failed write costs one warning line and one skipped event.
- The log is machine-wide, like the lock root. On a host where the OS temporary directory is shared between users, every user writes the same log and reads every user's repository names and numbers. The lock files already share that root, and the repository rules require a per-user root where the temporary directory is shared.
- The log holds no body or command text, so a trace can be shared without the content of a private body.

## Alternatives

1. **Write the event to the batch loop transcript.** Not taken. The transcript of a loop holds the events of that loop only, so correlating two loops needs a join after the run, and a body-lock call started by hand has no transcript.
2. **Keep the existing log lines only.** Not taken. They name no repository, number, or nonce, and the stale-removal warning is the only shared line, so a clash cannot be attributed.
3. **Trace the whole command line.** Not taken. It can hold body text and secrets, and the event identity does not need it.
4. **Leave the log unbounded.** Not taken. A machine-wide file that every body edit appends to grows without limit.

## Authors

Andro Marces

## Links

- [Issue #2268](https://github.com/andromarces/agent-loops/issues/2268)
- [Pull request #2269](https://github.com/andromarces/agent-loops/pull/2269)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- Implementation:
  - Source: `holdBodyLock` in `src/lib/body-lock.mjs`
  - Source: `recordBodyLockEvent` in `src/lib/body-lock-log.mjs`
  - Source: `releaseOwnedLock` and `tryStateLock` in `src/lib/state-lock.mjs`
  - Reference: `docs/reference/body-lock.md`
- [ADR Index](README.md)
