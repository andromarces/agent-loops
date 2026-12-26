# 0341. Record the system state at a failed audit checkout read on Windows CI

## Status

accepted

## Date

2026-12-26

## Context

A Git read of the audit checkout fails on Windows CI with no output, with exit 3221225794 (`0xC0000142`) or exit 1 (issue #2419, ADR 0301). The cause is not known, and no captured failure records the state of the host.

A load probe on standard `windows-latest` runners, recorded in the body of #2419, gave neither result under any load:

- No Git call failed with up to 2,048 calls in flight, or with 2,840 Git calls held open (8,659 processes).
- A full desktop heap failed `powershell.exe` with exit 1 and text on stderr, and no Git call.
- At 17 MB free commit, 1 of 200 Git calls exited 3221225773 (`0xC000012D`) and 1 did not spawn.
- One ordinary test shard peaked at 178 processes, with at least 15,746 MB free commit.

No load gave `0xC0000142`. Those numbers show no resource limit that a test shard is known to reach, so the next recurrence needs a record of the host.

## Decision

1. **Opt-in, Windows, failed reads only.** `recordSystemState` in `src/lib/system-state-record.mjs` runs only after a checkout read of an audit failed, only on Windows, and only when `AGENT_LOOP_SYSTEM_STATE` is set. The Windows CI test step sets it for the whole step, so that a real unexpected failed read inside a test records.
2. **Order.** The audit logs the stop text and the process-end entries of ADR 0301, starts the record, and does not wait for it. It saves the stop, attempts to release the audit lock, and then waits for the record, up to its deadline. The lock is free in that wait when the release succeeds. A failed release still waits for the record and then gives its original error. A record that throws, rejects, or ends late changes no read result, pause reason, stop text, saved state, or exit code. A second SIGINT during the wait forces exit code 130, as at any other point of the audit: the stop is already saved, and no summary is printed. The record is no retry of the Git read.
3. **Fields.**
   - Free and total physical memory, read in process and logged first.
   - Free commit, commit limit, and process count, from one `powershell.exe` read of `Win32_OperatingSystem`.
   - The System log entries Application Popup 26, Win32k 243, and Resource-Exhaustion-Detector 2004, from one `wevtutil.exe` query, from 60 s before the failed read started to 5 s after it failed. At most 8 entries are logged, newest first, as a label, id, and time, with their count, and the record says when the cap was reached.
4. **Event wait.** The record waits 2 s before it starts the event query. This rests on one observed Win32k 243 entry in a runner probe: earlier queries did not list it, and a poll that started 1,131 ms after its time returned it at 1,155 ms. That is the delay of one entry, not a flush guarantee. An entry that Windows writes later can be missing.
5. **Direct children.** Both programs run from `System32` as direct children of `node:child_process`, with no shell and a bounded output. Neither starts a child, so no `taskkill`, tree registration, or process-end entry is involved.
6. **One deadline.** The record returns within 5 s of its start, the memory read included. A read with no time left, or that the audit abort signal stops before its start, starts no process, and its line says `before start`. After a signal that came before the reads, only the memory line is logged. A child that still runs at 4.5 s is killed through its handle, and its end is awaited for the rest of the time. After the audit abort signal, the wait is 500 ms at most. A child that does not exit in that bound is released, and a fixed line says so. When the child exited and only its output pipe stayed open, the pipe is released, and a different fixed line says so. A runtime exit during the record kills the live children through their handles.
7. **A failed read is a value.** Only an exit code of 0 with complete output is parsed. Each other result names a spawn error, output error, output over the limit, signal end, exit code, timeout, abort, missing system root, or unparseable output. An error code that Node does not know is printed as `unknown`. An event query with no entry is logged as read with a count of 0.
8. **Nothing private.** No line holds an event message or XML, a computer or user name, a path, a command line, an environment value, or error output text.

## What the fields can and cannot separate

- Low free commit, with event 2004 or 26, points to commit exhaustion. In the probe, that state gave `0xC000012D` and a spawn error, not `0xC0000142`.
- Event 243 shows a failed desktop heap allocation. Its absence rules nothing out: the probe logged one entry for a whole load, and an entry can be written after the query.
- The process count shows process load, and not the load of one desktop.
- A `spawn error`, `no system root`, or `before start` line shows that the process of that read did not start. An exit code, signal end, output over the limit, output error, unparseable output, or a `timeout` without `before start` shows that the process started and then failed or stalled. It does not show that a process start failed.
- No field is shown to identify the cause of `0xC0000142`, because no probe load produced it. A value read after a failure can differ from the value at the failure.

## Consequences

- A failed read on Windows CI can take up to 5 s longer before the audit command returns. The stop is saved before that wait, and the lock is free in it when the release succeeds.
- A cancel during the wait ends the record and leaves the saved stop. A second SIGINT ends the runtime with exit code 130, as at any other point of the audit. The stop is already saved, and no summary is printed.
- With the variable unset, nothing changes and no process starts.
- A test with a deliberately faked failed read passes an injected record, so that it starts no real read. One end-to-end test on Windows runs the real reads.
- A test that starts a runtime without `AGENT_LOOP_SYSTEM_STATE` in its environment records nothing.
- ADR 0301 stays in force in all its parts.

## Alternatives

1. **`execBounded` for the two reads**: rejected. It ends a late child with `taskkill`, records and registers a process tree, and can log the path of a program. These reads start no tree.
2. **Wait for the record before the stop is saved**: rejected. A cancel during the wait then changes the outcome, and a resume meets a held lock.
3. **`tasklist.exe` for the process count**: rejected. The CIM read gives the count, and `tasklist` took up to 22 s in the probe.
4. **Keep a sampler running during the tests**: rejected. It adds load and a process to every run for a rare failure.
5. **Read the commit data in process**: rejected. Node has no such read, and no dependency is added.
6. **Record the state from a workflow step after the tests**: rejected. It reads the host minutes after the failure.

## Authors

Andro Marces

## Links

- [Issue #2419: the false audit result on Windows](https://github.com/andromarces/agent-loops/issues/2419)
- [Issue #1544: Windows and macOS CI failures](https://github.com/andromarces/agent-loops/issues/1544)
- [PR #2612: the system state record](https://github.com/andromarces/agent-loops/pull/2612)
- [ADR 0301: Keep the pid-targeted Windows tree end and record bounded process-end evidence](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md)
- [ADR 0272: Fall back to CIM CreationDate for the Windows start time](0272-fall-back-to-cim-creation-date-for-windows-start-time.md)
- Implementation: `src/lib/system-state-record.mjs`, `checkoutReadFailure` in `src/batch/audit.mjs`, and the Windows test step in `.github/workflows/ci.yml`.
- [ADR Index](README.md)
