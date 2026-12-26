# 0349. Find the package store from the Git work tree root

## Status

accepted

## Supersedes

Partially supersedes [ADR 0337: Leave another project out of the package store field](0337-leave-another-project-out-of-the-package-store-field.md). The replaced part is the Consequences bullet that finds the store only from `node_modules/.modules.yaml` directly below `cwd`. Every decision, every other consequence, and every alternative of ADR 0337 stays in force.

## Date

2026-12-26

## Context

`packageStoreEntries` needs the store that pnpm recorded in `node_modules/.modules.yaml`. A workspace package often has no such file. With a lookup in `cwd` only, a run that starts there carries no field, and a reviewer install that changes the shared store is not reported ([issue #2620](https://github.com/andromarces/agent-loops/issues/2620)). The filter of [issue #2577](https://github.com/andromarces/agent-loops/issues/2577) already reads the Git work tree root.

## Decision

1. **Order.** The runtime reads the file in `cwd` first. Only when that file does not exist (the open fails with ENOENT or ENOTDIR) does it read the file in the Git work tree root of `cwd`. A linked work tree uses its own root.
2. **A file that exists is final.** A file in `cwd` that is malformed, oversized, unreadable, a directory, without a store, or with a path that is not absolute gives no field and no read of the root file.
3. **Two places.** No directory between `cwd` and the root is read. When the real paths of `cwd` and the root are equal, a lookup opens the file once.
4. **Unknown root.** Without the file in `cwd`, a directory outside Git, or a root read that fails before the bound, gives no field and no warning.
5. **Bounds.** The byte cap applies to each file. The root read takes the abort signal of the store read. After the abort, the lookup starts no new read, and only the close of an opened handle can follow. A passed bound gives the store read warning.

## Consequences

- For a run that starts below the work tree root without its own file, the root file can supply the store. The field still needs a reportable change during a reviewer turn.
- Without the file in `cwd`, each lookup needs a `git rev-parse --show-toplevel` read, which the identity read memo of a command can serve.
- A store that only a directory between `cwd` and the root records is not found.

## Alternatives

1. **Walk every parent directory.** Rejected. It reads files that no rule ties to the run, up to directories outside the work tree.
2. **Read the root when the file in `cwd` is malformed.** Rejected. That file belongs to the install of `cwd`, so another file could name another store.

## Authors

Andro Marces

## Links

- [Issue #2620](https://github.com/andromarces/agent-loops/issues/2620)
- [Issue #2577](https://github.com/andromarces/agent-loops/issues/2577)
- [Pull request #2631](https://github.com/andromarces/agent-loops/pull/2631)
- [ADR 0337](0337-leave-another-project-out-of-the-package-store-field.md)
- Implementation: `packageStoreRoot` in [`package-store-entries.mjs`](../src/lib/evidence/package-store-entries.mjs)
- Documented in [runtime advisory fields](../docs/orchestrator/runtime-advisory-fields.md)
- [ADR Index](README.md)
