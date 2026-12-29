# 0114. Report an exit 4 batch loop as needs-owner

## Status

partially-superseded

## Superseded by

[adr/0131-name-the-undeclared-pull-request-of-a-batch-loop.md](0131-name-the-undeclared-pull-request-of-a-batch-loop.md) partially supersedes this ADR. The replaced parts are decision 2's rule and decision 3's sentence. Decision 2 left a loop without a recorded pull request when the transcript declared none. Decision 3 named the branch when no recorded pull request existed. A transcript with no declaration records `prUndeclared`, and the next action names it. Every other decision stays in force.

## Supersedes

This ADR partially supersedes
[adr/0106-foreground-batch-scheduling.md](0106-foreground-batch-scheduling.md).
The replaced parts are the exit 4 rule of decision 10, the exit 4 part of decision 12, and part of decision 6's `closed-by-open-pr` rule.

- Decision 10's sentence "A loop that ended 1, 2, or 4 is `failed`" now applies to exit 1 and exit 2 only.
- Decision 12's sentence that a loop ending on a nonzero headless exit is `failed` now excludes exit 4.
- Decision 6's `closed-by-open-pr` rule now ignores an open pull request that the loop itself recorded in a live `resume` answer.

Every other decision, consequence, and acceptance check stays in force.

## Date

2026-11-09

## Context

A headless run exits 4 when its finish records an unresolved PR-head compare (`UNRESOLVED_COMPARE_EXIT` in `src/runtime.mjs`). The run finished and printed its full summary, but the runtime did not verify that the pull request head equals the reviewed commit.

The batch marked that loop `failed` with reason `exit-4` and released its claim, in `finishChild` and in the recovery path of `src/batch/supervisor.mjs`. Decision 10 and decision 12 of `adr/0106-foreground-batch-scheduling.md` state that rule. The owner then saw a failure, the claim was free for a later batch, and no step checked the head again (issue #1739).

## Decision

### 1. One stop step reports exit 4 as needs-owner

Both the normal end path and the recovery path call one shared step for exit 4. It marks the loop `needs-owner` with reason `pr-head-unresolved` through `markNeedsOwner`. That path creates the pending decision, so `adr/0110-release-batch-slots-on-owner-decisions.md` still owns the decision protocol. No second way to enter `needs-owner` is added.

The loop keeps its claim and its work tree. The exit 4 path runs no cleanup and no `releaseClaim`.

The exit 4 stop also stores the final report of the finished attempt, as `adr/0115-batch-loop-final-report.md` requires.

### 2. The step records the declared pull request

The recovery path reads the pull request with `declaredPrFromTranscript`. The normal end path reads the same function from the transcript. The step records the number on the loop.

A transcript that declares no pull request leaves the number unset. `batch status` then names the branch and states that the pull request number is not recorded.

### 3. `batch status` names the pull request and the next action

The loop entry carries a `nextAction` for reason `pr-head-unresolved`. It names the pull request and states: compare its head with the reviewed commit, then merge or resume. With no recorded pull request, it names the branch and states that the number is not recorded.

### 4. Every option of the decision works

The decision offers the normal `resume` and `abandon` options. `abandon` ends the loop as failed and releases its claim. `resume` returns the loop to the queue.

On resume, an applied `resume` answer skips the exit 4 stop and runs one shared continuation step. The step reads the steps, applies the `step-budget-exhausted` check, reconciles GitHub, and launches with `--continue-from` and the recorded pull request. A live answer refreshes eligibility and takes the loop lock before that step. The eligibility check ignores the loop's own open pull request that closes its issue. Another branch's pull request still skips the loop.

A merged pull request that holds every local commit ends the loop `succeeded`. An unresolved or ambiguous head stops the loop `needs-owner` again, with the reconciliation reason. A resume with no remaining step budget fails with `step-budget-exhausted` before reconciliation.

A new attempt clears the applied answer, so a later exit 4 is a new stop with its own decision. A repeated recovery of the same unanswered state reuses its decision and writes no checkpoint.

Note, 2026-12-29 (issue #2796): three statements of this ADR are incomplete. The `abandon` release is a request, and `releaseOwnClaim` in `src/batch/store.mjs` can keep the claim, as the [note in ADR 0106](0106-foreground-batch-scheduling.md) states. An applied `resume` answer reaches `runOne` in `src/batch/supervisor.mjs`. Under `batch start`, that launch path can read eligibility. Under `batch resume`, the loop takes the recovery path, which reads none. Decision 1 and the consequences leave any existing claim in place, and the status does not prove ownership.

### 5. The batch exit code and notification stay unchanged

A `needs-owner` loop keeps the batch exit code at 1 through `exitCodeOf`. The batch status is `waiting`, so it sends no completion notification while the decision is pending. The existing waiting poll reapplies an answer.

### 6. Documentation and tests

The implementation updates `docs/reference/batch.md`, `docs/reference/architecture.md`, `docs/orchestrator-instructions.md`, and the batch help text. The tests in `tests/batch/supervisor.outcomes.test.mjs`, `tests/batch/supervisor.recovery.test.mjs`, and `tests/batch/supervisor.decisions.test.mjs` cover both paths and the status text. They also cover exit 1 and exit 2 as failed, and a resume after an exit 4 stop.

## Consequences

- An owner sees an exit 4 loop as a finished loop that needs one check, not as a failure.
- The claim stays, so a later batch cannot select the issue while its pull request is open.
- The decision protocol of `adr/0110-release-batch-slots-on-owner-decisions.md` applies unchanged.
- A pending exit 4 decision keeps no loop slot once no recorded child process is live.

## Alternatives

1. **Keep exit 4 as failed.** Rejected. The run finished, and only the head compare is unverified.
2. **Release the claim and report success.** Rejected. An unverified head is not a verified finish.
3. **Add a second needs-owner path.** Rejected. `markNeedsOwner` already creates the decision and keeps the claim.

## Links

- [Issue #1739: Report a batch loop that exits 4 as needs-owner, not failed](https://github.com/andromarces/agent-loops/issues/1739)
- [PR #1741: Report an exit 4 loop as needs-owner](https://github.com/andromarces/agent-loops/pull/1741)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md)
- [Implementation: batch supervisor](../src/batch/supervisor.mjs)
- [Implementation: headless worker](../src/batch/worker.mjs)
- [Implementation: batch decisions](../src/batch/decisions.mjs)
- [Implementation: batch help](../src/batch/cli.mjs)
- [ADR Index](README.md)
