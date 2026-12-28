# 0390. Limit what the headless orchestrator reads itself

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md).
The replaced part is decision 3's clause that the private-repository file rule renders in the headless orchestrator prompt.
Its consequence that the rule adds a constant there is also replaced.
The full worker, full reviewer, and audit reviewer prompts keep that rule, and every other decision stays in force.

This ADR partially supersedes [ADR 0308: Detect an owner edit of the task issue during a run](0308-detect-a-task-issue-body-change-during-a-run.md).
The replaced part is decision 9's rule that the headless parent cannot read the live issue body and dispatches a child.
An orchestrator whose read-only turn keeps shell network, including `copilot`, reads the issue itself, and every other CLI keeps the child dispatch.
Every other decision of ADR 0308 stays in force.

## Date

2026-12-28

## Context

The headless orchestrator explored code itself, before the worker read the same files.
Its median context was 136,000 tokens at the end of turn 1, over 25 saved batch loops.
Shell file reads and `git diff` made about 68% of its tool output.
The interactive instructions already bar a parent from reviewing code or running tests.

## Decision

1. **State the read limit once.** The first headless prompt states one read limit in every mode and CLI.
   The orchestrator reads only issues, pull request metadata, check status, and results that the runtime sends it.
   Pull request metadata includes commit messages and closing issue links.
   It takes every other fact from the child reports, and one of these from them too when its shell cannot fetch it.
   It reads no source file, diff, test log, or child transcript.
   The decision covers the headless parent only, and the interactive instructions stay unchanged.
2. **Keep the tools.** No orchestrator tool is removed, because it needs a shell for `gh` and the check wait.
3. **Reword code-reading instructions.** No prompt line asks the orchestrator to read a source file or diff.
   The guards rule tells the reviewer to find guards and trace each changed input.
   The private-repository file rule leaves the headless prompt, while full shell worker, full reviewer, and audit reviewer prompts keep it.
4. **Close a missing fact generally.** One general sentence tells the orchestrator to take a GitHub or repository fact from child reports when its shell cannot fetch it.
   It closes the commit-message, closing-link, PR-head, and lockfile setup lines without per-line edits.
   A line that needs a fact in a dispatch before a child report either names the child that finds the fact or offers that choice.
   The reviewer-wait line tells the reviewer to read and report the required checks, and the sparse-checkout line tells the child to find the excluded paths.
   The PR branch line names the branch in the worker prompt or tells the worker to find it.
5. **Match the issue rule to the CLI.** On `taskIssueChanged`, an orchestrator whose read-only turn keeps shell network reads the live issue itself.
   Every other orchestrator dispatches a child to read the issue and report the changed requirement.
   The rule uses the existing `networkedReadOnly` capability, which includes `copilot`, and adds no flag.
6. **State init task delivery.** The prompt states that the runtime sends the init task to each child conversation.
   The runtime records the session id that carried the task, and it sends the task again on a new session or when the id differs.
   It also sends the task again after a detected compaction under the same id (ADR 0383).
   A child prompt holds only the decisions and facts that the task lacks.
7. **Omit the parent compare line for an input compare.** The prompt omits the parent PR-head compare line when `require-ci` or compare-head is an input of this run.
   Every other first or continued prompt renders the origin line.
   A runtime comparison that starts later, declared or undeclared, or survives a replaced conversation keeps the line.
   The parent then makes one redundant comparison, which is safe.

## Consequences

- A headless orchestrator reads no code, diff, test log, or child transcript itself.
- The orchestrator context holds less tool output before the first child report.
- The full shell worker, full reviewer, and audit reviewer prompts keep the private-repository rule. Reviewer prompts keep their review scope.
- A CLI whose shell cannot fetch a GitHub or repository fact gets that fact from a child report.
- The read limit stays on the first prompt, not on result, repair, refusal, or retry prompts.
  A replaced Antigravity conversation loses every first-prompt rule for one model call.
  The runtime then resends the first prompt on its rerun of that turn, so no delivered decision comes from the ruleless call.
- A declared or undeclared PR, or a replaced conversation, keeps the parent compare line after the runtime starts or retains a comparison.
  The parent then makes one redundant comparison, which is safe.

## Alternatives

1. **Remove orchestrator tools.** Rejected. The orchestrator needs a shell for `gh` and the check wait.
2. **Reword only the guards rule.** Rejected. The private-repository rule also asks for a source file read.
3. **Add a new capability flag.** Rejected. The existing `networkedReadOnly` flag matches the CLI that can run `gh` in its turn.
4. **Use `waitsForChecks`.** Rejected. It gives a false statement for Copilot, which keeps shell network and runs `gh pr checks`.

## Authors

Andro Marces

## Links

- [Issue #2718: Limit what the headless orchestrator reads itself](https://github.com/andromarces/agent-loops/issues/2718)
- [Pull request #2733: Limit what the headless orchestrator reads itself](https://github.com/andromarces/agent-loops/pull/2733)
- [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md)
- [ADR 0308: Detect an owner edit of the task issue during a run](0308-detect-a-task-issue-body-change-during-a-run.md)
- Implementation: the headless prompt in `src/prompts/orchestrator.mjs`
- Tests: `tests/prompts/orchestrator.test.mjs`, `tests/prompts/rules.test.mjs`, and `tests/runtime.task-issue.test.mjs`
- [ADR Index](README.md)
