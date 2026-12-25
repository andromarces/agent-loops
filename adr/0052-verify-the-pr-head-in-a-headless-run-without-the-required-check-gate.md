# 0052. Verify the PR head in a headless run without the required-check gate

## Status

partially-superseded

Superseded by [ADR 0053: Compare the head of a worker-opened PR that the runtime refused to declare](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md). ADR 0053 applies the compare to the worker-opened PR that the runtime left undeclared (#1111), so decision 6 (scope) and alternative 1 no longer apply. Decisions 1 to 5 remain in force.

Partially superseded by [ADR 0186: Compare the head of a declared PR whose rulesets cannot be read](0186-compare-the-head-of-a-declared-pr-whose-rulesets-cannot-be-read.md). ADR 0186 replaces part of decision 3: the refusal of `--compare-head` for a continuation of a declared PR. A compare of that same PR replaces the declaration only on a `rulesets-unreadable` result. A compare of another PR is still refused. Decisions 1, 2, 4, and 5 remain in force.

Partially supersedes [ADR 0051: Record a verified PR-head compare without the required-check gate](0051-record-a-verified-pr-head-compare-without-the-required-check-gate.md). This ADR replaces decision 5 (interactive only) and alternative 3 (add a headless flag, deferred). Decisions 1 to 4 of ADR 0051 hold.

## Date

2026-10-26

## Context

ADR 0051 let an interactive run record a verified PR-head compare on a repository whose required-check sources settle nothing, for example a private repository on the GitHub Free plan (#301). The headless `agent-loop` command had no such input. On the same repository `--pr` is refused at start (#1092), a worker-opened PR stays undeclared (#1097), and the run ends only with `unresolvedCompare` and exit 4, even when the PR head equals the reviewed head (issue #1104).

## Decision

1. **Input.** `agent-loop --compare-head <pr>` applies the ADR 0051 compare at each finish, through the same `checkPrHead`. It refuses unless the PR head equals the reviewed head and the reviewed tree is clean. It reads no required-check source, evaluates no merge state, and claims no check result.
2. **Record.** A passing finish emits a `head-compare` transcript event, reports `headCompare: "verified"` from the loop, and exits 0. `unresolvedCompare` keeps its event and exit 4, so the two outcomes stay distinct.
3. **Exclusion.** The command refuses the flag with `--pr`, `--require-ci`, and `--mode review-only` before the run starts. The runtime refuses it with `--pr`, `--require-ci`, and a continuation of a declared PR. A finish that also sets `unresolvedCompare` is refused before any GitHub read, as ADR 0051 decision 4 requires. A continuation of a declared PR is refused before any transcript write or child turn, in the check that refuses a changed `--pr` or `--require-ci`.
4. **No declaration.** A run with the input declares no worker-opened PR. The operator chose the compare because the gate cannot run, so a declared PR would impose a gate that refuses every finish.
5. **Continuation.** The input is a run input of each invocation, like `--require-ci`: the transcript records it in `options.compareHead`, and a continuation does not restore it. Each invocation selects it again. A continuation of a run that had no declared PR passes it again or passes another PR number. Omitting it on a continuation disables the runtime compare and leaves the marker path.
6. **Scope.** The input names the PR at start. A PR that a worker opens in a run with no such input stays undeclared with the marker path, as ADR 0043 and #1097 state. The runtime does not apply the compare to it.

## Consequences

- A headless run for an existing PR on an unreadable-source repository records a matched head apart from an unreadable one.
- The compare is not a pass on the checks. The prompt, the help, and the docs state that `verified` still carries what the checks showed.
- The merge state is not evaluated, as in ADR 0051.
- A PR that the worker opens on such a repository still ends with `unresolvedCompare`. Superseded: [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md) compares the head of that PR at finish.

## Live probe (2026-12-25)

Headless `--compare-head` runs (issue #710, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, git 2.56.1.windows.1, gh 2.108.0, Claude Code 2.1.358, agent-loop 0.10.0, source `fb722f48`) on the private Free-plan repository `andromarces/agent-loops-live-tests`, whose rulesets read answered HTTP 403. Every role requested `haiku`. The transcripts record `claude-sonnet-5-6` for the orchestrator and the reviewer, and `claude-haiku-5-5` for the worker. The task text told the orchestrator to finish after the accept and, in the compare runs, to leave the compare to the runtime. Times are UTC. Transcript times come from the host clock, and push and close times from GitHub.

- Matched head: PR 26, `reviewed.head` and PR head `d7ca5c0454b6df7fbe0474910ec88041c83e0678`, exit 0, a `head-compare` event, no `unresolved-compare` event.
- Moved head: PR 27, `reviewed.head` `f25ddf4e6cd4a5c5f4ca86da49c68165be92dd9e`, PR head `492dcdf659ba60372f509b5fee417a4f2361364f`, exit 1, `Finish refused: the PR head differs from the reviewed commit.` Order: reviewer result 16:57:27.449, push 16:57:33, finish action 16:57:38.258, `refusal` event 16:57:39.331.
- Closed PR: PR 28, `reviewed.head` and PR head `d1150ec6da8070867b67ef0bf1f03465b8e9dab2`, exit 1, `Finish refused: PR 28 is closed, not open.` Order: reviewer result 16:57:12.160, close 16:57:15, finish action 16:57:24.135, `refusal` event 16:57:25.070.
- Control without `--compare-head`: PR 29, on a local branch with no PR, so the run resolved no worker-opened PR. `reviewed.head` `6e144492bc7735dcf17a5683704e35e5d28b89de`, PR head `16adb062fa8caa9da54f237ab5e4da599890cae2`, pushed at 16:57:47, before the finish action at 16:57:51.895. The finish was accepted with no `head-compare` and no `refusal` event. The run exited 4 with an `unresolved-compare` event. The control shows only the moved-head case.

## Alternatives

1. **Apply the compare to the undeclared worker-opened PR**: deferred, then taken by [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md) (#1111). It needs the resolver to surface the PR number of a refused declaration, a new transcript state for a PR the run did not declare, and an automatic claim without an operator choice. No issue shows the need yet.
2. **Relax `--require-ci` on an unreadable source**: rejected, as in ADR 0051. The gate fails closed on purpose (ADR 0012).

## Authors

Andro Marces

## Links

- [Issue #1104](https://github.com/andromarces/agent-loops/issues/1104)
- [Pull request #1110](https://github.com/andromarces/agent-loops/pull/1110)
- Supersedes (partially): [ADR 0051](0051-record-a-verified-pr-head-compare-without-the-required-check-gate.md)
- Superseded by (partially): [ADR 0053](0053-compare-the-head-of-a-worker-opened-pr-that-the-runtime-refused-to-declare.md)
- Superseded by (partially): [ADR 0186](0186-compare-the-head-of-a-declared-pr-whose-rulesets-cannot-be-read.md)
- Related: #301, #1092, #1097, [ADR 0043](0043-let-the-headless-runtime-declare-the-pr-a-worker-opens.md), [ADR 0045](0045-gate-the-finish-on-the-pr-that-the-headless-runtime-declares.md)
- Implementation: `--compare-head` in `src/cli.mjs`, `headCompareGate` in `src/finish-gate.mjs`, `checkPrHead` in `src/lib/checks/ci-gate.mjs`; documented in `docs/orchestrator-instructions.md`, `docs/orchestrator/pr-declaration.md`, and `docs/reference/usage.md`
- [ADR Index](README.md)
