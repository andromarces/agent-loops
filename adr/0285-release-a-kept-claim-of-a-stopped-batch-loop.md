# 0285. Release a kept claim of a stopped batch loop after the stop

## Status

partially-superseded

Partially superseded by [ADR 0297: Reclaim a dead batch claim whose owner store is gone](0297-reclaim-a-dead-batch-claim-whose-owner-store-is-gone.md). The superseded part is decision 6: a claim whose store an earlier version removed stays out of scope, and the launch `onStale` rule does not change. Every other decision, consequence, and acceptance check stays in force.

## Superseded by

[adr/0297-reclaim-a-dead-batch-claim-whose-owner-store-is-gone.md](0297-reclaim-a-dead-batch-claim-whose-owner-store-is-gone.md)
partially supersedes this ADR. Decision 6's out-of-scope rule for a claim whose store an earlier
version removed, and its sentence that the launch `onStale` rule does not change, are replaced. A
later batch now reclaims a dead claim of another batch when the owner batch directory is absent by
lstat ENOENT.

## Supersedes

This ADR partially supersedes
[ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md).
The replaced parts, only for `batch stop --release-claim` on a loop that the first checkpoint
read already shows as `stopped`, are decision 1's sentence on the loop states that the command
accepts, `It works on a running, queued, waiting, or paused loop.`, and decision 4's
request-creation rules: "A control command writes one request file per item under
`<runs root>/batches/<batch id>/controls/<segment>.json`.", "An existing pending request refuses
the second command with exit 2 and writes nothing.", and "A repeated command then creates a new
request.". Decision 4's queued-item fallback rule "uses the queued-item fallback when no
checkpoint exists yet" is also replaced for that release-only command, which uses no queued-item
fallback. These rules stay in force for each command that creates a request. Decision 4's
fail-closed rule for a malformed file and its in-gate refusal of a loop that became terminal
while the command waited stay in force: a first stop that loses the race still gets the refusal,
and the owner repeats the command. That command releases only the kept claim under the control
gate, consumes a valid leftover control request, refuses a malformed one, never recreates a
removed store, and changes only `claimState`. Every other decision, consequence, and acceptance
check of ADR 0204 stays in force.

This ADR partially supersedes
[ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md).
The replaced part is decision 2's claim condition and acceptance check 6, as amended: a dead
claim of this batch whose loop checkpoint is `stopped` also keeps the store, and the reason names
the full command `agent-loop batch stop --batch <id> --item <item> --release-claim`. Every other
decision, acceptance check, consequence, and alternative of ADR 0205 stays in force, including
decision 5's rule that removal deletes no claim.

This ADR partially supersedes
[ADR 0218: Accept a failed batch status in batch remove](0218-accept-a-failed-batch-status-in-batch-remove.md).
The replaced parts are decision 6's rule that a dead claim of this batch keeps the store only when
its loop checkpoint is `failed` and that a dead claim whose checkpoint is not `failed` is not a
keep reason, acceptance check 7's dead-claim wording, and the consequence that a completed batch
with a dead claim whose checkpoint is not `failed` is removed again when the other removal
conditions hold. A dead claim of this batch for a `stopped` loop keeps the store with the reason
that names the release command, so that consequence does not apply to it. Every other part of
ADR 0218 stays in force.

## Date

2026-12-18

## Context

