# 0234. Trace each body-lock event in a per-body log beside its lock file

## Status

accepted

## Date

2026-12-11

## Context

A batch run on macOS had three loops edit one issue body within 90 seconds. Each loop reported that its whole read, edit, compare, write, and re-read ran inside one `agent-loop body-lock` call. Even so, one write was based on a body read made before another writer's write, and a later re-read found a duplicate of an old line and needed a repair. Under a lock that covers the read and the write, that outcome needs either a writer outside the lock or a lock that did not exclude a second holder. The run left no record that could tell which. Issue #2268 asks for a trace of each acquisition and release.

The lock is one file per repository and number under the body-lock root, and its owner record holds a pid, a start time, and a nonce (ADR 0208). `state-lock.mjs` already writes a `warn` line for a stale removal, and `body-lock.mjs` writes an `info` line for an acquisition, a release, and a wait. Those lines name no repository, number, or nonce, so a line from one writer cannot be correlated with the body edits of another writer after the run.

A stale removal is a normal reclaim after a crashed or killed holder. On macOS `ownerAlive` compares a `darwin-lstart` stamp and differs only when both stamps parse and `Math.abs(a.seconds - b.seconds) > 2` seconds; a failed, empty, or unparsable current read keeps the owner alive. A stale-removal line alone therefore does not show a lock fault.

## Decision

1. **One log per body, beside its lock file.** `body-lock` appends to `<lock hash>.events.log` in the same directory as the body's `<lock hash>.lock` file, with one rotation file `<lock hash>.events.log.1`. The name differs from the lock, temp, and claim names, so the temp and orphan-claim cleanup of `state-lock.mjs` cannot match or remove it.
2. **Events and when each line is written.**
   - `acquired`: after the lock is won, while it is held.
   - `releasing`: while the lock is still held, after the nonce check confirms this holder owns it, and before the removal attempt.
   - `released`: after the lock file was removed, even when a later claim cleanup throws.
   - `release-failed`: when the removal attempt throws, for example `EBUSY` on Windows, and the lock file stays, or when the owner record cannot be read. One extra field, `reason`, holds `remove-error` or `owner-unreadable` for the two cases. The log never holds `released` for a removal that did not happen.
   - `release-refused`: only when the owner record was read and holds another nonce.
   - `stale-owner-removing`: by the waiter that wins the stale-removal claim, after the stale content is confirmed and before the stale lock file is unlinked. It names the stale owner's pid, start time, and nonce as recorded in the lock, plus the remover's pid.
   - `wait-bound-reached`: when the wait bound ends with no lock.
3. **Fields.** Each line holds the ISO time, event, repository, number, pid, process start time, lock nonce, remover pid (null except for `stale-owner-removing`), and reason (null except for `release-failed`). A line holds no body text, no command text, and no environment value. The holder fields stay pid, start time, and nonce; there is no batch, loop, turn, or role field, and the log does not map a holder to a loop or turn.
4. **Order.** An `acquired` line of a new holder never precedes the previous holder's `releasing` line, or the `stale-owner-removing` line that ended a dead holder's interval. `released` is written after the lock file is removed, so a new holder's `acquired` line can appear before the previous holder's `released` line; the order rule is the one above. A line for a stale removal is written only by the waiter that unlinks the file.
5. **Best effort, with a known delay.** A failed log write warns and never fails or refuses the lock or its command. A missing line is not evidence of a lock fault, because a failed write leaves it out and logs a warning. The append is synchronous. A slow filesystem can delay the lock by the duration of one append; that is the approved limit of this decision.
6. **Size bound.** The file rotates once to `<lock hash>.events.log.1` when it reaches 1 MiB. Rotation runs only on an `acquired` or `releasing` write, which is made while the writer holds that body's lock. A line written outside the lock (`stale-owner-removing`, `wait-bound-reached`, `release-refused`, `release-failed`, `released`) only appends and never rotates. A failed rotation is a failed write, which warns and skips that line.
7. **No other lock behavior change.** The lock file, owner record, stale recovery, wait bound, exit codes, and command execution are unchanged. `releaseOwnedLock` and every other `state-lock.mjs` helper return the same value and throw the same errors on every path as before this change, including a transient sharing failure on the guarded re-read, which returned true. Batch recovery, remove-state, test slots, and every other caller see no change. `tryStateLock` gains an optional stale-removal callback. `releaseOwnedLock` gains an optional pre-removal callback and an optional `onOutcome` callback that receives the structured release outcome only for the body-lock caller; its return value and errors are unchanged.
8. **Docs.** The `body-lock` help and `docs/reference/body-lock.md` state the per-body log location, literal event values, when each is written, the fields, the order rule, the rotation rule, the best-effort rule, and the append delay.

