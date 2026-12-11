# 0233. Retry a transient pre-declare read inside its bound

## Status

partially-superseded

Superseded part: the single read of `role declare-pr` in decision 1, and the single read of
`role declare-pr` and of the interactive `role dispatch` init with `--pr` in decision 7,
are superseded by [ADR 0235](0235-retry-a-transient-read-before-the-interactive-pr-declaration.md).
Parts in force: the refusal rule of decision 7, the retry classification, the bound, the outcomes,
and the single read of the headless start-of-run `--pr` refusal and the compare-head init read in
`src/runtime.mjs` and of `compareHeadFallback` in `src/batch/worker.mjs`.

This ADR supersedes no part of another ADR. It adds a retry to the read that precedes the
worker-opened PR declaration of [ADR 0043](0043-let-the-headless-runtime-declare-the-pr-a-worker-opens.md)
and the refusal that [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)
records.

## Date

2026-12-11

## Context

Issue #2267 observed a headless batch loop whose pre-declare read failed once with
`gh repo view failed: HTTP 504: 504 Gateway Timeout`. `unreadableGateReason` warned and returned
null, because the gate can read the sources at finish, so the runtime declared the PR. Every later
read of the repository rulesets then settled the Free-plan 403. The reviewer accepted the head, and
the finish was refused because the declared run's gate could not read the sources. The loop could
end only through `abort`.

The six other loops in the same batch hit the 403 before declaring, stayed undeclared, and finished
through the head compare. Only the transient 504 separated the failed loop from them. The read that
the check wait already retries has the same failure classes: a clean server error and a known
transport failure. The pre-declare read used none of that retry. The wait introduced this retry in
#1025 and #1312. Its ADRs record the bound and the state rules, and no ADR records the retry
itself.

## Decision

1. **Retry the pre-declare read only.** `declareWorkerPr` sets `retryTransient` on the
   `unreadableGateReason` call that `resolveWorkerPr` runs before it declares a worker-opened PR.
   Every other caller keeps its one read: the headless start-of-run `--pr` refusal, the
   compare-head init read in `runLoop`, and `compareHeadFallback` in `src/batch/worker.mjs`.
   The earlier single read of `role declare-pr` in `src/role/` and of the interactive
   `role dispatch` init with `--pr` is superseded by
   [ADR 0235](0235-retry-a-transient-read-before-the-interactive-pr-declaration.md).
2. **Reuse the wait's classification, and add the classic-protection text form.** A retry happens
   only for a clean server error (HTTP 500, 502, 503, 504), a known transport failure, or a failure
   whose trimmed text ends with `(HTTP 500)`, `(HTTP 502)`, `(HTTP 503)`, or `(HTTP 504)` from
   the classic-protection read, including a text that spans several lines. The first two use the classifier that `wait-checks` applies: the
   `transient` tag of a read, or `isCleanServerError` and `isTransportFailure` over the reply
   that a failed `gh pr view` or `gh repo view` carries. The classic-protection read runs without
   `--include`, so its server error reaches the caller as that text. The text form lives only in
   the pre-declare retry predicate. The classic-protection read itself, the `--require-ci` gate,
   `wait-checks`, and every other caller keep their behavior.
3. **One bound.** Every retry runs inside the existing `readTimeoutMs` bound of that read. No bound
   or timeout grows. The clock decides whether a retry may start: the deadline is fixed at entry,
   and a retry starts only while `now` is before it, never from whether a deadline timer fired. The
   whole confirm read, every retry included, returns at the cap of the bound plus the child-exit
   grace a single read already has. A retry gets no extra grace. A retry child that is still exiting
   at that cap is left to the runner's kill and settles in the background; the call does not await
   it. This is an approved known limit.
4. **A settled refusal stays a refusal.** A retry that settles the rulesets as unreadable, such as
   the Free-plan 403, returns the structured `rulesets-unreadable` reason. The PR stays undeclared,
   and the finish passes through the head compare of ADR 0053 and ADR 0052.
5. **A readable retry declares.** A retry that reads readable sources declares the PR as the first
   successful read does, and the `--require-ci` gate applies to that PR at finish.
6. **The other outcomes stay.** A failure that lasts to the cap, a non-retryable failure (any
   other status or unknown text), and a cancel keep their current outcome: the first two warn and
   let the declaration proceed. A cancel during the retry pause or during a retry is reported
   exactly as a cancel during the first read. At `unreadableGateReason` it rejects with
   `isCanceled` and logs nothing, and at the runtime `resolveWorkerPr` returns the same
   `the PR read failed: ...` result that the runtime logs, so the run stays undeclared. No cancel
   behavior changes.
