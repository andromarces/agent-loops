# 0435. Support a role run on a pull request from a fork

## Status

accepted

## Date

2027-01-02

## Context

In [issue #2859](https://github.com/andromarces/agent-loops/issues/2859), a `role dispatch` run on a pull request from a fork worked, but the instructions and the worker prompt described only a head branch on `origin`. PR #2858, the first pull request from an outside contributor, was the first such run: the fork fetch failed on `origin`, the `origin` push would have created a base-repository branch, and no rule kept the contributor commits.

[ADR 0122](0122-report-the-open-pr-of-the-work-tree-branch-in-the-worker-envelope.md) reports the open PR of the work tree branch in the worker envelope and rejects a cross-repository PR there by design. A fork run therefore cannot read its PR number from `workTree.pr`. The run already declares fork pull requests with `--pr` at init, and `wait-checks` and `finish --require-ci` use that number. This ADR adds the fork fetch, push, and credit rules on top of ADR 0122 without changing it: no decision of ADR 0122 is replaced, and this ADR states no supersession of it.

## Decision

1. For a worker turn of a run with a declared or gated pull request, read the fork state in code with one bounded `gh pr view` with the existing deadline and the cancel signal, before the step of the worker turn is charged. The runtime start reuses its own `pr view` reply through a pass-through wrapper, so the start makes no second read and a continued run that restored its PR still reads nothing at start: its first worker turn reads. A completed read is kept for the run; a failed, timed-out, or incomplete reply is no result, with one warning for that turn and a new read on the next worker turn; a cancel ends the turn. Reuse the existing `gh` runner and JSON helpers of the calling run.
2. Find the push remote by canonical repository identity, not by name: compare the `host/owner/repo` identity on both sides, without letter case, through the existing repository-identity resolver, including its SSH host alias handling. Read all push URLs of a remote (`git remote get-url --push --all`); a remote matches only when every push URL names the head repository, so a remote that also pushes to the base repository does not match. The name of the matched remote decides nothing: when it is `origin`, the rule names `origin`. A clone whose only remote is the fork is out of scope: there `gh` cannot resolve the base pull request number, and the gate has the same limit without this change.
3. Render the worker push rule from that read with one shared renderer. For a fork with a matching remote, push only to that remote with an explicit refspec to the head branch, printed so Git Bash, a POSIX shell, and PowerShell take each as one literal argument, and to no remote of the base repository. For a fork with no matching remote, make no push and report the missing remote. A name that holds a single quote renders no push command and reports the name problem. Every fork render keeps the contributor-credit rule: new commits on top only, never amend, squash, rebase, or force push. A same-repository pull request renders the existing rule byte-identically, and a `--worker-no-shell` run renders no push rule.
4. A read that fails changes no turn result: the prompt keeps the base-repository text, the runtime logs one warning, and the next worker turn reads again. A failed read is never stored as a base-repository result.
5. The parent steps for a fork live in `docs/orchestrator/fork-pull-request.md` with its own read trigger in the core: the fork remote, the fetch and work tree commands, the `maintainerCanModify` check that stops the run when false, `--pr <n>` at init, and the CI run that waits for maintainer approval. The parent never approves a run and reports the wait. The worker prompt alone carries the fork push rule, so the parent prompt carries no fork text: that is the lower prompt cost option. The core push rule and the existing-pull-request setup each carry a short exception that sends a fork run to the fork file, so no text directs a fork run to `origin`.

## Consequences

- A fork run fetches the head branch from the fork remote, works on it, and pushes back to the fork, so the pull request moves and the contributor keeps credit.
- A fork with no matching remote still commits on the head branch and reports the missing remote instead of pushing to the base repository.
- A failed fork read never fails a turn that otherwise succeeded; the next worker turn reads again. A cancel ends the turn without charging its step.
- The plain run keeps 32 free bytes, the pull request run keeps 1520 free bytes, and the fork pull request run keeps 202 free bytes under the same budget.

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
  - Source: `src/lib/fork-pr.mjs`, `src/prompts/worker.mjs`, `src/role/dispatch.mjs`, `src/runtime.mjs`, `src/lib/checks/ci-required-sources.mjs`
  - Tests: `tests/lib/fork-pr.test.mjs`, `tests/prompts/worker-fork.test.mjs`, `tests/role/fork-push.test.mjs`, `tests/runtime.fork-push.test.mjs`
  - Docs: `docs/orchestrator/fork-pull-request.md`, `docs/orchestrator-instructions.md`, `docs/orchestrator/work-tree-setup.md`
- [ADR Index](README.md)
