# 0294. Let a batch skip an ADR number that an open issue reserves

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0217](0217-reserve-the-adr-number-of-each-batch-loop.md) decision 2's assignment rule. The replaced rule assigns `max + 1`, `max + 2`, ... in launch order. The batch now advances to the next number above the highest and steps over each number passed with `--skip-adr`, in launch order, one number for each reservable item. A skipped number does not raise the highest. Decision 1, decision 2's fetch, storage, and failure rules, decisions 3 to 7, and acceptance checks 2 to 10 stay in force. ADR 0220's replacement of acceptance check 1 stays in force as far as the assigned numbers sit above the highest; with the skip option they still do. The fork-head read that ADR 0220 adds stays in force.

## Date

2026-12-18

## Context

A batch reserves an ADR number per reservable loop from the base branch, the remote-tracking branches of `origin`, and open fork pull request heads. It reads no issue body. On 2026-12-17, an open issue reserved the next free number for later work, so the batch gave that number to its first loop and needed a manual workaround. Reading issue text to find reserved numbers is not necessary.

## Decision

1. **A repeatable launch-time option.** `batch start` accepts `--skip-adr <n>` one or more times. Parsing uses the existing positive-integer reader, so `0008` and `8` both mean 8. A missing, zero, negative, or non-numeric value is a usage error with exit 2. A repeated number is harmless and is not refused.
2. **Assignment steps over skipped numbers.** The batch advances to the next number above the highest and steps over each listed number, consecutive ones included. A skipped number does not raise the highest. A skipped number at or below the highest, and the option on a batch that reserves nothing, have no effect and are not errors.
3. **Launch-time only.** The reservation runs only at start, before any state write, and the assigned `adrNumber` is stored in the frozen item and the loop checkpoint. The skip list is not stored in the manifest settings and is not a `batch resume` setting, because a resume and a requeue keep the stored numbers. No items-file field, issue-body read, or task-template placeholder is added, and the rule line text is unchanged.
4. **The orchestrator rule names issue-reserved numbers.** `docs/orchestrator/shared-tracking-artifacts.md` tells the orchestrator to look for numbers that an open issue reserves before dispatch. A batch receives each one as `--skip-adr <n>`; another run counts it as used. `docs/reference/batch.md` and the help text describe the option.

## Acceptance checks

1. `batch start` accepts one or more ADR numbers to skip, and no loop gets one of them.
2. A skipped number that is the next free number is stepped over; consecutive and later skipped numbers are stepped over; a skipped number does not raise the highest; a skipped number at or below the highest, and the option on a batch that reserves nothing, have no effect.
3. A start forwards the parsed list, and a resume with no skip list keeps the stored number.
4. `docs/reference/batch.md` and the help text describe the option, and `docs/orchestrator/shared-tracking-artifacts.md` tells the orchestrator to look for numbers that an open issue reserves.

## Consequences

- A skipped number can stay unused. Unused numbers are allowed, so a gap is acceptable.
- The orchestrator must pass an issue-reserved ADR number explicitly, because the runtime reads no issue body.
- A resume and a task replacement keep the stored `adrNumber` and pay no new read or setting.

## Alternatives

1. **An items-file field.** Rejected. It covers only that source, changes the item shape, and the start-wide option covers every item and item source.
2. **Read issue text to find reserved numbers.** Rejected by issue #2426. The issue does not require it, no issue-body marker is standard, and the orchestrator already reads the issue.
3. **Store the list in the batch settings.** Rejected. Reservation runs only at start, and the stored `adrNumber` already survives resume and requeue; a stored list would suggest that a resume can renumber.

## Authors

Andro Marces

## Links

- [Issue #2426: Let a batch skip an ADR number that an open issue reserves](https://github.com/andromarces/agent-loops/issues/2426)
- [PR #2448: Let a batch skip an ADR number that an open issue reserves](https://github.com/andromarces/agent-loops/pull/2448)
- [ADR 0217: Reserve the ADR number of each batch loop](0217-reserve-the-adr-number-of-each-batch-loop.md)
- [ADR 0220: Count the ADR numbers of fork pull request heads](0220-count-the-adr-numbers-of-fork-pull-request-heads.md)
- Implementation: `src/batch/args.mjs`, `src/batch/supervisor.mjs`, `src/batch/adr-numbers.mjs`
- Tests: `tests/batch/args.test.mjs`, `tests/batch/adr-numbers.test.mjs`
- [ADR Index](README.md)
