# 0185. Give the undeclared pull request to the reviewer prompt as PR work

## Status

accepted

## Date

2026-12-01

## Context

At `46be153d`, `reviewerPrompt` sets `prWork` from `pr !== null || prChecks !== null`. A loop whose worker opens the PR mid-run can keep that PR undeclared. One case is a repository whose required-check sources are unreadable, which records `pr-undeclared` (#1987, [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)). That run passed no `pr` and no `prChecks` to the reviewer prompt. The title and body check then never rendered. Issue #2088 added the title check and named this gap as out of scope.

The worker envelope already carries the number of the open PR as `workTree.pr`. The headless loop already records the refused PR as `pr-undeclared`. Both values exist before the next reviewer turn. A `--compare-head` run names its PR at start.

## Decision

1. **Prompt PR only.** A reviewer turn receives the number of a known PR that the run does not declare as prompt PR work. A null value falls back to `pr`.
2. **Interactive source.** On the `role` path, the value is the open PR of the branch that the last `ok` worker turn read. The state file keeps its number and repository in `workerPr`. A state without `workerPr` falls back to the last worker result and saves the recovered value. The value survives later reviewer turns, and a later worker turn replaces or clears it. The runtime does no PR lookup for the undeclared prompt PR in `workerPr`, and the reviewer turn runs the `gh pr` reads of its prompt.
3. **Headless source.** On the loop path, the number follows the PR of the latest worker turn. The runtime records the refused PR as `pr-undeclared` (#1987). It keeps the host of its repository identity read, and a turn that reads no PR clears the prompt value. The finish compare keeps `undeclaredPr`.
4. **Compare-head source.** A `--compare-head <pr>` run gives that number to the reviewer prompt as PR work. It declares nothing and reads no required-check status.
5. **No declaration.** The run keeps `pr: null`. The `declare-pr` refusal, the `--pr` init refusal, and the finish gates are unchanged. The runtime `prChecks` read still follows the declared PR or `--require-ci`.
6. **Name the number, the repository, and the condition.** A prompt with a PR and no supplied status names the number in its own rule sentence. The rule condition reads "When the task or this prompt names a pull request". Both PR rules then hold when the task names only an issue. A known repository joins the number as `host/owner/repo#n`, with the host the PR was read from. The prompt gives the `--repo` value. A value with no host keeps its current rendering, and a value without a repository names the bare number.
7. **No PR, no check.** A run with no PR passes no number, so `prWork` stays false and the title and body check does not render.

## Consequences

- A reviewer prompt for a loop whose worker opens an undeclared PR carries the title and body check.
- The required-check read in the prompt renders for that turn, and the reviewer reads the checks itself because no status is supplied.
- The PR number and repository survive later reviewer turns, and a later worker turn that reads no PR clears them.
- When the repository is known, the prompt names `host/owner/repo` and tells the reviewer which repository to read, apart from an inherited `GH_REPO`.
- A run with no PR keeps the prompt it had before this change.
- Every finish gate and the declaration refusal keep their behavior.

## Alternatives

1. **Read the work tree PR again before each reviewer turn.** Not taken. The worker envelope already read it, and a second read adds a GitHub call on every reviewer turn.
2. **Declare the PR for the prompt.** Not taken. The declaration refusal exists because the gate cannot judge that repository, so a declaration refuses every finish.
3. **Supply a status object for the undeclared PR.** Not taken. The runtime status read stays with the declared PR and `--require-ci`, and the prompt's own read covers the undeclared case.
4. **Read `lastResult` of the last worker turn.** Not taken. A reviewer turn replaces `lastResult`, so a second reviewer prompt lost the PR.

## Authors

Andro Marces

## Links

- [Issue #2090](https://github.com/andromarces/agent-loops/issues/2090)
- [PR #2091: Give an undeclared pull request to the reviewer prompt as PR work](https://github.com/andromarces/agent-loops/pull/2091)
- [ADR 0053: Compare the head of a worker-opened PR that the runtime refused to declare](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)
- Related: #1987, #2088
- Implementation: `reviewerPr` in `src/child-turn.mjs`, `prOf`, `prCondition`, and `prBodyCheckRule` in `src/prompts/reviewer.mjs`, `repo` in `src/lib/work-tree-pr.mjs` and `src/lib/worker-pr.mjs`, `workerPr` and `reviewerPrOf` in `src/role/dispatch.mjs`, and `reviewerPromptPr` in `src/runtime.mjs`
- [ADR Index](README.md)
