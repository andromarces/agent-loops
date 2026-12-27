# 0390. Limit what the headless orchestrator reads itself

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0275: Redact download-token URLs from child output](0275-redact-download-token-urls-from-child-output.md).
The replaced part is decision 3's clause that the private-repository file rule renders in the headless orchestrator prompt.
The full worker, full reviewer, and audit reviewer prompts keep that rule, and every other decision stays in force.

This ADR partially supersedes [ADR 0308: Detect an owner edit of the task issue during a run](0308-detect-a-task-issue-body-change-during-a-run.md).
The replaced part is decision 9's rule that the headless parent cannot read the live issue body and dispatches a child.
A headless CLI that can run `gh` reads the issue itself, and the other CLIs keep the child dispatch.
Every other decision of ADR 0308 stays in force.

## Date

2026-12-28

## Context

The headless orchestrator explored code itself, before the worker read the same files.
Its median context was 136,000 tokens at the end of turn 1, over 25 saved batch loops.
Shell file reads and `git diff` made about 68% of its tool output.
The interactive instructions already bar a parent from reviewing code or running tests.

## Decision

1. **State the read limit once.** The shared headless prompt states one read limit in every mode and CLI.
   The orchestrator reads only issues, pull request metadata, including commit messages and closing issue links, and check status.
   It takes code facts from the worker and reviewer reports.
   It reads no source file, diff, test log, or child transcript.
   A CLI without network access reads none of them, and the rule stays a limit.
2. **Keep the tools.** No orchestrator tool is removed, because it needs a shell for `gh` and the check wait.
3. **Reword code-reading instructions.** No prompt line asks the orchestrator to read a source file or diff.
   The guards rule tells the reviewer to find guards and trace each changed input.
   The private-repository file rule leaves the headless prompt, and the worker and reviewer prompts keep it.
4. **Match the issue rule to the CLI.** On `taskIssueChanged`, an orchestrator CLI that can wait on checks reads the live issue itself.
   Every other orchestrator CLI dispatches a child to read the issue and report the changed requirement.
   The rule uses the existing `waitsForChecks` capability, and it adds no flag.
5. **State init task delivery.** The prompt states that the runtime gives each child the init task when its conversation lacks it.
   A child prompt holds only the decisions and facts that the task lacks.
   A resumed turn carries only a delta.

## Consequences

- A headless orchestrator reads no code, diff, test log, or child transcript itself.
- The orchestrator context holds less tool output before the first child report.
- The worker and reviewer prompts keep their private-repository file rule and their review scope.
- A CLI that cannot reach the network reads no issue, pull request metadata, or check status.

## Alternatives

1. **Remove orchestrator tools.** Rejected. The orchestrator needs a shell for `gh` and the check wait.
2. **Reword only the guards rule.** Rejected. The private-repository rule also asks for a source file read.
3. **Add a new capability flag.** Rejected. The issue names `waitsForChecks`, and it needs no new flag.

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
