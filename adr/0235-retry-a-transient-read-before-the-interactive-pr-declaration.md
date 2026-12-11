# 0235. Retry a transient read before the interactive PR declaration

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0233: Retry a transient pre-declare read inside its
bound](0233-retry-a-transient-pre-declare-read-inside-its-bound.md), in one part only: the
single read of the required-check sources that `role declare-pr` in its decision 1 and
decision 7, and the interactive `role dispatch` init with `--pr` in its decision 7, each
kept. It extends the same retry to that single read for both interactive entry points, which
call `refuseUnreadableGate`. The refusal rule of decision 7 and every other part of ADR 0233
stay in force.

## Date

2026-12-11

## Context

Issue #2272 observed the gap that ADR 0233 left open. A `role declare-pr` call, or an
interactive init with `--pr`, reads the required-check sources of the PR base once. A read
that fails for a reason other than unreadable rulesets warns and does not refuse, so the run
is declared. On a repository whose rulesets return the Free-plan 403, that declaration can
never finish: the `--require-ci` gate refuses every finish because it cannot read the
sources, and the run can end only through `abort`.

Only a transient failure separates that run from one whose first read settles the 403. ADR 0233
already retries the same failure classes for the read that precedes the worker-opened PR
declaration. The interactive declaration paths kept one read by the scope decision of #2267.

## Decision

1. **Retry the interactive declaration read only.** `refuseUnreadableGate` in
   `src/role/state.mjs` sets `retryTransient` on its `unreadableGateReason` call. That
   function serves `role declare-pr` and the interactive `role dispatch` init with `--pr`.
   Every other caller keeps the default single read: the headless start-of-run `--pr` refusal
   and the compare-head init read in `src/runtime.mjs`, and `compareHeadFallback` in
   `src/batch/worker.mjs`.
2. **Reuse ADR 0233's classification.** A retry happens for a clean server error (HTTP 500,
   502, 503, 504), a known transport failure, or the classic-protection text that ends with
   `(HTTP 500)`, `(HTTP 502)`, `(HTTP 503)`, or `(HTTP 504)`, on one line or across
   several lines. No classifier is added. The text form stays in the pre-declare retry
   predicate, where ADR 0233 put it.
3. **Reuse ADR 0233's bound.** The retry runs inside the existing `readTimeoutMs` bound of the
   read. The deadline is fixed from the clock at entry, and no retry starts at or after it. No
   bound or timeout grows. The whole read returns at that deadline plus the child-exit grace one
   read has, and a retry child still exiting at that cap is left to the runner's kill. The call
   does not await it.
4. **The outcomes are ADR 0233's.** A retry that settles the Free-plan 403 refuses the
   declaration with the same refusal text as a first-read 403. A retry that reads readable
   sources declares. A failure that lasts to the cap keeps the warn-and-declare outcome, and so
   does a non-retryable failure. A cancel keeps the behavior of a cancel during the first read.
5. **ADR 0233 is partially superseded.** Its decision 1's rule that `role declare-pr` keeps its
   one read, and decision 7's rule that `role declare-pr` and the interactive `role dispatch`
   init with `--pr` each keep that read, are replaced by this ADR. Decision 7's refusal rule and
   the rest of ADR 0233, including the classification, the bound, the outcomes, and the single
   read of every other caller, stay in force.
6. **Tests and docs.** In-process tests with scripted `gh` replies cover each entry point with a
   transient failure then the Free-plan 403, and with a transient failure then readable sources.
   They also cover a non-retryable failure with no retry, no retry at or after the deadline, the
   classic-protection text form on one line and across several lines, and a non-role caller that
   still makes one read. The interactive orchestrator documentation states the retry.

## Consequences

- A transient failure of the interactive declaration read no longer leaves a declared run that no
  finish can pass on a repository whose rulesets are unreadable. The run declares nothing and can
  finish through the head compare.
- A transient failure on a readable-source repository can cost one or more extra reads inside the
  bound before the declaration. The declaration is otherwise unchanged.
- A read that keeps failing to the bound still declares, so the interactive run keeps the earlier
  warn-and-declare outcome.
- The headless start-of-run `--pr` refusal, the compare-head init read, and
  `compareHeadFallback` still make one read.
- The interactive declaration read can make more than one `gh` call, and at the cap it can
  return while a retry child is still exiting. The runner's kill settles that child in the
  background.

## Alternatives

1. **Retry every caller of `unreadableGateReason`.** Not taken. The headless start refusal and
   the compare-head reads are separate decisions, and issue #2272 names the interactive
   declaration only.
2. **Re-read the sources at finish instead of at the declaration.** Not taken. It moves the
   decision after the run has spent turns on a PR that no finish can pass, and it needs a new
   declaration state.
3. **Give the interactive read its own longer bound.** Not taken. It would grow the bound of a
   read that sits before every interactive declaration, and the existing bound already covers a
   few attempts.

## Authors

Andro Marces

## Links

- [Issue #2272: Retry a transient read before role declare-pr or an init with --pr declares a PR](https://github.com/andromarces/agent-loops/issues/2272)
- [Pull request #2275: Retry a transient interactive PR declaration read](https://github.com/andromarces/agent-loops/pull/2275)
- [ADR 0233: Retry a transient pre-declare read inside its bound](0233-retry-a-transient-pre-declare-read-inside-its-bound.md)
- Related: #2267, #2270
- [ADR 0041: Declare the run PR after init with declare-pr](0041-declare-the-run-pr-after-init-with-declare-pr.md)
- [ADR 0053: Compare the head of a worker-opened PR that the runtime refused to declare](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)
- Implementation: `refuseUnreadableGate` in `src/role/state.mjs`; `unreadableGateReason` in `src/lib/checks/ci-gate.mjs`
- Docs: `docs/orchestrator/pr-declaration.md`
- Tests: `tests/role/index.declare-pr.test.mjs`, `tests/role/index.init.test.mjs`, `tests/lib/checks/ci-gate.unreadable-gate.test.mjs`, `tests/runtime.require-ci.unreadable-sources.test.mjs`
- [ADR Index](README.md)
