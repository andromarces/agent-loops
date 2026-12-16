# 0272. Fall back to CIM CreationDate for the Windows start time

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md). The replaced part is decision 7's Windows source item: `Process.StartTime` as the only Windows start-time source. In force: decisions 1 to 6, the stamp forms, the 5 s timeout, the 2 s tolerance, the fail-closed rules as [ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md) amends them, the Linux and macOS sources, the pid-only rule, the namespace rule, and every other clause of decision 7.

## Date

2026-12-16

## Context

On Windows, `processStartTime` reads `[System.Diagnostics.Process]::GetProcessById(pid).StartTime`. Without elevation that property is empty for a process the caller cannot open, so the read gives no stamp. `ownerAlive` then reads a live pid as its recorded owner, so `role remove-state` kept the state directory of a terminal run whose recorded child pid had been reused by such a process (issue #2379).

`Win32_Process.CreationDate` is present for those processes. [ADR 0213](0213-filter-windows-descendants-by-creation-time.md) already reads it as epoch seconds for Windows descendants.

## Decision

1. **One call, one bound.** The Windows read stays one `powershell.exe` call under the existing 5000 ms bound. The CIM read runs inside that call, only when `StartTime` is empty or its read throws. A readable `StartTime` makes no CIM query.
2. **The fallback source.** The fallback is `(Get-CimInstance Win32_Process -Filter "ProcessId=<pid>").CreationDate`, converted with `[DateTimeOffset]::new(...).ToUnixTimeSeconds()`, the same conversion as `StartTime`.
3. **The output contract is unchanged.** Plain epoch-second digits give a `win32-creation:<digits>` stamp, and anything else gives null. A null `CreationDate` prints nothing, so no default date becomes a stamp. When both reads fail, or the process is absent, the call prints nothing usable and the result is null.
4. **Fail closed as before.** `ownerAlive`, the 2 s tolerance, and the stamp cache do not change. A live pid whose current stamp cannot be read still reads alive while the second pid probe in [ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md) finds it alive; a pid that is gone then reads dead.

## Evidence

- Measured on one non-elevated Windows host with one PowerShell process over every process: 423 processes, 150 with an empty `StartTime` and 0 throwing, 273 with both values, 273 equal epoch seconds and 0 different, and every `CreationDate` with Kind Local. The live comparison found equal epoch seconds for every process that had both values. The same conversion expression is used for both sources so that it adds no difference of its own; it preserves only the instant each source supplies and does not prove that a live provider supplies the correct instant in the repeated daylight-saving hour.
- Measured with the culture set inside the probe process only (`ar-SA`, `fa-IR`, `de-DE`, `en-US`): the `StartTime` and `CreationDate` epochs stayed equal in each culture.
- Measured the repeated daylight-saving hour with synthetic timestamps in one probe process whose cached local zone was an Eastern-like zone set by reflection: the `Process.StartTime` path (`DateTime.FromFileTime` and the same conversion) and the CIM converter step (`TimeZoneInfo.ConvertTimeFromUtc` and the same conversion) each recovered the correct epoch second for each occurrence of the ambiguous 01:30 wall time, and the two occurrences stayed 3600 s apart. Scope: synthetic timestamps through the installed framework and the native CIM converter step. A live `Win32_Process` result for a process created in that hour is not verified.
- Measured the time zone only in part. Replacing the cached local zone of `TimeZoneInfo` by reflection inside the probe process changed `Local.Id` but not the offset the conversion used, and the two epochs stayed equal. Inferred: both values are Local `DateTime` values put through the same expression, so any zone effect enters through that one conversion; whether a live provider supplies the same instant under a changed zone was not measured.

## Consequences

- A reused pid that now belongs to a process the caller cannot open reads with its CIM stamp, so `ownerAlive` reads it as a different process and `role remove-state` removes a terminal run.
- A recorded child that still runs keeps its directory when the fallback stamp matches the recorded stamp.
- known-limit: a live pid for which both reads fail still reads alive, consistent with the known-limit of [ADR 0252](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md).
- Cost: the fallback path adds one CIM read inside the same PowerShell call. Measured on the probe host: 470 ms for the fallback path and 278 ms for a readable `StartTime` path, each one `processStartTime` call. A readable `StartTime` pays no CIM cost.

## Alternatives

1. **A second PowerShell call for CIM.** Rejected. It would pay a second startup and need a second time bound for the same query.
2. **Prefer CIM over `StartTime`.** Rejected. A readable `StartTime` is the existing source and costs no CIM query; preferring CIM would pay the CIM read on every lock check.
3. **A native process query.** Rejected. Decision 7 of [ADR 0020](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md) records that no native dependency is added.

## Links

- [Issue #2379](https://github.com/andromarces/agent-loops/issues/2379)
- [PR #2381](https://github.com/andromarces/agent-loops/pull/2381)
- [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0213: Filter Windows descendants of a dead turn by process creation time](0213-filter-windows-descendants-by-creation-time.md)
- [ADR 0252: Free a lock whose owner pid is gone after a failed start-time read](0252-free-a-lock-whose-owner-pid-is-gone-after-a-failed-start-time-read.md)
- [Implementation: process start time](../src/lib/process-identity.mjs)
- [Tests: Windows start-time query](../tests/lib/process-identity.start-time-query.test.mjs)
- [ADR Index](README.md)
