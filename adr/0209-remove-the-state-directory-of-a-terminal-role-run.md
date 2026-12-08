# 0209. Remove the state directory of a terminal role run

## Status

accepted

## Date

2026-12-08

## Context

A `agent-loop role` run keeps its state directory,
`<runs root>/<sha256 of --cwd, shortened>/`, after it reaches a terminal lifecycle and its work
tree is removed ([ADR 0008](0008-state-file-turn-history.md)). No command removes the
directory, and the orchestrator instructions give no rule on when a hand delete is safe.
[Removing a work tree](../docs/orchestrator/work-tree-removal.md) covers the work tree only.

Every run with a new work tree path adds one directory under the runs root, so the directories
accumulate in the system temporary directory. A parent that cleans up must hash the `--cwd`
or search `state.json` files, and must decide on its own that a terminal lifecycle makes the
delete safe. A run with a non-terminal lifecycle can still be continued, so its state must
stay.

The work tree lock already treats `finished`, `aborted`, and `halted` as terminal
([ADR 0073](0073-lock-the-work-tree-of-an-active-run.md)). The state lock and the owner
liveness check of [ADR 0020](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
serialize a state read with every other state write. The audit removal of
[ADR 0118](0118-remove-a-finished-audit-work-tree-and-store.md) and the reviewer scratch
removal of [ADR 0042](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md) establish the
link-safe delete that this decision reuses.

## Decision

### 1. One command removes one state directory

`agent-loop role remove-state --cwd <work tree>` is one of the `agent-loop role`
subcommands. It prints one JSON envelope on stdout and logs to stderr, as the other role
subcommands do. It takes only `--cwd`, `--verbose`, and `--help`, and a child role of the
run cannot run it.

The envelope is:

- `{status: "ok", removed: true, lifecycle}` and exit 0 after a removal.
- `{status: "kept", removed: false, reason, lifecycle?}` and exit 1 when the directory stays.
- `{status: "ok", removed: false, reason}` and exit 0 when `--cwd` has no state directory.

The reason names the lifecycle or the condition that kept the directory. A missing state
directory is already clean, so it is not a failure.

### 2. Only a terminal lifecycle is removable

The command reads `state.json` under the state lock and removes the directory only when
`state.lifecycle` is `finished`, `aborted`, or `halted`, the set that
`TERMINAL_LIFECYCLES` holds.

The directory stays when any of these holds:

- The lifecycle is `active`, `dispatched`, `interrupted`, or any value outside the terminal
  set, including a missing value.
- `state.json` is missing or unreadable.
- The state lock is held by another process, read with `withStateLock`.
- The state records a live child process. The check reads `lastDispatch.turnTmpdir.child` and
  reuses `ownerAlive`, the pid and start-time check of ADR 0020. A recorded child that no
  longer runs does not keep the directory.

The lifecycle read and the delete both run inside the lock, so a concurrent command that holds
the lock keeps the directory. A lock left by a dead owner is stale and is taken over as the
state lock already defines.

### 3. The key is the lexical init spelling

The state directory is derived with `statePaths({cwd})` exactly as init derives it. Init
hashes `resolve(--cwd)` without a `realpath` call, so the directory names the lexical path,
and the work tree need not exist when the command runs.

A path that no longer exists keeps its key. The same spelling that init used finds the
directory, including a Windows runner path with the 8.3 short name `RUNNER~1` and a macOS
`/var` path whose real path is `/private/var`. A caller that passes another spelling of the
same work tree is a different key and finds no state directory.
known-limit: the command does not compare the stored `cwd` with `--cwd`, because both derive
the same lexical key; another spelling is not resolved to the init one.

### 4. The delete stays inside the runs root and follows no link

Before the delete, the command resolves the state directory and the runs root
(`AGENT_LOOP_RUNS_ROOT`, else `<os tmpdir>/agent-loops/runs`). It refuses to delete unless
the resolved directory is a real directory and a direct child of the resolved runs root. A
symbolic link, a junction, a file, or a nested path keeps the directory and names the reason.

The delete is `fs.rm(dir, {recursive: true, force: true})`. As ADR 0042 and ADR 0118 record,
it unlinks a symbolic link or a junction inside the directory as an entry and never follows
it, so a target outside the runs root keeps its content. No other helper covers a whole state
directory: the turn-directory helper is bound to a device and inode that only a turn creation
records, and the batch audit removal removes a work tree and a store.

### 5. Archived state files go with the directory

The directory can hold `state.<timestamp>.json` files archived by earlier runs on the same
`--cwd`. They belong to that key only. When the current run is terminal, they are removed
with the directory, and a later run on the same `--cwd` starts with no earlier session
records. A directory whose current `state.json` is missing or unreadable keeps every archived
file too, because the current lifecycle is unknown.

### 6. Documentation

The removal step joins the work tree removal step in
[Removing a work tree](../docs/orchestrator/work-tree-removal.md). The `agent-loop role` help
and the role reference name the command, its envelope, and its keep rule.

### 7. Acceptance checks

1. A `finished`, `aborted`, or `halted` run loses its state directory, archived files
   included.
2. An `active`, `dispatched`, or `interrupted` run keeps it, and the envelope names the
   lifecycle.
3. A missing or unreadable `state.json`, a held state lock, and a recorded live child process
   keep it.
4. A `--cwd` with no state directory exits 0 and removes nothing.
5. A link or junction inside the directory leaves its outside target intact, and a directory
   that is not a direct child of the runs root is refused.
6. A missing work tree keeps the key of the init spelling, including a `RUNNER~1` and a
   `/var` path form.

## Consequences

- A parent removes a terminal run's state with one command after the work tree removal, so the
  directories no longer accumulate.
- A run that can still be continued keeps its state, and the envelope says why.
- A parent that passes another spelling of a removed work tree removes nothing, because no
  directory exists for that key. The command reports nothing to remove.
- A directory that holds a link or junction into another tree loses the entry and never the
  target.
- The delete is not atomic. A failure names the removal error and exits 1, and the next call
  retries what remains.

## Alternatives

1. **Remove the state automatically at the terminal transition.** Rejected. A parent may still
   read the finished state for recovery, and an operator may inspect it after the run.
2. **Keep archived state files and remove only the current `state.json`.** Rejected. The
   directory is the key of one work tree path, and an archived file is a record of an earlier
   run on that path. It has no value after the current run is terminal.
3. **Resolve `--cwd` with `realpath` before hashing.** Rejected. Init does not resolve it, so
   the command would find another key, and a removed work tree has no real path.
4. **Delete with a recursive command that follows links.** Rejected for the reason of ADR
   0118 alternative 5: a junction into the shared package store would delete another checkout.
5. **Add a `--force` flag that removes a non-terminal run.** Rejected. A non-terminal run can
   still be continued, and the terminal command is the only safe cleanup.

## Authors

- Andro Marces

## Links

- [Issue #2186](https://github.com/andromarces/agent-loops/issues/2186)
- [PR #2191](https://github.com/andromarces/agent-loops/pull/2191)
- [ADR 0008](0008-state-file-turn-history.md)
- [ADR 0020](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0042](0042-remove-the-reviewer-scratch-folder-in-the-runtime.md)
- [ADR 0073](0073-lock-the-work-tree-of-an-active-run.md)
- [ADR 0118](0118-remove-a-finished-audit-work-tree-and-store.md)
- [Removing a work tree](../docs/orchestrator/work-tree-removal.md)
- [Role reference](../docs/reference/role.md)
- [Implementation](../src/role/remove-state.mjs)
- [Tests](../tests/role/remove-state.test.mjs)
