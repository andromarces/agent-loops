# 0131. Name the undeclared pull request of a batch loop

## Status

partially-superseded

Partially superseded by [ADR 0328: Compare the recorded undeclared pull request of a resumed batch loop](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md). The replaced part is decision 1's rule that a missing, malformed, or non-integer record leaves the field null, for a loop that already holds a recorded number. The rest of decision 1, decisions 2 to 7, every consequence, every alternative, and both supersessions that this ADR makes stay in force.

## Superseded by

[adr/0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md) partially supersedes this ADR. A recorded number stays until an attempt records another pull request.

## Supersedes

This ADR partially supersedes
[adr/0106-foreground-batch-scheduling.md](0106-foreground-batch-scheduling.md).
The replaced parts are decision 8's checkpoint field list, decision 11's reconciliation rule for a recorded pull request, and decision 13's cleanup proof.

- Decision 8's checkpoint adds `prUndeclared`, the pull request that the runtime refused to declare.
- Decision 11 uses the recorded pull request, declared or undeclared, in its checks.
- Decision 13's merged proof reads the declared pull request, or the undeclared one.

This ADR partially supersedes
[adr/0114-report-an-exit-4-loop-as-needs-owner.md](0114-report-an-exit-4-loop-as-needs-owner.md)
decisions 2 and 3. Decision 2's rule applies to `pr` only. A transcript with no declaration now records `prUndeclared`. Decision 3 names a recorded undeclared pull request in the next action.
A loop with no recorded pull request names the branch only when both fields are null.

Every other decision, consequence, and acceptance check stays in force.

## Date

2026-11-12

## Context

