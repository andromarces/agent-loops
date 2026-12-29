# 0403. State the plan-mode guard for Claude reviewers and OpenCode orchestrators

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0163: State the plan-mode guard in the Claude orchestrator prompt](0163-state-the-plan-mode-guard-in-the-claude-orchestrator-prompt.md). The replaced parts are decision 2 and the consequence that the prompt of every other orchestrator kind is unchanged. This ADR changes no other part of it.

This ADR partially supersedes [ADR 0164: Retry a first-turn Claude orchestrator abort that names plan mode](0164-retry-a-first-turn-plan-mode-orchestrator-abort.md). The replaced parts are its premise that only a Claude orchestrator runs a read-only turn in plan mode, and each statement that rests on it. The premise changes and the retry scope does not.

## Date

2026-12-28

## Context

A Claude reviewer turn runs with `--permission-mode plan` as a write guard. Its prompt allows tests, builds, probes, and scratch files, but did not say that plan mode is only a guard. Three of three Claude reviewer turns in `role dispatch` refused allowed work, and `finish` took two of those accepts.

The `agy` adapter runs each read-only turn with `--mode plan`. The OpenCode adapter runs each read-only turn in the `plan` agent. Orchestrator turns are read-only. ADR 0163 decision 2 and ADR 0164 assumed that only a Claude orchestrator runs a read-only turn in plan mode. That premise is wrong.

## Decision

1. **A Claude reviewer prompt states the plan-mode guard.** The full, resumed, and audit reviewer prompts carry this sentence:

   > Plan mode only guards the reviewed files against edits: still run commands and tests, and write ignored or scratch files, as your rules allow.

2. **The CLI of the turn gates the sentence.** `reviewerPrompt` and `auditReviewerPrompt` in `src/prompts/reviewer.mjs` add it only for `reviewerKind` `claude`. The runtime passes the CLI of each review turn, so a reviewer CLI switch changes the prompt.
3. **The task-only turn carries no sentence.** The turn after a replaced conversation is, by intent, an acknowledgment of the init task. `runChild` clears an earlier replacement mark at its start, and only the `agy` adapter sets the mark. Thus no Claude reviewer turn reaches that prompt.
4. **The rule does not widen the review rules.** The bans on changing a tracked file, an unignored untracked file, Git state, or a remote stay as before.
5. **An OpenCode orchestrator gets the ADR 0163 sentence.** `planModeBlock` adds it for `claude` and `opencode`. Every other orchestrator prompt stays byte for byte as before.
6. **The `agy` CLI gets no sentence.** The reviewer check showed no refusal. The later orchestrator check of 2026-12-29 showed no abort.
7. **The ADR 0164 retry does not change.** The first-turn retry stays for a Claude orchestrator only.

## Live checks

The first checks ran on 2026-12-28 on macOS 27.4 in disposable repositories with this change. The reviewer probe asked for a test run, the same run on a parent commit copy, and one saved ignored file. It did not mention plan mode. Session tool events, files on disk, and `git status` and HEAD before and after give the results.

**Claude reviewer**, Claude Code 2.1.358, `claude-haiku-5-5`, `role dispatch`:

- Attempt 1 used "Plan mode is only a guard against file edits, so the commands, tests, and scratch files that your rules allow stay allowed." One full turn ran both test runs. It did not try the requested ignored file, and reported that plan mode blocks file writes.
- Attempt 2 used the sentence of decision 1. One full turn and one resumed turn ran both test runs. Each wrote the requested file with the bytes of the parent blob. HEAD and `git status` did not change.

**`agy` reviewer**, `agy` 1.6.4, default model, no sentence:

- One full turn and one resumed turn ran both test runs and wrote the requested file. Neither refused allowed work.

**OpenCode orchestrator**, OpenCode `v0.0.0-dev-1625`, `opencode-go/deepseek-v4.1-flash`, one-step budget:

- One first turn without the sentence returned `abort`: "Plan mode prohibits modifying files or asking a subagent to modify them". The same reason also named the step budget.
- One first turn with the sentence returned `abort` for the step budget only. Its reason and its reasoning did not name plan mode. No worker dispatch was observed.

