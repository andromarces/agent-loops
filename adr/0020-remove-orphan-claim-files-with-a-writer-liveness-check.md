# 0020. Remove orphan claim files with a writer liveness check

## Status

partially-superseded

Superseded by: decision 7's fail-closed rule for a current start-time read that fails, times out, is empty, or does not parse, replaced by [ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md); and decision 7's Windows source item, `Process.StartTime` as the only Windows source, replaced by [ADR 0272](0272-fall-back-to-cim-creation-date-for-windows-start-time.md). In force: decisions 1 to 6, the pid-only rule, the namespace rule, the stamp forms, the 5 s timeout, the 2 s tolerance, the Linux and macOS sources, and every other clause of decision 7.

## Date

2026-10-05

## Context

A stale-lock takeover creates a claim file `state.lock.reap.<digest>` (#363, PR #370). A
process that crashes leaves it behind. Only a later contender that meets the same
stale lock removed it. Issue #377 (PR #445) kept that behavior, because two scan
designs for a removal outside a takeover were rejected in review:

- A scan that took over the guard of a dead claim removed an unwritten guard of a
  running process.
- The reverse order let the scan's own unwritten guard, or a guard that a takeover
  created, remove a claim of a running process, so two processes acted on one claim.

Both failed for one reason. A claim file that is created but not yet written (the
exclusive-create fallback for file systems without hard links) cannot be parsed.
Such a file was treated as stale once it was older than a 60 s grace window, so it
could not be told from a dead one, and a stalled running writer lost it.

Issue #452 asks for machinery that tells a running owner from a dead one without
the grace window, on Windows and POSIX, and keeps two invariants of PR #370:
exactly one process acts on each claim, and no path removes a lock or claim of a
running process. It also asks to check a reported PID-reuse window.

## Decision

1. **Writer marker, then age.** `createLock` already writes a temp file before it
   creates the lock or claim, and removes it after the content is written. Between
   creation and write, that temp file is the only trace of the owner. It is the
   marker `<file>.<pid>.<token>.<n>.tmp`. `hasLiveWriter(file)` is true when a
   marker for `file` has a live pid. An unparseable file with a live marker is
   never taken over, at any age.
2. **Grace path for markerless writers.** A writer of an older version, in the
   exclusive-create fallback, can leave no marker (versions before #176 wrote no
   temp). Its unwritten file cannot be told from a dead one except by age, so an
   unparseable file with no live marker stays protected until it is older than
   `STALE_LOCK_GRACE_MS` (60 s). This is the grace window of the earlier design,
   kept only for the writer that leaves no marker. The pre-guard decision and the
   scan use `ownerless`; the check under the guard uses it too.
3. **Stale means identified dead.** A file is stale when its parsed owner reads as
   dead (`ownerAlive`: its pid is dead, or its pid is alive but now belongs to another
   process, a reused pid, decision 7; a valid `linux-proc` stamp of another PID
   namespace, or any valid `linux-proc` stamp while the reader namespace cannot be
   read, keeps the owner alive instead), or when it is unparseable, readable, and
   `ownerless`. A file that cannot be read, or that is missing, is kept and the
   contender exits as busy.
4. **Check under the claim.** Under the guard claim, `stillStale` re-reads the file.
   A parsed owner's content is unique (nonce), so equal content is the same file. An
   unparseable file has no unique content, so the check also compares the file
   identity (inode, size, mtime, ctime, as nanosecond values) before and after the
   reads. A later file at the same path therefore never matches.
5. **Unique marker names.** The marker name carries a token that is unique to the
   process, and a counter that is unique to the call. A later process that reuses a
   pid differs by token, so its marker never has the path of an earlier process's
   marker. The prune of a dead pid's temp files therefore removes only a marker
   with a token: once that process is dead, no other process can write that path.
   The `<pid>.<n>.tmp` name of an older version has no token and is shared by
   every process that reuses the pid, so a pid query cannot prove it orphaned.
   It counts as a marker for liveness and is never removed by this code. An older
   version that crashes leaves one such file, and it stays on disk.
6. **Scan.** After a successful root lock acquisition, `pruneOrphanClaims` lists the
   claims beside the lock and removes each orphan through the existing claimed
   removal. The guard is keyed by the claim's name and content, the same key a
   takeover contender uses for that claim, so exactly one process acts on it. A
   claim that is live, busy, or unreadable is kept, and any failure is swallowed:
   the scan never fails the lock holder. Claim temp files are pruned like lock temp
   files.
7. **PID reuse and owner start time.** The OS can give the pid of a dead owner to an
   unrelated process, and `pidAlive` then reports a live owner. Issue #498 takes the
   upgrade path that this ADR named (Alternative 4), so this decision is amended in
   place: the writer liveness check, the claims, and the invariants of decisions 1 to
   6 do not change, and no new ADR supersedes this one. Each lock and claim records
   a start-time stamp `<kind>:<value>` of the owner (field `startTime`) with its pid.
   `ownerAlive` reads a live pid as dead only when the recorded stamp and the stamp of
   the process now at that pid are of the same kind and differ.
   - Sources, by platform (`processStartTime`). No native dependency is added.
     - Linux, `linux-proc:<PID namespace>:<boot id>:<ticks>`: the inode in the target
       of `/proc/self/ns/pid`, the boot id, and field 22 of `/proc/<pid>/stat` (clock
       ticks since boot). No spawn, no timeout, and independent of the wall clock, so a
       clock step (NTP, a manual set, a suspend) never changes it. In one namespace, a
       stamp of the same boot with other ticks, or of another boot, is a different
       process. Stamps of different namespaces are never compared. The stamp is read only
       when the `NSpid` line of `/proc/self/status` has exactly one entry and that
       entry equals `process.pid`. proc_pid_status(5) (Linux 4.1 and later) defines
       the entries as the pid in each PID namespace that the process belongs to: the
       leftmost in the namespace of the process that mounted the procfs, then one for
       each nested inner namespace. One entry therefore means the `/proc` mount is a
       view of the namespace of the caller. Two or more entries mean a mount of an
       ancestor namespace, where `/proc/<pid>/stat` can describe an unrelated process
       (pids are allocated per namespace, so even a `/proc/self` link can equal
       `process.pid` there by coincidence). The check proves only that the mounter
       namespace is the caller namespace. A missing `NSpid` line (a kernel older than
       4.1), an unreadable status, a malformed line, or any other value gives no
       stamp, on the writer and on the reader.
     - macOS, `darwin-lstart`: epoch seconds of `ps -o lstart=` under `TZ=UTC` and
       `LC_ALL=C`, with a 5 s timeout. The line must name a date that exists.
     - Windows, `win32-creation`: epoch seconds of the process creation time from
       `powershell.exe`, with a 5 s timeout. ~~The source is `Process.StartTime`.~~ Superseded by [ADR 0272](0272-fall-back-to-cim-creation-date-for-windows-start-time.md): the source is `Process.StartTime`, and when it is empty or its read throws, the same call reads `Win32_Process.CreationDate` by CIM.
     - Any other platform has no source and records no stamp.
   - Clock behavior. `ps` on Linux derives `lstart` from the boot time, which moves
     with a wall-clock step, so Linux does not use it. The macOS and Windows kernels
     store the creation time once at process creation, and the tools format it, so a
     clock step afterward should not change it. This comes from the platform
     documentation and source. On macOS, one probe on 2026-12-23 (macOS 26.7.3
     build 25G342, Node v26.15.1, commit `e0aa8c20`) read "Network Time: Off" before
     the off command, read "Network Time: Off" after it, stepped the clock forward
     by 34560001 s and backward by 69120001 s with `sudo date`, restored the clock,
     ran the on command, and read "Network Time: On" after it. The `ps -o lstart=`
     value of the same live process stayed `Wed Dec 23 09:31:26 2026`, and a process
     started after each step showed the stepped clock, 0 s from it. Probe:
     <https://github.com/andromarces/agent-loops/actions/runs/51298543077>. The Windows
     behavior is unverified. The kinds `darwin-lstart` and `win32-creation` compare
     with a 2 s tolerance that covers their one-second resolution only, not a clock
     step.
   - Validity. A stamp is valid only in exactly the forms above: digits for the
     namespace and the ticks, a UUID for the boot id, and 1 to 15 digits for epoch
     seconds (no sign, fraction, exponent, or non-finite value). Both the recorded and
     the fresh stamp must be valid.
   - For a live pid, every other case reads as alive, so an unknown stamp never frees
     a lock: no recorded stamp (a lock of an older version, or the number of an
     earlier revision), an invalid stamp, a kind mismatch, an unknown kind, a `/proc`
     view that fails the `NSpid` check, and a current read that fails, times out, is
     empty, or does not parse. A dead pid reads as dead in these cases: the pid-only
     check decides a lock without a valid stamp, or with a stamp of another kind.
     The exception is the namespace rule below, which decides before the pid probe.
     The decision stays fail-closed.
   - PID namespaces. Before the pid probe, a valid `linux-proc` stamp whose PID
     namespace differs from the reader namespace, or any valid `linux-proc` stamp while
     the reader namespace cannot be read, reads the owner as alive, whether its pid is
     alive here or not. A stamp of another kind (`darwin-lstart`, `win32-creation`)
     never takes this step and keeps its own comparison. A differing
     namespace means the pid belongs to another namespace that shares the runs root (a
     container), so it says nothing about that owner here. An unreadable reader
     namespace means the reader cannot tell whether the stamp namespace is its own, so
     it keeps the lock. A lock without a valid stamp keeps the pid-only check. It is a
     `known-limit` that two locks with a valid `linux-proc` stamp are therefore never
     taken over, even when the owner is dead: the lock of a crashed owner of another
     namespace, and the lock of a crashed owner of the same namespace when the reader
     cannot read its own PID namespace. To free such a lock, check that the owner is
     gone, then remove the lock file (and any `.reap.<digest>` claim beside it) by
     hand (#512).
   - Cost. A contender queries a pid only for a parsed owner with a live pid and a
     recorded stamp (a `linux-proc` owner costs one `readlink` of the reader
     namespace first). A process reads its own stamp once, on its first lock creation:
     no spawn on Linux, one `ps` on macOS, and one `powershell.exe` startup on
     Windows. The Windows latency measured a median of 804 ms (range 763 to 1207 ms,
     15 fresh processes, Windows PowerShell 5.1, a loaded 16-CPU host, 2026-10-23,
     #511), it is bounded by the 5 s timeout,
     and Node has no cheaper source (`process.uptime()` stops during a system sleep on
     POSIX). It is a `known-limit`.
   - The replacement owner never matches stale content because every acquisition
     writes a nonce (#363). The marker name carries only a pid, so `hasLiveWriter`
     stays pid-only; decision 5 closes the marker race for tokened markers, and an
     older version's marker is never removed.
   - Remaining limits (`known-limit` in `src/lib/state-lock.mjs` and `src/lib/process-identity.mjs`): the one-second
     resolution on macOS and Windows, a file without a stamp, the unverified
     clock-step behavior on Windows, the Windows startup cost, and the
     lock with a valid `linux-proc` stamp of a crashed owner of another PID namespace,
     or of this one while the reader cannot read its own namespace, that is never
     taken over.

## Consequences

- A lock acquisition removes an orphaned claim, or a contender that meets its stale
  file does. When, by kind of orphan:
  - A parsed claim whose pid is dead, or alive but reused: at the next acquisition, unless it holds a
    valid `linux-proc` stamp of another PID namespace, or any valid `linux-proc`
    stamp while the reader cannot read its own PID namespace (see the next item).
  - An unparseable claim with no live marker (its writer crashed inside the
    exclusive-create window, or an older version wrote it): at the first
    acquisition after the file is older than the 60 s grace window. A fresh one
    stays until then.
  - An unparseable claim with a live marker, and a claim whose owner does not read as
    dead: never, while that holds. Apart from the `linux-proc` namespace rule, the
    owner reads as dead only when its pid is dead, or alive with a valid stamp of the
    same kind (and Linux PID namespace) that differs (decision 7). A claim with a valid
    `linux-proc` stamp of another PID namespace is never removed, and neither is one
    with a valid `linux-proc` stamp when the reader cannot read its own PID namespace,
    even when its pid is dead here. A claim without a valid stamp, or with a stamp of
    another kind, is removed when its pid is dead. A live pid of it follows the stamp
    comparison, and a claim whose current stamp cannot be read keeps the pid-only
    check, so a reused pid keeps it until that process exits.
  - A claim that cannot be read: never, until it can be read.
- A foreign or corrupt unparseable lock with no live marker is stale after the 60 s
  grace window. A lock that cannot be read stays busy until it can be read.
- The guarantees hold only when every contender runs this version or later. An older
  contender takes an unwritten file over after its grace window.
- A running writer of an older version that leaves no marker keeps its unwritten file
  only for the grace window. A stall past it loses the file. This is a known limit
  that upgrading every process removes.
- Windows and POSIX use the same code, except the start-time query: `process.kill(pid, 0)`
  and file names are the shared OS contracts, and the start-time stamp uses `/proc` on Linux and `ps` or PowerShell elsewhere (decision
  7). No native dependency is added.
- A writer whose temp file an outside process deleted reads as dead. Only this module
  creates and removes those files.

### Windows start-time stamp measurement

Moved from `docs/reference/role.md` on 2026-11-12 (issues #511 and #709).

- The measurement ran on 2026-10-23 on Windows 11 Pro 10.0.26220 with 16 CPUs.
- It used Windows PowerShell 5.1.26100.9739 (Desktop edition) and Node v26.8.1.
- Other runs loaded the host: CPU load was 21% before the samples and 63% after them.
- About 45 `node` processes ran at that time.
- Fifteen fresh Node processes each read their own stamp.
- The median was 804 ms and the range was 763 to 1207 ms.
- Every read returned a valid stamp.
- A bare Node start took a median of 64 ms on the same host.
- A cold start after a reboot and an idle host were not measured.

### Linux live checks, 2026-12-25

Issue #707, for issue #511 and PRs #508 and #518.

Environment:

- Tested product: commit `fb722f48e69a782d4d138364f8062a9b7a69d3d3`.
- GitHub Actions `ubuntu-latest`: Ubuntu 26.04.1 LTS, runner image `ubuntu26` version `20261214.36.1`, kernel `7.0.0-1024-azure`.
- Node `v24.24.0`, git `2.56.1`, Docker `29.4.2`, procps-ng `4.0.4`, chrony `4.8`.
- Container image `node:24-bookworm`, digest `sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f`: Debian 12, Node `v24.24.0`, git `2.39.5`.

Runs:

- Four runs belong to these checks and the OpenCode checks of issue #707, two for each probe.
- Each was attempt 1 and succeeded. None stopped or failed.
- The values below come from [run 51815562121](https://github.com/andromarces/agent-loops/actions/runs/51815562121).
- [Run 51813724545](https://github.com/andromarces/agent-loops/actions/runs/51813724545) gave the same outcome for each case and control.
- The OpenCode runs are in [ADR 0105](0105-keep-probe-evidence-in-the-linked-issue-or-adr.md#issue-707).

Method:

- The owner and each contender were the real `agent-loop role dispatch` command.
- A scripted stand-in for the `claude` CLI held the owner turn open until a release file existed.
- The probe repository and the runs root were in a temporary directory, mounted at the same path in each container.
- The containers of the first case and of the host-owner direction were unprivileged. Every other container was privileged.
- Each chosen pid was set through `ns_last_pid`. The first case used the pid that the container gave.
- The controls of the stamp and of the clock step, and the host contender against the ancestor-`/proc` lock, each used a copy of the runs root.
- "Kept" means: the contender exited 1 with `State is locked by a live process`, the lock bytes did not change, the owner process still ran, and the released owner ended with status `ok` and removed the lock.
- "Taken over" means: the contender logged `removing stale state lock`, changed the lock, marked the run interrupted, and exited 1.

Container that shares the runs root with the host:

- Container owner at pid 8, host contender: kept. Pid 8 existed on the host as another process.
- Container owner at pid 3000000, absent on the host: kept. The same lock with `startTime` removed was taken over.
- Container owner at pid 150000, held on the host by an unrelated `sleep`: kept.
- `NSpid` guard: a privileged container bound the host `/proc` over its own `/proc`. `NSpid` then had two entries, and the owner wrote a lock with no `startTime`. A second dispatch in the same container kept the owner.
- In that configuration, a host contender took over the lock of the live owner at pid 3200000, which was absent on the host. This agrees with the pid-only rule of decision 7 for a lock without a valid stamp. The `NSpid` guard does not keep a live owner against that contender.
- Guard control: a copy of the product treated every `/proc` view as its own. The owner at container pid 200000 recorded the start ticks of an unrelated host process at pid 200000. After another host process took that pid, a contender in the same container took over the lock of the live owner.
- The product without that change, in the same sequence, wrote no `startTime` and kept the owner.

PID namespaces:

- Container owner, host contender, owner pid absent on the host: kept. The same lock with the stamp namespace replaced by the host namespace was taken over.
- Host owner at pid 3100000, container contender, owner pid absent in the container: kept. The same lock with the stamp namespace replaced by the container namespace was taken over.
- A dead owner of another namespace was kept in both directions: a container owner ended by `docker kill`, and a host owner ended by `kill -9`. This is the known limit of decision 7.

Wall-clock step:

- Before the steps, chrony was active. During the steps, chrony and the other checked time sync units were inactive, no time sync process ran, and the NTP service was inactive.
- 20 s after each step, the wall clock was 20 s past the step target.
- A trap set the clock again from the monotonic delta, and started time sync.
- The owner started at 16:36:28 UTC. Each row is one reading. The last column is the start time that a copy of the product with the `ps -o lstart=` source read for its own owner, recorded as `1798216588`.

| Reading         | Wall clock (UTC) | `/proc/uptime` | Owner `ps -o lstart=` | `ps` source |
| --------------- | ---------------- | -------------- | --------------------- | ----------- |
| No step         | 16:36:29         | 35.35          | 16:36:27              | 1798216588  |
| Before forward  | 16:36:30         | 36.36          | 16:36:27              | 1798216588  |
| After forward   | 17:36:51         | 56.67          | 17:36:27              | 1798220188  |
| Before backward | 17:36:52         | 57.77          | 17:36:27              | 1798220188  |
| After backward  | 15:36:48         | 78.09          | 15:36:02              | 1798212963  |

- The `linux-proc` stamp of the owner was the same at each reading, and equal to the recorded stamp.
- The contender kept the owner with no step, after the forward step, and after the backward step to a time before the owner start.
- Control with the `ps` source: its contender kept the owner with no step, and took over the lock of the live owner after each step.
- Control with a dead owner of the same namespace: its lock was taken over at each of the three points.

## Alternatives

1. **Heartbeat (the owner touches the file on a timer)**: rejected. A running owner
   that is stalled (a blocked event loop, a suspended laptop) looks dead after the
   timeout, so a running process loses its claim. That is the failure of the grace
   window, moved to a different constant.
2. **OS advisory lock (`flock`, `LockFileEx`)**: rejected. Node has no stdlib
   binding for either, so it needs a native dependency, and the semantics differ
   between Windows and POSIX.
3. **A listening socket or named pipe per owner**: rejected. A Unix socket path has a
   short limit (104 bytes on macOS) that a long temp directory can exceed, and a
   POSIX socket file is itself an orphan after a crash. The two platforms use
   different endpoint kinds.
4. **Pid plus process start time**: first rejected as the upgrade path to take if reuse
   were ever observed. Issue #498 took it, and decision 7 records the result. Pid alone
   left a lock or claim of a dead owner stuck while an unrelated process held the pid.
5. **Keep the claim files (the #377 decision)**: rejected. Issue #452 asks for the
   removal, and the writer evidence meets the invariants that blocked it. No ADR
   recorded #377; its reasoning is in PR #445.

## Authors

Andro Marces

## Links

- [Issue #452](https://github.com/andromarces/agent-loops/issues/452)
- [Issue #498](https://github.com/andromarces/agent-loops/issues/498): owner start time
- [Issue #377](https://github.com/andromarces/agent-loops/issues/377), [PR #445](https://github.com/andromarces/agent-loops/pull/445), [Issue #363](https://github.com/andromarces/agent-loops/issues/363), [PR #370](https://github.com/andromarces/agent-loops/pull/370)
- [PR #488: Remove orphan claim files with a writer liveness check](https://github.com/andromarces/agent-loops/pull/488)
- Implementation: `hasLiveWriter`, `stillStale`, and `pruneOrphanClaims` in `src/lib/state-lock.mjs`; `ownerAlive` and
  `processStartTime` in `src/lib/process-identity.mjs`; tests in `tests/lib/runstate.test.mjs`,
  `tests/lib/state-lock.stale-takeover.test.mjs`, and
  `tests/lib/state-lock.link-fallback.test.mjs`
- [ADR Index](README.md)
