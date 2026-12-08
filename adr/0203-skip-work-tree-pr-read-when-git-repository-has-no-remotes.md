# 0203. Skip the work tree PR read when the Git repository has no remotes

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0122: Report the open PR of the work tree branch in the worker envelope](0122-report-the-open-pr-of-the-work-tree-branch-in-the-worker-envelope.md). The replaced part is the consequence that the worker envelope read is one extra `git` read and two extra `gh` reads per worker turn. A repository with no remote now makes one extra `git remote` read and no GitHub read. Every other decision of ADR 0122 stays in force: the envelope field, the branch and detached-head rule, the query, the result and validation rules, the warning for a failed GitHub read, and the head source.

## Date

2026-12-08

## Context

ADR 0122 has the dispatch read the open PR of the work tree branch on every worker turn. `readWorkTreePr` in `src/lib/work-tree-pr.mjs` then runs `gh repo view` before `gh pr list`. A local-only Git repository has no remote, so `gh` cannot name a repository. On 2026-12-08 a six-turn `work-first` run in such a repository logged `[agent-loop] warn: worker: the work tree PR read failed: gh repo view failed: no git remotes found` on every worker turn ([issue #2178](https://github.com/andromarces/agent-loops/issues/2178)). No PR can exist for a repository with no remote, so the read cannot yield a field there.

## Decision

1. **Remote preflight.** After the branch read, `readWorkTreePr` lists the work tree remotes with `git remote`, before any `gh` read. It uses the same bounded Git reader and abort signal as the branch read. No dependency is added.
2. **Empty remote list.** A repository whose `git remote` read exits 0 with empty trimmed output returns `null` with no `gh` call and no warning. A detached head keeps its earlier `null` with no read.
3. **Cancel.** An abort returns `null` and starts no `gh` read, as before.
4. **Failed or timed-out preflight.** A `git remote` timeout, a non-zero exit, or a failure to spawn logs one warning that names the Git failure or timeout diagnostic, then falls through to the existing `gh repo view` and `gh pr list` lookup. A repository with an accessible PR therefore keeps `workTree.pr`. A GitHub read that then fails warns once under ADR 0122 decision 6.
5. **Docs.** The absence of `workTree.pr` already reads as no PR in the orchestrator instructions, so no doc changes.

## Consequences

- A local-only worker turn makes the branch read and one `git remote` read, and no `gh` read. It logs no failed-read warning.
- A repository with a remote makes the branch read, the `git remote` read, and the two `gh` reads of ADR 0122. Its PR read and failure warning are unchanged.
- A slow `git remote` adds its bounded latency before the GitHub lookup. A timeout warning names it, and the lookup still runs.
- A `git remote` failure stays observable through the warning, even when the GitHub lookup succeeds.

## Alternatives

1. **Suppress the warning for the `gh` no-remotes error text.** Rejected. It still spends the `gh` call and depends on the wording of a `gh` message.
2. **Treat every `git remote` failure as no remote.** Rejected. It hides a timeout or spawn failure and drops a PR that `gh` could name.
3. **Cache the remote state across turns.** Rejected. No such state read exists, and a remote can change between turns.

## Authors

Andro Marces

## Links

- [Issue #2178: Skip work tree PR read when a Git repository has no remotes](https://github.com/andromarces/agent-loops/issues/2178)
- [PR #2181: Skip the work tree PR read when the Git repository has no remotes](https://github.com/andromarces/agent-loops/pull/2181)
- [ADR 0122: Report the open PR of the work tree branch in the worker envelope](0122-report-the-open-pr-of-the-work-tree-branch-in-the-worker-envelope.md)
- Implementation: `readWorkTreePr` in `src/lib/work-tree-pr.mjs`
- Tests: `tests/lib/work-tree-pr.test.mjs`, `tests/role/dispatch.pr.test.mjs`
- [ADR Index](README.md)
