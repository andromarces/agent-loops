# 0277. Adopt an existing local copy into the comparison

## Status

partially-superseded

Partially superseded by [ADR 0391: Limit the size of each input that enters a prompt or an envelope](0391-limit-inputs-that-enter-a-prompt-or-envelope.md). The replaced part is decision 4's uncapped init envelope. Each list caps at 20 entries with a count when cut, and `unknown` entries come first. Every other decision stays in force.

## Supersedes

This ADR partially supersedes [ADR 0018: Copy untracked local files into a linked run work tree](0018-copy-local-files-into-a-linked-run-work-tree.md). The replaced parts are decision 4's rule that a file which already exists in `--cwd` is reported as skipped, and decision 13's report shape `localFiles: { copied, skipped }`. Decision 5, no overwrite, stays in force: the init never replaces, deletes, or changes the mode of an existing file. Every other decision of ADR 0018 stays in force.

This ADR partially supersedes [ADR 0074: Report the side that changed in localFilesDiffer](0074-report-the-side-that-changed-in-local-files-differ.md). The replaced parts are:

- Decision 1: an existing copy that the init adopts also gets a stored hash, from the guarded read that compared it, or from the stored hash of the previous terminal run state of the same `--cwd`.
- Decision 2: the init envelope now carries `localFilesDiffer` too.
- Decision 3: an existing copy that cannot be adopted is reported as `unknown` once on the init envelope, and no later dispatch repeats it.
- Decision 4: the init envelope is not capped at 20 entries. The redaction and the sort stay.
- The Consequences sentence that the state file grows by one hash per copied file: an adopted existing file adds one too.

The rest of ADR 0074 stays in force: the `source`, `copy`, and `both` sides, the rule that a missing or unreadable side counts as changed, and the 20-entry cap of a later dispatch.

This ADR partially supersedes [ADR 0078: Record a hand refresh of a copied local file](0078-record-a-hand-refresh-of-a-copied-local-file.md). The replaced parts are decision 1's copied-file scope, decision 3's refusal of "a path that init did not copy", and the Consequences sentence that the state field keeps one hash per copied file. An adopted path is accepted, and it keeps one hash. Every other decision stays in force.

No sentence of ADR 0050, ADR 0075, or ADR 0148 is replaced. ADR 0050's operator paths, ADR 0075's turn window over `localFilesCopied`, and ADR 0148's omission of the `localFilesDiffer` rules from the headless prompt keep their text: an adopted path joins `localFilesCopied`, and a headless result still cannot carry the field.

## Date

2026-12-17

## Context

