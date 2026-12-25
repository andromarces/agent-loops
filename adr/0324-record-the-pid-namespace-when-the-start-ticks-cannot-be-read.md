# 0324. Record the PID namespace when the start ticks cannot be read

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md). The replaced part is decision 7's rule that a Linux owner whose start ticks cannot be read records no stamp even where it can read its PID namespace, so that a contender of another PID namespace applies the pid-only check to it, together with the limit of the namespace rule to `linux-proc` stamps. In force: decisions 1 to 6, the pid-only rule for a lock with no stamp or an invalid stamp, the namespace rule as decision 2 below extends it, the other stamp forms and their validity, the 2 s tolerance, the read timeouts, the sources as [ADR 0272](0272-fall-back-to-cim-creation-date-for-windows-start-time.md) amends them, the failed-read rule of [ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md), and every other clause of decision 7.

## Date

2026-12-26

## Context

When `/proc` in a container is a view of the host PID namespace, the `NSpid` check of ADR 0020 decision 7 refuses the `/proc` stamp, so the owner wrote a lock with no `startTime`. A host contender then used the pid-only check, found no process at the container pid, and took over a copy of the lock while the owner still ran ([issue #2558](https://github.com/andromarces/agent-loops/issues/2558), [run 51815562121](https://github.com/andromarces/agent-loops/actions/runs/51815562121)).

`/proc/self/ns/pid` is a separate read from the start ticks. One probe on 2026-12-25 checked that it names the namespace of the caller in this configuration: [run 51838817615](https://github.com/andromarces/agent-loops/actions/runs/51838817615), attempt 1, success. It was the only run of the probe branch, and no run stopped or failed.

- Host: GitHub Actions `ubuntu-latest`, Ubuntu 26.04.1 LTS, runner image `ubuntu26` version `20261214.36.1`, kernel `7.0.0-1024-azure`, Docker `29.4.2`.
- Image `node:24-bookworm`, digest `sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f`, Node `v24.24.0`.
- A privileged container bound the host `/proc` over its own `/proc`. Two Node processes read `process.pid`, `NSpid`, and `fs.readlink("/proc/self/ns/pid")`. `NSpid` had two entries. Both read `pid:[4026532308]`, equal to `/proc/<host pid>/ns/pid` of the same process as the host read it, and different from the host namespace `pid:[4026531836]`.
- Control: two processes of a privileged container with its own `/proc` had one `NSpid` entry each, both read `pid:[4026532369]`, and the host read the same value for each.

## Decision

1. **A namespace-only stamp.** When the start ticks of the owner cannot be read but `/proc/self/ns/pid` can, a Linux writer records `linux-pidns:<digits>`, the namespace of the writer. These writers use it: locks and stale-removal claims, batch claims, supervisor leases, and the turn child of a role dispatch. Each recorded pid is the writer or a child that it spawned in its own namespace. The `linux-proc` form does not change. With neither read, the record has no stamp.
2. **Namespace rule.** The namespace rule of decision 7 applies to both Linux kinds. A stamp of another namespace reads as alive before the pid probe, and so does a valid stamp while the reader namespace cannot be read.
3. **No proof of reuse.** In the same namespace, a dead pid frees the lock and a live pid keeps it. The new kind is never a current start-time read, so the second pid probe of ADR 0252 still frees a pid that goes away during the read.
4. **No stamp in a batch loop child record.** That record holds no `linux-pidns` stamp. A resume skips a loop while its resume lock of [ADR 0106](0106-foreground-batch-scheduling.md) reads as held, and that lock can carry the stamp. The stamp in the record would keep a loop slot with no end after the container of the loop is removed.
5. **Older versions.** A version with no `linux-pidns` form reads it as no valid stamp and keeps its pid-only result.

## Consequences

- A host contender keeps the lock of a running container owner whose `/proc` is a view of the host PID namespace, when the owner can read `/proc/self/ns/pid`.
- known-limit: a Linux owner that can read neither its start ticks nor its PID namespace records no stamp, so the pid-only check decides, and a contender of another PID namespace where that pid is absent can take over the lock of the running owner.
- known-limit: a record that holds `linux-pidns` of another namespace reads as alive with no end, also after its container is removed, as for `linux-proc`. The same holds while the reader cannot read its own namespace, and for a reader on Windows or macOS that shares the runs root. A person removes the record by hand, after a check that its owner is gone:
  - A lock is never taken over, so a command that needs it waits or refuses. Remove the lock file and any `.reap.<digest>` claim beside it.
  - A stale-removal claim also blocks the takeover of the stale lock that it guards. Remove both.
  - With a loop resume lock, `batch resume` leaves that loop alone and does not report the batch `completed`. Remove `batches/<id>/loops/issue-<n>.resume.lock` (`pr-<n>` for a pull request) under the runs root.
  - A batch claim makes another batch skip the item, and makes `batch remove` and `batch stop --release-claim` of its batch refuse. The owning batch uses its own claim with no liveness check, except on a retry of a failed setup, which ends with no new setup. That claim is left when the container exits after the failed checkpoint and before the release. Remove `batches/claims/<repo key>/<n>.json` (`pr-<n>` for a pull request) under the runs root.
  - With a supervisor lease, `batch stop` and `batch set-task` only leave a request, which a `batch resume` applies, and `batch stop --release-claim` and `batch remove` refuse. Remove `batches/<id>/supervisors/<pid>.<uuid>.json` under the runs root.
  - With the turn child record of a turn that did not end, a later `role` call keeps the turn temporary directory with a warning, and `role remove-state` keeps the state directory. Remove both directories.
- A reused pid of the same namespace keeps the lock until that process exits, as with no stamp.
- A contender of an older version keeps the pid-only check, so it can still take over the lock of such an owner.
- The live repeat of the container check is in [ADR 0020, Linux container lock check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md#linux-container-lock-check-2026-12-25).

## Alternatives

1. **Name the case as an accepted known limit.** Rejected. The namespace read is available in this configuration, and the limit leaves the lock of a running owner open to a host contender.
2. **Add the namespace as a separate record field.** Rejected. Every writer and reader of a record would change, and an older version already reads an unknown stamp form as no valid stamp.
3. **Return the new stamp from `processStartTime`.** Rejected. The function is also the current read of `ownerAlive`, where the new kind would replace a failed read and skip the second pid probe of ADR 0252, and would be cached.

## Links

- [Issue #2558: Keep the lock of a live container owner whose /proc shows the host PID namespace](https://github.com/andromarces/agent-loops/issues/2558)
- [PR #2569: Keep the lock of a live container owner whose /proc shows the host PID namespace](https://github.com/andromarces/agent-loops/pull/2569)
- [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0252: Free a lock whose owner pid is gone after a failed start-time read](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md)
- [ADR 0106: Foreground batch scheduling](0106-foreground-batch-scheduling.md)
- [Implementation: owner liveness](../src/lib/process-identity.mjs)
- [Tests: Linux start stamp](../tests/lib/process-identity.start-time-linux.test.mjs)
- [Tests: batch recovery](../tests/batch/supervisor.recovery.test.mjs)
- [ADR Index](README.md)
