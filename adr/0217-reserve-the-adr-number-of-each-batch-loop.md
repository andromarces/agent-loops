# 0217. Reserve the ADR number of each batch loop

## Status

partially-superseded

Decision 2's read of the highest ADR number on the base branch and on every remote-tracking
branch of `origin`, and acceptance check 1, are superseded by
[ADR 0220](0220-count-the-adr-numbers-of-fork-pull-request-heads.md). Consequence 3's sentence
"A pull request head in a fork is not counted." is replaced. Decision 2's assignment ordering rule
is superseded by [ADR 0294](0294-let-a-batch-skip-an-adr-number-that-an-open-issue-reserves.md).
Decision 1's ADR-only scope stays in force, and ADR 0220 records why the orchestrator rule covers
the other sequential identifiers. Decision 2's fetch, storage, and failure rules, decisions 3 to 7,
and acceptance checks 2 to 10 stay in force.

## Superseded by

[adr/0220-count-the-adr-numbers-of-fork-pull-request-heads.md](0220-count-the-adr-numbers-of-fork-pull-request-heads.md) partially supersedes this ADR. The replaced parts are decision 2's read scope and acceptance check 1. A fork pull request head is now fetched through `refs/pull/<n>/head` and counted, and the complete open pull request list is a new read. A same-repository pull request keeps the origin-branch reading.

[adr/0294-let-a-batch-skip-an-adr-number-that-an-open-issue-reserves.md](0294-let-a-batch-skip-an-adr-number-that-an-open-issue-reserves.md) partially supersedes this ADR. The replaced part is decision 2's assignment ordering rule: a batch now advances to the next number above the highest and steps over each `--skip-adr` number without raising the highest. Decision 1, decision 2's fetch, storage, and failure rules, decisions 3 to 7, and acceptance checks 2 to 10 stay in force.

## Date

2026-12-09

## Context

`agent-loop batch` runs one headless loop per item, and no loop knows which sequential
identifiers its sibling loops take. The "Sequential identifiers" rule in
`docs/orchestrator/shared-tracking-artifacts.md` asks an owner to reserve a distinct number
per run before dispatch, but the batch runtime and the batch task template did not do it. The
rule also counted only the numbers on the base branch, not the numbers that an unmerged remote
branch already uses.

On 2026-12-09 a batch of three issue loops produced two ADRs. One worker found an unmerged
remote branch that held ADR 0068 and took 0069. The other worker took 0068 and collided with
that branch. Both workers also added a row to `adr/README.md`. The trial merge reported the
conflict and skipped its tests, and the colliding loop reported no open item. The owner had to
renumber the ADR and resolve the index conflict.

[ADR 0165](0165-render-task-placeholders-in-a-per-item-task-text.md) renders a per-item task
from the same template placeholders that the batch renders at launch.
[ADR 0211](0211-name-the-github-repository-slug-in-a-batch-task-template.md) documents those
placeholders. [ADR 0121](0121-mix-issue-pull-request-and-task-items-in-one-batch.md) defines
the issue, pull request, and task item kinds and their modes.
[ADR 0204](0204-stop-one-batch-loop-or-replace-its-task.md) stores a replaced task in the loop
checkpoint and the frozen item list, so a reservation must survive that replacement.

## Decision

1. **The scope is ADR files only.** A file matches `adr/NNNN-<slug>.md` when the number is
   exactly four digits and the rest of the name is not empty. A migration, a changelog version,
   and any other sequential kind are out of scope.
2. **The reservation runs before the batch writes state.** After the repository preparation and
   before the frozen item list is written, a batch with at least one issue or task item in
   `work-first` or `review-first` fetches every origin branch into the remote-tracking refs.
   It then reads the highest ADR number on the base branch and on every remote-tracking branch
   of `origin`. Superseded by
   [ADR 0220](0220-count-the-adr-numbers-of-fork-pull-request-heads.md): an open pull request head
   from a fork is fetched through `refs/pull/<n>/head` and counted too. Its assignment rule is
   replaced by [ADR 0294](0294-let-a-batch-skip-an-adr-number-that-an-open-issue-reserves.md):
   it advances to the next number above the highest and steps over each `--skip-adr` number, in
   launch order, one number for each such item. A pull request item and a `review-only` item get none, and for a batch with no such
   item the reservation reads nothing.

   The fetch writes only `refs/remotes/origin/*`: it disables the
   configured refspec mappings, does not recurse into submodules, and leaves `FETCH_HEAD`
   unchanged. The existing batch base
   guard still refuses a repository with no `refs/remotes/origin/<base>`, so the reservation
   fetch always has an origin remote.

3. **A base branch with no ADR file reserves nothing.** The batch then adds no task text and
   reads no other ref. A base branch with at least one ADR file is the switch that enables the
   reservation. The tree paths are read in raw form, so a non-ASCII file name counts.
