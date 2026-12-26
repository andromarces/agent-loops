# 0328. Compare the recorded undeclared pull request of a resumed batch loop

## Status

accepted

## Supersedes

This ADR partially supersedes four ADRs. Each row names the replaced part and the parts that stay in force.

| Replaced part                                                                                                                                                                         | Replaced by       | Parts in force                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md) decision 6 and alternative 1, for a batch resume                                       | Decisions 1 and 4 | Decisions 1 to 5, the consequences, alternatives 2 and 3, and decision 6 for a manual `--continue-from`                                                                                    |
| [ADR 0131](0131-name-the-undeclared-pull-request-of-a-batch-loop.md) decision 1: a missing, malformed, or non-integer record leaves the field null, for a loop with a recorded number | Decision 3        | The rest of decision 1, decisions 2 to 7, the consequences, and the alternatives                                                                                                           |
| [ADR 0178](0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md) decision 5: a merge does not make an undeclared number of an earlier attempt closing evidence                | Decision 3        | The rest of decision 5, the final-attempt rule included, and every part that [ADR 0179](0179-admit-an-issue-whose-only-open-closing-reference-names-another-repository.md) leaves in force |
| [ADR 0246](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md) decision 4: an absent undeclared declaration clears the stored one                                       | Decision 3        | The rest of decision 4, and every part that [ADR 0282](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md) leaves in force                                                   |

## Date

2026-12-26

## Context

A batch loop records `prUndeclared` when the runtime refuses to declare the pull request its worker opened. A resume gave the child no `--compare-head`, and an attempt with no `pr-undeclared` event replaced the recorded number with null. The loop then ended with no head compare and with `partial: true` and `no-pull-request` (issue #2584, and the probe record in ADR 0131).

## Decision

1. **Pass the compare.** A child of a loop that holds a recorded undeclared pull request and no declared one gets `--compare-head <n>`. The value is computed where every child launch passes: a resume, a queued relaunch, and a fallback relaunch. It needs no gate read.
2. **Declared pull requests and other shapes.** A declared pull request wins and keeps its path: `--pr` with `--require-ci`, or the [ADR 0186](0186-compare-the-head-of-a-declared-pr-whose-rulesets-cannot-be-read.md) compare. A `pr` item and a `review-only` loop get no flag from `prUndeclared`.
3. **Keep the record.** `prUndeclared` stays in the checkpoint, the summary, and `batch status` until an attempt records another pull request, declared or undeclared. A transcript with an unreadable declaration keeps it too. One rule names the pull request of an ended attempt: a declared one wins, a stored declared one wins, a `pr` item and a `review-only` loop hold no undeclared number, and an unreadable declaration keeps the stored values. Settlement, a control request with no settlement, an offline stop or task replacement, and the resume of a transcript use it. A task replacement and a settlement store its result. The resume of a transcript stores the undeclared number before any exit. That resume and a stop with no settlement store a declared pull request only when it replaces a stored undeclared number, so a loop with no stored number keeps the `pr` that its exit writes, and `batch status` gains no read for it. A merged pull request with that number proves success, and the number stays in `prUndeclared` with `pr` null. A merge that proves another pull request of the branch records that one in `pr` and clears `prUndeclared`. With no declared pull request, the closing evidence of a succeeded issue loop reads the number only when the last attempt holds a `head-compare` or `pr-undeclared` event for it, or a reconciliation read it as merged. Otherwise `pullRequestClosesIssue` is null, so the loop reads `partial: true` with `closing-reference-unread`.
4. **Batch only.** The runtime is unchanged. Only the flag that the batch passes restores the compare. A manual `--continue-from` without it keeps decision 6 of ADR 0053.
5. **No other pull request.** Decision 5 of ADR 0053 stays in force: a run with `--compare-head` resolves no other pull request. When the worker of a resumed attempt opens another one, the finish still compares the recorded one and refuses if it is closed, merged, or at another head.

## Consequences

- A resumed loop with a recorded undeclared pull request ends through the head compare.
- The head compare refuses a moved head, a closed or merged pull request, and an unreadable read. The reconciliation accepts a merged one through its own local-commit proof.
- A recorded exit of an attempt that compared and recorded no pull request succeeds with no closing read.
- A pull request that the worker of a resumed attempt opens is not recorded.
- A no-op resume writes no store file.

## Alternatives

1. **Restore the number in the runtime from the transcript.** Rejected. A manual continuation would claim a pull request that the caller did not name.
2. **Let the resumed worker turn resolve the pull request again.** Rejected. A resumed attempt can run no worker turn.

## Authors

Andro Marces

## Links

- [Issue #2584](https://github.com/andromarces/agent-loops/issues/2584)
- [Pull request #2598](https://github.com/andromarces/agent-loops/pull/2598)
- Supersedes (partially): [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md), [ADR 0131](0131-name-the-undeclared-pull-request-of-a-batch-loop.md), [ADR 0178](0178-mark-a-succeeded-loop-that-does-not-deliver-its-item.md), [ADR 0246](0246-resume-a-batch-loop-that-a-main-work-tree-change-stopped.md)
- Implementation: `startChild` in `src/batch/launch.mjs`, `finishSuccess` in `src/batch/supervisor.mjs`, `lastAttemptVouches` in `src/lib/gate.mjs`, `pullRequestOf` in `src/batch/controls.mjs`; documented in `docs/reference/batch.md` and `docs/reference/usage.md`
- Tests: `tests/batch/supervisor.recovery.test.mjs`, `tests/runtime.compare-head.test.mjs`, `tests/runtime.declare-pr.test.mjs`
- [ADR Index](README.md)
