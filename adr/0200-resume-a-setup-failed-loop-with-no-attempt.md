# 0200. Resume a setup-failed batch loop that has no attempt

## Status

accepted

## Relation to ADR 0106

This ADR extends decision 12 of
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
It replaces no rule. A failed loop is still terminal with no automatic retry, still releases its
claim, and still keeps its work tree. The retry below runs only when the owner invokes
`batch resume`.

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

1. **One retry condition.** `batch resume` retries a loop only when its status is `failed`, its
   reason is `setup-failed`, and its `attempts` is 0. Every other failed loop keeps the current
   resume behavior and starts nothing.
2. **Take the claim again.** The setup failure released the claim, so the retry acquires it again
   with the existing claim helper before any setup runs. A claim held by another batch stops the
   retry before setup. The loop stays `failed` with reason `setup-failed`, no checkpoint rewrite
   changes its status, and the foreign claim is not released.
3. **Rerun the setup in the kept work tree.** The retry runs the recorded `--setup-cmd` in the
   recorded work-tree path through the existing setup helper. It creates no new work tree and does
   not change the branch.
4. **Launch after a successful setup.** A successful setup records `setupDone` and starts the
   first attempt, so `attempts` becomes 1. From then on the loop uses the normal attempt and
   finish paths.
5. **Keep the current failure handling for a second setup failure.** When the setup fails again,
   the loop stays `failed` with reason `setup-failed` and releases the claim that the retry took.
   It starts no child and keeps its work tree, branch, transcript path, and log.
6. **Reuse the launch path.** The retry runs the existing launch sequence: eligibility, claim,
   work-tree verification, reconciliation, setup, and child start. The only added branch keeps a
   lost claim from turning the retry into a `claimed` skip, so the loop stays `setup-failed` as
   decision 2 states.
7. **No second implementation.** The claim, setup, work-tree verification, reconciliation, and
   child start use the existing helpers.

## Consequences

- After the owner fixes the environment, one `batch resume` can move a setup-failed loop into a run
  without a new batch and without hand cleanup of its work tree or branch.
- A loop that never reached an attempt keeps its recorded work tree and spends no step on the
  setup failure.
- A lost claim race or a repeated setup failure leaves the same `failed` report as before, with no
  child and no claim held by the batch.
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
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- Code:
  - Retry condition: `isSetupRetry` in `src/batch/loop-records.mjs`
  - Resume routing: `runBatch` in `src/batch/supervisor.mjs`
  - Launch, claim, setup, and work-tree reuse: `createLoopLauncher` in `src/batch/launch.mjs`
- Docs: `docs/reference/batch.md` and `docs/orchestrator/batch-runs.md`
- Tests: `tests/batch/supervisor.recovery.test.mjs`
- [ADR Index](README.md)
