# 0379. Shorten batch decision temp names

## Status

accepted

## Supersedes

This ADR partially supersedes [ADR 0370: Resume a killed batch loop with a proven interrupted worker turn](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md).
The replaced part is the consequence that a 128-character batch id with the longest item key gives a decision file that the store cannot write.
Every other decision, consequence, and alternative of ADR 0370 stays in force.

## Date

2026-12-27

## Context

A batch id can hold 128 characters.
With that id, the longest item key, and a 16-digit attempt count, the final decision file name reaches 243 bytes.
That final name stays below the 255-byte file name limit.
`createExclusive` in `src/batch/store.mjs` named its temp file `${file}.${process.pid}.${randomUUID()}.tmp`.
The temp name added the full target name plus process id and UUID bytes, so it passed the limit.
On macOS `createDecision` then failed with `ENAMETOOLONG`, and the owner had no way to answer the stopped loop.

## Decision

1. **Use a short temp name.** `createExclusive` writes the temp file as `<pid>.<uuid>.tmp` in the target directory.
   The temp name does not contain or grow with the target name.
2. **Keep the decision id format.** Decision and answer file names keep their present readable form.
   With a 16-digit attempt count, a final name stays at most 243 bytes.
   It holds batch id 128, `-item-` 6, key 69, `-` 1, attempt 16, `-` 1, hash 8, retry suffix 9, and `.json` 5.
3. **Keep stored ids readable.** The read side accepts each stored decision id as it is.
   An existing store with a shorter id stays readable and answerable, also with an open decision.

## Consequences

- With a 128-character batch id and the longest item key, a loop can store, show, and answer an owner decision when the full path fits.
- The 128-character batch id limit stays unchanged.
- Claim files and control request files get the same short temporary name.
- The 243-byte bound covers one file name, not the full path. The macOS path limit is 1,024 bytes with the final NUL byte. `/batches/`, a 128-byte batch id, `/decisions/`, and a 243-byte name take 391 bytes, so a runs root of up to 632 bytes fits. A longer runs root still fails with `ENAMETOOLONG`, and this change does not alter that.
- The temp name no longer carries the target name. No code finds or parses a temp file by that name.

## Alternatives

1. **Shorten the decision id with a hash of the full identity.** Not taken. It adds a second id format, and an answer to a stored long id still needs the short temporary name.
2. **Refuse a batch id that is too long in `batch start`.** Not taken. It rejects a valid 128-character id before any state write.
3. **Lower the 128-character batch id limit.** Not taken. It breaks the accepted limit and existing long-id stores.

## Authors

Andro Marces

## Links

- [Issue #2687](https://github.com/andromarces/agent-loops/issues/2687)
- [Pull Request #2701](https://github.com/andromarces/agent-loops/pull/2701)
- [ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md)
- [ADR 0370: Resume a killed batch loop with a proven interrupted worker turn](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md)
- [Implementation: batch store](../src/batch/store.mjs)
- [Tests: batch decisions](../tests/batch/decisions.test.mjs)
- [ADR Index](README.md)
