# 0435. Support a role run on a pull request from a fork

## Status

accepted

## Date

2027-01-02

## Context

In [issue #2859](https://github.com/andromarces/agent-loops/issues/2859), a `role dispatch` run on a pull request from a fork worked, but the instructions and the worker prompt described only a head branch on `origin`. PR #2858, the first pull request from an outside contributor, was the first such run: the fork fetch failed on `origin`, the `origin` push would have created a base-repository branch, and no rule kept the contributor commits.

[ADR 0122](0122-report-the-open-pr-of-the-work-tree-branch-in-the-worker-envelope.md) reports the open PR of the work tree branch in the worker envelope and rejects a cross-repository PR there by design. A fork run therefore cannot read its PR number from `workTree.pr`. The run already declares fork pull requests with `--pr` at init, and `wait-checks` and `finish --require-ci` use that number. This ADR adds the fork fetch, push, and credit rules on top of ADR 0122 without changing it: no decision of ADR 0122 is replaced, and this ADR states no supersession of it.

## Decision

1. For a run whose pull request is declared (`--pr` at init, `role declare-pr`, or a headless run that knows its pull request), carry the head repository, the head branch, and the cross-repository state on the required-check `gh pr view` read the run already makes. The runtime start derives the fork state from that read's own reply through a pass-through wrapper, so the start makes no second read and a continued run that restored its PR still reads nothing at start. A worker turn derives it from the same call shape through dispatch. Reuse the existing `gh` runner and JSON helpers of the calling run.
2. Find the push remote by repository identity, not by name: the remote of the work tree whose push URL names the head repository. List `git remote` and read `git remote get-url --push <name>` for each name, and compare with the shared repository-identity resolver, including its SSH host alias handling. A clone whose `origin` is the fork keeps `origin`. `batch start` keeps refusing a fork pull request in worker modes and is out of scope.
3. Render the worker push rule from that read. For a fork with a matching remote, push only to that remote with an explicit refspec to the head branch and never to the base repository. For a fork with no matching remote, make no push and report the missing remote. Both fork renders keep the contributor-credit rule: new commits on top only, never amend, squash, rebase, or force push. A same-repository pull request renders the existing rule byte-identically, and a `--worker-no-shell` run renders no push rule.
4. A read that fails changes no turn result: the prompt keeps the base-repository text, the runtime logs one warning, and the next worker turn reads again. A failed read is never stored as a base-repository result.
5. The parent steps for a fork live in `docs/orchestrator/fork-pull-request.md` with its own read trigger in the core: the fork remote, the fetch and work tree commands, the `maintainerCanModify` check that stops the run when false, `--pr <n>` at init, and the CI run that waits for maintainer approval. The parent never approves a run and reports the wait. Interactive and headless copies each name only what their own parent can do.

## Consequences

- A fork run fetches the head branch from the fork remote, works on it, and pushes back to the fork, so the pull request moves and the contributor keeps credit.
- A fork with no matching remote still commits on the head branch and reports the missing remote instead of pushing to the base repository.
- A failed fork read never fails a turn that otherwise succeeded; the next worker turn reads again.
- The plain run keeps 26 free bytes and the pull request run keeps 1617 free bytes under their budgets.

## Alternatives

1. Name the fork remote by convention (`fork` or `origin`). Rejected: a clone of the fork already calls it `origin`, and only the repository identity names the right remote.
2. Let the worker find the remote from the task text. Rejected: the prompt would carry the fork URL and branch by hand on every run, at a higher prompt cost, and a wrong name pushes to the base repository.
3. Push to the base repository and retarget the pull request. Rejected: the pull request would not move, and the contributor would lose credit.

## Authors

Andro Marces

## Links

- [Issue #2859](https://github.com/andromarces/agent-loops/issues/2859)
- [Pull request #2861](https://github.com/andromarces/agent-loops/pull/2861)
- [ADR 0122: Report the open PR of the work tree branch in the worker envelope](0122-report-the-open-pr-of-the-work-tree-branch-in-the-worker-envelope.md)
- Implementation:
  - Source: `src/lib/fork-pr.mjs`, `src/prompts/worker.mjs`, `src/prompts/orchestrator.mjs`, `src/role/dispatch.mjs`, `src/child-turn.mjs`, `src/runtime.mjs`
  - Tests: `tests/lib/fork-pr.test.mjs`, `tests/prompts/worker-fork.test.mjs`
  - Docs: `docs/orchestrator/fork-pull-request.md`, `docs/orchestrator-instructions.md`
- [ADR Index](README.md)
