# 0200. Resume a setup-failed batch loop that has no attempt

## Status

partially-superseded

Partially superseded by [ADR 0401](0401-refuse-a-batch-whose-github-account-cannot-push.md). The replaced parts are its `batch resume` steps,
only for a resume that the push permission check ends. Every other part stays in force.

## Superseded by

[adr/0401-refuse-a-batch-whose-github-account-cannot-push.md](0401-refuse-a-batch-whose-github-account-cannot-push.md)
partially supersedes this ADR. [Status](#status) names the replaced parts.

## Supersedes

This ADR partially supersedes
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced parts are decision 4's rule that `--setup-cmd` runs once in the new work tree, and
decision 12's sentences that a failed setup gets no retry and that a failed loop releases its claim
because no work remains. The replaced parts also include the claim clause of decision 9 and
acceptance check 9, for a setup retry that the interrupt stops before its child starts: that retry
can release its claim. They also include decision 6's skip record and batch-wide pause rules, for a
retry of a loop that is still `failed` (decision 3).

For a `setup-failed` loop with `attempts: 0`, a `batch resume` now reruns the setup in the kept
work tree after it takes the claim again. Every other decision, consequence, and acceptance check of
ADR 0106 stays in force, including the no-automatic-retry rule and the claim release for every other
failed loop.

This ADR also partially supersedes
[ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md).
The replaced part is decision 9's rule that a resume of an already completed or failed batch keeps
the stored fields and reads no pull request. A setup retry whose success delivers a pull request
clears the stored completion state, and the resumed completion recomputes it on main's
first-completion path. Decision 8's rule that a finalizer saves a report only when none is stored
stays in force. Every other decision, consequence, and alternative of ADR 0176 stays in force.

## Date

2026-12-04

## Context

A loop that fails at `--setup-cmd` is `failed` with reason `setup-failed` and has no recovery path
inside its batch. Issue #2165 observed a 2-issue batch on Windows on 4 Dec 2026 where both loops
failed at setup because `npm` was not on `PATH`. After the owner fixed the environment,
`batch resume --batch <id>` returned the same `failed` report and started no attempt. The only
recovery was a new `batch start`, which left the old batch `failed` and its empty work trees and
local branches on disk with no command that removes them.

A setup failure happens before the first headless attempt. The loop has `attempts: 0`, the setup
released its claim, and the work tree, branch, transcript path, and remaining step budget are still
recorded. The cause can be outside the work tree, such as a missing tool on `PATH`, so a retry in
the same kept work tree is enough.

## Decision

1. **One retry condition.** `batch resume` retries a loop only when its reason is
   `setup-failed` and its `attempts` is 0, and its status is `failed` or the `queued` state that an
   interrupted retry left after it recorded the retry launch. Every other failed loop keeps the
   current resume behavior and starts nothing.
2. **Take the claim again through normal acquisition.** The setup failure released the claim, so
   the retry acquires it again with the existing claim helper before any setup runs. It never
   trusts a stored claim that names this batch: a stale claim that the failed process left after it
   recorded the failure is removed and acquired again, with the same ownership and staleness rules
   as a fresh start. A live claim held by another batch stops the retry before setup. The loop
   stays `failed` with reason `setup-failed`, no checkpoint rewrite changes its status, and the
   foreign claim is not released.
3. **Write nothing when the retry cannot start, for a loop the resume leaves untouched.** A
   resume whose only work is this retry keeps the stored batch status until the retry actually
   starts work. An eligibility refusal, including a live foreign claim, a closed issue, a blocked
   issue, or an unread eligibility read, therefore rewrites no manifest and no checkpoint for a
   setup-failed loop that the resume leaves untouched, as the no-op resume rule requires. A
   work-tree verification refusal and a reconciliation that needs its owner do the same. Main's
   result for the failed loop stays, including its exit code and batch report. A loop interrupted
   during re-setup can be left `queued`; the next resume follows main's queued-loop handling,
   which writes it `skipped` when its issue has closed and then records the batch `completed`.
4. **Rerun the setup in the kept work tree.** The retry runs the recorded `--setup-cmd` in the
   recorded work-tree path through the existing setup helper. It creates no new work tree and does
   not change the branch. This replaces decision 4's setup-once rule for this loop. A SIGINT
   cancel during the re-setup writes the loop back as `failed` with reason `setup-failed`,
   `setupDone: false`, and `attempts: 0`, and releases the claim. A stop after a successful setup
   keeps the loop retry-eligible with `setupDone: true`, so the next resume starts the child without
   rerunning setup.
   - That stop leaves a `queued` record. The record is `failed` when the stop comes after the
     attempt write and the retry began as `failed`.
   - A retry that ends retry-eligible starts no child and releases its claim once, at the end of
     the launch. This covers each interrupt before the child start. It also covers a failed or
     canceled setup. The release reads the pending request, and then the stored loop record. The
     claim stays when that record cannot be read. The next sub-items state the other exceptions.
   - A `queued` retry with a pending owner request keeps its claim until the next resume applies
     it. An earlier release can record a kept claim with no claim file. It can also let another
     batch take the item before the request applies. A malformed or unreadable request also keeps
     the claim. A `failed` retry releases its claim, because a resume drops a request for a
     `failed` loop. A request that arrives after this check is an accepted limit.
   - An applied owner stop keeps its `--keep-claim` or `--release-claim` handling, also when an
     interrupt follows it.
   - A task replacement during a launch keeps the claim of a queued loop, also when an interrupt
     follows it. A replacement that this supervisor applies clears the `setup-failed` reason, so
     the retry ends. A replacement that another resume applies keeps that reason. The claim then
     stays, because the stored task differs from the task at the launch start.
   - A failed GitHub or work tree read during an interrupt can end a queued retry `needs-owner`.
     That loop keeps its claim by ADR 0106.
5. **Launch after a successful setup.** A successful setup records `setupDone` and starts the
   first attempt, so `attempts` becomes 1. From then on the loop uses the normal attempt and
   finish paths.
6. **Keep the current failure handling for a second setup failure.** When the setup fails again,
   the loop stays `failed` with reason `setup-failed` and releases the claim that the retry took.
   It starts no child and keeps its work tree, branch, transcript path, and log.

   Note, 2026-12-29 (issue #2796): each claim release in Context, in decisions 2, 4, and 6, and in the consequences is a request. `releaseOwnClaim` in `src/batch/store.mjs` can keep the claim, as the [note in ADR 0106](0106-foreground-batch-scheduling.md) states.

7. **Accept the loop's own kept work tree and a confirmed absent branch.** A pull request item
   accepts the branch checkout of this loop's own recorded canonical work-tree path. A checkout of
   that branch at any other canonical path is still `pr-branch-checked-out`. The remote branch was
   never pushed before the setup failure, but its absence is accepted only when a successful
   remote read confirms that the ref does not exist. A failed fetch, network, or other remote read
   keeps main's error handling.
8. **Reuse the launch path.** The retry runs the existing launch sequence: eligibility, claim,
   work-tree verification, reconciliation, setup, and child start. The only added branch keeps a
   lost claim from turning the retry into a `claimed` skip, so the loop stays `setup-failed` as
   decision 2 states.
9. **Reset the stored completion state when a retried loop ends.** The retry marker names the
   loop that was retried from setup-failed, so only that loop's outcome triggers the reset write;
   an ordinary loop success in the same batch keeps main's behavior. The retry launch marks the
   batch running and clears the pause reason, as main's resume does before it launches a loop; it
   does not advance the epoch, reset the notification flag, or clear the report or trial. An
   epoch-bumping write runs before a retried loop's success or needs-owner outcome is recorded. It
   advances `completionEpoch`, resets `completionNotified`, and resets a terminal status written
   by an older finalizer to running. On a success that delivers a pull request it also clears the
   stored overlap report and trial result and marks the completion state cleared; on a success
   without a pull request it keeps them, and the completion reruns no trial for an identical
   group. When the retry reaches a terminal status, the new epoch sends one completion
   notification; a needs-owner retry sends main's owner-decision notification instead. Persist the
   reset before the loop success for a delivered pull request, so no crash point leaves a
   recorded success beside an uncleared report; a crash between the two leaves only the marker,
   and the next resume records the success and recomputes. A success without a pull request does
   not set a clear marker; the next resume records the success and keeps the stored report and
   trial. A retry batch decides whether to compute the report and trial from the manifest as it
   stands under the store lock when the completion decides. A stored trial that the retry did not clear is reused by that completion.
   Two concurrent resumes can both pass that decision before either stores the trial and both run
   it, as main's concurrent finalizers do; this ADR adds no trial lock. A retried loop that ends
   needs-owner uses the same epoch-bumping write before its decision is recorded, so the
   completion can store waiting and sends main's owner-decision notification, not a completion
   notification. A retry that ends failed keeps main's failed state. No other
   write advances the epoch, resets the notification flag, or clears the report or trial. The
   terminal-status guard has no retry exception: a finalizer cannot overwrite a terminal status
   saved in the same epoch. A finalizer that read the
   manifest before that bump refuses every write, including the completion-notified mark, so an
   older read cannot save a report that excludes the retried pull request, block the newer
   finalizer with a stale status, or suppress its notification. Once an epoch-conditional write is
   refused, or the epoch is observed stale, the finalizer stops every later side effect: no
   notification and no work-tree root removal. A retry batch reads the epoch again right before
   the removal; a batch with no retry uses the manifest the final status write returned and adds
   no read. A refused finalizer reads the persisted manifest and the current loop records again
   and reports that state. The next completion then runs main's normal
   first-completion path unchanged: it reads the current pull requests, computes the overlap
   report and trial with main's head reads, cancel handling, timeout handling, and
   concurrent-finalizer guard, and saves both because none is stored. A retry that fails keeps the
   stored report and trial, so a resume after it behaves as main does for the stored state. A
   cancel during the recomputed completion leaves the cleared state for the next resume.
10. **No second implementation.** The claim, setup, work-tree verification, reconciliation,
    completion report, and child start use the existing helpers.

## Consequences

- After the owner fixes the environment, one `batch resume` can move a setup-failed loop into a run
  without a new batch and without hand cleanup of its work tree or branch.
- A loop that never reached an attempt keeps its recorded work tree and spends no step on the
  setup failure.
- A lost claim race or an eligibility refusal leaves the batch and its checkpoint unchanged for a
  setup-failed loop that the resume leaves untouched, because the retry starts no setup and writes
  no state. A queued retry left by an exited re-setup follows main's queued-loop handling, which
  can write a skip and a completed batch.
- A stale claim left by the failed process is acquired again, so only one owner can run setup.
- A cancel during re-setup leaves the loop retry-eligible and releases its claim, so the next
  resume can rerun setup.
- A repeated setup failure leaves the same `failed` report as before, with no child and no claim
  held by the batch.
- A pull request item can retry on its kept checkout, while another work tree that holds the same
  branch is still refused. A failed remote read is still a read error.
- A successful retry that delivers a pull request clears the stored overlap and trial, so the
  normal completion recomputes them from the current pull requests. A retry that delivers none
  keeps the stored overlap and trial, but it advances the epoch and resets the notification flag,
  so a terminal completion sends one notification and runs no trial for the stored group; a
  needs-owner retry sends the owner-decision notification instead.
- Every other failed loop is still not retried by `batch resume`.

## Alternatives

1. **Document a new batch and a manual cleanup instead.** Not taken. The work tree is already kept
   and the cause can be outside it, so the owner would pay for a new work tree and branch only to
   remove the old ones by hand.
2. **Retry every failed loop.** Not taken. A headless failure can hold local work or an uncertain
   GitHub state, and the existing reconciliation rules already handle those loops on their own
   paths.
3. **Retry a setup-failed loop with a counted attempt.** Not taken. A counted attempt means a child
   started, so the loop is no longer a setup-only failure, and the normal resume path owns it.

## Authors

Andro Marces

## Links

- [Issue #2165: A setup-failed loop has no recovery path inside its batch](https://github.com/andromarces/agent-loops/issues/2165)
- [Pull request #2166: Retry a setup-failed batch loop with no attempt](https://github.com/andromarces/agent-loops/pull/2166)
- [Issue #2663: Release the claim on each interrupt path of a setup retry](https://github.com/andromarces/agent-loops/issues/2663)
- [Pull request #2670: Release the claim on each interrupt path of a setup retry](https://github.com/andromarces/agent-loops/pull/2670)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0176: Report batch pull requests that change the same files](0176-report-batch-pull-requests-that-change-the-same-files.md)
- Code:
  - Retry condition: `isSetupRetry` in `src/batch/loop-records.mjs`
  - Resume routing and completion: `runBatch` in `src/batch/supervisor.mjs`
  - Launch, claim, and setup reuse: `createLoopLauncher` in `src/batch/launch.mjs`
  - Absent remote branch: `reconcileLoop` in `src/batch/reconcile.mjs`
  - Own pull-request checkout: `branchCheckedOutElsewhere` in `src/batch/git.mjs`
- Docs: `docs/reference/batch.md` and `docs/orchestrator/batch-runs.md`
- Tests: `tests/batch/supervisor.recovery.test.mjs`, `tests/batch/supervisor.outcomes.test.mjs`,
  `tests/batch/reconcile.test.mjs`, and `tests/batch/git.test.mjs`
- [ADR Index](README.md)
