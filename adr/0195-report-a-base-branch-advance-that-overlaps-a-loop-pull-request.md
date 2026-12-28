# 0195. Report a base-branch advance that overlaps a loop's pull request

## Status

partially-superseded

Partially superseded by [ADR 0393: Print a compact batch status by default](0393-print-a-compact-batch-status-by-default.md).
The replaced part is decision 4's sentence on `overlappingPaths` output.
Default `batch status` bounds `baseAdvanced.overlappingPaths` to 20 entries and adds `overlappingPathsTotal`.
`--full` prints the stored list.
Every other decision, consequence, and alternative stays in force.

## Superseded by

[adr/0393-print-a-compact-batch-status-by-default.md](0393-print-a-compact-batch-status-by-default.md)
partially supersedes this ADR. The replaced part is decision 4's sentence on `overlappingPaths`
output. Default `batch status` bounds `baseAdvanced.overlappingPaths` to 20 entries and adds
`overlappingPathsTotal`. `--full` prints the stored list. Every other decision, consequence, and
alternative stays in force.

## Date

2026-12-03

## Context

`overlapGroups` compares only the pull requests of one batch. A pull request outside the batch can
merge into the base branch while a loop runs and change the same files. The loop's reviewer then
accepts a head built on the old base, and the batch summary gives no signal that the reviewed state
differs from the state that the merge produces.

The runtime already reports `mainWorkTreeFastForward` for the local checkout, but that field covers
the local main work tree, not the remote base, and it does not name the overlapping files.

## Decision

1. `batch status` computes the base advance live for each loop that holds an open pull request. It
   stores nothing in the loop record or the checkpoint, and it still writes nothing.
2. A loop with no pull request number, or whose pull request is not open, makes no base read. The
   pull request comes from `pr`, else `prUndeclared`.
3. For an open pull request, the read takes the pull request state, base branch, and head from the
   REST pulls endpoint on the batch repository host, the base branch head, and the merge base of the
   head with the base branch head through the GitHub compare endpoint.
4. A loop whose base did not advance reports no `baseAdvanced` field. An advanced base reports
   `baseAdvanced` with `from`, the merge base, `to`, the base branch head, and `overlappingPaths`.
5. The base advance file list and the pull request file list must each be proved complete before an
   overlap is reported. The pull request list reuses the complete paged read of the overlap report
   ([adr/0176-report-batch-pull-requests-that-change-the-same-files.md](0176-report-batch-pull-requests-that-change-the-same-files.md),
   [adr/0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md](0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md)).
6. The compare endpoint returns at most 300 changed files and pages only the commits. The base
   advance read reports a failure for that loop when the read fails, the list reaches the 300-file
   cap, it repeats a path, an entry names no path, the head or base changes between reads, or a
   compare reply names no merge base or names another range or merge base. It never reports an
   empty overlap for an unprovable list.
7. The new pull request state, base-head, and compare reads are REST reads pinned to the batch
   repository host, and every pager `Link` target is judged against that same host. The reused PR
   file-list proof keeps the read of the overlap report
   ([adr/0176-report-batch-pull-requests-that-change-the-same-files.md](0176-report-batch-pull-requests-that-change-the-same-files.md),
   [adr/0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md](0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md)),
   and its metadata read follows the gh repository resolution.
8. A shared path names the loop as needing combined validation in `batch status` output. A failed
   read reports the failure for that loop, and the other loops and fields still print. A failed
   repository lookup is retried for the next loop.
9. The report changes no other batch behavior, and it pushes, merges, and tests nothing.

## Consequences

- The owner sees which loops need combined validation before merging, in `batch status`.
- A base advance that happens after a loop finishes is still reported, because the read is live.
- A failed or unprovable read costs one loop field and leaves the rest of the status view intact.
- `batch status` makes network reads for the first time, but only for a loop that holds an open pull
  request.

## Alternatives

1. **Store the base advance at loop finish.** Rejected. It misses an advance between the finish and
   the merge, which is the case the owner decision names.
2. **Compare only the pull request file list against the whole base branch.** Rejected. A path that
   the base already changed before the branch point is no advance, and comparing the merge base to
   the base head names only the advance.
3. **Treat a list at the 300-file cap as complete.** Rejected. The endpoint may have stopped at the
   cap, so the list cannot prove that no file is missing.
4. **Fail `batch status` on a failed read.** Rejected. The status view still has every stored loop
   field to print, and one failed read is not a reason to hide them.

## Links

- [Issue #2140: Report base-branch advances that overlap a loop's pull request](https://github.com/andromarces/agent-loops/issues/2140)
- [PR #2152: Report base-branch advances that overlap a loop's pull request](https://github.com/andromarces/agent-loops/pull/2152)
- [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md)
- [ADR 0177: Read the undeclared pull request in the batch overlap report](0177-read-the-undeclared-pull-request-in-the-batch-overlap-report.md)
- [Implementation: changed-file groups and base advance](../src/batch/overlap.mjs)
- [Implementation: batch status](../src/batch/status.mjs)
- [Tests: batch status](../tests/batch/status.test.mjs)
- [ADR Index](README.md)
