# 0020. Remove orphan claim files with a writer liveness check

## Status

partially-superseded

Superseded by: decision 7's fail-closed rule for a current start-time read that fails, times out, is empty, or does not parse, replaced by [ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md); and decision 7's Windows source item, `Process.StartTime` as the only Windows source, replaced by [ADR 0272](0272-fall-back-to-cim-creation-date-for-windows-start-time.md); and decision 7's rule that a Linux owner whose start ticks cannot be read records no stamp even where it can read its PID namespace, with the namespace rule limited to `linux-proc` stamps, replaced by [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md). In force: decisions 1 to 6, the pid-only rule, the namespace rule and the stamp forms as ADR 0324 extends them, the 5 s timeout, the 2 s tolerance, the Linux and macOS sources, and every other clause of decision 7.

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
   read, keeps the owner alive instead; [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md) applies the same rule to a
   `linux-pidns` stamp), or when it is unparseable, readable, and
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
       stamp, on the writer and on the reader. Superseded in part by
       [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md):
       with no start ticks, a writer records `linux-pidns:<PID namespace>` when it can
       read the namespace.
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
     the fresh stamp must be valid. [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md) adds the recorded form
     `linux-pidns:<digits>`, which is never a fresh stamp.
   - For a live pid, every other case reads as alive, so an unknown stamp never frees
     a lock: no recorded stamp (a lock of an older version, or the number of an
     earlier revision), an invalid stamp, a kind mismatch, an unknown kind, a `/proc`
     view that fails the `NSpid` check, and a current read that fails, times out, is
     empty, or does not parse. A dead pid reads as dead in these cases: the pid-only
     check decides a lock without a valid stamp, or with a stamp of another kind.
     The exception is the namespace rule below, which decides before the pid probe.
     The decision stays fail-closed. Superseded in part by
     [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md):
     a writer under a `/proc` view that fails the `NSpid` check records a
     `linux-pidns` stamp when it can read its namespace, and the namespace rule below
     applies to it.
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
     hand (#512). Superseded in part by
     [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md):
     the namespace rule, and the limit that such a lock is never taken over, cover a
     `linux-pidns` stamp too. ADR 0324 states when a person can remove such a record.
   - Cost. A contender queries a pid only for a parsed owner with a live pid and a
     recorded stamp (a `linux-proc` owner costs one `readlink` of the reader
     namespace first, and so does a `linux-pidns` owner, [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md)).
     A process reads its own stamp once, on its first lock creation:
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
     taken over. The last limit covers a `linux-pidns` stamp too
     ([ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md)).
     A Linux owner that can read neither its start ticks nor its PID namespace records
     no stamp, so the pid-only check decides, and a contender of another PID namespace
     where that pid is absent can take over the lock of the running owner.

## Consequences

- A lock acquisition removes an orphaned claim, or a contender that meets its stale
  file does. When, by kind of orphan:
  - A parsed claim whose pid is dead, or alive but reused: at the next acquisition, unless it holds a
    valid `linux-proc` stamp of another PID namespace, or any valid `linux-proc`
    stamp while the reader cannot read its own PID namespace (see the next item). A
    `linux-pidns` stamp is treated the same way ([ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md)).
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
    check, so a reused pid keeps it until that process exits. Superseded in part by
    [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md):
    the namespace rule covers a `linux-pidns` stamp too, and that stamp proves no
    reuse, so a reused pid keeps the claim until that process exits.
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
- `agent-loop` ran from source (`node src/cli.mjs`) at the tested product commit, with patches only in the two patched controls. `package.json` at that commit has version `0.10.0`. The probe did not capture an `agent-loop --version` output.
- GitHub Actions `ubuntu-latest`: Ubuntu 26.04.1 LTS, runner image `ubuntu26` version `20261214.36.1`, kernel `7.0.0-1024-azure`.
- Host versions that the run captured: Node `v24.24.0`, pnpm `12.21.0`, npm `11.21.3`, git `2.56.1`, gh `2.107.0`, Docker `29.4.2`, `ps` from procps-ng `4.0.4`, `date` (uutils coreutils) `0.10.0`, systemd `259.9-0ubuntu0.1` (`systemctl`, `timedatectl`), chrony `4.8`.
- Host versions from the [published manifest of the runner image](https://github.com/actions/runner-images/blob/ubuntu26/20261214.36/images/ubuntu/Ubuntu2604-Readme.md), not captured by the run: Bash `5.3.9(1)-release`, `sudo` `1.9.17p2-1ubuntu3.2`.
- Container image `node:24-bookworm`, digest `sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f`: Debian 12, Node `v24.24.0`, git `2.39.5`, `setpriv` from util-linux `2.38.1`.
- Apart from the `agent-loop` version, the versions listed are the ones that the run captured or that the linked runner image manifest names. No version was captured for any other host or container command that the probe scripts ran, for example `setpriv` on the host and `cat` in the container.

Runs:

- Four runs belong to these checks and the OpenCode checks of issue #707, two for each probe.
- Each was attempt 1 and succeeded. None stopped or failed.
- The values below come from [run 51815562121](https://github.com/andromarces/agent-loops/actions/runs/51815562121).
- [Run 51813724545](https://github.com/andromarces/agent-loops/actions/runs/51813724545) gave the same outcome for each case and control.
- The OpenCode runs are in [ADR 0105](0105-keep-probe-evidence-in-the-linked-issue-or-adr.md#issue-707).

Method:

- The owner and each contender were `agent-loop role dispatch` commands. They ran the tested commit, except in the patched guard control and the `ps` source control, where both ran a patched copy of the product.
- A scripted stand-in for the `claude` CLI held the owner turn open until a release file existed.
- The probe repository and the runs root were in a temporary directory, mounted at the same path in each container.
- The containers of the pid 8 case and of the host-owner checks were unprivileged. Every other container that ran an owner or a contender was privileged.
- Each chosen pid was set through `ns_last_pid`. The pid 8 case and the clock checks used the pid that the system gave.
- The controls with an edited lock, the two clock controls, and the host contender against the ancestor-`/proc` lock each used a copy of the runs root. Each other contender used the runs root of its owner.
- "Retained" means: the contender exited 1 with `State is locked by a live process`, and the lock bytes did not change.
- "Taken over" means: the contender logged `removing stale state lock`, removed the lock, marked the run interrupted, and exited 1.
- Each case with a live owner also had these live-owner checks: the owner start ticks in `/proc` were the same before and after each contender, and the released owner ended with status `ok` with no lock left in its runs root.
- An owner that was killed had no live-owner check and no release.

Container that shares the runs root with the host:

- Container owner at pid 8, host contender: retained. Pid 8 existed on the host as another process.
- Container owner at pid 3000000, absent on the host: retained. A copy of that lock with `startTime` removed was taken over.
- Container owner at pid 150000, held on the host by an unrelated `sleep`: retained.

Container whose `/proc` is a view of the host PID namespace:

- A privileged container bound the host `/proc` over its own `/proc`. `NSpid` then had two entries.
- Owner at container pid 3200000: the lock had no `startTime`. A second dispatch in the same container saw a live pid (`kill-0` ok), and the lock was retained. The pid-only check of decision 7 retains this lock with or without the `NSpid` guard, so this case does not test the guard.
- A host contender took over a copy of that lock while the owner still ran. Pid 3200000 was absent on the host. This agrees with the pid-only rule of decision 7 for a lock without a valid stamp. In this configuration, a live owner can lose its lock to a host contender.
- Guard test, unpatched product: the owner at container pid 200000 started while an unrelated host process held host pid 200000. It wrote no `startTime`. After another host process took that pid, a contender in the same container retained the lock.
- Guard test, patched copy that treats every `/proc` view as its own, same sequence: the owner recorded the start ticks of the unrelated host process. After another host process took that pid, a contender in the same container took over the lock of the live owner.

PID namespaces:

- Container owner, host contender, owner pid absent on the host: retained. A copy of that lock with the stamp namespace replaced by the host namespace was taken over.
- Host owner at pid 3100000, container contender, owner pid absent in the container: retained. A copy of that lock with the stamp namespace replaced by the container namespace was taken over.
- The lock of a dead owner of another namespace was retained in both directions: a container owner ended by `docker kill`, and a host owner ended by `kill -9`. Each reader saw no process at the owner pid. This agrees with the known limit of decision 7.

Wall-clock step:

- Before the steps, chrony was active. The probe turned the NTP service off and stopped chrony.
- Checks from 16:36:27 to 16:36:28 UTC, before the first owner dispatch, read the six time sync units as inactive and the NTP service as inactive. `pgrep` matched no `chronyd`, `timesyn`, `ntpd`, `phc2sys`, or `ptp4l` process.
- These checks did not run again during the steps.
- 20 s after each step, the wall clock was 20 s past the step target.
- A trap set the clock again from the monotonic delta, and started time sync.
- The probe launched the owner dispatch at 16:36:28 UTC, and the owner wrote its lock in the same second.
- A second owner ran a patched copy of the product that reads the `ps -o lstart=` source on Linux. Its recorded stamp was `1798216588`.
- Each row is one reading. "Owner `ps -o lstart=`" is the first owner. "`ps` source" is the value that the patched copy read for its own owner.

| Reading         | Wall clock (UTC) | `/proc/uptime` | Owner `ps -o lstart=` | `ps` source |
| --------------- | ---------------- | -------------- | --------------------- | ----------- |
| No step         | 16:36:29         | 35.35          | 16:36:27              | 1798216588  |
| Before forward  | 16:36:30         | 36.36          | 16:36:27              | 1798216588  |
| After forward   | 17:36:51         | 56.67          | 17:36:27              | 1798220188  |
| Before backward | 17:36:52         | 57.77          | 17:36:27              | 1798220188  |
| After backward  | 15:36:48         | 78.09          | 15:36:02              | 1798212963  |

- The `linux-proc` stamp of the first owner was the same at each reading, and equal to the recorded stamp.
- The lock of the first owner was retained with no step, after the forward step, and after the backward step to a time before the owner start.
- Control with the `ps` source: a copy of the lock of the second owner was retained with no step, and taken over after each step while that owner still ran.
- Control with a dead owner of the same namespace, killed before the steps: a copy of its lock was taken over at each of the three points.

### Linux container lock check, 2026-12-25

The repeat of the container item of issue #707, for the `linux-pidns` stamp of [ADR 0324](0324-record-the-pid-namespace-when-the-start-ticks-cannot-be-read.md).

Environment:

- Tested product: commit `433bc64d52eaf29278944de52ad50a3a62bedac5`. Control: the base commit `140133d6464de99512496a5ca3302cba3f6855f1`. Both ran from source (`node src/cli.mjs`), and `git status --porcelain` of each checkout was empty before the cases.
- GitHub Actions `ubuntu-latest`: Ubuntu 26.04.1 LTS, runner image `ubuntu26` version `20261214.36.1`, kernel `7.0.0-1024-azure`.
- Host versions that the run captured: Node `v24.24.0`, pnpm `12.21.0`, npm `11.21.3`, git `2.56.1`, Docker `29.4.2`.
- Container image `node:24-bookworm`, digest `sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f`: Debian 12, Node `v24.24.0`, git `2.39.5`, `setpriv` from util-linux `2.38.1`.

Runs:

- [Run 51844490525](https://github.com/andromarces/agent-loops/actions/runs/51844490525), attempt 1, success, tested the product commit above.
- [Run 51841560558](https://github.com/andromarces/agent-loops/actions/runs/51841560558), attempt 1, success, tested product commit `7bf7153208e2c5758299a8d9706d87d1d21f612b` with the same outcome for each case below.
- These are the two runs of the probe branch name. No run or attempt stopped or failed.

Method:

- The owner and each contender were `agent-loop role dispatch` commands, with a scripted stand-in for the `claude` CLI that held the owner turn open until a release file existed.
- The probe repository, the runs root, and the product were mounted at the same path in each container. Both containers were privileged, so that each chosen pid could be set through `ns_last_pid`.
- Each contender of a copied lock used a copy of the runs root. Each other contender used the runs root of its owner.
- "Retained" means: the contender exited 1 with `State is locked by a live process`, and the lock bytes did not change. "Taken over" means: the contender exited 1, warned `removing stale state lock`, and the lock bytes did not stay.
- In each case with a live owner, the owner start ticks in `/proc` were the same before and after each contender, and the released owner ended with status `ok` with no lock left in its runs root.
- The PID namespaces were `4026531836` on the host, `4026532364` in the container with its own `/proc`, and `4026532312` in the container that bound the host `/proc` over its own, where `NSpid` had two entries.

Results at the tested product commit:

- Own `/proc`, owner pid 3000000, absent on the host: the lock had a `linux-proc` stamp of the container namespace. Host contender: retained.
- Own `/proc`, owner pid 150000, held on the host by an unrelated `sleep`: the lock had a `linux-proc` stamp. Host contender: retained.
- Host `/proc` view, owner pid 3200000, absent on the host: the lock had `linux-pidns:4026532312`. Host contender against the real lock: retained. Contender in the same container: retained.
- Host `/proc` view, owner pid 160000, held on the host by an unrelated `sleep`: the lock had `linux-pidns:4026532312`. Host contender and contender in the same container: retained.
- `NSpid` guard: an unrelated host process held host pid 200000 when the owner started at container pid 200000, and another host process took that pid later. The owner wrote `linux-pidns:4026532312` and no start ticks. Contender in the same container: retained.
- Guard control, a patched copy that treats every `/proc` view as its own, same sequence: the owner recorded the start ticks of the first unrelated host process. A contender in the same container took over a copy of the lock while the owner still ran.
- Dead owner of the same namespace: the owner at container pid 3300000 was killed by its exact host pid while the container kept running. Contender in the same container: the real lock was taken over.
- A copy of the lock of the pid 3200000 case with `startTime` removed, host contender: the copy was taken over while the owner still ran.
- A copy of that lock, host contender from the base commit: the copy was taken over while the owner still ran. That version reads the `linux-pidns` form as no valid stamp.

Control at the base commit:

- Host `/proc` view, base owner at container pid 3400000: the lock had no `startTime`. A base host contender took over a copy of it while the owner still ran.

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
