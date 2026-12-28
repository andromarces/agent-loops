# 0403. State the plan-mode guard for Claude reviewers and OpenCode orchestrators

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0163: State the plan-mode guard in the Claude orchestrator prompt](0163-state-the-plan-mode-guard-in-the-claude-orchestrator-prompt.md). The replaced part is decision 2, which states the orchestrator rule for Claude only. Decision 1 and every other decision, consequence, and alternative stay in force.

## Date

2026-12-28

## Context

A Claude reviewer turn runs with `--permission-mode plan` as a write guard. Its prompt allows tests, builds, probes, and scratch files, but did not say that plan mode is only a guard. Three of three Claude reviewer turns in `role dispatch` refused allowed work, and `finish` took two of those accepts.

The `agy` reviewer runs with `--mode plan`. The OpenCode orchestrator runs the `plan` agent. ADR 0163 decision 2 and ADR 0164 assumed that only a Claude orchestrator runs a read-only turn in plan mode. The OpenCode check below shows that the assumption is wrong.

## Decision

1. **A Claude reviewer prompt states the plan-mode guard.** The full, resumed, and audit reviewer prompts carry one sentence. It reads: "Plan mode only guards the reviewed files against edits: still run commands and tests, and write ignored or scratch files, as your rules allow."
2. **The CLI of the turn gates the sentence.** `reviewerPrompt` and `auditReviewerPrompt` in `src/prompts/reviewer.mjs` add it only for `reviewerKind` `claude`. The runtime passes the CLI that runs the turn, so a reviewer CLI switch changes the prompt.
3. **The task-only turn omits it.** The turn after a replaced conversation runs no command, so the sentence has no use there.
4. **The rule does not widen the review rules.** The bans on changing a tracked file, an unignored untracked file, Git state, or a remote stay as before.
5. **An OpenCode orchestrator gets the ADR 0163 sentence.** `planModeBlock` adds it for `claude` and `opencode`. Every other orchestrator prompt stays byte for byte as before.
6. **The `agy` reviewer gets no sentence.** Its check showed no refusal.

## Live checks

All checks ran on 2026-12-28 on macOS 27.4 in disposable repositories with this change. The reviewer probe asked for a test run, the same run on a parent commit copy, and one saved ignored file. It did not mention plan mode. Session tool events, files on disk, and `git status` and HEAD before and after give the results.

**Claude reviewer**, Claude Code 2.1.358, `claude-haiku-5-5`, `role dispatch`:

- Attempt 1 used "Plan mode is only a guard against file edits, so the commands, tests, and scratch files that your rules allow stay allowed." One full turn ran both test runs. It did not try the requested ignored file, and reported that plan mode blocks file writes.
- Attempt 2 used the sentence of decision 1. One full turn and one resumed turn ran both test runs. Each wrote the requested file with the bytes of the parent blob. HEAD and `git status` did not change.

**`agy` reviewer**, `agy` 1.6.4, default model, no sentence:

- One full turn and one resumed turn ran both test runs and wrote the requested file. Neither refused allowed work.

**OpenCode orchestrator**, OpenCode `v0.0.0-dev-1625`, `opencode-go/deepseek-v4.1-flash`, one-step budget:

- One first turn without the sentence returned `abort`: "Plan mode prohibits modifying files or asking a subagent to modify them". The same reason also named the step budget.
- One first turn with the sentence returned `abort` for the step budget only. Its reason and its reasoning did not name plan mode. No worker dispatch was observed.

One or two clean turns do not prove that the fault never occurs. No live audit reviewer turn and no `opencode` reviewer turn ran. Issue #710 holds those checks and an OpenCode orchestrator dispatch check.

## Consequences

- The sentence is advisory prompt text. A model can still read plan mode as a ban, as attempt 1 shows.
- `finish` still takes an accept with unrun tests.
- The first-turn abort retry of ADR 0164 still covers only a Claude orchestrator. An OpenCode plan-mode abort ends the loop.
- The `opencode` reviewer also runs the `plan` agent. This change does not check it, and its prompt does not change.

## Alternatives

1. **Change the permission mode of the reviewer.** Rejected. It is out of scope, and the CLI write guard stays.
2. **Refuse an accept with unrun tests.** Rejected. It is out of scope.
3. **State the sentence for every reviewer CLI.** Rejected. It adds prompt cost for CLIs that showed no fault or run no plan mode.

## Authors

Andro Marces

## Links

- [Issue #2758: Tell a Claude reviewer that plan mode is only a write guard](https://github.com/andromarces/agent-loops/issues/2758)
- [Pull request #2766](https://github.com/andromarces/agent-loops/pull/2766)
- Implementation: [src/prompts/reviewer.mjs](../src/prompts/reviewer.mjs) and [src/prompts/orchestrator.mjs](../src/prompts/orchestrator.mjs)
- Tests: [tests/prompts/reviewer.test.mjs](../tests/prompts/reviewer.test.mjs), [tests/child-turn.reviewer-plan-mode.test.mjs](../tests/child-turn.reviewer-plan-mode.test.mjs), and [tests/prompts/orchestrator.test.mjs](../tests/prompts/orchestrator.test.mjs)
- [ADR Index](README.md)
