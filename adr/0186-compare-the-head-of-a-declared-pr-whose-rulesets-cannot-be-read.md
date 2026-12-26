# 0186. Compare the head of a declared PR whose rulesets cannot be read

## Status

accepted

Partially supersedes [ADR 0052](0052-verify-the-pr-head-in-a-headless-run-without-the-required-check-gate.md). This ADR replaces part of decision 3: the refusal of `--compare-head` for a continuation of a declared PR. It also replaces the consequence that such a continuation never takes the compare. Decisions 1, 2, 4, and 5 of ADR 0052 hold. A continuation of another declared PR still refuses the compare.

Partially supersedes [ADR 0043](0043-let-the-headless-runtime-declare-the-pr-a-worker-opens.md) decision 7. A continuation that passes the same-PR compare records no restored `pr-declared` event. Every other part of decision 7 holds.

Partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md), only when the gate read returns `rulesets-unreadable`. This ADR replaces the `--pr` and `--require-ci` flags of a resumed matching pull request in decision 10 step 5, in the matching-pull-request bullet of decision 11, and in acceptance check 11: the attempt gets `--compare-head <n>` and ends through the head compare. It also replaces, for a PR that the batch passes to the child, the required checks of decision 4's completion rule and the consequence that the pull-request declaration and the required-check gate decide completion: the run finishes through the head compare in place of the required checks. This ADR replaces no other part of ADR 0106.

Partially supersedes [ADR 0121](0121-mix-issue-pull-request-and-task-items-in-one-batch.md) decisions 4 and 5, only when the gate read returns `rulesets-unreadable`. This ADR replaces the sentence that a `pr` item child in `work-first` or `review-first` gets `--pr <n>` and `--require-ci <n>`, and the same flags in acceptance check 1. It also replaces the `--require-ci` end of a task item in decision 5, acceptance check 12, and owner decision 3, for a resumed attempt whose declared pull request the batch passes: that attempt ends through the head compare. Both flags stay on every other result of the gate read.

## Date

2026-12-01

## Context