4. **The number is stored in the batch state.** The frozen item and the loop checkpoint hold
   `adrNumber`. `batch resume` and `batch set-task` keep it, and `batch status` shows it.
   A resume never reads the repository for a new number.
5. **The loop task carries one rule line.** The batch appends one line to the rendered task of a
   loop that holds a number. The line names the reserved number, says to use only that number
   and to add no ADR if the change does not need one, and says that a new row in
   `adr/README.md` can conflict with a sibling loop at merge and belongs under `open`. No
   task-template placeholder is added.
6. **A failed read refuses the start.** A failed fetch, ref list, or tree read exits 2 before
   any state write, store, work tree, or branch. The message names the failed read, and it holds
   no raw Git stderr and no absolute path. The batch never launches with a guessed number.
7. **The rule and the reference state the behavior.** The "Sequential identifiers" section of
   `docs/orchestrator/shared-tracking-artifacts.md` counts numbers that a remote branch or an
   open pull request already uses, states that a batch fetches origin before that read, and
   states that a batch reserves ADR numbers itself. `docs/reference/batch.md` and the
   `batch` help text state the fetch, the reservation, the stored field, and the task line.

## Acceptance checks

1. Two issue or task items in a work mode of one batch receive distinct numbers above every
   number on the base, on every remote-tracking branch of `origin`, and on every open fork pull
   request head. Superseded by
   [ADR 0220](0220-count-the-adr-numbers-of-fork-pull-request-heads.md): the fork-head part is
   new.
2. A pull request item and a `review-only` item receive no number.
3. A branch that only origin holds is counted after the batch fetches origin.
4. A configured `remote.origin.fetch` mapping never force-updates a local branch during the
   reservation fetch, the fetch does not recurse into submodules, and it leaves `FETCH_HEAD`
   unchanged.
5. A non-ASCII ADR file name counts toward the highest number.
6. A base branch with no `adr/NNNN-*.md` file reserves nothing and adds no task line.
7. A resume and a `set-task` replacement keep the stored number, and `batch status` shows it.
8. The loop task of a reserved item holds the one rule line.
9. A failed fetch, ref list, or tree read exits 2 before any state write, names the read, and
   holds no raw stderr or absolute path.
10. The orchestrator rule, the batch reference, and the help text state the behavior.

## Consequences

- Two loops of one batch cannot take the same ADR number, and neither reuses a number that the
  remote-tracking branches hold after the fetch.
- A reserved number can stay unused when its loop needs no ADR. Unused numbers are allowed, so a
  gap is acceptable.
- A batch start contacts `origin` before it reserves a number. A pull request head in a fork is
  not counted. Superseded by
  [ADR 0220](0220-count-the-adr-numbers-of-fork-pull-request-heads.md): a fork pull request head is
  fetched and counted.
- A base branch with no ADR file keeps the earlier behavior, so a repository that does not use
  ADR files pays one fetch and one tree read and gains no new task text.
- A worker still resolves the `adr/README.md` row conflict at merge, but the loop task tells it
  to name that conflict under `open`.

## Alternatives

1. **A shared claim that a worker takes before it creates the file.** Rejected. It needs a new
   claim protocol, and a worker that never creates an ADR leaves no collision to prevent.
2. **Serialize the ADR creation across loops.** Rejected. It delays every loop for a file that
   most loops do not create.
3. **Read only the base branch.** Rejected by issue #2209. An unmerged remote branch already
   holds a number that the base does not.
4. **Read only the local remote-tracking refs.** Rejected. A branch that only origin holds then
   escapes the count, and a fresh batch can reserve below an origin branch's number.
5. **Forward the Git stderr on a failed read.** Rejected. A Git message can carry an absolute
   machine path, so the refusal names only the failed read and its exit code.
6. **Reserve through a new task-template placeholder.** Rejected. The template is user text, and
   the rule belongs beside the rendered task, not in a token that an owner can omit.
7. **Exit 1 for a failed read.** Rejected. The batch help and reference page assign exit 2 to a
   refusal before any state write.

## Authors

Andro Marces

## Links

- [Issue #2209: Reserve sequential identifiers such as ADR numbers across the loops of a batch](https://github.com/andromarces/agent-loops/issues/2209)
- [PR #2217: Reserve ADR numbers across batch loops](https://github.com/andromarces/agent-loops/pull/2217)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0121: Run issue, pull request, and free-text task items in one batch](0121-mix-issue-pull-request-and-task-items-in-one-batch.md)
- [ADR 0165: Render the task placeholders in a per-item task text](0165-render-task-placeholders-in-a-per-item-task-text.md)
- [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md)
- [ADR 0211: Name the GitHub repository slug in a batch task template](0211-name-the-github-repository-slug-in-a-batch-task-template.md)
- Implementation: `src/batch/adr-numbers.mjs`, `src/batch/supervisor.mjs`,
  `src/batch/worker.mjs`, `src/batch/loop-records.mjs`
- [ADR Index](README.md)
