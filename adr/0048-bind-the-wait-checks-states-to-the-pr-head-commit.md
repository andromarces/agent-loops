# 0048. Bind the wait-checks states to the PR head commit

## Status

accepted

Partially supersedes [ADR 0010: A runtime-owned bound on the interactive required-check wait](0010-runtime-owned-required-check-wait-bound.md). This ADR replaces decision 2 (the envelope), decision 8 (the `gh pr checks` outcome decides alone), and decision 12 (the empty required list) of ADR 0010. Every other decision of ADR 0010 holds: the operation, the bound and its default, the child-exit ceiling and `childExitUnconfirmed`, work-tree validation inside the bound, the item validation, the status-only rule, the `--cwd` rule, and the instruction wording.

Follow-up note (#1125, [PR #1150](https://github.com/andromarces/agent-loops/pull/1150)): the decision text below is unchanged. How the required wait reads its names changed. The names that decision 5 and the reads-per-poll consequence attribute to an independent `gh pr checks --required --json name` read now come from the reply of the single `gh pr checks --required` read of each poll, so a poll makes one such call. A failed names read is therefore a failed check list read, and the no-required-checks and no-checks-reported replies carry no separate names failure. The stricter-than-the-gate statement about a failed names read applies only to that check list read. The check runs and commit statuses of a commit are also read together. The `--require-ci` gate still reads its own names.

## Date

2026-10-19

## Context

`wait-checks` read `gh pr checks <pr>`, which queries by PR identity and names no commit. A wait that started before GitHub moved the PR head to a new commit, as right after a worker push or `gh pr update-branch`, read the passing checks of the previous head and settled on them. A head that moved away and back, or a stale view, did the same (issue #961). The envelope said nothing about which commit its checks described, so the parent could not tell.

The runtime-supplied required-check status (ADR 0011, ADR 0024) already reads the check runs and commit statuses by commit SHA and resolves the required contexts from the gate sources. It cannot serve the wait as it is: it judges the evaluated commit (the test merge commit when that carries a check), returns names only, and withholds a pass on a dirty work tree or a merge state, which a wait has no reason to do.

## Decision

1. Each poll reads the PR head and base with `gh pr view <pr> --json headRefOid,baseRefName`, runs `gh pr checks` for its exit-code outcome, and takes every check state from the check runs and commit statuses of the head SHA (`commits/{sha}/check-runs` and `/status`, every page, through the readers of the `--require-ci` gate). `gh pr checks` supplies no state.
2. The envelope is `{ "status", "pr", "timedOut", "head", "checks" }`, with `noRequiredChecks`, `childExitUnconfirmed`, and `prFailures` present only when they apply. `head` is the commit that `checks` describe, or `null` when no state was read for a commit. `checks` holds only states read for `head`.
3. `--head <sha>` (wait-checks only, a full lowercase commit SHA) keeps the wait running while the PR head is another commit. A wait that reaches the bound first returns `timedOut: true`, `head: null`, and an empty `checks`, never a pass.
4. The required wait judges each required context as the gate does, with the gate's own matching and verdict (`matchingEntries`, `evaluateContext`): an app-qualified context is satisfied only by a check run of that app, and a context with no entry on the commit is pending. The `--all` wait judges the latest check run of each name and app and the latest commit status of each context.
5. The required wait resolves its contexts with `requiredContexts` and the rule of the supplied status, `requiredResolutionRefusal`, and also refuses any source that settled nothing. A ruleset or protection source with no usable reply, a source reply that is not valid JSON, and a failed read of the required names exit 1 with `status: "error"` before any state is judged, because such a source can hold a required check or an app qualifier the wait never saw. A caller whose credential cannot read the ruleset or classic-protection sources therefore gets an error from the required wait and uses `--all`. The same refusal applies when `gh pr checks --required` answers that the branch has no required check: the wait reports `noRequiredChecks` only when every source states the absence. It takes the absence decision from the same function as the gate (`requiredAbsence`), so a source that names a required check is no absence in either. The wait is stricter than the gate on one point: a failed read of the required names errors the wait, while the gate ignores that read and accepts an established absence (issue #1013). The `--all` wait reads no source.
6. The commit states only make the outcome stricter. A pass needs both the `gh pr checks` outcome and every state of the commit to pass, so exit 8 and the no-checks-yet reply keep the wait running until the bound. A failing state of the commit settles the wait.
7. A failure that `gh pr checks` lists settles the wait whatever the commit shows. That evidence is PR-level and is not pinned to a commit, so it is reported in `prFailures`, apart from `checks`, and never reads as a state of `head`. A parent never records a pass from an envelope that carries `prFailures`. The failure survives a bound that a later read reaches (`timedOut: true` with `prFailures`) and a commit or source read that fails (`head: null`, empty `checks`).
8. `childExitUnconfirmed` covers every `gh` child of a poll, including a sibling read that the first failure left running to the ceiling, and it rides on every envelope, settled, timed out, or error.

## Consequences

- A result never describes a commit other than the one it names, even when the PR head moves during the wait. The PR can still have moved on by the time the wait returns, because the head is read once at the start of the poll, so the parent compares `head` with the commit it expects.
- The required wait costs more reads per poll: the head, the checks, the repository, the ruleset and protection sources, the names, and the commit reads.
- A credential without access to the ruleset or protection sources cannot use the required wait. This is the fail-closed price of keeping app-qualified matching.
- A check that is required but that no read of the PR lists yet is absent, as before (ADR 0010, decision 12, for the part that remains).
- A parent reads `prFailures` besides `checks`. `checks` alone is no verdict while `prFailures` is present.

Live verification (issue #710). The target was PR #1009, the pull request that records this result, on Windows 11 10.0.26220 with Node v26.8.1 and gh 2.103.0. Its first commit `5da6498` passed `ci (ubuntu-latest)`, `ci (macos-latest)`, and `ci (windows-latest)`. Then commit `2b76761` was pushed (head moved to `2b7676187224293563410d372831e71eae95bb54`). Within about 30 seconds of that push, both modes started with `--head 2b7676187224293563410d372831e71eae95bb54 --timeout 240`, one after the other, and `gh pr checks 1009` listed all three checks as pending:

- `node src/cli.mjs role wait-checks --pr 1009 --head <sha> --timeout 240` (required mode), exit 0 after the bound: `{"status":"ok","pr":1009,"timedOut":true,"head":"2b76761…","checks":[{"name":"ci (macos-latest)","state":"SUCCESS","bucket":"pass"},{"name":"ci (ubuntu-latest)","state":"SUCCESS","bucket":"pass"},{"name":"ci (windows-latest)","state":"IN_PROGRESS","bucket":"pending"}]}`.
- `node src/cli.mjs role wait-checks --pr 1009 --all --head <sha> --timeout 240`, exit 0 after the bound: the same `head`, `timedOut: true`, and the same three states in another order.

Both envelopes named the new commit in `head` and held only its states. The windows check of `5da6498` had passed, and it showed as `IN_PROGRESS`, so no state of the previous head leaked into `checks`. Neither envelope carried `prFailures`, because no check failed. A repeat of both commands after all three checks passed on `2b76761` returned `timedOut: false`, `head` `2b7676187224293563410d372831e71eae95bb54`, and three `SUCCESS` states, exit 0. `gh pr update-branch` was not used.

A second run on the same PR produced a failing check. Commit `86de92b` (`86de92b711d65c85d7e00a73352bcec980486476`) added a test that always fails, and `ci (ubuntu-latest)` failed on it. On that head, both modes (`--head 86de92b… --timeout 60`, and the same with `--all`) returned `status: "ok"`, `timedOut: false`, exit 0, `head` `86de92b…`, a `checks` entry `{"name":"ci (ubuntu-latest)","state":"FAILURE","bucket":"fail"}`, and `"prFailures":[{"name":"ci (ubuntu-latest)","state":"FAILURE","bucket":"fail"}]`. The failure sat in both lists there because it was a state of `head` itself. Commit `24c94f3` (`24c94f31c4104a24e85fd9a54d28f53772cadab4`) then removed the test and was pushed. `gh pr checks 1009` printed `no checks reported on the 'verify/710-wait-checks-head-pinning' branch` at that moment, so it listed no failure of `86de92b`. Both modes started right after the push (`--head 24c94f3… --timeout 240`) and returned `timedOut: true`, exit 0, `head` `24c94f3…`, `checks` of `24c94f3` only (`ci (ubuntu-latest)` `SUCCESS`, the macos and windows checks `IN_PROGRESS`), and no `prFailures`. The earlier `FAILURE` of `86de92b` appeared nowhere in either envelope.

The live case where `gh pr checks` still lists a failure of an earlier head for the PR was not reproduced: after the fix push, `gh pr checks` listed no check at all, so `prFailures` stayed absent. The `prFailures` placement for a failure that `checks` of `head` does not show is covered by `tests/lib/checks/check-wait.test.mjs` only.

Free-plan unreadable-source runs (2026-12-22, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.4.0, gh 2.108.0, agent-loop 0.10.0, source `00fde127`). The target was the private repository `andromarces/agent-loops-live-tests` on the GitHub Free plan. The `rules/branches/main`, `rulesets`, and `branches/main/protection` reads each answered HTTP 403 with `Upgrade to GitHub Pro or make this repository public to enable this feature.`

- No required check, with a reported check (the `no required checks reported` path). PR 3 carried one trivial read-only workflow job, and `main` had no required check. Its head was `bc2244b0c4769b1a1b2a1e577b21bd834c808578`, and `gh pr checks 3 --required` exited 1 with no stdout and `no required checks reported on the 'probe/workflow' branch`. `role wait-checks --pr 3 --head bc2244b… --timeout 120` exited 1 after 4.5 s, not at the 120 s bound, with `{"status":"error","error":"gh pr checks 3 --required reported no required check, but repository rulesets and classic branch protection did not state that it holds no required check, so the required checks of PR 3 are unresolved."}`. A nested run whose reviewer turn recorded `reviewed.head` `bc2244b…` then had `role finish --cwd <work tree> --require-ci 3` exit 1 with `{"status":"error","error":"Finish refused: the repository rulesets could not be read, so the gate cannot tell which required checks the base branch requires."}`, and the finish left the state file unchanged.
- No workflow (the `no checks reported` path). PR 1 had head `cf03bcf039de77f41645cfcf74ffaddac3913f7a`, no workflow, and no required check on `main`, and `gh pr checks 1 --required` exited 1 with no stdout and `no checks reported on the 'probe/free-plan' branch`. `role wait-checks --pr 1 --head cf03bcf… --timeout 120` exited 1 after 4.1 s, not at the 120 s bound, with `{"status":"error","error":"gh pr checks 1 --required reported no checks, but repository rulesets and classic branch protection did not state that it holds no required check, so the required checks of PR 1 are unresolved."}`. It carried no `timedOut`.

## Alternatives

1. **Use `readRequiredChecks` directly**: rejected. It judges the evaluated commit rather than the head, returns names only, withholds a pass on the clean-tree and merge-state rules, has its own timeout, and has no `--all` or `noRequiredChecks`. The wait shares its source-resolution rule instead.
2. **Bracket `gh pr checks` with two head reads**: rejected after review. Two equal head reads do not bind the checks to that head, because a head that moves away and back, or a stale view, leaves `gh pr checks` answering for another commit.
3. **Copy a listed failure into `checks`**: rejected after review. `checks` would then label a PR-level failure of another commit as a state of `head`.
4. **Judge unreadable sources by name**: rejected after review. An unreadable source can hold an app qualifier or a required check, so a pass from it is not a pass.
5. **Drop the failure that `gh pr checks` lists when the commit passes**: rejected. A listed failure must settle the wait, and a pass the commit shows must not hide it.

## Authors

Andro Marces

## Links

- [Issue #961: Name and pin the PR head that a wait-checks result describes](https://github.com/andromarces/agent-loops/issues/961)
- [PR #968](https://github.com/andromarces/agent-loops/pull/968)
- Implementation: `waitChecks` in `src/lib/checks/check-wait.mjs`, and `requiredResolutionRefusal`, `matchingEntries`, and `evaluateContext` in `src/lib/checks/ci-gate.mjs`. The `wait-checks` operation is in `src/role/index.mjs`, and the error envelope is in `src/role/envelope.mjs`. Tests are in `tests/lib/checks/check-wait.test.mjs` and `tests/role/index.wait-checks.test.mjs`. Documented in `docs/orchestrator-instructions.md` and [Interactive child dispatch](../docs/reference/role.md#interactive-child-dispatch-agent-loop-role).
- [ADR 0010: A runtime-owned bound on the interactive required-check wait](0010-runtime-owned-required-check-wait-bound.md)
- [Issue #1125: Read the required check names once per check-wait poll](https://github.com/andromarces/agent-loops/issues/1125)
- [PR #1150](https://github.com/andromarces/agent-loops/pull/1150)
- [ADR 0024: Supply the required-check status to the reviewer for every run that names a PR](0024-supply-the-required-check-status-for-a-named-pr.md)
- [ADR Index](README.md)
