# 0252. Free a lock whose owner pid is gone after a failed start-time read

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md). The replaced part is decision 7's fail-closed rule that a current start-time read which fails, times out, is empty, or does not parse reads a live pid as alive. Such a read now reads alive only while the pid is still alive on a second pid probe, and a pid that is gone then reads dead. The pid-only rule, the namespace rule, the stamp forms, the 2 s tolerance, the read timeouts, decisions 1 to 6, and every other clause of decision 7 stay in force.

## Date

2026-12-14

## Context

The case "the call that marks a killed dispatch interrupted removes its turn directory" in `tests/role/index.dead-turn-tmpdir.test.mjs` failed again on `windows-tests (5)` in runs 49271541229 and 49272208252 on 2026-12-14, after PR #2284 ([issue #2279](https://github.com/andromarces/agent-loops/issues/2279)).

The two runs failed in two ways. Run 49271541229, attempt 1, reached the `interrupted` state and failed because the turn directory remained 5015 ms after the kill; its wait read the state lock owner pid 5760 with the owner start time unreadable. Run 49272208252, attempt 1, refused the recovery with `State is locked by a live process (pid 4184, started 2026-12-14T11:08:51.302Z)`. Its 3884 ms figure comes from the failure diagnostic that the case reports, which read the owner pid 4184 with the recorded stamp `win32-creation:1797246530` as gone.

`ownerAlive` reads a valid `win32-creation` pair as dead only when the two stamps are of one kind and differ by more than the 2 s tolerance. It therefore reads an owner live whenever the pid probe succeeds and the current start-time read gives no stamp, and also when a valid same-kind stamp falls within that tolerance, as a pid reused shortly after the recorded creation gives. The log of run 49272208252 records the refusal and omits the current stamp that the recovery probe read and its source, so the null result of that probe, and the reuse with it, are part of the inference and not logged facts: on that inference the owner ended, the OS gave its pid to another process, and that process ended while its start time was read. A read with no stamp then kept the stale lock, although the recorded owner was gone.

## Decision

1. A null current start-time read is settled by a second pid probe. When `ownerAlive` reads no current stamp for a live pid, it probes the pid again with `pidAlive`. A pid that is gone then reads dead, and the pid's cached stamp entries are dropped. A pid that is still alive keeps the owner alive, so a live owner whose stamp cannot be read keeps its lock.
2. The second probe is a pid probe only. It starts no start-time query, so it adds no process, no timeout, and no wait bound. The existing read timeouts of ADR 0020 decision 7 are unchanged, and the total wait of one liveness read stays the same.
3. Every other liveness rule stays in force: the pid-only check for a dead pid, the `linux-proc` namespace rule, the stamp forms and validity, the 2 s tolerance, and the fail-closed read for a live pid with no recorded stamp, an invalid stamp, or a kind mismatch.

## Consequences

- A stale lock whose recorded pid now names another process is freed once that process ends, even when its start time cannot be read. The next call then marks the run `interrupted` instead of refusing.
- known-limit: a lock whose recorded pid still runs, and whose current start time cannot be read, stays alive on both probes. An unreadable stamp while the pid stays live still keeps the lock, so this decision does not cover that case, and a person still checks that the owner is gone and removes the lock file.
- The state lock acquisition and a waiting caller apply one rule, because both read liveness through `ownerAlive`.
- A liveness read that finds no current stamp pays one extra pid probe, which starts no process.

## Alternatives

1. **Read the start time again after a failed read.** Rejected. Each read spawns PowerShell on Windows with a 5 s timeout, so a second read doubles the worst case of one liveness check, and a pid that ended keeps returning no stamp.
2. **Read a null current stamp as dead.** Rejected. It frees the lock of a running owner whenever the start-time source fails, which is the fail-open gap that ADR 0020 decision 7 closes.
3. **Shorten the 2 s tolerance.** Rejected. The tolerance covers the one-second resolution of the stamp source on macOS and Windows, a reuse can still fall inside it, and it settles no read that returns no stamp.
4. **Wait longer in the test case only.** Rejected. The case already waits on the state lock's own rule (`lockHeld`, which calls `ownerAlive`). The two reads disagreed inside that rule, so a longer wait would only move the race.

## Links

- [Issue #2279: Find why the state lock reads a killed dispatch's owner as live after the dead-turn test's wait reads it as gone](https://github.com/andromarces/agent-loops/issues/2279)
- [Issue #1544: Record the dead-turn test failures and their cause](https://github.com/andromarces/agent-loops/issues/1544)
- [PR #2317: Free a lock whose owner pid is gone after a failed stamp read](https://github.com/andromarces/agent-loops/pull/2317)
- [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [Implementation: owner liveness](../src/lib/process-identity.mjs)
- [Implementation: state lock](../src/lib/state-lock.mjs)
- [Tests: start-time cache and owner liveness](../tests/lib/process-identity.start-time-cache.test.mjs)
- [Tests: killed-dispatch recovery](../tests/role/index.dead-turn-tmpdir.test.mjs)
- [ADR Index](README.md)
