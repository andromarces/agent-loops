# 0122. Report the open PR of the work tree branch in the worker envelope

## Status

partially-superseded

Superseded by [ADR 0203: Skip the work tree PR read when the Git repository has no remotes](0203-skip-work-tree-pr-read-when-git-repository-has-no-remotes.md): the consequence that the worker envelope read is one extra `git` read and two extra `gh` reads per worker turn is replaced. A repository with no remote now makes one `git remote` read and no GitHub read, with no warning. Every other decision stays in force.

Partially superseded by [ADR 0231: Carry the work tree state on a failed or canceled worker turn](0231-carry-the-work-tree-state-on-a-failed-or-canceled-worker-turn.md): decision 1's rule that the dispatch reads the open PR after a worker turn that ends `ok` is replaced. The dispatch now reads it after a failed worker turn too. A canceled worker turn still reads no PR. The `head` and `clean` read, and every other decision, stays in force.

## Supersedes

This ADR partially supersedes [ADR 0041: Declare the run PR after init with `role declare-pr`](0041-declare-the-run-pr-after-init-with-declare-pr.md). The replaced part is decision 6's rule that the parent reads the PR number from the worker report. The parent now reads it from `workTree.pr`. Every other part of decision 6 stays in force: init with no `--pr`, dispatch the worker, run `declare-pr`, and end through `--require-ci <n>`. The unresolved compare path for a repository whose gate cannot read the rulesets stays too.

## Date

2026-11-10

## Context

Step 2 of [Declaring a PR run](../docs/orchestrator/pr-declaration.md) told the parent to read the PR number from the worker report. The report has no PR field. On 2026-11-09, a `work-first` run on Trialfacts/tf-twilio opened PR 175. The worker report named neither the PR number nor its checks. The parent read `gh pr list --head <branch>` itself, outside the allowed status reads.

A worker can push the run branch before its report. The runtime can then read the open PR of that branch from Git and GitHub state. No child text is needed.

## Decision

1. **Worker field.** After a worker turn that ends `ok`, the dispatch reads the open PR of the work tree branch. It adds `workTree.pr: {number, head}` beside `head` and `clean` in the envelope and `lastResult`. A reviewer turn reads no PR. (Partially superseded by [ADR 0231](0231-carry-the-work-tree-state-on-a-failed-or-canceled-worker-turn.md): the dispatch reads the open PR after a failed worker turn too. A canceled worker turn still reads no PR.)
2. **Branch.** The runtime reads the branch with `git symbolic-ref --short -q HEAD`. A detached head reads no GitHub state and carries no field.
3. **Query.** The runtime reads the work tree repository slug with `repoSlug`. It drops `GH_REPO`, so `gh` resolves the work tree remote. The read is `gh pr list --repo <slug> --head <branch> --state open --json number,headRefOid,isCrossRepository`. It reuses the `gh` dependency of dispatch and the existing bounded read helpers. No dependency is added.
4. **Result.** Exactly one open PR in the work tree repository yields the field. A cross-repository PR is rejected. A read that cannot name the work tree repository yields no field. Zero matches, several matches, a bad number, or a bad head yields no field.
5. **Validation.** `number` is a positive integer. `head` is a full 40-character SHA, stored in lowercase.
6. **Failure.** A nonzero exit, a timeout, a parse failure, or a transport error yields no field. It logs one redacted `warn` line, collapsed to one line. It changes no turn status and no exit code. A cancel returns no field. The dispatch then records the interrupted lifecycle and exits 130, with every evidence field the turn read.
7. **Head source.** The field reports the head that GitHub returned. It can differ from `workTree.head`, for example before a push. The parent compares the two before it relies on the PR head.
8. **Docs.** The `workTree` bullet of [the orchestrator instructions](../docs/orchestrator-instructions.md) names the field as the PR source. The parent reads the PR number there for `declare-pr`, `wait-checks --pr`, and `finish --compare-head`. Step 2 of the PR declaration reads it in place of the worker report.

## Consequences

- A worker turn that opens a PR gives the parent the PR number and head without free text from the child. (Partially superseded by [ADR 0231](0231-carry-the-work-tree-state-on-a-failed-or-canceled-worker-turn.md): a failed worker turn reads the PR too.)
- A run with no open PR, an ambiguous branch, a fork PR, or a failed read keeps its turn status. The parent reads no field and adds no PR source.
- A cancel keeps the turn canceled: exit 130 and an interrupted lifecycle. (In force after [ADR 0231](0231-carry-the-work-tree-state-on-a-failed-or-canceled-worker-turn.md): a cancel of the PR read keeps this outcome, and a canceled turn starts no PR read.)
- The worker envelope read is one extra `git` read and two extra `gh` reads per worker turn. A detached head reads no GitHub state. (Partially superseded by [ADR 0203](0203-skip-work-tree-pr-read-when-git-repository-has-no-remotes.md) and [ADR 0231](0231-carry-the-work-tree-state-on-a-failed-or-canceled-worker-turn.md): the read also runs after a failed worker turn.)
- A PR head that moves after the worker push stays visible. The parent compares it with `workTree.head` before a completion decision.
- The headless `agent-loop` loop keeps its own resolver and does not share this field.

## Alternatives

1. **Read the PR number from the worker report.** Not taken. This is the source of the issue. A child can omit the number or name another PR.
2. **Reuse `resolveWorkerPr`.** Not taken. It requires the PR head to equal the local head. The new field must report a PR head that differs before a push.
3. **Add a separate top-level `pr` field.** Not taken. The PR belongs to the work tree state, beside `head` and `clean`.
4. **Fail the turn on a read failure.** Not taken. The PR read is evidence, and a wrong or failed read must not fail work that succeeded.

## Authors

Andro Marces

## Links

- [Issue #1755](https://github.com/andromarces/agent-loops/issues/1755)
- [PR #1756](https://github.com/andromarces/agent-loops/pull/1756)
- [ADR 0043: Let the headless runtime declare the PR that a worker opens](0043-let-the-headless-runtime-declare-the-pr-a-worker-opens.md)
- [ADR 0041: Declare the run PR after init with `role declare-pr`](0041-declare-the-run-pr-after-init-with-declare-pr.md)
- Implementation:
  - Source: `readWorkTreePr` in `src/lib/work-tree-pr.mjs`, `dispatch` in `src/role/dispatch.mjs`
  - Tests: `tests/lib/work-tree-pr.test.mjs`, `tests/role/dispatch.pr.test.mjs`
  - Docs: `docs/orchestrator-instructions.md`, `docs/orchestrator/pr-declaration.md`
- [ADR Index](README.md)
