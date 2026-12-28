# 0202. Report file overlap between concurrent interactive role runs

## Status

partially-superseded

Partially superseded by [ADR 0391: Limit the size of each input that enters a prompt or an envelope](0391-limit-inputs-that-enter-a-prompt-or-envelope.md). Decision 6's group paths are capped at 20 with `pathsCount` when cut. The batch overlap report stays unchanged. Every other decision stays in force.

## Date

2026-12-05

## Context

The batch reports the pull requests that change the same files
([ADR 0176](0176-report-batch-pull-requests-that-change-the-same-files.md)) and can trial-merge
each group ([ADR 0191](0191-trial-merge-and-test-each-batch-overlap-group.md),
[ADR 0198](0198-trial-merge-every-batch-pull-request-as-one-opt-in-group.md)).
Interactive `role` runs that one parent drives at the same time in one repository get no such
report. The "Several runs at once" section of the orchestrator instructions covers dispatch order,
test slots, and shared issue bodies, and says nothing about the run heads.

A 3-run `work-first` set on 2026-12-04 finished with a reviewer accept, `headCompare: verified`,
and green CI on each pull request. Two pull requests changed the same tool description string and
its pinned test, so a merge of all three heads had text conflicts in three files. One run also
moved a tab name into a guarded list, while another run's new tests used that name as an unguarded
fixture, so the combined branch failed one test. Every pull request passed alone
([issue #2169](https://github.com/andromarces/agent-loops/issues/2169)).

## Decision

1. `agent-loop role overlap --cwd <work tree> --cwd <work tree> ... [--base <ref>]` is a
   read-only role subcommand. It needs two or more `--cwd`, and fewer is a usage error. It accepts
   only `--cwd`, `--base`, `--verbose`, and `--help`; `--parent-session` and every other flag
   are refused. It needs no init, reads no run state or lock, and merges, combines, tests, and
   writes nothing.
2. Each `--cwd` takes the realpath of its `git rev-parse --show-toplevel` as its identity. Two
   spellings of one work tree, such as its 8.3 short path, its macOS `/var` path, or a
   subdirectory, are one entry and never form a group with each other. The envelope names that
   entry by the first `--cwd` spelling.
3. For each work tree, the read runs from the toplevel with `--no-relative`, `--no-renames`, and
   `--ignore-submodules=none`, so a user's diff config cannot drop or rename a path: a subdirectory
   `--cwd` reports the same paths, a rename keeps its old path, and a submodule update stays
   visible. It takes the merge base of `HEAD` with the base branch that the runs share, then lists
   the paths changed from that merge base to `HEAD`. It compares the committed head only, so an
   uncommitted change is not read.
4. The default base is `refs/remotes/origin/HEAD`, with no guessed branch. A work tree where that
   ref does not resolve logs a warning that names it and suggests `--base`, and is reported as
   unknown. `--base` names a branch, tag, or commit. The ref is resolved to a commit SHA in each
   work tree before any changed-file read, and different SHAs log a warning and report every work
   tree as unknown, so no read compares against different bases.
5. The command reuses the batch grouping, `groupEntries` in `src/batch/overlap.mjs`
   ([ADR 0176](0176-report-batch-pull-requests-that-change-the-same-files.md)). The batch output,
   group order, member order, and path order stay equal to main; the new caller keys the members by
   the work tree index and maps each index back to its `--cwd` string.
6. One JSON envelope on stdout holds each group as `{cwds, paths}` and the work trees whose read
   failed as `unknown`. A group holds the work trees that share at least one path and every path
   that at least two of them change; a chain of shared paths joins one group. The report exits 0.
7. Every Git read runs with `GIT_NO_LAZY_FETCH=1`, so a partial clone fetches nothing and a
   missing object fails the read. A failed read, such as a directory that is not a Git work tree, a
   missing base ref, a missing object, or no merge base, logs one warning that names the work tree
   and lists it in `unknown`. It never reads as no overlap. The readable work trees still report
   their groups.
   - `GIT_NO_LAZY_FETCH` needs Git >= 2.45. Older Git ignores it and can lazy-fetch a missing
     object in a partial clone.
8. The "Several runs at once" section of the orchestrator instructions adds one rule: before the
   last `finish` of concurrent runs in one repository, run the check with every run's work tree,
   and name each group under `open` in the finish summary as needing combined validation, and each
   unknown work tree too.
9. The headless orchestrator prompt is unchanged, because a headless parent drives one run.

## Consequences

- The parent sees which concurrent run heads need combined validation before the last finish,
  without a merge or test.
- A work tree with an unreadable changed-file list is named as unknown, so a partial report cannot
  hide the gap.
- The command starts bounded Git subprocesses per work tree and no network read, merge, or write.
- A run whose work is not committed at its head reports only committed changes. A parent that wants
  an uncommitted change in the report must commit it first.

## Alternatives

1. **A flag on `finish`.** Rejected. The last finish belongs to one run, and the check needs every
   run's work tree. A flag also mixes a report into a state change.
2. **Read the pull requests instead of the work trees.** Rejected. An interactive run can end
   before it pushes, and the local head is the reviewed state.
3. **Merge and test each group, as the batch trial merge does.** Rejected. The command reports
   only; combined validation stays with the parent or owner.
4. **Report an unreadable work tree as no overlap.** Rejected. That reads as proof that no path is
   shared.

## Links

- [Issue #2169: Report file overlap between concurrent interactive role runs](https://github.com/andromarces/agent-loops/issues/2169)
- [PR #2171: Report file overlap between concurrent interactive role runs](https://github.com/andromarces/agent-loops/pull/2171)
- [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md)
- [ADR 0191: Trial-merge and test each batch overlap group](0191-trial-merge-and-test-each-batch-overlap-group.md)
- [ADR 0195: Report a base-branch advance that overlaps a loop's pull request](0195-report-a-base-branch-advance-that-overlaps-a-loop-pull-request.md)
- [ADR 0198: Trial-merge every batch pull request as one opt-in group](0198-trial-merge-every-batch-pull-request-as-one-opt-in-group.md)
- [Implementation: role overlap](../src/role/overlap.mjs)
- [Implementation: batch grouping](../src/batch/overlap.mjs)
- [Tests: role overlap](../tests/role/overlap.test.mjs)
- [ADR Index](README.md)
