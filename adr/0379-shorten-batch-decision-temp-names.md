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
With that id and the longest item key, the owner decision file name reaches 243 bytes.
`createExclusive` in `src/batch/store.mjs` named its temp file `${file}.${process.pid}.${randomUUID()}.tmp`.
That temp name added the full target name plus process id and UUID bytes.
On macOS the temp name passed the 255-byte file name limit, and `createDecision` failed with `ENAMETOOLONG`.
The owner then could not answer the stopped loop.

## Decision

1. **Use a short temp name.** `createExclusive` writes the temp file as `<pid>.<uuid>.tmp` in the target directory.
   The temp name does not contain or grow with the target name.
2. **Keep the decision id format.** Decision and answer file names keep their present readable form.
   A final name stays at most 243 bytes: batch id 128, `-item-` 6, key 69, `-` 1, attempt 16, `-` 1, hash 8, retry suffix 9, `.json` 5.
3. **Keep stored ids readable.** The read side accepts each stored decision id as it is.
   An existing store with a shorter id stays readable and answerable, also with an open decision.

## Consequences

- A loop of a 128-character batch id and the longest item key can store, show, and answer an owner decision.
- The 128-character batch id limit stays unchanged.
- The temp name no longer carries the target name, so no code can parse a temp by target prefix.

## Alternatives

1. **Shorten the decision id with a hash of the full identity.** Not taken. It changes the id format and adds mapping rules.
2. **Refuse a batch id that is too long in `batch start`.** Not taken. It rejects a valid 128-character id before any state write.
3. **Lower the 128-character batch id limit.** Not taken. It breaks the accepted limit and existing long-id stores.

## Authors

Andro Marces

## Links

- [Issue #2687](https://github.com/andromarces/agent-loops/issues/2687)
- [ADR 0110: Release batch loop slots on owner decisions, resume after merges, and notify](0110-release-batch-slots-on-owner-decisions.md)
- [ADR 0370: Resume a killed batch loop with a proven interrupted worker turn](0370-resume-a-killed-loop-with-a-proven-interrupted-worker-turn.md)
- [ADR Index](README.md)
