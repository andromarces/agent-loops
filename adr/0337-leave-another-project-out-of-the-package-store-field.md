# 0337. Leave another project out of the package store field

## Status

partially-superseded

Superseded by [ADR 0349](0349-find-the-package-store-from-the-git-work-tree-root.md) in part. The replaced part is the Consequences bullet that finds the store only from `node_modules/.modules.yaml` directly below `cwd`. In force: every decision, every other consequence, and every alternative.

## Superseded by

[ADR 0349: Find the package store from the Git work tree root](0349-find-the-package-store-from-the-git-work-tree-root.md) partially supersedes this ADR. The replaced part is the Consequences bullet that finds the store only from `node_modules/.modules.yaml` directly below `cwd`. Every decision, every other consequence, and every alternative stays in force.

## Date

2026-12-26

## Context

A reviewer envelope carries `packageStoreEntries`, the names of the pnpm store entries that changed during the turn. pnpm records each project that it installs as a link under `<version>/projects/` in the store. The store is shared, so an install of another loop or another batch adds such a link during the turn. The parent then reports it under `open`. The parent rule for its own dependency install ([issue #2234](https://github.com/andromarces/agent-loops/issues/2234)) cannot apply, because an orchestrator does not know the installs of another loop.

No ADR states the content of the field. [ADR 0257](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md) names it only for prompt rendering. [ADR 0047](0047-give-each-codex-turn-a-private-temporary-directory.md) and [ADR 0068](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md) define the private temporary directory of a turn.

## Decision

1. **Left-out entry.** The field leaves out a new `<version>/projects/<name>` entry only when the entry is a readable link, its target resolves to a real path, and that path is outside both the work tree of the run and every private temporary directory of the turn. The filter runs before the sort and the cap of 20.
2. **Real paths.** The target is the `realpath` of the entry, not a text resolve of the link, because pnpm writes relative links on POSIX. The work tree is the `realpath` of the Git work tree root of `cwd`. A private directory is the real parent and the name that its creation record holds, because the directory is usually gone at the read. The filter compares with the Git root, so an install at the root stays reported when `cwd` records the store.
3. **Unknown keeps the entry.** The entry stays when it is not a link, the link read or a `realpath` fails, the work tree root cannot be read, or a child call of the turn has no usable directory record.
4. **Other entries.** Entries under `projects/` and `links/` are compared by name. A new or vanished `links/` entry, a vanished `projects/` entry, and a new, changed, or vanished `index.db` stay reported.
5. **Bound.** One `readlink` for each new `projects/` entry. The link reads share the one 5-second bound of the post-turn store read. Each call and each removal of the link reads follows a check of the elapsed time and the abort signal. A failed check stops the link reads, so an entry not yet proven outside stays. The store scan stops when the timer aborts its signal.
6. **Worker turns** carry no field.

## Consequences

- An install in another work tree adds no `projects/` name. A new `links/` entry or an `index.db` change of the same install is named.
- A target that no longer exists stays reported, also when it was the directory of another loop.
- An install by the reviewer into a third place, outside both the work tree and the turn directories, adds no `projects/` name. Its new `links/` entries and `index.db` changes are named.
- The runtime reads link targets of new `projects/` entries. It reads no file content of the store.
- The parent rule for its own dependency install applies to an entry that stays.
- The store is found only from `node_modules/.modules.yaml` directly below `cwd`. A run that starts in a directory without that file carries no field. _This consequence is superseded by [ADR 0349](0349-find-the-package-store-from-the-git-work-tree-root.md)._

### macOS live check of a project link spelled in another case, 2026-12-26

[Issue #708](https://github.com/andromarces/agent-loops/issues/708), source [#2577](https://github.com/andromarces/agent-loops/issues/2577), product commit `9326cac34fa96ac693fd101fd489d6cccd7695b8` (version `0.10.0` in its `package.json`).

- Host: macOS 26.7.3 build 25G342 (arm64, kernel `25.6.0`) on GitHub Actions `macos-latest`, runner image `macos26` version `20261215.0569.1`, Node `v24.24.0`, npm `11.21.3`, pnpm `12.21.0`, git `2.56.1`.
- Setup: `snapshotPackageStore` and `changedInPackageStore` of the clone ran on a real Git work tree, a temporary store, and a non-null `turnDirs`. The `projects/` link was added between the two calls, once absolute and once relative. The test volume was APFS and case-insensitive: a file was found under another case with the same device and inode.
- Result: a link to a directory inside the work tree, with another case in the work tree root segment or in the inner segment, was named. So was a link in the same case. In each, the `realpath` of the entry succeeded with the on-disk spelling, and no `package store project links not read` warning occurred.
- Control, same volume: a link to an existing directory outside the work tree was left out.
- Control, case-sensitive APFS disk image from `hdiutil`: with a second directory that differs from the work tree only in case, a link to it and a link to a directory inside it were left out. A link to a directory inside the work tree was named.
- Control, mechanism off: a probe-only copy of the module that resolved the link text in place of the `realpath` of the entry left out the links with another case in the root segment. It named the links with another case in the inner segment.
- Runs of the temporary branch `probe/708-backslash-and-case`: one, one attempt, concluded `success`, with no canceled or failed attempt. [Run 51948138075](https://github.com/andromarces/agent-loops/actions/runs/51948138075) holds this check and the other macOS check of that date for issue #708.

## Alternatives

1. **Mark the entry as another project.** Rejected. The parent would need a rule for the mark, for an entry that needs no action.
2. **Resolve the link text.** Rejected. A relative link resolves wrongly when the store path goes through a link, such as `/var` on macOS.
3. **Resolve the existing ancestors of a missing target.** Rejected. It proves less than a real path, and an unknown keeps the entry.
4. **Ask the parent or a shared record for the installs of other loops.** Rejected. A batch of another repository takes no part in it.

## Authors

Andro Marces

## Links

- [Issue #2577](https://github.com/andromarces/agent-loops/issues/2577)
- [Pull request #2605](https://github.com/andromarces/agent-loops/pull/2605)
- [ADR 0047](0047-give-each-codex-turn-a-private-temporary-directory.md)
- [ADR 0068](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md)
- [ADR 0257](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md)
- Implementation: `changedInPackageStore` in [`package-store-entries.mjs`](../src/lib/evidence/package-store-entries.mjs)
- Implementation: the turn directory records of `runChild` in [`child-turn.mjs`](../src/child-turn.mjs), passed on by [`turn-evidence-window.mjs`](../src/lib/evidence/turn-evidence-window.mjs)
- Documented in [runtime advisory fields](../docs/orchestrator/runtime-advisory-fields.md)
- [ADR Index](README.md)
