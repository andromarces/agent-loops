# 0236. Name the body-lock release outcome on stderr from the outcome channel

## Status

accepted

This ADR supersedes no part of another ADR. It adds a stderr contract to the release behavior
that [ADR 0234](0234-trace-each-body-lock-event-in-a-log-under-the-lock-root.md) records in the
per-body event log and that [ADR 0208](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
defines for the lock.

## Date

2026-12-11

## Context

Issue #2273 reports two release outcomes whose stderr line disagrees with the event log that
ADR 0234 writes. When the guarded re-read after the removal cannot confirm it, for example on a
Windows sharing violation, `releaseOwnedLock` returns true and the lock file stays. The event log
writes `releasing` and no outcome line, but stderr said the lock was `released`. When the owner
record cannot be read at release, the helper returns false and the event log writes
`release-failed` with reason `owner-unreadable`, but stderr said the lock `holds another owner`.
A reader who compares stderr with the event log gets two stories for one release.

The helper return value cannot carry the outcome. It returns true for both `removed` and `kept`,
and false for both `refused` and `owner-unreadable`, because its shared callers depend on those
values. The structured outcome already reaches the body-lock caller through the optional
`onOutcome` callback that ADR 0234 added, the same channel that writes the event log.

## Decision

1. **Take the stderr outcome from the outcome channel.** The release closure of `holdBodyLock`
   keeps the status that `releaseOwnedLock` reports through `onOutcome` and writes one stderr line
   from it. The event log and its timing are unchanged.
2. **One line per outcome.**
   - `removed`: the existing `info` line `body lock for <repo>#<n> released`.
   - `kept`: a `warn` line that says the body lock was not released because the guarded re-read
     did not confirm the removal. It never reports a release.
   - `owner-unreadable`: a `warn` line that says the body lock was not released because its owner
     record could not be read. It never names another owner.
   - `refused`: the existing `warn` line that the lock holds another owner.
   - `remove-error`: the existing thrown error path. No stderr line is added to it.
   - `removed` followed by a throw: the `released` info line is written before the same error is
     rethrown, so a claim-cleanup failure does not hide a confirmed release on stderr. A throw that
     reported no `removed` outcome keeps its existing path with no `released` line.
3. **No shared helper change.** `releaseOwnedLock` and every other `state-lock.mjs` helper keep
   their return values, thrown errors, and callback contract. The batch supervisor, batch remove,
   and every other caller see no change. The new logic lives only in `src/lib/body-lock.mjs`.
4. **A helper that reports no outcome keeps its return value as the stderr outcome.** An injected
   helper that returns without calling `onOutcome` is reported as before, so the injection seam
   does not become a new failure mode.
5. **Docs state the behavior.** The `body-lock` help and `docs/reference/body-lock.md` state the
   release stderr lines and their relation to the event log outcomes.

## Consequences

- An operator who compares stderr with the event log sees one story for a release. A lock that
  stays in place is never reported as released on stderr.
- A release at the wait bound that frees an unused lock writes no stderr line, because that path
  logs no release. Only the returned `release` function reports an outcome.
- Shared callers keep their base values and errors, so batch recovery, remove-state, and test
  slots are unaffected.

## Alternatives

1. **Derive stderr from the helper return value.** Not taken. The value cannot tell `kept` from
   `removed` or `owner-unreadable` from `refused`, which is the defect that issue #2273 reports.
2. **Return the outcome from `releaseOwnedLock`.** Not taken. It changes the return value that the
   shared callers depend on.
3. **Write the stderr line inside `onOutcome`.** Not taken. The same callback also runs when a lock
   won at the wait bound is freed unused, which writes no release line today; writing there would
   add stderr output to that path.

## Authors

Andro Marces

## Links

- [Issue #2273: Body-lock stderr misnames an unconfirmed removal and an unreadable owner at release](https://github.com/andromarces/agent-loops/issues/2273)
- [Pull request #2274: Name the body-lock release outcome on stderr](https://github.com/andromarces/agent-loops/pull/2274)
- [ADR 0234: Trace each body-lock event in a per-body log beside its lock file](0234-trace-each-body-lock-event-in-a-log-under-the-lock-root.md)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- Implementation: `holdBodyLock` in `src/lib/body-lock.mjs`; documented in `docs/reference/body-lock.md` and the `body-lock` help in `src/lib/body-lock-cli.mjs`
- Tests: `tests/lib/body-lock.test.mjs`
- [ADR Index](README.md)
