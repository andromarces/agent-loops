# 0407. Remove the session entries of archived runs and dead claim files

## Status

accepted

## Supersedes

Partially supersedes [ADR 0241](0241-serialize-session-entry-publication-and-removal.md). Replaces the one-entry rule in decision 3. Decisions 1, 2, and 4 and the rest of decision 3 remain in force.

Partially supersedes [ADR 0209](0209-remove-the-state-directory-of-a-terminal-role-run.md). Replaces the rule that keeps a same-key name outside the tombstone format, only for the claim files of decision 8. That rule is in ADR 0209 decision 5 and acceptance check 12. The tombstone name, the ownership rules, and every other part of ADR 0209 remain in force.

## Date

2026-12-28

## Context

A state directory can hold archived `state.<timestamp>.json` files of earlier runs on the same `--cwd`. Each file can name another parent session. `role remove-state` deleted these files but removed only the entry for the current run. Issue #2759 records two entries that stayed after three runs. A killed call can also leave files beside a claim name that no later acquisition is sure to visit.

## Decision

1. `role remove-state` tries to remove the matching entry of each parent session that the current state or an archived state file names. The lock and the checks of ADR 0241 apply to each entry.
2. The command takes the claim `<tombstone>.claim` before it renames the state directory. It holds the claim during its cleanup and then tries to release it. A retry uses the same claim name. The owner rules of ADR 0020 and its amendments decide when a claim is stale.
3. The command reads the archived state files in the tombstone before it deletes the tombstone.
4. In the normal case, the entry of a newer run on the same `--cwd` stays. Under the entry lock, the command compares the file identity of the two entry paths, not the session names. An identity that cannot be read, for a reason other than absence, keeps the entry and reports the failure.
5. An archived state file that yields no JSON object logs one warning and does not stop the removal. This covers a read error, a dangling link, invalid JSON, and another JSON value.
6. A failed cleanup of one session does not stop the other sessions. It keeps the tombstone with its archives.
7. The pending marker of ADR 0241 decision 4 records parent sessions whose directory removal can still be pending. A retry reads the marker and the state files. It also reads the earlier one-session marker.
8. The sweep of ADR 0209 decision 5 also tries to remove claim files beside a claim name, with or without a tombstone. A claim name is `<tombstone>.claim`, where `<tombstone>` is `.removing-<state directory name>-<16 lowercase hex digits>`. These files are `<claim>.<pid>.<token>.<n>.tmp`, `<claim>.reap.<digest>`, and `<claim>.reap.<digest>.<pid>.<token>.<n>.tmp`, where `<digest>` has 64 hex digits. The owner rules of ADR 0020 and its amendments decide which of these files go. The sweep still tries to remove a stale `<claim>` whose tombstone is gone. The tombstone name and ownership rules of ADR 0209 stay in force.

The claim rule of ADR 0209 decision 5 stays in force. Decision 2 applies the same claim to the first removal.

## Probe of two overlapping calls (Windows, 2026-12-29)

[Run 52439554285](https://github.com/andromarces/agent-loops/actions/runs/52439554285) probed commit `04ae4aea` with a fake `claude` CLI on `windows-latest`. The runner had image `win25-vs2026` `20261213.340.1`, Windows Server 2025 build `10.0.26100`, and Node `v24.24.0`. One state directory held one current and three archived states, and an `--import` preload recorded each call. In one case, the preload held the first delete part way, and a second call started and ended inside that hold. In 16 trials without a hold, each second call started during a first delete of about three seconds. In 15 of these trials, the second call also listed the moved directory before that delete ended.

All 34 calls of the two cases exited 0, and each first call reported `removed: true`. Only two control entries that name another state file stayed, and no moved directory, claim file, or lock file stayed. Each second call reported `removed: false` with the reason `no state directory for --cwd: nothing to remove`. In the held case, the state directory for `--cwd` was absent under its original name, but the moved directory still held 106 files. The reason does not name that directory. That exit 0 matches the consequence below about a held claim.

## Consequences

- An entry of a parent session that only an unreadable file names stays. The parent guard does not deny that session for another parent's run.
- A call that runs while another call holds the claim skips that tombstone and can exit 0.
- An earlier version takes no claim before the rename. A retry of this version can still overlap such a removal.
- An earlier version cannot read the list marker, so it keeps that tombstone.

## Probe across PID namespaces (Linux, 2026-12-29)

[Run 52431910609](https://github.com/andromarces/agent-loops/actions/runs/52431910609) probed commit `04ae4aea` with a fake `claude` CLI on `ubuntu-latest`, Ubuntu 26.04.1 LTS, kernel `7.0.0-1024-azure`, Node `v24.24.0`. With `unshare` namespaces on one runs root, an `--import` preload held each first removal in the namespace of its turns. A second call from another namespace exited 1 before the rename and 0 after it, changed nothing, and each first removal finished. After SIGKILL of a first removal, another namespace left its `linux-proc` or `linux-pidns` claim and exited 0, and the owner namespace finished it. After the namespace of a `linux-proc` owner ended, its claim stayed, and removal finished after the probe deleted it. As [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md) gives for the `linux-proc` stamp of the child record, a removal outside that namespace exited 1, and one inside succeeded.

## Links

- [Issue #2759](https://github.com/andromarces/agent-loops/issues/2759)
- [PR #2770](https://github.com/andromarces/agent-loops/pull/2770)
- [ADR 0007](0007-concurrent-session-runs.md)
- [ADR 0020](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0205](0205-remove-a-finished-batch-store.md)
- [ADR 0209](0209-remove-the-state-directory-of-a-terminal-role-run.md)
- [ADR 0241](0241-serialize-session-entry-publication-and-removal.md)
- [ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md)
- [ADR 0272](0272-fall-back-to-cim-creation-date-for-windows-start-time.md)
- [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md)
- Code: [removal](../src/role/remove-state.mjs) and [tests](../tests/role/remove-state.test.mjs).
- [ADR Index](README.md)
