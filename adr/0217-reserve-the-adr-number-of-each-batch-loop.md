# 0217. Reserve the ADR number of each batch loop

## Status

accepted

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
   before the frozen item list is written, the batch reads the highest ADR number on the base
   branch and on every remote-tracking branch of `origin`. It then assigns `max + 1`,
   `max + 2`, ... in launch order, one number for each issue or task item whose mode is
   `work-first` or `review-first`. A pull request item and a `review-only` item get none.
3. **A base branch with no ADR file reserves nothing.** The batch then adds no task text and
   reads no other ref. A base branch with at least one ADR file is the switch that enables the
   reservation.
4. **The number is stored in the batch state.** The frozen item and the loop checkpoint hold
   `adrNumber`. `batch resume` and `batch set-task` keep it, and `batch status` shows it.
   A resume never reads the repository for a new number.
5. **The loop task carries one rule line.** The batch appends one line to the rendered task of a
   loop that holds a number. The line names the reserved number, says to use only that number
   and to add no ADR if the change does not need one, and says that a new row in
   `adr/README.md` can conflict with a sibling loop at merge and belongs under `open`. No
   task-template placeholder is added.
6. **A failed read refuses the start.** A failed ref or tree read exits 2 before any state
   write, and the message names the failed read. The batch never launches with a guessed number.
7. **The rule and the reference state the behavior.** The "Sequential identifiers" section of
   `docs/orchestrator/shared-tracking-artifacts.md` counts numbers that a remote branch or an
   open pull request already uses and states that a batch reserves ADR numbers itself.
   `docs/reference/batch.md` and the `batch` help text state the reservation, the stored
   field, and the task line.

## Acceptance checks

1. Two issue or task items in a work mode of one batch receive distinct numbers above every
   number on the base and on every remote-tracking branch of `origin`.
2. A pull request item and a `review-only` item receive no number.
3. A base branch with no `adr/NNNN-*.md` file reserves nothing and adds no task line.
4. A resume and a `set-task` replacement keep the stored number, and `batch status` shows it.
5. The loop task of a reserved item holds the one rule line.
6. A failed ref or tree read exits 2 before any state write and names the read.
7. The orchestrator rule, the batch reference, and the help text state the behavior.

## Consequences

- Two loops of one batch cannot take the same ADR number, and neither reuses a number that the
  remote-tracking branches held at start.
- A reserved number can stay unused when its loop needs no ADR. Unused numbers are allowed, so a
  gap is acceptable.
- A remote branch that was never fetched is not counted. A pull request head in a fork is not
  counted either.
- A base branch with no ADR file keeps the earlier behavior, so a repository that does not use
  ADR files pays one tree read and no new task text.
- A worker still resolves the `adr/README.md` row conflict at merge, but the loop task tells it
  to name that conflict under `open`.

## Alternatives

1. **A shared claim that a worker takes before it creates the file.** Rejected. It needs a new
   claim protocol, and a worker that never creates an ADR leaves no collision to prevent.
2. **Serialize the ADR creation across loops.** Rejected. It delays every loop for a file that
   most loops do not create.
3. **Read only the base branch.** Rejected by issue #2209. An unmerged remote branch already
   holds a number that the base does not.
4. **Reserve through a new task-template placeholder.** Rejected. The template is user text, and
   the rule belongs beside the rendered task, not in a token that an owner can omit.
5. **Exit 1 for a failed read.** Rejected. The batch help and reference page assign exit 2 to a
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