On a private repository on the GitHub Free plan, the rulesets endpoints return 403.
The runtime refuses to declare a worker-opened pull request, because the gate refuses every finish ([adr/0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)).
The batch records a loop's pull request only from a declaration ([adr/0114-report-an-exit-4-loop-as-needs-owner.md](0114-report-an-exit-4-loop-as-needs-owner.md) decision 2).
The summary and checkpoint then hold `pr: null` although the run compared the pull request head.
The cleanup proof and a resume also have no pull request.
[Issue #1899](https://github.com/andromarces/agent-loops/issues/1899) reports 11 loops in two batches with this state.

## Decision

### 1. Record the undeclared pull request

After a child exits, the batch reads the last `pr-undeclared` event of the last attempt.
A `continued` event starts a new attempt, as the report reader does.
A missing, malformed, or non-integer record leaves the field null. (Superseded for a loop with a recorded number by [ADR 0328](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md).)
The field is `prUndeclared` and sits beside `pr`.
The declared `pr` field and its meaning stay unchanged.
A declared pull request wins, so `prUndeclared` is null when a declaration exists.

### 2. Keep the field off pull request and review-only loops

A `pr` item already holds its frozen number in `pr`.
A `review-only` loop runs no worker turn, so it records no undeclared pull request.
Both keep `prUndeclared: null`.

### 3. Show the field

Every batch summary loop entry and `batch status` carry `prUndeclared`.
The field sits beside the report, which states a pending check at finish.
An exit 4 loop names the recorded pull request, declared or undeclared, in its next action.

### 4. Use the field for reconciliation

The recorded-pull-request check and the own-pull-request exclusion read `pr` or `prUndeclared`.
A loop whose only recorded pull request is undeclared resumes with no `--pr` and no `--require-ci`.
The finish then keeps the head compare.

### 5. Use the field for the cleanup proof

The merged pull request proof reads `pr` or `prUndeclared`.
Every existing check stays: merged state, local head inside the PR head, and merge commit on `origin/<base>`.

### 6. Read no pull request from GitHub

The batch never reads GitHub to fill the field.
A branch search cannot supply a pull request from another repository.

### 7. Write only on a change

The loop checkpoint is a persistent store.
Every exit path stores the field in the same write as the status.
A no-op run adds no loop record write.

## Consequences

- A batch summary and checkpoint name the pull request on a repository with unreadable required checks.
- `batch status` names the pull request beside the finish report, which can state a pending check.
- The cleanup proof and a resume use the recorded number without a new gate.
- A declared pull request keeps its field and its meaning.
- A no-op run keeps the write cadence of [adr/0106-foreground-batch-scheduling.md](0106-foreground-batch-scheduling.md) decision 8.

## Live probes (2026-12-26)

Issue batches on the private Free-plan repository `andromarces/agent-loops-live-tests` (the test repository), whose rulesets read answered HTTP 403 (issue #710). Source `140133d6`, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, git 2.56.1.windows.2, gh 2.108.0, agent-loop 0.10.0, Claude Code 2.1.358. Every role requested `haiku`. The transcripts record `claude-sonnet-5-6` for the orchestrator and the reviewer, and `claude-haiku-5-5` for the worker. Times are UTC. One attempt for each probe.

### Pending check at finish

The task template was the default issue template plus one line of rules on environment values, tokens, and `.env` files. No issue text mentioned waits, checks, CI results, or how to finish.

- Batch `20261225-235539-e97b0bfb`, three `--issue` items, `--loops 2 --max-steps 6 --timeout 360 --work-tree-root <dir> --task-template <text>`, 2026-12-25 23:55:39 to 2026-12-26 00:01:15, exit 1, because the third loop failed.
- Issue 37 of the test repository asked for a `pull_request` workflow with one job that sleeps 1500 seconds, and a pull request. The summary entry held `pr: null`, `prUndeclared: 40`, and `partial: true` with `not-done`. `notDone` held `The probe-slow check on PR #40 is still pending, so its final result (the 25-minute sleep within the 35-minute timeout) has not been observed.`
- `batch status`, 2026-12-26 00:01:19 to 00:01:28, showed the same `pr: null`, `prUndeclared: 40`, and report. It prints JSON and no separate line for the pull request.
- The `probe-slow` check on head `70a534f559c49d8fa5efe35a97abe1de6c7373a3` was `in_progress` before the status read (00:01:15 to 00:01:17) and after it (00:01:28 to 00:01:30).
- The transcript holds a `pr-undeclared` event, the finish action at 00:01:06, and a `head-compare` event at 00:01:07. The required wait refused, and the `--all` wait returned `timedOut: true` with the check `IN_PROGRESS`.
- Control, a job that ends at once (issue 38 of the test repository): `pr: null`, `prUndeclared: 41`, `notDone` `none`, the check `success` before and after the status read.
- Control, an aborted loop (issue 39 of the test repository, which forbids a pull request while the template asks for one): `failed` with `aborted`, `prUndeclared: null`.
- Control, a succeeded loop with no pull request: batch `20261226-001014-30926f8f`, a task template that asks for no commit, push, or pull request, `--loops 2 --max-steps 8 --timeout 360 --work-tree-root <dir>`, 2026-12-26 00:10:13 to 00:11:32, exit 0, `succeeded`, `prUndeclared: null`.

### Resume of an interrupted loop

Batch `20261226-000555-6c03e9ac` is the interrupt probe of [ADR 0106](0106-foreground-batch-scheduling.md#live-probes-2026-12-26). Two loops opened PR 44 and PR 45 of the test repository.

- After the interrupt, the checkpoints held `prUndeclared` 44 and 45.
- Each resumed child got no `--compare-head`, no `--pr`, and no `--require-ci`. The resumed attempt ran a reviewer turn and no worker turn.
- Both loops ended `succeeded` with `prUndeclared: null`, `partial: true` with `no-pull-request`, and no `head-compare` or `unresolved-compare` event. Both pull requests were open, each with its reviewed head.
- This differs from decision 4 (`The finish then keeps the head compare`), from the first consequence, and from [Interruption and resume](../docs/reference/batch.md#interruption-and-resume) and [GitHub reconciliation](../docs/reference/batch.md#github-reconciliation) in the batch reference. Decision 6 of [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md) states that a continuation does not restore the undeclared PR, and that a continuation with no worker turn keeps the marker path.
- The probe moved no head after the interrupt, so it does not show whether a changed head passes. No cause is proven here.

## Alternatives

1. **Search GitHub by branch to fill the number.** Rejected. A branch search can return a pull request from another repository, and the build adds a read.
2. **Reuse the `pr` field.** Rejected. It changes the declared field's meaning and the finish gate.
3. **Parse the finish summary prose.** Rejected. Prose is not a state, and an unusual line loses the number.

## Authors

Andro Marces

## Links

- [Issue #1899: Name the undeclared pull request of each batch loop on a repository with unreadable required checks](https://github.com/andromarces/agent-loops/issues/1899)
- [Pull request #1903: Name the undeclared pull request of a batch loop](https://github.com/andromarces/agent-loops/pull/1903)
- [adr/0106-foreground-batch-scheduling.md](0106-foreground-batch-scheduling.md)
- [adr/0114-report-an-exit-4-loop-as-needs-owner.md](0114-report-an-exit-4-loop-as-needs-owner.md)
- [adr/0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)
- [Implementation: batch supervisor](../src/batch/supervisor.mjs)
- [Implementation: batch loop records](../src/batch/loop-records.mjs)
- [Implementation: batch status](../src/batch/status.mjs)
- [Implementation: cleanup proof](../src/batch/cleanup.mjs)
- [Implementation: reconciliation](../src/batch/reconcile.mjs)
- [Implementation: transcript record reader](../src/lib/gate.mjs)
- [Tests: batch outcomes](../tests/batch/supervisor.outcomes.test.mjs)
- [Tests: cleanup](../tests/batch/cleanup.test.mjs)
- [Tests: reconciliation](../tests/batch/reconcile.test.mjs)
- [Tests: transcript record reader](../tests/lib/gate.test.mjs)
- [ADR Index](README.md)
