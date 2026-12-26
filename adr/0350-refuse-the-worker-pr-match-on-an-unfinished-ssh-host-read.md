# 0350. Refuse the worker PR match on an unfinished SSH host read

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0129: Map ssh.github.com to github.com for the worker PR declaration](0129-map-ssh-github-com-to-github-com-for-the-worker-pr-declaration.md). The replaced part is decision 5 for a timed-out or canceled `ssh -G` read of the worker PR match. A nonzero exit of a read that neither timed out nor was canceled keeps the literal host. Every other caller of `repoIdentity` keeps the literal host on any failed read. Every other decision of ADR 0129 stays in force.

## Date

2026-12-27

## Context

`resolveWorkerPr` reads the remote repository identity before and after its `gh` read. A timed-out or canceled `ssh -G` read kept the literal host, so an unread SSH alias read as another repository or as a remote that changed. Both are definite answers that no read supports (issue #2639).

## Decision

1. **Timeout.** A timed-out `ssh -G` read of the PR match leaves the run undeclared, and the reason names that read and the timeout.
2. **Cancel.** A cancel during that read leaves the run undeclared with the reason of a canceled PR read.
3. **Order.** Both apply to the read before and the read after the `gh` read, ahead of every comparison of the state they belong to.

## Consequences

- A slow SSH configuration names itself in place of a repository mismatch. A later worker turn tries again.
- A remote whose literal host matches the PR URL also stays undeclared when the read times out.

## Alternatives

1. **Keep the literal host and word the mismatch reason differently.** Rejected. The comparison still runs on an identity that was not read.

## Authors

Andro Marces

## Links

- [Issue #2639](https://github.com/andromarces/agent-loops/issues/2639)
- [PR #2649](https://github.com/andromarces/agent-loops/pull/2649)
- Partially supersedes [ADR 0129](0129-map-ssh-github-com-to-github-com-for-the-worker-pr-declaration.md)
- Implementation:
  - Source: `readRunState` in `src/lib/worker-pr.mjs`
  - Tests: `tests/lib/worker-pr.test.mjs`
- [ADR Index](README.md)
