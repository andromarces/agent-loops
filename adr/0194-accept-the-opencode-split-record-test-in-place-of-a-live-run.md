# 0194. Accept the OpenCode split-record test in place of a live run

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0190: Replace the Markdown closing block with a validated JSON report record](0190-replace-the-markdown-closing-block-with-a-json-report-record.md) for the one sentence "The OpenCode pass also covers a record split across parts." in decision 11. ADR 0190 becomes `partially-superseded`. Every other part of decision 11 stays in force, including the five-CLI pass gate and the worker, accept, and reject turns. Decisions 1 to 10 and 12 stay in force, and so do the consequences apart from the split-record gap.

## Date

2026-12-03

## Context

Issue #710 records a live OpenCode pass of a worker turn, a reviewer accept turn, and a reviewer reject turn with `--report-format json`. It recorded no split record in seven turns, because a live split cannot be produced on demand.

The runtime joins the parts of one governing OpenCode message in `src/agents/opencode-text.mjs`. The test "opencode joins a json record split across identified parts" in `tests/agents/opencode.stream.test.mjs` splits a valid accept record across two parts that share one message id, and asserts that the parts with one shared message id join into the exact record text. The test exercises the join in a `json` run without a live CLI.

The owner decided on 2026-12-03 that this test meets the split-record check, and that the check needs no live run.

## Decision

1. **Accept the test in place of a live run.** The OpenCode split-record check of issue #710 is met by the test "opencode joins a json record split across identified parts" in `tests/agents/opencode.stream.test.mjs`.
2. **Keep the live checks.** The live worker turn, the live reviewer accept turn, and the live reviewer reject turn stay in the OpenCode item of issue #710. The test covers the split-record check only.

## Consequences

- The OpenCode item of issue #710 closes the split-record check on a test result, not on a live run.
- A change to the OpenCode join that breaks the split case fails the test before merge.
- The default report format of ADR 0190 stays `markdown` until the five CLI items under the `## JSON report record` heading of #710 (Claude Code, Codex CLI, GitHub Copilot CLI, OpenCode, and Antigravity CLI) record a pass, as decision 11 states. This ADR changes only the OpenCode split-record part.

## Alternatives

1. **Wait for a live split record.** Not taken. A live split cannot be produced on demand, so the gate could wait forever.
2. **Drop the split-record check.** Not taken. The test covers the join, and the check keeps a named evidence item.
3. **Replay an exported session log through the adapter.** Not taken. The test constructs its events in the test file already.

## Authors

Andro Marces

## Links

- [Issue #2133: Switch the default report format to json and remove the Markdown closing block](https://github.com/andromarces/agent-loops/issues/2133)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [Pull request #2150](https://github.com/andromarces/agent-loops/pull/2150)
- Test: `tests/agents/opencode.stream.test.mjs`
- Code: `src/agents/opencode-text.mjs`