`batch stop` keeps the local claim of a stopped batch loop by default (`--keep-claim`, ADR 0204).
After the stop, no command released that claim. `batch stop --item <id> --release-claim` failed
because the loop had already ended as `stopped`, and `batch remove` deletes only the store and
leaves the claim in place (ADR 0205 decision 5). A later batch could not take the dead claim,
because the launch stale rule reclaims a dead claim only from a `failed` owner checkpoint
(`src/batch/launch.mjs`). The eligibility check still accepted the item, so a launch skipped it
with `claimed by batch <old id>` and the owner had to delete the claim file by hand (issue
#2438).

## Decision

1. **Release-only path for a stopped loop.** `batch stop --batch <id> --item <item>
   --release-claim` on a loop that already ended as `stopped` releases its kept claim. Every
   other ended status, and a `stopped` loop without `--release-claim`, keeps its refusal with
   exit 2. The release-only path creates no control request. Decision 4 of ADR 0204 stays in
   force: a first stop that loses the race and finds the loop terminal while it waited still gets
   the refusal, and the owner then repeats the command.

2. **Gate and fresh reads.** The path runs under the batch control gate with no parent creation.
   It reads the stored checkpoint, control request, and claim again inside the gate and uses no
   queued-item fallback.

3. **Outcome inside the gate.** The path checks in order the live supervisor, the checkpoint
   status, a malformed control request, the claim refusals, claim removal, the checkpoint write,
   and then request removal. A live supervisor of the batch refuses with exit 2 and writes
   nothing. A loop that is no longer `stopped` refuses with exit 2 and writes nothing. A
   malformed control request refuses with exit 2, names the read problem and the request file
   path, and stays. A claim of this batch with a live owner refuses with exit 2 and keeps the
   claim and checkpoint. An unparseable claim refuses with exit 2 and stays. A dead claim of this
   batch is removed first, only if the file still holds the text the liveness check read, and then
   the checkpoint records `claimState: "released"`. If the guarded removal loses the text, it
   refuses and a repeat finishes. A parsed claim of another batch proves this batch's claim is
   gone: it is treated as a missing claim file and left untouched, live or dead. Every refusal
   leaves the claim, checkpoint, and request file in place.
   A valid leftover control request of kind `stop` or `set-task` cannot change the stopped loop
   and is consumed with `removeControlRequest` after the checkpoint write. The request never
   changes the outcome: a `stop` request with `keepClaim: true` does not stop the release, and
   a `set-task` request does not change the task. With no claim of this batch, including a
   claim of another batch, only `claimState: "released"` is written when it is not recorded
   yet, a valid leftover request is consumed, and the command exits 0. With `claimState`
   already `"released"` and no request file, it writes and deletes nothing, including when
   another batch now owns the claim; with a leftover valid request it removes only that file. An
   interruption at any step leaves a state that the same command can finish.

4. **Only `claimState` changes.** Every other field of the stopped checkpoint stays equal,
   including `reason`, `report`, and timestamps. `--reason` on this path does not change the
   stored reason, and the JSON output reports the stored reason.

5. **`batch remove` keeps a stopped loop's dead claim.** A dead claim of this batch whose loop
   checkpoint is `stopped` keeps the store. Its reason holds the full command
   `agent-loop batch stop --batch <id> --item <item> --release-claim`. The live-claim reason
   keeps its precedence, and the `failed` rule and the rule for other statuses stay. After the
   release, removal succeeds when the other conditions hold. Removal still deletes no claim;
   ADR 0205 decision 5 stays in force, and the owner's `--keep-claim` choice makes the release an
   explicit act.

6. **Out of scope.** A claim whose store an earlier version already removed stays out of scope.
   The launch `onStale` rule does not change.

7. **Documentation and help.** `docs/reference/batch.md`, the `batch` usage text in
   `src/batch/cli.mjs`, and `src/help.mjs` state the rule.

## Acceptance

1. A stop with `--keep-claim`, a second release command, and then a later batch through the
   production stale rule show that the later batch cannot acquire the claim before the release
   and acquires it after.
2. A live claim of this batch refuses with unchanged claim, checkpoint, and request bytes. A
   claim of another batch, live or dead, stays untouched while the checkpoint changes only
   `claimState` and a leftover request is removed, exiting 0. An interruption after this batch's
   claim removal and acquisition by another batch finishes on the repeated release while the
   other claim stays.
3. A repeated release with no request writes nothing: checkpoint and claim bytes and mtime, and
   the store listing stay equal, including when another batch owns the claim after the release.
   With a leftover valid request it removes only that file.
4. Only `claimState` changes, with a stored report and a custom reason; `--reason` is ignored
   and the JSON output reports the stored reason.
5. A release with the claim gone or held by another batch and `claimState: "kept"` writes
   only `claimState: "released"`.
6. A live supervisor lease refuses the release and writes nothing.
7. `batch remove` keeps a store with a dead claim of a `stopped` loop, and its reason names the
   exact release command; the release then lets removal succeed.
8. An ended loop of another status still refuses `--release-claim`.
9. A valid leftover `stop` or `set-task` request on a stopped loop is consumed without
   changing the outcome, including beside a failed sibling and without a resume; a malformed
   request refuses with exit 2, names the read problem and request path, and stays; a release
   refused for a live claim of this batch or an unparseable claim leaves the claim, checkpoint,
   and request unchanged; a repeated release with no request writes and deletes nothing, and with
   a leftover valid request removes only that file.

## Consequences

- An owner can release a stopped loop's kept claim without deleting a file by hand, and a later
  batch can then acquire the item through the existing stale rule.
- A live batch still owns every checkpoint and claim transition; an offline release changes only
  `claimState`, consumes a valid leftover control request, leaves a claim of another batch
  untouched, and refuses a malformed request, a live claim of this batch, or an unparseable
  claim.
- A repeated release with no request costs no write; a leftover valid request removes only that
  file.
- An interruption between claim removal, checkpoint write, and request removal, including after
  another batch takes the released claim, leaves a state that the same release command can
  finish while the other claim stays.
- A stopped loop's store stays until the owner runs the named release command and then removes
  the store.
- The control gate and the claim file guarded removal add no new lock file or request format.

## Alternatives

1. **Release the claim inside `batch remove`.** Rejected. ADR 0205 decision 5 says removal
   deletes no claim, and the owner chose `--keep-claim`.
2. **Let the next batch reclaim any dead claim.** Rejected. The launch stale rule stays unchanged,
   and the release stays an explicit owner act.
3. **Create a control request for the stopped loop.** Rejected. A stopped loop has no live child,
   and the release writes the checkpoint and claim directly under the control gate.
4. **Allow another ended status or a default keep stop.** Rejected. Only the kept claim of a
   stopped loop has a release-only path.
5. **Delete a dead claim without comparing its text.** Rejected. The removal checks that the file
   still holds the text read by the liveness check.

## Authors

Andro Marces

## Links

- [Issue #2438: Release the kept claim of a stopped batch item after the stop](https://github.com/andromarces/agent-loops/issues/2438)
- [Pull request #2440: Release a stopped batch loop's kept claim after the stop](https://github.com/andromarces/agent-loops/pull/2440)
- [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md)
- [ADR 0205: Remove a finished batch store](0205-remove-a-finished-batch-store.md)
- [ADR 0218: Accept a failed batch status in batch remove](0218-accept-a-failed-batch-status-in-batch-remove.md)
- Implementation: `src/batch/cli.mjs`, `src/batch/controls.mjs`, `src/batch/store.mjs`, `src/batch/remove.mjs`, `src/batch/launch.mjs`
- Reference: `docs/reference/batch.md`
- Tests: `tests/batch/controls.test.mjs`, `tests/batch/cli.test.mjs`
- [ADR Index](README.md)