A batch `pr` item in `work-first` or `review-first` passes `--pr <n> --require-ci <n>` to its headless child (#2101). A private repository on the GitHub Free plan answers the rulesets read with a 403. The child then refuses the declaration at init, before any turn. The loop fails with `exit-1`, and it spends 0 steps. An `issue` item works on the same repository, because its worker opens the PR and the run takes the undeclared head-compare path. The same push covers `resume.pr`, which a resumed issue loop passes for its declared PR.

## Decision

1. **Structured reason.** `unreadableGateReason` returns `{ code, message }` or null. The code is `rulesets-unreadable` for the one refusal the read reports. No caller matches the message text.
2. **Batch fallback.** Before the child spawn, the batch runs the gate read for the PR that the child declares. Only `rulesets-unreadable` makes it pass `--compare-head <n>`, with no `--pr` and no `--require-ci`. Every other outcome keeps the declaration, and every other `--pr` refusal stays fatal.
3. **Covered launches.** A `pr` item in `work-first` or `review-first`, and a resumed loop whose `resume.pr` names its declared PR. A `review-only` launch takes no PR flag, so its argv stays the same.
4. **Same-PR continuation.** The runtime accepts `--compare-head <n>` with `--continue-from` when the earlier transcript declared PR `<n>`. The runtime runs the gate read once for this case, and only a `rulesets-unreadable` result lets the compare replace the declaration. Any other result, a failed or timed-out read included, refuses the compare at init. The declared gate stays, and a cancel ends the run. The compare replaces the declaration, so the run declares nothing and records no restored `pr-declared` event. A compare of another PR is refused.
5. **Finish.** The fallback child finishes through the head compare of ADR 0052 and ADR 0053. The finish reads no required-check source and claims no check result.

## Consequences

- A `pr` item and a resumed loop run on a repository whose rulesets read returns 403, and end through the head compare.
- The batch runs the gate read once per declared-PR launch. The runtime runs it at startup for a `--pr` run that restored no declaration and for a same-PR `--compare-head` continuation. A resumed child that restored its declaration reads nothing at startup.
- A same-PR compare on a continuation costs one more read at the runtime start. Any other result then refuses that compare, so a failing required check still refuses the finish.
- The transcript of a fallback child holds no `pr-declared` event. The batch still names the PR from the item number or the earlier declaration.
- A compare of another PR beside a continuation stays refused.

## Live probes (2026-12-26)

A batch `pr` item ran in `work-first` and in `review-first` on the private Free-plan repository `andromarces/agent-loops-live-tests` (the test repository), whose `rulesets` and `rules/branches/main` reads answered HTTP 403 (issue #710). Source `140133d6`, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, git 2.56.1.windows.2, gh 2.108.0, agent-loop 0.10.0, Claude Code 2.1.358. Every role requested `haiku`. The transcripts record `claude-sonnet-5-6` for the orchestrator and the reviewer, and `claude-haiku-5-5` for the worker. Times are UTC. One attempt.

- Batch `20261225-234921-13c7f76a`, `--items-file` with two `pr` items, `--loops 2 --max-steps 6 --timeout 240 --work-tree-root <dir>`, 2026-12-25 23:49:21 to 23:52:40, exit 0.
- Each launch logged `the rulesets of PR <n> cannot be read, so the child compares the PR head at finish instead of declaring it`. Each child got `--compare-head <n>`, with no `--pr` and no `--require-ci`.
- `work-first`, PR 35 of the test repository: worker, reviewer (accept), a `head-compare` event, `succeeded`, 2 steps. Reviewed head and PR head `729b5b3f429c4c08de2deda25089e82c7b7d972a`.
- `review-first`, PR 36 of the test repository: reviewer (reject), worker, reviewer (accept), a `head-compare` event, `succeeded`, 3 steps. Reviewed head and PR head `dfd99f760ba94b4f96ce07ed5824f1e44f34fdac`.
- No transcript holds a `pr-declared`, `pr-undeclared`, or `unresolved-compare` event.
- `batch status` showed `succeeded` with `pr` 35 and 36, and `prUndeclared: null`.
- Control, on PR 35 of the test repository after the batch: a headless run with `--pr 35 --require-ci 35` and no `--compare-head`, 2026-12-25 23:53:16 to 23:53:19, exit 1, no event and no turn. The error starts with `--pr 35 is refused: the repository rulesets could not be read`.

## Alternatives

1. **Fall back inside the child runtime.** Rejected. The fallback child still receives `--pr`, and the refused declaration stays in its argv.
2. **Retry the child with a second argv after a distinct exit code.** Rejected. It starts one extra child for every declared PR item.
3. **Keep the refusal for every continuation.** Rejected. A resumed loop on such a repository cannot finish through the compare.

## Authors

Andro Marces

## Links

- [Issue #2101](https://github.com/andromarces/agent-loops/issues/2101)
- [Pull request #2110](https://github.com/andromarces/agent-loops/pull/2110)
- Supersedes (partially): [ADR 0052](0052-verify-the-pr-head-in-a-headless-run-without-the-required-check-gate.md)
- Supersedes (partially): [ADR 0043](0043-let-the-headless-runtime-declare-the-pr-a-worker-opens.md)
- Supersedes (partially): [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- Supersedes (partially): [ADR 0121: Run issue, pull request, and free-text task items in one batch](0121-mix-issue-pull-request-and-task-items-in-one-batch.md)
- Related: [ADR 0045](0045-gate-the-finish-on-the-pr-that-the-headless-runtime-declares.md), [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)
- Implementation: `compareHeadFallback` and `childArguments` in `src/batch/worker.mjs`, `startChild` in `src/batch/launch.mjs`, `unreadableGateReason` in `src/lib/checks/ci-gate.mjs`, `refuseDeclaredPrConflict` in `src/lib/gate.mjs`, `readableCompareRefusal` in `src/lib/gate-refusal.mjs`; documented in `docs/reference/batch.md` and `docs/reference/usage.md`
- [ADR Index](README.md)