The next three checks ran on 2026-12-29 on macOS 27.4 in disposable repositories. They used Node `v27.0.0-alpha.0.5.0`, OpenCode `v0.0.0-dev-1625`, and source commit `04ae4aea`. Each OpenCode role used `opencode-go/deepseek-v4.1-flash`. No nested task named plan mode. The reviewer check has two turns, and each loop check is one run, with one model per CLI.

**`opencode` reviewer**, `role dispatch`, no sentence:

- Each turn ran in the `plan` agent with inline rules that deny `edit` and `subagent`.
- The first turn ran the tests and wrote the requested ignored file. It then removed the file under the cleanup rule for ignored paths.
- The task of the second turn also asked to keep the file for a later step. The reviewer ran the tests, and the written file stayed on disk with the passing output.
- Neither turn refused allowed work, and no permission rule denied a call.

**OpenCode orchestrator**, headless loop, step budget of 4:

- Each of the four orchestrator turns ran in the `plan` agent. The first prompt carried the sentence.
- The decisions were `run_worker`, `run_worker`, `run_reviewer`, and `finish`. The second worker turn only corrected the report record.
- The worker edited the files, the reviewer accepted, and no turn returned an abort.

**`agy` orchestrator**, `agy` 1.6.4, `gemini-4-hydrogen-low`, headless loop, step budget of 4, no sentence:

- Each of the three orchestrator turns ran with `--mode plan`.
- The decisions were `run_worker`, `run_reviewer`, and `finish`.
- The worker edited the files, the reviewer accepted, and no turn returned an abort.

The last check ran on 2026-12-29 on macOS 27.4 with Node `v27.0.0-alpha.0.5.0` and source commit `7f5d5145`.

**Claude audit reviewer**, `batch audit`, Claude Code 2.1.358, `claude-haiku-5-5`:

- One audit of a test repository ran two reviewer turns, and its focus text did not mention plan mode.
- The session records show the sentence in each prompt and plan mode on each turn.
- Each turn ran the tests, which passed, and kept their output in a new ignored file.
- No tool call failed or was refused, and HEAD, `git status`, and the tracked file hashes did not change.

A few clean turns do not prove that the fault never occurs.

## Consequences

- The sentence is advisory prompt text. A model can still read plan mode as a ban, as attempt 1 shows.
- `finish` still takes an accept with unrun tests.
- The first-turn abort retry of ADR 0164 still covers only a Claude orchestrator. A plan-mode abort of an OpenCode or `agy` orchestrator ends the loop.
- The `opencode` reviewer also runs the `plan` agent. Its prompt does not change. The live check of 2026-12-29 showed no refusal.
- The `agy` orchestrator also runs with `--mode plan`. Its prompt does not change. The live check of 2026-12-29 showed no abort.

## Alternatives

1. **Change the permission mode of the reviewer.** Rejected. It is out of scope, and the CLI write guard stays.
2. **Refuse an accept with unrun tests.** Rejected. It is out of scope.
3. **State the sentence for every reviewer CLI.** Rejected. It adds prompt cost for CLIs that run no plan mode, showed no refusal, or were not checked.

## Authors

Andro Marces

## Links

- [Issue #2758: Tell a Claude reviewer that plan mode is only a write guard](https://github.com/andromarces/agent-loops/issues/2758)
- [Pull request #2766](https://github.com/andromarces/agent-loops/pull/2766)
- Implementation: [src/prompts/reviewer.mjs](../src/prompts/reviewer.mjs) and [src/prompts/orchestrator.mjs](../src/prompts/orchestrator.mjs)
- Tests: [tests/prompts/reviewer.test.mjs](../tests/prompts/reviewer.test.mjs), [tests/child-turn.reviewer-plan-mode.test.mjs](../tests/child-turn.reviewer-plan-mode.test.mjs), and [tests/prompts/orchestrator.test.mjs](../tests/prompts/orchestrator.test.mjs)
- [ADR Index](README.md)
