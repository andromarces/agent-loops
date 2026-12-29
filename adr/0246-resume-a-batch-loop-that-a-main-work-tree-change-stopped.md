# 0246. Resume a batch loop that a main work tree change stopped

## Status

partially-superseded

Partially superseded by [ADR 0282: Order the main work tree owner stop before the worker fallback](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md). The replaced part is decision 5's continuation for a worker result that carries `refusedModel` and a main work tree change. That continuation uses the fallback worker model, never the refused model, and fails when no usable fallback exists. Every other decision stays in force.

Partially superseded by [ADR 0328: Compare the recorded undeclared pull request of a resumed batch loop](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md). The replaced part is decision 4's clause that an absent undeclared declaration clears the stored one. The rest of decision 4 stays in force.

Partially superseded by [ADR 0371: Check for a held Claude session before every resumed batch attempt](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md). The replaced part is decision 2's rule that an answer to another decision never skips the stop. The replaced case is a held-session stop or a claim stop that followed an answer to this decision. The gate still runs. Every other decision stays in force.

Partially superseded by [ADR 0405: Stop a headless run on a main work tree change](0405-stop-a-headless-run-on-a-main-work-tree-change.md). The replaced parts are decision 1's definition of an aborted attempt, and decision 7. Decision 3's `failed` result is also replaced for a pending runtime stop, except after an exit 1 that the supervisor settles. Every other part stays in force.

## Superseded by

[adr/0282-order-the-main-work-tree-stop-before-the-worker-fallback.md](0282-order-the-main-work-tree-stop-before-the-worker-fallback.md) partially supersedes this ADR for a refused worker result. The owner stop still comes first, and the answered continuation now uses the fallback worker model, or fails naming the refused model.

[adr/0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md) partially supersedes this ADR. The checkpoint of the stop keeps the stored undeclared pull request when the attempt records no other one.

[adr/0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md](0371-check-for-a-held-claude-session-before-every-resumed-batch-attempt.md) partially supersedes this ADR. A stop before the resumed attempt keeps the earlier answer to this decision. The gate still runs.

[adr/0405-stop-a-headless-run-on-a-main-work-tree-change.md](0405-stop-a-headless-run-on-a-main-work-tree-change.md) partially supersedes this ADR. The runtime now ends a headless run itself and marks the worker result. The headless prompt holds no stop rule, and a loop with a pending runtime stop can wait for its gate.

## Supersedes

