# 0226. Read a batch pull request head from a temporary ref

## Status

accepted

## Date

2026-12-10

## Context

`planPrWorkTree` in `src/batch/git.mjs` fetched `refs/pull/<n>/head` in the main work tree and then
read `FETCH_HEAD`. `FETCH_HEAD` belongs to that work tree and every fetching process writes it. A
fetch between the two commands overwrites it, so the compare reads another ref's commit.

A batch `pr` item was skipped as `pr-head-moved` although its head had not moved. On macOS
(agent-loops `d8e0961e`), `batch start` with two `pr` items and `--loops 2` ran while a plain
`git pull --ff-only` ran in the same main work tree. Item `pr-167` was skipped with the frozen head
`15becd5` and the fetched head `961820c`, which was the commit of `origin/main`. Both
`refs/pull/167/head` and the head branch still named `15becd5`. Two `pr` items of one batch that
launch at the same time race on `FETCH_HEAD` in the same way.

`batch start` already fetches a pull request head without writing `FETCH_HEAD`, into a temporary
ref unique to the call ([ADR 0217](0217-reserve-the-adr-number-of-each-batch-loop.md),
[ADR 0220](0220-count-the-adr-numbers-of-fork-pull-request-heads.md)).

## Decision

1. **Fetch into a temporary ref unique to the call.** `planPrWorkTree` fetches
   `refs/pull/<n>/head` from `origin` into `refs/batch-pr-head/<pid>-<uuid>/<n>`, with
   `--no-tags`, `--refmap=`, `--no-recurse-submodules`, and `--no-write-fetch-head`, and reads
   that ref. The name holds the process id and a random identifier, so two concurrent plans never
   share it, and no other process writes it. The source ref, every skip reason, every message text,
   and every exit code stay unchanged. The fetch leaves `FETCH_HEAD` of the main work tree as the
   last other fetch left it.
2. **Remove the ref on every exit path, within a bounded wait.** The ref is deleted after a
   success, after a `pr-head-moved` skip, after a failed fetch, and after a failed read. The delete
   passes `-c core.packedRefsTimeout=5000`, so Git waits at most 5000 ms for the packed-refs lock
   instead of failing at its 1000 ms default. A delete that still fails logs one warning at warn
   level that names the leftover ref and its exit code, and changes nothing else: a valid plan
   returns its plan, a `pr-head-moved` skip stays that skip, and an original fetch or read error
   stays the error that is thrown. A cleanup error never replaces an original error.
3. **The trial merge keeps its read.** `src/batch/trial-merge.mjs` fetches and reads `FETCH_HEAD`
   inside its own detached work tree ([ADR 0191](0191-trial-merge-and-test-each-batch-overlap-group.md)).
   No other batch process fetches in that work tree, so it needs no change.

## Acceptance checks

1. A fetch that moves `FETCH_HEAD` between the pull request fetch and the head read does not change
   the head that the launch compares.
2. No temporary ref remains after a success, after a `pr-head-moved` skip, and after a failed
   fetch, when the delete succeeds.
3. A failed delete after a valid plan keeps the plan, after a `pr-head-moved` skip keeps the skip,
   and after a read error keeps the original error, and each logs one warning that names the ref
   and the exit code.
4. The `refs/pull/<n>/head` source, the `pr-head-moved` message, the other skip reasons, and the
   exit codes stay unchanged.
5. The trial merge keeps its `FETCH_HEAD` read in its own work tree.

## Consequences

- Another process that fetches in the main work tree, and a second `pr` item of the same batch,
  cannot change the commit a launch compares.
- The `FETCH_HEAD` of the main work tree is no longer overwritten by a `pr` plan.
- Each plan adds one temporary ref write and one ref delete.
- Known limit: when another Git process holds the packed-refs lock past the 5000 ms bound, the
  temporary ref remains. The plan logs one warning that names the ref and the exit code, and the
  plan outcome stays unchanged.

## Alternatives

1. **Lock `FETCH_HEAD`.** Rejected. Git has no lock for one read, and a lock would block unrelated
   fetch processes in the same work tree.
2. **Read `FETCH_HEAD` immediately after the fetch.** Rejected. The race is between two processes,
   and a shorter gap does not remove it.
3. **Fetch into the loop's work tree.** Rejected. The plan runs before the work tree is created, and
   the plan must refuse a moved head before any work-tree write.

## Authors

Andro Marces

## Links

- [Issue #2249: Read a batch pull request item's fetched head from a ref no concurrent fetch can overwrite](https://github.com/andromarces/agent-loops/issues/2249)
- [PR #2251: Read a batch pull request head from a temporary ref](https://github.com/andromarces/agent-loops/pull/2251)
- [ADR 0217: Reserve the ADR number of each batch loop](0217-reserve-the-adr-number-of-each-batch-loop.md)
- [ADR 0220: Count the ADR numbers of fork pull request heads](0220-count-the-adr-numbers-of-fork-pull-request-heads.md)
- [ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md)
- Implementation: `src/batch/git.mjs`, `docs/reference/batch.md`
- Tests: `tests/batch/git.test.mjs`
- [ADR Index](README.md)
