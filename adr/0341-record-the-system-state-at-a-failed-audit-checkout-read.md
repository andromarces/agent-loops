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

1. **Opt-in, Windows, failed reads only.** `recordSystemState` in `src/lib/system-state-record.mjs` runs only after a checkout read of an audit failed, only on Windows, and only when `AGENT_LOOP_SYSTEM_STATE` is set. Only the Windows CI test step sets it, and every child inherits it.
2. **Fields.**
   - Free and total physical memory, read in process and logged first.
   - Free commit, commit limit, and process count, from one `powershell.exe` read of `Win32_OperatingSystem`.
   - The System log entries Application Popup 26, Win32k 243, and Resource-Exhaustion-Detector 2004, from one `wevtutil.exe` query, from 60 s before the failed read started to 5 s after it failed. At most 8 entries are logged, newest first, as a label, id, and time, with their count, and the record says when the cap was reached.
3. **One deadline.** The two processes run under one 5 s deadline. The event query starts 2 s after the call, because an entry takes a moment to reach the System log: in runner probes, a query made 0.1 s after a Win32k 243 entry did not return it, a poll first returned such an entry 1.1 s after its time, and the flush timer of the `EventLog-System` trace session was 1 s. The reads run under the deadline, and the audit abort signal ends them early. A canceled run starts neither, and a cancel during the record ends the audit as a cancel at any other point does. Each value is logged when it arrives. A read that passes its bound ends only its own process, with no `taskkill`: neither program starts a child, and a running `taskkill` holds the caller after the record returns.
4. **A failed read is a value.** It names its exit code, spawn error code, timeout, abort, or unparseable output. An event query with no entry is logged as read with a count of 0.
5. **Log lines only.** The record never throws, and changes no read result, pause reason, stop text, saved state, or exit code. It is no retry of the Git read. The process-end entries of ADR 0301 are read before it starts a process.
6. **Nothing private.** No line holds an event message or XML, a computer or user name, a path, a command line, an environment value, or stderr text.

## What the fields can and cannot separate

- Low free commit, with event 2004 or 26, points to commit exhaustion. In the probe, that state gave `0xC000012D` and a spawn error, not `0xC0000142`.
- Event 243 shows a failed desktop heap allocation. Its absence rules nothing out: the probe logged one entry for a whole load.
- The process count shows process load, and not the load of one desktop.
- A failed PowerShell or `wevtutil` read shows that another process start failed or stalled too.
- No field is shown to identify the cause of `0xC0000142`, because no probe load produced it. A value read after a failure can differ from the value at the failure.

## Consequences

- A failed read on Windows CI can take up to 5 s longer before the audit stops.
- With the variable unset, nothing changes and no process starts.
- A test that fakes a failed read passes a no-op record, so that it starts no real read.
- A test that starts a runtime without `AGENT_LOOP_SYSTEM_STATE` in its environment records nothing.
- ADR 0301 stays in force in all its parts.

## Alternatives

1. **`tasklist.exe` for the process count**: rejected. The CIM read gives the count, and `tasklist` took up to 22 s in the probe.
2. **Keep a sampler running during the tests**: rejected. It adds load and a process to every run for a rare failure.
3. **Read the commit data in process**: rejected. Node has no such read, and no dependency is added.
4. **Record the state from a workflow step after the tests**: rejected. It reads the host minutes after the failure.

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
