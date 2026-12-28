# 0260. Deduplicate, move, and gate the worker body-edit rules

## Status

partially-superseded

Partially superseded by [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md) in part: decision 4's rule that a resumed turn sends the ADR 0256 delta, which holds no body-edit rule. Decision 4's other rules stay in force: the gate renders the rules for a known PR or an issue task, callers pass the known PR through one shared gate input, the gate decides each full turn and each carrying resumed turn, and the push, hook-output, PR-body, closing-issues, commit-link, and staging rules render on full turns.

Partially superseded by [ADR 0284](0284-keep-the-pr-body-a-whole-change-description-after-fix-turns.md) in two parts of decision 4. The first replaced part is the rule that a resumed turn sends the ADR 0256 delta, which holds no body-edit rule. It is replaced as far as it keeps the PR-body rule on full turns. The second is the statement that the PR-body rule renders as before. It is replaced as far as the rule's content changes. Decision 4's other rules stay in force. The gate renders the rules for a known PR or an issue task. Callers pass the known PR through one shared gate input. The push, hook-output, closing-issues, commit-link, and staging rules still render as before.

Partially superseded by [ADR 0389](0389-add-the-tool-output-rule-and-gate-prompt-rules.md) in part: decision 3 and the full placement clause of decision 4 for a no-shell worker. The hook-output text changes and closing issues is gated. A no-shell worker omits the lock, read, write, `gh issue edit`, and diff rules. It carries `BODY_DIFF_CHECK`, `NO_SHELL_BODY_EDIT_RULE`, and `taskIssueProtectionRule`. Every other part stays in force.
Partially superseded by [ADR 0388](0388-add-read-and-replace-forms-to-body-lock.md) in the rendered `body-diff` step, the restore copy in the rendered path, and the docs rule that names `body-diff`. The gate rules, the `body-diff` command, and every other part stay in force.

## Superseded by

[ADR 0388: Add read and replace forms to body-lock](0388-add-read-and-replace-forms-to-body-lock.md) partially supersedes this ADR. The replaced parts are the rendered `body-diff` step, the restore copy in the rendered path, and the docs rule that names `body-diff`. The gate rules, the `body-diff` command, and every other part stay in force.

## Supersedes

This ADR partially supersedes [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md). It also partially supersedes [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md).

The replaced part of ADR 0208 is decision 7's prompt rule for the line compare and the shared-body prompt. The replaced part of ADR 0238 is decision 7's rule that every render path carries the body-edit rules. Every other decision, consequence, and alternative of both ADRs stays in force.

## Date

2026-12-15

## Context

The worker body-edit rules repeat the same four re-read and restore sentences. `bodyLockRule` in `src/prompts/rules.mjs` and `bodyRestoreRule` in `src/prompts/worker.mjs` both render in one prompt.

`bodyDiffRule` in `src/prompts/worker.mjs` holds an inline `node -e` compare script on every worker turn. `prTurnRules` also renders the body-edit rules for a run with no PR and a task that edits no body.

## Decision

1. **One restore copy.** The four re-read and restore sentences stay in `bodyLockRule` only. The duplicate `bodyRestoreRule` is removed. The read-write-read fallback of `bodyLockRule` stays intact.
2. **CLI compare command.** `agent-loop body-diff <first file> <edited file>` sits beside `body-lock` in `src/cli.mjs` and loads lazily. It reads both files as latin1 bytes and prints each changed line as a `-` or `+` JSON-quoted line with `\r` visible. It exits 0 only for equal files and 64 on a wrong argument count. It exits 1 when a file cannot be read or the files differ.
3. **Rendered diff command.** The worker rule names `body-diff` through `cliCommandForms` and the body-lock path options. A path that cannot render the command falls back to stock tools without an inline script. In sh or Git Bash, `cmp` gives the byte verdict and `diff ... | cat -v` shows changed lines. In cmd or PowerShell, `fc.exe /b` gives the byte verdict and shows differing bytes. The fallback needs those stock tools and shows raw diff output rather than JSON-quoted lines.
4. **Gate on run state.** The worker prompt renders the body-edit rules for a known PR or an issue task. A full turn applies the gate. A resumed turn sends the ADR 0256 delta, which holds no body-edit rule. _Superseded by [ADR 0270](0270-send-the-worker-body-edit-rules-once-when-the-gate-opens-in-a-resumed-session.md) for a resumed turn that carries the rules while the mark is set and the gate is open._ A known PR covers declared, `--pr`, `--require-ci`, `--compare-head`, and a recorded worker-opened PR. The init task opens the gate when it names an issue as `#<digits>` or a GitHub issue URL. Callers pass the known PR through one shared gate input, and the gate holds on first and resumed turns. The push, hook-output, PR-body, closing-issues, commit-link, and staging rules render as before.
5. **Docs and reference.** `docs/orchestrator/shared-tracking-artifacts.md` and the headless orchestrator prompt name the `body-diff` command. `docs/orchestrator-instructions.md` stays within its test cap.

## Consequences

- A worker prompt holds each restore sentence once.
- No worker prompt holds an inline `node -e` compare script.
- A run with no PR and no issue-body edit gets no body-edit rules.
- A path that cannot be quoted uses the stock-tool fallback compare.
- A wrong argument count or an unreadable file in `body-diff` reports a defined message and exit code.

## Alternatives

1. **Keep the line compare inside `body-lock`.** Not taken. A separate read-only command has no lock side effects and keeps the compare usable alone.
2. **Gate on the per-turn task only.** Not taken. A resumed turn gets a null turn task, so the prompt loses the rules on the turn that edits the body.
3. **Gate on the prompt text alone.** Not taken. The run state carries the init task and the PR value on every turn.

## Authors

Andro Marces

## Links

- [Issue #2335](https://github.com/andromarces/agent-loops/issues/2335)
- [Pull request #2345](https://github.com/andromarces/agent-loops/pull/2345)
- [Pull request #2363](https://github.com/andromarces/agent-loops/pull/2363)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0238: Add an append mode to body-lock](0238-add-an-append-mode-to-body-lock.md)
- Implementation:
  - Source: `runBodyDiff` in `src/lib/body-diff-cli.mjs`
  - Source: `bodyDiffRule`, `bodyEditRulesNeeded`, and `workerPrompt` in `src/prompts/worker.mjs`
  - Source: `bodyDiffCommandForms` in `src/prompts/rules.mjs`
  - Source: `runChild` in `src/child-turn.mjs`
  - Reference: `docs/orchestrator/shared-tracking-artifacts.md`
  - Tests: `tests/lib/body-diff-cli.test.mjs`, `tests/prompts/worker.test.mjs`, `tests/prompts/rules.test.mjs`, `tests/prompts/orchestrator.test.mjs`, and `tests/docs/orchestrator-instructions.test.mjs`
- [ADR Index](README.md)
