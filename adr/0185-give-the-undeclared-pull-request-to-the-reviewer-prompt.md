# 0185. Give the undeclared pull request to the reviewer prompt as PR work

## Status

accepted

## Date

2026-12-01

## Context

At `46be153d`, `reviewerPrompt` sets `prWork` from `pr !== null || prChecks !== null`. A loop whose worker opens the PR mid-run can keep that PR undeclared. One case is a repository whose required-check sources are unreadable, which records `prUndeclared` (#1987, [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)). That run passed no `pr` and no `prChecks` to the reviewer prompt. So the title and body check (#2088) never rendered, and a claim that the reviewed head contradicted reached the merge commit.

The worker envelope already carries the number of the open PR as `workTree.pr`. The headless loop already records the refused PR as `prUndeclared`. Both values exist before the next reviewer turn.

## Decision

1. **Prompt PR only.** A reviewer turn receives the number of a known but undeclared PR as prompt PR work. `runChild` reads the `reviewerPr` input and falls back to `pr` when it is null.
2. **Interactive source.** On the `role` path, the number is `workTree.pr` of the last `ok` worker turn, which the state file already records in `lastResult`. The reviewer turn reads no PR from GitHub.
3. **Headless source.** On the loop path, the number is the `undeclaredPr` value that the runtime resolved after the worker turn (#1987).
4. **No declaration.** The run keeps `pr: null`. The `declare-pr` refusal, the `--pr` init refusal, the `--require-ci` and `--compare-head` finish gates, and the runtime `prChecks` status read are unchanged.
5. **Name the number.** A prompt with `pr` set and `prChecks` null adds one sentence to the required-check rule: `The pull request this turn names is PR <n>.` The reviewer then knows which PR the title and body check reads.
6. **No PR, no check.** A run with no PR passes no number, so `prWork` stays false and the title and body check does not render.
7. **A failed read leaves the prompt unchanged.** A work tree PR read that fails or finds no PR leaves `workTree.pr` absent, so the prompt renders as before.

## Consequences

- A reviewer prompt for a loop whose worker opens an undeclared PR carries the title and body check.
- The required-check read in the prompt renders for that turn, and the reviewer reads the checks itself because no status is supplied.
- A run with no PR keeps the prompt it had before this change.
- Every finish gate and the declaration refusal keep their behavior.

## Alternatives

1. **Read the work tree PR again before each reviewer turn.** Not taken. The worker envelope already read it, and a second read adds a GitHub call on every reviewer turn.
2. **Declare the PR for the prompt.** Not taken. The declaration refusal exists because the gate cannot judge that repository, so a declaration refuses every finish.
3. **Supply a status object for the undeclared PR.** Not taken. The runtime status read stays with declared PRs, and the prompt's own read covers the undeclared case.

## Authors

Andro Marces

## Links

- [Issue #2090](https://github.com/andromarces/agent-loops/issues/2090)
- [PR #2091: Give an undeclared pull request to the reviewer prompt as PR work](https://github.com/andromarces/agent-loops/pull/2091)
- [ADR 0053: Compare the head of a worker-opened PR that the runtime refused to declare](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)
- Related: #1987, #2088
- Implementation: `reviewerPr` in `src/child-turn.mjs`, `namedPrLine` in `src/prompts/reviewer.mjs`, `reviewerPrOf` in `src/role/dispatch.mjs`, and `reviewerPr` in `src/runtime.mjs`
- [ADR Index](README.md)