7. **The interactive declaration keeps its refusal.** ~~`role declare-pr` and the interactive
   `role dispatch` init with `--pr` each keep their one read.~~ Superseded by
   [ADR 0235](0235-retry-a-transient-read-before-the-interactive-pr-declaration.md), which retries
   that single read inside its bound for both entry points. The refusal rule stays in force.
8. **Tests.** In-process tests with scripted `gh` replies cover the 504-then-403 case that ends
   through the head compare, the multiline classic-protection 502 then Free-plan 403 case, the
   transport-then-readable case that declares and still gates, the server error that lasts to the
   cap, the 4xx that is not retried, the read that returns at the bound plus one child-exit grace
   while a retry is still running, no second read when the clock is past the deadline though the
   timer has not fired, a cancel during the retry pause and during a retry compared with a cancel
   during the first read, and one existing caller that still makes one read on a 5xx.

## Consequences

- A transient failure of the pre-declare read no longer leaves a declared run that no finish can
  pass on a repository whose rulesets are unreadable. The run declares nothing and finishes through
  the head compare after a reviewer accept.
- A transient failure on a readable-source repository can now cost one or more extra reads inside
  the bound before the PR is declared. The declaration is otherwise unchanged.
- A read that keeps failing to the bound still declares, so the run keeps the earlier warn-and-declare
  outcome rather than spending the run on the read.
- The pre-declare read can make more than one `gh` call, and at the cap it can return while a
  retry child is still exiting. The runner's kill settles that child in the background. The other
  callers of `unreadableGateReason` still make one read, except the single read of
  `role declare-pr` and of the interactive `role dispatch` init with `--pr`, which
  [ADR 0235](0235-retry-a-transient-read-before-the-interactive-pr-declaration.md) retries.

## Alternatives

1. **Move a later declared run to the head compare when a re-read settles the rulesets as
   unreadable.** Not taken for this change. It changes the finish path of a declared run and needs a
   new declaration state, while the retry keeps the declaration decision in one place.
2. **Retry every caller of `unreadableGateReason`.** Not taken. The headless start-of-run `--pr`
   refusal and the compare-head reads are operator decisions with their own prompt, and issue #2267
   covers only the worker-opened declaration.
   [ADR 0235](0235-retry-a-transient-read-before-the-interactive-pr-declaration.md) later applied
   the retry to the single read of `role declare-pr` and of the interactive `role dispatch` init
   with `--pr`, for the reason that a declared run there can never finish either.
3. **Give the retry its own longer bound.** Not taken. It would grow the bound of a read that sits
   before every worker-opened declaration, and the existing bound already covers a few attempts.

## Authors

Andro Marces

## Links

- [Issue #2267: A transient pre-declare read failure declares a worker-opened PR whose finish the unreadable rulesets then refuse](https://github.com/andromarces/agent-loops/issues/2267)
- [Pull request #2270: Retry a transient pre-declare read inside its bound](https://github.com/andromarces/agent-loops/pull/2270)
- Related: #1097, #1025, #1312
- [ADR 0043: Let the headless runtime declare the PR that a worker opens](0043-let-the-headless-runtime-declare-the-pr-a-worker-opens.md)
- [ADR 0053: Compare the head of a worker-opened PR that the runtime refused to declare](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)
- [ADR 0052: Verify the PR head in a headless run without the required-check gate](0052-verify-the-pr-head-in-a-headless-run-without-the-required-check-gate.md)
- [ADR 0186: Compare the head of a declared PR whose rulesets cannot be read](0186-compare-the-head-of-a-declared-pr-whose-rulesets-cannot-be-read.md)
- [ADR 0048: Bind the wait-checks states to the PR head commit](0048-bind-the-wait-checks-states-to-the-pr-head-commit.md)
- [ADR 0192: Allow repeated check waits in one headless turn](0192-allow-repeated-check-waits-in-one-headless-turn.md)
- Implementation: `unreadableGateReason`, `isTransientRead`, and `readWithinGrace` in `src/lib/checks/ci-gate.mjs`, `prInfo` and `repoSlug` in `src/lib/checks/ci-required-sources.mjs`, `declareWorkerPr` in `src/runtime.mjs`; documented in `docs/reference/usage.md`, `src/help.mjs`, and `src/prompts/orchestrator.mjs`
- Tests: `tests/runtime.declare-pr.test.mjs`, `tests/lib/checks/ci-gate.unreadable-gate.test.mjs`, `tests/batch/worker.test.mjs`
- [ADR Index](README.md)