A second `role` run in one linked work tree reported the files that an earlier run copied as skipped, although the child had them. The exclusive copy never replaces an existing file, which is correct, but the report did not separate an existing copy from a path that a copy rule refused. It also stored no hash for an existing copy, so a source that changed after the first copy gave no field, and `refresh-local` could not refresh the old copy (issue #2409).

An existing copy is not proof that the source did not change, and a copy that a turn or a user edited is not proof of the source either. The init therefore adopts a copy only when one guarded read proves it equal to the source, or equal to the hash that the previous terminal run stored for it. A read failure is reported and trusted for nothing.

## Decision

1. **Existing, apart from skipped.** `copyLocalFiles` returns `{ copied, existing, skipped }`, each a sorted list of root-relative names. `copied` holds the files that this call wrote. A path is `existing` only when its target is already a plain file, is ignored in the work tree, and passes every other copy rule, the source checks of `copyOne` included. Every other refused target, such as a link, a directory, a control file, a lock file, a blocked ancestor, a file that is not ignored, or a source over the size cap, stays in `skipped`. A local file under a gitlink also stays in `skipped`. A `--copy-local-path` file under a gitlink is skipped when the gitlink directory in `--cwd` holds a `.git` entry. Without that entry, `git check-ignore` fails and the init fails before any copy. The source checks are the same function, not a second copy. The count log line counts existing files, and the headless `local-files` event carries the field.
2. **Adoption, one guarded read per side.** On a later init, each existing path is compared by `adoptExistingLocalFiles` with the guarded read of `readGuardedFile`. The rules run in this order:
   1. The copy equals the source: adopt it with the hash of that read.
   2. The copy equals the hash that the previous terminal run state of this same `--cwd` stored for the path, and the source was read and differs: adopt it with that stored hash, and report `source`.
   3. Any other case, a read failure included: adopt nothing, and report `unknown`.
      The stored hash is validated with `isSha256Hex` and an own-property check, so a legacy or malformed value gives case 3 for a copy that differs from its source, and no throw.
3. **State.** Adopted names join `localFilesCopied`, and their hashes join `localFilesCopiedSha256`, so the later compare, the turn source window, and `refresh-local` cover them with no second code path. The envelope field `localFiles.copied` still holds only the written files. A case 3 path joins neither, so `refresh-local` refuses it. Init never overwrites, deletes, or changes the mode of an existing file, and no consumer of `localFilesCopied` does so without an explicit `refresh-local` call.
4. **Envelope.** The init envelope carries `localFilesDiffer` for cases 2 and 3, and the failed-first-turn envelope carries it too. The init list is not cut at 20 entries, because an `unknown` entry appears once only and a cut would lose it. The path redaction and the sort apply on both paths, and a later dispatch keeps the 20-entry cap.
5. **No content.** Hashes and content never reach an envelope, an event, a log line, or an error text.

## Consequences

- A second init in one linked work tree reports an existing copy apart from a refused path, and a parent can refresh an adopted copy whose source changed.
- A copy that a turn or a user changed is reported once as `unknown` on the init envelope, stays byte-identical, and cannot be refreshed until the parent resolves it.
- An adopted file adds one hash to the state file and no content.
- The headless run reports existing files and adopts nothing, because it has no previous run state. Its turn window stays on the copied files.

## Known limits

- A file whose source left the main work tree between the runs is not in any list, because the walk does not see it.
- A previous run with `--no-copy-local-files` leaves no stored hash, so an existing file that differs from its source is `unknown`.
- A swap between the guarded read and a later write is the approved limit of ADR 0018.
- A listed path whose on-disk spelling in the main work tree differs only in case from the listed name fails the canonical-path check of the guarded read, so an existing copy is reported as `unknown` and is not adopted, even when the content is equal.

## Alternatives

1. **Overwrite an existing copy.** Rejected. ADR 0018 decision 5 keeps no-overwrite, and init has no explicit refresh.
2. **Adopt every existing copy with the previous stored hash.** Rejected. A copy that a turn changed would claim a hash it does not hold, and the breach would be hidden.
3. **Read the copy again after hashing.** Rejected. One guarded read gives both the compare and the adopted hash.
4. **Report an unadopted existing file on every later dispatch.** Rejected. The run tracks no hash for it, so the entry would repeat with no new evidence. One report on the init envelope, under `open`, is enough.

## Authors

Andro Marces

## Links

- [Issue #2409: Report local files that an earlier run left in the work tree apart from skipped files](https://github.com/andromarces/agent-loops/issues/2409)
- [Pull request #2416: Report existing local copies and adopt them into the comparison](https://github.com/andromarces/agent-loops/pull/2416)
- [ADR 0018: Copy untracked local files into a linked run work tree](0018-copy-local-files-into-a-linked-run-work-tree.md)
- [ADR 0074: Report the side that changed in localFilesDiffer](0074-report-the-side-that-changed-in-local-files-differ.md)
- [ADR 0078: Record a hand refresh of a copied local file](0078-record-a-hand-refresh-of-a-copied-local-file.md)
- Implementation: `copyLocalFiles` in `src/lib/local-files.mjs`, `adoptExistingLocalFiles` in `src/lib/local-file-changes.mjs`, the init adoption in `src/role/dispatch.mjs`, and the `refresh-local` refusal in `src/role/index.mjs`
- Tests: `tests/lib/local-files.test.mjs`, `tests/role/index.local-files.test.mjs`, `tests/role/index.refresh-local.test.mjs`, `tests/runtime.local-files.test.mjs`
- Documented in [Local files copied into the work tree](../docs/orchestrator/local-files-copy.md), [Local files in a linked work tree](../docs/reference/harness-entry-points.md#local-files-in-a-linked-work-tree), and [Role subcommands](../docs/reference/role.md)
- [ADR Index](README.md)
