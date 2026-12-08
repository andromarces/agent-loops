# 0210. Prove a push from an open pull request and name a failed remote read

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md).
The replaced part is decision 13's pushed-proof bullet, as amended by
[ADR 0132](0132-count-a-head-on-the-base-branch-as-pushed-proof.md). A clean head that equals
the full head commit of an open pull request is another proof, but only when the remote base
read fails. A readable base keeps the earlier behavior and reasons exactly.

This ADR also partially supersedes
[ADR 0132: Count a head on the base branch as pushed proof](0132-count-a-head-on-the-base-branch-as-pushed-proof.md).
The replaced parts are decision 2, alternative 3, and the fourth consequence. A failed base
branch read falls through to the pull request proof, and its keep reason names the failed read
instead of `unpushed`. An unreadable base no longer keeps every tree, merged pull requests
included.

Every other decision, consequence, and acceptance check of both ADRs, as later amended, stays in
force.

## Date

2026-12-09

## Context

A batch runs on a host whose global Git `insteadOf` rule sends `origin` to an SSH key that
cannot reach the repository. Each loop pushes over HTTPS with a one-command override, and `gh`
works throughout. Cleanup reads the remote branch and then the current `origin/<base>` tip, and
both reads fail. `cleanupLoop` returns before the pull request proof with
`the base branch read failed (unpushed)`. The branch was pushed, so the reason names the wrong
cause, and the pull request read that would prove the head never runs.

ADR 0132 rejected a fall-through to the pull request proof, because the keep reason then did not
name the failed read. A reason can name both the failed read and the pull request outcome.

## Decision

1. **Restricted open pull request proof.** `prProof` accepts an `OPEN` pull request only on
   the remote-read-failure path, which means `remoteBaseTip` failed. It accepts that pull
   request only when `headRefOid` is a full commit SHA that equals the local head exactly. The
   compare is a string compare. A merged pull request keeps its earlier rules on every path.
2. **Failed remote read.** `remoteBaseTip` reports the failed read as `{ tip, error }`, where
   `error` is the first non-empty stderr line of the failed Git command, or its exit status when
   stderr is empty. When the read fails, `cleanupLoop` runs `prProof` if `gh` is available.
3. **Keep reason.** When no proof holds, or `gh` is absent, the reason starts with
   `the remote read failed: <error>` and contains no `unpushed`. When `prProof` ran and failed,
   its reason follows after `; `, with any ` (unpushed)` text removed.
4. **Readable base unchanged.** When `remoteBaseTip` succeeds, cleanup keeps the earlier
   behavior and every keep reason byte for byte, for every input. That includes a missing remote
   branch with a matching open pull request and a local-ahead head when the branch fetch succeeds.
   `fetchRemoteBranch` and the merged pull request checks do not change.
5. **Credential safety.** Before the existing redaction helper runs, every URL-like token in the
   Git error line is replaced with `<remote>`. That covers `scheme://...` up to the closing
   quote or whitespace and scp-like `user@host:path`. An empty stderr still falls back to the
   exit status.

## Consequences

- A clean work tree whose head equals its open pull request's head is removed when the remote
  base read fails.
- A readable base keeps the earlier reasons, so a matching open pull request is no proof there.
- A kept tree names the failed remote read and the pull request outcome, and never calls pushed
  work unpushed when the remote read failed.
- An open pull request whose head differs is no proof, so a local commit outside it keeps the
  work tree.
- A reason from a failed remote read never repeats a URL, so a credential in a remote URL never
  reaches the batch summary.

## Alternatives

1. **Treat any open pull request as proof.** Rejected. A stale or other-branch pull request would
   remove a tree that holds a local commit it lacks.
2. **Keep the early return with `unpushed`.** Rejected. The cause is the failed read, and the
   owner needs that text to fix the remote.
3. **Do not fall through to the pull request proof.** Rejected. `gh` authenticates on its own
   path, and the exact head compare is enough proof without a remote read.

## Authors

Andro Marces

## Links

- [Issue #2188: Batch cleanup keeps pushed work trees as unpushed when the remote read fails, and skips the pull request proof](https://github.com/andromarces/agent-loops/issues/2188)
- [PR #2202](https://github.com/andromarces/agent-loops/pull/2202)
- [ADR 0106 decision 13](0106-foreground-batch-scheduling.md) (pushed-proof bullet replaced)
- [ADR 0132 decision 2, alternative 3, and consequence 4](0132-count-a-head-on-the-base-branch-as-pushed-proof.md) (failed-read fall-through replaced)
- Implementation: `cleanupLoop` in `src/batch/cleanup.mjs`
- Tests: `tests/batch/cleanup.test.mjs` and `tests/batch/cleanup.remote-read.test.mjs`
- [ADR Index](README.md)
