# 0401. Refuse a batch whose GitHub account cannot push

## Status

accepted

## Date

2026-12-28

## Context

`agent-loop batch start` did not check that the account of `gh` can write to the repository. On 2026-12-27, a batch of 17 items started with a read-only account. Each worker finished its change before a push or an issue edit failed with HTTP 403. [Issue #2753](https://github.com/andromarces/agent-loops/issues/2753) records the request.

## Decision

1. **One read per command.** `batch start` and `batch resume` read `permissions.push` once, with `gh api repos/<owner>/<name> --jq .permissions.push`. The host and the name come from the `origin` remote, and the read goes to that host.
2. **Before any write.** On start, the read runs before the ADR reservation fetch, a claim, a work tree, and a child. On resume, it runs before the supervisor lease.
3. **Only `false` refuses.** The command exits 2 and names the repository and the missing push permission. A refused resume leaves the stored batch unchanged.
4. **A failed read continues.** A spawn error, a nonzero exit, a timeout, empty output, and a non-boolean value each log one warning. Neither message repeats `gh` output, because that output can hold a token or an account name.
5. **A review-only item needs no check.** It runs no worker turn, so it pushes nothing and edits no issue. A command skips the read when every item that it can check is `review-only`.
6. **A resume checks only open work.** A resume with no loop to launch reads nothing. A succeeded loop with pending cleanup launches no child. Otherwise, each other open loop counts, because the loop that launches is not always known at the check.
7. **No GitHub origin, no read.** A missing origin, or a URL that names no `host/owner/name`, reads nothing and logs no warning.
8. **A cancel stays a cancel.** A canceled read ends the command with exit 130 and writes nothing.

## Acceptance checks

1. A start with `permissions.push: false` and a work item exits 2, with no claim, work tree, or child.
2. A start with `permissions.push: true` behaves as before, with one read.
3. A failed or non-boolean read logs one warning and the batch continues.
4. A resume applies the same rule before it launches a child.
5. An origin with no GitHub repository behaves as before.
6. A command with only `review-only` items reads nothing.

## Consequences

- A start or resume with a read-only account fails before any child turn costs time.
- Each command with a work item adds one GitHub read.
- A permission can change after the read, so a later push can still fail.
- `gh api` reports the permission of the account, not the scope of its token. A token with less access still passes.
- A resume can be refused while its only open work loop waits for an owner or a merge.

## Alternatives

- **Check `review-only` items too.** Rejected, because a read-only account can review.
- **Refuse on a failed read.** Rejected, because an offline or rate-limited read would block a batch that can push.
- **Check again before each child.** Rejected, because one read covers the observed failure.

## Links

- Issue: [#2753](https://github.com/andromarces/agent-loops/issues/2753)
- Pull request: [#2765](https://github.com/andromarces/agent-loops/pull/2765)
- Code: [`src/batch/supervisor.mjs`](../src/batch/supervisor.mjs), [`src/batch/adr-numbers.mjs`](../src/batch/adr-numbers.mjs)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
