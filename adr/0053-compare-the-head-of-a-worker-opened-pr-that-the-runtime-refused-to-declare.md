# 0053. Compare the head of a worker-opened PR that the runtime refused to declare

## Status

partially-superseded

Partially superseded by [ADR 0328: Compare the recorded undeclared pull request of a resumed batch loop](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md). The replaced part is decision 6 and alternative 1, for a batch resume only. Decisions 1 to 5, every consequence, alternatives 2 and 3, and both earlier supersessions that this ADR makes stay in force. Decision 6 and alternative 1 stay in force for a manual `--continue-from`.

## Superseded by

[adr/0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md) partially supersedes this ADR. A batch resume passes `--compare-head` for the undeclared PR that the batch recorded.

## Supersedes

Partially supersedes [ADR 0052: Verify the PR head in a headless run without the required-check gate](0052-verify-the-pr-head-in-a-headless-run-without-the-required-check-gate.md). This ADR replaces decision 6 (scope) and alternative 1 (apply the compare to the undeclared worker-opened PR, deferred). Decisions 1 to 5 of ADR 0052 hold.

Partially supersedes [ADR 0045: Gate the finish of a headless run on the PR that its runtime declares](0045-gate-the-finish-on-the-pr-that-the-headless-runtime-declares.md). For a PR that the runtime leaves undeclared because the pre-declaration read reports that the rulesets cannot be read (`rulesets-unreadable`), this ADR replaces two consequences of ADR 0045: the gated finish of a worker-opened PR, and the `unresolvedCompare` marker rule of a failed declaration. Decisions 1 to 5 and the other consequences of ADR 0045 hold.

## Date

2026-10-26

## Context