## Consequences

- A later clash is traceable. An `acquired` line before the previous `releasing` points to a lock fault. A missing line is not evidence, because a failed best-effort write leaves it out and logs a warning. A serialized pair of intervals with no `release-failed` or `release-refused` line at the clash time points to a read outside the lock, because the advisory rule allows that.
- A `stale-owner-removing` line is normal after a crashed or killed holder. It becomes evidence only with its pid, start time, and nonce and the surrounding intervals.
- The log identifies the body-lock process by pid, start time, and nonce. It makes no batch, loop, turn, or role claim.
- The synchronous append is short on a local file. A failed write costs one warning line and one skipped event. A slow filesystem can delay the lock by one append.
- The log is machine-wide, like the lock root. On a host where the OS temporary directory is shared between users, every user writes and reads the same body logs. The lock files already share that root, and the repository rules require a per-user root where the temporary directory is shared.
- One rotation bounds the pair at about twice the cap and keeps the latest events; between held writes, append-only lines can grow a log past the cap until the next held write rotates it.
- Shared helper callers keep their base result and errors, so batch recovery, remove-state, and test slots are unaffected.
- The log holds no body or command text, so a trace can be shared without the content of a private body.

## Live probe (2026-12-27)

The trace was checked on a live batch with concurrent workers that edited one issue body (issue #710). Source `2ed5176d`, Windows 11 10.0.26320.10270, Node v27.0.0-alpha.0.5.0, gh 2.108.0, agent-loop 0.10.0, Claude Code 2.1.358, Git 2.56.1.windows.2. Every role requested `haiku`. The transcripts record `claude-haiku-5-5` for the workers and `claude-sonnet-5-6` for the orchestrators and reviewers. The times are 2026-12-26 18:35 to 18:40 UTC.

- Setup: one `batch start` with three task items and `--loops 3` on the private repository `andromarces/agent-loops-live-tests`. Each task added one line to the body of issue 68 there and named no `body-lock` command. The lock root was `<probe>/locks-batch`, set with `AGENT_LOOP_BODY_LOCKS_ROOT`. Exit 0, three loops `succeeded`. The three worker sessions overlapped from 18:36:04.977 to 18:36:25.442.
- Each worker ran `<node> <repo>/src/cli.mjs body-lock --repo andromarces/agent-loops-live-tests --number 68 --append-file <path> --kind issue`, the append form that its prompt rendered (one worker put `--kind issue` first). No other command in the recorded sessions wrote the body.
- `<lock hash>.events.log` held nine lines, three each of `acquired`, `releasing`, and `released`, and no other event. Times of 2026-12-26, with the pid and the nonce prefix:
  - 73892 `d987786b`: `acquired` 18:36:11.894, `releasing` 18:36:15.562, `released` 18:36:15.566.
  - 81740 `370546cb`: `acquired` 18:36:17.135, `releasing` 18:36:23.247, `released` 18:36:23.251.
  - 92600 `3eb537fe`: `acquired` 18:36:26.556, `releasing` 18:36:38.524, `released` 18:36:38.528.
- Each `acquired` followed the previous `releasing`. The log stayed after the batch ended.
- The issue edit history held three edits. Each added one of the three lines inside one lock interval, removed no line, and left no duplicate line. No worker output named a restore.
- The third worker printed `waiting for the body lock` and then `removing stale body lock (dead pid 81740)`. The log holds `releasing` and `released` lines for that pid and no `stale-owner-removing` line, so it records no stale removal. At that source, `state-lock.mjs` printed that warning before it confirmed the lock file content under the removal claim.
- Controls: an order and pairing check of the log passed. It failed on a copy with the second `acquired` line moved before the first `releasing` line, and on a copy with one `releasing` line removed. On issue 69 of the same repository, two read, wait, and write edits with a separate lock root each had overlapping intervals and kept only the second line. With one shared lock root, the intervals did not overlap and both lines stayed. Every writer exited 0.
- Second batch (19:22 to 19:24 UTC): the same setup on issue 70. Three loops `succeeded`, and the worker sessions overlapped from 19:23:03.414 to 19:23:16.016. Each worker ran an append form, two with `--append` and one with `--append-file`. The log held three lines each of `acquired`, `releasing`, and `released`, passed the order and pairing check, and held no other event. The three edits each fell inside one lock interval, removed no line, and left no duplicate.
- The second batch used the default lock root under the temporary directory of its starting process, because the start script did not pass the probe root. A `.1` file seeded in the probe root was thus outside the run, and the survival of a `.1` file was not tested. After the batch, the used root held only the event log, 2181 bytes, and no `.1` file. A rotation leaves a `.1` file, so none ran, and the `.1` part did not apply.
- Trace absent: with a directory in place of the log file in a probe lock root, one append on issue 71 exited 0 and the line stayed. It warned `body lock event log not written: EISDIR`, wrote no event line, and the check of the log failed. From an empty probe root, the same append form wrote one log file and no `.1` file, and the check passed.
- Attempts: two batch runs, one control run of each kind, and one batch start that exited 2 before any loop, on a failed `origin` fetch of the probe clone. One evidence collection copied 19 of 20 files and refused one session file on its secret scan. The evidence now holds that file, and no output of a later copy was kept. One more collection attempt was reported without a kept output, so it is unverified.

## Live probe (2027-01-02, #710 item 1, second run)

The `.1` survival was checked again with concurrent `body-lock` edits under one seeded rotation file, with a control that ran the same steps with only the rotation size gate off. Source `043286c628e7fc854c758eeee47257eab528f970`, agent-loop 0.10.0, Windows 11 build `26320`, Node `v27.0.0-alpha.0.6.0`, `gh` 2.108.0, Git 2.56.1. Times are 2027-01-02 15:01 to 15:03 UTC.

- Setup: one disposable issue in the private repository `andromarces/agent-loops-live-tests` for the probe and one for the control, and one lock root per run used only by that run. Each `<lock hash>.events.log.1` file was seeded with one sentinel line; a copy of each seed and its SHA-256 were kept before the run.
- Two writers ran `body-lock --append` on the probe issue body at the same time, each in its own process with no other lock holder. Both exited 0. Their process intervals overlapped (15:01:38.175 to 15:01:45.905 and 15:01:38.188 to 15:01:42.515).
- The events log held two lines each of `acquired`, `releasing`, and `released`, and no other event. Each `acquired` followed the previous `releasing`, so the two intervals did not overlap.
- The `.1` file held the same bytes after the run: the SHA-256 digest before and after was identical. The body held both appended lines with no duplicate.
- Control: the same steps ran with only the rotation size gate off (a temporary edit that removed the early return in `rotateLog` in `src/lib/body-lock-log.mjs`; restored byte-identical after the run). The seeded `.1` bytes did not survive: the file held a rotated log generation after the run, and its digest differed from the kept seed copy. Both control edits exited 0.
- Attempts: 2 probe writers and 2 control writers, 0 invalid. Both disposable issues were closed after the run.

## Alternatives

1. **Write the event to the batch loop transcript.** Not taken. The transcript of a loop holds the events of that loop only, so correlating two loops needs a join after the run, and a body-lock call started by hand has no transcript.
2. **Keep the existing log lines only.** Not taken. They name no repository, number, or nonce, so a clash cannot be attributed.
3. **Trace the whole command line.** Not taken. It can hold body text and secrets, and the event identity does not need it.
4. **Leave the log unbounded.** Not taken. A machine-wide file that every body edit appends to grows without limit.
5. **Rotate on every event.** Not taken. Rotation would move a line that the writer does not hold the lock for, so it runs only on a write made under the lock.

## Authors

Andro Marces

## Links

- [Issue #2268](https://github.com/andromarces/agent-loops/issues/2268)
- [Pull request #2269](https://github.com/andromarces/agent-loops/pull/2269)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- Implementation:
  - Source: `holdBodyLock` in `src/lib/body-lock.mjs`
  - Source: `recordBodyLockEvent` in `src/lib/body-lock-log.mjs`
  - Source: `releaseOwnedLock` and `tryStateLock` in `src/lib/state-lock.mjs`
  - Reference: `docs/reference/body-lock.md`
- [ADR Index](README.md)
