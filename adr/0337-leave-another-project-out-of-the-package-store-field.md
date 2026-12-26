# 0337. Leave another project out of the package store field

## Status

accepted

## Date

2026-12-26

## Context

A reviewer envelope carries `packageStoreEntries`, the names of the pnpm store entries that changed during the turn. pnpm records each project that it installs as a link under `<version>/projects/` in the store. The store is shared, so an install of another loop or another batch adds such a link during the turn. The parent then reports it under `open`. The parent rule for its own dependency install ([issue #2234](https://github.com/andromarces/agent-loops/issues/2234)) cannot apply, because an orchestrator does not know the installs of another loop.

No ADR states the content of the field. [ADR 0257](0257-move-rare-field-format-and-worker-command-rules-out-of-the-first-prompt.md) names it only for prompt rendering. [ADR 0047](0047-give-each-codex-turn-a-private-temporary-directory.md) and [ADR 0068](0068-give-the-turn-of-every-adapter-a-private-temporary-directory.md) define the private temporary directory of a turn.

## Decision

1. **Left-out entry.** The field leaves out a new `<version>/projects/<name>` entry only when the entry is a readable link, its target resolves to a real path, and that path is outside both the work tree of the run and every private temporary directory of the turn. The filter runs before the sort and the cap of 20.
2. **Real paths.** The target is the `realpath` of the entry, not a text resolve of the link, because pnpm writes relative links on POSIX. The work tree is the `realpath` of the Git work tree root of `cwd`. A private directory is the real parent and the name that its creation record holds, because the directory is usually gone at the read.
3. **Unknown keeps the entry.** The entry stays when it is not a link, the link read or a `realpath` fails, the work tree root cannot be read, or a child call of the turn has no usable directory record.
4. **Other entries.** A changed or vanished entry, and every `links/`, `index.db`, and other entry, is reported as before this decision.
5. **Bound.** One `readlink` for each new `projects/` entry, inside the one 5-second deadline of the post-turn store read. No file system call or Git call starts after it. An entry not yet proven outside stays.
6. **Worker turns** carry no field and are unchanged.

## Consequences

- An install in another work tree adds no `projects/` name. A `links/` or `index.db` change of the same install is still named.
- A target that no longer exists stays reported, also when it was the directory of another loop.
- An install by the reviewer into a third place, outside both the work tree and the turn directories, adds no `projects/` name. Its `links/` and `index.db` changes are still named.
- The runtime reads link targets of new `projects/` entries. It still reads no file content of the store.
- The parent rule for its own dependency install applies to an entry that stays.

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
- Implementation: `changedInPackageStore` in `src/lib/evidence/package-store-entries.mjs` and the turn directory records in `runChild` of `src/child-turn.mjs`
- Documented in [runtime advisory fields](../docs/orchestrator/runtime-advisory-fields.md)
- [ADR Index](README.md)
