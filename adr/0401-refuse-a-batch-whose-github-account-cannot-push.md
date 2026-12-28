# 0401. Refuse a batch whose GitHub account cannot push

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0106](0106-foreground-batch-scheduling.md), [ADR 0117](0117-state-the-held-lock-paused-rule-and-its-precedence.md), [ADR 0176](0176-report-batch-pull-requests-that-change-the-same-files.md), [ADR 0191](0191-trial-merge-and-test-each-batch-overlap-group.md), [ADR 0200](0200-resume-a-setup-failed-loop-with-no-attempt.md), [ADR 0204](0204-stop-one-batch-loop-or-replace-its-task.md), and [ADR 0218](0218-accept-a-failed-batch-status-in-batch-remove.md). In each, the `batch resume` steps are replaced for a resume that the push permission check ends. Two parts of ADR 0106 decision 9 are also replaced. One is the `interrupted` mark for a cancel during that check. The other is the sentence that the next resume checks process ownership before anything else. Every other part stays in force.

## Date

2026-12-28

## Context

`agent-loop batch start` did not check that the account of `gh` can write to the repository. On 2026-12-27, a batch of 17 items started with a read-only account. Each worker finished its change before a push or an issue edit failed with HTTP 403. [Issue #2753](https://github.com/andromarces/agent-loops/issues/2753) records the request.

## Decision

1. **One read per command.** `batch start` and `batch resume` read `permissions.push` at most once, with `gh api repos/<owner>/<name> --jq '.permissions.push | tojson'`. The host and the name come from the `origin` remote, and the read goes to that host. `tojson` keeps the type, so the string `"false"` does not print as the Boolean.
2. **Before any child.** On start, the check runs before the ADR reservation fetch, a claim, a work tree, and a child. On resume, it runs before the supervisor lease, any loop cleanup, and any child.
3. **Only `false` refuses.** The command exits 2 and names the repository and the missing push permission.
4. **A failed read continues.** A spawn error, a nonzero exit, a timeout, empty output, and a non-boolean value each log one warning. Neither message repeats `gh` output, because that output can hold a token or an account name.
5. **A review-only item needs no check.** It runs no worker turn, so it pushes nothing and edits no issue. A command skips the check when every item that it can check is `review-only`.
6. **A resume checks each loop that can still launch.** A succeeded loop launches no child. A loop with a recorded `abandon` or `skip` answer ends with no child. Each other open loop counts, including a loop with an unanswered decision, a held resume lock, or a pending stop. A resume whose only open work waits for unanswered or unreadable decisions ends before the check, unless the idle probe finds a held lock.
7. **GitHub hosts.** `github.com` and `*.ghe.com` are GitHub. Any other host is read only when `gh auth status --hostname <host> --no-refresh` reports an account for it. The command reads a Boolean only, never a token or an account name. An unconfirmed host gets no permission read and no warning.
8. **No repository, no read.** A missing origin, or a URL that names no `host/owner/name`, reads nothing and logs no warning. A failed or timed-out origin lookup keeps that result.
9. **One time limit.** The batch read limit covers the origin lookup, `ssh -G` included, and every `gh` call of the check. A timed-out `ssh -G` keeps the literal host, as before. A permission read with no time left counts as a failed read.
10. **A cancel ends the command.** A cancel during the check returns the interrupted summary with exit 130, on start and on resume. A cancel wins over the result of the check, with no refusal and no warning.
11. **No write from the start of the check.** From that point, a refused or canceled command takes no lock or lease and writes nothing. It launches no child, and the stored manifests, claims, and answers stay as they were. The check is not the first action of a resume. The idle probe of a resume comes earlier. That probe can take and release a loop lock, and it can remove a stale one.

## Acceptance checks

1. A start with `permissions.push: false` and a work item exits 2.
2. A start with `permissions.push: true` behaves as before, with one read.
3. A failed or non-boolean read logs one warning and the batch continues.
4. A resume applies the same rule before it launches a child.
5. An origin with no GitHub repository behaves as before.
6. A command with only `review-only` items reads nothing.
7. A start or resume that is canceled during the check exits 130.

## Consequences

- Each command with a work item on a GitHub origin adds at most one GitHub read. A host other than `github.com` or `*.ghe.com` adds one `gh auth status` call.
- An Enterprise host that `gh auth status` does not list for this user is not checked. The same is true with `gh` older than 2.103.0, which rejects `--no-refresh`.
- A permission can change after the read, so a later push can still fail.
- `gh api` reports the permission of the account, not the scope of its token. A token with less access still passes.
- A resume can be refused while its only open work loop waits for an owner or a merge.

## Alternatives

- **Check `review-only` items too.** Rejected, because a read-only account can review.
- **Refuse on a failed read.** Rejected, because an offline or rate-limited read would block a batch that can push.
- **Check again before each child.** Rejected, because one read covers the observed failure.
- **Read every parsed host.** Rejected, because a GitLab origin would receive a GitHub permission request.
- **Ask `gh auth status` without `--no-refresh`.** Rejected, because a canceled token refresh can lose the credential.
- **Skip a loop with a pending stop.** Rejected, because a stop that fails to apply leaves the loop to launch.
- **Store `interrupted` on a canceled resume.** Rejected, because the resume can then replace a status that another process stored.

## Links

- Issue: [#2753](https://github.com/andromarces/agent-loops/issues/2753)
- Pull request: [#2765](https://github.com/andromarces/agent-loops/pull/2765)
- Code: [`src/batch/supervisor.mjs`](../src/batch/supervisor.mjs), [`src/batch/adr-numbers.mjs`](../src/batch/adr-numbers.mjs)
- [ADR 0106: Run several issue loops in one foreground batch](0106-foreground-batch-scheduling.md)
- Reference: [`docs/reference/batch.md`](../docs/reference/batch.md)