This ADR partially supersedes
[ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced parts are decision 10's sentence that a loop which ended 1, 2, or 4 is `failed`,
and decision 12's rule that a loop which ends on a nonzero headless exit is `failed`. They are
replaced for one case only: the aborted final attempt carries a non-empty `mainWorkTreeChanged`
field of its last worker turn, the loop work tree is clean, and its branch head is pushed. That
loop stops `needs-owner` with reason `main-work-tree-changed`. Every other exit 1 and every exit 2
keeps decision 10 and decision 12.

This ADR partially supersedes
[ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md).
The replaced part is decision 1's rule that an `abandon` answer ends a loop with reason
`owner-abandoned`, for the `main-work-tree-changed` reason only: that answer records `aborted`,
the reason the stop recorded. Every other decision, consequence, and acceptance check of ADR 0110
stays in force, including the decision protocol, the slot release, and the option list.

## Date

2026-12-14

## Context

Issue #2299 observed a batch of five issue loops in one repository. During the first worker turn of
every loop, the owner committed a one-line `.mcp.json` fix in the main work tree, and every worker
envelope reported `mainWorkTreeChanged`. The orchestrator followed the rule "stop the run, and
leave the change to the user", so all five loops ended `failed` with reason `aborted`. Each loop
had already pushed its branch and opened its pull request. `batch resume` retried only a
`setup-failed` loop with no attempt, so the owner removed each kept work tree by hand and started a
new batch of `pr` items. A second batch lost one loop the same way when a `git pull` of the default
branch ran during a worker turn, and a third batch was needed.

The main work tree change is not the loop's own state. The loop has its work tree, branch,
transcript, remaining steps, and pull request, and the orchestrator stopped it for a condition the
owner checks and resolves outside the loop.

[ADR 0080](0080-report-a-main-work-tree-change-inside-a-turn-window.md) and
[ADR 0100](0100-arm-the-main-work-tree-watch-before-the-child-turn.md) make the runtime report that
change. [ADR 0242](0242-report-a-fast-forward-that-keeps-unchanged-local-edits.md) keeps a clean
fast-forward out of the field, so a non-empty field names a change that the owner sees. The batch
already owns a stop that needs its owner, with the decision protocol of
[ADR 0110](0110-release-batch-slots-on-owner-decisions.md) and the continuation of
[ADR 0219](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md).

## Decision

1. **Runtime data selects the stop.** The condition is the aborted final attempt of the loop whose
   last worker result event in its final `continued` segment carries a non-empty array in the
   runtime-owned `mainWorkTreeChanged` field, with the abort action as the last non-gate event. The
   abort reason text never selects the decision; it stays the failure detail. An absent, empty, or
   malformed field, a run that did not end aborted, and a last worker turn without the field select
   nothing.
2. **One shared stop.** Both exit paths call one helper before they record the failure: the live
   child exit in `finishChild`, and the recorded-exit reconciliation of a resume in
   `continueLoop`. The helper reads the condition from the runtime data and returns whether it
   recorded the new state, so no path adds a second copy. A recovery that meets the recorded abort
   reads the gate again, and only an answer to this decision with a work tree that still passes the
   gate continues; an answer to another decision never skips the gate or the stop. The work tree and
   remote reads run only when the worker-envelope evidence and the attempt accounting pass; the
   answer check decides only whether an answered stop continues. A stop whose answer belongs to
   another decision records a fresh `main-work-tree-changed` decision after the same reads.
3. **The decision is offered only for a clean, pushed loop.** An explicit
   `git status --porcelain --untracked-files=all` read of the loop work tree must be clean, and the
   local head must equal the remote branch head that `git ls-remote --heads origin` reports. A dirty
   or untracked work tree, an absent or different remote branch, and a failed, timed-out, or
   unreadable read keep `failed` with reason `aborted`, unchanged.
4. **The stop records `needs-owner`.** The reason is `main-work-tree-changed`. The evidence names
   the changed paths from the envelope, never file content. The decision holds exactly the two
   normal options, `resume` and `abandon`, and recommends `resume`. The loop keeps its claim, work
   tree, branch, transcript, remaining steps, and pull request. The checkpoint holds the report of
   the finished attempt ([ADR 0115](0115-batch-loop-final-report.md)) and the pull request that the
   transcript declares, with an absent undeclared declaration clearing the stored one
   ([ADR 0131](0131-name-the-undeclared-pull-request-of-a-batch-loop.md)), on the live path and on
   the recorded-exit path. (The clause about an absent undeclared declaration is superseded by
   [ADR 0328](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md).) The report is the one that the `pr-head-unresolved` stop stores, computed
   by the same helper, so a later `abandon` leaves both the pull request and the report in the
   failed checkpoint.
5. **`resume` reuses the existing continuation.** After `batch answer <item> resume`, `batch resume`
   passes the recorded abort and continues the same transcript on the same work tree and branch
   with the remaining steps, through the continuation that the provider-safety fallback relaunch
   uses. No second continuation path is added, and `--max-steps` keeps the remaining budget.
6. **`abandon` keeps the failure it was.** The answer ends the loop as `failed` with reason
   `aborted` and releases its claim. Its work tree, branch, and pull request stay, as before.

   Note, 2026-12-29 (issue #2796): the claim release in this decision is a request. `releaseOwnClaim` in `src/batch/store.mjs` can keep the claim, as the [note in ADR 0106](0106-foreground-batch-scheduling.md) states. Decision 4 leaves any existing claim in place, and its status does not prove ownership.

7. **The orchestrator rule stays.** The rule "stop the run, and leave the main work tree change to
   the user" is unchanged. The batch reads the recorded runtime data; the orchestrator prompt keeps
   its stop.
8. **One read point for every loop shape.** The stop is computed before any reconciliation, so an
   issue loop in `work-first`, an issue loop with an open pull request, a pull request item, and a
   `review-only` launch all reach it.

## Consequences

- A loop that only stopped for a main work tree change can continue in the same batch. The owner
  checks the change first. That loop needs no hand removal of its work tree and no new batch.
- A loop whose work tree is dirty, whose branch is not pushed, or whose reads fail keeps the
  `aborted` failure and needs its owner as before.
- The decision names the changed paths only, so file content never reaches an owner decision.
- A resumed attempt spends the remaining steps of the loop; a zero remainder fails the loop with
  `step-budget-exhausted` before reconciliation.
- An abandoned loop is `failed` with reason `aborted`, so its batch report matches the report it
  had before this change.
- The batch reads Git once per aborted loop with this field, and only after the field is present.

## Alternatives

1. **Key the stop on the abort reason text.** Not taken. The reason is free text, and a provider
   message, a capacity error, or a translated sentence can repeat it.
2. **Offer the decision for every aborted loop.** Not taken. A dirty work tree or an unpushed branch
   is the loop's own state, so a resume could discard work or report a state the remote never had.
3. **Add a second continuation for this case.** Not taken. The fallback relaunch can already continue a
   stopped attempt on the same work tree, branch, and transcript.
4. **Keep the failed loop and document a new batch.** Not taken. The issue asks for one batch, and
   the loop still holds everything a resume needs.

## Authors

Andro Marces

## Links

- [Issue #2299: Let a batch loop that aborts for a main work tree change continue in the same batch](https://github.com/andromarces/agent-loops/issues/2299)
- [PR #2308: Resume a batch loop that a main work tree change stopped](https://github.com/andromarces/agent-loops/pull/2308)
- [ADR 0080: Report a main work tree change that a turn restores inside its window](0080-report-a-main-work-tree-change-inside-a-turn-window.md)
- [ADR 0100: Arm the main work tree watch before the child turn](0100-arm-the-main-work-tree-watch-before-the-child-turn.md)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- [ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md)
- [ADR 0114: Report an exit 4 batch loop as needs-owner](0114-report-an-exit-4-loop-as-needs-owner.md)
- [ADR 0200: Resume a setup-failed batch loop that has no attempt](0200-resume-a-setup-failed-loop-with-no-attempt.md)
- [ADR 0204: Stop one batch loop or replace its task without interrupting the others](0204-stop-one-batch-loop-or-replace-its-task.md)
- [ADR 0219: Continue a batch loop with a fallback reviewer after a provider-safety refusal](0219-continue-a-batch-loop-with-a-fallback-reviewer-after-a-provider-safety-refusal.md)
- [ADR 0228: Resume a batch loop whose task was replaced before its first push](0228-resume-a-batch-loop-whose-task-was-replaced-before-its-first-push.md)
- [ADR 0229: Resume a task replacement that stopped a worker turn with uncommitted edits](0229-resume-a-task-replacement-that-stopped-a-worker-turn-with-uncommitted-edits.md)
- [ADR 0242: Report a fast-forward that keeps unchanged local edits as mainWorkTreeFastForward](0242-report-a-fast-forward-that-keeps-unchanged-local-edits.md)
- Code:
  - Recorded-condition reader: `mainWorkTreeChangedFromData` in `src/batch/steps.mjs`
  - Clean and pushed read: `isWorkTreeCleanAndPushed` in `src/batch/git.mjs`
  - One stop and continuation: `recordMainWorkTreeChangeStop`, `finishChild`, and `continueLoop` in `src/batch/supervisor.mjs`
  - Decision reason and abandon reason: `abandonReasonFor` in `src/batch/decisions.mjs`
- Docs: `docs/reference/batch.md`, `docs/orchestrator/batch-runs.md`, and the batch help in `src/batch/cli.mjs`
- Tests: `tests/batch/supervisor.recovery.test.mjs`
- [ADR Index](README.md)