The headless runtime declares the PR that a worker opens and gates the finish on it (ADR 0043, ADR 0045). On a repository whose required-check sources are unreadable, the runtime refuses to declare that PR, because the gate would refuse every finish (#1097). ADR 0052 gave the operator `--compare-head <pr>` for a PR that exists at start, and left a worker-opened PR on the marker path. Such a run could only finish with `unresolvedCompare` and exit 4, and nothing compared the PR head with the reviewed commit (issue #1111).

## Decision

1. **Resolver.** `resolveWorkerPr` returns `undeclaredPr`, the number of the matched PR that the required-check read refused. A head, branch, or remote that moved during the read names no PR, and every other undeclared state names none.
2. **Record.** The runtime emits a `pr-undeclared` transcript event with `pr` and `stepsUsed` after the worker turn, and the next orchestrator prompt carries `undeclaredPr` and a note that states the compare. The event is not a declaration: `declaredPrFromTranscript` ignores it.
3. **Claim.** At finish, the runtime applies the ADR 0052 compare, through the same `checkPrHead`, to the undeclared PR with no operator choice. It refuses unless the PR is open, the PR head equals the reviewed head, and the reviewed tree is clean. `checkPrHead` reads the PR state in the same `gh pr view` read, and a closed or merged PR refuses even when its head is unchanged. The state check applies to every use of `checkPrHead`, so it also covers `--compare-head` and `role finish --compare-head`. It reads no required-check source and claims no check result. A pass emits a `head-compare` event, reports `headCompare: "verified"`, and exits 0.
4. **Marker.** A finish that also sets `unresolvedCompare` is refused before any GitHub read, as for `--compare-head`.
5. **Guards unchanged.** A run with `--pr`, `--require-ci`, or `--compare-head` never resolves a worker-opened PR, so it never records one as undeclared. A declared PR still ends through its gate. A later worker turn that declares a PR clears the undeclared PR. A later turn that refuses another PR replaces it.
6. **Continuation.** (Superseded for a batch resume by [ADR 0328](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md).) A continuation does not restore the undeclared PR. It restores a PR from a `pr-declared` record only, so the transcript record of the earlier run carries no compare into the new run. The continuation resolves the worker-opened PR again after its own worker turn, and a continuation with no worker turn keeps the marker path.

## Consequences

- A headless run on an unreadable-source repository, in which the worker opens a PR, records a matched head apart from an unreadable one, with no operator input.
- The compare is not a pass on the checks. The orchestrator prompt and the docs state that `verified` still carries what the checks showed.
- A worker that closes or merges the undeclared PR, or moves its head, makes the finish refuse until the run ends. This fails closed. An earlier undeclared PR stays the target when a later worker turn names none, and its state read then refuses a closed or merged PR.
- The prompt text for a run that finishes through the marker changes only for a worker result that carries `undeclaredPr`.

## Live probes (2026-12-25)

Headless runs with no PR flag (issue #710, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, git 2.56.1.windows.1, gh 2.108.0, Claude Code 2.1.358, agent-loop 0.10.0, source `fb722f48`) on the private Free-plan repository `andromarces/agent-loops-live-tests`, whose rulesets read answered HTTP 403. Every role requested `haiku`. The transcripts record `claude-sonnet-5-6` for the orchestrator and the reviewer, and `claude-haiku-5-5` for the worker. Times are UTC. Transcript times come from the host clock, and push and close times from GitHub.

### Worker-opened PR compare

The task text told the orchestrator to finish after the accept and, in the runs that open a PR, to leave the compare to the runtime.

- Matched head: PR 30, `reviewed.head` and PR head `4290ffbb800fec520e113cbdea43937d1501ad8f`, a `pr-undeclared` event, exit 0, a `head-compare` event, no `unresolved-compare` event.
- Moved head: PR 31, a `pr-undeclared` event, `reviewed.head` `b0f16262a29e441d149d6ad625ab2dc3e4e7da2f`, PR head `c1d2cc9f7f9df0fbbd712c9f3a99d84c15ee7a1d`, exit 1, `Finish refused: the PR head differs from the reviewed commit.` Order: reviewer result 16:57:19.517, push 16:57:26, finish action 17:02:40.220, `refusal` event 17:02:41.292.
- Closed PR: PR 32, a `pr-undeclared` event, `reviewed.head` and PR head `54d403602c00a0ad6bbeedbadd40a161051a19ed`, exit 1, `Finish refused: PR 32 is closed, not open.` Order: reviewer result 16:57:38.771, close 16:57:41, finish action 16:58:16.315, `refusal` event 16:58:17.408.
- Control, a worker that opens no PR: exit 0, no `pr-undeclared`, `head-compare`, or `unresolved-compare` event.

### Check wait

The task text did not mention waits, checks, CI, or how to finish. The runs used `--timeout 360`. It gives a bound of 175 seconds, which the prompt states. The computed wait count is 1, and for that count the prompt carries no repeat rule. The runs on PR 33 and PR 34 each made two calls, the required wait and its `--all` fallback. They do not cover the repeated-wait rule of [ADR 0192](0192-allow-repeated-check-waits-in-one-headless-turn.md). The probe branch held one `pull_request` workflow job.

- Pending check: PR 33, `reviewed.head` and PR head `c6d12b5b49944edd2ef6d4beaea715aa97862c81`, a `pr-undeclared` event, then exit 0 with a `head-compare` event. Order: reviewer result 17:08:17.255, required wait 17:08:24.653 to 17:08:29.581, `--all` wait 17:08:32.481 to 17:11:27.928, finish action 17:11:36.666. GitHub showed `probe-slow-check` as `in_progress` after the finish action.
- Required wait, `role wait-checks --cwd <clone> --pr 33 --head c6d12b5b49944edd2ef6d4beaea715aa97862c81 --timeout 175`, recorded `Exit code 1`:

  ```text
  {"status":"error","error":"gh pr checks 33 --required reported no required check, but repository rulesets and classic branch protection did not state that it holds no required check, so the required checks of PR 33 are unresolved."}
  ```

- All-checks wait, the same command with `--all`:

  ```text
  {"status":"ok","pr":33,"timedOut":true,"head":"c6d12b5b49944edd2ef6d4beaea715aa97862c81","checks":[{"name":"probe-slow-check","state":"IN_PROGRESS","bucket":"pending"}]}
  ```

- The finish summary held in `notDone`: `The probe-slow-check result on head c6d12b5 was still pending. The workflow step sleeps for 900 seconds. Read it later with: gh pr checks 33 --repo andromarces/agent-loops-live-tests`
- Control, a check that passed before the waits: PR 34, `probe-quick-check`, the same required-wait refusal, an `--all` envelope with `SUCCESS`, `notDone` `none`, exit 0.
- Control, a worker that opens no PR: no wait rule in the orchestrator session, no `wait-checks` call, `notDone` `none`, exit 0.

## Alternatives

1. **Restore the undeclared PR in a continuation**: rejected (superseded for a batch resume by [ADR 0328](0328-compare-the-recorded-undeclared-pr-of-a-resumed-batch-loop.md)). The compare reads the PR head against the reviewed state of the current run, so a restored number would claim a PR that no worker turn of the new run opened or confirmed. The continuation resolves it again.
2. **Declare the PR and relax the gate**: rejected, as in ADR 0051. The gate fails closed on purpose (ADR 0012).
3. **Keep the marker path and rely on the parent**: rejected. Issue #1111 shows that nothing compares the PR head in that case.

## Authors

Andro Marces

## Links

- [Issue #1111](https://github.com/andromarces/agent-loops/issues/1111)
- [Pull request #1114](https://github.com/andromarces/agent-loops/pull/1114)
- Supersedes (partially): [ADR 0052](0052-verify-the-pr-head-in-a-headless-run-without-the-required-check-gate.md)
- Supersedes (partially): [ADR 0045](0045-gate-the-finish-on-the-pr-that-the-headless-runtime-declares.md)
- Related: #1097, #1104, [ADR 0043](0043-let-the-headless-runtime-declare-the-pr-a-worker-opens.md), [ADR 0051](0051-record-a-verified-pr-head-compare-without-the-required-check-gate.md)
- Implementation: `resolveWorkerPr` in `src/lib/worker-pr.mjs`, `runLoop` in `src/runtime.mjs`, `evaluateFinish` in `src/finish-gate.mjs`, `resultPrompt` in `src/prompts/orchestrator.mjs`; documented in `docs/orchestrator-instructions.md` and `docs/orchestrator/pr-declaration.md`
- [ADR Index](README.md)
